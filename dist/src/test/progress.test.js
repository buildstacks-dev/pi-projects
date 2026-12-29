import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { stateSection } from "../../extensions/policy.js";
import { alive, coordinator, register, until, updatePlugin, world } from "./helpers.js";
const done = { text: "ok" };
const call = (name, args = {}) => ({ tools: [{ name, args }] });
const worker = (ask) => (ask.lastRole === "tool" ? done : call("post_update", { text: "Reported" }));
describe("project progress", { concurrency: 3 }, () => {
    test("the coordinator's progress list persists, validates links and stays compact in its state", async () => {
        const w = await world(worker, { plugin: true });
        try {
            assert.deepEqual((await w.snapshot()).progress.items, []);
            const id = await w.start("Build progress");
            await w.state(id, "idle");
            const saved = await w.client.request("update_progress", { items: [
                    { status: "done", text: "Plan the work" },
                    { status: "in_progress", text: "Implement  the thing", threadId: id.toLowerCase() },
                    { status: "pending", text: "Verify\nand report" },
                ] });
            assert.deepEqual([saved.done, saved.inProgress, saved.pending], [1, 1, 1]);
            const progress = (await w.snapshot()).progress;
            assert.ok(progress.updatedAt);
            assert.deepEqual(progress.items.map((item) => [item.status, item.text, item.threadId]), [
                ["done", "Plan the work", null],
                ["in_progress", "Implement the thing", "T01"],
                ["pending", "Verify and report", null],
            ]);
            const state = stateSection(await w.snapshot());
            assert.match(state, /^Project progress \(1\/3 done\): ✓ Plan the work · ✱ Implement the thing \(T01\) · ○ Verify and report$/m, "coordinator state gets one compact line, not a second checklist block");
            await assert.rejects(w.client.request("update_progress", { items: [{ status: "unknown", text: "x" }] }), /status must be done, in_progress or pending/);
            await assert.rejects(w.client.request("update_progress", { items: [{ status: "pending", text: "x", threadId: "T99" }] }), /No thread T99/);
            await assert.rejects(w.client.request("update_progress", { items: Array.from({ length: 13 }, (_, i) => ({ status: "pending", text: `Item ${i}` })) }), /at most 12/);
            await assert.rejects(w.client.request("update_progress", { items: [{ status: "pending", text: "x".repeat(181) }] }), /longer than 180/);
            await assert.rejects(w.client.request("update_progress", { items: "nope" }), /must be a list/);
            assert.equal((await w.snapshot()).progress.items.length, 3, "invalid calls leave the saved list alone");
            // Reloading the coordinator and reopening the project (a fresh supervisor) keep the list.
            await w.reconnect();
            assert.equal((await w.snapshot()).progress.items.length, 3);
            const old = w.supervisorPid();
            updatePlugin(w);
            await until("the old supervisor to exit", () => !alive(old));
            await w.reconnect();
            assert.notEqual(w.supervisorPid(), old);
            assert.deepEqual((await w.snapshot()).progress.items.map((item) => item.text), ["Plan the work", "Implement the thing", "Verify and report"]);
            assert.deepEqual(w.store((store) => store.progress()).items.map((item) => item.threadId), [null, "T01", null]);
            // An empty list clears the block everywhere, including the coordinator's state.
            await w.client.request("update_progress", { items: [] });
            assert.deepEqual((await w.snapshot()).progress.items, []);
            assert.doesNotMatch(stateSection(await w.snapshot()), /Project progress/);
        }
        finally {
            await w.close();
        }
    });
    test("the coordinator's update_progress tool and policy work end to end", async () => {
        const w = await world((ask) => {
            if (ask.thread !== "coordinator")
                return worker(ask);
            if (ask.lastRole === "tool")
                return { text: "Planned." };
            if (ask.last.includes("plan the work"))
                return call("update_progress", { items: [
                        { status: "in_progress", text: "Implement progress block" },
                        { status: "pending", text: "Write docs" },
                    ] });
            return { text: "Hello." };
        });
        register(w);
        const host = await coordinator(w);
        try {
            await host.send("/project open Test");
            await host.say("please plan the work");
            await until("the saved progress list", async () => (await w.snapshot()).progress.items.length === 2);
            const planned = w.asks.find((ask) => ask.thread === "coordinator" && ask.last.includes("plan the work"));
            assert.ok(planned.tools.includes("update_progress"), "the coordinator has the progress tool");
            assert.match(planned.all, /update_progress[\s\S]*top of Overview/, "the policy says when and where to maintain progress");
            assert.match(planned.all, /separate from each worker's own checklist/);
            await host.say("what is next?");
            const next = w.asks.filter((ask) => ask.thread === "coordinator").at(-1);
            assert.match(next.all, /^Project progress \(0\/2 done\): ✱ Implement progress block · ○ Write docs$/m);
        }
        finally {
            await host.close();
            await w.close();
        }
    });
});
