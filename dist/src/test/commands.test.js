import assert from "node:assert/strict";
import { test } from "node:test";
import { projectArgumentCompletions } from "../../extensions/policy.js";
import { alive, coordinator, register, until, world } from "./helpers.js";
const done = { text: "ok" };
const call = (name, args = {}) => ({ tools: [{ name, args }] });
const threads = [{ id: "T01", title: "Alpha" }, { id: "T02", title: "Beta" }];
test("/project completion offers subcommands and thread IDs after thread commands", () => {
    assert.deepEqual(projectArgumentCompletions("start-", threads), [{ value: "start-task ", label: "start-task" }]);
    assert.equal(projectArgumentCompletions("stop", threads), null, "a fully typed word does not suggest stop-task");
    assert.equal(projectArgumentCompletions("st", threads)?.map((c) => c.value).sort().join(","), "start-task ,status ,stop ,stop-task ");
    assert.deepEqual(projectArgumentCompletions("message-task ", threads), [
        { value: "message-task T01 ", label: "T01 · Alpha" }, { value: "message-task T02 ", label: "T02 · Beta" },
    ]);
    assert.deepEqual(projectArgumentCompletions("retry-task t0", threads), [
        { value: "retry-task T01 ", label: "T01 · Alpha" }, { value: "retry-task T02 ", label: "T02 · Beta" },
    ]);
    assert.equal(projectArgumentCompletions("resolve-task T01", threads), null);
    assert.equal(projectArgumentCompletions("resolve-task T01 ", threads), null);
    assert.equal(projectArgumentCompletions("stop T", threads), null, "stop takes no arguments");
    assert.equal(projectArgumentCompletions("message-task T01 hello", threads), null);
});
test("only /project is registered, and its help groups the commands", async () => {
    const w = await world(() => done);
    register(w);
    const host = await coordinator(w);
    try {
        const { commands } = await host.pi.send({ type: "get_commands" });
        const names = commands.map((c) => c.name);
        assert.ok(names.includes("project"));
        for (const old of ["newtask", "to", "stop-task", "retry", "resolve", "reopen", "worktree"])
            assert.ok(!names.includes(old), `old top-level command ${old} is gone`);
        await host.send("/project help");
        const help = await until("the help text", async () => {
            const text = host.notices.join("\n") + (await host.entries("pi-projects-status")).map((e) => e.data?.text ?? "").join("\n");
            return text.includes("Project lifecycle") ? text : undefined;
        });
        for (const heading of ["Project\n", "Threads\n", "Project lifecycle\n"])
            assert.ok(help.includes(heading), `help groups ${heading.trim()}`);
        for (const command of ["start-task", "message-task", "stop-task", "retry-task", "resolve-task", "reopen-task", "worktree"])
            assert.ok(help.includes(`/project ${command}`), `help lists /project ${command}`);
        assert.doesNotMatch(help, /(?:^|\s)\/(?:newtask|stop-task|retry|resolve|reopen|worktree|to)\b/, "no old top-level command is advertised");
    }
    finally {
        await host.close();
        await w.close();
    }
});
test("/project stop rejects arguments without stopping the project", async () => {
    const w = await world(() => done);
    register(w);
    const host = await coordinator(w);
    try {
        await host.send("/project open Test");
        const supervisor = w.supervisorPid();
        await host.send("/project stop T12");
        await until("the stop-task hint", () => host.notices.some((n) => /\/project stop-task T12/.test(n)));
        await host.send("/project stop --jobs");
        await until("the stop-task usage hint", () => host.notices.some((n) => /\/project stop-task T12 \[--jobs\]/.test(n)));
        assert.ok(alive(supervisor), "the project supervisor is still running");
        assert.equal(w.supervisorPid(), supervisor);
        assert.equal((await w.snapshot()).project.name, "Test");
    }
    finally {
        await host.close();
        await w.close();
    }
});
test("/project stop-task stops one thread and leaves the project running", async () => {
    const w = await world((ask) => ask.lastRole === "tool" ? done : call("bash", { command: "sleep 30" }));
    register(w);
    const host = await coordinator(w);
    try {
        await host.send("/project open Test");
        const id = await w.start("Work");
        await until("the worker to start", () => w.asks.some((a) => a.thread === id));
        await host.send(`/project stop-task ${id}`);
        await until("the stop notice", () => host.notices.some((n) => new RegExp(`Stopping ${id}`).test(n)));
        await w.state(id, "stopped");
        assert.equal((await w.snapshot()).project.name, "Test");
    }
    finally {
        await host.close();
        await w.close();
    }
});
