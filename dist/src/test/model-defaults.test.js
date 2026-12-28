import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { projectPaths } from "../config/paths.js";
import { IndexDb } from "../db/index-db.js";
import { Store } from "../db/store.js";
import { coordinator, register, until, world } from "./helpers.js";
const done = { text: "ok" };
const reply = (ask) => (ask.thread === "coordinator" ? done : { text: "ok" });
function storedDefault(w, projectId) {
    const store = new Store(projectPaths(w.projectsRoot, projectId).db, projectId);
    try {
        return store.projectRow().default_model;
    }
    finally {
        store.close();
    }
}
test("new projects use Pi's default model instead of copying the coordinator's model; existing projects keep theirs", async () => {
    const w = await world(reply);
    const fresh = path.join(w.dir, "fresh");
    mkdirSync(fresh, { recursive: true });
    const host = await coordinator(w, { cwd: fresh });
    let existing;
    try {
        await host.send("/project init Fresh");
        assert.match(host.notices.join("\n"), /Project Fresh is open/);
        assert.match(host.notices.join("\n"), /Threads use Pi's default model; change that with \/project model/);
        const row = IndexDb.use(w.projectsRoot, (db) => db.list().find((p) => p.name === "Fresh"));
        assert.ok(row, "the new project is registered");
        assert.equal(storedDefault(w, row.project_id), null, "init does not pin the coordinator's model");
        await host.send("/project status");
        assert.match(host.notices.at(-1), /Default model: Pi's default model \(medium\)/);
        await host.send("/project model");
        assert.match(host.notices.at(-1), /Threads that do not name a model use Pi's default model\. Use \/project model <provider\/id>/);
        await host.send("/newtask Check inherited model");
        await until("the new thread to ask its model", () => w.asks.some((a) => a.thread !== "coordinator"));
        const inheritedReceipt = await until("the start receipt", async () => (await host.entries("pi-projects-receipt")).find((e) => e.data.model === null)?.data);
        assert.equal(inheritedReceipt.thinkingLevel, "medium");
        assert.equal(w.asks.find((a) => a.thread !== "coordinator").model, "script", "the thread uses Pi's default model");
        await host.send("/project model fake/other");
        assert.match(host.notices.at(-1), /now use fake\/other/);
        assert.equal(storedDefault(w, row.project_id), "fake/other");
        await host.send("/project status");
        assert.match(host.notices.at(-1), /Default model: fake\/other \(medium\)/);
        await host.send("/newtask Check project default");
        const projectReceipt = await until("the next start receipt", async () => (await host.entries("pi-projects-receipt")).find((e) => e.data.model === "fake/other")?.data);
        assert.equal(projectReceipt.thinkingLevel, "medium");
        await until("the second thread to use the project default", () => w.asks.filter((a) => a.thread !== "coordinator").some((a) => a.model === "other"));
        await host.send("/newtask --model fake/script Check override");
        const overrideReceipt = await until("the override start receipt", async () => (await host.entries("pi-projects-receipt")).find((e) => e.data.title === "Check override")?.data);
        assert.equal(overrideReceipt.model, "fake/script");
        assert.equal(overrideReceipt.thinkingLevel, "medium");
        await host.send("/project model default");
        assert.match(host.notices.at(-1), /now use Pi's default model/);
        assert.equal(storedDefault(w, row.project_id), null);
        await host.send("/project close");
        register(w);
        existing = await coordinator(w);
        await existing.send("/project open Test");
        await existing.send("/project status");
        assert.match(existing.notices.at(-1), /Default model: fake\/script \(low\)/, "existing projects keep their stored default");
        assert.equal(storedDefault(w, w.projectId), "fake/script");
        await existing.send("/newtask Check existing default");
        const existingReceipt = await until("the existing project receipt", async () => (await existing.entries("pi-projects-receipt")).find((e) => e.data.title === "Check existing default")?.data);
        assert.equal(existingReceipt.model, "fake/script");
        assert.equal(existingReceipt.thinkingLevel, "low");
        await existing.send("/project close");
    }
    finally {
        await host.close();
        await existing?.close();
        await w.close();
    }
});
test("resetting the project default applies Pi's default to inherited threads, including restored sessions", async () => {
    const w = await world(reply);
    try {
        const id = await w.ask("Please do: Inherited");
        await w.client.request("set_project", { defaultModel: "fake/other" });
        const t1 = (await w.client.request("start_task", { title: "Inherited", brief: "Brief for Inherited", citedMessageIds: [id] })).threadId;
        const asksFor = (threadId) => w.asks.filter((a) => a.thread === threadId);
        await w.state(t1, "idle");
        assert.equal(asksFor(t1).at(-1).model, "other");
        await w.client.request("set_project", { defaultModel: null });
        const next = await w.ask("Continue after reset");
        await w.client.request("route_message", { threadId: t1, citedMessageIds: [next], delivery: "followUp", reason: "test" });
        await until("the reset message to run", () => asksFor(t1).length >= 2);
        await w.state(t1, "idle");
        assert.equal(asksFor(t1).at(-1).model, "script", "an idle inherited worker switches to Pi's default after reset");
        // Restored session: its transcript still names the old project default, but the reset must win.
        await w.client.request("set_project", { defaultModel: "fake/other" });
        const again = await w.ask("Use other again");
        await w.client.request("route_message", { threadId: t1, citedMessageIds: [again], delivery: "followUp", reason: "test" });
        await until("the other-model message to run", () => asksFor(t1).length >= 3);
        await w.state(t1, "idle");
        assert.equal(asksFor(t1).at(-1).model, "other");
        await w.client.request("set_project", { defaultModel: null });
        await w.client.request("stop_task", { threadId: t1 });
        await w.state(t1, "stopped");
        await w.client.request("retry_task", { threadId: t1 });
        await until("the restored session to run", () => asksFor(t1).length >= 4);
        await w.state(t1, "idle");
        assert.equal(asksFor(t1).at(-1).model, "script", "a restored session also uses Pi's default after reset");
        // A thread's own model override is never changed by resetting the project default.
        await w.client.request("set_project", { defaultModel: "fake/other" });
        const override = await w.start("Own override", { model: "fake/script" });
        await w.state(override, "idle");
        assert.equal(asksFor(override).at(-1).model, "script");
        await w.client.request("set_project", { defaultModel: null });
        const more = await w.ask("Keep the override");
        await w.client.request("route_message", { threadId: override, citedMessageIds: [more], delivery: "followUp", reason: "test" });
        await until("the override thread to run again", () => asksFor(override).length >= 2);
        await w.state(override, "idle");
        assert.equal(asksFor(override).at(-1).model, "script");
    }
    finally {
        await w.close();
    }
});
