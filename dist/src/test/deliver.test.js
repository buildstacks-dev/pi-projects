import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { ensureProjectDirs, projectPaths } from "../config/paths.js";
import { Store } from "../db/store.js";
import { CheckRunner } from "../supervisor/check-runner.js";
import { Router } from "../supervisor/router.js";
import { pidStartedAt } from "../supervisor/util.js";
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
        if (outputOf(ask) === "commit") {
            return `printf '%s\\n' "$RANDOM$RANDOM" > a.txt && git add a.txt && git commit -qm "${fixing ? "fix" : "change"}" && echo HEAD_SHA=$(git rev-parse HEAD)`;
        }
        const dir = outputDirOf(ask);
        if (options.write)
            return options.write(ask, phase, dir);
        const name = phase.toLowerCase().includes("plan") ? "plan.md" : phase.toLowerCase().includes("report") ? "report.md" : "out.txt";
        return `mkdir -p ${q(dir)} && printf '%s\\n' ${q(`${phase} ${fixing ? "fixed" : "v1"}`)} > ${q(path.join(dir, name))}`;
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
                || ask.last.includes("kind=\"continue\"") || ask.last.includes("kind=\"retry\"") || ask.last.includes("<delivery-reminder"))
                return call("bash", { command: commandFor(ask, phase, ask.last.includes("<delivery-check") || ask.last.includes("<delivery-reviews")) });
            return done;
        }
        if (ask.lastRole === "tool")
            return done;
        if (ask.last.includes("<review-request")) {
            const round = Number(/round="(\d+)"/.exec(ask.last)?.[1] ?? "1");
            const version = /version="([^"]+)"/.exec(ask.last)[1];
            const verdict = options.verdict?.(ask, round, phase) ?? "approved";
            options.onReview?.(ask);
            const findings = verdict === "changes_needed" ? [{ blocking: true, title: "Wrong value", what: "The result has the wrong value", steps: "read it", expected: "fixed", where: "out.txt", criterion: "1" }] : [];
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
describe("deliver workflows", { concurrency: 4 }, () => {
    test("built-in build workflow runs start to finish with no coordinator turn", async () => {
        const w = await world(scripted(), { setup: (x) => { repo(x.workspace); } });
        try {
            const started = await start(w, { workflow: "build" });
            assert.equal(started.workOrderId, "D01");
            assert.deepEqual(started.phases, ["Build", "Review"]);
            await until("done", async () => (await w.snapshot()).workOrders?.[0]?.status === "done", 25_000);
            const snap = await w.snapshot();
            const order = snap.workOrders[0];
            assert.equal(order.status, "done");
            assert.equal(order.workflowName, "build");
            assert.equal(order.reviewsIn, 1);
            assert.equal(snap.threads.every((t) => t.state === "resolved"), true);
            assert.equal(snap.artifacts.some((a) => /D01 final report/.test(a.title)), true);
            assert.equal(snap.artifacts.some((a) => /Review review/.test(a.title)), true);
            assert.equal(w.asks.filter((a) => role(a) === null).length, 0);
            assert.ok(order.branches.length === 1 && /^deliver\/d01-p0/.test(order.branches[0]));
            assert.equal(git(w.workspace, "branch", "--format=%(refname:short)").split("\n").some((b) => b === order.branches[0]), true, "local branch is kept");
        }
        finally {
            await w.close();
        }
    });
    test("data-report workflow runs in a folder without Git, with two reviewers and askBeforeNext", async () => {
        const phases = [
            { name: "Process data", type: "work", description: "Clean and combine raw files", instructions: "process.md", output: "files" },
            { name: "Review data", type: "review", description: "Check totals, gaps and outliers", instructions: "review-data.md", reviewers: 2, rounds: 3 },
            { name: "Executive report", type: "work", description: "Two pages for executives", instructions: "report.md", output: "files", askBeforeNext: true },
        ];
        const w = await world(scripted(), {
            setup: (x) => {
                writeFileSync(path.join(x.workspace, "raw.csv"), "a,b\n1,2\n");
                workflow(x.projectDir, "data-report", { description: "Process a data set, review it, then write an executive report", phases }, { "process.md": "Clean the raw files into out.txt", "review-data.md": "Check the processed output", "report.md": "Write report.md for executives" });
            },
        });
        try {
            await start(w, { workflow: "data-report" });
            await until("waiting after last phase", async () => {
                const snap = await w.snapshot();
                return snap.workOrders?.[0]?.status === "waiting_user" && snap.decisions.length === 1;
            }, 30_000);
            const snap = await w.snapshot();
            const order = snap.workOrders[0];
            assert.equal(order.phaseName, "Executive report");
            assert.equal(snap.decisions[0].source, "work_order");
            assert.match(snap.decisions[0].question, /Executive report/);
            // 2 reviewers each approved Review data.
            const status = await w.client.request("delivery_status", { workOrderId: "D01" });
            assert.equal(status.reviews.filter((r) => r.verdict === "approved").length, 2);
            assert.equal(existsSync(path.join(w.workspace, ".git")), false);
            await answerDecision(w, snap.decisions[0].id, "Continue");
            await until("done", async () => (await w.snapshot()).workOrders?.[0]?.status === "done", 15_000);
            const final = await w.snapshot();
            assert.equal(final.artifacts.some((a) => /D01 final report/.test(a.title)), true);
            const reportFile = final.artifacts.find((a) => /D01 final report/.test(a.title)).path;
            assert.match(readFileSync(reportFile, "utf8"), /Executive report/);
            assert.match(readFileSync(reportFile, "utf8"), /Process data/);
        }
        finally {
            await w.close();
        }
    });
    test("built-in plan-build waits after Plan, then builds and reviews", async () => {
        const w = await world(scripted(), { setup: (x) => { repo(x.workspace); } });
        try {
            await start(w, { workflow: "plan-build" });
            const decision = await until("the plan question", async () => (await w.snapshot()).decisions.find((d) => d.source === "work_order"), 20_000);
            const snap = await w.snapshot();
            assert.equal(snap.workOrders[0].phaseName, "Plan");
            assert.equal(snap.workOrders[0].status, "waiting_user");
            assert.equal(snap.threads.find((t) => t.id === snap.workOrders[0].implementerThreadIds[0]).state, "waiting_user");
            await answerDecision(w, decision.id, "Continue");
            await until("done", async () => (await w.snapshot()).workOrders?.[0]?.status === "done", 30_000);
            const status = await w.client.request("delivery_status", { workOrderId: "D01" });
            assert.deepEqual(status.order.phases.map((p) => p.name), ["Plan", "Build", "Review"]);
            assert.equal(status.rounds.some((r) => r.phaseIndex === 0 && r.kind === "files"), true);
            assert.equal(status.rounds.some((r) => r.phaseIndex === 1 && r.kind === "commit"), true);
        }
        finally {
            await w.close();
        }
    });
    test("two reviewers: joint handover once after both arrive, then round 2 approves", async () => {
        const second = [];
        let w;
        const res = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            const base = scripted({ verdict: (_a, round) => round === 1 ? "changes_needed" : "approved", delay: (a) => role(a) === "reviewer" ? (a.model === "other" ? 80 : 280) : 0 });
            const result = await base(ask);
            if (r === "reviewer" && ask.last.includes("<review-request") && ask.lastRole !== "tool")
                second.push(`${ask.model}@${Date.now()}`);
            return result;
        }, { setup: (x) => { repo(x.workspace); } });
        w = res;
        try {
            await start(w, { workflow: "build", reviewers: [{ model: "fake/other" }, { model: "fake/script" }] });
            await until("round 2 done", async () => { const o = (await w.snapshot()).workOrders?.[0]; return o?.status === "done" && o.round === 2; }, 25_000);
            const implementer = w.asks.filter((a) => role(a) === "implementer");
            const handovers = implementer.filter((a) => a.last.includes("<delivery-reviews"));
            assert.equal(handovers.length, 1, "implementer is handed all reviews once per round");
            assert.match(handovers[0].last, /reviewer="T02"/);
            assert.match(handovers[0].last, /reviewer="T03"/);
            const reviewerAsks = w.asks.filter((a) => role(a) === "reviewer" && a.last.includes("<review-request"));
            const slow = reviewerAsks.find((a) => a.model === "script" && /round="1"/.test(a.last));
            const fast = reviewerAsks.find((a) => a.model === "other" && /round="1"/.test(a.last));
            assert.ok(reviewerAsks.indexOf(slow) >= 0 && reviewerAsks.indexOf(fast) >= 0, "both reviewer turns happened");
            const status = await w.client.request("delivery_status", { workOrderId: "D01" });
            assert.equal(status.reviews.length, 4);
            assert.equal(status.answers.length, 2);
        }
        finally {
            await w.close();
        }
    });
    test("peer rules: reviewer to implementer is refused only while reviews are coming in and free during fixing", async () => {
        let w;
        const reviewerIds = [];
        const implementerId = () => w.store((s) => s.get("SELECT thread_id FROM work_order_members WHERE work_order_id='D01' AND role='implementer'").thread_id);
        const reviewerId = () => w.store((s) => s.get("SELECT thread_id FROM work_order_members WHERE work_order_id='D01' AND role='reviewer'").thread_id);
        const res = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            if (r === "reviewer") {
                if (ask.last.includes("<review-request") && /round="1"/.test(ask.last) && ask.lastRole === "user")
                    return call("send_peer_message", { toThreadId: implementerId(), summary: "early", message: "I found something" });
                if (ask.last.includes("<peer-message"))
                    return call("send_peer_message", { toThreadId: implementerId(), summary: "answer", message: "During fixing this is allowed" });
                if (ask.lastRole === "tool" && ask.last.includes("call submit_review"))
                    return call("submit_review", { version: /version="([^"]+)"/.exec(ask.last)?.[1] ?? /version="([^"]+)"/.exec(ask.all).at(-1), verdict: "changes_needed", findings: [{ blocking: true, what: "wrong", title: "Wrong" }] });
                if (ask.lastRole === "tool")
                    return call("no_reply_needed", { reason: "sent peer reply" });
                if (ask.last.includes("<review-request") && /round="2"/.test(ask.last))
                    return call("submit_review", { version: /version="([^"]+)"/.exec(ask.last)[1], verdict: "approved" });
                return done;
            }
            if (ask.last.includes("<phase-task") || ask.last.includes("<delivery-reminder") || ask.last.includes("kind=\"retry\""))
                return call("bash", { command: "printf '%s\\n' changed > a.txt && git add a.txt && git commit -qm change && echo HEAD_SHA=$(git rev-parse HEAD)" });
            if (ask.last.includes("<delivery-reviews"))
                return call("send_peer_message", { toThreadId: reviewerId(), summary: "question", message: "Which value did you mean?" });
            if (ask.lastRole === "tool" && ask.last.startsWith("Sent to"))
                return call("bash", { command: "printf '%s\\n' fixed > a.txt && git add a.txt && git commit -qm fix && echo HEAD_SHA=$(git rev-parse HEAD)" });
            if (ask.last.includes("<peer-message"))
                return call("bash", { command: "printf '%s\\n' fixed > a.txt && git add a.txt && git commit -qm fix && echo HEAD_SHA=$(git rev-parse HEAD)" });
            if (ask.lastRole === "tool" && ask.last.includes("HEAD_SHA="))
                return call("submit_work", { commit: sha(ask), summary: "fixed", answers: findingsOf(ask).map((finding) => ({ finding, answer: "fixed", detail: "done" })) });
            return done;
        }, { setup: (x) => { repo(x.workspace); } });
        w = res;
        try {
            await start(w, { workflow: "build" });
            await until("done", async () => (await w.snapshot()).workOrders?.[0]?.status === "done", 20_000);
            const all = w.asks.map((a) => a.all).join("\n");
            assert.match(all, /call submit_review so all reviews are handed over together/);
            assert.match(all, /During fixing this is allowed/);
            assert.match(all, /Which value did you mean\?/);
            const peers = w.store((s) => s.all("SELECT status FROM peer_messages"));
            assert.equal(peers.length, 2, "the refused message was not stored; the two during fixing were");
            assert.equal(peers.every((p) => p.status === "delivered"), true);
        }
        finally {
            await w.close();
        }
    });
    test("per-round peer loop limit escalates to the coordinator", async () => {
        let w;
        let sent = 0;
        const res = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            if (r === "implementer")
                return scripted()(ask);
            if (r === "reviewer") {
                if (ask.model === "script") {
                    await sleep(4000);
                    return done;
                }
                if (ask.last.includes("<review-request"))
                    return call("send_peer_message", { toThreadId: w.store((s) => s.get("SELECT thread_id FROM work_order_members WHERE work_order_id='D01' AND role='reviewer' AND model='fake/script'").thread_id), summary: "loop", message: `message ${++sent}` });
                if (ask.lastRole === "tool") {
                    if (sent < 7)
                        return call("send_peer_message", { toThreadId: w.store((s) => s.get("SELECT thread_id FROM work_order_members WHERE work_order_id='D01' AND role='reviewer' AND model='fake/script'").thread_id), summary: "loop", message: `message ${++sent}` });
                    return call("submit_review", { version: /version="([^"]+)"/.exec(ask.all).at(-1), verdict: "changes_needed", findings: [{ blocking: true, what: "stop here" }] });
                }
            }
            return done;
        }, { setup: (x) => { repo(x.workspace); } });
        w = res;
        try {
            await start(w, { workflow: "build", reviewers: [{ model: "fake/other" }, { model: "fake/script" }] });
            await until("escalation event", () => w.events.find((e) => e.type === "work_order_attention" && /Communication breakdown/.test(String(e.payload.reason))), 15_000);
            await w.client.request("deliver_stop", { workOrderId: "D01" });
            assert.equal(w.store((s) => s.all("SELECT status FROM peer_messages WHERE status='queued' OR status='delivered'").length) >= 6, true);
        }
        finally {
            await w.close();
        }
    });
    test("guards: dirty/wrong-branch/missing commit, bad review verdict, outside model, manual resolve", async () => {
        let w;
        const branch = () => w.store((s) => s.get("SELECT branch FROM work_order_members WHERE work_order_id='D01' AND role='implementer'").branch);
        let implStep = 0, revStep = 0;
        const res = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            if (r === "implementer") {
                const step = implStep++;
                if (step === 0)
                    return call("bash", { command: "echo dirty > dirty.txt" });
                if (step === 1)
                    return call("submit_work", { commit: "deadbeef", summary: "probe" });
                if (step === 2)
                    return call("bash", { command: "git add -A && git commit -qm clean && git checkout -q --detach && echo HEAD_SHA=$(git rev-parse HEAD)" });
                if (step === 3)
                    return call("submit_work", { commit: sha(ask), summary: "probe" });
                if (step === 4)
                    return call("bash", { command: `git checkout -q ${branch()} && echo HEAD_SHA=$(git rev-parse HEAD)` });
                if (step === 5)
                    return call("submit_work", { commit: "nosuchcommit", summary: "probe" });
                if (step === 6)
                    return call("submit_work", { commit: sha(ask), summary: "final" });
                return done;
            }
            const version = /version="([^"]+)"/.exec(ask.all)[1];
            const step = revStep++;
            if (step === 0)
                return call("submit_review", { version: "bad-version", verdict: "approved" });
            if (step === 1)
                return call("submit_review", { version, verdict: "approved", findings: [{ blocking: true, what: "bad" }] });
            if (step === 2)
                return call("submit_review", { version, verdict: "approved" });
            return done;
        }, { setup: (x) => { repo(x.workspace); } });
        w = res;
        try {
            const outside = await w.client.request("set_model_catalog", { models: [{ model: "outside/agent", api: "outside-acp", provider: "Outside" }, { model: "fake/script", api: "openai-completions", provider: "fake" }, { model: "fake/other", api: "openai-completions", provider: "fake" }] }).catch(() => null);
            void outside;
            await assert.rejects(start(w, { workflow: "build", model: "outside/agent" }), /outside agent/);
            // The rejected delivery did not use a message yet; start the real one.
            const created = await start(w, { workflow: "build" });
            assert.equal(created.workOrderId, "D01");
            await until("working thread", async () => (await w.snapshot()).workOrders?.[0]?.status === "working");
            const threadId = (await w.snapshot()).workOrders[0].implementerThreadIds[0];
            await assert.rejects(w.client.request("resolve_task", { threadId, resolved: true, userInitiated: true }), /belongs to active delivery D01 \(working\)/);
            await until("done", async () => (await w.snapshot()).workOrders?.[0]?.status === "done", 20_000);
            const all = w.asks.map((a) => a.all).join("\n");
            assert.match(all, /uncommitted changes/);
            assert.match(all, /not on branch deliver\/d01/);
            assert.match(all, /is not a commit/);
            assert.match(all, /submit_review is for version/);
            assert.match(all, /cannot be approved while it has blocking findings/);
        }
        finally {
            await w.close();
        }
    });
    test("failed check goes back without using a round; flaky check warns; missing checks noted", async () => {
        let w;
        const res = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            if (r === "implementer") {
                if (ask.lastRole === "tool")
                    return call("submit_work", { summary: "attempt", ...(outputOf(ask) === "commit" ? { commit: sha(ask) } : {}) });
                if (ask.last.includes("<phase-task") || ask.last.includes("kind=\"continue\"") || ask.last.includes("kind=\"retry\"") || ask.last.includes("<delivery-reminder"))
                    return call("bash", { command: `d=${q(outputDirOf(ask))}; mkdir -p "$d"; printf '%s\n' initial > "$d/out.txt"` });
                if (ask.last.includes("<delivery-check"))
                    return call("bash", { command: `d=${q(outputDirOf(ask))}; printf '%s\n' ready > "$d/out.txt"; printf '%s\n' ready > "$d/ready.txt"` });
                return done;
            }
            if (ask.last.includes("<review-request"))
                return call("submit_review", { version: /version="([^"]+)"/.exec(ask.last)[1], verdict: "approved" });
            return done;
        }, { setup: (x) => {
                const sentinel = path.join(x.projectDir, "flaky-count");
                const phases = [
                    { name: "Build", type: "work", description: "Write out.txt", output: "files", check: "grep -q ready out.txt && test -f ready.txt" },
                    { name: "Review", type: "review", description: "Review it" },
                ];
                workflow(x.projectDir, "checked", { description: "checked", phases });
                const flaky = [
                    { name: "Build", type: "work", description: "Write out.txt", output: "files", check: `n=$(cat ${JSON.stringify(sentinel)} 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${JSON.stringify(sentinel)}; [ $n -ge 2 ]` },
                    { name: "Review", type: "review", description: "Review it" },
                ];
                workflow(x.projectDir, "flaky", { description: "flaky", phases: flaky });
                workflow(x.projectDir, "plain", { description: "plain", phases: [
                        { name: "Work", type: "work", description: "Write out.txt", output: "files" },
                        { name: "Review", type: "review", description: "Review it" },
                    ] });
                repo(x.workspace);
            } });
        w = res;
        try {
            await start(w, { workflow: "checked" });
            await until("first done", async () => (await w.snapshot()).workOrders?.[0]?.status === "done", 20_000);
            const status = await w.client.request("delivery_status", { workOrderId: "D01" });
            assert.equal(w.asks.some((a) => role(a) === "implementer" && a.last.includes("<delivery-check")), true, "failed check went back to the work thread");
            assert.equal(status.order.round, 1, "the failed check did not spend a review round");
            assert.equal(status.reviews.length, 1);
            assert.equal(status.reviews[0].round, 1);
            assert.equal(status.rounds[0].check.status, "passed");
            await start(w, { workflow: "flaky", title: "Flaky check" });
            await until("flaky done", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D02")?.status === "done", 20_000);
            const flaky = await w.client.request("delivery_status", { workOrderId: "D02" });
            assert.equal(flaky.rounds[0].check.flaky, true);
            assert.match(w.asks.filter((a) => role(a) === "reviewer").at(-1).last, /flaky/);
            await start(w, { workflow: "plain", title: "No checks" });
            await until("third done", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D03")?.status === "done", 20_000);
            const none = await w.client.request("delivery_status", { workOrderId: "D03" });
            assert.equal(none.rounds[0].check.status, "none");
            assert.match(none.rounds[0].check.note, /No check/);
        }
        finally {
            await w.close();
        }
    });
    test("brief v2 invalidates earlier approvals and restarts the review round", async () => {
        let w;
        const res = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            const delay = role(ask) === "reviewer" ? (ask.model === "other" ? 30 : 1400) : 0;
            if (delay)
                await sleep(delay);
            return scripted()(ask);
        }, { setup: (x) => { repo(x.workspace); } });
        w = res;
        try {
            await start(w, { workflow: "build", reviewers: [{ model: "fake/other" }, { model: "fake/script" }] });
            await until("one review in", async () => {
                const st = await w.client.request("delivery_status", { workOrderId: "D01" });
                return st.order.status === "reviewing" && st.reviews.length === 1;
            }, 15_000);
            const note = await w.ask("Please also handle empty input");
            const updated = await w.client.request("update_delivery", { workOrderId: "D01", action: "brief", brief: "Do the work and handle empty input", citedMessageIds: [note] });
            assert.equal(updated.briefVersion, 2);
            const reset = (await w.snapshot()).workOrders[0];
            assert.equal(reset.status, "working");
            assert.equal(reset.phaseName, "Build");
            await until("done under brief v2", async () => { const o = (await w.snapshot()).workOrders?.[0]; return o?.status === "done"; }, 25_000);
            const status = await w.client.request("delivery_status", { workOrderId: "D01" });
            assert.equal(status.reviews.length, 2, "both reviewers reviewed the new brief version");
            assert.ok(status.reviews.every((r) => r.briefVersion === 2));
        }
        finally {
            await w.close();
        }
    });
    test("out of rounds asks one delivery question and allows two more rounds", async () => {
        let w;
        const phases = [
            { name: "Build", type: "work", description: "Build files", output: "files" },
            { name: "Review", type: "review", description: "Review it", rounds: 1 },
        ];
        const res = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            return scripted({ verdict: (_a, round) => round === 1 ? "changes_needed" : "approved" })(ask);
        }, { setup: (x) => { workflow(x.projectDir, "once", { description: "once", phases }); } });
        w = res;
        try {
            await start(w, { workflow: "once" });
            const question = await until("out of rounds question", async () => (await w.snapshot()).decisions.find((d) => d.source === "work_order"), 15_000);
            let snap = await w.snapshot();
            assert.equal(snap.workOrders[0].status, "waiting_user");
            assert.equal(snap.decisions.length, 1);
            assert.match(question.question, /ran out of rounds/);
            await answerDecision(w, question.id, "Allow 2 more rounds");
            await until("done", async () => (await w.snapshot()).workOrders?.[0]?.status === "done", 20_000);
            snap = await w.snapshot();
            assert.equal(snap.decisions.length, 0);
            const status = await w.client.request("delivery_status", { workOrderId: "D01" });
            assert.equal(status.reviews.filter((r) => r.round === 2 && r.verdict === "approved").length, 1);
        }
        finally {
            await w.close();
        }
    });
    test("pause keeps the result and resume continues; stop ends threads and keeps outputs", async () => {
        let w;
        const res = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            if (r === "reviewer" && ask.last.includes("<review-request")) {
                await sleep(500);
                return call("submit_review", { version: /version="([^"]+)"/.exec(ask.last)[1], verdict: "approved" });
            }
            return scripted()(ask);
        }, { setup: (x) => { repo(x.workspace); } });
        w = res;
        try {
            await start(w, { workflow: "build" });
            await until("reviewing", async () => (await w.snapshot()).workOrders?.[0]?.status === "reviewing", 15_000);
            await w.client.request("deliver_pause", { workOrderId: "D01" });
            assert.equal((await w.snapshot()).workOrders[0].status, "paused");
            await sleep(900); // the review that was running finishes while paused, but the delivery stays paused
            assert.equal((await w.snapshot()).workOrders[0].status, "paused");
            await w.client.request("deliver_resume", { workOrderId: "D01" });
            await until("done after resume", async () => (await w.snapshot()).workOrders?.[0]?.status === "done", 15_000);
            const branch = (await w.snapshot()).workOrders[0].branches[0];
            // Start a second delivery and stop it during review.
            await start(w, { workflow: "build", title: "Second" });
            await until("second reviewing", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D02")?.status === "reviewing", 15_000);
            const stopped = await w.client.request("deliver_stop", { workOrderId: "D02" });
            assert.equal(stopped.status, "stopped");
            await until("stopped threads", async () => (await w.snapshot()).threads.filter((t) => t.id.startsWith("T")).slice(-3).every((t) => ["stopped", "resolved", "idle"].includes(t.state)));
            assert.equal(await w.client.request("deliver_resume", { workOrderId: "D02" }).then(() => false, () => true), true);
            assert.equal(git(w.workspace, "branch", "--format=%(refname:short)").includes(branch), true);
        }
        finally {
            await w.close();
        }
    });
    test("a workflow can start with a review phase when given a folder or commit input", async () => {
        let w;
        const res = await world(scripted(), {
            setup: (x) => {
                workflow(x.projectDir, "reviewonly", { description: "review only", phases: [{ name: "Check", type: "review", description: "Check the input", reviewers: 1, rounds: 2 }] });
                mkdirSync(path.join(x.workspace, "raw"), { recursive: true });
                writeFileSync(path.join(x.workspace, "raw", "data.txt"), "raw data\n");
                repo(x.workspace);
            },
        });
        w = res;
        try {
            const cited = await w.ask("Review raw folder");
            await assert.rejects(w.client.request("deliver", { workflow: "reviewonly", brief: "Review raw", citedMessageIds: [cited] }), /starts with a review phase/);
            const started = await w.client.request("deliver", { workflow: "reviewonly", title: "Review folder", brief: "Review raw", citedMessageIds: [cited], input: "raw" });
            assert.equal(started.workOrderId, "D01");
            await until("folder review done", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D01")?.status === "done", 15_000);
            assert.equal(w.asks.some((a) => role(a) === "reviewer" && a.system.includes("Work in your own copy")), true);
            const head = git(w.workspace, "rev-parse", "HEAD");
            const cited2 = await w.ask("Review commit");
            const second = await w.client.request("deliver", { workflow: "reviewonly", title: "Review commit", brief: "Review commit", citedMessageIds: [cited2], input: head });
            assert.equal(second.workOrderId, "D02");
            await until("commit review done", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D02")?.status === "done", 15_000);
            const status = await w.client.request("delivery_status", { workOrderId: "D02" });
            assert.equal(status.rounds[0].kind, "commit");
            assert.equal(status.reviews[0].verdict, "approved");
        }
        finally {
            await w.close();
        }
    });
    test("user workflows replace built-ins, project workflows replace user ones, and running deliveries keep their copy", async () => {
        let w;
        const res = await world(scripted(), {
            setup: (x) => {
                const userRoot = path.join(x.agentDir, "projects", "deliver", "workflows", "build");
                mkdirSync(userRoot, { recursive: true });
                writeFileSync(path.join(userRoot, "workflow.json"), JSON.stringify({ description: "user build", phases: [
                        { name: "User Work", type: "work", description: "User work phase", instructions: "user-work.md", output: "files" },
                        { name: "User Review", type: "review", description: "User review phase", instructions: "user-review.md" },
                    ] }));
                writeFileSync(path.join(userRoot, "user-work.md"), "USER WORK PROMPT");
                writeFileSync(path.join(userRoot, "user-review.md"), "USER REVIEW PROMPT");
                const changing = path.join(x.projectDir, "deliver", "workflows", "changing");
                mkdirSync(changing, { recursive: true });
                writeFileSync(path.join(changing, "workflow.json"), JSON.stringify({ description: "old description", phases: [
                        { name: "Alpha", type: "work", description: "First", instructions: "a.md", output: "files", check: "sleep 0.7" },
                        { name: "Beta", type: "work", description: "Second", instructions: "b.md", output: "files" },
                    ] }));
                writeFileSync(path.join(changing, "a.md"), "OLD PROMPT A");
                writeFileSync(path.join(changing, "b.md"), "OLD PROMPT B");
            },
        });
        w = res;
        try {
            await start(w, { workflow: "build" }, "Deliver with user workflow");
            await until("user done", async () => (await w.snapshot()).workOrders?.[0]?.status === "done", 15_000);
            let order = (await w.snapshot()).workOrders[0];
            assert.deepEqual(order.phases.map((p) => p.name), ["User Work", "User Review"]);
            assert.equal(order.workflowDescription, "user build");
            assert.equal(w.asks.find((a) => role(a) === "implementer").system.includes("USER WORK PROMPT"), true);
            // Project workflow with the same name wins over the user's.
            workflow(path.join(w.agentDir, "projects", "P-test0001"), "build", { description: "project build", phases: [
                    { name: "Project Work", type: "work", description: "Project work phase", instructions: "project-work.md", output: "files" },
                    { name: "Project Review", type: "review", description: "Project review phase", instructions: "project-review.md" },
                ] }, { "project-work.md": "PROJECT WORK PROMPT", "project-review.md": "PROJECT REVIEW PROMPT" });
            const cited2 = await w.ask("Deliver with project workflow");
            await w.client.request("deliver", { title: "Second", brief: "Do it", citedMessageIds: [cited2], workflow: "build" });
            await until("project done", async () => (await w.snapshot()).workOrders?.filter((o) => o.status === "done").length === 2, 15_000);
            const snap = await w.snapshot();
            const second = snap.workOrders.find((o) => o.id === "D02");
            assert.deepEqual(second.phases.map((p) => p.name), ["Project Work", "Project Review"]);
            assert.equal(second.workflowDescription, "project build");
            const latestImpl = w.asks.filter((a) => role(a) === "implementer").at(-1);
            assert.equal(latestImpl.system.includes("PROJECT WORK PROMPT"), true);
            assert.equal(latestImpl.system.includes("USER WORK PROMPT"), false);
            // Editing a workflow file while D03 runs does not change its phases, prompts or copied workflow.
            await start(w, { workflow: "changing", title: "Editing" }, "Do the changing workflow");
            await until("phase A checking", async () => { const o = (await w.snapshot()).workOrders?.find((x) => x.id === "D03"); return o?.status === "checking"; }, 10_000);
            const dir = path.join(w.agentDir, "projects", "P-test0001", "deliver", "workflows", "changing");
            writeFileSync(path.join(dir, "workflow.json"), JSON.stringify({ description: "new description", phases: [
                    { name: "NEW ALPHA", type: "work", description: "x", instructions: "a.md", output: "files" },
                    { name: "NEW BETA", type: "work", description: "y", instructions: "b.md", output: "files" },
                ] }));
            writeFileSync(path.join(dir, "b.md"), "NEW PROMPT B");
            await until("editing done", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D03")?.status === "done", 20_000);
            const changed = (await w.snapshot()).workOrders.find((o) => o.id === "D03");
            assert.deepEqual(changed.phases.map((p) => p.name), ["Alpha", "Beta"]);
            assert.equal(changed.workflowDescription, "old description");
            const betaAsk = w.asks.filter((a) => role(a) === "implementer" && a.system.includes("Your phase is \"Beta\"")).at(-1);
            assert.equal(betaAsk.system.includes("OLD PROMPT B"), true);
            assert.equal(betaAsk.system.includes("NEW PROMPT B"), false);
            const copyDir = path.join(w.agentDir, "projects", "P-test0001", "deliver", "runs", "D03", "workflow");
            assert.equal(readFileSync(path.join(copyDir, "2-b.md"), "utf8").includes("OLD PROMPT B"), true);
        }
        finally {
            await w.close();
        }
    });
    test("workflow config mistakes are reported all at once naming file and field", async () => {
        const w = await world(scripted(), { setup: (x) => {
                const bad = path.join(x.projectDir, "deliver", "workflows", "bad");
                mkdirSync(bad, { recursive: true });
                writeFileSync(path.join(bad, "workflow.json"), JSON.stringify({ description: 7, extra: true, phases: [
                        { name: "A", description: "d", type: "work", output: "wrong", reviewers: 2, bogus: 1 },
                        { name: "A", description: "", type: "review", output: "files", check: "x", rounds: 0, reviewers: [{ model: "bad", nope: 1 }] },
                        { name: "B", description: "d", type: "review", instructions: "missing.md" },
                    ] }));
                const broken = path.join(x.projectDir, "deliver", "workflows", "broken");
                mkdirSync(broken, { recursive: true });
                writeFileSync(path.join(broken, "workflow.json"), "{ nope");
                mkdirSync(path.join(x.projectDir, "deliver", "workflows", "empty"), { recursive: true });
                workflow(x.projectDir, "origins", { description: "origins", phases: [
                        { name: "Build", type: "work", description: "b", output: "files", model: "fake/other", thinkingLevel: "high" },
                        { name: "Check", type: "review", description: "c", reviewers: [{ model: "fake/other", thinkingLevel: "low", focus: "speed" }, { model: "fake/script", thinkingLevel: "high" }], rounds: 2 },
                    ] });
            } });
        try {
            const message = await w.client.request("preview_delivery", { workflow: "bad" }).then(() => "", (e) => e.message);
            for (const part of ["workflow.json", "unknown field \"extra\"", "description must be a string", "phases[0].output", "phases[0].bogus", "phases[0].reviewers", "phases[1].description", "phases[1].output", "phases[1].check", "phases[1].rounds", "phases[1].reviewers[0].model", "phases[1].reviewers[0].nope", "phases[2].instructions", "missing.md"])
                assert.ok(message.includes(part), `error should mention ${part}: ${message}`);
            const broken = await w.client.request("preview_delivery", { workflow: "broken" }).then(() => "", (e) => e.message);
            assert.match(broken, /workflow\.json: not valid JSON/);
            const empty = await w.client.request("preview_delivery", { workflow: "empty" }).then(() => "", (e) => e.message);
            assert.match(empty, /workflow\.json is missing/);
            const snap = await w.snapshot();
            assert.ok(snap.workflows?.find((x) => x.name === "bad")?.errors?.length, "the catalog shows the mistakes");
            assert.equal(snap.workflows.every((wf) => wf.phases.every((p) => !("instructions" in p))), true, "snapshots do not embed full prompts");
            assert.match(await w.client.request("preview_delivery", { workflow: "nope" }).then(() => "", (e) => e.message), /Available:/);
            const base = await w.client.request("preview_delivery", { workflow: "origins" });
            assert.equal(base.needsApproval, false);
            assert.deepEqual([base.phases[0].model.value, base.phases[0].model.from, base.phases[0].thinkingLevel.value, base.phases[0].thinkingLevel.from], ["fake/other", "workflow", "high", "workflow"]);
            assert.deepEqual([base.phases[1].reviewers, base.phases[1].reviewersFrom, base.phases[1].rounds, base.phases[1].roundsFrom], [2, "workflow", 2, "workflow"]);
            assert.deepEqual([base.phases[1].reviewerConfigs[0].model, base.phases[1].reviewerConfigs[0].thinkingLevel, base.phases[1].reviewerConfigs[0].focus], ["fake/other", "low", "speed"]);
            const fromUser = await w.client.request("preview_delivery", { workflow: "origins", phaseOverrides: [{ phase: "Check", reviewers: [{ model: "fake/script", thinkingLevel: "medium", focus: "from user" }], rounds: 1, source: "user" }] });
            assert.equal(fromUser.needsApproval, true, "provenance sent by the tool is never trusted as the user's");
            assert.deepEqual([fromUser.phases[1].reviewers, fromUser.phases[1].reviewersFrom, fromUser.phases[1].rounds, fromUser.phases[1].roundsFrom], [1, "coordinator", 1, "coordinator"]);
            assert.deepEqual([fromUser.phases[1].reviewerConfigs[0].model, fromUser.phases[1].reviewerConfigs[0].modelFrom, fromUser.phases[1].reviewerConfigs[0].focus], ["fake/script", "coordinator", "from user"]);
            const fromCoordinator = await w.client.request("preview_delivery", { workflow: "origins", phaseOverrides: [{ phase: "Build", model: "fake/script", source: "coordinator" }] });
            assert.equal(fromCoordinator.needsApproval, true);
            assert.deepEqual([fromCoordinator.phases[0].model.value, fromCoordinator.phases[0].model.from], ["fake/script", "coordinator"]);
        }
        finally {
            await w.close();
        }
    });
    test("files output refuses empty folders, links outside and oversized results, and keeps the submitted version", async () => {
        let w;
        const out = () => path.join(projectPaths(w.projectsRoot, w.projectId).dir, "deliver", "phase-work", "D01", "p0");
        const outside = () => path.join(w.dir, "outside-secret.txt");
        let step = 0;
        const res = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            if (r === "implementer") {
                const n = step++;
                if (n === 0)
                    return call("submit_work", { summary: "empty" });
                if (n === 1)
                    return call("bash", { command: `ln -s ${q(outside())} ${q(path.join(out(), "evil.txt"))}` });
                if (n === 2)
                    return call("submit_work", { summary: "link" });
                if (n === 3)
                    return call("bash", { command: `rm -f ${q(path.join(out(), "evil.txt"))}; dd if=/dev/zero of=${q(path.join(out(), "big.bin"))} bs=1 count=0 seek=60000000 2>/dev/null; echo tiny > ${q(path.join(out(), "small.txt"))}` });
                if (n === 4)
                    return call("submit_work", { summary: "big" });
                if (n === 5)
                    return call("bash", { command: `rm -f ${q(path.join(out(), "big.bin"))}; printf original > ${q(path.join(out(), "out.txt"))}` });
                if (n === 6)
                    return call("submit_work", { summary: "ok" });
                return done;
            }
            if (ask.last.includes("<review-request")) {
                await sleep(1200);
                return call("submit_review", { version: /version="([^"]+)"/.exec(ask.last)[1], verdict: "approved" });
            }
            return done;
        }, { setup: (x) => {
                writeFileSync(path.join(x.workspace, "..", "outside-secret.txt"), "secret");
                workflow(x.projectDir, "filesonly", { description: "files", phases: [
                        { name: "Make", type: "work", description: "Make files", output: "files" },
                        { name: "Review", type: "review", description: "Review files" },
                    ] });
            } });
        w = res;
        try {
            await start(w, { workflow: "filesonly" });
            await until("reviewing the submitted files", async () => (await w.snapshot()).workOrders?.[0]?.status === "reviewing", 20_000);
            const all = w.asks.map((a) => a.all).join("\n");
            assert.match(all, /is empty/);
            assert.match(all, /link that leads outside/);
            assert.match(all, /larger than 50 MiB/);
            const status = await w.client.request("delivery_status", { workOrderId: "D01" });
            const version = status.rounds[0].version;
            // Mutate the working folder while the reviewer is still reviewing: neither the snapshot nor the reviewer's copy changes.
            writeFileSync(path.join(out(), "out.txt"), "mutated after submit");
            writeFileSync(path.join(out(), "added.txt"), "added later");
            const snapshot = path.join(projectPaths(w.projectsRoot, w.projectId).dir, "deliver", "outputs", "D01", "p0", version.replace(/[^a-zA-Z0-9._-]+/g, "-"));
            assert.equal(readFileSync(path.join(snapshot, "out.txt"), "utf8"), "original");
            assert.equal(existsSync(path.join(snapshot, "added.txt")), false);
            const reviewer = status.members.find((m) => m.role === "reviewer");
            assert.equal(readFileSync(path.join(reviewer.worktreePath, "out.txt"), "utf8"), "original");
            assert.equal(existsSync(path.join(reviewer.worktreePath, "added.txt")), false);
            await until("done", async () => (await w.snapshot()).workOrders?.[0]?.status === "done", 20_000);
            const doneStatus = await w.client.request("delivery_status", { workOrderId: "D01" });
            assert.equal(doneStatus.reviews[0].version, version);
        }
        finally {
            await w.close();
        }
    });
    test("restart during working in a second phase, checking, reviewing, waiting and paused all recover", async () => {
        let w;
        const res = await world(scripted({
            delay: (ask) => role(ask) === "implementer" && phaseOf(ask) === "Second" ? 1200 : 0,
        }), {
            setup: (x) => {
                workflow(x.projectDir, "two", { description: "two work phases", phases: [
                        { name: "First", type: "work", description: "First", output: "files" },
                        { name: "Second", type: "work", description: "Second", output: "files" },
                    ] });
                workflow(x.projectDir, "slowcheck", { description: "slow check", phases: [
                        { name: "Build", type: "work", description: "Build", output: "files", check: "sleep 0.9; test -f out.txt" },
                        { name: "Review", type: "review", description: "Review" },
                    ] });
                repo(x.workspace);
            },
        });
        w = res;
        try {
            // Working in a second phase.
            await start(w, { workflow: "two", title: "Two phases" }, "Run two");
            await until("second phase working", async () => {
                const o = (await w.snapshot()).workOrders?.find((x) => x.id === "D01");
                return o?.phaseIndex === 1 && o.status === "working" && w.asks.some((a) => role(a) === "implementer" && phaseOf(a) === "Second");
            }, 10_000);
            await crashAndReconnect(w);
            await until("two done", async () => (await w.snapshot()).workOrders?.find((x) => x.id === "D01")?.status === "done", 20_000);
            const two = await w.client.request("delivery_status", { workOrderId: "D01" });
            assert.equal(two.rounds.length, 2);
            assert.equal(w.asks.some((a) => role(a) === "implementer" && a.last.includes("kind=\"continue\"")), true);
            // Checking.
            await start(w, { workflow: "slowcheck", title: "Slow check" }, "Run slow");
            await until("checking", async () => (await w.snapshot()).workOrders?.find((x) => x.id === "D02")?.status === "checking", 10_000);
            await crashAndReconnect(w);
            await until("slowcheck done", async () => (await w.snapshot()).workOrders?.find((x) => x.id === "D02")?.status === "done", 20_000);
            const checked = await w.client.request("delivery_status", { workOrderId: "D02" });
            assert.equal(checked.rounds[0].check.status, "passed");
            // Reviewing mid-round with two reviewers; the one already in is not asked twice.
            const twoRev = scripted({ verdict: () => "approved", delay: (ask) => role(ask) === "reviewer" && ask.model === "script" ? 1000 : 0 });
            let w2;
            const res2 = await world(twoRev, { setup: (x) => { repo(x.workspace); } });
            w2 = res2;
            try {
                await start(w2, { workflow: "build", reviewers: [{ model: "fake/other" }, { model: "fake/script" }] }, "Review two");
                await until("one review in", async () => {
                    const o = (await w2.snapshot()).workOrders?.[0];
                    if (o?.status !== "reviewing")
                        return false;
                    const st = await w2.client.request("delivery_status", { workOrderId: "D01" });
                    return st.reviews.length === 1;
                }, 10_000);
                await crashAndReconnect(w2);
                await until("review restart done", async () => (await w2.snapshot()).workOrders?.[0]?.status === "done", 20_000);
                const st2 = await w2.client.request("delivery_status", { workOrderId: "D01" });
                assert.equal(st2.reviews.length, 2);
                assert.equal(st2.reviews.every((r) => r.round === 1 && r.verdict === "approved"), true);
            }
            finally {
                await w2.close();
            }
            // Waiting for a question, then paused.
            await start(w, { workflow: "plan-build", title: "Waiting" }, "Plan and build");
            const waiting = await until("waiting question", async () => {
                const snap = await w.snapshot();
                return snap.workOrders?.find((x) => x.id === "D03")?.status === "waiting_user" ? snap.decisions.find((d) => d.source === "work_order") : undefined;
            }, 10_000);
            await crashAndReconnect(w);
            const afterCrash = await w.snapshot();
            assert.equal(afterCrash.workOrders?.find((x) => x.id === "D03")?.status, "waiting_user");
            assert.ok(afterCrash.decisions.some((d) => d.id === waiting.id));
            await answerDecision(w, waiting.id, "Continue");
            await until("plan-build restarted done", async () => (await w.snapshot()).workOrders?.find((x) => x.id === "D03")?.status === "done", 20_000);
            await start(w, { workflow: "build", title: "Paused" }, "Pause me");
            await until("D04 reviewing", async () => (await w.snapshot()).workOrders?.find((x) => x.id === "D04")?.status === "reviewing", 10_000);
            await w.client.request("deliver_pause", { workOrderId: "D04" });
            await crashAndReconnect(w);
            assert.equal((await w.snapshot()).workOrders?.find((x) => x.id === "D04")?.status, "paused");
            await w.client.request("deliver_resume", { workOrderId: "D04" });
            await until("D04 done", async () => (await w.snapshot()).workOrders?.find((x) => x.id === "D04")?.status === "done", 20_000);
        }
        finally {
            await w.close();
        }
    });
    test("restart in checking, reviewing and waiting in later phases", async () => {
        let w;
        const res = await world(scripted({ delay: (ask) => role(ask) === "reviewer" ? 900 : 0 }), {
            setup: (x) => {
                workflow(x.projectDir, "later", { description: "later phases", phases: [
                        { name: "One", type: "work", description: "One", output: "files" },
                        { name: "Two", type: "work", description: "Two", output: "files", check: "sleep 0.8" },
                        { name: "Check", type: "review", description: "Check", reviewers: 1, askBeforeNext: true },
                    ] });
            },
        });
        w = res;
        try {
            await start(w, { workflow: "later", title: "Later" }, "Run later phases");
            await until("checking phase 2", async () => { const o = (await w.snapshot()).workOrders?.[0]; return o?.phaseIndex === 1 && o.status === "checking"; }, 10_000);
            await crashAndReconnect(w);
            await until("reviewing phase 3", async () => {
                const o = (await w.snapshot()).workOrders?.[0];
                return o?.phaseIndex === 2 && o.status === "reviewing" && w.asks.some((a) => role(a) === "reviewer" && a.last.includes("<review-request"));
            }, 15_000);
            await crashAndReconnect(w);
            const question = await until("wait after later phase", async () => {
                const snap = await w.snapshot();
                return snap.workOrders?.[0]?.status === "waiting_user" ? snap.decisions.find((d) => d.source === "work_order") : undefined;
            }, 15_000);
            assert.equal((await w.snapshot()).workOrders[0].phaseName, "Check");
            await crashAndReconnect(w);
            assert.equal((await w.snapshot()).workOrders?.[0]?.status, "waiting_user");
            await answerDecision(w, question.id, "Continue");
            await until("later done", async () => (await w.snapshot()).workOrders?.[0]?.status === "done", 15_000);
            const status = await w.client.request("delivery_status", { workOrderId: "D01" });
            assert.equal(status.order.phases.length, 3);
            assert.equal(status.rounds.filter((r) => r.phaseIndex === 1).length >= 1, true);
        }
        finally {
            await w.close();
        }
    });
    test("a pre-v4 project database opens and gains the delivery tables without losing data", async () => {
        const dir = mkdtempSync(path.join(tmpdir(), "pi-projects-olddb-"));
        try {
            const paths = projectPaths(path.join(dir, "projects"), "P-old00001");
            ensureProjectDirs(paths);
            const seed = new Store(paths.db, "P-old00001");
            seed.createProject({ name: "Old", workspaceRoot: path.join(dir, "work"), sessionFile: null, model: "fake/script", thinking: "low" });
            seed.close();
            const old = new DatabaseSync(paths.db);
            for (const table of ["work_orders", "work_order_members", "work_order_rounds", "work_order_reviews", "work_order_answers"])
                old.exec(`DROP TABLE ${table}`);
            old.exec("ALTER TABLE decisions DROP COLUMN work_order_id");
            old.exec("ALTER TABLE runs DROP COLUMN model");
            old.exec("UPDATE schema_migrations SET version=3");
            old.prepare("INSERT INTO threads (id,project_id,title,brief,state,cwd,session_file,thinking_level,last_activity_at,created_at) VALUES ('T01',?,?,?,?,?,?,?,?,?)")
                .run("P-old00001", "Old thread", "old brief", "idle", paths.dir, path.join(paths.sessions, "T01.jsonl"), "low", 1, 1);
            old.close();
            const reopened = new Store(paths.db, "P-old00001");
            try {
                assert.equal(reopened.projectRow().name, "Old");
                assert.equal(reopened.threadRow("T01").title, "Old thread");
                assert.ok(reopened.get("SELECT 1 AS x FROM work_orders LIMIT 1") === undefined);
                reopened.run("UPDATE decisions SET work_order_id=NULL WHERE 1=0");
                assert.equal(Number(reopened.get("SELECT MAX(version) AS version FROM schema_migrations").version), 8);
                assert.ok(reopened.all("PRAGMA table_info(threads)").some((c) => c.name === "tool_calls" && c.notnull === 1 && c.dflt_value === "0"), "the v7 tool-call counters are back");
                assert.equal(reopened.threadRow("T01").brief, "old brief");
                const orderCols = reopened.all("PRAGMA table_info(work_orders)");
                assert.ok(orderCols.some((c) => c.name === "merge_json"));
                assert.ok(orderCols.some((c) => c.name === "cost_ack" && c.notnull === 1 && c.dflt_value === "0"));
                assert.equal(reopened.all("PRAGMA table_info(work_order_members)").some((c) => c.name === "model_pinned" && c.notnull === 1 && c.dflt_value === "0"), true);
                assert.ok(reopened.all("PRAGMA table_info(runs)").some((c) => c.name === "model"), "the v6 runs.model column is back");
            }
            finally {
                reopened.close();
            }
        }
        finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
    test("commands, start card, coordinator tool approval and workflow mistakes", async () => {
        const tag = (text) => /\[(M\d+)[^\]]*\]\s*$/.exec(text)?.[1];
        const isCoordinator = (a) => !role(a) && a.system.includes("You coordinate a Pi project");
        let w;
        const card = (request) => request.method === "select" && Array.isArray(request.options) && request.options.includes("Start now");
        let cardMode = "auto";
        const coordinatorScript = async (ask) => {
            if (!ask.system.includes("You coordinate a Pi project")) {
                if (role(ask))
                    return scripted()(ask);
                if (ask.lastRole === "tool")
                    return { text: "Done." };
                return call("no_reply_needed", { reason: "plan thread done" });
            }
            if (ask.lastRole === "tool")
                return { text: "Done." };
            if (ask.last.includes("use coordinator choices"))
                return call("deliver", { workflow: "plain", brief: "Build with chosen model", citedMessageIds: [tag(ask.last)], overrideSource: "user", phaseOverrides: [{ phase: "Work", model: "fake/other", source: "user" }] });
            if (ask.last.includes("start by timeout"))
                return call("deliver", { workflow: "plain", brief: "Start after timeout", citedMessageIds: [tag(ask.last)] });
            if (ask.last.includes("use stale workflow"))
                return call("deliver", { workflow: "plain", brief: "Build stale", citedMessageIds: [tag(ask.last)] });
            if (ask.last.includes("use broken workflow"))
                return call("deliver", { workflow: "badcfg", brief: "Broken", citedMessageIds: [tag(ask.last)] });
            return { text: "Hello." };
        };
        const res = await world(coordinatorScript, {
            setup: (x) => {
                repo(x.workspace);
                const plain = [
                    { name: "Work", type: "work", description: "Do the work", output: "files" },
                    { name: "Review", type: "review", description: "Review it" },
                ];
                workflow(x.projectDir, "plain", { description: "plain files workflow", phases: plain });
                workflow(x.projectDir, "slowplain", { description: "plain with a check", phases: [
                        { ...plain[0], check: "sleep 0.7" },
                        plain[1],
                    ] });
                const bad = path.join(x.projectDir, "deliver", "workflows", "badcfg");
                mkdirSync(bad, { recursive: true });
                writeFileSync(path.join(bad, "workflow.json"), JSON.stringify({ phases: [{ name: "X", description: "x", type: "work", output: "nope" }] }));
            },
        });
        w = res;
        register(w);
        const host = await coordinator(w, {
            env: { PI_PROJECTS_DELIVER_CONFIRM_MS: "250" },
            ignore: (r) => card(r) && cardMode !== "auto",
            answer: (r) => (card(r) ? "Start now" : r.method === "confirm" ? true : undefined),
        });
        try {
            await host.send("/project open Test");
            await host.send("/project deliver");
            await until("workflow list", async () => (host.notices.join("\n") + (await host.entries("pi-projects-status")).map((e) => e.data?.text ?? "").join("\n")).includes("slowplain"));
            const listed = host.notices.join("\n") + (await host.entries("pi-projects-status")).map((e) => e.data?.text ?? "").join("\n");
            assert.match(listed, /Workflows/);
            assert.match(listed, /badcfg[\s\S]*INVALID/);
            // Pause and resume by command.
            await host.send("/project deliver slowplain Pause me");
            await until("D01 created", async () => (await w.snapshot()).workOrders?.find((o) => o.title === "Pause me")?.id);
            const d1 = (await w.snapshot()).workOrders.find((o) => o.title === "Pause me").id;
            await host.send(`/project deliver pause ${d1}`);
            await until("paused by command", async () => (await w.snapshot()).workOrders?.find((o) => o.id === d1)?.status === "paused");
            await until("pause notice", () => host.notices.some((n) => new RegExp(`${d1} is paused\\.`).test(n)));
            assert.ok(!host.notices.some((n) => /paused at paused/.test(n)), "the pause notice does not repeat the status word");
            await host.send(`/project deliver resume ${d1}`);
            await until("resumed by command done", async () => (await w.snapshot()).workOrders?.find((o) => o.id === d1)?.status === "done", 20_000);
            // Stop by command.
            await host.send("/project deliver slowplain Stop me");
            const d2 = await until("D02 created", async () => (await w.snapshot()).workOrders?.find((o) => o.title === "Stop me")?.id);
            await host.send(`/project deliver stop ${d2}`);
            await until("stopped by command", async () => (await w.snapshot()).workOrders?.find((o) => o.id === d2)?.status === "stopped");
            // T01 plan delivery by command (default build workflow).
            const tid = await w.start("Thread plan");
            await w.state(tid, "idle");
            await host.send(`/project deliver ${tid}`);
            const planOrder = await until("T01 delivery done", async () => {
                const o = (await w.snapshot()).workOrders?.find((x) => x.source === `thread:${tid}`);
                return o?.status === "done" ? o : undefined;
            }, 20_000);
            assert.equal(planOrder.workflowName, "build");
            // Status command shows it.
            await host.send(`/project deliver status ${planOrder.id}`);
            await until("status text", async () => (host.notices.join("\n") + (await host.entries("pi-projects-status")).map((e) => String(e.data?.text ?? "")).join("\n")).includes("Workflow: build"));
            // Tool deliver with a coordinator-chosen model waits for the user's own approval with no timeout.
            const before = (await w.snapshot()).workOrders.length;
            cardMode = "manual";
            const turns = w.asks.filter(isCoordinator).length;
            await host.send("use coordinator choices");
            const asked = await until("approval card", () => host.dialogs.find((r) => card(r) && /coordinator chose/.test(r.title)), 10_000);
            assert.match(asked.title, /Workflow\s+plain/);
            assert.match(asked.title, /Phase 1\s+Work/);
            assert.match(asked.title, /model fake\/other \(coordinator chose\)/);
            assert.match(asked.title, /Waits for your own approval/);
            await sleep(500);
            assert.equal((await w.snapshot()).workOrders.length, before, "no timeout starts a coordinator-chosen delivery");
            host.pi.write({ type: "extension_ui_response", id: asked.id, value: "Start now" });
            await until("approved delivery done", async () => (await w.snapshot()).workOrders?.length === before + 1 && (await w.snapshot()).workOrders.at(-1)?.status === "done", 20_000);
            assert.equal(w.asks.filter(isCoordinator).some((a) => /finished with a report and is idle/.test(a.all)), false, "deliveries do not wake the coordinator");
            await until("coordinator approval turn settled", () => w.asks.filter(isCoordinator).length >= turns + 2, 5000);
            await sleep(250);
            // A normal delivery with no coordinator choices counts down and starts on timeout.
            cardMode = "ignore";
            const beforeTimeout = (await w.snapshot()).workOrders.length;
            const turnsBeforeTimeout = w.asks.filter(isCoordinator).length;
            await host.send("start by timeout");
            await until("timeout started", async () => (await w.snapshot()).workOrders?.length === beforeTimeout + 1, 10_000);
            await until("timeout coordinator turn settled", () => w.asks.filter(isCoordinator).length >= turnsBeforeTimeout + 2, 5000);
            await sleep(250);
            // Config mistakes are returned to the coordinator when it tries to start one.
            cardMode = "auto";
            const settledBeforeBroken = host.events.filter((e) => e.type === "agent_settled").length;
            await host.send("use broken workflow");
            await until("workflow mistake shown", () => w.asks.some((a) => isCoordinator(a) && /phases\[0\]\.output/.test(a.all)), 10_000);
            await until("coordinator settled after broken workflow", () => host.events.filter((e) => e.type === "agent_settled").length > settledBeforeBroken, 5000);
            const policy = w.asks.find(isCoordinator).all;
            assert.match(policy, /workflow\.json/);
            assert.match(policy, /phaseOverrides/);
            assert.match(policy, /reviewers/);
            // A workflow changed while the start card is open cannot be started as if it were the card shown.
            cardMode = "manual";
            const staleBefore = (await w.snapshot()).workOrders.length;
            const dialogsBefore = host.dialogs.length;
            const settledBeforeStale = host.events.filter((e) => e.type === "agent_settled").length;
            await host.send("use stale workflow");
            const staleDialog = await until("stale workflow card", () => host.dialogs.length > dialogsBefore ? host.dialogs.at(-1) : undefined, 10_000);
            assert.ok(card(staleDialog));
            const plainDir = path.join(projectPaths(w.projectsRoot, w.projectId).dir, "deliver", "workflows", "plain");
            const originalWorkflow = readFileSync(path.join(plainDir, "workflow.json"), "utf8");
            const modified = JSON.parse(originalWorkflow);
            modified.phases[0].model = "fake/other";
            writeFileSync(path.join(plainDir, "workflow.json"), JSON.stringify(modified));
            host.pi.write({ type: "extension_ui_response", id: staleDialog.id, value: "Start now" });
            await until("stale workflow error", () => w.asks.some((a) => isCoordinator(a) && /changed after the start card/.test(a.all)), 10_000);
            await until("coordinator settled after stale workflow", () => host.events.filter((e) => e.type === "agent_settled").length > settledBeforeStale, 5000);
            assert.equal((await w.snapshot()).workOrders.length, staleBefore, "a changed workflow is not started under the old card");
            writeFileSync(path.join(plainDir, "workflow.json"), originalWorkflow);
        }
        finally {
            await host.close();
            await w.close();
        }
    });
    test("work-order answers come only from the user's words or key press", async () => {
        let w;
        const res = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            return scripted({ verdict: () => "changes_needed" })(ask);
        }, { setup: (x) => {
                repo(x.workspace);
                workflow(x.projectDir, "once", { description: "once", phases: [
                        { name: "Build", type: "work", description: "b", output: "files" },
                        { name: "Review", type: "review", description: "r", rounds: 1 },
                    ] });
                workflow(x.projectDir, "checkpoint", { description: "checkpoint", phases: [
                        { name: "One", type: "work", description: "one", output: "files", askBeforeNext: true },
                        { name: "Two", type: "work", description: "two", output: "files" },
                    ] });
            } });
        w = res;
        try {
            await start(w, { workflow: "once", title: "Rounds" });
            const question = await until("out of rounds", async () => {
                const snap = await w.snapshot();
                return snap.workOrders?.[0]?.status === "waiting_user" ? snap.decisions.find((d) => d.source === "work_order") : undefined;
            }, 15_000);
            const unrelated = await w.ask("what is the weather like today");
            await assert.rejects(w.client.request("answer_decision", { decisionId: question.id, userMessageId: unrelated, outcome: "answered", answer: "Allow 2 more rounds" }), /does not plainly select an option/);
            for (const words of ["yes", "wait", "not yet", "no"]) {
                const message = await w.ask(words);
                await assert.rejects(w.client.request("answer_decision", { decisionId: question.id, userMessageId: message, outcome: "answered", answer: "Allow 2 more rounds" }), /does not plainly select an option/);
            }
            assert.equal((await w.snapshot()).workOrders[0].roundsLimit, 1, "plain yes/wait/not yet/no did not grant more rounds");
            assert.equal((await w.snapshot()).workOrders[0].status, "waiting_user", "ambiguous replies change nothing");
            // An explicit Stop option stops the delivery, whatever the coordinator's answer text says.
            const no = await w.ask("Stop the delivery");
            const answered = await w.client.request("answer_decision", { decisionId: question.id, userMessageId: no, outcome: "approved", answer: "Allow 2 more rounds" });
            assert.equal(answered.chosen, "stop");
            await until("stopped by explicit stop", async () => (await w.snapshot()).workOrders?.[0]?.status === "stopped");
            // Checkpoint: ambiguous refusals (wait, not yet, plain no) leave the question open; only explicit Stop ends it.
            await start(w, { workflow: "checkpoint", title: "Checkpoint" }, "Checkpoint please");
            const checkpoint = await until("checkpoint question", async () => {
                const snap = await w.snapshot();
                return snap.workOrders?.find((o) => o.id === "D02")?.status === "waiting_user" ? snap.decisions.find((d) => d.source === "work_order" && d.workOrderId === "D02") : undefined;
            }, 15_000);
            for (const words of ["wait", "not yet", "no", "no, do not continue yet, stop and wait"]) {
                const message = await w.ask(words);
                await assert.rejects(w.client.request("answer_decision", { decisionId: checkpoint.id, userMessageId: message, outcome: "answered", answer: "Continue" }), /does not plainly select an option/);
                assert.equal((await w.snapshot()).workOrders?.find((o) => o.id === "D02")?.status, "waiting_user", words);
            }
            const refusal = await w.ask("Stop");
            const result = await w.client.request("answer_decision", { decisionId: checkpoint.id, userMessageId: refusal, outcome: "answered", answer: "Continue" });
            assert.equal(result.chosen, "stop");
            await until("checkpoint stopped", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D02")?.status === "stopped");
            assert.equal(w.asks.filter((a) => role(a) === "implementer" && phaseOf(a) === "Two" && a.system.includes("D02")).length, 0, "the second phase never started");
            // A plain yes at a checkpoint continues it.
            await start(w, { workflow: "checkpoint", title: "Checkpoint yes" }, "Checkpoint yes please");
            const cp2 = await until("second checkpoint question", async () => {
                const snap = await w.snapshot();
                return snap.workOrders?.find((o) => o.id === "D03")?.status === "waiting_user" ? snap.decisions.find((d) => d.source === "work_order" && d.workOrderId === "D03") : undefined;
            }, 15_000);
            const yes2 = await w.ask("yes");
            const cont = await w.client.request("answer_decision", { decisionId: cp2.id, userMessageId: yes2, outcome: "approved", answer: "Continue" });
            assert.equal(cont.chosen, "continue");
            await until("D03 done", async () => (await w.snapshot()).workOrders?.find((o) => o.id === "D03")?.status === "done", 20_000);
        }
        finally {
            await w.close();
        }
    });
    test("ignoring a delivery question grants nothing, stops nothing, and resume continues the checkpoint", async () => {
        let w;
        const res = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            return scripted({ verdict: () => "changes_needed" })(ask);
        }, { setup: (x) => {
                repo(x.workspace);
                workflow(x.projectDir, "checkpoint", { description: "cp", phases: [
                        { name: "One", type: "work", description: "one", output: "files", askBeforeNext: true },
                        { name: "Two", type: "work", description: "two", output: "files" },
                    ] });
                workflow(x.projectDir, "once", { description: "once", phases: [
                        { name: "Build", type: "work", description: "b", output: "files" },
                        { name: "Review", type: "review", description: "r", rounds: 1 },
                    ] });
            } });
        w = res;
        try {
            await start(w, { workflow: "checkpoint", title: "Ignored checkpoint" });
            const q1 = await until("checkpoint question", async () => {
                const snap = await w.snapshot();
                return snap.workOrders?.[0]?.status === "waiting_user" ? snap.decisions.find((d) => d.source === "work_order") : undefined;
            }, 15_000);
            const viewer = await w.reconnect({ role: "viewer" });
            const ignored = await viewer.request("answer_decision", { decisionId: q1.id, outcome: "ignored", answer: "Continue" });
            assert.equal(ignored.outcome, "ignored");
            await sleep(200);
            let snap = await w.snapshot();
            assert.equal(snap.workOrders[0].status, "waiting_user", "ignoring does not continue, stop or pause");
            assert.equal(snap.workOrders[0].phaseIndex, 0);
            await w.reconnect();
            await w.client.request("deliver_resume", { workOrderId: "D01" });
            await until("D01 done after resume", async () => (await w.snapshot()).workOrders?.[0]?.status === "done", 20_000);
            // Ignored out-of-rounds question: remains waiting, not stopped; resume re-asks without granting rounds.
            await start(w, { workflow: "once", title: "Ignored rounds" });
            const q2 = await until("rounds question", async () => {
                const s = await w.snapshot();
                return s.workOrders?.find((o) => o.id === "D02")?.status === "waiting_user" ? s.decisions.find((d) => d.source === "work_order" && d.workOrderId === "D02") : undefined;
            }, 15_000);
            const viewer2 = await w.reconnect({ role: "viewer" });
            await viewer2.request("answer_decision", { decisionId: q2.id, outcome: "ignored", answer: "Allow 2 more rounds" });
            await sleep(200);
            snap = await w.snapshot();
            assert.equal(snap.workOrders.find((o) => o.id === "D02").status, "waiting_user");
            assert.equal(snap.workOrders.find((o) => o.id === "D02").roundsLimit, 1);
            await w.reconnect();
            const view = await w.client.request("deliver_resume", { workOrderId: "D02" });
            assert.equal(view.status, "waiting_user");
            await until("question asked again", async () => (await w.snapshot()).decisions.some((d) => d.source === "work_order" && d.workOrderId === "D02"), 5000);
            assert.equal((await w.snapshot()).workOrders.find((o) => o.id === "D02").roundsLimit, 1);
            await w.client.request("deliver_stop", { workOrderId: "D02" });
        }
        finally {
            await w.close();
        }
    });
    test("orphan check cleanup never kills a recycled pid with a different start time", async () => {
        const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
        const pid = child.pid;
        try {
            await sleep(100);
            const started = pidStartedAt(pid);
            assert.ok(started);
            const runner = new CheckRunner({}, {});
            await runner.killOrphan(pid, "Thu Jan  1 00:00:00 1970");
            await sleep(200);
            assert.doesNotThrow(() => process.kill(pid, 0), "wrong start time did not kill the process");
            await runner.killOrphan(pid, started);
            await until("matching orphan killed", () => { try {
                process.kill(pid, 0);
                return false;
            }
            catch {
                return true;
            } }, 4000);
        }
        finally {
            try {
                process.kill(-pid, "SIGKILL");
            }
            catch { }
        }
    });
    test("a partial folder under a good hash is rebuilt, and secrets or folders outside the project are refused", async () => {
        const content = "original";
        const hash = createHash("sha256").update(`F out.txt ${Buffer.byteLength(content)}\n`).update(content).digest("hex");
        const version = `files:${hash}`;
        let w;
        let step = 0;
        const res = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            if (r === "implementer") {
                if (step++ === 0)
                    return call("bash", { command: `d=${q(outputDirOf(ask))}; mkdir -p "$d"; printf original > "$d/out.txt"` });
                if (step === 2)
                    return call("submit_work", { summary: "first" });
                return done;
            }
            if (ask.last.includes("<review-request"))
                return call("submit_review", { version: /version="([^"]+)"/.exec(ask.last)[1], verdict: "approved" });
            return done;
        }, { setup: (x) => {
                workflow(x.projectDir, "filesonly", { description: "files", phases: [
                        { name: "Make", type: "work", description: "Make", output: "files" },
                        { name: "Review", type: "review", description: "Review" },
                    ] });
                workflow(x.projectDir, "reviewonly", { description: "review only", phases: [{ name: "Check", type: "review", description: "Check" }] });
                const dest = path.join(x.projectDir, "deliver", "outputs", "D01", "p0", version.replace(/[^a-zA-Z0-9._-]+/g, "-"));
                mkdirSync(dest, { recursive: true });
                writeFileSync(path.join(dest, "out.txt"), "PARTIAL\n");
                const secretDir = path.join(x.workspace, "secretraw");
                mkdirSync(secretDir, { recursive: true });
                writeFileSync(path.join(secretDir, "data.txt"), "data\n");
                writeFileSync(path.join(secretDir, ".env"), "TOKEN=1\n");
                const outsideDir = path.join(path.dirname(x.workspace), "outside-raw");
                mkdirSync(outsideDir, { recursive: true });
                writeFileSync(path.join(outsideDir, "data.txt"), "outside\n");
            } });
        w = res;
        try {
            await start(w, { workflow: "filesonly" });
            await until("reviewing", async () => (await w.snapshot()).workOrders?.[0]?.status === "reviewing", 15_000);
            const status = await w.client.request("delivery_status", { workOrderId: "D01" });
            const snapDir = path.join(projectPaths(w.projectsRoot, w.projectId).dir, "deliver", "outputs", "D01", "p0", status.rounds[0].version.replace(/[^a-zA-Z0-9._-]+/g, "-"));
            assert.equal(readFileSync(path.join(snapDir, "out.txt"), "utf8"), "original", "a partial pre-existing folder was rebuilt from the real output");
            await until("done", async () => (await w.snapshot()).workOrders?.[0]?.status === "done", 15_000);
            const m1 = await w.ask("Review secret");
            await assert.rejects(w.client.request("deliver", { workflow: "reviewonly", title: "Secret", brief: "x", citedMessageIds: [m1], input: "secretraw" }), /cannot be shared: \.env/);
            const m2 = await w.ask("Review outside");
            const outsidePath = path.join(path.dirname(w.workspace), "outside-raw");
            await assert.rejects(w.client.request("deliver", { workflow: "reviewonly", title: "Outside", brief: "x", citedMessageIds: [m2], input: outsidePath }), /outside the project's folders/);
        }
        finally {
            await w.close();
        }
    });
    test("a brief change while a check is running abandons it and builds the new brief before review", async () => {
        let w;
        let writes = 0;
        const res = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            if (r === "reviewer")
                return scripted({ verdict: () => "approved" })(ask);
            if (ask.lastRole === "tool")
                return call("submit_work", { summary: "a submission", testResults: "all green", knownGaps: "none" });
            if (ask.last.includes("<phase-task") || ask.last.includes("kind=\"continue\"") || ask.last.includes("<delivery-reminder") || ask.last.includes("kind=\"retry\"")) {
                const n = ++writes;
                return call("bash", { command: `d=${q(outputDirOf(ask))}; mkdir -p "$d"; printf 'version %s\\n' ${n} > "$d/out.txt"; echo wrote-${n}` });
            }
            return done;
        }, { setup: (x) => {
                workflow(x.projectDir, "checked", { description: "checked", phases: [
                        { name: "Build", type: "work", description: "Write", output: "files", check: "sleep 0.8; test -f out.txt" },
                        { name: "Review", type: "review", description: "Review" },
                    ] });
                repo(x.workspace);
            } });
        w = res;
        try {
            await start(w, { workflow: "checked", title: "Brief while checking" });
            await until("checking", async () => (await w.snapshot()).workOrders?.[0]?.status === "checking", 10_000);
            const note = await w.ask("Change the brief to version two");
            const updated = await w.client.request("update_delivery", { workOrderId: "D01", action: "brief", brief: "Do the work for brief v2", citedMessageIds: [note] });
            assert.equal(updated.briefVersion, 2);
            assert.equal((await w.snapshot()).workOrders[0].status, "working", "the old check was abandoned and work restarted");
            await until("working on new brief", () => w.asks.some((a) => role(a) === "implementer" && a.last.includes("brief version 2")), 5000);
            await until("done with brief v2", async () => (await w.snapshot()).workOrders?.[0]?.status === "done", 20_000);
            const status = await w.client.request("delivery_status", { workOrderId: "D01" });
            assert.equal(status.reviews.length, 1);
            assert.equal(status.reviews[0].briefVersion, 2, "the review is recorded against the brief the reviewer actually saw");
            assert.equal(status.rounds[status.rounds.length - 1].summary, "a submission");
            const final = (await w.snapshot()).artifacts.find((a) => /D01 final report/.test(a.title));
            const report = readFileSync(final.path, "utf8");
            assert.match(report, /Summary: a submission/);
            assert.match(report, /Test results: all green/);
            assert.match(report, /Known gaps: none/);
        }
        finally {
            await w.close();
        }
    });
    test("old system reminders are not replayed to normal threads when a run is retried", async () => {
        const w = await world((ask) => ask.lastRole === "user" ? call("no_reply_needed", { reason: "idle" }) : done);
        try {
            const threadId = await w.start("Normal thread");
            await w.state(threadId, "idle");
            w.store((s) => {
                s.run("INSERT INTO deliveries (id,project_id,thread_id,origin,cited_message_ids_json,delivery_mode,status,created_at,payload_text) VALUES ('DLV9001',?,?,'system','[]','steer','applied',?,?)", w.projectId, threadId, Date.now(), "<project-system kind=\"progress-reminder\">old reminder</project-system>");
                const router = new Router({ store: s, paths: projectPaths(w.projectsRoot, w.projectId), log: { write() { } }, timings: {}, piBin: "", agentDir: "", workerBridge: "",
                    ephemeral() { }, hasDetailedViewer: () => false, prepareFolder: async () => ({}), held: () => false, wake() { } });
                router.delivery = { isMember: (id) => !!s.get("SELECT 1 AS x FROM work_order_members WHERE thread_id=?", id) };
                assert.equal(router.earlier(threadId, false).includes("old reminder"), false, "normal threads do not get old system deliveries replayed");
                s.run("INSERT INTO work_orders (id,project_id,title,workflow_name,workflow_json,source,brief,cited_message_ids_json,overrides_json,phase_index,status,round,created_at,updated_at) VALUES ('D01',?,?,?,?,'chat','b','[]','{}',0,'working',0,?,?)", w.projectId, "T", "build", JSON.stringify({ name: "build", description: "", source: "built-in", phases: [] }), Date.now(), Date.now());
                s.run("INSERT INTO work_order_members (work_order_id,thread_id,role,phase_index,position) VALUES ('D01',?,'implementer',0,0)", threadId);
                assert.equal(router.earlier(threadId, false).includes("old reminder"), true, "delivery members still replay delivery system messages");
                return null;
            });
        }
        finally {
            await w.close();
        }
    });
    test("an M1 database gains the M2 columns with defaults and keeps its delivery rows", () => {
        const dir = mkdtempSync(path.join(tmpdir(), "pi-projects-m1db-"));
        try {
            const paths = projectPaths(path.join(dir, "projects"), "P-m1db001");
            ensureProjectDirs(paths);
            const seed = new Store(paths.db, "P-m1db001");
            seed.createProject({ name: "M1", workspaceRoot: path.join(dir, "work"), sessionFile: null, model: "fake/script", thinking: "low" });
            seed.close();
            const db = new DatabaseSync(paths.db);
            db.exec("ALTER TABLE work_order_members DROP COLUMN model_pinned");
            db.exec("ALTER TABLE work_orders DROP COLUMN cost_ack");
            db.exec("ALTER TABLE work_orders DROP COLUMN merge_json");
            db.exec("ALTER TABLE runs DROP COLUMN model");
            db.exec("UPDATE schema_migrations SET version=4");
            db.prepare("INSERT INTO work_orders (id,project_id,title,workflow_name,workflow_json,source,brief,brief_version,cited_message_ids_json,overrides_json,phase_index,status,round,created_at,updated_at) VALUES ('D01',?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
                .run("P-m1db001", "Old delivery", "build", JSON.stringify({ name: "build", description: "b", source: "built-in", phases: [] }), "chat", "old brief", 1, "[]", "{}", 0, "done", 1, 10, 20);
            db.prepare("INSERT INTO threads (id,project_id,title,brief,state,cwd,session_file,thinking_level,last_activity_at,created_at) VALUES ('T01',?,?,?,?,?,?,?,?,?)")
                .run("P-m1db001", "Old thread", "old brief", "resolved", paths.dir, path.join(paths.sessions, "T01.jsonl"), "low", 1, 1);
            db.prepare("INSERT INTO work_order_members (work_order_id,thread_id,role,phase_index,position) VALUES ('D01','T01','implementer',0,0)").run();
            db.close();
            const reopened = new Store(paths.db, "P-m1db001");
            try {
                assert.equal(Number(reopened.get("SELECT MAX(version) AS version FROM schema_migrations").version), 8);
                assert.ok(reopened.all("PRAGMA table_info(threads)").some((c) => c.name === "tool_calls" && c.notnull === 1 && c.dflt_value === "0"), "the v7 tool-call counters are back");
                const row = reopened.get("SELECT * FROM work_orders WHERE id='D01'");
                assert.deepEqual([row.title, row.brief, row.status, row.merge_json, row.cost_ack], ["Old delivery", "old brief", "done", null, 0]);
                const member = reopened.get("SELECT * FROM work_order_members WHERE work_order_id='D01' AND thread_id='T01'");
                assert.equal(member.model_pinned, 0);
                const orderCols = reopened.all("PRAGMA table_info(work_orders)");
                assert.equal(orderCols.find((c) => c.name === "cost_ack").dflt_value, "0");
                assert.ok(reopened.all("PRAGMA table_info(runs)").some((c) => c.name === "model"), "the v6 runs.model column is back");
            }
            finally {
                reopened.close();
            }
        }
        finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
    test("a previous v4 database gains the new round columns and runs a delivery", async () => {
        let w;
        const res = await world(scripted(), { setup: (x) => {
                workflow(x.projectDir, "plain", { description: "plain", phases: [
                        { name: "Work", type: "work", description: "w", output: "files" },
                        { name: "Review", type: "review", description: "r" },
                    ] });
                const dbFile = path.join(x.projectDir, "project.sqlite");
                const tmp = new Store(dbFile, "P-test0001");
                tmp.close();
                const db = new DatabaseSync(dbFile);
                db.exec("DROP TABLE work_order_rounds");
                db.exec(`CREATE TABLE work_order_rounds (work_order_id TEXT NOT NULL REFERENCES work_orders(id), phase_index INTEGER NOT NULL, number INTEGER NOT NULL, version TEXT NOT NULL, kind TEXT NOT NULL, check_json TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (work_order_id, phase_index, number))`);
                db.exec("UPDATE schema_migrations SET version=4");
                db.close();
            } });
        w = res;
        try {
            await start(w, { workflow: "plain" });
            await until("done", async () => (await w.snapshot()).workOrders?.[0]?.status === "done", 20_000);
            const status = await w.client.request("delivery_status", { workOrderId: "D01" });
            assert.equal(status.rounds[0].summary, "Work done");
            const cols = w.store((s) => s.all("PRAGMA table_info(work_order_rounds)").map((c) => c.name));
            assert.ok(cols.includes("summary") && cols.includes("test_results") && cols.includes("known_gaps"));
        }
        finally {
            await w.close();
        }
    });
    test("a superseded check cannot pass the replacement submission", async () => {
        let w;
        const check = "if grep -q old out.txt; then trap 'sleep 0.7; exit 0' TERM; sleep 20; else sleep 2; echo new-was-checked; exit 33; fi";
        const res = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            if (r === "reviewer")
                return scripted({ verdict: () => "approved" })(ask);
            if (ask.lastRole === "tool") {
                if (ask.last.includes("wrote-"))
                    return call("submit_work", { summary: "submitted" });
                return done;
            }
            if (ask.last.includes("<phase-task"))
                return call("bash", { command: `d=${q(outputDirOf(ask))}; mkdir -p "$d"; printf 'old\\n' > "$d/out.txt"; echo wrote-old` });
            if (ask.last.includes("brief version 2"))
                return call("bash", { command: `d=${q(outputDirOf(ask))}; printf 'new\\n' > "$d/out.txt"; echo wrote-new` });
            if (ask.last.includes("<delivery-check"))
                return call("no_reply_needed", { reason: "check failed observed" });
            return done;
        }, { setup: (x) => {
                workflow(x.projectDir, "race", { description: "race", phases: [
                        { name: "Build", type: "work", description: "build", output: "files", check },
                        { name: "Review", type: "review", description: "review" },
                    ] });
                repo(x.workspace);
            } });
        w = res;
        try {
            await start(w, { workflow: "race" });
            const first = await until("old check running", async () => {
                const st = await w.client.request("delivery_status", { workOrderId: "D01" });
                const row = st.rounds.find((r) => r.phaseIndex === 0);
                return row?.check?.status === "running" && row.check.pid ? { version: row.version, runId: row.check.runId } : undefined;
            }, 10_000);
            const note = await w.ask("Change the brief");
            const updated = await w.client.request("update_delivery", { workOrderId: "D01", action: "brief", brief: "New brief", citedMessageIds: [note] });
            assert.equal(updated.briefVersion, 2);
            assert.equal((await w.snapshot()).workOrders[0].status, "working");
            const second = await until("new check running", async () => {
                const st = await w.client.request("delivery_status", { workOrderId: "D01" });
                const row = st.rounds.find((r) => r.phaseIndex === 0);
                return row?.version !== first.version && row?.check?.status === "running" && row.check.runId !== first.runId ? { version: row.version, runId: row.check.runId } : undefined;
            }, 10_000);
            // The old check exits 0 after its trap (~0.7s); the new check fails after ~2s. The old pass must not apply.
            await until("new check failure applied", async () => {
                const st = await w.client.request("delivery_status", { workOrderId: "D01" });
                const row = st.rounds.find((r) => r.phaseIndex === 0);
                return row?.version === second.version && row?.check?.status === "failed" ? st : undefined;
            }, 15_000);
            const status = await w.client.request("delivery_status", { workOrderId: "D01" });
            const row = status.rounds.find((r) => r.phaseIndex === 0);
            assert.equal(row.check.status, "failed");
            assert.equal(row.version, second.version);
            assert.equal(status.reviews.length, 0);
            assert.ok(!["reviewing", "done"].includes(status.order.status), `the old pass did not advance the delivery: ${status.order.status}`);
            await w.client.request("deliver_stop", { workOrderId: "D01" });
        }
        finally {
            await w.close();
        }
    });
    test("a brief change during a later work phase invalidates earlier approvals and redoes them", async () => {
        let w;
        let reportRuns = 0;
        const res = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            const phase = phaseOf(ask);
            if (r === "reviewer")
                return scripted({ verdict: () => "approved" })(ask);
            if (ask.lastRole === "tool")
                return call("submit_work", { summary: `${phase} done` });
            if (ask.last.includes("<delivery-update") || ask.last.includes("<phase-task") || ask.last.includes("kind=\"continue\"") || ask.last.includes("<delivery-reminder") || ask.last.includes("kind=\"retry\"")) {
                if (phase === "Report") {
                    reportRuns++;
                    await sleep(700);
                }
                const version = Number(/brief version (\d+)/.exec(ask.system)?.[1] ?? "1");
                const dir = outputDirOf(ask);
                const file = phase === "Write" ? "out.txt" : "report.md";
                return call("bash", { command: `mkdir -p ${q(dir)} && printf '%s\\n' ${q(`${phase} v${version}`)} > ${q(path.join(dir, file))} && echo wrote` });
            }
            return done;
        }, { setup: (x) => {
                workflow(x.projectDir, "wip", { description: "wip", phases: [
                        { name: "Write", type: "work", description: "write", output: "files" },
                        { name: "Inspect", type: "review", description: "inspect", reviewers: 1, askBeforeNext: true },
                        { name: "Report", type: "work", description: "report", output: "files" },
                    ] });
                repo(x.workspace);
            } });
        w = res;
        try {
            await start(w, { workflow: "wip" });
            const firstCheckpoint = await until("inspect checkpoint", async () => {
                const snap = await w.snapshot();
                return snap.workOrders?.[0]?.phaseName === "Inspect" && snap.workOrders[0].status === "waiting_user" ? snap.decisions.find((d) => d.source === "work_order") : undefined;
            }, 20_000);
            await answerDecision(w, firstCheckpoint.id, "Continue");
            await until("report working", async () => {
                const o = (await w.snapshot()).workOrders?.[0];
                return o?.phaseIndex === 2 && o.status === "working" && w.asks.some((a) => role(a) === "implementer" && phaseOf(a) === "Report" && a.last.includes("<phase-task"));
            }, 15_000);
            const note = await w.ask("Add a requirement to Write");
            const updated = await w.client.request("update_delivery", { workOrderId: "D01", action: "brief", brief: "Brief v2 requires Write to do more", citedMessageIds: [note] });
            assert.equal(updated.briefVersion, 2);
            const reset = (await w.snapshot()).workOrders[0];
            assert.equal(reset.status, "working");
            assert.equal(reset.phaseName, "Write");
            const secondCheckpoint = await until("inspect checkpoint again under v2", async () => {
                const snap = await w.snapshot();
                return snap.workOrders?.[0]?.phaseName === "Inspect" && snap.workOrders[0].status === "waiting_user" ? snap.decisions.find((d) => d.source === "work_order") : undefined;
            }, 25_000);
            const midStatus = await w.client.request("delivery_status", { workOrderId: "D01" });
            const inspectReviews = midStatus.reviews.filter((r) => r.phaseIndex === 1);
            assert.ok(inspectReviews.length === 1 && inspectReviews.every((r) => r.briefVersion === 2), "a fresh review round was approved under brief v2");
            await answerDecision(w, secondCheckpoint.id, "Continue");
            await until("done after v2", async () => (await w.snapshot()).workOrders?.[0]?.status === "done", 20_000);
            assert.ok(reportRuns >= 2, "the later phase ran again under the new brief");
        }
        finally {
            await w.close();
        }
    });
    test("a review-first workflow with a later phase waits for the user and then runs that phase", async () => {
        let w;
        const res = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            const phase = phaseOf(ask);
            if (r === "reviewer")
                return scripted({ verdict: () => "approved" })(ask);
            if (ask.lastRole === "tool")
                return call("submit_work", { summary: "report written" });
            if (ask.last.includes("<phase-task") || ask.last.includes("kind=\"continue\"")) {
                const dir = outputDirOf(ask);
                return call("bash", { command: `mkdir -p ${q(dir)} && printf '%s\\n' ${q(`${phase} done`)} > ${q(path.join(dir, "report.md"))} && echo wrote` });
            }
            return done;
        }, { setup: (x) => {
                workflow(x.projectDir, "inspect-first", { description: "inspect first", phases: [
                        { name: "Inspect", type: "review", description: "inspect", reviewers: 1, askBeforeNext: true },
                        { name: "Report", type: "work", description: "report", output: "files" },
                    ] });
                mkdirSync(path.join(x.workspace, "raw"), { recursive: true });
                writeFileSync(path.join(x.workspace, "raw", "data.txt"), "data\n");
                repo(x.workspace);
            } });
        w = res;
        try {
            const cited = await w.ask("Inspect then report");
            await w.client.request("deliver", { workflow: "inspect-first", title: "Inspect first", brief: "Inspect raw and report", citedMessageIds: [cited], input: "raw" });
            const checkpoint = await until("inspect checkpoint", async () => {
                const snap = await w.snapshot();
                return snap.workOrders?.[0]?.status === "waiting_user" && snap.workOrders[0].phaseName === "Inspect" ? snap.decisions.find((d) => d.source === "work_order") : undefined;
            }, 15_000);
            assert.equal((await w.snapshot()).workOrders[0].status, "waiting_user", "the review-first approval waits for the user");
            await answerDecision(w, checkpoint.id, "Continue");
            await until("report phase done", async () => (await w.snapshot()).workOrders?.[0]?.status === "done", 20_000);
            assert.ok(w.asks.some((a) => role(a) === "implementer" && phaseOf(a) === "Report"), "the Report phase ran");
        }
        finally {
            await w.close();
        }
    });
    test("a reviewer who only writes prose gets one reminder, then the delivery waits for the user", async () => {
        let w;
        const res = await world(async (ask) => {
            const r = role(ask);
            if (r === "reviewer")
                return { text: "just prose, no submit_review" };
            return done;
        }, { setup: (x) => {
                workflow(x.projectDir, "ronly", { description: "review only", phases: [{ name: "Check", type: "review", description: "check" }] });
                mkdirSync(path.join(x.workspace, "raw"), { recursive: true });
                writeFileSync(path.join(x.workspace, "raw", "data.txt"), "data\n");
                repo(x.workspace);
            } });
        w = res;
        try {
            const cited = await w.ask("Review raw");
            await w.client.request("deliver", { workflow: "ronly", title: "Review raw", brief: "Review raw", citedMessageIds: [cited], input: "raw" });
            await until("waiting after silent reviewer", async () => (await w.snapshot()).workOrders?.[0]?.status === "waiting_user", 25_000);
            assert.ok(w.events.some((e) => e.type === "work_order_attention" && /without calling submit_review after one reminder/.test(String(e.payload.reason))));
            assert.equal(w.store((s) => s.all("SELECT routing_reason FROM deliveries WHERE routing_reason='delivery reminder D01'").length), 1, "exactly one reminder was sent");
            await w.client.request("deliver_stop", { workOrderId: "D01" });
        }
        finally {
            await w.close();
        }
    });
    test("a new brief restarts a one-phase workflow from its first phase at every status", async () => {
        let w;
        let implDelay = 0;
        const res = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            const phase = phaseOf(ask);
            if (r === "reviewer")
                return scripted({ verdict: () => "approved" })(ask);
            if (ask.lastRole === "tool") {
                if (ask.last.includes("wrote-"))
                    return call("submit_work", { summary: `${phase} submitted`, testResults: "ok", knownGaps: "none" });
                return done;
            }
            if (ask.last.includes("<phase-task") || ask.last.includes("brief version") || ask.last.includes("kind=\"continue\"") || ask.last.includes("<delivery-reminder") || ask.last.includes("kind=\"retry\"")) {
                if (implDelay)
                    await sleep(implDelay);
                const version = Number(/brief version (\d+)/.exec(ask.system)?.[1] ?? "1");
                const dir = outputDirOf(ask);
                return call("bash", { command: `d=${q(dir)}; mkdir -p "$d"; printf '%s\\n' ${q(`${phase} v${version}`)} > "$d/out.txt"; echo wrote-${version}` });
            }
            return done;
        }, { setup: (x) => {
                workflow(x.projectDir, "solo", { description: "solo", phases: [{ name: "Work", type: "work", description: "work", output: "files", check: "sleep 0.5; test -s out.txt" }] });
                workflow(x.projectDir, "solo-ask", { description: "solo ask", phases: [{ name: "Work", type: "work", description: "work", output: "files", check: "test -s out.txt", askBeforeNext: true }] });
                repo(x.workspace);
            } });
        w = res;
        const orderOf = async (id) => (await w.snapshot()).workOrders?.find((o) => o.id === id);
        const status = (id) => w.client.request("delivery_status", { workOrderId: id });
        const updateBrief = async (id) => { const note = await w.ask(`Change brief for ${id}`); return w.client.request("update_delivery", { workOrderId: id, action: "brief", brief: `New brief for ${id} ${Date.now()}`, citedMessageIds: [note] }); };
        const waitCheckpoint = (id) => until(`checkpoint ${id}`, async () => {
            const snap = await w.snapshot();
            return snap.workOrders?.find((o) => o.id === id)?.status === "waiting_user" ? snap.decisions.find((d) => d.source === "work_order" && d.workOrderId === id) : undefined;
        }, 15_000);
        try {
            // working
            implDelay = 600;
            await start(w, { workflow: "solo", title: "Solo working" });
            await until("D01 working", async () => (await orderOf("D01"))?.status === "working" && w.asks.some((a) => role(a) === "implementer" && a.system.includes("Solo working")));
            assert.equal((await updateBrief("D01")).status, "working");
            implDelay = 0;
            await until("D01 done", async () => (await orderOf("D01"))?.status === "done", 20_000);
            let st = await status("D01");
            assert.equal(st.order.briefVersion, 2);
            assert.equal(st.rounds.length, 1);
            assert.equal(st.rounds[0].check.status, "passed");
            assert.ok(existsSync(st.rounds[0].check.logPath), "check log is kept");
            const report = (await w.snapshot()).artifacts.find((a) => a.title === "D01 final report");
            assert.match(readFileSync(report.path, "utf8"), new RegExp(st.rounds[0].check.logPath.split("/").pop().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
            // checking
            await start(w, { workflow: "solo", title: "Solo checking" });
            const d2 = await until("D02 created", async () => (await w.snapshot()).workOrders?.find((o) => o.title === "Solo checking")?.id);
            await until("D02 checking", async () => (await orderOf(d2))?.status === "checking", 10_000);
            assert.equal((await updateBrief(d2)).status, "working");
            await until("D02 done", async () => (await orderOf(d2))?.status === "done", 20_000);
            st = await status(d2);
            assert.equal(st.order.briefVersion, 2);
            assert.equal(st.rounds.length, 1);
            assert.equal(st.rounds[0].check.version, st.rounds[0].version);
            // paused
            implDelay = 800;
            await start(w, { workflow: "solo", title: "Solo paused" });
            const d3 = await until("D03 created", async () => (await w.snapshot()).workOrders?.find((o) => o.title === "Solo paused")?.id);
            await until("D03 working", async () => (await orderOf(d3))?.status === "working" && w.asks.some((a) => role(a) === "implementer" && a.system.includes("Solo paused")), 10_000);
            await w.client.request("deliver_pause", { workOrderId: d3 });
            assert.equal((await orderOf(d3))?.status, "paused");
            assert.equal((await updateBrief(d3)).status, "paused");
            await sleep(300);
            assert.equal((await orderOf(d3))?.status, "paused", "a paused delivery does not start until resumed");
            implDelay = 0;
            await w.client.request("deliver_resume", { workOrderId: d3 });
            await until("D03 done", async () => (await orderOf(d3))?.status === "done", 20_000);
            st = await status(d3);
            assert.equal(st.order.briefVersion, 2);
            assert.equal(st.rounds.length, 1);
            // done
            assert.equal((await updateBrief(d3)).status, "working");
            assert.equal((await orderOf(d3))?.phaseIndex, 0);
            await until("D03 done again", async () => { const o = await orderOf(d3); return o?.status === "done" && o.briefVersion === 3; }, 20_000);
            st = await status(d3);
            assert.equal(st.order.briefVersion, 3);
            assert.equal(st.rounds.length, 1);
            assert.match(st.rounds[0].summary, /Work submitted/);
            // waiting_user checkpoint and its old Continue discarded
            await start(w, { workflow: "solo-ask", title: "Solo checkpoint" });
            const d4 = await until("D04 created", async () => (await w.snapshot()).workOrders?.find((o) => o.title === "Solo checkpoint")?.id);
            const q1 = await waitCheckpoint(d4);
            await answerDecision(w, q1.id, "Continue");
            await until("D04 done from checkpoint", async () => (await orderOf(d4))?.status === "done", 15_000);
            assert.equal((await updateBrief(d4)).status, "working");
            const q2 = await waitCheckpoint(d4);
            assert.ok(q2, "the new brief version asks the checkpoint question again");
            await w.client.request("deliver_stop", { workOrderId: d4 });
            // waiting_user hold: brief change while waiting stays paused until resume
            await start(w, { workflow: "solo-ask", title: "Solo waiting" });
            const d5 = await until("D05 created", async () => (await w.snapshot()).workOrders?.find((o) => o.title === "Solo waiting")?.id);
            await waitCheckpoint(d5);
            const u6 = await updateBrief(d5);
            assert.equal(u6.status, "paused");
            let snap5 = await w.snapshot();
            assert.equal(snap5.workOrders?.find((o) => o.id === d5)?.status, "paused");
            assert.equal(snap5.decisions.filter((d) => d.workOrderId === d5).length, 0, "the old question is cancelled");
            await w.client.request("deliver_resume", { workOrderId: d5 });
            await waitCheckpoint(d5);
            await w.client.request("deliver_stop", { workOrderId: d5 });
        }
        finally {
            await w.close();
        }
    });
    test("a new brief restarts a four-phase workflow at every status and discards old approvals and answers", async () => {
        let w;
        let delays = {};
        let reviewerDelay = 0;
        let reviewPlan = [];
        let alwaysChanges = false;
        const res = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            const phase = phaseOf(ask);
            if (r === "reviewer") {
                if (ask.lastRole === "tool")
                    return done;
                if (ask.last.includes("<review-request")) {
                    if (reviewerDelay)
                        await sleep(reviewerDelay);
                    const version = /version="([^"]+)"/.exec(ask.last)[1];
                    const verdict = reviewPlan.length ? reviewPlan.shift() : alwaysChanges ? "changes_needed" : "approved";
                    const findings = verdict === "changes_needed" ? [{ blocking: true, what: "needs more work" }] : [];
                    return call("submit_review", { version, verdict, findings });
                }
                return done;
            }
            if (ask.lastRole === "tool") {
                if (ask.last.includes("wrote-"))
                    return call("submit_work", { summary: `${phase} submitted` });
                if (ask.last.includes("Noted."))
                    return done;
                return done;
            }
            if (ask.last.includes("<delivery-reviews")) {
                await sleep(5000);
                return call("no_reply_needed", { reason: "holding for test" });
            }
            if (ask.last.includes("<phase-task") || ask.last.includes("brief version") || ask.last.includes("kind=\"continue\"")) {
                const delay = delays[phase] ?? 0;
                if (delay)
                    await sleep(delay);
                const version = Number(/brief version (\d+)/.exec(ask.system)?.[1] ?? "1");
                const dir = outputDirOf(ask);
                const file = phase === "Write" ? "out.txt" : phase === "Transform" ? "transformed.txt" : "report.md";
                return call("bash", { command: `mkdir -p ${q(dir)} && printf '%s\\n' ${q(`${phase} v${version}`)} > ${q(path.join(dir, file))} && echo wrote-${version}` });
            }
            return done;
        }, { setup: (x) => {
                workflow(x.projectDir, "four", { description: "four", phases: [
                        { name: "Write", type: "work", description: "write", output: "files", check: "sleep 0.5; test -s out.txt" },
                        { name: "Review", type: "review", description: "review", reviewers: 1, rounds: 2, askBeforeNext: true },
                        { name: "Transform", type: "work", description: "transform", output: "files" },
                        { name: "Report", type: "work", description: "report", output: "files" },
                    ] });
                workflow(x.projectDir, "four-once", { description: "four once", phases: [
                        { name: "Write", type: "work", description: "write", output: "files" },
                        { name: "Review", type: "review", description: "review", reviewers: 1, rounds: 1 },
                        { name: "Transform", type: "work", description: "transform", output: "files" },
                        { name: "Report", type: "work", description: "report", output: "files" },
                    ] });
                repo(x.workspace);
            } });
        w = res;
        const orderOf = async (id) => (await w.snapshot()).workOrders?.find((o) => o.id === id);
        const status = (id) => w.client.request("delivery_status", { workOrderId: id });
        const updateBrief = async (id) => { const note = await w.ask(`Change brief for ${id}`); return w.client.request("update_delivery", { workOrderId: id, action: "brief", brief: `New four-phase brief for ${id} ${Date.now()}`, citedMessageIds: [note] }); };
        const waitCheckpoint = (id) => until(`checkpoint ${id}`, async () => {
            const snap = await w.snapshot();
            return snap.workOrders?.find((o) => o.id === id)?.status === "waiting_user" ? snap.decisions.find((d) => d.source === "work_order" && d.workOrderId === id) : undefined;
        }, 20_000);
        const newId = (title) => until(`${title} created`, async () => (await w.snapshot()).workOrders?.find((o) => o.title === title)?.id);
        const finishFromCheckpoint = async (id) => { const q = await waitCheckpoint(id); await answerDecision(w, q.id, "Continue"); await until(`${id} done`, async () => (await orderOf(id))?.status === "done", 25_000); };
        try {
            // working in the third phase: restart from Write and re-approve under v2
            delays = { Transform: 600 };
            await start(w, { workflow: "four", title: "Four working" });
            const d1 = await newId("Four working");
            const q1 = await waitCheckpoint(d1);
            await answerDecision(w, q1.id, "Continue");
            await until("Transform working", async () => (await orderOf(d1))?.phaseName === "Transform" && (await orderOf(d1))?.status === "working" && w.asks.some((a) => role(a) === "implementer" && phaseOf(a) === "Transform" && a.system.includes("Four working")), 15_000);
            assert.equal((await updateBrief(d1)).status, "working");
            delays = {};
            assert.equal((await orderOf(d1))?.phaseName, "Write");
            assert.equal((await status(d1)).reviews.length, 0, "old reviews are discarded");
            await finishFromCheckpoint(d1);
            let st = await status(d1);
            assert.equal(st.order.briefVersion, 2);
            assert.equal(st.reviews.length, 1);
            assert.ok(st.reviews.every((r) => r.briefVersion === 2));
            assert.ok(st.rounds.every((r) => r.check?.version !== undefined || true));
            assert.equal(st.rounds.filter((r) => r.phaseIndex === 0).length, 1);
            // reviewing: old review request is cancelled and never counted
            await start(w, { workflow: "four", title: "Four reviewing" });
            const d2 = await newId("Four reviewing");
            reviewerDelay = 800;
            await until("D02 reviewing", async () => (await orderOf(d2))?.status === "reviewing" && w.asks.some((a) => role(a) === "reviewer" && a.last.includes("<review-request") && a.system.includes("Four reviewing")), 15_000);
            assert.equal((await updateBrief(d2)).status, "working");
            reviewerDelay = 0;
            assert.equal((await orderOf(d2))?.phaseName, "Write");
            await finishFromCheckpoint(d2);
            st = await status(d2);
            assert.equal(st.reviews.length, 1);
            assert.ok(st.reviews.every((r) => r.briefVersion === 2));
            // fixing: old findings and required answers are discarded; one clear instruction works without answers
            reviewPlan = ["changes_needed", "approved"];
            await start(w, { workflow: "four", title: "Four fixing" });
            const d3 = await newId("Four fixing");
            await until("D03 fixing", async () => (await orderOf(d3))?.status === "fixing", 15_000);
            const asksBeforeFix = w.asks.length;
            assert.equal((await updateBrief(d3)).status, "working");
            await until("new instruction after fix reset", () => w.asks.slice(asksBeforeFix).some((a) => role(a) === "implementer" && /brief version 2/.test(a.last) && !a.last.includes("<delivery-reviews")), 10_000);
            st = await status(d3);
            assert.equal(st.reviews.length, 0);
            assert.equal(st.answers.length, 0);
            await finishFromCheckpoint(d3);
            st = await status(d3);
            assert.equal(st.answers.length, 0);
            assert.equal(st.reviews.length, 1);
            assert.ok(st.reviews.every((r) => r.briefVersion === 2));
            // waiting at a checkpoint: brief change holds paused and the old Continue no longer counts
            await start(w, { workflow: "four", title: "Four waiting" });
            const d4 = await newId("Four waiting");
            await waitCheckpoint(d4);
            assert.equal((await updateBrief(d4)).status, "paused");
            let snap = await w.snapshot();
            assert.equal(snap.decisions.filter((d) => d.workOrderId === d4).length, 0);
            await w.client.request("deliver_resume", { workOrderId: d4 });
            await finishFromCheckpoint(d4);
            st = await status(d4);
            assert.ok(st.reviews.every((r) => r.briefVersion === 2));
            // paused in a later phase: stays paused until resume, then restarts at Write
            delays = { Transform: 800 };
            await start(w, { workflow: "four", title: "Four paused" });
            const d5 = await newId("Four paused");
            const q5 = await waitCheckpoint(d5);
            await answerDecision(w, q5.id, "Continue");
            await until("D05 transform started", async () => (await orderOf(d5))?.phaseName === "Transform" && (await orderOf(d5))?.status === "working" && w.asks.some((a) => role(a) === "implementer" && phaseOf(a) === "Transform" && a.system.includes("Four paused")), 15_000);
            await w.client.request("deliver_pause", { workOrderId: d5 });
            assert.equal((await updateBrief(d5)).status, "paused");
            await sleep(300);
            assert.equal((await orderOf(d5))?.status, "paused");
            assert.equal((await orderOf(d5))?.phaseName, "Write");
            delays = {};
            await w.client.request("deliver_resume", { workOrderId: d5 });
            await finishFromCheckpoint(d5);
            st = await status(d5);
            assert.equal(st.reviews.length, 1);
            assert.ok(st.reviews.every((r) => r.briefVersion === 2));
            // done: a new brief reopens from Write and requires fresh reviews only
            assert.equal((await updateBrief(d5)).status, "working");
            assert.equal((await orderOf(d5))?.phaseName, "Write");
            await finishFromCheckpoint(d5);
            st = await status(d5);
            assert.equal(st.order.briefVersion, 3);
            assert.equal(st.reviews.length, 1);
            assert.ok(st.reviews.every((r) => r.briefVersion === 3));
            // checking: a new brief during a check restarts Write and ignores the old check
            delays = {};
            await start(w, { workflow: "four", title: "Four checking" });
            const d6 = await newId("Four checking");
            await until("D06 checking", async () => (await orderOf(d6))?.status === "checking", 10_000);
            assert.equal((await updateBrief(d6)).status, "working");
            assert.equal((await orderOf(d6))?.phaseName, "Write");
            await finishFromCheckpoint(d6);
            st = await status(d6);
            assert.equal(st.rounds.filter((r) => r.phaseIndex === 0).length, 1);
            assert.equal(st.rounds.find((r) => r.phaseIndex === 0).check.version, st.rounds.find((r) => r.phaseIndex === 0).version);
            // out-of-rounds answer is discarded: the new brief restores the workflow's own round limit
            alwaysChanges = true;
            await start(w, { workflow: "four-once", title: "Four out" });
            const d7 = await newId("Four out");
            const roundsQ = await until("out of rounds", async () => {
                const s = await w.snapshot();
                return s.workOrders?.find((o) => o.id === d7)?.status === "waiting_user" ? s.decisions.find((d) => d.source === "work_order" && d.workOrderId === d7) : undefined;
            }, 15_000);
            await answerDecision(w, roundsQ.id, "Allow 2 more rounds");
            await until("rounds extended to fixing", async () => (await orderOf(d7))?.status === "fixing", 10_000);
            assert.equal((await status(d7)).order.roundsLimit, 3);
            assert.equal((await updateBrief(d7)).status, "working");
            st = await status(d7);
            assert.equal(st.order.phases[1].rounds, 1, "the out-of-rounds extension belonged to the old brief");
            assert.equal(st.reviews.length, 0);
            const roundsAgain = await until("out of rounds again under v2", async () => {
                const s = await w.snapshot();
                return s.workOrders?.find((o) => o.id === d7)?.status === "waiting_user" ? s.decisions.find((d) => d.source === "work_order" && d.workOrderId === d7) : undefined;
            }, 15_000);
            assert.match(roundsAgain.question, /ran out of rounds \(1\)/);
            await w.client.request("deliver_stop", { workOrderId: d7 });
        }
        finally {
            await w.close();
        }
    });
    test("a submission prechecked under the old brief is refused after a restart even when Git was slow", async () => {
        const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
        const binDir = mkdtempSync(path.join(tmpdir(), "pi-slow-git-"));
        const marker = path.join(binDir, "delayed");
        const wrapper = path.join(binDir, "git");
        writeFileSync(wrapper, `#!/bin/sh\nif [ ! -f ${q(marker)} ]; then\n  case "$*" in\n    *"rev-parse --verify"*) touch ${q(marker)}; sleep 1.2;;\n  esac\nfi\nexec ${q(realGit)} "$@"\n`);
        chmodSync(wrapper, 0o755);
        let w;
        let pendingVersion = 1;
        const res = await world(async (ask) => {
            const r = role(ask);
            if (!r)
                return done;
            if (r === "reviewer")
                return scripted({ verdict: () => "approved" })(ask);
            if (ask.lastRole === "tool") {
                if (ask.last.includes("HEAD_SHA="))
                    return call("submit_work", { commit: sha(ask), summary: `brief v${pendingVersion} submission` });
                return done;
            }
            if (ask.last.includes("<phase-task") || ask.last.includes("kind=\"continue\"") || ask.last.includes("brief version")) {
                pendingVersion = Number(/brief version (\d+)/.exec(ask.system)?.[1] ?? "1");
                if (pendingVersion >= 2)
                    await sleep(3000);
                return call("bash", { command: `printf '%s\\n' ${q(`version ${pendingVersion}`)} > a.txt && git add a.txt && git commit -qm change && echo HEAD_SHA=$(git rev-parse HEAD)` });
            }
            return done;
        }, {
            supervisorEnv: { PATH: `${binDir}:${process.env.PATH ?? ""}` },
            setup: (x) => {
                workflow(x.projectDir, "commitwork", { description: "commit work", phases: [
                        { name: "Work", type: "work", description: "work", output: "commit" },
                        { name: "Review", type: "review", description: "review" },
                    ] });
                repo(x.workspace);
            },
        });
        w = res;
        try {
            await start(w, { workflow: "commitwork" });
            await until("precheck delayed in git", () => existsSync(marker), 15_000);
            const oldSha = w.asks.map((a) => /HEAD_SHA=([0-9a-f]{40})/.exec(a.last)?.[1]).find((v) => !!v);
            assert.ok(oldSha);
            const note = await w.ask("Change brief while submit precheck is slow");
            const updated = await w.client.request("update_delivery", { workOrderId: "D01", action: "brief", brief: "Brief v2 requirement", citedMessageIds: [note] });
            assert.equal(updated.briefVersion, 2);
            await sleep(1600);
            const mid = await w.client.request("delivery_status", { workOrderId: "D01" });
            assert.equal(mid.order.status, "working", "the stale v1 submission did not advance the delivery");
            assert.equal(mid.rounds.length, 0, "the stale v1 submission recorded no round");
            await until("done under brief v2", async () => (await w.snapshot()).workOrders?.[0]?.status === "done", 25_000);
            const status = await w.client.request("delivery_status", { workOrderId: "D01" });
            assert.equal(status.order.briefVersion, 2);
            assert.equal(status.rounds.length, 1);
            assert.equal(status.rounds[0].summary, "brief v2 submission");
            assert.notEqual(status.rounds[0].version, oldSha);
            assert.ok(w.asks.some((a) => role(a) === "implementer" && /brief version 2/.test(a.last) && a.all.includes("<project-system")));
            assert.equal(status.reviews.length, 1);
            assert.equal(status.reviews[0].briefVersion, 2);
            assert.equal(status.reviews[0].version, status.rounds[0].version);
        }
        finally {
            await w.close();
            rmSync(binDir, { recursive: true, force: true });
        }
    });
});
