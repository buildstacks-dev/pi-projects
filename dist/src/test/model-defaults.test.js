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
