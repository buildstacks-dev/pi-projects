import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { stateSection } from "../../extensions/policy.js";
import { alive, sleep, until, world } from "./helpers.js";
const done = { text: "ok" };
const call = (name, args = {}) => ({ tools: [{ name, args }] });
// Each test has its own folder, supervisor and model, so they can run side by side.
describe("workers", { concurrency: 6 }, () => {
    test("stateSection names what blocks a thread from resolving", () => {
        const thread = (id, title, state, extra = {}) => ({
            id, title, brief: "", state, rev: 1, cwd: "/work", model: null, thinkingLevel: "low", modelReason: null, checklist: null, liveSubtitle: null,
            reportDelivered: false, lastReport: null, summary: null, lastError: null, lastActivityAt: 0, createdAt: 0, resolvedAt: null, dependsOn: [],
            runningJobs: 0, costUsd: 0, runStartedAt: null, worktree: null, ...extra,
        });
        const decision = (id, threadId, source) => ({
            id, threadId, source, method: null, kind: "question", question: "What now?", options: null, allowFreeform: true,
            status: "pending", outcome: null, answer: null, createdAt: 0,
        });
        const snapshot = {
            seq: 1, version: "0", coordinatorAttached: true, rexAvailable: false, memory: [], artifacts: [], deliveries: [], pendingWakes: [], progress: { items: [], updatedAt: null },
            project: { id: "P-test0001", name: "Test", goal: "", workspaceRoot: "/work", allowedRoots: [], defaultModel: null, defaultThinking: "low", maxConcurrentWorkers: 2, dir: "/data" },
            threads: [
                thread("T01", "Ask", "waiting_user", { reportDelivered: true }),
                thread("T02", "Jobs", "idle", { runningJobs: 1 }),
                thread("T03", "Branch", "waiting_user"),
                thread("T04", "Done", "idle", { reportDelivered: true, lastReport: "All checks passed.\nReady to merge." }),
            ],
            decisions: [decision("DEC001", "T01", "tool"), decision("DEC002", "T03", "worktree")],
            jobs: [{ id: "J001", threadId: "T02", description: "Server", command: "sleep 30", cwd: "/work", status: "running", exitCode: null, startedAt: 0, endedAt: null, logTruncated: false }],
        };
        const text = stateSection(snapshot);
        assert.match(text, /- T01 · Ask · waiting_user · report delivered · cannot resolve yet: open question DEC001/);
        assert.match(text, /- T02 · Jobs · idle · cannot resolve yet: 1 running job \(J001 Server\)/);
        assert.match(text, /- T03 · Branch · waiting_user · cannot resolve yet: worktree decision DEC002/);
        assert.match(text, /^- T04 · Done · idle · report delivered · Pi's default model · low$/m, "a finished thread with no blocker can be resolved");
        assert.match(text, /^  latest report: All checks passed\. Ready to merge\.$/m, "the coordinator sees the latest report without the full card history");
    });
    test("a real worker gets its context, reports progress and settles", async () => {
        const w = await world((ask) => {
            if (ask.turn === 0)
                return call("update_checklist", { heading: "Plan", items: [{ status: "in_progress", text: "Look" }, { status: "pending", text: "Do" }], liveSubtitle: "Looking" });
            if (ask.turn === 1)
                return call("post_update", { text: "**Finished** the work." });
            if (ask.last.includes("PRIVATE"))
                return call("post_update", { text: "Local", notifyProjectChat: false });
            return done;
        }, {
            setup: ({ projectDir }) => {
                writeFileSync(path.join(projectDir, "project-instructions.md"), "Always use tabs.");
                mkdirSync(path.join(projectDir, "memory"), { recursive: true });
                writeFileSync(path.join(projectDir, "memory", "INDEX.md"), "- Database choice (database-choice.md)\n");
            },
        });
        try {
            writeFileSync(path.join(w.workspace, "plan.md"), "# The plan\nStep one");
            await w.client.request("attach_context", { path: "plan.md", pinToProject: true });
            const id = await w.start("Add harnesses");
            await w.state(id, "idle");
            const first = w.asks[0];
            assert.match(first.all, /<brief author="coordinator">\nBrief for Add harnesses/);
            assert.match(first.all, /<cited id="M001" author="user"/);
            assert.match(first.system, /Always use tabs\./);
            assert.match(first.system, /Database choice/);
            assert.ok(first.system.includes(path.join(w.workspace, "plan.md")));
            assert.ok(first.tools.includes("start_job"));
            assert.ok(!first.tools.includes("start_task"), "coordinator tools must not load in a worker");
            assert.ok(!first.tools.includes("codemode") && !first.tools.includes("tool_search"));
            const detail = await w.thread(id);
            assert.equal(detail.thread.checklist?.items.length, 2);
            assert.equal(detail.thread.liveSubtitle, "Looking");
            assert.ok(detail.thread.costUsd > 0);
            const updates = detail.timeline.filter((i) => i.kind === "update");
            assert.deepEqual(updates.map((u) => [u.text, u.fallback]), [["**Finished** the work.", false]]);
            assert.equal(detail.timeline.find((i) => i.kind === "task").status, "applied");
            assert.ok(w.events.some((e) => e.type === "delivery_applied"));
            assert.match(stateSection(await w.snapshot()), /idle · report delivered/);
            assert.match(stateSection(await w.snapshot()), /latest report: \*\*Finished\*\* the work\./);
            await w.client.request("reply_thread", { threadId: id, text: "PRIVATE" });
            await w.state(id, "idle");
            assert.doesNotMatch(stateSection(await w.snapshot()), /report delivered/);
        }
        finally {
            await w.close();
        }
    });
    test("the settle guard nudges once, then the last answer is published for the worker", async () => {
        const w = await world((ask) => ({ text: ask.all.includes("about to finish without updating") ? "Still only prose." : "Plain prose." }));
        try {
            const id = await w.start("Say nothing");
            await w.state(id, "idle");
            assert.equal(w.asks.length, 2);
            const updates = (await w.thread(id)).timeline.filter((i) => i.kind === "update");
            assert.deepEqual(updates.map((u) => [u.text, u.fallback]), [["Still only prose.", true]]);
        }
        finally {
            await w.close();
        }
    });
    test("an agent behind an ACP provider is not reminded about tools it cannot see", async () => {
        const w = await world(() => done, { timings: { watchdogMs: 300 }, setup: ({ agentDir }) => {
                mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
                writeFileSync(path.join(agentDir, "extensions", "outside.ts"), `
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
let turns = 0;
export default (pi) => pi.registerProvider("outside", { name: "Outside", api: "outside-acp", baseUrl: "acp://local", apiKey: "none",
  models: [{ id: "agent", name: "Agent", input: ["text"], reasoning: false, contextWindow: 100000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  streamSimple(model) {
    const stream = createAssistantMessageEventStream();
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const message = { role: "assistant", provider: model.provider, model: model.id, api: model.api, timestamp: Date.now(), stopReason: "stop", usage, content: [{ type: "text", text: "Turn " + ++turns }] };
    stream.push({ type: "start", partial: message });
    setTimeout(() => {
      stream.push({ type: "done", reason: "stop", message });
      stream.end();
    }, 900);
    return stream;
  } });
`);
            } });
        try {
            const id = await w.start("Outside", { model: "outside/agent" });
            await w.state(id, "idle");
            const updates = (await w.thread(id)).timeline.filter((i) => i.kind === "update");
            assert.deepEqual(updates.map((u) => [u.text, u.fallback]), [["Turn 1", true]]);
            assert.match(stateSection(await w.snapshot()), /idle · report delivered/);
            assert.equal(w.store((s) => s.all("SELECT id FROM deliveries WHERE origin='system'").length), 0);
        }
        finally {
            await w.close();
        }
    });
    test("the first message waits until the thread's model and effort are set", async () => {
        const w = await world(() => done);
        try {
            // Every request wakes the scheduler, which used to send the message while the worker was still being set up.
            let busy = true;
            const noise = (async () => { while (busy)
                await w.client.request("get_snapshot"); })();
            try {
                const ids = await Promise.all([1, 2].map((n) => w.start(`Careful ${n}`, { model: "fake/other", thinkingLevel: "high" })));
                for (const id of ids)
                    await w.state(id, "idle");
            }
            finally {
                busy = false;
                await noise;
            }
            for (const ask of w.asks)
                assert.deepEqual([ask.model, ask.effort], ["other", "high"]);
        }
        finally {
            await w.close();
        }
    });
    test("messages start an idle worker and steer a running one", async () => {
        const w = await world(async (ask) => {
            if (ask.last.includes("SECOND"))
                return call("react_to_message", { messageId: /id="(M\d+)" author="user"[^>]*>\nSECOND/.exec(ask.last)[1], emoji: "+1" });
            if (ask.lastRole === "tool")
                return done;
            if (ask.last.includes("FIRST"))
                return call("bash", { command: "sleep 1.5; echo slept" });
            return call("no_reply_needed", { reason: "waiting" });
        });
        try {
            const id = await w.start("Echo");
            await w.state(id, "idle");
            const first = await w.ask("FIRST");
            await w.client.request("route_message", { threadId: id, citedMessageIds: [first], delivery: "steer", reason: "test" });
            await until("the tool call", () => w.asks.some((a) => a.last.includes("FIRST")));
            await sleep(300);
            const second = await w.ask("SECOND <not a tag> & \"quoted\"");
            const { deliveryId } = await w.client.request("route_message", { threadId: "t1", citedMessageIds: [first, second], coordinatorNote: "Context only", delivery: "steer", reason: "clarification" });
            await until("acceptance", () => w.store((s) => s.get("SELECT status FROM deliveries WHERE id=?", deliveryId).status === "accepted"));
            await until("application", () => w.events.some((e) => e.type === "delivery_applied" && e.payload.id === deliveryId));
            await w.state(id, "idle");
            const relayed = w.asks.find((a) => a.last.includes("SECOND")).last;
            assert.match(relayed, /SECOND &lt;not a tag&gt; &amp; "quoted"/);
            assert.match(relayed, /<note author="coordinator">\nContext only/);
            const delivery = (await w.snapshot()).deliveries.find((d) => d.id === deliveryId);
            assert.deepEqual([delivery.status, delivery.reactions], ["applied", ["+1"]]);
            assert.equal(w.store((s) => s.get("SELECT COUNT(*) AS n FROM runs").n), 2, "the steered message joins the running run");
        }
        finally {
            await w.close();
        }
    });
    test("request_decision ends the turn and answers wake the worker", async () => {
        const w = await world((ask) => {
            if (ask.last.includes("<decision-answer"))
                return call("post_update", { text: "Thanks" });
            if (ask.lastRole === "user")
                return { tools: [
                        { name: "request_decision", args: { question: "Migrate the data?", options: [{ id: "y", label: "Yes" }, { id: "n", label: "No" }] } },
                        { name: "bash", args: { command: `touch ${path.join("/", "tmp", "never-pi-projects")}-$PPID; echo ran` } }
                    ] };
            return done;
        });
        try {
            const early = await w.ask("I like pancakes");
            const id = await w.start("Migrate");
            await w.state(id, "waiting_user");
            await until("the run to settle", () => w.events.some((e) => e.type === "run_settled"));
            assert.equal(w.asks.length, 1, "nothing runs after the question");
            const decision = (await w.snapshot()).decisions[0];
            const answer = (userMessageId, extra = {}) => w.client.request("answer_decision", { decisionId: decision.id, userMessageId, outcome: "approved", answer: "Yes, migrate", ...extra });
            await assert.rejects(answer(early), /before/);
            const spoken = await w.client.request("record_chat_message", { author: "coordinator", text: "yes" });
            await assert.rejects(answer(spoken.messageId), /not written by the user/);
            const reply = await w.ask("sure, land it");
            await assert.rejects(answer(reply), { code: "NEEDS_CONFIRM" }, "loose wording is not enough on its own");
            await answer(reply, { confirmed: true });
            await assert.rejects(answer(reply), { code: "DECISION_NOT_PENDING" });
            const routed = await w.client.request("route_message", { threadId: id, citedMessageIds: [reply], delivery: "steer", reason: "duplicate" });
            assert.equal(routed.duplicate, true);
            await w.state(id, "idle");
            const seen = w.asks.at(-2).last;
            assert.match(seen, /outcome="approved" interpreted-by="user"/);
            assert.match(seen, /sure, land it/);
            assert.equal(w.asks.filter((a) => a.lastRole === "user" && a.last.includes("sure, land it")).length, 1);
        }
        finally {
            await w.close();
        }
    });
    test("an answer that arrives before the asking turn ends shows the thread as working", async () => {
        const w = await world((ask) => {
            if (ask.last.includes("<decision-answer"))
                return call("bash", { command: "sleep 1" });
            if (ask.turn === 0)
                return { tools: [{ name: "post_update", args: { text: "Ready" } }, { name: "request_decision", args: { question: "Delete it?" } }] };
            if (ask.turn === 1)
                return { ...done, delayMs: 700 };
            return call("no_reply_needed", { reason: "done" });
        });
        try {
            const id = await w.start("Ask early");
            await w.state(id, "waiting_user");
            const answer = await w.ask("yes T01");
            await w.client.request("answer_decision", { decisionId: "DEC001", userMessageId: answer, outcome: "approved", answer: "yes" });
            await until("the answer to arrive", () => w.asks.some((a) => a.last.includes("<decision-answer")));
            assert.equal((await w.thread(id)).thread.state, "running");
            assert.equal(w.store((s) => s.get("SELECT COUNT(*) AS n FROM runs").n), 1, "the answer joined the live run");
        }
        finally {
            await w.close();
        }
    });
    test("direct replies leave a question open until the worker closes it", async () => {
        const w = await world((ask) => {
            if (ask.lastRole !== "user")
                return done;
            if (ask.last.includes("what does it save"))
                return call("post_update", { text: "It saves two hours." });
            if (ask.last.includes("go ahead"))
                return call("close_decision", { decisionId: "DEC001", userMessageId: /id="(M\d+)"/.exec(ask.last)[1], outcome: "approved", answer: "Go" });
            return call("request_decision", { question: "Automate it?" });
        });
        try {
            const id = await w.start("Automate");
            await w.state(id, "waiting_user");
            await until("settle", () => w.events.some((e) => e.type === "run_settled"));
            await w.client.request("reply_thread", { threadId: id, text: "what does it save?" });
            await until("the answer", async () => (await w.thread(id)).timeline.some((i) => i.kind === "update"));
            await w.state(id, "waiting_user");
            assert.equal((await w.snapshot()).decisions.length, 1);
            await w.client.request("reply_thread", { threadId: id, text: "go ahead" });
            await w.state(id, "idle");
            assert.equal((await w.snapshot()).decisions.length, 0);
        }
        finally {
            await w.close();
        }
    });
    test("resolve_self shortens a long summary instead of failing the resolve", async () => {
        const w = await world((ask) => (ask.turn === 0 ? call("resolve_self", { summary: "word ".repeat(600) }) : done));
        try {
            const id = await w.start("Long summary");
            await w.state(id, "resolved");
            const summary = w.store((s) => s.get("SELECT summary FROM threads WHERE id=?", id)).summary;
            assert.ok(summary.length <= 400, `stored summary is ${summary.length} chars`);
            assert.ok(summary.endsWith("…"), "the shortened summary says so");
        }
        finally {
            await w.close();
        }
    });
    test("publish_artifact shortens a long title instead of failing the publish", async () => {
        const w = await world((ask) => {
            if (ask.turn === 0)
                return call("publish_artifact", { path: "note.md", title: "T".repeat(250) });
            if (ask.turn === 1)
                return call("post_update", { text: "Done" });
            return done;
        }, { setup: ({ workspace }) => writeFileSync(path.join(workspace, "note.md"), "# Note\n") });
        try {
            const id = await w.start("Publish");
            await w.state(id, "idle");
            const artifact = w.store((s) => s.get("SELECT title FROM artifacts"));
            assert.ok(artifact.title.length <= 80, `stored title is ${artifact.title.length} chars`);
            assert.ok(artifact.title.endsWith("…"), "the shortened title says so");
        }
        finally {
            await w.close();
        }
    });
    test("close_decision shortens a long answer but never records a non-yes as approval", async () => {
        let replyId = "";
        const w = await world((ask) => {
            if (ask.last.includes("<direct-message")) {
                replyId = /id="(M\d+)"/.exec(ask.last)[1];
                return call("close_decision", { decisionId: "DEC001", userMessageId: replyId, outcome: "approved", answer: "ok" });
            }
            if (ask.last.includes("not a plain yes"))
                return call("close_decision", { decisionId: "DEC001", userMessageId: replyId, outcome: "answered", answer: "A".repeat(2000) });
            if (ask.lastRole === "tool")
                return done;
            return call("request_decision", { question: "Automate it?" });
        });
        try {
            const id = await w.start("Automate");
            await w.state(id, "waiting_user");
            await until("settle", () => w.events.some((e) => e.type === "run_settled"));
            await w.client.request("reply_thread", { threadId: id, text: "what will it cost?" });
            await w.state(id, "idle");
            const decision = w.store((s) => s.get("SELECT outcome, answer_json FROM decisions WHERE id='DEC001'"));
            const answer = JSON.parse(decision.answer_json);
            assert.equal(decision.outcome, "answered", "a reply that is not a plain yes is never recorded as approval");
            assert.ok(answer.length <= 1000, `stored answer is ${answer.length} chars`);
            assert.ok(answer.endsWith("…"), "the shortened answer says so");
        }
        finally {
            await w.close();
        }
    });
    test("a paused Pi dialog is answered through the supervisor", async () => {
        const extension = `export default (pi) => pi.on("tool_call", async (e, ctx) => {
    if (e.toolName === "bash" && !(await ctx.ui.confirm("Run it?", e.input.command))) return { block: true, reason: "declined by user" };
  });`;
        const w = await world((ask) => (ask.lastRole === "user" ? call("bash", { command: "echo allowed" }) : ask.last.includes("allowed") ? call("post_update", { text: "ran" }) : done), {
            setup: ({ agentDir }) => { mkdirSync(path.join(agentDir, "extensions")); writeFileSync(path.join(agentDir, "extensions", "gate.js"), extension); },
        });
        try {
            const id = await w.start("Gate");
            await w.state(id, "waiting_user");
            const [decision] = (await w.snapshot()).decisions;
            assert.deepEqual([decision.source, decision.kind, decision.method], ["rpc_ui", "permission", "confirm"]);
            const reply = await w.ask("ok, T01");
            await assert.rejects(w.client.request("answer_decision", { decisionId: decision.id, userMessageId: reply, outcome: "answered", answer: "ok" }), /approved or declined/);
            await w.client.request("answer_decision", { decisionId: decision.id, userMessageId: reply, outcome: "approved", answer: "ok" });
            await w.state(id, "idle");
            assert.ok((await w.thread(id)).timeline.some((i) => i.kind === "update" && i.text === "ran"));
        }
        finally {
            await w.close();
        }
    });
    test("only a plain yes to that question, or a key press, approves it", async () => {
        const extension = `export default (pi) => pi.on("tool_call", async (e, ctx) => {
    if (e.toolName === "bash" && !(await ctx.ui.confirm("Run it?", e.input.command))) return { block: true, reason: "declined by user" };
  });`;
        const w = await world((ask) => (ask.last.includes("Pick") ? call("request_decision", { question: "Delete the data?" }) : ask.lastRole === "user" ? call("bash", { command: `touch ${"ran.txt"}` }) : done), {
            setup: ({ agentDir }) => { mkdirSync(path.join(agentDir, "extensions")); writeFileSync(path.join(agentDir, "extensions", "gate.js"), extension); },
        });
        try {
            const gate = await w.start("Gate");
            const pick = await w.start("Pick");
            await w.state(gate, "waiting_user");
            await w.state(pick, "waiting_user");
            const { decisions } = await w.snapshot();
            const of = (id) => decisions.find((d) => d.threadId === id).id;
            const approve = async (thread, text) => w.client.request("answer_decision", { decisionId: of(thread), userMessageId: await w.ask(text), outcome: "approved", answer: "yes" });
            for (const text of ["what is the weather like?", "yes", "no T01", "don't approve T01", "yes T01?", "yes T02 but not T01", "T01 what does yes do", "yes T011"])
                await assert.rejects(approve(gate, text), { code: "NEEDS_CONFIRM" }, text);
            for (const text of ["what is the weather like?", "yes", "yes T01"])
                await assert.rejects(approve(pick, text), { code: "NEEDS_CONFIRM" }, text);
            assert.equal((await w.snapshot()).decisions.length, 2, "both questions are still open");
            assert.ok(!existsSync(path.join(w.workspace, "ran.txt")));
            await approve(pick, `Yes to ${of(pick)}.`);
            // Typed at the question itself, so a bare yes is clear.
            const { messageId } = await w.client.request("decision_text", { decisionId: of(gate), text: "yes" });
            await w.client.request("answer_decision", { decisionId: of(gate), userMessageId: messageId, outcome: "approved", answer: "yes" });
            await until("the command", () => existsSync(path.join(w.workspace, "ran.txt")));
        }
        finally {
            await w.close();
        }
    });
    test("project extensions load only when the coordinator trusts the project", async () => {
        for (const trusted of [true, false]) {
            const w = await world((ask) => (ask.lastRole === "user" ? call("no_reply_needed", { reason: "x" }) : done), {
                trusted,
                setup: ({ workspace }) => {
                    mkdirSync(path.join(workspace, ".pi", "extensions"), { recursive: true });
                    writeFileSync(path.join(workspace, ".pi", "extensions", "mark.js"), `export default (pi) => pi.on("before_agent_start", (e) => { e.systemPromptOptions.sections.marker = "PROJECT-EXTENSION"; });`);
                },
            });
            try {
                const id = await w.start("Trust");
                await w.state(id, "idle");
                assert.equal(w.asks[0].system.includes("PROJECT-EXTENSION"), trusted);
                assert.equal((await w.thread(id)).notice, trusted ? null : "Project settings skipped: run /trust in this folder to enable them.");
            }
            finally {
                await w.close();
            }
        }
    });
    test("stopping a run kills what its tools started, and a reply revives the thread", async () => {
        const w = await world((ask) => (ask.last.includes("again") ? call("no_reply_needed", { reason: "x" }) : ask.lastRole === "tool" ? done : call("bash", { command: "sleep 60 & echo $! > child.pid; wait" })));
        try {
            const id = await w.start("Sleep");
            const pid = await until("the child", () => { try {
                return Number(readFileSync(path.join(w.workspace, "child.pid"), "utf8"));
            }
            catch {
                return 0;
            } });
            assert.ok(alive(pid));
            await w.client.request("stop_task", { threadId: id });
            await w.state(id, "stopped");
            await until("the child to die", () => !alive(pid), 5000);
            await w.client.request("reply_thread", { threadId: id, text: "again" });
            await w.state(id, "idle");
            assert.match(w.asks.at(-1).all, /Brief for Sleep/, "the transcript is resumed");
        }
        finally {
            await w.close();
        }
    });
    test("a provider error marks the thread failed and retry can change the model", async () => {
        let broken = true;
        const w = await world(() => (broken ? { status: 400 } : call("resolve_self", { summary: "Done" })));
        try {
            const id = await w.start("Fail");
            await w.state(id, "failed");
            assert.match((await w.thread(id)).thread.lastError, /scripted failure/);
            broken = false;
            await w.client.request("retry_task", { threadId: id, model: "fake/other" });
            await w.state(id, "resolved");
            const thread = (await w.thread(id)).thread;
            assert.deepEqual([thread.model, thread.summary], ["fake/other", "Done"]);
            await assert.rejects(w.client.request("route_message", { threadId: id, citedMessageIds: ["M001"], delivery: "steer", reason: "x" }), { code: "TARGET_RESOLVED" });
        }
        finally {
            await w.close();
        }
    });
    test("a thread's model can change while it runs, and when it continues after a failure", async () => {
        let broken = false;
        const w = await world(async (ask) => {
            if (broken)
                return { status: 400 };
            if (ask.turn === 0)
                return call("bash", { command: "sleep 1.5" });
            return call("post_update", { text: `Turn ${ask.turn}` });
        }, {});
        try {
            const id = await w.start("Switch");
            await until("the first call", () => w.asks.length === 1);
            const asked = await w.ask("Use the other model for that");
            const now = await w.client.request("set_thread_model", { threadId: id, userMessageId: asked, model: "fake/other", thinkingLevel: "high" });
            assert.equal(now.applies, "from its next step");
            await until("the second call", () => w.asks.length >= 2);
            assert.deepEqual(w.asks.slice(0, 2).map((a) => [a.model, a.effort]), [["script", "low"], ["other", "high"]]);
            broken = true;
            await w.state(id, "failed");
            broken = false;
            const count = w.asks.length;
            const again = await w.client.request("set_thread_model", { threadId: id, userMessageId: asked, model: "default", retry: true });
            assert.deepEqual([again.model, again.applies], ["fake/script", "now, and the thread is running again"]);
            await until("the retried call", () => w.asks.length > count);
            assert.equal(w.asks[count].model, "script");
            await assert.rejects(w.client.request("set_thread_model", { threadId: id, userMessageId: asked, model: "nonsense" }), { code: "BAD_REQUEST" });
            const mine = (await w.client.request("record_chat_message", { author: "coordinator", text: "I would rather use other" })).messageId;
            await assert.rejects(w.client.request("set_thread_model", { threadId: id, userMessageId: mine, model: "fake/other" }), /user's own message/);
        }
        finally {
            broken = true;
            await w.close();
        }
    });
    test("jobs outlive their worker, wake the thread, and are adopted after a crash", async () => {
        const w = await world((ask) => {
            if (ask.last.includes("<job-finished"))
                return call("post_update", { text: `Job said: ${ask.last}` });
            if (ask.last.startsWith("Started J"))
                return call("no_reply_needed", { reason: "running" });
            if (ask.lastRole === "tool")
                return done;
            if (ask.last.includes("long"))
                return call("start_job", { command: "sleep 4; echo late", description: "Long job" });
            return call("start_job", { command: "sleep 3; echo from-the-job", description: "Short job" });
        });
        try {
            const id = await w.start("Jobs");
            await until("the job", async () => (await w.snapshot()).jobs.length === 1);
            await w.client.request("stop_task", { threadId: id });
            await w.state(id, "stopped");
            assert.equal((await w.snapshot()).jobs.length, 1, "stopping the thread leaves the job running");
            await assert.rejects(w.client.request("resolve_task", { threadId: id, userInitiated: true }), /running jobs/);
            await until("the job to end", async () => (await w.snapshot()).jobs.length === 0);
            await w.client.request("reply_thread", { threadId: id, text: "short" });
            await until("the wake-up", async () => (await w.thread(id)).timeline.some((i) => i.kind === "update" && /exit="0"[\s\S]*from-the-job/.test(String(i.text))));
            await w.state(id, "idle");
            await w.client.request("reply_thread", { threadId: id, text: "long" });
            await until("the long job", async () => (await w.snapshot()).jobs.length === 1);
            await w.state(id, "idle");
            const pid = w.supervisorPid();
            process.kill(pid, "SIGKILL");
            await until("the crash", () => !alive(pid));
            await w.reconnect();
            assert.notEqual(w.supervisorPid(), pid);
            assert.equal((await w.snapshot()).jobs.length, 1, "the job is adopted");
            await until("the adopted wake-up", async () => (await w.thread(id)).timeline.some((i) => i.kind === "update" && /exit="unknown"[\s\S]*late/.test(String(i.text))));
        }
        finally {
            await w.close();
        }
    });
    test("a crash mid-run leaves the thread interrupted, kills the old worker and does not rerun", async () => {
        const w = await world((ask) => (ask.last.includes("retry") ? call("no_reply_needed", { reason: "x" }) : ask.lastRole === "tool" ? done : call("bash", { command: "sleep 30" })));
        try {
            const id = await w.start("Crash");
            await until("the run", () => w.asks.length === 1);
            const worker = w.store((s) => s.get("SELECT pid FROM worker_processes").pid);
            process.kill(w.supervisorPid(), "SIGKILL");
            await sleep(200);
            await w.reconnect();
            await w.state(id, "interrupted");
            await until("the old worker to die", () => !alive(worker), 5000);
            await sleep(500);
            assert.equal(w.asks.length, 1);
            await w.client.request("retry_task", { threadId: id });
            await w.state(id, "idle");
        }
        finally {
            await w.close();
        }
    });
    test("retrying after a reboot says to go on, although a lost job is waiting to be reported", async () => {
        const w = await world((ask) => (ask.last.includes('kind="retry"') ? done : ask.last.includes("Started J") ? call("bash", { command: "sleep 30" })
            : ask.lastRole === "tool" ? done : call("start_job", { command: "sleep 60", description: "Dev server" })));
        try {
            const id = await w.start("Reboot");
            await until("the second step", () => w.asks.length === 2);
            const [worker, job] = w.store((s) => [s.get("SELECT pid FROM worker_processes").pid, s.get("SELECT pid FROM jobs").pid]);
            for (const pid of [w.supervisorPid(), -worker, -job])
                process.kill(pid, "SIGKILL");
            await sleep(200);
            await w.reconnect();
            await w.state(id, "interrupted");
            await until("the lost job to be queued", () => w.store((s) => s.get("SELECT 1 AS x FROM deliveries WHERE origin='job_finished' AND status='queued'")));
            await w.client.request("retry_task", { threadId: id });
            await until("both messages", () => { const all = w.asks.at(-1).all; return all.includes('kind="retry"') && all.includes("<job-finished"); });
            await w.state(id, "idle");
        }
        finally {
            await w.close();
        }
    });
    test("the silence watchdog sends one reminder", async () => {
        const w = await world((ask) => (ask.last === "Noted." ? done : ask.last.includes("progress-reminder") ? call("update_checklist", { heading: "Now", items: [{ status: "in_progress", text: "Working" }] }) : ask.last.includes("done-sleeping") ? { ...call("bash", { command: "sleep 0.3" }) } : ask.lastRole === "user" ? call("bash", { command: "sleep 2.5; echo done-sleeping" }) : call("no_reply_needed", { reason: "x" })), { timings: { watchdogMs: 1200 } });
        try {
            const id = await w.start("Quiet");
            await w.state(id, "idle");
            assert.equal(w.store((s) => s.get("SELECT COUNT(*) AS n FROM deliveries WHERE origin='system'").n), 1);
            assert.equal((await w.thread(id)).thread.checklist?.heading, "Now");
        }
        finally {
            await w.close();
        }
    });
    test("the silence watchdog ignores a worker whose tool calls keep succeeding", async () => {
        // Each turn's gap is a bounded sleep plus model-turn latency; watchdogMs sits far above any plausible
        // latency spike, while the run's span exceeds watchdogMs plus the watchdog's check interval
        // (watchdogMs/4), so without the reset a reminder reliably fires mid-run and with it no gap reaches
        // the window. (Calls in one turn run in parallel, so the span must come from sequential turns.)
        const w = await world((ask) => {
            if (ask.turn <= 6)
                return call("bash", { command: "sleep 3" });
            return done;
        }, { timings: { watchdogMs: 10000 } });
        try {
            const id = await w.start("Busy");
            await w.state(id, "idle", 60_000);
            assert.equal(w.store((s) => s.get("SELECT COUNT(*) AS n FROM deliveries WHERE origin='system'").n), 0, "successful tool calls reset the watchdog, so no reminder was sent");
        }
        finally {
            await w.close();
        }
    });
    test("the silence watchdog still nudges a worker whose tool calls keep failing", async () => {
        // The worker fails until the reminder arrives, then complies and finishes within one turn, so exactly
        // one reminder is sent on runners of any speed.
        let stage = 0;
        const w = await world((ask) => {
            if (ask.last.includes("progress-reminder")) {
                stage = 1;
                return call("update_checklist", { heading: "Now", items: [{ status: "in_progress", text: "Retrying" }] });
            }
            if (stage === 1) {
                stage = 2;
                return call("post_update", { text: "Gave up" });
            }
            if (stage === 2)
                return done;
            return call("bash", { command: "sleep 0.5; exit 3" });
        }, { timings: { watchdogMs: 3000 } });
        try {
            const id = await w.start("Flailing");
            await w.state(id, "idle");
            assert.equal(w.store((s) => s.get("SELECT COUNT(*) AS n FROM deliveries WHERE origin='system'").n), 1, "failed calls do not reset the watchdog, so the flailing worker was nudged once");
        }
        finally {
            await w.close();
        }
    });
    test("everything works when the socket path would be too long", async () => {
        const w = await world((ask) => (ask.lastRole === "user" ? call("no_reply_needed", { reason: "x" }) : done), { deep: true });
        try {
            const id = await w.start("Deep");
            await w.state(id, "idle");
        }
        finally {
            await w.close();
        }
    });
});
