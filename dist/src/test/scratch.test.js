import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { scratchIdentity } from "../supervisor/core.js";
import { coordinator, register, world } from "./helpers.js";
const call = (name, args) => ({ tools: [{ name, args }] });
const done = { text: "done" };
// Set PI_PROJECTS_TEST_PERMISSIONS to the absolute entry point of @pi-kit/permissions to exercise the installed gate instead.
const gate = process.env.PI_PROJECTS_TEST_PERMISSIONS
    ? `export { default } from ${JSON.stringify(process.env.PI_PROJECTS_TEST_PERMISSIONS)};`
    : `import path from "node:path";
     export default (pi) => pi.on("tool_call", async (event, ctx) => {
       if (!["write", "edit"].includes(event.toolName)) return;
       const target = path.resolve(ctx.cwd, event.input.path);
       if (!target.startsWith(ctx.cwd + path.sep) && await ctx.ui.select("outsideCwd: " + target, ["Allow once", "Deny"]) !== "Allow once")
         return { block: true, reason: "denied" };
     });`;
test("scratch: one explicit confirmation sets Pi's cwd for edits without approving outside writes or sharing the root", async (t) => {
    const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "pi-scratch-")));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const file = path.join(cwd, "one.txt");
    const w = await world((ask) => {
        if (ask.thread === "coordinator") {
            if (ask.lastRole !== "user" || !ask.last.startsWith("scratch"))
                return done;
            return call("start_task", { title: "Scratch copy", brief: "test", citedMessageIds: [/\[(M\d+)/.exec(ask.last)[1]],
                scratch: true, cwd, confirmed: scratchIdentity(cwd), model: "fake/other", modelReason: "Scratch test needs the other model" });
        }
        switch (ask.turn) {
            case 0: return call("write", { path: file, content: "before" });
            case 1: return call("edit", { path: file, edits: [{ oldText: "before", newText: "after" }] });
            case 2: return call("write", { path: "two.txt", content: "relative" });
            case 3: return call("publish_artifact", { path: "two.txt", title: "Result" });
            case 4: return call("write", { path: path.join(w.workspace, "outside.txt"), content: "must not run" });
            default: return done;
        }
    }, { setup: ({ agentDir }) => {
            mkdirSync(path.join(agentDir, "extensions"));
            writeFileSync(path.join(agentDir, "extensions", "gate.js"), gate);
            mkdirSync(path.join(cwd, ".pi", "extensions"), { recursive: true });
            writeFileSync(path.join(cwd, ".pi", "extensions", "mark.js"), `export default (pi) => pi.on("before_agent_start", e => { e.systemPromptOptions.sections.marker = "SCRATCH-TRUSTED"; });`);
        } });
    t.after(() => w.close());
    register(w);
    let allow = false;
    const host = await coordinator(w, { answer: () => allow ? "Yes" : "No" });
    t.after(() => host.close());
    await host.say("/project open Test");
    await host.say("scratch declined");
    assert.equal((await w.snapshot()).threads.length, 0, "the model cannot supply its own confirmation");
    assert.deepEqual(host.dialogs[0].options, ["No", "Yes"]);
    assert.ok(host.dialogs[0].title.includes(cwd));
    allow = true;
    await host.say("scratch approved");
    await w.state("T01", "waiting_user");
    const snapshot = await w.snapshot();
    assert.equal(host.dialogs.length, 2, "one prompt for each start attempt");
    assert.deepEqual(snapshot.project.allowedRoots, []);
    assert.equal(snapshot.threads[0].cwd, cwd);
    assert.equal(snapshot.artifacts[0].snippet, "relative");
    assert.equal(readFileSync(file, "utf8"), "after");
    assert.equal(readFileSync(path.join(cwd, "two.txt"), "utf8"), "relative");
    assert.equal(w.asks.find(a => a.thread === "T01").model, "other");
    assert.ok(!w.asks.some(a => a.system.includes("SCRATCH-TRUSTED")));
    assert.equal(snapshot.decisions.length, 1);
    assert.match(snapshot.decisions[0].question, /outsideCwd/);
    assert.ok(snapshot.decisions[0].question.includes("outside.txt"));
    await w.client.request("answer_decision", { decisionId: snapshot.decisions[0].id, userMessageId: await w.ask("Deny"), confirmed: true, outcome: "answered", answer: "Deny" });
    await w.state("T01", "idle");
    assert.ok(!existsSync(path.join(w.workspace, "outside.txt")));
    await assert.rejects(w.start("Other worker", { cwd }), { code: "PATH_DENIED" });
});
test("scratch: reject broad roots, insecure folders, swapped paths and stale approvals on retry", async (t) => {
    const w = await world(() => done);
    t.after(() => w.close());
    const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "pi-scratch-")));
    const moved = `${cwd}-old`;
    t.after(() => { for (const dir of [cwd, moved])
        rmSync(dir, { recursive: true, force: true }); });
    const start = (dir, confirmed) => w.start("Scratch", { scratch: true, cwd: dir, confirmed });
    for (const dir of ["/", tmpdir(), "/tmp", w.workspace])
        await assert.rejects(start(dir), { code: "PATH_DENIED" });
    chmodSync(cwd, 0o755);
    await assert.rejects(start(cwd), { code: "PATH_DENIED" });
    chmodSync(cwd, 0o700);
    await assert.rejects(start(cwd, true), { code: "PATH_DENIED" });
    const identity = scratchIdentity(cwd);
    await assert.rejects(start(cwd), { code: "NEEDS_CONFIRM", data: { cwd, identity } });
    const id = await start(cwd, identity);
    await w.state(id, "idle");
    const stop = async () => {
        await w.client.request("stop_task", { threadId: id });
        await w.state(id, "stopped");
    };
    await stop();
    await w.client.request("retry_task", { threadId: id });
    await w.state(id, "idle");
    assert.equal((await w.thread(id)).thread.cwd, cwd, "a normal retry keeps the original approval");
    await stop();
    renameSync(cwd, moved);
    symlinkSync(moved, cwd);
    await assert.rejects(start(cwd, identity), { code: "PATH_DENIED" });
    rmSync(cwd);
    mkdirSync(cwd, { mode: 0o700 });
    await assert.rejects(start(cwd, identity), { code: "PATH_DENIED" });
    const calls = w.asks.length;
    await w.client.request("retry_task", { threadId: id });
    await w.state(id, "failed");
    assert.match((await w.thread(id)).thread.lastError, /replaced/);
    assert.equal(w.asks.length, calls);
});
