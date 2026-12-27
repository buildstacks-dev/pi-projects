import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { alive, coordinator, homeOf, installHook, register, until, world } from "./helpers.js";
// Reuse the client's adversarial ACP fixture, not an installed binary or a Pi provider.
const fake = readFileSync(new URL("../../../vendor/pi-agy-session-client/test/fake.mjs", import.meta.url), "utf8");
const model = "agy/large";
function fixture(scenario = "normal", config = {}, respond = () => ({ text: "unexpected Pi call" })) {
    const supervisorEnv = {
        PI_PROJECTS_AGY_PERMISSIONS: config.permissions ?? "ask-first", PI_WORKER_TOKEN: "synthetic-token",
        PI_SUPERVISOR_SOCK: "synthetic-socket", SYNTHETIC_SECRET: "not-for-agy",
    };
    return world(respond, { supervisorEnv, setup({ workspace, agentDir }) {
            const binary = path.join(workspace, "agy");
            supervisorEnv.HOME = homeOf({ agentDir });
            installHook(supervisorEnv.HOME);
            supervisorEnv.PI_PROJECTS_AGY_BIN = config.binary ?? binary;
            writeFileSync(binary, `#!${process.execPath}\n${fake}`, { mode: 0o700 });
            writeFileSync(path.join(workspace, "package.json"), '{"type":"module"}');
            writeFileSync(path.join(workspace, "scenario"), scenario);
        } });
}
function audit(w) {
    const file = path.join(w.workspace, "audit");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}
