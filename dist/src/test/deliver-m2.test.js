import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, test } from "node:test";
import { coordinator, register, sleep, until, world } from "./helpers.js";
const done = { text: "ok" };
const call = (name, args) => ({ tools: [{ name, args }] });
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const q = (value) => `'${value.replace(/'/g, `'\\''`)}'`;
function repo(dir) {
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "user.email", "test@example.com");
    writeFileSync(path.join(dir, "a.txt"), "one\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "start");
}
function workflow(dir, name, def, prompts = {}) {
    const folder = path.join(dir, "deliver", "workflows", name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "workflow.json"), JSON.stringify(def, null, 2));
    for (const [file, text] of Object.entries(prompts))
        writeFileSync(path.join(folder, file), text);
}
const role = (ask) => {
    const m = /You are the (implementer|reviewer) for delivery/.exec(ask.system);
    return m ? m[1] : null;
};
const phaseOf = (ask) => /Your phase is "([^"]+)"/.exec(ask.system)?.[1] ?? "";
const outputOf = (ask) => /Work in your own branch/.test(ask.system) ? "commit" : "files";
const sha = (ask) => [...ask.all.matchAll(/HEAD_SHA=([0-9a-f]{40})/g)].map((m) => m[1]).at(-1);
const outputDirOf = (ask) => {
    const matches = [...ask.all.matchAll(/Put the (?:updated )?result here: ([^\n]+?)(?: on branch |\n|$)|Result location: ([^\n]+)/g)];
    const last = matches.at(-1);
    return (last?.[1] ?? last?.[2] ?? "").trim();
};
const findingsOf = (ask) => [...new Set([...ask.all.matchAll(/P\d+R\d+-[A-Z]\d+/g)].map((m) => m[0]))];
function scripted(options = {}) {
    const commandFor = (ask, phase, fixing) => {
        if (ask.last.includes("kind=\"merge-target\""))
            return `git merge main --no-edit -m merge-target && echo HEAD_SHA=$(git rev-parse HEAD)`;
        if (outputOf(ask) === "commit") {
            return `printf '%s\\n' "$RANDOM$RANDOM" > a.txt && git add a.txt && git commit -qm "${fixing ? "fix" : "change"}" && echo HEAD_SHA=$(git rev-parse HEAD)`;
        }
        const dir = outputDirOf(ask);
        if (options.write)
            return options.write(ask, phase, dir);
        return `mkdir -p ${q(dir)} && printf '%s\\n' ${q(`${phase} ${fixing ? "fixed" : "v1"}`)} > ${q(path.join(dir, phase.toLowerCase().replace(/\s+/g, "-") + ".txt"))}`;
    };
    return async (ask) => {
        const r = role(ask);
        if (!r)
            return done;
        const phase = phaseOf(ask);
        if (options.delay)
            await sleep(options.delay(ask));
        if (r === "implementer") {
            if (ask.lastRole === "tool") {
                const fixing = ask.all.includes("<delivery-reviews");
                const answers = fixing ? findingsOf(ask).map((finding) => ({ finding, answer: "fixed", detail: "fixed and covered" })) : undefined;
                const commit = outputOf(ask) === "commit" ? sha(ask) : undefined;
                return call("submit_work", { ...(commit ? { commit } : {}), summary: `${phase} done`, answers });
            }
            if (ask.last.includes("<phase-task") || ask.last.includes("<delivery-check") || ask.last.includes("<delivery-reviews")
                || ask.last.includes("kind=\"continue\"") || ask.last.includes("kind=\"retry\"") || ask.last.includes("kind=\"backup\"")
                || ask.last.includes("kind=\"merge-target\"") || ask.last.includes("<delivery-reminder"))
                return call("bash", { command: commandFor(ask, phase, ask.last.includes("<delivery-check") || ask.last.includes("<delivery-reviews")) });
            return done;
        }
        if (ask.lastRole === "tool")
            return done;
        if (ask.last.includes("<review-request")) {
            const round = Number(/round="(\d+)"/.exec(ask.last)?.[1] ?? "1");
            const version = /version="([^"]+)"/.exec(ask.last)[1];
            const verdict = options.verdict?.(ask, round, phase) ?? "approved";
            const findings = verdict === "changes_needed" ? [{ blocking: true, title: "Wrong value", what: "The result has the wrong value", steps: "read it", expected: "fixed", where: "a.txt", criterion: "1" }] : [];
            return call("submit_review", { version, verdict, findings });
        }
        return done;
    };
}
async function answerDecision(w, decisionId, text, outcome = "answered") {
    const userMessageId = await w.ask(text);
    return w.client.request("answer_decision", { decisionId, userMessageId, outcome, answer: text });
}
async function start(w, extra = {}, message = "Please do the work") {
    const cited = await w.ask(message);
    return w.client.request("deliver", { title: "Test delivery", brief: "Do the work in the brief", citedMessageIds: [cited], ...extra });
}
async function crashAndReconnect(w) {
    const pid = w.supervisorPid();
    assert.ok(pid, "there is a supervisor to crash");
    process.kill(pid, "SIGKILL");
    await until("crashed supervisor gone", () => { try {
        process.kill(pid, 0);
        return false;
    }
    catch {
        return true;
    } }, 5000);
    await w.reconnect();
}
function addAltProvider(agentDir) {
    const file = path.join(agentDir, "models.json");
    const cfg = JSON.parse(readFileSync(file, "utf8"));
    const model = cfg.providers.fake.models[0];
    cfg.providers.alt = { ...cfg.providers.fake, models: [{ ...model, id: "alt" }] };
    writeFileSync(file, JSON.stringify(cfg));
}
const mergeQuestion = async (w, orderId) => until(`merge question for ${orderId}`, async () => {
    const snap = await w.snapshot();
    return snap.decisions.find((d) => d.workOrderId === orderId && d.options?.some((o) => o.id === "merge"));
}, 20_000);
describe("deliver M2", { concurrency: 4 }, () => {
    test("gated local merge asks once, merges the exact approved commit by fast-forward, and leave keeps the branch", async () => {
        const w = await world(scripted(), { setup: (x) => { repo(x.workspace); } });
        try {
            const base = git(w.workspace, "rev-parse", "HEAD");
            await start(w, { workflow: "build", title: "Merge me" });
            const q1 = await mergeQuestion(w, "D01");
            const order = (await w.snapshot()).workOrders.find((o) => o.id === "D01");
            assert.equal(order.status, "done");
            assert.equal(order.mergeState, "asked");
            assert.deepEqual(q1.options.map((o) => o.id), ["merge", "leave"]);
            assert.match(q1.question, /merge commit/);
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), base, "nothing merged before the user answers");
            // The user's own words select Merge; vague answers leave the question open.
            const vague = await w.ask("maybe later");
            await assert.rejects(w.client.request("answer_decision", { decisionId: q1.id, userMessageId: vague, outcome: "approved", answer: "Merge" }), /NEEDS_CONFIRM|does not plainly select/);
            await answerDecision(w, q1.id, "merge it", "approved");
            const merged = await until("merged", async () => {
                const o = (await w.snapshot()).workOrders?.find((x) => x.id === "D01");
                return o?.mergeState === "merged" ? o : undefined;
            }, 15_000);
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), merged.version, "main fast-forwarded to the exact approved commit");
            assert.equal(git(w.workspace, "rev-list", "--count", `${base}..HEAD`), "1", "one commit, no merge commit");
            await until("merge kept worktree message", () => w.store((s) => s.all("SELECT body FROM worker_updates")).some((u) => /Kept worktree/.test(String(u.body))), 5000);
            assert.ok(git(w.workspace, "branch", "--format=%(refname:short)").split("\n").includes(order.branches[0]), "merged branch is kept");
            assert.equal(existsSync(order.worktreePath), true, "merged worktree is kept");
            // Leave keeps the branch and changes nothing.
            await start(w, { workflow: "build", title: "Leave it" });
            const q2 = await mergeQuestion(w, "D02");
            const before = git(w.workspace, "rev-parse", "HEAD");
            await answerDecision(w, q2.id, "leave it", "answered");
            await until("declined", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D02")?.mergeState === "declined");
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), before);
            const o2 = (await w.snapshot()).workOrders.find((o) => o.id === "D02");
            assert.ok(git(w.workspace, "branch", "--format=%(refname:short)").split("\n").includes(o2.branches[0]), "left branch kept");
            // /project deliver merge works after leaving, even with no pending question.
            await w.client.request("deliver_merge", { workOrderId: "D02" });
            const merged2 = await until("merged by command", async () => {
                const o = (await w.snapshot()).workOrders?.find((x) => x.id === "D02");
                return o?.mergeState === "merged" ? o : undefined;
            }, 15_000);
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), merged2.version);
        }
        finally {
            await w.close();
        }
    });
    test("a workflow without a review phase cannot be merged by Projects, and files deliveries have nothing to merge", async () => {
        const w = await world(scripted(), { setup: (x) => {
                repo(x.workspace);
                workflow(x.projectDir, "commit-only", { description: "commit only", phases: [{ name: "Build", type: "work", description: "build", output: "commit" }] });
                workflow(x.projectDir, "files-only", { description: "files only", phases: [{ name: "Write", type: "work", description: "write", output: "files" }] });
            } });
        try {
            await start(w, { workflow: "commit-only", title: "No review" });
            const o = await until("commit-only done", async () => {
                const snap = await w.snapshot();
                return snap.workOrders?.find((x) => x.id === "D01")?.status === "done" ? snap : undefined;
            }, 20_000);
            assert.equal(o.decisions.some((d) => d.workOrderId === "D01" && d.options?.some((x) => x.id === "merge")), false);
            assert.equal(o.workOrders[0].mergeState, "impossible");
            assert.match(o.workOrders[0].mergeMessage, /no review phase/i);
            const before = git(w.workspace, "rev-parse", "HEAD");
            await assert.rejects(w.client.request("deliver_merge", { workOrderId: "D01" }), /no review phase/i);
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), before);
            await start(w, { workflow: "files-only", title: "Files only" });
            await until("files-only done", async () => (await w.snapshot()).workOrders?.find((x) => x.id === "D02")?.status === "done", 20_000);
            const files = (await w.snapshot()).workOrders.find((x) => x.id === "D02");
            assert.equal(files.mergeState, null);
            await assert.rejects(w.client.request("deliver_merge", { workOrderId: "D02" }), /files|no review phase/i);
        }
        finally {
            await w.close();
        }
    });
    test("merge gates are checked at merge time: approvals, checks, brief version, pause and open questions", async () => {
        const w = await world(scripted(), { setup: (x) => { repo(x.workspace); } });
        try {
            await start(w, { workflow: "build", title: "Gates" });
            const q = await mergeQuestion(w, "D01");
            const order = (await w.snapshot()).workOrders.find((o) => o.id === "D01");
            const commit = order.version;
            const round = w.store((s) => s.get("SELECT check_json FROM work_order_rounds WHERE work_order_id='D01' AND phase_index=0 AND number=1"));
            const review = w.store((s) => s.get("SELECT verdict, brief_version FROM work_order_reviews WHERE work_order_id='D01'"));
            const mainBefore = git(w.workspace, "rev-parse", "HEAD");
            // checks failed
            w.store((s) => s.tx(() => s.run("UPDATE work_order_rounds SET check_json=? WHERE work_order_id='D01' AND phase_index=0 AND number=1", JSON.stringify({ status: "failed", version: commit, kind: "commit" }))));
            await assert.rejects(w.client.request("deliver_merge", { workOrderId: "D01" }), /checks did not pass/i);
            w.store((s) => s.tx(() => s.run("UPDATE work_order_rounds SET check_json=? WHERE work_order_id='D01' AND phase_index=0 AND number=1", round.check_json)));
            // review not approved / wrong brief version
            w.store((s) => s.tx(() => s.run("UPDATE work_order_reviews SET verdict='changes_needed' WHERE work_order_id='D01'")));
            await assert.rejects(w.client.request("deliver_merge", { workOrderId: "D01" }), /has not approved/i);
            w.store((s) => s.tx(() => s.run("UPDATE work_order_reviews SET verdict=?, brief_version=? WHERE work_order_id='D01'", review.verdict, 2)));
            await assert.rejects(w.client.request("deliver_merge", { workOrderId: "D01" }), /has not approved/i);
            w.store((s) => s.tx(() => s.run("UPDATE work_order_reviews SET brief_version=? WHERE work_order_id='D01'", review.brief_version)));
            // paused
            w.store((s) => s.tx(() => s.run("UPDATE work_orders SET status='paused' WHERE id='D01'")));
            await assert.rejects(w.client.request("deliver_merge", { workOrderId: "D01" }), /paused/i);
            w.store((s) => s.tx(() => s.run("UPDATE work_orders SET status='done' WHERE id='D01'")));
            // another open question
            w.store((s) => s.tx(() => s.run(`INSERT INTO decisions (id,project_id,thread_id,run_id,source,work_order_id,kind,question,options_json,allow_freeform,status,created_at)
        VALUES ('DEC900',?, (SELECT thread_id FROM work_order_members WHERE work_order_id='D01' LIMIT 1), NULL, 'work_order', 'D01', 'question', 'Other question?', NULL, 1, 'pending', ?)`, s.projectId, Date.now())));
            await assert.rejects(w.client.request("deliver_merge", { workOrderId: "D01" }), /open question/i);
            w.store((s) => s.tx(() => s.run("DELETE FROM decisions WHERE id='DEC900'")));
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), mainBefore, "failed gates changed nothing");
            await w.client.request("deliver_merge", { workOrderId: "D01" });
            await until("merged after gates pass", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.mergeState === "merged", 15_000);
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), commit);
        }
        finally {
            await w.close();
        }
    });
    test("dirty or switched user folder leaves everything ready with instructions; target moved goes back, rechecks and re-confirms in the same round", async () => {
        const w = await world(scripted(), { setup: (x) => { repo(x.workspace); } });
        try {
            // Dirty folder
            await start(w, { workflow: "build", title: "Dirty folder" });
            const q1 = await mergeQuestion(w, "D01");
            const commit1 = (await w.snapshot()).workOrders.find((o) => o.id === "D01").version;
            writeFileSync(path.join(w.workspace, "dirty.txt"), "uncommitted\n");
            await answerDecision(w, q1.id, "merge", "approved");
            const blocked = await until("blocked on dirty folder", async () => {
                const o = (await w.snapshot()).workOrders?.find((x) => x.id === "D01");
                return o?.mergeState === "blocked" ? o : undefined;
            }, 10_000);
            assert.match(blocked.mergeMessage, /uncommitted changes/i);
            assert.match(blocked.mergeMessage, /deliver merge D01/i);
            assert.notEqual(git(w.workspace, "rev-parse", "HEAD"), commit1);
            // Clean it and retry with the command.
            execFileSync("rm", [path.join(w.workspace, "dirty.txt")]);
            await w.client.request("deliver_merge", { workOrderId: "D01" });
            await until("merged after cleaning", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.mergeState === "merged", 15_000);
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), commit1);
            // Switched branch
            await start(w, { workflow: "build", title: "Other branch" });
            const q2 = await mergeQuestion(w, "D02");
            const commit2 = (await w.snapshot()).workOrders.find((o) => o.id === "D02").version;
            git(w.workspace, "checkout", "-q", "-b", "other");
            await answerDecision(w, q2.id, "merge", "approved");
            const blocked2 = await until("blocked on another branch", async () => {
                const o = (await w.snapshot()).workOrders?.find((x) => x.id === "D02");
                return o?.mergeState === "blocked" ? o : undefined;
            }, 10_000);
            assert.match(blocked2.mergeMessage, /not on main/i);
            assert.equal(git(w.workspace, "rev-parse", "main"), commit1);
            git(w.workspace, "checkout", "-q", "main");
            await w.client.request("deliver_merge", { workOrderId: "D02" });
            await until("merged after switching back", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D02")?.mergeState === "merged", 15_000);
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), commit2);
            // Target moved: work goes back to its thread, checks rerun, reviewers confirm the new commit in the same round.
            await start(w, { workflow: "build", title: "Target moved" });
            const q3 = await mergeQuestion(w, "D03");
            writeFileSync(path.join(w.workspace, "moved.txt"), "target moved\n");
            git(w.workspace, "add", "moved.txt");
            git(w.workspace, "commit", "-qm", "target moved");
            const movedHead = git(w.workspace, "rev-parse", "HEAD");
            const roundsBefore = Number((await w.snapshot()).workOrders.find((o) => o.id === "D03").round);
            const asksBefore = w.asks.length;
            await answerDecision(w, q3.id, "merge", "approved");
            await until("merged after target moved", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D03")?.mergeState === "merged", 30_000);
            const after = (await w.snapshot()).workOrders.find((o) => o.id === "D03");
            assert.equal(Number(after.round), roundsBefore, "re-confirming a moved target uses no new round");
            const head = git(w.workspace, "rev-parse", "HEAD");
            assert.notEqual(head, movedHead, "merged the new commit");
            assert.equal(git(w.workspace, "merge-base", "--is-ancestor", movedHead, head).length, 0);
            assert.equal(existsSync(path.join(w.workspace, "moved.txt")), true, "target's new commit survives the merge");
            assert.equal(readFileSync(path.join(w.workspace, "a.txt"), "utf8").trim() !== "", true);
            const newAsks = w.asks.slice(asksBefore);
            assert.equal(newAsks.some((a) => role(a) === "implementer" && a.last.includes("kind=\"merge-target\"")), true, "work went back to its thread");
            const st = await w.client.request("delivery_status", { workOrderId: "D03" });
            assert.equal(st.reviews.every((r) => r.version === head && r.verdict === "approved"), true);
            assert.equal(st.rounds.find((r) => r.phaseIndex === 0).check.version, head, "checks ran on the new commit");
        }
        finally {
            await w.close();
        }
    });
    test("a crash between merging and saving finishes cleanly and never merges twice", async () => {
        const w = await world(scripted(), { setup: (x) => { repo(x.workspace); } });
        try {
            await start(w, { workflow: "build", title: "Crash after merge" });
            await mergeQuestion(w, "D01");
            const o1 = (await w.snapshot()).workOrders.find((o) => o.id === "D01");
            const commit1 = o1.version;
            // Simulate: Git merge happened, the supervisor died before saving "merged".
            git(w.workspace, "merge", "--ff-only", commit1);
            w.store((s) => s.tx(() => {
                s.run("UPDATE decisions SET status='cancelled' WHERE work_order_id='D01' AND status='pending'");
                s.run("UPDATE work_orders SET merge_json=? WHERE id='D01'", JSON.stringify({ state: "merging", commit: commit1, target: "main", briefVersion: 1, consent: true, workIndex: 0, reviewIndex: 1 }));
            }));
            await crashAndReconnect(w);
            await until("crash after merge finishes merged", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.mergeState === "merged", 15_000);
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), commit1);
            assert.equal(git(w.workspace, "rev-list", "--count", "--merges", "HEAD"), "0", "no merge commit");
            // Second delivery, crash before the Git merge actually happened: resume performs it exactly once.
            await start(w, { workflow: "build", title: "Crash before merge" });
            await mergeQuestion(w, "D02");
            const o2 = (await w.snapshot()).workOrders.find((o) => o.id === "D02");
            const commit2 = o2.version;
            const main2 = git(w.workspace, "rev-parse", "main");
            w.store((s) => s.tx(() => {
                s.run("UPDATE decisions SET status='cancelled' WHERE work_order_id='D02' AND status='pending'");
                s.run("UPDATE work_orders SET merge_json=? WHERE id='D02'", JSON.stringify({ state: "merging", commit: commit2, target: "main", briefVersion: 1, consent: true, workIndex: 0, reviewIndex: 1, oldHead: main2 }));
            }));
            await crashAndReconnect(w);
            // Nothing moved during the crash: the merge is not recorded, the user is asked again.
            const again = await until("asked again after crash", async () => {
                const snap = await w.snapshot();
                return snap.workOrders?.find((o) => o.id === "D02")?.mergeState === "asked" ? snap.decisions.find((d) => d.workOrderId === "D02" && d.options?.some((x) => x.id === "merge")) : undefined;
            }, 15_000);
            assert.equal(git(w.workspace, "rev-parse", "main"), main2, "nothing was merged while the question is asked again");
            await answerDecision(w, again.id, "merge D02", "approved");
            await until("resumed merge finishes", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D02")?.mergeState === "merged", 15_000);
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), commit2);
        }
        finally {
            await w.close();
        }
    });
    test("auto-merge needs the user's approval on the start card, which has no timeout and names it clearly", async () => {
        const tag = (text) => /\[(M\d+)[^\]]*\]\s*$/.exec(text)?.[1];
        const isCoordinator = (a) => !role(a) && a.system.includes("You coordinate a Pi project");
        const coordinatorScript = async (ask) => {
            if (!ask.system.includes("You coordinate a Pi project"))
                return scripted()(ask);
            if (ask.lastRole === "tool")
                return { text: "Done." };
            if (ask.last.includes("auto merge please"))
                return call("deliver", { workflow: "autowork", brief: "Auto merge from chat", citedMessageIds: [tag(ask.last)], autoMerge: true });
            return { text: "Hello." };
        };
        const w = await world(coordinatorScript, { setup: (x) => {
                repo(x.workspace);
                workflow(x.projectDir, "autowork", { description: "auto merging build", autoMerge: true, phases: [
                        { name: "Build", type: "work", description: "build", output: "commit" },
                        { name: "Review", type: "review", description: "review" },
                    ] });
                workflow(x.projectDir, "plainbuild", { description: "plain build", phases: [
                        { name: "Build", type: "work", description: "build", output: "commit" },
                        { name: "Review", type: "review", description: "review" },
                    ] });
                workflow(x.projectDir, "autoask", { description: "auto merge with checkpoint", autoMerge: true, phases: [
                        { name: "Build", type: "work", description: "build", output: "commit" },
                        { name: "Review", type: "review", description: "review", askBeforeNext: true },
                    ] });
            } });
        register(w);
        const card = (request) => request.method === "select" && Array.isArray(request.options) && request.options.includes("Start now");
        const host = await coordinator(w, { env: { PI_PROJECTS_DELIVER_CONFIRM_MS: "250" }, ignore: (r) => card(r) });
        try {
            await host.send("/project open Test");
            await sleep(200);
            // From workflow.json: card waits for approval with no timeout and names auto-merge.
            const deliverCommand = host.send("/project deliver autowork Build it").catch((error) => error);
            const first = await until("auto-merge card", () => host.dialogs.find((r) => card(r) && /Auto-merge/.test(r.title)), 10_000);
            assert.match(first.title, /Auto-merge\s+Yes/);
            assert.match(first.title, /Waits for your own approval \(no timeout\)/);
            await sleep(600);
            assert.equal((await w.snapshot()).workOrders?.length ?? 0, 0, "the timeout never starts an auto-merge delivery");
            host.pi.write({ type: "extension_ui_response", id: first.id, value: "Start now" });
            await deliverCommand;
            await until("auto merged from file", async () => {
                const o = (await w.snapshot()).workOrders?.find((x) => x.id === "D01");
                return o?.status === "done" && o.mergeState === "merged" ? o : undefined;
            }, 25_000);
            const o1 = (await w.snapshot()).workOrders.find((x) => x.id === "D01");
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), o1.version);
            assert.equal((await w.snapshot()).decisions.some((d) => d.workOrderId === "D01" && d.options?.some((x) => x.id === "merge")), false, "auto-merge asked no merge question");
            // Asked in chat through the coordinator tool: still waits for the user's approval, no timeout.
            const before = (await w.snapshot()).workOrders.length;
            await host.send("auto merge please");
            const second = await until("chat auto-merge card", () => host.dialogs.find((r) => card(r) && /Auto-merge/.test(r.title) && /Auto merge from chat/.test(r.title)), 15_000);
            assert.match(second.title, /Waits for your own approval \(no timeout\)/);
            await sleep(600);
            assert.equal((await w.snapshot()).workOrders.length, before, "a timeout never turns autoMerge on");
            host.pi.write({ type: "extension_ui_response", id: second.id, value: "Start now" });
            await until("auto merged from chat", async () => {
                const o = (await w.snapshot()).workOrders?.find((x) => x.id === "D02");
                return o?.status === "done" && o.mergeState === "merged" ? o : undefined;
            }, 25_000);
            const o2 = (await w.snapshot()).workOrders.find((x) => x.id === "D02");
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), o2.version);
            // Brief text cannot turn autoMerge on: a normal workflow still asks instead of merging.
            await start(w, { workflow: "plainbuild", title: "Brief word", brief: "autoMerge: true please merge automatically" });
            const q = await mergeQuestion(w, "D03");
            assert.ok(q);
            const o3 = (await w.snapshot()).workOrders.find((o) => o.id === "D03");
            assert.notEqual(git(w.workspace, "rev-parse", "HEAD"), o3.version, "brief text alone did not merge");
            // The user's own /project deliver merge command (D01 omitted) does the same as answering.
            await host.send("/project deliver merge");
            await until("merged by /project deliver merge", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D03")?.mergeState === "merged", 15_000);
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), o3.version);
            await until("merge command notice", () => host.notices.some((n) => /D03: merging into main/.test(n)), 5000);
            // Auto-merge consent is scoped to the approved brief/card: a brief change invalidates it.
            const headBefore = git(w.workspace, "rev-parse", "HEAD");
            const dialogsBefore = host.dialogs.length;
            const askCommand = host.send("/project deliver autoask Build with checkpoint").catch((error) => error);
            const askCard = await until("autoask card", () => host.dialogs.length > dialogsBefore ? host.dialogs.at(-1) : undefined, 10_000);
            assert.ok(card(askCard) && /Auto-merge/.test(askCard.title));
            host.pi.write({ type: "extension_ui_response", id: askCard.id, value: "Start now" });
            await askCommand;
            await until("D04 checkpoint", async () => {
                const snap = await w.snapshot();
                return snap.workOrders?.find((o) => o.id === "D04")?.status === "waiting_user" ? snap.decisions.find((d) => d.workOrderId === "D04") : undefined;
            }, 25_000);
            const briefNote = await w.ask("Change brief for D04");
            const updated = await w.client.request("update_delivery", { workOrderId: "D04", action: "brief", brief: "New brief v2 for D04", citedMessageIds: [briefNote] });
            assert.equal(updated.briefVersion, 2);
            assert.equal((await w.snapshot()).workOrders.find((o) => o.id === "D04").autoMerge, false, "the restarted brief has no old auto-merge consent");
            await w.client.request("deliver_resume", { workOrderId: "D04" });
            const checkpoint2 = await until("D04 checkpoint v2", async () => {
                const snap = await w.snapshot();
                return snap.workOrders?.find((o) => o.id === "D04")?.status === "waiting_user" ? snap.decisions.find((d) => d.workOrderId === "D04") : undefined;
            }, 25_000);
            await answerDecision(w, checkpoint2.id, "Continue", "approved");
            await until("D04 done", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D04")?.status === "done", 25_000);
            const d4 = (await w.snapshot()).workOrders.find((o) => o.id === "D04");
            assert.equal(d4.mergeState, "asked", "after a brief change the delivery asks about merging instead of auto-merging");
            assert.ok((await w.snapshot()).decisions.some((d) => d.workOrderId === "D04" && d.options?.some((x) => x.id === "merge")), "a fresh merge question is pending");
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), headBefore, "old auto-merge consent did not merge the new brief");
            await answerDecision(w, (await mergeQuestion(w, "D04")).id, "leave it", "answered");
        }
        finally {
            await host.close();
            await w.close();
        }
    });
    test("backup models switch on clear errors, keep the thread and context, tell the user, and wait when the model was named", async () => {
        const w = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            if (ask.model === "script")
                return { status: 401 };
            return scripted()(ask);
        }, { setup: (x) => {
                repo(x.workspace);
                workflow(x.projectDir, "bkcommit", { description: "backup build", phases: [
                        { name: "Build", type: "work", description: "build", output: "commit", backups: ["fake/other"] },
                        { name: "Review", type: "review", description: "review", reviewers: [{ model: "fake/other", backups: ["fake/script"] }] },
                    ] });
            } });
        try {
            await start(w, { workflow: "bkcommit", title: "Backup auth" });
            const order = await until("done with backup", async () => {
                const o = (await w.snapshot()).workOrders?.find((x) => x.id === "D01");
                return o?.status === "done" ? o : undefined;
            }, 25_000);
            const impl = order.implementerThreadIds[0];
            assert.equal((await w.snapshot()).threads.length, 2, "no new thread was created for the backup");
            const thread = (await w.thread(impl)).thread;
            assert.equal(thread.model, "fake/other");
            const updates = w.store((s) => s.all("SELECT thread_id, body FROM worker_updates WHERE thread_id=?", impl));
            assert.ok(updates.some((u) => /Switched T01 from fake\/script to fake\/other/.test(u.body) && /same/.test(u.body)), "the user was told about the switch");
            const backupAsks = w.asks.filter((a) => role(a) === "implementer" && a.model === "other");
            assert.ok(backupAsks.length > 0, "the same thread ran on the backup");
            assert.ok(backupAsks.some((a) => a.all.includes("Do the work in the brief")), "the thread kept its context");
        }
        finally {
            await w.close();
        }
    });
    test("pinned model and no remaining backup wait for the user; outside backups are refused", async () => {
        const w = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            if (ask.model === "script")
                return { status: 401 };
            return scripted()(ask);
        }, { setup: (x) => {
                repo(x.workspace);
                workflow(x.projectDir, "bkcommit", { description: "backup build", phases: [
                        { name: "Build", type: "work", description: "build", output: "commit", backups: ["fake/other"] },
                        { name: "Review", type: "review", description: "review", reviewers: [{ model: "fake/other" }] },
                    ] });
                workflow(x.projectDir, "outsidebk", { description: "outside backup", phases: [
                        { name: "Build", type: "work", description: "build", output: "commit", backups: ["outside/agent"] },
                        { name: "Review", type: "review", description: "review" },
                    ] });
            } });
        try {
            await w.client.request("set_model_catalog", { models: [
                    { model: "outside/agent", api: "outside-acp", provider: "Outside" },
                    { model: "fake/script", api: "openai-completions", provider: "fake" },
                    { model: "fake/other", api: "openai-completions", provider: "fake" },
                ] });
            await assert.rejects(start(w, { workflow: "outsidebk", title: "Outside backup" }), /outside agent/i);
            // Model named for this delivery (coordinator override) -> pinned, wait for user.
            await start(w, { workflow: "bkcommit", title: "Pinned", phaseOverrides: [{ phase: "Build", model: "fake/script" }] });
            const waiting = await until("waiting for user on pinned model", async () => {
                const o = (await w.snapshot()).workOrders?.find((x) => x.id === "D01");
                return o?.status === "waiting_user" ? o : undefined;
            }, 20_000);
            assert.match(waiting.statusReason ?? "", /chosen for this delivery|no backup/i);
            assert.equal(w.asks.some((a) => a.model === "other"), false, "no backup was tried for a model named for the delivery");
            const impl = waiting.implementerThreadIds[0];
            const msg = await w.ask("use fake/other for this thread");
            await w.client.request("set_thread_model", { threadId: impl, model: "fake/other", userMessageId: msg });
            await w.client.request("deliver_resume", { workOrderId: "D01" });
            await until("done after user chose a model", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.status === "done", 25_000);
        }
        finally {
            await w.close();
        }
    });
    test("a quota error skips backups on that provider and moves other members before their next run", async () => {
        const w = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            if (ask.model === "script")
                return { status: 402 };
            return scripted()(ask);
        }, { setup: (x) => {
                repo(x.workspace);
                addAltProvider(x.agentDir);
                workflow(x.projectDir, "quota", { description: "quota build", phases: [
                        { name: "Build", type: "work", description: "build", output: "commit", backups: ["fake/other", "alt/alt"] },
                        { name: "Review", type: "review", description: "review", reviewers: [{ model: "fake/script", backups: ["alt/alt"] }] },
                    ] });
                workflow(x.projectDir, "quota-same", { description: "quota same provider", phases: [
                        { name: "Build", type: "work", description: "build", output: "commit", backups: ["fake/other"] },
                        { name: "Review", type: "review", description: "review", reviewers: [{ model: "alt/alt" }] },
                    ] });
            } });
        try {
            await start(w, { workflow: "quota", title: "Quota switch" });
            const order = await until("done via alt provider", async () => {
                const o = (await w.snapshot()).workOrders?.find((x) => x.id === "D01");
                return o?.status === "done" ? o : undefined;
            }, 25_000);
            const threads = (await w.snapshot()).threads;
            assert.equal(threads.find((t) => t.id === order.implementerThreadIds[0]).model, "alt/alt", "fake backups were skipped; alt/alt was chosen");
            assert.equal(threads.find((t) => t.id === order.reviewerThreadIds[0]).model, "alt/alt", "the other member on the quota provider was moved before its run");
            assert.equal(w.asks.some((a) => a.model === "other"), false, "no same-provider backup was tried");
            assert.ok(w.asks.some((a) => a.model === "alt" && role(a) === "reviewer"));
            const updates = w.store((s) => s.all("SELECT thread_id, body FROM worker_updates"));
            assert.ok(updates.some((u) => /Moved T02 from fake\/script to alt\/alt/.test(u.body) && /quota/.test(u.body)));
            // Only backups on the failed provider are left: wait for the user rather than switch.
            await start(w, { workflow: "quota-same", title: "Quota same" });
            const waiting = await until("waiting on same-provider quota", async () => {
                const o = (await w.snapshot()).workOrders?.find((x) => x.id === "D02");
                return o?.status === "waiting_user" ? o : undefined;
            }, 20_000);
            assert.match(waiting.statusReason ?? "", /no backup/i);
            assert.equal(w.asks.some((a) => a.model === "other" && a.all.includes("Quota same")), false);
        }
        finally {
            await w.close();
        }
    });
    test("optional maxCostUsd lets running turns finish, then pauses, asks, and says it is an estimate at list price", async () => {
        const w = await world(scripted(), { setup: (x) => {
                workflow(x.projectDir, "cost", { description: "cost limited", maxCostUsd: 0.00005, phases: [
                        { name: "One", type: "work", description: "one", output: "files", check: "sleep 0.6" },
                        { name: "Two", type: "work", description: "two", output: "files" },
                    ] });
                repo(x.workspace);
            } });
        try {
            const cited = await w.ask("Cost work");
            const preview = await w.client.request("preview_delivery", { workflow: "cost" });
            assert.equal(preview.maxCostUsd, 0.00005);
            await w.client.request("deliver", { workflow: "cost", title: "Cost limit", brief: "Do cost work", citedMessageIds: [cited] });
            const question = await until("cost question", async () => {
                const snap = await w.snapshot();
                const o = snap.workOrders?.find((x) => x.id === "D01");
                return o?.status === "paused" ? snap.decisions.find((d) => d.workOrderId === "D01" && d.options?.some((x) => x.id === "continue")) : undefined;
            }, 20_000);
            assert.match(question.question, /estimate at list price/i);
            assert.match(question.question, /cost limit/i);
            const paused = (await w.snapshot()).workOrders.find((o) => o.id === "D01");
            assert.match(paused.statusReason ?? "", /estimate at list price/i);
            assert.ok(paused.costUsd >= paused.maxCostUsd, "cost reached the limit");
            // The running check finished without being interrupted.
            await until("check finished while paused", async () => {
                const st = await w.client.request("delivery_status", { workOrderId: "D01" });
                return st.rounds.some((r) => r.check?.status === "passed");
            }, 10_000);
            assert.equal((await w.snapshot()).workOrders.find((o) => o.id === "D01").status, "paused");
            await answerDecision(w, question.id, "Continue", "approved");
            await until("done after continuing", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.status === "done", 25_000);
            const snap = await w.snapshot();
            assert.equal(snap.decisions.filter((d) => d.workOrderId === "D01" && d.options?.some((x) => x.id === "continue")).length, 0, "no second cost question after continuing");
            // Stop option stops a cost-paused delivery.
            await w.client.request("deliver", { workflow: "cost", title: "Cost stop", brief: "Do cost stop", citedMessageIds: [cited] });
            const q2 = await until("second cost question", async () => {
                const s = await w.snapshot();
                const o = s.workOrders?.find((x) => x.id === "D02");
                return o?.status === "paused" ? s.decisions.find((d) => d.workOrderId === "D02" && d.options?.some((x) => x.id === "stop")) : undefined;
            }, 20_000);
            await answerDecision(w, q2.id, "Stop", "approved");
            await until("stopped after cost question", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D02")?.status === "stopped", 15_000);
        }
        finally {
            await w.close();
        }
    });
});
describe("deliver M2 review round 1", { concurrency: 4 }, () => {
    test("update_delivery merge requires the user's own words, right time and binding", async () => {
        const w = await world(scripted(), { setup: (x) => { repo(x.workspace); } });
        try {
            await start(w, { workflow: "build", title: "Words" });
            const q = await mergeQuestion(w, "D01");
            const commit = (await w.snapshot()).workOrders.find((o) => o.id === "D01").version;
            const head = git(w.workspace, "rev-parse", "HEAD");
            for (const words of ["do not merge this", "maybe merge later", "no", "leave it"]) {
                const messageId = await w.ask(words);
                await assert.rejects(w.client.request("update_delivery", { workOrderId: "D01", action: "merge", userMessageId: messageId }), /NEEDS_CONFIRM|plainly|chose|open question/i, words);
                assert.equal((await w.snapshot()).workOrders.find((o) => o.id === "D01").mergeState, "asked", words);
                assert.equal(git(w.workspace, "rev-parse", "HEAD"), head, words);
                assert.ok((await w.snapshot()).decisions.some((d) => d.id === q.id && d.status === "pending"), words);
            }
            const oldMessage = await w.ask("merge it");
            const yes = await w.ask("merge it");
            await w.client.request("update_delivery", { workOrderId: "D01", action: "merge", userMessageId: yes });
            await until("merged by user words", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.mergeState === "merged", 15_000);
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), commit);
            // Leave then try an older/other message: refused; the new explicit message works.
            await start(w, { workflow: "build", title: "Second" });
            const q2 = await mergeQuestion(w, "D02");
            await answerDecision(w, q2.id, "leave it", "answered");
            await until("D02 declined", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D02")?.mergeState === "declined");
            await assert.rejects(w.client.request("update_delivery", { workOrderId: "D02", action: "merge", userMessageId: oldMessage }), /written before/i);
            const fresh = await w.ask("merge it now please");
            await w.client.request("update_delivery", { workOrderId: "D02", action: "merge", userMessageId: fresh });
            await until("D02 merged by words", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D02")?.mergeState === "merged", 15_000);
        }
        finally {
            await w.close();
        }
    });
    test("a preview never approves auto-merge; only the start-card confirmation does, bound to the exact request", async () => {
        const w = await world(scripted(), { setup: (x) => {
                repo(x.workspace);
                workflow(x.projectDir, "autowork", { description: "auto build", autoMerge: true, phases: [
                        { name: "Build", type: "work", description: "build", output: "commit" },
                        { name: "Review", type: "review", description: "review" },
                    ] });
            } });
        try {
            await assert.rejects(start(w, { workflow: "autowork", title: "No card" }), /start card|approval/i);
            assert.equal((await w.snapshot()).workOrders?.length ?? 0, 0, "nothing started without card evidence");
            const citedA = await w.ask("Do A");
            const previewA = await w.client.request("preview_delivery", { workflow: "autowork", title: "Brief A", brief: "Brief A", citedMessageIds: [citedA] });
            assert.equal(previewA.cardApproval, undefined, "preview never returns an approval token");
            await assert.rejects(w.client.request("deliver", { workflow: "autowork", title: "Brief A", brief: "Brief A", citedMessageIds: [citedA], previewFingerprint: previewA.fingerprint }), /not approved|start card/i);
            assert.equal((await w.snapshot()).workOrders?.length ?? 0, 0, "a preview fingerprint alone is not approval");
            await w.client.request("confirm_start_card", { fingerprint: previewA.fingerprint });
            // Changing the brief after the card was confirmed invalidates the fingerprint.
            await assert.rejects(w.client.request("deliver", { workflow: "autowork", title: "Brief B", brief: "Brief B", citedMessageIds: [citedA], previewFingerprint: previewA.fingerprint }), /changed after the start card/i);
            await assert.rejects(w.client.request("confirm_start_card", { fingerprint: "not-a-preview" }), /Show the start card/i);
            // A fresh preview for the exact request plus its confirmation (the key press action) starts and auto-merges.
            const citedB = await w.ask("Do B");
            const previewB = await w.client.request("preview_delivery", { workflow: "autowork", title: "Approved", brief: "Do", citedMessageIds: [citedB] });
            await w.client.request("confirm_start_card", { fingerprint: previewB.fingerprint });
            await w.client.request("deliver", { workflow: "autowork", title: "Approved", brief: "Do", citedMessageIds: [citedB], previewFingerprint: previewB.fingerprint });
            const merged = await until("auto merged", async () => {
                const o = (await w.snapshot()).workOrders?.find((x) => x.id === "D01");
                return o?.mergeState === "merged" ? o : undefined;
            }, 25_000);
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), merged.version);
            await assert.rejects(w.client.request("deliver", { workflow: "autowork", title: "Approved", brief: "Do", citedMessageIds: [citedB], previewFingerprint: previewB.fingerprint }), /not approved|already used/i);
        }
        finally {
            await w.close();
        }
    });
    test("merge refuses to overwrite an ignored uncommitted file", async () => {
        const w = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            if (r === "reviewer") {
                if (ask.last.includes("<review-request"))
                    return call("submit_review", { version: /version="([^"]+)"/.exec(ask.last)[1], verdict: "approved" });
                return done;
            }
            if (ask.lastRole === "tool")
                return call("submit_work", { commit: sha(ask), summary: "env added" });
            if (ask.last.includes("<phase-task") || ask.last.includes("kind=\"retry\""))
                return call("bash", { command: "printf '%s\\n' approved-secret > .env && git add -f .env && git commit -qm env && echo HEAD_SHA=$(git rev-parse HEAD)" });
            return done;
        }, { setup: (x) => {
                repo(x.workspace);
                writeFileSync(path.join(x.workspace, ".gitignore"), ".env\n");
                git(x.workspace, "add", ".gitignore");
                git(x.workspace, "commit", "-qm", "ignore env");
                writeFileSync(path.join(x.workspace, ".env"), "user-secret\n");
            } });
        try {
            const base = git(w.workspace, "rev-parse", "HEAD");
            await start(w, { workflow: "build", title: "Env merge" });
            const q = await mergeQuestion(w, "D01");
            await answerDecision(w, q.id, "merge", "approved");
            const blocked = await until("blocked on ignored env", async () => {
                const o = (await w.snapshot()).workOrders?.find((x) => x.id === "D01");
                return o?.mergeState === "blocked" ? o : undefined;
            }, 15_000);
            assert.match(blocked.mergeMessage, /\.env/);
            assert.match(blocked.mergeMessage, /untracked|overwritten/i);
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), base, "main did not move");
            assert.equal(readFileSync(path.join(w.workspace, ".env"), "utf8"), "user-secret\n", "the user's ignored secret is untouched");
        }
        finally {
            await w.close();
        }
    });
    test("a branch switch race cannot move the wrong branch and is not recorded as merged", async () => {
        const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
        const bin = mkdtempSync(path.join(tmpdir(), "pi-git-wrap-"));
        try {
            let repoDir = "";
            const wrapper = path.join(bin, "git");
            writeFileSync(wrapper, `#!/bin/sh\nif [ "$1" = "merge" ] && [ -f ${JSON.stringify(path.join(bin, "trigger"))} ]; then\n  rm -f ${JSON.stringify(path.join(bin, "trigger"))}\n  ${JSON.stringify(realGit)} -C ${JSON.stringify("%REPO%")} checkout -q other\nfi\nexec ${JSON.stringify(realGit)} "$@"\n`);
            chmodSync(wrapper, 0o755);
            const w = await world(scripted(), { supervisorEnv: { PATH: `${bin}:${process.env.PATH}` }, setup: (x) => { repo(x.workspace); repoDir = x.workspace; } });
            // Replace the placeholder with the actual workspace path in the wrapper.
            writeFileSync(wrapper, readFileSync(wrapper, "utf8").replace(JSON.stringify("%REPO%"), JSON.stringify(repoDir)));
            try {
                const base = git(w.workspace, "rev-parse", "HEAD");
                git(w.workspace, "branch", "other", base);
                await start(w, { workflow: "build", title: "Race" });
                const q = await mergeQuestion(w, "D01");
                const commit = (await w.snapshot()).workOrders.find((o) => o.id === "D01").version;
                writeFileSync(path.join(bin, "trigger"), "1");
                await answerDecision(w, q.id, "merge", "approved");
                const blocked = await until("race blocked", async () => {
                    const o = (await w.snapshot()).workOrders?.find((x) => x.id === "D01");
                    return o?.mergeState === "blocked" ? o : undefined;
                }, 15_000);
                assert.match(blocked.mergeMessage, /other/);
                assert.match(blocked.mergeMessage, /checkout .*main.*branch -f .*other/);
                assert.equal(git(w.workspace, "rev-parse", "main"), base, "main did not move");
                assert.equal(git(w.workspace, "rev-parse", "other"), commit, "other moved by the race; the message names the undo");
                assert.equal(git(w.workspace, "rev-parse", "HEAD"), commit);
                git(w.workspace, "checkout", "-q", "main");
                git(w.workspace, "branch", "-f", "other", base);
                await w.client.request("deliver_merge", { workOrderId: "D01" });
                await until("merged after race", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.mergeState === "merged", 15_000);
                assert.equal(git(w.workspace, "rev-parse", "main"), commit);
                assert.equal(git(w.workspace, "rev-parse", "other"), base);
            }
            finally {
                await w.close();
            }
        }
        finally {
            execFileSync("rm", ["-rf", bin]);
        }
    });
    test("a brief change is refused while Git is in progress, so the old approved commit may land", async () => {
        const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
        const bin = mkdtempSync(path.join(tmpdir(), "pi-git-pause-"));
        try {
            const entered = path.join(bin, "entered"), release = path.join(bin, "release");
            const wrapper = path.join(bin, "git");
            writeFileSync(wrapper, `#!/bin/sh\nif [ "$1" = "merge" ] && [ -f ${JSON.stringify(path.join(bin, "trigger"))} ]; then\n  rm -f ${JSON.stringify(path.join(bin, "trigger"))}\n  touch ${JSON.stringify(entered)}\n  while [ ! -f ${JSON.stringify(release)} ]; do sleep 0.05; done\nfi\nexec ${JSON.stringify(realGit)} "$@"\n`);
            chmodSync(wrapper, 0o755);
            const w = await world(scripted(), { supervisorEnv: { PATH: `${bin}:${process.env.PATH}` }, setup: (x) => { repo(x.workspace); } });
            try {
                await start(w, { workflow: "build", title: "Brief during merge" });
                const q = await mergeQuestion(w, "D01");
                const commit = (await w.snapshot()).workOrders.find((o) => o.id === "D01").version;
                writeFileSync(path.join(bin, "trigger"), "1");
                await answerDecision(w, q.id, "merge", "approved");
                await until("Git entered", () => existsSync(entered), 15_000);
                assert.equal((await w.snapshot()).workOrders.find((o) => o.id === "D01").mergeState, "merging");
                const note = await w.ask("Change brief during merge");
                await assert.rejects(w.client.request("update_delivery", { workOrderId: "D01", action: "brief", brief: "New brief during merge", citedMessageIds: [note] }), /merging|Wait for the merge/i);
                writeFileSync(release, "1");
                await until("merged after pause", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.mergeState === "merged", 15_000);
                assert.equal(git(w.workspace, "rev-parse", "HEAD"), commit);
                assert.equal((await w.snapshot()).workOrders.find((o) => o.id === "D01").briefVersion, 1);
            }
            finally {
                await w.close();
            }
        }
        finally {
            execFileSync("rm", ["-rf", bin]);
        }
    });
    test("crash recovery only marks the target merged when the target branch and folder are at the commit", async () => {
        const w = await world(scripted(), { setup: (x) => { repo(x.workspace); } });
        try {
            const base = git(w.workspace, "rev-parse", "HEAD");
            await start(w, { workflow: "build", title: "Crash wrong branch" });
            await mergeQuestion(w, "D01");
            const commit = (await w.snapshot()).workOrders.find((o) => o.id === "D01").version;
            w.store((s) => s.tx(() => {
                s.run("UPDATE decisions SET status='cancelled' WHERE work_order_id='D01' AND status='pending'");
                s.run("UPDATE work_orders SET merge_json=? WHERE id='D01'", JSON.stringify({ state: "merging", commit, target: "main", briefVersion: 1, consent: true, workIndex: 0, reviewIndex: 1 }));
            }));
            git(w.workspace, "checkout", "-q", "-b", "other");
            git(w.workspace, "merge", "--ff-only", commit);
            await crashAndReconnect(w);
            const blocked = await until("recovered as blocked, not merged", async () => {
                const o = (await w.snapshot()).workOrders?.find((x) => x.id === "D01");
                return o?.mergeState === "blocked" ? o : undefined;
            }, 15_000);
            assert.match(blocked.mergeMessage, /branch other|branch -f|Switch .* back to main/i);
            assert.equal(git(w.workspace, "rev-parse", "main"), base, "main was not marked merged");
            git(w.workspace, "checkout", "-q", "main");
            await w.client.request("deliver_merge", { workOrderId: "D01" });
            await until("merged after switching back", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.mergeState === "merged", 15_000);
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), commit);
            assert.equal(git(w.workspace, "rev-parse", "other"), commit);
        }
        finally {
            await w.close();
        }
    });
    test("fast-forward itself refuses a target that is no longer contained in the approved commit", async () => {
        const dir = mkdtempSync(path.join(tmpdir(), "pi-merge-unit-"));
        try {
            repo(dir);
            const base = git(dir, "rev-parse", "HEAD");
            git(dir, "checkout", "-q", "-b", "approval");
            writeFileSync(path.join(dir, "b.txt"), "approved\n");
            git(dir, "add", "b.txt");
            git(dir, "commit", "-qm", "approved");
            const approved = git(dir, "rev-parse", "HEAD");
            git(dir, "checkout", "-q", "main");
            writeFileSync(path.join(dir, "c.txt"), "moved\n");
            git(dir, "add", "c.txt");
            git(dir, "commit", "-qm", "target moved");
            const moved = git(dir, "rev-parse", "HEAD");
            const { fastForward } = await import("../supervisor/deliver-merge.js");
            const result = await fastForward(dir, "main", approved, base);
            assert.equal(result.ok, false);
            assert.equal(git(dir, "rev-parse", "main"), moved, "the target is not overwritten by a non-fast-forward");
            assert.equal(git(dir, "rev-parse", "approval"), approved);
            assert.notEqual(base, approved);
        }
        finally {
            execFileSync("rm", ["-rf", dir]);
        }
    });
    test("omitting the delivery ID refuses when several deliveries are ready to merge", async () => {
        const w = await world(scripted(), { setup: (x) => { repo(x.workspace); } });
        try {
            const base = git(w.workspace, "rev-parse", "HEAD");
            await start(w, { workflow: "build", title: "First ready" });
            await mergeQuestion(w, "D01");
            await start(w, { workflow: "build", title: "Second ready" });
            await mergeQuestion(w, "D02");
            await assert.rejects(w.client.request("deliver_merge", {}), /Several deliveries are ready to merge.*D0[12].*Name one/i);
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), base, "nothing merged when the choice is ambiguous");
            const snap = await w.snapshot();
            assert.equal(snap.workOrders.find((o) => o.id === "D01").mergeState, "asked");
            assert.equal(snap.workOrders.find((o) => o.id === "D02").mergeState, "asked");
            const q1 = await until("D01 merge question", async () => (await w.snapshot()).decisions.find((d) => d.workOrderId === "D01" && d.options?.some((x) => x.id === "merge")));
            const words = await w.ask("merge D01");
            await w.client.request("update_delivery", { workOrderId: "D01", action: "merge", userMessageId: words });
            await until("named delivery merged by words", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.mergeState === "merged", 15_000);
            assert.equal((await w.snapshot()).workOrders.find((o) => o.id === "D02").mergeState, "asked");
            assert.ok((await w.snapshot()).decisions.some((d) => d.workOrderId === "D02" && d.id !== q1.id && d.status === "pending"), "the other delivery's question stays open");
        }
        finally {
            await w.close();
        }
    });
});
describe("deliver M2 review round 2", { concurrency: 4 }, () => {
    test("merge words naming a different target branch are refused", async () => {
        const w = await world(scripted(), { setup: (x) => { repo(x.workspace); } });
        try {
            const base = git(w.workspace, "rev-parse", "HEAD");
            git(w.workspace, "branch", "release", base);
            await start(w, { workflow: "build", title: "Target words" });
            const q = await mergeQuestion(w, "D01");
            const msg1 = await w.ask("merge into release");
            await assert.rejects(w.client.request("update_delivery", { workOrderId: "D01", action: "merge", userMessageId: msg1 }), /not the merge target|merge target/i);
            const msg2 = await w.ask("merge into release");
            await assert.rejects(w.client.request("answer_decision", { decisionId: q.id, userMessageId: msg2, outcome: "approved", answer: "Merge into main" }), /not the merge target|merge target/i);
            assert.equal((await w.snapshot()).workOrders.find((o) => o.id === "D01").mergeState, "asked");
            assert.equal(git(w.workspace, "rev-parse", "main"), base);
            assert.equal(git(w.workspace, "rev-parse", "release"), base);
            await answerDecision(w, q.id, "leave it", "answered");
            await until("declined", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.mergeState === "declined");
            const msg3 = await w.ask("merge into release");
            await assert.rejects(w.client.request("update_delivery", { workOrderId: "D01", action: "merge", userMessageId: msg3 }), /not the merge target|merge target/i);
            assert.equal(git(w.workspace, "rev-parse", "main"), base);
            assert.equal(git(w.workspace, "rev-parse", "release"), base);
            const commit = (await w.snapshot()).workOrders.find((o) => o.id === "D01").version;
            const right = await w.ask("merge into main");
            await w.client.request("update_delivery", { workOrderId: "D01", action: "merge", userMessageId: right });
            await until("merged into main", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.mergeState === "merged", 15_000);
            assert.equal(git(w.workspace, "rev-parse", "main"), commit);
            assert.equal(git(w.workspace, "rev-parse", "release"), base);
        }
        finally {
            await w.close();
        }
    });
    test("unaddressed merge words cannot choose among several closed deliveries", async () => {
        const w = await world(scripted(), { setup: (x) => { repo(x.workspace); } });
        try {
            const base = git(w.workspace, "rev-parse", "HEAD");
            await start(w, { workflow: "build", title: "Closed one" });
            const q1 = await mergeQuestion(w, "D01");
            await answerDecision(w, q1.id, "leave it", "answered");
            await until("D01 declined", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.mergeState === "declined");
            await start(w, { workflow: "build", title: "Closed two" });
            const q2 = await mergeQuestion(w, "D02");
            await answerDecision(w, q2.id, "leave D02", "answered");
            await until("D02 declined", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D02")?.mergeState === "declined");
            const vague = await w.ask("merge it");
            await assert.rejects(w.client.request("update_delivery", { workOrderId: "D01", action: "merge", userMessageId: vague }), /Several deliveries|Name one/i);
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), base);
            assert.equal((await w.snapshot()).workOrders.find((o) => o.id === "D01").mergeState, "declined");
            const named = await w.ask("merge D01");
            await w.client.request("update_delivery", { workOrderId: "D01", action: "merge", userMessageId: named });
            await until("D01 merged by explicit id", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.mergeState === "merged", 15_000);
            assert.equal((await w.snapshot()).workOrders.find((o) => o.id === "D02").mergeState, "declined");
        }
        finally {
            await w.close();
        }
    });
    test("a branch switch race never force-checkouts away the user's uncommitted edit", async () => {
        const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
        const bin = mkdtempSync(path.join(tmpdir(), "pi-git-edit-"));
        try {
            let repoDir = "";
            const wrapper = path.join(bin, "git");
            writeFileSync(wrapper, `#!/bin/sh\nif [ "$1" = "merge" ] && [ -f ${JSON.stringify(path.join(bin, "trigger"))} ]; then\n  rm -f ${JSON.stringify(path.join(bin, "trigger"))}\n  ${JSON.stringify(realGit)} -C ${JSON.stringify("%REPO%")} checkout -q other\n  printf 'user-work\\n' >> ${JSON.stringify("%REPO%")}/a.txt\nfi\nexec ${JSON.stringify(realGit)} "$@"\n`);
            chmodSync(wrapper, 0o755);
            const w = await world(scripted(), { supervisorEnv: { PATH: `${bin}:${process.env.PATH}` }, setup: (x) => { repo(x.workspace); repoDir = x.workspace; } });
            writeFileSync(wrapper, readFileSync(wrapper, "utf8").replaceAll(JSON.stringify("%REPO%"), JSON.stringify(repoDir)));
            try {
                const base = git(w.workspace, "rev-parse", "HEAD");
                git(w.workspace, "branch", "other", base);
                await start(w, { workflow: "build", title: "Edit race" });
                const q = await mergeQuestion(w, "D01");
                writeFileSync(path.join(bin, "trigger"), "1");
                await answerDecision(w, q.id, "merge", "approved");
                const blocked = await until("blocked preserving edit", async () => {
                    const o = (await w.snapshot()).workOrders?.find((x) => x.id === "D01");
                    return o?.mergeState === "blocked" ? o : undefined;
                }, 15_000);
                assert.match(blocked.mergeMessage, /folder is on branch other|uncommitted changes: a\.txt/i);
                assert.equal(readFileSync(path.join(w.workspace, "a.txt"), "utf8"), "one\nuser-work\n", "the user's edit was not discarded");
                assert.equal(git(w.workspace, "rev-parse", "main"), base);
                assert.equal(git(w.workspace, "rev-parse", "other"), base);
            }
            finally {
                await w.close();
            }
        }
        finally {
            execFileSync("rm", ["-rf", bin]);
        }
    });
    test("an independent update to another branch during a merge is left alone and the merge succeeds", async () => {
        const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
        const bin = mkdtempSync(path.join(tmpdir(), "pi-git-other-"));
        try {
            let repoDir = "";
            const commitFile = path.join(bin, "commit");
            const trigger = path.join(bin, "trigger");
            const wrapper = path.join(bin, "git");
            writeFileSync(wrapper, `#!/bin/sh\nif [ "$1" = "merge" ] && [ -f ${JSON.stringify(trigger)} ]; then\n  rm -f ${JSON.stringify(trigger)}\n  ${JSON.stringify(realGit)} -C ${JSON.stringify("%REPO%")} update-ref refs/heads/other "$(cat ${JSON.stringify(commitFile)})"\nfi\nexec ${JSON.stringify(realGit)} "$@"\n`);
            chmodSync(wrapper, 0o755);
            const w = await world(scripted(), { supervisorEnv: { PATH: `${bin}:${process.env.PATH}` }, setup: (x) => { repo(x.workspace); repoDir = x.workspace; } });
            writeFileSync(wrapper, readFileSync(wrapper, "utf8").replaceAll(JSON.stringify("%REPO%"), JSON.stringify(repoDir)));
            try {
                const base = git(w.workspace, "rev-parse", "HEAD");
                git(w.workspace, "branch", "other", base);
                await start(w, { workflow: "build", title: "Other ref" });
                const q = await mergeQuestion(w, "D01");
                const commit = (await w.snapshot()).workOrders.find((o) => o.id === "D01").version;
                writeFileSync(commitFile, commit);
                writeFileSync(trigger, "1");
                await answerDecision(w, q.id, "merge", "approved");
                await until("merged despite other ref", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.mergeState === "merged", 15_000);
                assert.equal(git(w.workspace, "rev-parse", "main"), commit);
                assert.equal(git(w.workspace, "rev-parse", "other"), commit, "the independent other branch update was not reset");
                assert.equal(git(w.workspace, "rev-parse", "HEAD"), commit);
            }
            finally {
                await w.close();
            }
        }
        finally {
            execFileSync("rm", ["-rf", bin]);
        }
    });
    test("a crash before the merge ran asks again instead of merging", async () => {
        const w = await world(scripted(), { setup: (x) => { repo(x.workspace); } });
        try {
            const base = git(w.workspace, "rev-parse", "HEAD");
            await start(w, { workflow: "build", title: "Crash before fast-forward" });
            await mergeQuestion(w, "D01");
            const commit = (await w.snapshot()).workOrders.find((o) => o.id === "D01").version;
            w.store((s) => s.tx(() => {
                s.run("UPDATE decisions SET status='cancelled' WHERE work_order_id='D01' AND status='pending'");
                s.run("UPDATE work_orders SET merge_json=? WHERE id='D01'", JSON.stringify({ state: "merging", commit, target: "main", briefVersion: 1, consent: true, workIndex: 0, reviewIndex: 1, oldHead: base }));
            }));
            await crashAndReconnect(w);
            const again = await until("asked again", async () => {
                const snap = await w.snapshot();
                return snap.workOrders?.find((o) => o.id === "D01")?.mergeState === "asked" ? snap.decisions.find((d) => d.workOrderId === "D01" && d.options?.some((x) => x.id === "merge")) : undefined;
            }, 15_000);
            assert.equal(git(w.workspace, "rev-parse", "main"), base, "main unchanged while asked again");
            await answerDecision(w, again.id, "merge D01", "approved");
            await until("merged after re-answer", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.mergeState === "merged", 15_000);
            assert.equal(git(w.workspace, "rev-parse", "main"), commit);
        }
        finally {
            await w.close();
        }
    });
    test("after a merge the delivery worktree and branch are kept and can be discarded through the worktree command", async () => {
        const w = await world(scripted(), { setup: (x) => {
                repo(x.workspace);
                writeFileSync(path.join(x.workspace, ".gitignore"), ".env\n");
                git(x.workspace, "add", ".gitignore");
                git(x.workspace, "commit", "-qm", "ignore env");
                writeFileSync(path.join(x.workspace, ".env"), "user-secret\n");
            } });
        try {
            await start(w, { workflow: "build", title: "Retained worktree" });
            const q = await mergeQuestion(w, "D01");
            const order = (await w.snapshot()).workOrders.find((o) => o.id === "D01");
            const envFile = path.join(order.worktreePath, ".env");
            await until("ignored copy in worktree", () => existsSync(envFile), 5000);
            writeFileSync(envFile, "delivery-worktree-secret\n");
            const untracked = path.join(order.worktreePath, "uncommitted-user-file.txt");
            writeFileSync(untracked, "keep me\n");
            await answerDecision(w, q.id, "merge", "approved");
            await until("merged and kept", async () => {
                const o = (await w.snapshot()).workOrders?.find((x) => x.id === "D01");
                return o?.mergeState === "merged" && w.store((s) => s.all("SELECT body FROM worker_updates")).some((u) => /Kept worktree/.test(String(u.body)) && /worktree T0\d+ discard/.test(String(u.body))) ? o : undefined;
            }, 15_000);
            assert.equal(existsSync(order.worktreePath), true, "worktree kept after merge");
            assert.equal(existsSync(envFile), true, "ignored edited file kept after merge");
            assert.equal(readFileSync(envFile, "utf8"), "delivery-worktree-secret\n");
            assert.equal(readFileSync(untracked, "utf8"), "keep me\n");
            assert.ok(git(w.workspace, "branch", "--format=%(refname:short)").split("\n").includes(order.branches[0]), "branch kept after merge");
            const snap = await w.snapshot();
            const impl = order.implementerThreadIds[0];
            const thread = snap.threads.find((t) => t.id === impl);
            assert.equal(thread.worktree?.status, "kept", "snapshot exposes the delivery worktree for the worktree command");
            assert.equal(thread.worktree?.branch, order.branches[0]);
            // Existing /project worktree command works for the delivery's thread.
            const msg = await w.ask(`discard ${impl}`);
            await w.client.request("finish_worktree", { threadId: impl, action: "discard", userMessageId: msg });
            await until("worktree discarded through existing command", async () => (await w.snapshot()).threads.find((t) => t.id === impl)?.worktree?.status === "discarded", 10_000);
            assert.equal(existsSync(order.worktreePath), false);
            assert.equal(git(w.workspace, "branch", "--format=%(refname:short)").split("\n").includes(order.branches[0]), false);
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), order.version, "main keeps the merged commit");
        }
        finally {
            await w.close();
        }
    });
});
describe("deliver M2 review round 3", { concurrency: 4 }, () => {
    test("an open merge question does not bypass ambiguity with another ready closed delivery", async () => {
        const w = await world(scripted(), { setup: (x) => { repo(x.workspace); } });
        try {
            const base = git(w.workspace, "rev-parse", "HEAD");
            await start(w, { workflow: "build", title: "Open one" });
            await mergeQuestion(w, "D01");
            await start(w, { workflow: "build", title: "Closed two" });
            const q2 = await mergeQuestion(w, "D02");
            await answerDecision(w, q2.id, "leave D02", "answered");
            await until("D02 declined", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D02")?.mergeState === "declined");
            const vague = await w.ask("merge it");
            await assert.rejects(w.client.request("update_delivery", { workOrderId: "D01", action: "merge", userMessageId: vague }), /Several deliveries|Name one/i);
            assert.equal((await w.snapshot()).workOrders.find((o) => o.id === "D01").mergeState, "asked");
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), base);
            const named = await w.ask("merge D01");
            await w.client.request("update_delivery", { workOrderId: "D01", action: "merge", userMessageId: named });
            await until("D01 merged by explicit id", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.mergeState === "merged", 15_000);
            assert.equal((await w.snapshot()).workOrders.find((o) => o.id === "D02").mergeState, "declined");
        }
        finally {
            await w.close();
        }
    });
    test("merge target matching is case-sensitive like Git branch names", async () => {
        const w = await world(scripted(), { setup: (x) => {
                git(x.workspace, "init", "-q", "-b", "Main");
                git(x.workspace, "config", "user.name", "Test");
                git(x.workspace, "config", "user.email", "test@example.com");
                writeFileSync(path.join(x.workspace, "a.txt"), "one\n");
                git(x.workspace, "add", "-A");
                git(x.workspace, "commit", "-q", "-m", "start");
            } });
        try {
            const base = git(w.workspace, "rev-parse", "HEAD");
            await start(w, { workflow: "build", title: "Case target" });
            const q = await mergeQuestion(w, "D01");
            const commit = (await w.snapshot()).workOrders.find((o) => o.id === "D01").version;
            const wrong = await w.ask("merge into main");
            await assert.rejects(w.client.request("update_delivery", { workOrderId: "D01", action: "merge", userMessageId: wrong }), /not the merge target/i);
            const wrong2 = await w.ask("merge into main");
            await assert.rejects(w.client.request("answer_decision", { decisionId: q.id, userMessageId: wrong2, outcome: "approved", answer: "Merge into Main" }), /not the merge target/i);
            assert.equal(git(w.workspace, "rev-parse", "Main"), base);
            assert.equal((await w.snapshot()).workOrders.find((o) => o.id === "D01").mergeState, "asked");
            const right = await w.ask("merge into Main");
            await w.client.request("update_delivery", { workOrderId: "D01", action: "merge", userMessageId: right });
            await until("merged into Main", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.mergeState === "merged", 15_000);
            assert.equal(git(w.workspace, "rev-parse", "Main"), commit);
        }
        finally {
            await w.close();
        }
    });
    test("an ignored file created just before read-tree is never overwritten", async () => {
        const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
        const bin = mkdtempSync(path.join(tmpdir(), "pi-git-env-"));
        try {
            let repoDir = "";
            const trigger = path.join(bin, "trigger");
            const wrapper = path.join(bin, "git");
            writeFileSync(wrapper, `#!/bin/sh\nif [ "$1" = "merge" ] && [ -f ${JSON.stringify(trigger)} ]; then\n  rm -f ${JSON.stringify(trigger)}\n  printf 'user-secret\\n' > ${JSON.stringify("%REPO%")}/.env\nfi\nexec ${JSON.stringify(realGit)} "$@"\n`);
            chmodSync(wrapper, 0o755);
            const w = await world(async (ask) => {
                const r = role(ask);
                if (!r)
                    return done;
                if (r === "reviewer") {
                    if (ask.last.includes("<review-request"))
                        return call("submit_review", { version: /version="([^"]+)"/.exec(ask.last)[1], verdict: "approved" });
                    return done;
                }
                if (ask.lastRole === "tool")
                    return call("submit_work", { commit: sha(ask), summary: "env added" });
                if (ask.last.includes("<phase-task"))
                    return call("bash", { command: "printf '%s\\n' approved-secret > .env && git add -f .env && echo changed > a.txt && git add a.txt && git commit -qm env && echo HEAD_SHA=$(git rev-parse HEAD)" });
                return done;
            }, { supervisorEnv: { PATH: `${bin}:${process.env.PATH}` }, setup: (x) => {
                    repo(x.workspace);
                    writeFileSync(path.join(x.workspace, ".gitignore"), ".env\n");
                    git(x.workspace, "add", ".gitignore");
                    git(x.workspace, "commit", "-qm", "ignore env");
                    repoDir = x.workspace;
                } });
            writeFileSync(wrapper, readFileSync(wrapper, "utf8").replaceAll(JSON.stringify("%REPO%"), JSON.stringify(repoDir)));
            try {
                const base = git(w.workspace, "rev-parse", "HEAD");
                await start(w, { workflow: "build", title: "Env race" });
                const q = await mergeQuestion(w, "D01");
                writeFileSync(trigger, "1");
                await answerDecision(w, q.id, "merge", "approved");
                const blocked = await until("blocked on late env", async () => {
                    const o = (await w.snapshot()).workOrders?.find((x) => x.id === "D01");
                    return o?.mergeState === "blocked" ? o : undefined;
                }, 15_000);
                assert.match(blocked.mergeMessage, /\.env/);
                assert.equal(git(w.workspace, "rev-parse", "main"), base, "main restored to base");
                assert.equal(readFileSync(path.join(w.workspace, ".env"), "utf8"), "user-secret\n", "the late user .env is preserved");
                assert.equal(readFileSync(path.join(w.workspace, "a.txt"), "utf8"), "one\n");
            }
            finally {
                await w.close();
            }
        }
        finally {
            execFileSync("rm", ["-rf", bin]);
        }
    });
    test("conflicted crash recovery leaves everything as it is and says what to do", async () => {
        const w = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            if (r === "reviewer") {
                if (ask.last.includes("<review-request"))
                    return call("submit_review", { version: /version="([^"]+)"/.exec(ask.last)[1], verdict: "approved" });
                return done;
            }
            if (ask.lastRole === "tool")
                return call("submit_work", { commit: sha(ask), summary: "change" });
            if (ask.last.includes("<phase-task"))
                return call("bash", { command: "printf 'changed\\n' > a.txt && printf 'approved\\n' > b.txt && git add -A && git commit -qm change && echo HEAD_SHA=$(git rev-parse HEAD)" });
            return done;
        }, { setup: (x) => { repo(x.workspace); } });
        try {
            const base = git(w.workspace, "rev-parse", "HEAD");
            await start(w, { workflow: "build", title: "Conflicted recovery" });
            await mergeQuestion(w, "D01");
            const commit = (await w.snapshot()).workOrders.find((o) => o.id === "D01").version;
            w.store((s) => s.tx(() => {
                s.run("UPDATE decisions SET status='cancelled' WHERE work_order_id='D01' AND status='pending'");
                s.run("UPDATE work_orders SET merge_json=? WHERE id='D01'", JSON.stringify({ state: "merging", commit, target: "main", briefVersion: 1, consent: true, workIndex: 0, reviewIndex: 1, oldHead: base }));
            }));
            writeFileSync(path.join(w.workspace, "b.txt"), "user-work\n");
            await crashAndReconnect(w);
            const blocked = await until("recovered blocked", async () => {
                const o = (await w.snapshot()).workOrders?.find((x) => x.id === "D01");
                return o?.mergeState === "blocked" ? o : undefined;
            }, 15_000);
            assert.match(blocked.mergeMessage, /b\.txt|uncommitted changes/i);
            assert.equal(git(w.workspace, "rev-parse", "main"), base);
            assert.equal(readFileSync(path.join(w.workspace, "a.txt"), "utf8"), "one\n");
            assert.equal(readFileSync(path.join(w.workspace, "b.txt"), "utf8"), "user-work\n", "user file preserved");
            assert.equal(git(w.workspace, "status", "--porcelain"), "?? b.txt", "no partial merge state");
        }
        finally {
            await w.close();
        }
    });
});
describe("deliver M2 review round 4", { concurrency: 4 }, () => {
    test("discarding a delivery worktree before merge cancels the merge question and blocks merging", async () => {
        const w = await world(scripted(), { setup: (x) => { repo(x.workspace); } });
        try {
            const base = git(w.workspace, "rev-parse", "HEAD");
            await start(w, { workflow: "build", title: "Discard before merge" });
            await mergeQuestion(w, "D01");
            const order = (await w.snapshot()).workOrders.find((o) => o.id === "D01");
            const impl = order.implementerThreadIds[0];
            const msg = await w.ask(`discard ${impl}`);
            await w.client.request("finish_worktree", { threadId: impl, action: "discard", userMessageId: msg });
            await until("worktree discarded", async () => (await w.snapshot()).threads.find((t) => t.id === impl)?.worktree?.status === "discarded");
            assert.equal(existsSync(order.worktreePath), false);
            assert.equal(git(w.workspace, "branch", "--format=%(refname:short)").split("\n").includes(order.branches[0]), false);
            const snap = await w.snapshot();
            assert.equal(snap.decisions.filter((d) => d.workOrderId === "D01" && d.status === "pending").length, 0, "merge question cancelled");
            assert.equal(snap.workOrders.find((o) => o.id === "D01").mergeState, "discarded");
            const words = await w.ask("merge D01");
            await assert.rejects(w.client.request("update_delivery", { workOrderId: "D01", action: "merge", userMessageId: words }), /discarded|nothing left to merge/i);
            await assert.rejects(w.client.request("deliver_merge", { workOrderId: "D01" }), /discarded|nothing left to merge/i);
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), base, "nothing merged");
            assert.equal(w.store((s) => s.all("SELECT body FROM worker_updates")).some((u) => /Kept worktree/.test(String(u.body))), false, "no false kept report");
        }
        finally {
            await w.close();
        }
    });
    test("a brief change clears the cost-limit acknowledgment and asks again", async () => {
        const w = await world(scripted(), { setup: (x) => {
                workflow(x.projectDir, "cost", { description: "cost limited", maxCostUsd: 0.00005, phases: [
                        { name: "One", type: "work", description: "one", output: "files", check: "sleep 0.4" },
                        { name: "Two", type: "work", description: "two", output: "files" },
                    ] });
                repo(x.workspace);
            } });
        try {
            const cited = await w.ask("Cost brief v1");
            await w.client.request("deliver", { workflow: "cost", title: "Cost restart", brief: "Do cost v1", citedMessageIds: [cited] });
            const q1 = await until("v1 cost question", async () => {
                const s = await w.snapshot();
                return s.workOrders?.find((o) => o.id === "D01")?.status === "paused" ? s.decisions.find((d) => d.workOrderId === "D01" && d.options?.some((x) => x.id === "continue")) : undefined;
            }, 15_000);
            await answerDecision(w, q1.id, "Continue", "approved");
            await until("v1 done", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.status === "done", 20_000);
            assert.equal(w.store((s) => s.get("SELECT cost_ack FROM work_orders WHERE id='D01'").cost_ack), 1);
            const brief = await w.ask("Cost brief v2");
            await w.client.request("update_delivery", { workOrderId: "D01", action: "brief", brief: "Do cost v2", citedMessageIds: [brief] });
            const q2 = await until("fresh v2 cost question", async () => {
                const s = await w.snapshot();
                return s.workOrders?.find((o) => o.id === "D01")?.status === "paused" ? s.decisions.find((d) => d.workOrderId === "D01" && d.options?.some((x) => x.id === "continue")) : undefined;
            }, 15_000);
            assert.notEqual(q2.id, q1.id);
            assert.equal(w.store((s) => s.get("SELECT cost_ack FROM work_orders WHERE id='D01'").cost_ack), 0, "ack cleared on brief restart");
            await answerDecision(w, q2.id, "Continue", "approved");
            await until("v2 done", async () => { const o = (await w.snapshot()).workOrders?.find((x) => x.id === "D01"); return o?.status === "done" && o.briefVersion === 2; }, 20_000);
        }
        finally {
            await w.close();
        }
    });
    test("fast-forward preserves executable modes, symlinks and CRLF line endings", async () => {
        const w = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            if (r === "reviewer") {
                if (ask.last.includes("<review-request"))
                    return call("submit_review", { version: /version="([^"]+)"/.exec(ask.last)[1], verdict: "approved" });
                return done;
            }
            if (ask.lastRole === "tool")
                return call("submit_work", { commit: sha(ask), summary: "modes" });
            if (ask.last.includes("<phase-task"))
                return call("bash", { command: "printf '#!/bin/sh\\necho ok\\n' > run.sh && chmod +x run.sh && ln -s a.txt link.txt && printf '*.txt text eol=crlf\\n' > .gitattributes && printf 'line1\\r\\nline2\\r\\n' > crlf.txt && git add -A && git commit -qm modes && echo HEAD_SHA=$(git rev-parse HEAD)" });
            return done;
        }, { setup: (x) => { repo(x.workspace); } });
        try {
            await start(w, { workflow: "build", title: "Modes" });
            const q = await mergeQuestion(w, "D01");
            const commit = (await w.snapshot()).workOrders.find((o) => o.id === "D01").version;
            await answerDecision(w, q.id, "merge", "approved");
            await until("merged preserving modes", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.mergeState === "merged", 15_000);
            assert.equal(git(w.workspace, "rev-parse", "HEAD"), commit);
            assert.ok((statSync(path.join(w.workspace, "run.sh")).mode & 0o111) !== 0, "executable bit kept");
            assert.equal(lstatSync(path.join(w.workspace, "link.txt")).isSymbolicLink(), true, "symlink kept");
            assert.equal(readlinkSync(path.join(w.workspace, "link.txt")), "a.txt");
            assert.match(readFileSync(path.join(w.workspace, "crlf.txt"), "utf8"), /line1\r\nline2\r\n/, "CRLF line endings kept");
        }
        finally {
            await w.close();
        }
    });
});
describe("deliver M2 review round 5", { concurrency: 4 }, () => {
    test("a release-branch race names only the branch Git actually moved and its previous head", async () => {
        const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
        const bin = mkdtempSync(path.join(tmpdir(), "pi-git-release-"));
        try {
            let repoDir = "";
            const trigger = path.join(bin, "trigger");
            const wrapper = path.join(bin, "git");
            writeFileSync(wrapper, `#!/bin/sh\nif [ "$1" = "merge" ] && [ -f ${JSON.stringify(trigger)} ]; then\n  rm -f ${JSON.stringify(trigger)}\n  ${JSON.stringify(realGit)} -C ${JSON.stringify("%REPO%")} checkout -q release\nfi\nexec ${JSON.stringify(realGit)} "$@"\n`);
            chmodSync(wrapper, 0o755);
            const w = await world(scripted(), { supervisorEnv: { PATH: `${bin}:${process.env.PATH}` }, setup: (x) => { repo(x.workspace); repoDir = x.workspace; } });
            writeFileSync(wrapper, readFileSync(wrapper, "utf8").replaceAll(JSON.stringify("%REPO%"), JSON.stringify(repoDir)));
            try {
                const base = git(w.workspace, "rev-parse", "HEAD");
                git(w.workspace, "branch", "release", base);
                await start(w, { workflow: "build", title: "Release race" });
                const q = await mergeQuestion(w, "D01");
                const order = (await w.snapshot()).workOrders.find((o) => o.id === "D01");
                const commit = order.version;
                assert.equal(git(w.workspace, "rev-parse", order.branches[0]), commit, "delivery branch was already at the approved commit");
                writeFileSync(trigger, "1");
                await answerDecision(w, q.id, "merge", "approved");
                const blocked = await until("blocked on release race", async () => {
                    const o = (await w.snapshot()).workOrders?.find((x) => x.id === "D01");
                    return o?.mergeState === "blocked" ? o : undefined;
                }, 15_000);
                assert.match(blocked.mergeMessage, /release/);
                assert.match(blocked.mergeMessage, new RegExp(`branch -f '?release'? ${base}`));
                assert.equal(blocked.mergeMessage.includes(order.branches[0]), false, "the unchanged delivery branch is not named as moved");
                assert.equal(git(w.workspace, "rev-parse", "release"), commit);
                assert.equal(git(w.workspace, "rev-parse", order.branches[0]), commit, "delivery branch untouched");
                assert.equal(git(w.workspace, "rev-parse", "main"), base);
                git(w.workspace, "checkout", "-q", "main");
                git(w.workspace, "branch", "-f", "release", base);
                await w.client.request("deliver_merge", { workOrderId: "D01" });
                await until("merged after undo", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.mergeState === "merged", 15_000);
                assert.equal(git(w.workspace, "rev-parse", "main"), commit);
                assert.equal(git(w.workspace, "rev-parse", "release"), base);
                assert.equal(git(w.workspace, "rev-parse", order.branches[0]), commit);
            }
            finally {
                await w.close();
            }
        }
        finally {
            execFileSync("rm", ["-rf", bin]);
        }
    });
    test("discarding the retained worktree after a merge preserves the merged record", async () => {
        const w = await world(scripted(), { setup: (x) => { repo(x.workspace); } });
        try {
            await start(w, { workflow: "build", title: "Merged then discard" });
            const q = await mergeQuestion(w, "D01");
            const order = (await w.snapshot()).workOrders.find((o) => o.id === "D01");
            const commit = order.version;
            await answerDecision(w, q.id, "merge", "approved");
            await until("merged", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.mergeState === "merged", 15_000);
            const impl = order.implementerThreadIds[0];
            const msg = await w.ask(`discard ${impl}`);
            await w.client.request("finish_worktree", { threadId: impl, action: "discard", userMessageId: msg });
            await until("worktree discarded", async () => (await w.snapshot()).threads.find((t) => t.id === impl)?.worktree?.status === "discarded", 10_000);
            const after = (await w.snapshot()).workOrders.find((o) => o.id === "D01");
            assert.equal(after.mergeState, "merged", "merged history is preserved");
            assert.match(after.mergeMessage ?? "", /Merged into main/);
            assert.equal(git(w.workspace, "rev-parse", "main"), commit);
            const again = await w.client.request("deliver_merge", { workOrderId: "D01" });
            assert.equal(JSON.parse(again.merge_json).state, "merged");
            assert.equal(git(w.workspace, "rev-parse", "main"), commit);
        }
        finally {
            await w.close();
        }
    });
    test("a target that moves while Git is running goes back through work, recheck and re-review before merging", async () => {
        const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
        const bin = mkdtempSync(path.join(tmpdir(), "pi-git-move-"));
        try {
            let repoDir = "";
            const trigger = path.join(bin, "trigger");
            const wrapper = path.join(bin, "git");
            writeFileSync(wrapper, `#!/bin/sh\nif [ "$1" = "merge" ] && [ -f ${JSON.stringify(trigger)} ]; then\n  rm -f ${JSON.stringify(trigger)}\n  printf 'moved\\n' > ${JSON.stringify("%REPO%")}/moved.txt\n  ${JSON.stringify(realGit)} -C ${JSON.stringify("%REPO%")} add moved.txt\n  ${JSON.stringify(realGit)} -C ${JSON.stringify("%REPO%")} commit -qm moved\nfi\nexec ${JSON.stringify(realGit)} "$@"\n`);
            chmodSync(wrapper, 0o755);
            const w = await world(scripted(), { supervisorEnv: { PATH: `${bin}:${process.env.PATH}` }, setup: (x) => { repo(x.workspace); repoDir = x.workspace; } });
            writeFileSync(wrapper, readFileSync(wrapper, "utf8").replaceAll(JSON.stringify("%REPO%"), JSON.stringify(repoDir)));
            try {
                await start(w, { workflow: "build", title: "Move during merge" });
                const q = await mergeQuestion(w, "D01");
                const order = (await w.snapshot()).workOrders.find((o) => o.id === "D01");
                const movedHead = git(w.workspace, "rev-parse", "HEAD");
                const asksBefore = w.asks.length;
                writeFileSync(trigger, "1");
                await answerDecision(w, q.id, "merge", "approved");
                await until("merged after move during Git", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.mergeState === "merged", 30_000);
                const after = (await w.snapshot()).workOrders.find((o) => o.id === "D01");
                assert.equal(Number(after.round), Number(order.round), "same review round used");
                assert.ok(w.asks.slice(asksBefore).some((a) => role(a) === "implementer" && a.last.includes("kind=\"merge-target\"")), "merge-target request reached the implementer");
                const head = git(w.workspace, "rev-parse", "HEAD");
                assert.notEqual(head, movedHead);
                assert.equal(existsSync(path.join(w.workspace, "moved.txt")), true, "moved target commit survives");
                const st = await w.client.request("delivery_status", { workOrderId: "D01" });
                assert.equal(st.reviews.every((r) => r.version === head && r.verdict === "approved"), true);
                assert.equal(st.rounds.find((r) => r.phaseIndex === 0).check.version, head);
            }
            finally {
                await w.close();
            }
        }
        finally {
            execFileSync("rm", ["-rf", bin]);
        }
    });
});
describe("deliver M2 config", { concurrency: 4 }, () => {
    test("new workflow fields report every mistake naming file and field", async () => {
        const w = await world(async () => done, { setup: (x) => {
                repo(x.workspace);
                workflow(x.projectDir, "badnew", { description: "bad", autoMerge: "yes", maxCostUsd: -1, backups: ["bad"], phases: [
                        { name: "W", type: "work", description: "w", output: "commit", backups: ["x/y", "x/y"] },
                        { name: "R", type: "review", description: "r", reviewers: [{ model: "fake/script", backups: "nope" }] },
                    ] });
            } });
        try {
            await assert.rejects(w.client.request("preview_delivery", { workflow: "badnew" }), (error) => {
                const m = String(error.message);
                assert.match(m, /autoMerge must be true or false/);
                assert.match(m, /maxCostUsd must be a positive number/);
                assert.match(m, /backups\[0\]: must look like provider\/model/);
                assert.match(m, /phases\[0\]\.backups\[1\]: duplicate model x\/y/);
                assert.match(m, /phases\[1\]\.reviewers\[0\]\.backups: must be a list/);
                return true;
            });
            await assert.rejects(start(w, { workflow: "badnew", title: "Bad" }), /badnew|backups/);
        }
        finally {
            await w.close();
        }
    });
});
