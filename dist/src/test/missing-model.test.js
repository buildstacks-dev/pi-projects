import assert from "node:assert/strict";
import { test } from "node:test";
import { coordinator, register, until, world } from "./helpers.js";
const report = (a) => a.thread !== "coordinator" && a.turn === 0 ? { tools: [{ name: "post_update", args: { text: "Done on Pi" } }] } : { text: "ok" };
test("a project whose models are gone still opens, says so, and goes back to a Pi model", async () => {
    const w = await world(report);
    // As left by an older version: the default and one thread name a model that no longer exists.
    const own = await w.start("Own model", { model: "gone/large" });
    await w.state(own, "failed");
    await w.client.request("shutdown", { stopJobs: true });
    await until("supervisor exit", () => !w.supervisorPid());
    w.store((s) => s.run("UPDATE projects SET default_model='gone/large'"));
    await w.reconnect();
    register(w);
    const host = await coordinator(w);
    try {
        await host.send("/project open Test");
        const inherits = await w.start("Default model");
        await w.state(inherits, "failed");
        const error = (await w.thread(inherits)).thread.lastError;
        assert.match(error, /Model gone\/large is not available.*\/project retry-task T02 --model <provider\/id>, or \/project model <provider\/id>/s);
        const ownError = (await w.thread(own)).thread.lastError;
        assert.match(ownError, /Model gone\/large is not available.*\/project retry-task T01 --model <provider\/id>/s);
        assert.doesNotMatch(ownError, /\/project model/, "the default does not matter to a thread with its own model");
        assert.ok(w.asks.every((a) => a.thread === "coordinator"), "no worker prompt goes to a fallback model");
        await host.send("/project model gone/other");
        assert.match(host.notices.at(-1), /gone\/other is not available/);
        await host.send("/project model");
        assert.match(host.notices.at(-1), /use gone\/large/);
        await host.send("/project model fake/other");
        assert.match(host.notices.at(-1), /now use fake\/other/);
        await host.send(`/project retry-task ${inherits}`);
        await w.state(inherits, "idle");
        await host.send(`/project retry-task ${own} --model fake/script`);
        await w.state(own, "idle");
        for (const [id, title, model] of [[own, "Own model", "script"], [inherits, "Default model", "other"]]) {
            const first = w.asks.find((a) => a.thread === id);
            assert.equal(first.model, model);
            assert.match(first.all, new RegExp(`Brief for ${title}`), "the new model is told the task");
        }
        await until("both reports", async () => (await w.snapshot()).threads.every((t) => t.state === "idle"));
    }
    finally {
        await host.close();
        await w.close();
    }
});
