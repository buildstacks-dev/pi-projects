import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { IndexDb } from "../db/index-db.js";
import { scratchIdentity } from "../supervisor/core.js";
import { outsideAgentFor } from "../supervisor/outside.js";
import { coordinator, fakeRex, homeOf, installOutsideProvider, PI_BIN, register, run, sleep, until, world } from "./helpers.js";
const done = { text: "ok" };
const call = (name, args = {}) => ({ tools: [{ name, args }] });
const tagOf = (text) => /\[(M\d+)[^\]]*\]\s*$/.exec(text)?.[1];
const NOTICE = "Acme can't use project tools: no progress updates, no messages to other threads, and it may change files without asking. Best for one-off tasks. Continue?";
const OUTSIDE_NOTICE = "Outside can't use project tools: no progress updates, no messages to other threads, and it may change files without asking. Best for one-off tasks. Continue?";
const CATALOG = [
    { model: "outside/agent", api: "outside-acp", provider: "Acme" },
    { model: "vendor/agent", api: "vendor-acp", provider: "Vendor X" },
    { model: "fake/agy", api: "openai-completions", provider: "Fake" },
];
test("outside detection uses the API ending in -acp and shows the provider's own name; unknown and ordinary models are unaffected", () => {
    assert.equal(outsideAgentFor("fake/agy", CATALOG), undefined);
    assert.equal(outsideAgentFor("unknown/model", CATALOG), undefined);
    assert.equal(outsideAgentFor(null, CATALOG), undefined);
    assert.equal(outsideAgentFor("outside/agent", CATALOG).notice, NOTICE);
    assert.equal(outsideAgentFor("vendor/agent", CATALOG).provider, "Vendor X");
    assert.match(outsideAgentFor("vendor/agent", [{ model: "vendor/agent", api: "vendor-acp", provider: "Vendor X" }]).notice, /^Vendor X can't use project tools/);
    // Learned from a worker's model without a coordinator catalog still detects the API; unknown provider falls back to its id.
    assert.match(outsideAgentFor("outside/agent", [], { "outside/agent": "outside-acp" }).notice, /^outside can't use project tools/);
});
test("outside model gates: unknown behaves as before, cancel changes nothing, continue asks once per thread, and inherited defaults ask", async () => {
    const w = await world(() => done, { setup: ({ agentDir }) => installOutsideProvider(agentDir, { delayMs: 250 }) });
    try {
        // Before any model list is known, an outside model is treated as ordinary and existing work is not blocked.
        const first = await w.ask("Unknown first");
        const old = await w.client.request("start_task", { title: "Existing outside", brief: "b", citedMessageIds: [first], model: "outside/agent" });
        await w.state(old.threadId, "idle");
        assert.match(String((await w.thread(old.threadId)).timeline.find((i) => i.kind === "update")?.text ?? ""), /Outside turn/);
        // Once the coordinator shares the model list, the existing thread keeps working without being asked again.
        await w.client.request("set_model_catalog", { models: CATALOG });
        await w.client.request("stop_task", { threadId: old.threadId });
        await w.state(old.threadId, "stopped");
        await w.client.request("retry_task", { threadId: old.threadId });
        await w.state(old.threadId, "idle");
        assert.equal((await w.snapshot()).threads.find((t) => t.id === old.threadId)?.outsideAgent, "Acme");
        // An ordinary model is never affected.
        const ordinary = await w.client.request("start_task", { title: "Ordinary", brief: "b", citedMessageIds: [await w.ask("Ordinary please")], model: "fake/other" });
        await w.state(ordinary.threadId, "idle");
        // Cancel starts no thread and changes nothing.
        const before = (await w.snapshot()).threads.length;
        await assert.rejects(w.client.request("start_task", { title: "Outside task", brief: "b", citedMessageIds: [await w.ask("Outside please")], model: "outside/agent" }), (error) => error.code === "NEEDS_CONFIRM" && error.message === NOTICE && error.data?.outside?.provider === "Acme" && error.data?.outside?.model === "outside/agent");
        assert.equal((await w.snapshot()).threads.length, before, "cancelling starts no thread");
        // Continue starts it once; the same thread is not asked again.
        const created = await w.client.request("start_task", { title: "Outside task", brief: "b", citedMessageIds: [await w.ask("Outside confirmed")], model: "outside/agent", outsideConfirmed: true });
        await w.state(created.threadId, "idle");
        const userMsg = await w.ask("switch to outside high");
        await w.client.request("set_thread_model", { threadId: created.threadId, userMessageId: userMsg, model: "outside/agent", thinkingLevel: "high" });
        await w.client.request("stop_task", { threadId: created.threadId });
        await w.state(created.threadId, "stopped");
        await w.client.request("retry_task", { threadId: created.threadId });
        await w.state(created.threadId, "idle");
        // Changing an existing thread to an outside model asks first; cancel keeps its old model.
        const switchMsg = await w.ask("make ordinary outside");
        await assert.rejects(w.client.request("set_thread_model", { threadId: ordinary.threadId, userMessageId: switchMsg, model: "outside/agent" }), (error) => error.code === "NEEDS_CONFIRM" && error.message === NOTICE);
        assert.equal((await w.thread(ordinary.threadId)).thread.model, "fake/other", "cancel keeps the existing model");
        await w.client.request("set_thread_model", { threadId: ordinary.threadId, userMessageId: switchMsg, model: "outside/agent", outsideConfirmed: true });
        assert.equal((await w.thread(ordinary.threadId)).thread.model, "outside/agent");
        await w.client.request("set_thread_model", { threadId: ordinary.threadId, userMessageId: switchMsg, model: "outside/agent", thinkingLevel: "high" });
        // Setting the project default asks too, and an inherited default asks once for each new thread.
        await assert.rejects(w.client.request("set_project", { defaultModel: "outside/agent" }), (error) => error.code === "NEEDS_CONFIRM" && error.message === NOTICE);
        assert.equal((await w.snapshot()).project.defaultModel, "fake/script", "cancel keeps the old default");
        await w.client.request("set_project", { defaultModel: "outside/agent", outsideConfirmed: true });
        assert.equal((await w.snapshot()).project.defaultModel, "outside/agent");
        const threads = (await w.snapshot()).threads.length;
        await assert.rejects(w.client.request("start_task", { title: "Inherited", brief: "b", citedMessageIds: [await w.ask("Inherited please")] }), (error) => error.code === "NEEDS_CONFIRM" && error.message === NOTICE);
        assert.equal((await w.snapshot()).threads.length, threads, "cancelling an inherited default starts no thread");
        const inherited = await w.client.request("start_task", { title: "Inherited", brief: "b", citedMessageIds: [await w.ask("Inherited confirmed")], outsideConfirmed: true });
        await w.state(inherited.threadId, "idle");
        // A scratch thread that inherits an outside default still starts after both confirmations (scratch path outside the project).
        const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "pi-outside-scratch-")));
        try {
            const identity = scratchIdentity(scratch), scratchMsg = await w.ask("Scratch inherited");
            await assert.rejects(w.client.request("start_task", { title: "Scratch inherited", brief: "b", citedMessageIds: [scratchMsg], scratch: true, cwd: scratch }), (error) => error.code === "NEEDS_CONFIRM" && error.data?.identity === identity);
            await assert.rejects(w.client.request("start_task", { title: "Scratch inherited", brief: "b", citedMessageIds: [scratchMsg], scratch: true, cwd: scratch, confirmed: identity }), (error) => error.code === "NEEDS_CONFIRM" && error.message === NOTICE);
            const scratchThread = await w.client.request("start_task", { title: "Scratch inherited", brief: "b", citedMessageIds: [scratchMsg], scratch: true, cwd: scratch, confirmed: identity, outsideConfirmed: true });
            await w.state(scratchThread.threadId, "idle");
            assert.equal((await w.thread(scratchThread.threadId)).thread.cwd, scratch);
            assert.equal((await w.thread(scratchThread.threadId)).thread.outsideAgent, "Acme");
        }
        finally {
            rmSync(scratch, { recursive: true, force: true });
        }
        // A retry of a thread never confirmed on an outside model asks; cancel changes neither model nor run.
        const plain = await w.client.request("start_task", { title: "Plain retry", brief: "b", citedMessageIds: [await w.ask("Plain please")], model: "fake/other" });
        await w.state(plain.threadId, "idle");
        await w.client.request("stop_task", { threadId: plain.threadId });
        await w.state(plain.threadId, "stopped");
        const runsBefore = w.asks.filter((a) => a.thread === plain.threadId).length;
        await assert.rejects(w.client.request("retry_task", { threadId: plain.threadId, model: "outside/agent" }), (error) => error.code === "NEEDS_CONFIRM" && error.message === NOTICE);
        assert.equal((await w.thread(plain.threadId)).thread.model, "fake/other", "a cancelled retry keeps the old model");
        assert.equal(w.asks.filter((a) => a.thread === plain.threadId).length, runsBefore, "a cancelled retry does not run");
        await w.client.request("retry_task", { threadId: plain.threadId, model: "outside/agent", outsideConfirmed: true });
        await w.state(plain.threadId, "idle");
        assert.equal((await w.thread(plain.threadId)).thread.model, "outside/agent");
    }
    finally {
        await w.close();
    }
});
test("without a screen the coordinator action is refused with the same explanation and starts no thread", async () => {
    let screenless = false;
    const w = await world((ask) => {
        if (!screenless || ask.thread !== "coordinator")
            return done;
        if (ask.lastRole === "tool")
            return { text: "Seen the refusal." };
        if (ask.last.includes("SCREENLESS_START")) {
            return call("start_task", { title: "No screen task", brief: "b", citedMessageIds: [tagOf(ask.last)], model: "outside/agent", thinkingLevel: "low", modelReason: "User asked for outside/agent" });
        }
        return { text: "Done." };
    }, { setup: ({ agentDir }) => installOutsideProvider(agentDir, { delayMs: 250 }) });
    register(w);
    let host;
    try {
        host = await coordinator(w);
        await host.send("/project open Test");
        await until("the catalog to reach the supervisor", () => w.store((s) => s.state("model_catalog") ?? "").includes("outside/agent"));
        await host.say("hello");
        const session = host.sessionFile;
        assert.ok(existsSync(session), "the coordinator session was saved");
        await host.close();
        host = undefined;
        IndexDb.use(w.projectsRoot, (db) => db.acquire(w.projectId, session, 0));
        screenless = true;
        const env = { ...process.env, HOME: homeOf(w), PI_CODING_AGENT_DIR: w.agentDir, PI_OFFLINE: "1", PI_PROJECTS_TIMINGS: JSON.stringify({ updateSettleMs: 300, jobBatchMs: 100, jobPollMs: 100, stopGraceMs: 1500, stopKillMs: 1000 }), REX_BIN: fakeRex(w.dir).bin, REX_BLOCK: "chat" };
        delete env.PI_PROJECT_ROLE;
        delete env.PI_PROJECTS_ROOT;
        const extension = fileURLToPath(new URL("../../extensions/projects.js", import.meta.url));
        const child = run(PI_BIN, ["-p", "--session", session, "-e", extension, "SCREENLESS_START"], { cwd: w.workspace, env });
        const { code, output } = await child.done;
        assert.equal(code, 0, output);
        const refusal = w.asks.filter((a) => a.thread === "coordinator").find((a) => a.lastRole === "tool" && a.last.includes("There is no screen to ask on"));
        assert.ok(refusal, "the coordinator tool received the no-screen refusal");
        assert.match(refusal.last, /Outside can't use project tools: no progress updates, no messages to other threads, and it may change files without asking\. Best for one-off tasks\. There is no screen to ask on, so the action was refused\./);
        assert.equal((await w.snapshot()).threads.length, 0, "no thread was started without a screen");
    }
    finally {
        await host?.close();
        await w.close();
    }
});
test("coordinator, commands and project defaults show the notice and cancel cleanly; instructions cover outside agents", async () => {
    const w = await world((ask) => {
        if (ask.thread !== "coordinator")
            return done;
        if (ask.lastRole === "tool")
            return { text: "Okay." };
        if (ask.last.includes("outside thread")) {
            return call("start_task", { title: "Outside task", brief: "b", citedMessageIds: [tagOf(ask.last)], model: "outside/agent", thinkingLevel: "low", modelReason: "User asked for outside/agent" });
        }
        if (ask.last.includes("switch it to outside")) {
            return call("set_thread_model", { threadId: "T01", userMessageId: tagOf(ask.last), model: "outside/agent" });
        }
        return { text: "Done." };
    }, { setup: ({ agentDir }) => installOutsideProvider(agentDir, { delayMs: 300 }) });
    register(w);
    let outsideAnswer = "Cancel";
    const isOutside = (r) => r.method === "select" && /can't use project tools/.test(String(r.title ?? ""));
    const host = await coordinator(w, {
        answer: (r) => (isOutside(r) ? outsideAnswer : r.method === "confirm" ? true : r.options?.includes("Yes") ? "Yes" : undefined),
    });
    try {
        await host.send("/project open Test");
        await until("the catalog to reach the supervisor", async () => (await w.snapshot()).threads.length === 0 && w.store((s) => s.state("model_catalog") ?? "").includes("outside/agent"));
        const before = host.dialogs.filter(isOutside).length;
        await host.say("start an outside thread");
        assert.equal(host.dialogs.filter(isOutside).length, before + 1, "the coordinator's start_task asked the user");
        const dialog = host.dialogs.filter(isOutside).at(-1);
        assert.equal(dialog.title, OUTSIDE_NOTICE);
        assert.deepEqual(dialog.options, ["Cancel", "Continue"]);
        assert.equal((await w.snapshot()).threads.length, 0, "Cancel started no thread");
        assert.match(w.asks.filter((a) => a.thread === "coordinator").at(-1).all, /Cancelled\. Nothing was changed/);
        const policyAsk = w.asks.filter((a) => a.thread === "coordinator").at(-1);
        assert.match(policyAsk.all, /outside agents, marked "outside agent" in Available models/);
        assert.match(policyAsk.all, /Do not choose one unless the user asks for it by name/);
        assert.match(policyAsk.all, /relay messages for it with route_message and do not expect progress updates/);
        assert.match(policyAsk.all, /outside\/agent \(outside agent\)/);
        outsideAnswer = "Continue";
        await host.say("start an outside thread");
        await w.state("T01", "idle");
        assert.equal((await w.thread("T01")).thread.model, "outside/agent");
        const dialogs = host.dialogs.filter(isOutside).length;
        await host.say("switch it to outside");
        assert.equal(host.dialogs.filter(isOutside).length, dialogs, "an already-confirmed thread is not asked again");
        assert.equal((await w.thread("T01")).thread.model, "outside/agent");
        // /project model outside asks; Cancel keeps the default.
        outsideAnswer = "Cancel";
        const noticeCount = host.notices.length;
        await host.send("/project model outside/agent");
        await until("the cancelled default notice", () => host.notices.slice(noticeCount).some((n) => /Cancelled\. Nothing was changed/.test(n)), 10_000).catch(() => { });
        assert.equal((await w.snapshot()).project.defaultModel, "fake/script");
        assert.ok(host.dialogs.filter(isOutside).length >= dialogs + 1, "/project model showed the notice");
        outsideAnswer = "Continue";
        const defaultNotices = host.notices.length;
        await host.send("/project model outside/agent");
        await until("the new project default", async () => (await w.snapshot()).project.defaultModel === "outside/agent");
        assert.ok(host.dialogs.filter(isOutside).length >= dialogs + 2);
        await until("the default notice", () => host.notices.slice(defaultNotices).some((n) => /now use outside\/agent/.test(n)), 5000).catch(() => { });
        // /project start-task with an inherited outside default asks per thread; Cancel starts none, Continue starts one.
        outsideAnswer = "Cancel";
        const threads = (await w.snapshot()).threads.length;
        await host.send("/project start-task Inherited outside");
        await until("the inherited notice", () => host.dialogs.filter(isOutside).length >= dialogs + 3);
        await sleep(250);
        assert.equal((await w.snapshot()).threads.length, threads, "cancelling /project start-task started no thread");
        outsideAnswer = "Continue";
        await host.send("/project start-task --model outside/agent Direct outside");
        await until("the direct outside thread", async () => (await w.snapshot()).threads.some((t) => t.title === "Direct outside"));
        const direct = (await w.snapshot()).threads.find((t) => t.title === "Direct outside");
        assert.equal(direct.model, "outside/agent");
        await w.state(direct.id, "idle");
        assert.ok(host.dialogs.filter(isOutside).length >= dialogs + 4, "/project start-task --model showed the notice");
    }
    finally {
        await host.close();
        await w.close();
    }
});
