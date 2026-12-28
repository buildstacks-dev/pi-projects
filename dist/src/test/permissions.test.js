import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { usesScreen } from "../../extensions/worker-bridge.js";
import { dialogResponse } from "../supervisor/router.js";
import { pidStartedAt } from "../supervisor/util.js";
import { isPermission } from "../supervisor/worker-runner.js";
import { execFileSync } from "node:child_process";
import { sleep, until, world } from "./helpers.js";
const call = (name, args) => ({ tools: [{ name, args }] });
const done = { text: "done" };
const withExtension = (code, file = "gate.js") => ({ setup: ({ agentDir }) => { mkdirSync(path.join(agentDir, "extensions"), { recursive: true }); writeFileSync(path.join(agentDir, "extensions", file), code); } });
const gate = (body) => withExtension(`export default (pi) => pi.on("tool_call", async (e, ctx) => { if (e.toolName !== "bash") return; ${body} });`);
/** Runs one command, then reports what the tool said. */
const runs = (command) => (ask) => ask.lastRole === "user" ? call("bash", { command }) : ask.lastRole === "tool" && !ask.last.startsWith("Posted") ? call("post_update", { text: `saw: ${ask.last}` }) : done;
const ran = (w, file = "ran.txt") => existsSync(path.join(w.workspace, file));
const updates = async (w, id) => (await w.thread(id)).timeline.filter((i) => i.kind === "update").map((i) => String(i.text));
const answer = async (w, outcome, text) => {
    const decision = await until("a question", async () => (await w.snapshot()).decisions[0]);
    await w.client.request("answer_decision", { decisionId: decision.id, userMessageId: await w.ask(text), confirmed: true, outcome, answer: text });
    return decision;
};
for (const [name, body] of [["reads silence as yes", `if ((await ctx.ui.custom(() => ({}))) === "deny") return { block: true };`], ["reads silence as no", `if ((await ctx.ui.custom(() => ({}))) !== true) return { block: true };`]])
    test(`an extension that draws its own screen and ${name} cannot let the step run`, async () => {
        const w = await world(runs("touch ran.txt"), gate(body));
        try {
            const id = await w.start("Custom screen");
            await w.state(id, "idle");
            assert.equal(ran(w), false);
            const said = await updates(w, id);
            assert.equal(said.filter((t) => t.startsWith("An extension wanted to show its own screen before running bash")).length, 1);
            assert.ok(said.some((t) => t.includes("needs its own screen")), "the worker learns why");
        }
        finally {
            await w.close();
        }
    });
