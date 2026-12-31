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
    store.run(`INSERT INTO runs (id, thread_id, generation, status, started_at, ended_at, tokens_in, tokens_out, cache_read, cache_write, cost_usd, model)
    VALUES ('R0001', 'T01', 1, 'settled', ?, ?, 1000, 100, 0, 9000, 0.10, 'fake/script')`, now - 50_000, now - 40_000);
    store.run(`INSERT INTO runs (id, thread_id, generation, status, started_at, ended_at, tokens_in, tokens_out, cache_read, cache_write, cost_usd, model)
    VALUES ('R0002', 'T01', 2, 'settled', ?, ?, 1000, 100, 9000, 0, 0.05, 'fake/script')`, now - 30_000, now - 20_000);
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
            "## 7. Output produced", "## 8. Milestone timeline", "## 9. Tool activity"])
            assert.ok(markdown.includes(section), `missing ${section}`);
        // 9000 cache reads over 2000 uncached input tokens.
        assert.match(markdown, /\*\*Cache hit ratio\*\*.*\| \*\*81\.8%\*\*/);
        assert.match(markdown, /\| Total cost \(recorded\) \| \$0\.15 \|/);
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
test("buildReport breaks cost down by token kind using the shared catalog prices", () => {
    const { store, dir, now } = seededStore();
    try {
        store.setState("model_catalog", JSON.stringify([{ model: "fake/big", api: "openai-completions", provider: "fake",
                cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } }]));
        // One big run on its own model: 1M in, 0.5M out, 10M cache reads, 2M cache writes at 4/20/0.2/5 per million.
        store.run(`INSERT INTO runs (id, thread_id, generation, status, started_at, ended_at, tokens_in, tokens_out, cache_read, cache_write, cost_usd, model)
      VALUES ('R0003', 'T01', 3, 'settled', ?, ?, 1000000, 500000, 10000000, 2000000, 26.00, 'fake/big')`, now - 10_000, now - 5000);
        const { markdown, summary } = buildReport(store);
        assert.match(markdown, /### Cost breakdown by token kind/);
        const row = markdown.split("\n").find((l) => l.startsWith("| fake/big |") && l.includes("$4.00"));
        assert.ok(row, "breakdown row present");
        assert.match(row, /\| \$4\.00 \| \$10\.00 \| \$2\.00 \| \$10\.00 \| \$26\.00 \| \$26\.00 \|/, "in $4.00, out $10.00, cache read $2.00, cache write $10.00, computed and recorded $26.00");
        // 10M cache reads at $0.20 instead of $4.00 per million saved $38.00.
        assert.match(markdown, /prompt caching saved about \$38\.00/);
        assert.ok(summary.some((l) => l.includes("caching saved ~$38.00")), summary.join("\n"));
    }
    finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
test("buildReport applies price tiers per run like Pi's own billing", () => {
    const { store, dir, now } = seededStore();
    try {
        store.setState("model_catalog", JSON.stringify([{ model: "fake/big", api: "openai-completions", provider: "fake",
                cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5,
                    tiers: [{ inputTokensAbove: 272000, input: 8, output: 40, cacheRead: 0.8, cacheWrite: 20 }] } }]));
        // 300k total input tokens crosses the 272k tier, so the tier rates price the whole run.
        store.run(`INSERT INTO runs (id, thread_id, generation, status, started_at, ended_at, tokens_in, tokens_out, cache_read, cache_write, cost_usd, model)
      VALUES ('R0003', 'T01', 3, 'settled', ?, ?, 100000, 0, 150000, 50000, 1.92, 'fake/big')`, now - 10_000, now - 5000);
        const { markdown } = buildReport(store);
        const row = markdown.split("\n").find((l) => l.startsWith("| fake/big |") && l.includes("$0.80"));
        assert.ok(row, "tiered run appears in the breakdown");
        // in 100k x $8 = $0.80, cache read 150k x $0.80 = $0.12, cache write 50k x $20 = $1.00.
        assert.match(row, /\| \$0\.80 \| \$0\.00 \| \$0\.12 \| \$1\.00 \| \$1\.92 \| \$1\.92 \|/);
    }
    finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
test("buildReport lists models with subrows, separate in/out and cache write columns", () => {
    const { store, dir, now } = seededStore();
    try {
        store.run(`INSERT INTO runs (id, thread_id, generation, status, started_at, ended_at, tokens_in, tokens_out, cache_read, cache_write, cost_usd, model)
      VALUES ('R0003', 'T01', 3, 'settled', ?, ?, 2000, 200, 5000, 100, 0.30, 'fake/other')`, now - 10_000, now - 5000);
        const { markdown } = buildReport(store);
        const header = markdown.split("\n").find((l) => l.startsWith("| Thread | Title | Model |"));
        assert.ok(header?.includes("| In | Out | Cache read | Cache write | Cost |"), "separate in/out and cache write columns");
        const main = markdown.split("\n").find((l) => l.startsWith("| T01 |"));
        assert.match(main, /\| 2 models \|/, "multi-model thread names its model count");
        const subrows = markdown.split("\n").filter((l) => l.startsWith("| | ↳ "));
        assert.equal(subrows.length, 2, "one subrow per model");
        assert.ok(subrows.some((l) => l.includes("fake/script")) && subrows.some((l) => l.includes("fake/other")), "subrows name the models");
    }
    finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
test("buildReport shows the reason for a model change when one was recorded", () => {
    const { store, dir } = seededStore();
    try {
        store.emit("thread_model_changed", "T01", { model: "fake/other", thinkingLevel: "high", reason: "User asked for the other model" });
        const { markdown } = buildReport(store);
        const row = markdown.split("\n").find((l) => l.includes("fake/other (thinking: high)"));
        assert.ok(row, "change row present");
        assert.match(row, /\| User asked for the other model \|$/, "the why is shown");
        assert.match(markdown, /\| When \| Thread \| Change \| Why \|/);
    }
    finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
test("buildReport leads with an executive summary", () => {
    const { store, dir } = seededStore();
    try {
        const { markdown } = buildReport(store);
        const exec = markdown.indexOf("## Executive summary");
        assert.ok(exec > 0 && exec < markdown.indexOf("## 1. Tokens"), "summary sits between the header and section 1");
        assert.match(markdown.slice(exec), /- \*\*Scale:\*\* 1 threads \(1 resolved\) · 2 runs/);
        assert.match(markdown.slice(exec), /- \*\*Prompt caching:\*\* 81\.8% hit ratio/);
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
        const markdown = readFileSync(file, "utf8");
        assert.match(markdown, /## Executive summary/);
        assert.match(markdown, /## 1\. Tokens, cost & prompt caching/);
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
test("buildReport summarizes tool activity per tool and per thread", () => {
    const { store, dir } = seededStore();
    try {
        const trace = (tool, ok, ms, thread = "T01") => store.emit("tool_call", thread, { tool, callId: `call_${tool}_${ms}`, durationMs: ms, ok, bytes: 100 }, "R0001");
        trace("bash", true, 1200);
        trace("bash", false, 300);
        trace("bash", true, 800);
        trace("read", true, 50);
        trace("post_update", false, 100);
        const { markdown, summary } = buildReport(store);
        assert.match(markdown, /## 9\. Tool activity/);
        assert.match(markdown, /5 tool calls, 2 failed \(40\.0%\)\. Names, durations and outcomes only — arguments are never recorded\./);
        const bash = markdown.split("\n").find((l) => l.startsWith("| bash |"));
        assert.match(bash, /\| 3 \| 1 \| 33\.3% \| 2s \|/, "bash row: calls, failures, rate, total time");
        const read = markdown.split("\n").find((l) => l.startsWith("| read |"));
        assert.match(read, /\| 1 \| 0 \| 0\.0% \| 0s \|/);
        const thread = markdown.split("\n").find((l) => l.startsWith("| T01 ") && l.includes("| 5 | 2 |"));
        assert.match(thread, /\| 5 \| 2 \| 40\.0% \|/);
        assert.ok(summary.some((l) => l.includes("Tools: 5 calls, 2 failed (40.0%)")), summary.join("\n"));
        assert.ok(markdown.includes("- **Tool activity:** 5 tool calls, 2 failed (40.0%), mostly tool/usage error — see section 9."));
    }
    finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
test("buildReport says when no tool calls were recorded", () => {
    const { store, dir } = seededStore();
    try {
        const { markdown, summary } = buildReport(store);
        assert.match(markdown, /## 9\. Tool activity/);
        assert.match(markdown, /No tool calls recorded yet\./);
        assert.ok(!summary.some((l) => l.includes("Tools:")), summary.join("\n"));
    }
    finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
test("buildReport classifies failures and attributes them to tools and models", () => {
    const { store, dir, now } = seededStore();
    try {
        const trace = (tool, ok, extra = {}, runId = "R0001") => store.emit("tool_call", "T01", { tool, callId: "c", durationMs: 10, ok, bytes: 1, ...extra }, runId);
        trace("bash", false, { errorKind: "command_error", cmdHash: "aaaabbbbccccdddd" });
        trace("bash", false, { errorKind: "command_error", cmdHash: "aaaabbbbccccdddd" });
        trace("bash", false, { errorKind: "command_error", cmdHash: "aaaabbbbccccdddd" });
        trace("bash", false, { errorKind: "classifier_block", cmdHash: "1111222233334444" });
        trace("post_update", false, { errorKind: "tool_error" });
        trace("read", true);
        store.run(`INSERT INTO runs (id, thread_id, generation, status, started_at, model) VALUES ('R0003', 'T01', 3, 'settled', ?, 'fake/other')`, now);
        trace("bash", false, { errorKind: "permission_deny", cmdHash: "5555666677778888" }, "R0003");
        const { markdown } = buildReport(store);
        assert.match(markdown, /### Failure classes/);
        assert.match(markdown, /\| command error \| 3 \| 50\.0% \|/);
        assert.match(markdown, /\| classifier block \| 1 \| 16\.7% \|/);
        assert.match(markdown, /\| permission deny \| 1 \| 16\.7% \|/);
        assert.match(markdown, /\| tool\/usage error \| 1 \| 16\.7% \|/);
        assert.match(markdown, /### Failures by tool × model/);
        const bashScript = markdown.split("\n").find((l) => l.startsWith("| bash | fake/script |"));
        assert.match(bashScript, /\| 4 \| 4 \| 100\.0% \|/);
        const bashOther = markdown.split("\n").find((l) => l.startsWith("| bash | fake/other |"));
        assert.match(bashOther, /\| 1 \| 1 \| 100\.0% \|/);
        assert.match(markdown, /### Repeated failing commands \(rabbit holes\)/);
        assert.match(markdown, /\| T01 Alpha \| bash \| 3 \| `aaaabbbb` \|/);
        assert.ok(!markdown.includes("1111222233334444"), "a command that failed only once is not a rabbit hole");
        assert.match(markdown, /### Failure rate by model × task kind/);
        const kindRow = markdown.split("\n").find((l) => l.startsWith("| fake/script | independent |"));
        assert.match(kindRow, /\| 6 \| 5 \| 83\.3% \|/);
        assert.ok(markdown.includes("- **Rabbit holes:** 1 shell command failed 3+ times in one thread — see section 9."));
    }
    finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
test("buildReport breaks tool failures down by model and delivery role", () => {
    const { store, dir, now } = seededStore();
    try {
        store.run(`INSERT INTO threads (id, project_id, title, brief, state, cwd, session_file, model, thinking_level, last_activity_at, created_at)
      VALUES ('T02', 'P-test0001', 'Beta', 'brief', 'resolved', ?, 's.jsonl', 'fake/other', 'low', ?, ?)`, dir, now, now);
        store.run(`INSERT INTO work_orders (id, project_id, title, workflow_name, workflow_json, brief, status, created_at, updated_at)
      VALUES ('D01', 'P-test0001', 'Delivery', 'build', '{}', 'brief', 'done', ?, ?)`, now, now);
        store.run(`INSERT INTO work_order_members (work_order_id, thread_id, role) VALUES ('D01', 'T02', 'implementer')`);
        store.run(`INSERT INTO runs (id, thread_id, generation, status, started_at, model) VALUES ('R0003', 'T02', 1, 'settled', ?, 'fake/other')`, now);
        const trace = (thread, runId, ok) => store.emit("tool_call", thread, { tool: "bash", callId: "c", durationMs: 10, ok, bytes: 1, ...(ok ? {} : { errorKind: "command_error" }) }, runId);
        trace("T01", "R0001", true);
        trace("T01", "R0001", false);
        trace("T02", "R0003", false);
        trace("T02", "R0003", false);
        const { markdown } = buildReport(store);
        const independent = markdown.split("\n").find((l) => l.startsWith("| fake/script | independent |"));
        assert.match(independent, /\| 2 \| 1 \| 50\.0% \|/);
        const work = markdown.split("\n").find((l) => l.startsWith("| fake/other | work |"));
        assert.match(work, /\| 2 \| 2 \| 100\.0% \|/);
        assert.ok(!markdown.includes("| fake/other | independent |"), "the delivery member is not counted as independent");
    }
    finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
test("buildReport trends failure rates by model and task kind over weeks", () => {
    const { store, dir, now } = seededStore();
    try {
        const weekMs = 7 * 86400_000;
        let gen = 10;
        const insert = (at, ok, model) => {
            const runId = `R9${gen}`;
            store.run(`INSERT INTO runs (id, thread_id, generation, status, started_at, model) VALUES (?, 'T01', ?, 'settled', ?, ?)`, runId, gen++, at, model);
            store.run(`INSERT INTO events (project_id, thread_id, run_id, type, payload_json, created_at) VALUES ('P-test0001', 'T01', ?, 'tool_call', ?, ?)`, runId, JSON.stringify({ tool: "bash", callId: "c", durationMs: 10, ok, bytes: 1, ...(ok ? {} : { errorKind: "command_error" }) }), at);
        };
        insert(now - 8 * weekMs, false, "fake/script");
        insert(now - 8 * weekMs, true, "fake/script");
        insert(now, false, "fake/other");
        insert(now, false, "fake/other");
        const { markdown } = buildReport(store);
        assert.match(markdown, /### Failure rate by model × task kind over time/);
        const rows = markdown.split("\n").filter((l) => /^\| \d{4}-\d{2}-\d{2} \| fake\//.test(l));
        assert.equal(rows.length, 2, "one row per week × model × kind bucket");
        assert.ok(rows.some((l) => l.includes("| fake/script | independent | 2 | 1 | 50.0% |")), rows.join("\n"));
        assert.ok(rows.some((l) => l.includes("| fake/other | independent | 2 | 2 | 100.0% |")), rows.join("\n"));
    }
    finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
test("buildReport breaks cost down by task kind", () => {
    const { store, dir, now } = seededStore();
    try {
        store.run(`INSERT INTO threads (id, project_id, title, brief, state, cwd, session_file, model, thinking_level, last_activity_at, created_at)
      VALUES ('T02', 'P-test0001', 'Beta', 'brief', 'resolved', ?, 's.jsonl', 'fake/other', 'low', ?, ?)`, dir, now, now);
        store.run(`INSERT INTO work_orders (id, project_id, title, workflow_name, workflow_json, brief, status, created_at, updated_at)
      VALUES ('D01', 'P-test0001', 'Delivery', 'build', '{}', 'brief', 'done', ?, ?)`, now, now);
        store.run(`INSERT INTO work_order_members (work_order_id, thread_id, role) VALUES ('D01', 'T02', 'implementer')`);
        store.run(`INSERT INTO runs (id, thread_id, generation, status, started_at, ended_at, tokens_in, tokens_out, cost_usd, model)
      VALUES ('R0003', 'T02', 1, 'settled', ?, ?, 5000, 500, 1.50, 'fake/other')`, now - 1000, now);
        const { markdown } = buildReport(store);
        assert.match(markdown, /### Cost by task kind/);
        const work = markdown.split("\n").find((l) => l.startsWith("| work |"));
        assert.match(work, /\| 1 \| 5\.0k \| 500 \| \$1\.50 \|/);
        const independent = markdown.split("\n").find((l) => l.startsWith("| independent |"));
        assert.match(independent, /\| 2 \| 2\.0k \| 200 \| \$0\.15 \|/, "the seeded T01 runs stay independent");
    }
    finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
test("buildReport stays correct and fast on a large project", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pi-report-large-"));
    const store = new Store(path.join(dir, "project.sqlite"), "P-test0001");
    try {
        store.createProject({ name: "Large", workspaceRoot: dir, sessionFile: null, model: "fake/script", thinking: "low" });
        const now = Date.now();
        const payload = (ok) => JSON.stringify({ tool: "bash", callId: "c", durationMs: 50, ok, bytes: 100, ...(ok ? {} : { errorKind: "command_error", cmdHash: "aaaabbbbccccdddd" }) });
        store.tx(() => {
            store.run(`INSERT INTO work_orders (id, project_id, title, workflow_name, workflow_json, brief, status, created_at, updated_at)
        VALUES ('D01', 'P-test0001', 'Delivery', 'build', '{}', 'brief', 'done', ?, ?)`, now, now);
            for (let t = 1; t <= 500; t++) {
                const threadId = `T${t}`;
                store.run(`INSERT INTO threads (id, project_id, title, brief, state, cwd, session_file, last_activity_at, created_at, resolved_at)
          VALUES (?, 'P-test0001', ?, 'brief', 'resolved', ?, 's.jsonl', ?, ?, ?)`, threadId, `Thread ${t}`, dir, now, now, now);
                if (t === 1)
                    store.run(`INSERT INTO work_order_members (work_order_id, thread_id, role) VALUES ('D01', ?, 'implementer')`, threadId);
                for (let r = 1; r <= 4; r++)
                    store.run(`INSERT INTO runs (id, thread_id, generation, status, started_at, ended_at, tokens_in, tokens_out, cache_read, cost_usd, model)
            VALUES (?, ?, ?, 'settled', ?, ?, 1000, 100, 9000, 0.05, 'fake/script')`, `R${t}_${r}`, threadId, r, now - 2000, now - 1000);
                for (let c = 1; c <= 20; c++)
                    store.run(`INSERT INTO events (project_id, thread_id, run_id, type, payload_json, created_at) VALUES ('P-test0001', ?, ?, 'tool_call', ?, ?)`, threadId, `R${t}_1`, payload(c % 5 !== 0), now - c);
            }
        });
        const started = Date.now();
        const { markdown, summary } = buildReport(store);
        const elapsed = Date.now() - started;
        assert.ok(elapsed < 10_000, `the report took ${elapsed}ms on 500 threads, 2000 runs and 10000 tool calls`);
        assert.match(markdown, /500 threads/);
        assert.match(markdown, /10000 tool calls, 2000 failed \(20\.0%\)/);
        assert.match(markdown, /\| bash \| 10000 \| 2000 \| 20\.0% \|/);
        assert.match(markdown, /### Repeated failing commands \(rabbit holes\)/);
        assert.match(markdown, /### Cost by task kind/);
        assert.match(markdown, /\| work \| 4 \| 4\.0k \| 400 \| \$0\.20 \|/);
        assert.ok(summary.length >= 1);
    }
    finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
