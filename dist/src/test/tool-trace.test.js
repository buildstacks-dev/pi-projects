import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { until, world } from "./helpers.js";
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
                for (const key of Object.keys(p))
                    assert.ok(["bytes", "callId", "cmdHash", "durationMs", "errorKind", "ok", "tool"].includes(key), `unexpected key ${key}`);
                assert.ok(typeof p.durationMs === "number" && p.durationMs >= 0, `durationMs in ${JSON.stringify(p)}`);
                assert.ok(typeof p.bytes === "number" && p.bytes >= 0, `bytes in ${JSON.stringify(p)}`);
            }
            assert.ok(payloads[0].bytes > 0, "the echo output is counted");
            // The failed bash call carries a coarse failure class and both shell calls a command fingerprint.
            assert.equal(payloads[1].errorKind, "command_error");
            assert.match(payloads[0].cmdHash, /^[0-9a-f]{16}$/);
            assert.match(payloads[1].cmdHash, /^[0-9a-f]{16}$/);
            assert.notEqual(payloads[0].cmdHash, payloads[1].cmdHash, "different commands fingerprint differently");
            assert.equal(payloads[2].cmdHash, undefined, "channel tools have no command fingerprint");
            assert.equal(payloads[2].errorKind, undefined, "successful calls carry no failure class");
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
    test("repeated failing commands share a fingerprint, and no command text is stored", async () => {
        const w = await world((ask) => {
            if (ask.turn === 0)
                return call("bash", { command: "exit 3" });
            if (ask.turn === 1)
                return call("bash", { command: "exit 3" });
            if (ask.turn === 2)
                return call("bash", { command: "echo different" });
            if (ask.turn === 3)
                return call("post_update", { text: "Done" });
            return done;
        });
        try {
            const id = await w.start("Fingerprint");
            await w.state(id, "idle");
            const payloads = w.store((s) => s.all("SELECT payload_json FROM events WHERE type='tool_call' ORDER BY seq")).map((e) => JSON.parse(e.payload_json));
            const failed = payloads.filter((p) => !p.ok);
            assert.equal(failed.length, 2);
            assert.equal(failed[0].cmdHash, failed[1].cmdHash, "the same command fingerprints the same");
            assert.notEqual(failed[0].cmdHash, payloads[2].cmdHash, "a different command fingerprints differently");
            assert.ok(!JSON.stringify(payloads).includes("exit 3"), "no command text reaches the ledger");
            assert.ok(!JSON.stringify(payloads).includes("echo different"), "no command text reaches the ledger");
        }
        finally {
            await w.close();
        }
    });
    test("thread counters, snapshot activity and timeline run facts feed the panes", async () => {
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
            const id = await w.start("Counters");
            await w.state(id, "idle");
            const row = w.store((s) => s.get("SELECT tool_calls, tool_failures FROM threads WHERE id=?", id));
            assert.deepEqual([row.tool_calls, row.tool_failures], [3, 1], "the v7 counters track calls and failures");
            const t = (await w.snapshot()).threads.find((x) => x.id === id);
            assert.equal(t.toolCalls, 3);
            assert.equal(t.toolFailures, 1);
            assert.equal(t.currentTool, null, "no tool is running once the thread is idle");
            const tools = (await w.thread(id)).timeline.filter((i) => i.kind === "tool");
            assert.ok(tools.length === 3 && tools.every((x) => x.runId && x.runModel === "fake/script" && x.runStatus === "settled"), "run facts ride along for the waterfall drill-down");
        }
        finally {
            await w.close();
        }
    });
    test("the snapshot names the tool a worker is running right now", async () => {
        const w = await world((ask) => {
            if (ask.turn === 0)
                return call("bash", { command: "sleep 1.5" });
            if (ask.turn === 1)
                return call("post_update", { text: "Done" });
            return done;
        });
        try {
            const id = await w.start("Current");
            await until("the running tool to show in the snapshot", async () => (await w.snapshot()).threads.find((t) => t.id === id)?.currentTool === "bash");
            await w.state(id, "idle");
            assert.equal((await w.snapshot()).threads.find((t) => t.id === id)?.currentTool, null);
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