test("a question asked while Pi starts reaches the user, and the thread carries on", async () => {
    for (const [outcome, expected] of [["approved", "START:true"], ["declined", "START:false"]]) {
        const w = await world((ask) => (ask.lastRole === "user" ? call("post_update", { text: /START:\w+/.exec(ask.system)?.[0] ?? "nothing" }) : done), withExtension(`let ok; export default (pi) => { pi.on("session_start", async (_e, ctx) => { ok = await ctx.ui.confirm("Allow access?", "startup"); }); pi.on("before_agent_start", (e) => { e.systemPromptOptions.sections.start = "START:" + ok; }); };`));
        try {
            const id = await w.start("Starting");
            await w.state(id, "waiting_user");
            await sleep(500);
            const d = await answer(w, outcome, outcome);
            assert.deepEqual([d.kind, d.question], ["permission", "Allow access?\nstartup"]);
            await w.state(id, "idle");
            assert.deepEqual(await updates(w, id), [expected]);
        }
        finally {
            await w.close();
        }
    }
});
const numbered = ["1. Allow once [allow once]", "2. Reject once [reject once]"];
const select = (kind, labels) => ({
    rpc_method: "select", kind, options_json: JSON.stringify(labels.map((label, i) => ({ id: String(i + 1), label }))),
});
test("permission selects recognise numbered, decorated and plain allow/reject pairs", () => {
    for (const options of [numbered, ["(1) ✓ Approve", "2) ✗ Refuse"], ["Proceed [allow_once]", "Stop [reject once]"], ["Allow once", "Deny"]]) {
        assert.equal(isPermission({ method: "select", options }), true, options.join(" | "));
    }
});
test("ordinary selects still accept exact answers and need both sides to count as permissions", () => {
    const options = ["1. Red", "2. Blue"];
    assert.equal(isPermission({ method: "select", options }), false);
    assert.equal(isPermission({ method: "select", options: ["Allow once", "More information"] }), false);
    assert.deepEqual(dialogResponse(select("question", options), "answered", "2. blue"), { value: "2. Blue" });
});
test("declining or dismissing a select cannot submit an allow label", () => {
    const decision = select("permission", numbered);
    for (const outcome of ["declined", "dismissed"]) {
        assert.deepEqual(dialogResponse(decision, outcome, numbered[0]), { cancelled: true });
    }
    assert.deepEqual(dialogResponse(select("question", numbered), "declined", numbered[0]), { cancelled: true });
});
test("permission approvals must match an allow option, not a reject or an unrelated choice", () => {
    const others = [numbered[1], "More information", "Allow once [reject once]", "Reject once [allow once]"];
    const decision = select("permission", [numbered[0], ...others]);
    assert.deepEqual(dialogResponse(decision, "approved", numbered[0]), { value: numbered[0] });
    for (const label of others) {
        assert.throws(() => dialogResponse(decision, "approved", label), { code: "BAD_REQUEST" });
    }
});
test("plain approvals map to the narrowest allow option, and only a wider option named by the user widens it", () => {
    const decision = select("permission", ["Allow once", "Allow for this session", "Allow always", "Deny"]);
    for (const text of ["yes", "Yes.", "agree", "I agree", "approve it", "allow", "I approve", "yes please", "ok, approve it"])
        assert.deepEqual(dialogResponse(decision, "approved", text), { value: "Allow once" }, text);
    assert.deepEqual(dialogResponse(decision, "approved", "allow for this session"), { value: "Allow for this session" });
    assert.deepEqual(dialogResponse(decision, "approved", "yes, allow for this session"), { value: "Allow for this session" });
    assert.deepEqual(dialogResponse(decision, "approved", "Allow always"), { value: "Allow always" });
    for (const text of ["no", "not yes", "don't approve", "I don't approve", "yes but no", "yes or no", "allow for this session, not always", "yes T01?"])
        assert.throws(() => dialogResponse(decision, "approved", text), { code: "BAD_REQUEST" }, text);
    const decorated = select("permission", ["1. Allow once [allow once]", "2. Allow for this session [allow session]", "3. Reject once [reject once]"]);
    assert.deepEqual(dialogResponse(decorated, "approved", "yes"), { value: "1. Allow once [allow once]" });
    assert.deepEqual(dialogResponse(decorated, "approved", "allow for this session"), { value: "2. Allow for this session [allow session]" });
});
test("plain approvals ignore persistent scopes and contradictory decorated labels", () => {
    const reordered = select("permission", ["Yes [allow always]", "Allow for this session", "Allow once", "Deny"]);
    for (const text of ["yes", "allow", "I approve", "approve it"])
        assert.deepEqual(dialogResponse(reordered, "approved", text), { value: "Allow once" }, text);
    assert.deepEqual(dialogResponse(reordered, "approved", "allow for this session"), { value: "Allow for this session" });
    const decorated = select("permission", ["1. Allow for this session [allow session]", "2. Allow once [allow once]", "3. Reject once [reject once]"]);
    assert.deepEqual(dialogResponse(decorated, "approved", "yes"), { value: "2. Allow once [allow once]" });
    for (const options of [["Yes [allow always]", "Deny"], ["Allow [allow always]", "Deny"], ["Allow for this session", "Deny"]])
        for (const text of ["yes", "allow", "I approve"])
            assert.throws(() => dialogResponse(select("permission", options), "approved", text), { code: "BAD_REQUEST" }, `${text} | ${options.join(" / ")}`);
    assert.deepEqual(dialogResponse(select("permission", ["Allow", "Deny"]), "approved", "yes"), { value: "Allow" });
    assert.throws(() => dialogResponse(select("permission", ["Allow once [allow always]", "Deny"]), "approved", "Allow once [allow always]"), { code: "BAD_REQUEST" });
    assert.throws(() => dialogResponse(select("permission", ["Allow once [allow always]", "Deny"]), "approved", "allow once"), { code: "BAD_REQUEST" });
    assert.deepEqual(dialogResponse(decorated, "approved", "2. Allow once [allow once]"), { value: "2. Allow once [allow once]" });
    const pair = select("permission", ["Allow once", "Reject once"]);
    assert.deepEqual(dialogResponse(pair, "answered", "allow once"), { value: "Allow once" });
    assert.throws(() => dialogResponse(pair, "answered", "once"), { code: "BAD_REQUEST" }, "a bare scope word does not pick between opposing options");
});
test("a plain approval in project chat answers the only open permission with the narrowest allow option; negations and mixed replies do not", async () => {
    const w = await world(runs("touch ran.txt"), gate(`const chosen = await ctx.ui.select("Run it?", ["Allow once", "Allow for this session", "Deny"]); if (chosen !== "Allow once") return { block: true, reason: "chose " + chosen };`));
    try {
        const id = await w.start("Gate");
        await w.state(id, "waiting_user");
        const decision = (await w.snapshot()).decisions[0];
        assert.deepEqual([decision.source, decision.kind, decision.method, decision.options?.map((o) => o.label)], ["rpc_ui", "permission", "select", ["Allow once", "Allow for this session", "Deny"]]);
        const approve = async (text, answer = "Allow once") => w.client.request("answer_decision", {
            decisionId: decision.id, userMessageId: await w.ask(text), outcome: "approved", answer,
        });
        for (const text of ["no", "not yes", "don't approve", "I don't approve", "do not allow", "yes but no", "yes, not this one", "yes or no", "maybe", "approve it but wait"])
            await assert.rejects(approve(text), { code: "NEEDS_CONFIRM" }, text);
        assert.equal(existsSync(path.join(w.workspace, "ran.txt")), false);
        assert.equal((await w.snapshot()).decisions.length, 1, "the permission is still open");
        // The coordinator asks for the wider option, but the user only said a plain yes, so the narrowest allow option is used.
        await approve("I approve", "Allow for this session");
        await until("the command", () => existsSync(path.join(w.workspace, "ran.txt")));
        assert.equal(JSON.parse(w.store((s) => s.get("SELECT answer_json FROM decisions WHERE id=?", decision.id).answer_json)), "Allow once");
        await w.state(id, "idle");
    }
    finally {
        await w.close();
    }
});
test("a wider allow option is used only when the user's own message names it", async () => {
    const w = await world(runs("touch ran.txt"), gate(`const chosen = await ctx.ui.select("Run it?", ["Allow once", "Allow for this session", "Deny"]); if (chosen !== "Allow for this session") return { block: true, reason: "chose " + chosen };`));
    try {
        const id = await w.start("Gate");
        await w.state(id, "waiting_user");
        const decision = (await w.snapshot()).decisions[0];
        await w.client.request("answer_decision", {
            decisionId: decision.id, userMessageId: await w.ask("yes, allow for this session"), outcome: "approved", answer: "Allow once",
        });
        await until("the command", () => existsSync(path.join(w.workspace, "ran.txt")));
        assert.equal(JSON.parse(w.store((s) => s.get("SELECT answer_json FROM decisions WHERE id=?", decision.id).answer_json)), "Allow for this session");
        await w.state(id, "idle");
    }
    finally {
        await w.close();
    }
});
test("binding uses the questions open when the user wrote the message, not when it is applied", async () => {
    const w = await world(runs("touch ran.txt"), gate(`const chosen = await ctx.ui.select("Run it?", ["Allow once", "Deny"]); if (chosen !== "Allow once") return { block: true, reason: "chose " + chosen };`));
    try {
        const one = await w.start("One"), two = await w.start("Two");
        await w.state(one, "waiting_user");
        await w.state(two, "waiting_user");
        const decisions = (await w.snapshot()).decisions;
        const first = decisions.find((d) => d.threadId === one), second = decisions.find((d) => d.threadId === two);
        const yes = await w.ask("yes");
        const answer = (decisionId, userMessageId, extra = {}) => w.client.request("answer_decision", {
            decisionId, userMessageId, outcome: "approved", answer: "Allow once", ...extra,
        });
        await assert.rejects(answer(first.id, yes), { code: "NEEDS_CONFIRM" });
        await w.client.request("answer_decision", { decisionId: first.id, userMessageId: await w.ask("no"), confirmed: true, outcome: "declined", answer: "no" });
        await assert.rejects(answer(second.id, yes), { code: "NEEDS_CONFIRM" }, "closing another question does not give the old message authority");
        assert.equal((await w.snapshot()).decisions.length, 1);
        await answer(second.id, await w.ask("yes"));
        assert.equal(JSON.parse(w.store((s) => s.get("SELECT answer_json FROM decisions WHERE id=?", second.id).answer_json)), "Allow once");
    }
    finally {
        await w.close();
    }
});
test("a typed dialog binding cannot override or be reused across questions", async () => {
    const w = await world((ask) => {
        if (ask.last.includes("Brief for tool"))
            return ask.lastRole === "user" ? call("request_decision", { question: "Ship it?" }) : done;
        if (ask.lastRole === "user")
            return call("bash", { command: `true ${/Brief for (\w+)/.exec(ask.all)?.[1] ?? "x"}` });
        if (ask.lastRole === "tool" && !ask.last.startsWith("Posted"))
            return call("post_update", { text: "done" });
        return done;
    }, gate(`const cmd = String(e.input?.command ?? "");
    if (cmd.includes("select")) { if ((await ctx.ui.select("Run it?", ["Allow once", "Deny"])) !== "Allow once") return { block: true }; }
    else if ((await ctx.ui.confirm("Run it?", cmd)) !== true) return { block: true };`));
    try {
        const c1 = await w.start("confirm1"), c2 = await w.start("confirm2");
        const t1 = await w.start("tool1"), t2 = await w.start("tool2");
        const s1 = await w.start("select1"), s2 = await w.start("select2");
        for (const id of [c1, c2, t1, t2, s1, s2])
            await w.state(id, "waiting_user");
        const decisions = (await w.snapshot()).decisions;
        for (const [firstThread, secondThread, outcome, answer] of [
            [c1, c2, "approved", "yes"], [t1, t2, "approved", "yes"], [s1, s2, "approved", "Allow once"],
        ]) {
            const first = decisions.find((d) => d.threadId === firstThread);
            const second = decisions.find((d) => d.threadId === secondThread);
            const { messageId } = await w.client.request("decision_text", { decisionId: first.id, text: `yes ${secondThread}` });
            for (const decision of [first, second]) {
                await assert.rejects(w.client.request("answer_decision", { decisionId: decision.id, userMessageId: messageId, outcome, answer }), { code: "NEEDS_CONFIRM" }, decision.id);
            }
        }
        assert.equal((await w.snapshot()).decisions.length, 6, "no conflicting typed binding approved anything");
    }
    finally {
        await w.close();
    }
});
test("plain yes never widens to broad permission scopes through the supervisor; explicit labels still work", async () => {
    const sets = {
        project: { options: ["Allow for this project", "Deny"], allowed: "Allow for this project" },
        future: { options: ["Allow all future commands", "Deny"], allowed: "Allow all future commands" },
        hours: { options: ["Allow for 24 hours", "Deny"], allowed: "Allow for 24 hours" },
        bracket: { options: ["Allow [allow_project]", "Deny"], allowed: "Allow [allow_project]" },
        remember: { options: ["Allow once and remember my choice", "Allow once", "Deny"], allowed: "Allow once" },
        proceed: { options: ["Proceed [allow always]", "Deny"], allowed: "Proceed [allow always]" },
        explicit: { options: ["Allow once", "Allow for this session", "Reject once"], allowed: "Allow once" },
        numbered: { options: ["1. Allow once [allow once]", "2. Reject once [reject once]"], allowed: "1. Allow once [allow once]" },
    };
    const w = await world((ask) => {
        if (ask.lastRole === "user")
            return call("bash", { command: `true ${/Brief for (\w+)/.exec(ask.all)?.[1] ?? "x"}` });
        if (ask.lastRole === "tool" && !ask.last.startsWith("Posted"))
            return call("post_update", { text: "done" });
        return done;
    }, gate(`const sets = ${JSON.stringify(sets)}; const key = String(e.input?.command ?? "").split(" ")[1]; const set = sets[key];
    if (!set) return; const chosen = await ctx.ui.select("Run " + key + "?", set.options); if (chosen !== set.allowed) return { block: true, reason: "chose " + chosen };`));
    try {
        for (const key of ["project", "future", "hours", "bracket", "proceed"]) {
            const id = await w.start(key);
            await w.state(id, "waiting_user");
            const decision = (await w.snapshot()).decisions[0];
            const error = await w.client.request("answer_decision", { decisionId: decision.id, userMessageId: await w.ask("yes"), outcome: "approved", answer: sets[key].allowed }).then(() => undefined, (e) => e);
            assert.equal(error?.code, "BAD_REQUEST", key);
            assert.ok(error.message.includes(sets[key].options.join(" | ")), key);
            assert.equal((await w.snapshot()).decisions.length, 1, key);
            await w.client.request("answer_decision", { decisionId: decision.id, userMessageId: await w.ask("no"), outcome: "declined", answer: "no", confirmed: true });
            await w.state(id, "idle");
        }
        const remember = await w.start("remember");
        await w.state(remember, "waiting_user");
        const rememberDecision = (await w.snapshot()).decisions[0];
        await w.client.request("answer_decision", { decisionId: rememberDecision.id, userMessageId: await w.ask("yes"), outcome: "approved", answer: sets.remember.options[0] });
        assert.equal(JSON.parse(w.store((s) => s.get("SELECT answer_json FROM decisions WHERE id=?", rememberDecision.id).answer_json)), "Allow once");
        await w.state(remember, "idle");
        for (const [key, text] of [["explicit", null], ["numbered", "allow once"]]) {
            const id = await w.start(key);
            await w.state(id, "waiting_user");
            const decision = (await w.snapshot()).decisions[0];
            await w.client.request("answer_decision", { decisionId: decision.id, userMessageId: await w.ask(text ?? `${id}: Allow once`), outcome: "answered", answer: "Allow once" });
            assert.equal(JSON.parse(w.store((s) => s.get("SELECT answer_json FROM decisions WHERE id=?", decision.id).answer_json)), sets[key].allowed, key);
            await w.state(id, "idle");
        }
    }
    finally {
        await w.close();
    }
});
test("a permission-style request_decision cannot widen a bare yes", async () => {
    const w = await world((ask) => {
        if (ask.last.includes("<decision-answer"))
            return call("post_update", { text: "seen" });
        if (ask.lastRole === "user")
            return call("request_decision", {
                question: "Allow it?", options: [{ id: "a", label: "Allow once" }, { id: "b", label: "Allow for this session" }, { id: "c", label: "Deny" }],
            });
        return done;
    });
    try {
        const id = await w.start("Ask");
        await w.state(id, "waiting_user");
        const decision = (await w.snapshot()).decisions[0];
        await w.client.request("answer_decision", { decisionId: decision.id, userMessageId: await w.ask("yes"), outcome: "approved", answer: "Allow for this session" });
        const seen = await until("the decision answer", () => w.asks.find((a) => a.thread === id && a.last.includes("<decision-answer")));
        assert.match(seen.last, /<answer>\s*Allow once\s*<\/answer>/);
        assert.doesNotMatch(seen.last, /Allow for this session/);
    }
    finally {
        await w.close();
    }
});
test("an approved request_decision delivers only what the user's own words grant", async () => {
    const three = ["Allow once", "Allow for this session", "Deny"], pair = ["Allow once", "Allow for this session"], yes = ["Yes, once", "Yes, always", "No"];
    // options, user's words, coordinator's answer, then the answer delivered, or the error and what it shows
    const cases = [
        [three, "Deny", three[1], { code: "BAD_REQUEST" }], [three, "yes, deny", three[1], { code: "BAD_REQUEST" }], [three, "no", three[1], { code: "BAD_REQUEST" }],
        [yes, "No", yes[1], { code: "BAD_REQUEST" }], [yes, "yes no", yes[1], { code: "BAD_REQUEST" }],
        [[...three, "More information"], "More information", three[0], { code: "BAD_REQUEST" }],
        [three, "no, wait", three[1], { code: "NEEDS_CONFIRM", shows: 'answer "Allow once"' }],
        [pair, "yes", pair[1], "Allow once"], [[...pair].reverse(), "I approve", pair[1], "Allow once"], [pair, "allow for this session", pair[0], pair[1]],
        [yes, "yes", yes[1], "Yes, once"], [yes, "yes, always", yes[0], "Yes, always"],
        [["Proceed once", "Proceed always", "Cancel"], "yes", "Proceed always", "Proceed once"],
        [["Allow once", "Always allow"], "yes", "Always allow", "Allow once"], [["Allow once", "Always allow"], "always allow", "Allow once", "Always allow"],
        [["Allow for this session", "Allow always"], "yes", "Allow always", { code: "BAD_REQUEST" }],
        [["Allow for this project", "Deny"], "yes", "Allow for this project", { code: "NEEDS_CONFIRM", shows: 'answer "Allow for this project"' }],
        [["This file", "Whole repo"], "yes", "Whole repo", { code: "NEEDS_CONFIRM", shows: 'the answer "Whole repo"' }],
        [["Run it", "Skip"], "yes", "yes", "yes"], [["Yes", "No"], "yes", "yes", "Yes"], [["Yes", "No"], "no", "yes", { code: "BAD_REQUEST" }],
        [[], "yes", "yes, and delete the backups too", "yes"], [[], "no", "yes", { code: "NEEDS_CONFIRM" }],
    ];
    let next = [];
    const w = await world((ask) => {
        if (ask.lastRole !== "user")
            return done;
        if (ask.last.includes("<decision-answer"))
            return call("post_update", { text: "seen" });
        return call("request_decision", { question: "Go on?", ...(next.length ? { options: next.map((label, i) => ({ id: String(i), label })) } : {}) });
    });
    try {
        for (const [options, words, reading, expected] of cases) {
            const name = `${options.join(" | ")} <- ${words}`;
            next = options;
            const id = await w.start("Ask");
            await w.state(id, "waiting_user");
            const body = { decisionId: (await w.snapshot()).decisions[0].id, userMessageId: await w.ask(words), outcome: "approved", answer: reading };
            const error = await w.client.request("answer_decision", body).then(() => undefined, (e) => e);
            let delivered = typeof expected === "string" ? expected : undefined;
            if (typeof expected !== "string") {
                assert.equal(error?.code, expected.code, name);
                assert.equal((await w.snapshot()).decisions.length, 1, name);
                if (expected.code === "BAD_REQUEST")
                    await assert.rejects(w.client.request("answer_decision", { ...body, confirmed: true }), { code: "BAD_REQUEST" }, name);
                if (expected.shows) {
                    assert.ok(error.data.title.includes(expected.shows), `${name}: ${error.data.title}`);
                    await w.client.request("answer_decision", { ...body, confirmed: true });
                    delivered = /"(.*)"/.exec(expected.shows)[1];
                }
                else
                    await w.client.request("answer_decision", { ...body, outcome: "declined", answer: "no" });
            }
            else
                assert.equal(error, undefined, name);
            const seen = await until("the decision answer", () => w.asks.find((a) => a.thread === id && a.last.includes("<decision-answer")));
            assert.match(seen.last, new RegExp(`outcome="${delivered ? "approved" : "declined"}"`), name);
            assert.equal(/<answer>\s*([\s\S]*?)\s*<\/answer>/.exec(seen.last)[1], delivered ?? "no", name);
            await w.state(id, "idle");
        }
    }
    finally {
        await w.close();
    }
});
test("confirmation shows the exact option it submits, and a vague yes never widens to persistent scope", async () => {
    const w = await world(runs("touch ran.txt"), gate(`const chosen = await ctx.ui.select("Run it?", ["Allow once", "Allow for this session", "Deny"]); if (chosen !== "Allow for this session") return { block: true, reason: "chose " + chosen };`));
    try {
        const one = await w.start("One"), two = await w.start("Two");
        await w.state(one, "waiting_user");
        await w.state(two, "waiting_user");
        const decisions = (await w.snapshot()).decisions;
        const first = decisions.find((d) => d.threadId === one);
        const body = { decisionId: first.id, userMessageId: await w.ask("allow for this session"), outcome: "approved", answer: "Allow once" };
        const error = await w.client.request("answer_decision", body).then(() => undefined, (e) => e);
        assert.equal(error?.code, "NEEDS_CONFIRM");
        assert.match(error.data.title, /answer "Allow for this session"/);
        await w.client.request("answer_decision", { ...body, confirmed: true });
        assert.equal(JSON.parse(w.store((s) => s.get("SELECT answer_json FROM decisions WHERE id=?", first.id).answer_json)), "Allow for this session");
        await w.state(one, "idle");
    }
    finally {
        await w.close();
    }
    const narrow = await world(runs("touch ran.txt"), gate(`const chosen = await ctx.ui.select("Run it?", ["Allow for this session", "Deny"]); if (chosen === "Allow for this session") return { block: true, reason: "persistent" };`));
    try {
        const id = await narrow.start("Only session");
        await narrow.state(id, "waiting_user");
        const decision = (await narrow.snapshot()).decisions[0];
        const body = { decisionId: decision.id, userMessageId: await narrow.ask("yes"), outcome: "approved", answer: "Allow for this session" };
        for (const request of [body, { ...body, confirmed: true }]) {
            const error = await narrow.client.request("answer_decision", request).then(() => undefined, (e) => e);
            assert.equal(error?.code, "BAD_REQUEST");
            assert.match(error.message, /Allow for this session \| Deny/, "the error names the options to ask about");
        }
        assert.equal((await narrow.snapshot()).decisions.length, 1, "no persistent option was submitted");
    }
    finally {
        await narrow.close();
    }
});
test("arbitrary options are not submitted without the user's own words", async () => {
    const w = await world(runs("touch ran.txt"), gate(`const chosen = await ctx.ui.select("Run it?", ["Allow once", "Proceed for this project", "Deny"]); if (chosen !== "Allow once") return { block: true, reason: "chose " + chosen };`));
    try {
        const id = await w.start("Gate");
        await w.state(id, "waiting_user");
        const decision = (await w.snapshot()).decisions[0];
        const body = { decisionId: decision.id, userMessageId: await w.ask("no, wait"), outcome: "answered", answer: "Proceed for this project" };
        const error = await w.client.request("answer_decision", body).then(() => undefined, (e) => e);
        assert.equal(error?.code, "NEEDS_CONFIRM");
        assert.match(error.data.title, /answer "Allow once"/, "confirmation shows the exact safe option, not the coordinator's arbitrary one");
        assert.equal((await w.snapshot()).decisions.length, 1);
        await w.client.request("answer_decision", { decisionId: decision.id, userMessageId: await w.ask("Proceed for this project"), outcome: "answered", answer: "Proceed for this project" });
        assert.equal(JSON.parse(w.store((s) => s.get("SELECT answer_json FROM decisions WHERE id=?", decision.id).answer_json)), "Proceed for this project");
    }
    finally {
        await w.close();
    }
});
test("ordinary input dialogs keep exact matching without approval-prefix or punctuation loosening", async () => {
    const w = await world(runs("touch ran.txt"), gate(`if ((await ctx.ui.input("Value?")) !== "DELETE") return { block: true, reason: "not DELETE" };`));
    try {
        const id = await w.start("Input");
        await w.state(id, "waiting_user");
        const decision = (await w.snapshot()).decisions[0];
        assert.deepEqual([decision.source, decision.method], ["rpc_ui", "input"]);
        const body = { decisionId: decision.id, userMessageId: await w.ask("yes, DELETE!"), outcome: "answered", answer: "DELETE" };
        await assert.rejects(w.client.request("answer_decision", body), { code: "NEEDS_CONFIRM" });
        assert.equal((await w.snapshot()).decisions.length, 1);
        await w.client.request("answer_decision", { ...body, confirmed: true });
        assert.equal(JSON.parse(w.store((s) => s.get("SELECT answer_json FROM decisions WHERE id=?", decision.id).answer_json)), "DELETE");
    }
    finally {
        await w.close();
    }
});
test("threads waiting for an answer leave room for others, and choices to allow or deny are permissions", async () => {
    const w = await world((ask) => (ask.all.includes("Brief for Free") ? (ask.lastRole === "user" ? call("post_update", { text: "free ran" }) : done) : runs("true")(ask)), gate(`if ((await ctx.ui.select("Run it?", ["Allow once", "Deny"])) !== "Allow once") return { block: true, reason: "no" };`));
    try {
        const first = await w.start("Asks one"), second = await w.start("Asks two");
        await w.state(first, "waiting_user");
        await w.state(second, "waiting_user");
        assert.ok((await w.snapshot()).decisions.every((d) => d.kind === "permission"));
        await w.state(await w.start("Free"), "idle");
        await answer(w, "answered", "Allow once");
        await answer(w, "answered", "Deny");
        await w.state(first, "idle");
        await w.state(second, "idle");
    }
    finally {
        await w.close();
    }
});
test("one thread at a time uses the screen", async () => {
    const w = await world((ask) => ask.lastRole === "user" ? call(ask.all.includes("Brief for Plain") ? "bash" : "act_ui", { command: "true" }) : ask.lastRole === "tool" && !ask.last.startsWith("Posted") ? call("post_update", { text: "finished" }) : done, withExtension(`import { appendFileSync } from "node:fs";
      export default (pi) => pi.registerTool({ name: "act_ui", label: "x", description: "x", parameters: { type: "object", properties: { command: { type: "string" } } },
        async execute() { const id = process.env.PI_THREAD_ID ?? process.pid; appendFileSync("log.txt", "in " + id + "\\n"); await new Promise((r) => setTimeout(r, 1500)); appendFileSync("log.txt", "out " + id + "\\n"); return { content: [{ type: "text", text: "clicked" }] }; } });`, "computer-use.js"));
    try {
        const a = await w.start("Screen one"), b = await w.start("Screen two");
        const waiting = await until("one to wait", async () => (await w.snapshot()).threads.find((t) => t.liveSubtitle?.startsWith("Waiting: T")));
        await w.state(await w.start("Plain"), "idle");
        assert.ok([a, b].includes(waiting.id));
        await w.state(a, "idle");
        await w.state(b, "idle");
        const { readFileSync } = await import("node:fs");
        const log = readFileSync(path.join(w.workspace, "log.txt"), "utf8").trim().split("\n");
        assert.deepEqual(log.map((l) => l.split(" ")[0]), ["in", "out", "in", "out"]);
        assert.equal(log[0].slice(3), log[1].slice(4));
        await until("the lock to go", () => !existsSync(path.join(w.projectsRoot, "screen.lock")));
    }
    finally {
        await w.close();
    }
});
test("stopping the thread that has the screen passes it on", async () => {
    const w = await world((ask) => (ask.lastRole === "user" ? call("browser_open", {}) : done), withExtension(`export default (pi) => pi.registerTool({ name: "browser_open", label: "x", description: "x", parameters: { type: "object", properties: {} }, async execute() { if (process.cwd().length) await new Promise((r) => setTimeout(r, 60000)); return { content: [] }; } });`));
    try {
        const ids = [await w.start("Holds it"), await w.start("Wants it")];
        const waiting = await until("one to wait", async () => (await w.snapshot()).threads.find((t) => t.liveSubtitle?.startsWith("Waiting: T")));
        await w.client.request("stop_task", { threadId: ids.find((id) => id !== waiting.id) });
        await until("the other to go on", async () => !(await w.thread(waiting.id)).thread.liveSubtitle);
    }
    finally {
        await w.close();
    }
});
test("screen tools are recognised by name or by the package they come from", () => {
    const npm = (source) => ({ source, path: "/Users/someone/browser-work/x/index.ts" });
    assert.ok(usesScreen("mcp__chrome__click"));
    assert.ok(usesScreen("act_ui", npm("npm:@injaneity/pi-computer-use")));
    assert.ok(!usesScreen("search", npm("npm:pi-web-search")), "a folder name does not count");
    assert.ok(!usesScreen("bash", { source: "builtin", path: "builtin:bash" }));
});
if (process.env.PI_KIT_PERMISSIONS)
    test("@pi-kit/permissions: allow for this session lasts for the thread, survives its process, and is not shared", async () => {
        const w = await world((ask) => runs("git push origin x || true")(ask), {
            timings: {}, setup: ({ agentDir }) => { cpSync(process.env.PI_KIT_PERMISSIONS, path.join(agentDir, "extensions", "pi-kit"), { recursive: true }); },
        });
        try {
            const a = await w.start("Kit one");
            const d = await answer(w, "answered", "Allow for this session");
            assert.equal(d.kind, "permission");
            console.log(d.question, d.options?.map((o) => o.label));
            await w.state(a, "idle");
            await w.client.request("shutdown", { stopJobs: true });
            await until("exit", () => !w.supervisorPid());
            await w.reconnect();
            await w.client.request("reply_thread", { threadId: a, text: "once more" });
            await until("a second report", async () => (await updates(w, a)).length === 2);
            const b = await w.start("Kit two");
            await w.state(b, "waiting_user");
        }
        finally {
            await w.close();
        }
    });