const run = (w) => w.store((s) => s.get("SELECT * FROM runs ORDER BY generation DESC LIMIT 1"));
const ask = (w, id, outcome, answer, userMessageId) => w.client.request("answer_decision", { decisionId: id, outcome, answer, userMessageId });
const permission = (w) => until("AGY permission", async () => (await w.snapshot()).decisions[0]);
const pids = (w) => audit(w).flatMap((r) => [r.pid, r.watchdog, r.child]).filter(Boolean);
test("AGY refuses missing or relative paths and invalid modes before spawn without Pi fallback", async () => {
    for (const config of [{ binary: "" }, { binary: "agy" }, { binary: "/no-such-projects-fixture/agy" }, { permissions: "yolo" }, { permissions: "request-review" }, { permissions: "default" }, { permissions: "--dangerously-skip-permissions" }, { permissions: "" }]) {
        const w = await fixture("normal", config);
        try {
            const id = await w.start("Refuse", { model });
            await w.state(id, "failed");
            assert.match((await w.thread(id)).thread.lastError, /absolute|unavailable|PERMISSIONS/);
            assert.equal(run(w).pid, null);
            assert.deepEqual(audit(w), []);
            assert.equal(w.asks.length, 0);
        }
        finally {
            await w.close();
        }
    }
});
test("AGY fails closed on an unsafe mode or unadvertised model, without prompting", async () => {
    for (const scenario of ["auto", "accept-edits", "plan", "missing", "loose", "unknown-mode", "unsafe", "no-models"]) {
        const w = await fixture(scenario);
        try {
            await w.state(await w.start("Unsafe", { model }), "failed");
            assert.ok(audit(w).some((r) => r.method === "session/new"));
            assert.ok(!audit(w).some((r) => r.method === "session/prompt"));
            assert.ok(pids(w).every((pid) => !alive(pid)));
            assert.equal(w.asks.length, 0);
        }
        finally {
            await w.close();
        }
    }
});
test("AGY starts in the official default mode without setting one", async () => {
    const w = await fixture("official");
    try {
        const id = await w.start("Review", { model });
        const d = await permission(w);
        assert.equal(d.threadId, id);
        assert.deepEqual(audit(w)[0].args, ["acp"]);
        assert.deepEqual(audit(w).slice(1).map((r) => r.method), ["initialize", "session/new", "session/set_config_option", "session/prompt"]);
        await ask(w, d.id, "declined", "reject_once", await w.ask("no"));
        await w.state(id, "idle");
    }
    finally {
        await w.close();
    }
});
test("AGY fails the thread if official default changes even to request-review", async () => {
    const w = await fixture("drift-request-review");
    try {
        await w.state(await w.start("Mode switch", { model }), "failed");
        assert.equal(audit(w).filter((r) => r.method === "session/prompt").length, 1);
        assert.equal((await w.snapshot()).decisions.length, 0);
        assert.ok(pids(w).every((pid) => !alive(pid)));
    }
    finally {
        await w.close();
    }
});
test("AGY serializes turns in one session, isolates env, streams updates and uses typed permissions despite misleading agent labels", async () => {
    const w = await fixture("normal", { permissions: "project-edits" });
    try {
        const id = await w.start("AGY task", { model });
        const d = await permission(w);
        assert.deepEqual([d.threadId, d.kind, d.method, d.allowFreeform], [id, "permission", "acp_permission", false]);
        assert.deepEqual(d.options?.map((o) => o.id).sort(), ["allow_once", "reject_once"]);
        assert.match(d.question, /Test/);
        const user = await w.ask("no T01");
        for (const [outcome, answer] of [["declined", "allow_once"], ["approved", "reject_once"], ["answered", "allow_once"], ["approved", "Allow once"], ["dismissed", "allow_once"]])
            await assert.rejects(ask(w, d.id, outcome, answer, user), { code: "BAD_REQUEST" });
        await assert.rejects(ask(w, d.id, "approved", "allow_once", user), { code: "NEEDS_CONFIRM" });
        await assert.rejects(w.client.request("set_thread_model", { threadId: id, model: "fake/other", userMessageId: user }), { code: "BAD_REQUEST" });
        assert.ok(!audit(w).some((r) => r.id === "opaque"));
        await w.client.request("reply_thread", { threadId: id, text: "second delivery" });
        await ask(w, d.id, "declined", "reject_once", user);
        const second = await permission(w);
        await assert.rejects(ask(w, d.id, "approved", "allow_once", user), { code: "DECISION_NOT_PENDING" });
        await ask(w, second.id, "approved", "allow_once", await w.ask(`yes ${second.id}`));
        await w.state(id, "idle");
        await w.client.request("reply_thread", { threadId: id, text: "third delivery" });
        await ask(w, (await permission(w)).id, "dismissed", "dismissed", await w.ask("dismiss"));
        await w.state(id, "idle");
        const log = audit(w);
        assert.deepEqual(log[0].args, ["acp"]);
        // Compare against a clean Node process because macOS injects __CF_USER_TEXT_ENCODING.
        const baseline = execFileSync(process.execPath, ["-p", "JSON.stringify(process.env)"], {
            encoding: "utf8", env: { HOME: homeOf(w), PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", PI_PROJECTS_AGY_PROFILE: "project-edits", PI_PROJECTS_AGY_FOLDER: w.workspace },
        });
        const expected = JSON.parse(baseline);
        if (log[0].env.PI_PROJECTS_AGY_GATE)
            expected.PI_PROJECTS_AGY_GATE = log[0].env.PI_PROJECTS_AGY_GATE;
        assert.deepEqual(log[0].env, expected);
        assert.match(log[0].env.PI_PROJECTS_AGY_GATE, /agy-gate/);
        assert.equal(log.filter((r) => r.method === "session/new").length, 1);
        assert.deepEqual(log.find((r) => r.method === "session/new").params, { cwd: w.workspace, mcpServers: [] });
        assert.deepEqual(log.filter((r) => r.method === "session/set_config_option").map((r) => r.params.value), ["large"]);
        assert.ok(!log.some((r) => r.method === "session/set_model"));
        const prompts = log.filter((r) => r.method === "session/prompt");
        assert.equal(prompts.length, 3);
        assert.equal(new Set(prompts.map((p) => p.params.sessionId)).size, 1);
        assert.match(prompts[0].params.prompt[0].text, /Brief for AGY task/);
        assert.match(prompts[1].params.prompt[0].text, /second delivery/);
        assert.deepEqual(log.filter((r) => r.id === "opaque").map((r) => r.result.outcome), [
            { outcome: "selected", optionId: "r" }, { outcome: "selected", optionId: "a" }, { outcome: "cancelled" },
        ]);
        const updates = (await w.thread(id)).timeline.filter((i) => i.kind === "update");
        assert.deepEqual(updates.map((u) => u.text), Array(3).fill("hello 🌏"));
        const { items } = await w.client.request("set_stream_detail", { threadId: id, detailed: true });
        assert.ok(items.some((i) => i.kind === "text" && i.text === "hello 🌏"));
        assert.ok(items.some((i) => i.kind === "tool"));
        assert.ok((await w.snapshot()).deliveries.every((d) => d.status === "applied"));
        assert.equal(w.asks.length, 0);
        assert.equal(w.store((s) => s.all("SELECT * FROM worker_processes").length), 0);
    }
    finally {
        await w.close();
    }
});
test("real coordinator accepts start_task agy/large outside Pi's model registry", async () => {
    const w = await fixture("normal", {}, (a) => a.lastRole === "user" ? { tools: [{ name: "start_task", args: {
                    model, title: "ACP session", brief: "Review this", citedMessageIds: [/\[(M\d+)/.exec(a.last)[1]],
                } }] } : { text: "Sent" });
    register(w);
    const host = await coordinator(w);
    try {
        await host.say("/project open Test");
        await host.say("Use AGY for this review");
        const d = await permission(w);
        await ask(w, d.id, "declined", "reject_once", await w.ask("no"));
        await w.state(d.threadId, "idle");
        assert.equal((await w.thread(d.threadId)).thread.model, model);
        assert.ok(w.asks.every((a) => a.thread === "coordinator"));
    }
    finally {
        await host.close();
        await w.close();
    }
});
test("concurrent AGY permissions and responses stay bound to their own threads", async () => {
    const w = await fixture();
    try {
        const a = await w.start("First task", { model });
        await permission(w);
        const b = await w.start("Second task", { model });
        await w.state(b, "waiting_user");
        const second = (await w.thread(b)).decisions[0];
        const first = (await w.thread(a)).decisions[0];
        await assert.rejects(ask(w, first.id, "approved", "allow_once", await w.ask(`yes ${b}`)), { code: "NEEDS_CONFIRM" });
        await ask(w, second.id, "approved", "allow_once", await w.ask(`yes ${b}`));
        await w.state(b, "idle");
        assert.equal((await w.thread(a)).thread.state, "waiting_user");
        assert.equal((await w.thread(a)).timeline.filter((i) => i.kind === "update").length, 0);
        assert.equal((await w.thread(b)).timeline.filter((i) => i.kind === "update").length, 1);
        await w.reconnect({ role: "viewer", scope: a });
        await w.client.request("answer_decision", { decisionId: first.id, outcome: "declined", answer: "reject_once" });
        await w.state(a, "idle");
        assert.deepEqual(audit(w).filter((r) => r.id === "opaque").map((r) => r.result.outcome.optionId), ["a", "r"]);
        assert.equal(audit(w).filter((r) => r.method === "session/new").length, 2);
    }
    finally {
        await w.close();
    }
});
test("AGY stop cancels a hung review and waits for TERM-resistant descendants; restart is fresh", async () => {
    const w = await fixture("hang");
    try {
        const id = await w.start("Original brief", { model });
        await permission(w);
        const tree = pids(w);
        assert.equal(tree.length, 3);
        assert.ok(tree.every(alive));
        await w.client.request("stop_task", { threadId: id });
        await w.state(id, "stopped");
        assert.equal((await w.snapshot()).decisions.length, 0);
        assert.ok(audit(w).some((r) => r.method === "session/cancel"));
        assert.ok(tree.every((pid) => !alive(pid)));
        assert.equal(run(w).status, "aborted");
        await w.client.request("reply_thread", { threadId: id, text: "new request" });
        await permission(w);
        const turns = audit(w).filter((r) => r.method === "session/prompt");
        assert.notEqual(turns[0].params.sessionId, turns[1].params.sessionId);
        assert.match(turns[1].params.prompt[0].text, /new request/);
        assert.doesNotMatch(turns[1].params.prompt[0].text, /Original brief/);
    }
    finally {
        await w.close();
    }
});
for (const action of ["shutdown", "agent SIGKILL", "supervisor SIGKILL"])
    test(`AGY cleans descendants on ${action}`, async () => {
        const w = await fixture("tree");
        try {
            const id = await w.start("Tree test", { model });
            await permission(w);
            const tree = pids(w);
            assert.equal(tree.length, 3);
            if (action === "shutdown") {
                await w.client.request("shutdown", { stopJobs: true });
                await until("supervisor shutdown", () => !w.supervisorPid());
                assert.equal(run(w).status, "interrupted");
            }
            else if (action === "agent SIGKILL") {
                process.kill(tree[0], "SIGKILL");
                await w.state(id, "failed");
                assert.equal(run(w).status, "failed");
            }
            else {
                const supervisor = w.supervisorPid();
                process.kill(supervisor, "SIGKILL");
                await until("supervisor exit", () => !alive(supervisor));
                await until("watchdog cleanup", () => tree.every((pid) => !alive(pid)));
                await w.reconnect();
                await w.state(id, "failed");
                assert.match(run(w).stop_reason, /cleanup unconfirmed/);
            }
            assert.ok(tree.every((pid) => !alive(pid)));
            assert.equal(w.store((s) => s.pendingDecisions().length), 0);
        }
        finally {
            await w.close();
        }
    });
test("unconfirmed watchdog cleanup fails the run and blocks relaunch", async () => {
    const w = await fixture();
    let agent;
    try {
        const id = await w.start("Lost watchdog", { model });
        await permission(w);
        const first = audit(w)[0];
        agent = first.pid;
        process.kill(first.watchdog, "SIGKILL");
        await w.state(id, "failed");
        assert.match(run(w).stop_reason, /cleanup unconfirmed/);
        await w.client.request("retry_task", { threadId: id });
        await w.state(id, "failed");
        assert.equal(audit(w).filter((r) => r.pid).length, 1);
        assert.equal(w.asks.length, 0);
    }
    finally {
        if (agent && alive(agent))
            process.kill(agent, "SIGKILL");
        await w.close();
    }
});
