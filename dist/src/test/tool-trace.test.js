import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { world } from "./helpers.js";
const done = { text: "ok" };
const call = (name, args = {}) => ({ tools: [{ name, args }] });
describe("tool-call traces", { concurrency: 4 }, () => {
    test("a worker's tool calls are recorded in the ledger without arguments", async () => {
        const w = await world((ask) => {
            if (ask.turn === 0)
                return call("bash", { command: "echo hello" });
            if (ask.turn === 1)
                return call("bash", { command: "exit 3" });
            if (ask.turn === 2)
                return call("post_update", { text: "Ran two commands" });
            return done;
        });
        try {
            const id = await w.start("Trace tools");
            await w.state(id, "idle");
            const events = w.store((s) => s.all("SELECT * FROM events WHERE type='tool_call' ORDER BY seq"));
            assert.equal(events.length, 3, "bash ok, bash failed, post_update ok");
            const payloads = events.map((e) => JSON.parse(e.payload_json));
            assert.deepEqual(payloads.map((p) => [p.tool, p.ok]), [["bash", true], ["bash", false], ["post_update", true]]);
            for (const p of payloads) {
                // Names, durations, outcomes and result sizes only: no arguments, so no secrets.
                assert.deepEqual(Object.keys(p).sort(), ["bytes", "callId", "durationMs", "ok", "tool"]);
                assert.ok(typeof p.durationMs === "number" && p.durationMs >= 0, `durationMs in ${JSON.stringify(p)}`);
                assert.ok(typeof p.bytes === "number" && p.bytes >= 0, `bytes in ${JSON.stringify(p)}`);
            }
            assert.ok(payloads[0].bytes > 0, "the echo output is counted");
            assert.ok(events.every((e) => e.thread_id === id && typeof e.run_id === "string" && e.run_id), "attributed to thread and run");
            // Record-only: the high-frequency records are not broadcast to connected clients.
            assert.ok(!w.events.some((e) => e.type === "tool_call"), "tool_call events are not broadcast");
            // The thread tab's timeline carries them, so they stay visible after the run.
            const tools = (await w.thread(id)).timeline.filter((i) => i.kind === "tool");
            assert.deepEqual(tools.map((t) => [t.tool, t.ok]), [["bash", true], ["bash", false], ["post_update", true]]);
            assert.ok(tools.every((t) => typeof t.durationMs === "number" && typeof t.bytes === "number"));
        }
        finally {
            await w.close();
        }
    });
    test("tool calls recorded before a restart are still in the ledger and the timeline", async () => {
        const w = await world((ask) => {
            if (ask.turn === 0)
                return call("bash", { command: "echo persistent" });
            if (ask.turn === 1)
                return call("post_update", { text: "Done" });
            return done;
        });
        try {
            const id = await w.start("Persistent trace");
            await w.state(id, "idle");
            await w.reconnect();
            const events = w.store((s) => s.all("SELECT payload_json FROM events WHERE type='tool_call' ORDER BY seq"));
            assert.deepEqual(events.map((e) => JSON.parse(e.payload_json).tool), ["bash", "post_update"]);
            const tools = (await w.thread(id)).timeline.filter((i) => i.kind === "tool");
            assert.deepEqual(tools.map((t) => t.tool), ["bash", "post_update"]);
        }
        finally {
            await w.close();
        }
    });
    test("the project report includes the tool activity of a real run", async () => {
        const w = await world((ask) => {
            if (ask.turn === 0)
                return call("bash", { command: "echo hi" });
            if (ask.turn === 1)
                return call("bash", { command: "exit 3" });
            if (ask.turn === 2)
                return call("post_update", { text: "Done" });
            return done;
        });
        try {
            const id = await w.start("Report tools");
            await w.state(id, "idle");
            const result = await w.client.request("project_report", {});
            const markdown = readFileSync(result.path, "utf8");
            assert.match(markdown, /## 9\. Tool activity/);
            assert.match(markdown, /3 tool calls, 1 failed \(33\.3%\)/);
            assert.match(markdown, /\| bash \| 2 \| 1 \| 50\.0% \|/);
            assert.match(markdown, new RegExp(`\\| ${id} [^|]*\\| 3 \\| 1 \\| 33\\.3% \\|`));
            assert.ok(result.summary.some((line) => line.includes("Tools: 3 calls, 1 failed")), result.summary.join("\n"));
        }
        finally {
            await w.close();
        }
    });
});