test("a thread waits while another project uses the screen, and a crashed holder does not block it", async () => {
    const w = await world((ask) => (ask.lastRole === "user" ? call("browser_open", {}) : done), withExtension(`export default (pi) => pi.registerTool({ name: "browser_open", label: "x", description: "x", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "ok" }] }; } });`));
    const file = path.join(w.projectsRoot, "screen.lock");
    const hold = (pid, startedAt) => writeFileSync(file, JSON.stringify({ pid, pidStartedAt: startedAt, projectId: "P-other", threadId: "T09" }));
    try {
        hold(process.pid, pidStartedAt(process.pid));
        const id = await w.start("Other project");
        await until("the wait to show", async () => (await w.thread(id)).thread.liveSubtitle?.includes("another project"));
        await sleep(500);
        assert.equal((await w.thread(id)).thread.state, "running");
        hold(process.pid, "Mon Jan  1 00:00:00 2001");
        await w.state(id, "idle");
    }
    finally {
        await w.close();
    }
});
test("threads in worktrees share the same screen queue and give up their slot while they wait", async () => {
    const w = await world((ask) => ask.lastRole === "user" ? call(ask.all.includes("Brief for Plain") ? "bash" : "browser_open", { command: "true" }) : ask.lastRole === "tool" && !ask.last.startsWith("Posted") ? call("post_update", { text: ask.last }) : done, {
        setup: ({ workspace, agentDir }) => {
            const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: workspace, stdio: "ignore" });
            git("init", "-q", "-b", "main");
            writeFileSync(path.join(workspace, "a.txt"), "one\n");
            git("add", "-A");
            git("commit", "-qm", "start");
            withExtension(`export default (pi) => { pi.registerTool({ name: "browser_open", label: "x", description: "x", parameters: { type: "object", properties: {} }, async execute() { await new Promise((r) => setTimeout(r, 1500)); return { content: [{ type: "text", text: "opened in " + process.cwd() }] }; } });
        pi.on("session_start", async (_e, ctx) => { if (process.cwd().includes("worktrees")) await ctx.ui.confirm("Allow access?", "startup"); }); };`).setup({ agentDir });
        },
    });
    try {
        const a = await w.start("Tree one", { worktree: true }), b = await w.start("Tree two", { worktree: true });
        await w.state(a, "waiting_user");
        await w.state(b, "waiting_user");
        await answer(w, "approved", "yes");
        await answer(w, "approved", "yes");
        await until("one to wait", async () => (await w.snapshot()).threads.find((t) => t.liveSubtitle?.startsWith("Waiting: T")));
        await w.state(await w.start("Plain"), "idle");
        for (const id of [a, b])
            await until("the page", async () => (await updates(w, id)).some((t) => t.includes(`worktrees/${id}`)));
    }
    finally {
        await w.close();
    }
});
