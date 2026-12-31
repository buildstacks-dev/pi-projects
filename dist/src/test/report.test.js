import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { projectArgumentCompletions } from "../../extensions/policy.js";
import { Store } from "../db/store.js";
import { buildReport } from "../supervisor/report.js";
import { coordinator, register, until, world } from "./helpers.js";
function seededStore() {
    const dir = mkdtempSync(path.join(tmpdir(), "pi-report-test-"));
    const store = new Store(path.join(dir, "project.sqlite"), "P-test0001");
    store.createProject({ name: "Test", workspaceRoot: dir, sessionFile: null, model: "fake/script", thinking: "low" });
    const now = Date.now();
    store.run(`INSERT INTO threads (id, project_id, title, brief, state, cwd, session_file, model, thinking_level, last_activity_at, created_at, resolved_at)
    VALUES ('T01', 'P-test0001', 'Alpha', 'brief', 'resolved', ?, 's.jsonl', 'fake/script', 'low', ?, ?, ?)`, dir, now - 1000, now - 60_000, now);
    // The first run writes the prompt cache; the second reads it back.
    store.run(`INSERT INTO runs (id, thread_id, generation, status, started_at, ended_at, tokens_in, tokens_out, cache_read, cache_write, cost_usd)
    VALUES ('R0001', 'T01', 1, 'settled', ?, ?, 1000, 100, 0, 9000, 0.10)`, now - 50_000, now - 40_000);
    store.run(`INSERT INTO runs (id, thread_id, generation, status, started_at, ended_at, tokens_in, tokens_out, cache_read, cache_write, cost_usd)
    VALUES ('R0002', 'T01', 2, 'settled', ?, ?, 1000, 100, 9000, 0, 0.05)`, now - 30_000, now - 20_000);
    store.emit("thread_created", "T01", { title: "Alpha" });
    store.emit("thread_state_changed", "T01", { state: "running", from: "queued", title: "Alpha" });
    store.emit("thread_resolved", "T01", { title: "Alpha", summary: "done", by: "coordinator" });
    return { store, dir, now };
}
test("buildReport computes cache economics and all eight sections from the ledger", () => {
    const { store, dir } = seededStore();
    try {
        const { markdown, summary } = buildReport(store);
        for (const section of ["## 1. Tokens, cost & prompt caching", "## 2. Thread leaderboard", "## 3. Model changes mid-project",
            "## 4. Reliability & failures", "## 5. Collaboration & coordination", "## 6. Where the wall-clock time went",
            "## 7. Output produced", "## 8. Milestone timeline"])
            assert.ok(markdown.includes(section), `missing ${section}`);
        // 9000 cache reads over 2000 uncached input tokens.
        assert.match(markdown, /\*\*Cache hit ratio\*\*.*\| \*\*81\.8%\*\*/);
        assert.match(markdown, /\| Total cost \| \$0\.15 \|/);
        assert.match(markdown, /None — every repeat run reused its prompt cache\./, "the first run is not a cache miss");
        assert.match(markdown, /▶ started \*\*T01\*\* Alpha/);
        assert.match(markdown, /✔ resolved \*\*T01\*\* Alpha/);
        assert.ok(summary.some((line) => line.includes("cache hit 81.8%")), summary.join("\n"));
        assert.ok(summary.some((line) => line.includes("$0.15")), summary.join("\n"));
    }
    finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
test("buildReport flags a repeat run that did not reuse its cache", () => {
    const { store, dir, now } = seededStore();
    try {
        store.run(`INSERT INTO runs (id, thread_id, generation, status, started_at, ended_at, tokens_in, tokens_out, cache_read, cache_write, cost_usd)
      VALUES ('R0003', 'T01', 3, 'settled', ?, ?, 5000, 100, 0, 5000, 0.20)`, now - 10_000, now - 5000);
        const { markdown } = buildReport(store);
        assert.match(markdown, /\| R0003 \| T01 \|/);
    }
    finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
test("buildReport handles a project with no threads yet", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pi-report-test-"));
    const store = new Store(path.join(dir, "project.sqlite"), "P-test0001");
    try {
        store.createProject({ name: "Empty", workspaceRoot: dir, sessionFile: null, model: null, thinking: "medium" });
        const { markdown, summary } = buildReport(store);
        assert.match(markdown, /no threads yet/);
        assert.ok(summary.some((line) => line.includes("No runs yet")), summary.join("\n"));
        assert.ok(summary.length >= 1);
    }
    finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
test("/project report is offered in completions and help", () => {
    assert.deepEqual(projectArgumentCompletions("rep", []), [{ value: "report ", label: "report" }]);
    assert.equal(projectArgumentCompletions("report", []), null, "a fully typed word offers nothing");
});
test("/project report writes a Markdown artifact and shows a summary in chat", async () => {
    const w = await world(() => ({ text: "ok" }));
    register(w);
    const host = await coordinator(w);
    try {
        await host.send("/project open Test");
        // Seed the history a real project would have, so the report has facts to compute.
        const now = Date.now();
        w.store((s) => {
            s.run(`INSERT INTO threads (id, project_id, title, brief, state, cwd, session_file, model, thinking_level, last_activity_at, created_at, resolved_at)
        VALUES ('T01', ?, 'Alpha', 'brief', 'resolved', ?, 's.jsonl', 'fake/script', 'low', ?, ?, ?)`, w.projectId, w.workspace, now, now - 60_000, now);
            s.run(`INSERT INTO runs (id, thread_id, generation, status, started_at, ended_at, tokens_in, tokens_out, cache_read, cache_write, cost_usd)
        VALUES ('R0001', 'T01', 1, 'settled', ?, ?, 1000, 100, 9000, 0, 0.05)`, now - 50_000, now - 40_000);
            s.emit("thread_created", "T01", { title: "Alpha" });
            s.emit("thread_resolved", "T01", { title: "Alpha", summary: "done", by: "coordinator" });
        });
        await host.send("/project report");
        const text = await until("the report summary", async () => {
            const entries = (await host.entries("pi-projects-status")).map((e) => e.data?.text ?? "").join("\n");
            const all = `${host.notices.join("\n")}\n${entries}`;
            return all.includes("Project report · ") ? all : undefined;
        });
        assert.match(text, /cache hit 90\.0%/);
        assert.match(text, /Full report: .*reports\/project-report\.md/);
        const snapshot = await w.snapshot();
        const artifact = snapshot.artifacts.find((a) => a.title === "Project report");
        assert.ok(artifact, "the report is published as an artifact");
        assert.equal(artifact.producerKind, "user");
        assert.equal(artifact.version, 1);
        const file = path.join(w.projectsRoot, w.projectId, "reports", "project-report.md");
        assert.ok(existsSync(file), "the Markdown file exists in the project folder");
        assert.match(readFileSync(file, "utf8"), /## 1\. Tokens, cost & prompt caching/);
        // A second run versions the same artifact instead of littering new ones.
        await host.send("/project report");
        await until("the second report", async () => (await w.snapshot()).artifacts.find((a) => a.title === "Project report")?.version === 2);
        const reports = (await w.snapshot()).artifacts.filter((a) => a.title === "Project report");
        assert.equal(reports.length, 1);
        assert.equal(reports[0].id, artifact.id);
    }
    finally {
        await host.close();
        await w.close();
    }
});
