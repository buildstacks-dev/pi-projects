import { parseModelCatalog } from "./outside.js";
/** Model and file text is untrusted on screen: strip terminal control codes before it reaches a report. */
const plain = (text) => String(text ?? "").replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-_])/g, "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
const short = (text, n = 90) => { const s = plain(text); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
const fmtMs = (ms) => {
    if (ms == null || Number.isNaN(ms))
        return "—";
    const s = Math.round(ms / 1000);
    if (s < 60)
        return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60)
        return `${m}m ${s % 60}s`;
    const h = Math.floor(m / 60);
    if (h < 24)
        return `${h}h ${m % 60}m`;
    return `${Math.floor(h / 24)}d ${h % 24}h`;
};
const fmtTok = (n) => !n ? "0" : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : `${n}`;
const fmtUsd = (n) => `$${(n ?? 0).toFixed(2)}`;
const ts = (ms) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
const pct = (part, whole) => whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : "—";
/** Pi's own tier rule (pi-ai calculateCost): the highest tier below the run's total input tokens prices the whole run. */
function ratesFor(cost, inputTokens) {
    let rates = { input: cost.input ?? 0, output: cost.output ?? 0, cacheRead: cost.cacheRead ?? 0, cacheWrite: cost.cacheWrite ?? 0 };
    let matched = -1;
    for (const tier of cost.tiers ?? []) {
        if (inputTokens > tier.inputTokensAbove && tier.inputTokensAbove > matched) {
            matched = tier.inputTokensAbove;
            rates = { input: tier.input ?? rates.input, output: tier.output ?? rates.output, cacheRead: tier.cacheRead ?? rates.cacheRead, cacheWrite: tier.cacheWrite ?? rates.cacheWrite };
        }
    }
    return rates;
}
/** What one run cost per token kind, and what its cache reads would have cost at the full input price. Null without prices. */
function runCost(r, prices) {
    const cost = prices.get(r.effectiveModel);
    if (!cost)
        return null;
    const rates = ratesFor(cost, (r.tokens_in ?? 0) + (r.cache_read ?? 0) + (r.cache_write ?? 0));
    const m = 1e6;
    return {
        input: (r.tokens_in ?? 0) / m * rates.input,
        output: (r.tokens_out ?? 0) / m * rates.output,
        cacheRead: (r.cache_read ?? 0) / m * rates.cacheRead,
        cacheWrite: (r.cache_write ?? 0) / m * rates.cacheWrite,
        saved: (r.cache_read ?? 0) / m * Math.max(0, rates.input - rates.cacheRead),
    };
}
/** Builds the /project report from the ledger alone: no transcript parsing, so it stays cheap and crash-safe. */
export function buildReport(store) {
    const project = store.get("SELECT * FROM projects WHERE id = ?", store.projectId);
    const threads = store.all("SELECT * FROM threads ORDER BY created_at");
    const threadById = new Map(threads.map((t) => [t.id, t]));
    const runs = store.all("SELECT * FROM runs ORDER BY started_at");
    // Model changes, needed both to reconstruct older runs' models and for section 3.
    const changes = store.all("SELECT e.created_at, e.thread_id, e.payload_json, t.title FROM events e JOIN threads t ON e.thread_id = t.id WHERE e.type = 'thread_model_changed' ORDER BY e.created_at");
    const changesByThread = new Map();
    for (const c of changes) {
        let p = {};
        try {
            p = JSON.parse(c.payload_json);
        }
        catch { }
        if (typeof p.model !== "string" || !p.model)
            continue;
        const list = changesByThread.get(c.thread_id) ?? [];
        list.push({ at: c.created_at, model: p.model });
        changesByThread.set(c.thread_id, list);
    }
    // The model a thread started with, when the thread_created event recorded it (newer versions do).
    const createdModel = new Map();
    for (const e of store.all("SELECT thread_id, payload_json FROM events WHERE type = 'thread_created'")) {
        let p = {};
        try {
            p = JSON.parse(e.payload_json);
        }
        catch { }
        if (typeof p.model === "string" && p.model)
            createdModel.set(e.thread_id, p.model);
    }
    // The model that served each run: recorded on the run since schema v6; older runs take the model of the
    // latest change before they started, or the thread's model when it never changed. Runs before a thread's
    // first recorded change keep an honest label rather than a guessed model.
    const EARLIER = "earlier model (not recorded)";
    for (const r of runs) {
        if (r.model) {
            r.effectiveModel = r.model;
            continue;
        }
        const list = changesByThread.get(r.thread_id) ?? [];
        if (!list.length) {
            r.effectiveModel = threadById.get(r.thread_id)?.model ?? project.default_model ?? null;
            continue;
        }
        const prior = [...list].reverse().find((c) => c.at <= r.started_at);
        r.effectiveModel = prior?.model ?? createdModel.get(r.thread_id) ?? EARLIER;
    }
    const prices = new Map(parseModelCatalog(store.state("model_catalog")).filter((m) => m.cost).map((m) => [m.model, m.cost]));
    const totals = store.get(`SELECT COUNT(*) runs, COALESCE(SUM(tokens_in),0) tin, COALESCE(SUM(tokens_out),0) tout,
    COALESCE(SUM(cache_read),0) cr, COALESCE(SUM(cache_write),0) cw, COALESCE(SUM(cost_usd),0) cost,
    COALESCE(SUM(channel_actions),0) actions FROM runs`);
    const span = store.get("SELECT MIN(created_at) first, MAX(COALESCE(resolved_at, last_activity_at)) last FROM threads");
    const L = [];
    const add = (s = "") => L.push(s);
    add(`# Project report — ${plain(project.name)} (${project.id})`);
    add();
    add(`- **Workspace:** \`${plain(project.workspace_root)}\``);
    add(`- **Goal:** ${short(project.goal, 200) || "—"}`);
    add(`- **Span:** ${span.first ? `${ts(span.first)} → ${ts(span.last)} (${fmtMs(span.last - span.first)})` : "no threads yet"}`);
    add(`- **Threads:** ${threads.length} (${threads.filter((t) => t.state === "resolved").length} resolved) · **Runs:** ${totals.runs} · **Default model:** ${plain(project.default_model) || "—"} · **Max concurrent workers:** ${project.max_concurrent_workers}`);
    add();
    const summaryAt = L.length; // the executive summary is spliced in here once every section has been computed
    // Per-run cost parts and per-model aggregates, computed once and reused by several sections.
    const costByModel = new Map();
    let savedTotal = 0, pricedRuns = 0;
    for (const r of runs) {
        const parts = runCost(r, prices);
        if (!parts)
            continue;
        pricedRuns++;
        savedTotal += parts.saved;
        const agg = costByModel.get(r.effectiveModel) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, saved: 0, recorded: 0, runs: 0 };
        for (const k of ["input", "output", "cacheRead", "cacheWrite", "saved"])
            agg[k] += parts[k];
        agg.recorded += r.cost_usd ?? 0;
        agg.runs++;
        costByModel.set(r.effectiveModel, agg);
    }
    // 1. Tokens, cost & prompt caching
    add("## 1. Tokens, cost & prompt caching");
    add();
    add("| Metric | Value |");
    add("| --- | --- |");
    add(`| Input tokens (uncached) | ${fmtTok(totals.tin)} |`);
    add(`| Output tokens | ${fmtTok(totals.tout)} |`);
    add(`| Cache reads | ${fmtTok(totals.cr)} |`);
    add(`| Cache writes | ${fmtTok(totals.cw)} |`);
    add(`| **Cache hit ratio** (read / (read + uncached in)) | **${pct(totals.cr, totals.tin + totals.cr)}** |`);
    add(`| Total cost (recorded) | ${fmtUsd(totals.cost)} |`);
    add(`| Channel actions (worker tool calls) | ${totals.actions} |`);
    add();
    add("### Per model");
    add();
    add("| Model | Runs | In | Out | Cache read | Cache write | Hit % | Cost |");
    add("| --- | --- | --- | --- | --- | --- | --- | --- |");
    const perModelAgg = new Map();
    for (const r of runs) {
        const m = r.effectiveModel ?? "Pi's default";
        const agg = perModelAgg.get(m) ?? { model: m, n: 0, tin: 0, tout: 0, cr: 0, cw: 0, cost: 0 };
        agg.n++;
        agg.tin += r.tokens_in ?? 0;
        agg.tout += r.tokens_out ?? 0;
        agg.cr += r.cache_read ?? 0;
        agg.cw += r.cache_write ?? 0;
        agg.cost += r.cost_usd ?? 0;
        perModelAgg.set(m, agg);
    }
    const perModel = [...perModelAgg.values()].sort((a, b) => b.cost - a.cost);
    for (const r of perModel)
        add(`| ${plain(r.model)} | ${r.n} | ${fmtTok(r.tin)} | ${fmtTok(r.tout)} | ${fmtTok(r.cr)} | ${fmtTok(r.cw)} | ${pct(r.cr, r.tin + r.cr)} | ${fmtUsd(r.cost)} |`);
    add();
    if (runs.length) {
        // Cost per task kind: delivery work phases, review phases and independent threads. A thread that served
        // several deliveries counts once, under one role (the same arbitrary pick the tool-activity tables use).
        const byKind = store.all(`SELECT CASE COALESCE(wom.role, '') WHEN 'reviewer' THEN 'review' WHEN 'implementer' THEN 'work' ELSE 'independent' END AS kind,
      COUNT(*) AS n, COALESCE(SUM(r.cost_usd),0) AS cost, COALESCE(SUM(r.tokens_in),0) AS tin, COALESCE(SUM(r.tokens_out),0) AS tout
      FROM runs r LEFT JOIN (SELECT thread_id, MAX(role) AS role FROM work_order_members GROUP BY thread_id) wom ON r.thread_id = wom.thread_id
      GROUP BY kind ORDER BY cost DESC`);
        if (byKind.length > 1 || byKind[0]?.kind !== "independent") {
            add("### Cost by task kind");
            add();
            add("Delivery work phases, review phases and independent threads — what each kind of work costs, for right-sizing models per task.");
            add();
            add("| Task kind | Runs | In | Out | Cost |");
            add("| --- | --- | --- | --- | --- |");
            for (const k of byKind)
                add(`| ${k.kind} | ${k.n} | ${fmtTok(k.tin)} | ${fmtTok(k.tout)} | ${fmtUsd(k.cost)} |`);
            add();
        }
    }
    if (pricedRuns > 0) {
        add("### Cost breakdown by token kind");
        add();
        add("Prices come from the model catalog the coordinator shared; tiers apply per run like Pi's own billing.");
        add();
        add("| Model | In $ | Out $ | Cache read $ | Cache write $ | Computed | Recorded |");
        add("| --- | --- | --- | --- | --- | --- | --- |");
        for (const [model, c] of [...costByModel].sort((a, b) => b[1].recorded - a[1].recorded)) {
            const computed = c.input + c.output + c.cacheRead + c.cacheWrite;
            add(`| ${plain(model)} | ${fmtUsd(c.input)} | ${fmtUsd(c.output)} | ${fmtUsd(c.cacheRead)} | ${fmtUsd(c.cacheWrite)} | ${fmtUsd(computed)} | ${fmtUsd(c.recorded)} |`);
        }
        add();
        add(`Cache reads cost ${fmtUsd([...costByModel.values()].reduce((a, c) => a + c.cacheRead, 0))} instead of ${fmtUsd([...costByModel.values()].reduce((a, c) => a + c.cacheRead + c.saved, 0))} at full input price — **prompt caching saved about ${fmtUsd(savedTotal)}** across ${pricedRuns} priced runs.`);
        add();
        const divergent = [...costByModel].filter(([, c]) => Math.abs(c.input + c.output + c.cacheRead + c.cacheWrite - c.recorded) > Math.max(0.05, 0.05 * c.recorded));
        if (divergent.length)
            add(`*Computed uses the catalog's list prices; recorded is what Pi booked per run. Differences come from provider-reported pricing, discounts, 1-hour cache writes billed at 2× input, or older runs whose model was reconstructed from change events rather than recorded: ${divergent.map(([m]) => plain(m)).join(", ")}.*`);
        add();
    }
    else if (runs.length) {
        add("*Prices are not available yet (the coordinator shares its model catalog when a project opens), so only token counts are shown.*");
        add();
    }
    const misses = store.all(`SELECT r.id, r.thread_id, r.started_at, r.tokens_in, r.cache_read FROM runs r
    WHERE r.cache_read < 0.1 * r.tokens_in AND r.tokens_in > 1000
    AND EXISTS (SELECT 1 FROM runs r2 WHERE r2.thread_id = r.thread_id AND r2.started_at < r.started_at)
    ORDER BY r.tokens_in DESC LIMIT 10`);
    add("### Cache misses (repeat runs with under 10% cache read)");
    add();
    if (misses.length) {
        add("| Run | Thread | When | Uncached in | Cache read |");
        add("| --- | --- | --- | --- | --- |");
        for (const m of misses)
            add(`| ${m.id} | ${m.thread_id} | ${ts(m.started_at)} | ${fmtTok(m.tokens_in)} | ${fmtTok(m.cache_read)} |`);
    }
    else
        add("None — every repeat run reused its prompt cache.");
    add();
    // 2. Thread leaderboard
    add("## 2. Thread leaderboard");
    add();
    const changeCount = new Map();
    for (const c of changes)
        changeCount.set(c.thread_id, (changeCount.get(c.thread_id) ?? 0) + 1);
    add("| Thread | Title | Model | Runs | Wall | Active | In | Out | Cache read | Cache write | Cost | Reopened |");
    add("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    const byThread = new Map();
    for (const r of runs) {
        const m = r.effectiveModel ?? "Pi's default";
        const list = byThread.get(r.thread_id) ?? [];
        let agg = list.find((x) => x.m === m);
        if (!agg) {
            agg = { m, n: 0, tin: 0, tout: 0, cr: 0, cw: 0, cost: 0, active: 0 };
            list.push(agg);
        }
        agg.n++;
        agg.tin += r.tokens_in ?? 0;
        agg.tout += r.tokens_out ?? 0;
        agg.cr += r.cache_read ?? 0;
        agg.cw += r.cache_write ?? 0;
        agg.cost += r.cost_usd ?? 0;
        agg.active += (r.ended_at ?? r.started_at) - r.started_at;
        byThread.set(r.thread_id, list);
    }
    const reopened = new Map(store.all("SELECT thread_id, COUNT(*) n FROM events WHERE type = 'thread_reopened' GROUP BY thread_id").map((r) => [r.thread_id, r.n]));
    const rows = threads.map((t) => {
        const models = byThread.get(t.id) ?? [];
        const sum = (k) => models.reduce((a, r) => a + (r[k] ?? 0), 0);
        return { t, models, n: sum("n"), tin: sum("tin"), tout: sum("tout"), cr: sum("cr"), cw: sum("cw"), cost: sum("cost"), active: sum("active"),
            wall: (t.resolved_at ?? t.last_activity_at) - t.created_at, reopened: reopened.get(t.id) ?? 0 };
    }).sort((a, b) => b.cost - a.cost);
    const modelName = (m) => plain(m ?? project.default_model) || "Pi's default";
    for (const r of rows) {
        const multi = r.models.length > 1;
        add(`| ${r.t.id} | ${short(r.t.title, 48)} | ${multi ? `${r.models.length} models` : modelName(r.models[0]?.m ?? r.t.model)} | ${r.n} | ${fmtMs(r.wall)} | ${fmtMs(r.active)} | ${fmtTok(r.tin)} | ${fmtTok(r.tout)} | ${fmtTok(r.cr)} | ${fmtTok(r.cw)} | ${fmtUsd(r.cost)} | ${r.reopened || ""} |`);
        if (multi)
            for (const m of [...r.models].sort((a, b) => b.cost - a.cost))
                add(`| | ↳ ${modelName(m.m)} | ${m.n} | | | ${fmtTok(m.tin)} | ${fmtTok(m.tout)} | ${fmtTok(m.cr)} | ${fmtTok(m.cw)} | ${fmtUsd(m.cost)} | |`);
    }
    add();
    const rework = rows.filter((r) => r.reopened > 0);
    if (rework.length) {
        add(`**Rework:** ${rework.map((r) => `${r.t.id} (${r.reopened}×)`).join(", ")} were resolved and later reopened.`);
        add();
    }
    // 3. Model changes
    add("## 3. Model changes mid-project");
    add();
    add(`${changes.length} model/thinking changes across threads:`);
    add();
    if (changes.length) {
        add("| When | Thread | Change | Why |");
        add("| --- | --- | --- | --- |");
        for (const c of changes) {
            let p = {};
            try {
                p = JSON.parse(c.payload_json);
            }
            catch { }
            add(`| ${ts(c.created_at)} | ${c.thread_id} ${short(c.title, 40)} | ${plain(p.model)} (thinking: ${plain(p.thinkingLevel)}) | ${p.reason ? short(p.reason, 80) : "—"} |`);
        }
        add();
    }
    const reasons = threads.filter((t) => t.model_reason).map((t) => `- **${t.id}** ${short(t.title, 50)}: ${short(t.model_reason, 120)}`);
    if (reasons.length) {
        add("Coordinator's stated reasons (latest per thread):");
        add();
        add(...reasons);
        add();
    }
    if (changes.length && !changes.some((c) => { try {
        return JSON.parse(c.payload_json).reason;
    }
    catch {
        return false;
    } }))
        add("*Reasons were not recorded for these changes (older versions did not store them); new changes carry the coordinator's one-line reason.*");
    add();
    // 4. Reliability
    add("## 4. Reliability & failures");
    add();
    const failed = runs.filter((r) => r.status !== "settled");
    add(`- **Runs not settled:** ${failed.length} of ${runs.length} (${fmtUsd(failed.reduce((a, r) => a + (r.cost_usd ?? 0), 0))} spent on them)`);
    for (const f of failed.slice(0, 10))
        add(`  - ${f.id} (${f.thread_id}) ${f.status}: ${short(f.stop_reason, 110)}`);
    add();
    const jobs = store.all("SELECT status, COUNT(*) n FROM jobs GROUP BY status");
    add(`- **Jobs:** ${jobs.map((j) => `${j.n} ${j.status}`).join(", ") || "none"}`);
    const badJobs = store.all("SELECT id, thread_id, description, exit_code FROM jobs WHERE exit_code IS NOT NULL AND exit_code != 0 LIMIT 8");
    if (badJobs.length) {
        add("- **Non-zero job exits:**");
        for (const j of badJobs)
            add(`  - ${j.id} (${j.thread_id}) exit ${j.exit_code}: ${short(j.description, 80)}`);
    }
    const supUpdates = store.all("SELECT payload_json FROM events WHERE type = 'supervisor_update'");
    const updateProblems = supUpdates.filter((s) => { try {
        return JSON.parse(s.payload_json).problem;
    }
    catch {
        return false;
    } }).length;
    add(`- **Supervisor update handovers:** ${supUpdates.length} events${updateProblems ? `, ${updateProblems} with a problem` : ""}`);
    add();
    // 5. Collaboration
    add("## 5. Collaboration & coordination");
    add();
    const origins = store.all("SELECT origin, COUNT(*) n FROM deliveries GROUP BY origin ORDER BY n DESC");
    add("**Deliveries by origin:** " + (origins.map((o) => `${o.origin} ${o.n}`).join(" · ") || "none"));
    const modes = store.all("SELECT delivery_mode, COUNT(*) n FROM deliveries GROUP BY delivery_mode");
    add("**Delivery mode:** " + (modes.map((o) => `${o.delivery_mode} ${o.n}`).join(" · ") || "none"));
    add();
    const peers = store.all("SELECT from_thread_id f, to_thread_id t, COUNT(*) n FROM peer_messages GROUP BY f, t ORDER BY n DESC LIMIT 10");
    if (peers.length) {
        add("**Busiest peer links:**");
        add();
        add("| From | To | Messages |");
        add("| --- | --- | --- |");
        for (const p of peers)
            add(`| ${p.f} | ${p.t} | ${p.n} |`);
        add();
    }
    const decs = store.all("SELECT kind, created_at, answered_at, question FROM decisions WHERE answered_at IS NOT NULL");
    if (decs.length) {
        const byKind = new Map();
        for (const d of decs) {
            const list = byKind.get(d.kind) ?? [];
            list.push(d.answered_at - d.created_at);
            byKind.set(d.kind, list);
        }
        add("**Decisions (questions & permissions put to you):**");
        add();
        add("| Kind | Count | Median response | Mean response |");
        add("| --- | --- | --- | --- |");
        for (const [kind, times] of byKind) {
            const sorted = [...times].sort((a, b) => a - b);
            add(`| ${kind} | ${times.length} | ${fmtMs(sorted[Math.floor(sorted.length / 2)])} | ${fmtMs(times.reduce((a, b) => a + b, 0) / times.length)} |`);
        }
        add();
        const slowest = [...decs].sort((a, b) => (b.answered_at - b.created_at) - (a.answered_at - a.created_at)).slice(0, 5);
        add("**Slowest answers (you were the bottleneck):**");
        for (const d of slowest)
            add(`- ${fmtMs(d.answered_at - d.created_at)} — ${d.kind}: ${short(d.question, 100)}`);
        add();
    }
    // 6. Wall-clock time
    add("## 6. Where the wall-clock time went");
    add();
    const stateEvents = store.all("SELECT thread_id, created_at, payload_json FROM events WHERE type = 'thread_state_changed' ORDER BY created_at");
    const perThreadStates = new Map();
    for (const e of stateEvents) {
        let p = {};
        try {
            p = JSON.parse(e.payload_json);
        }
        catch { }
        const list = perThreadStates.get(e.thread_id) ?? [];
        list.push({ at: e.created_at, state: p.state });
        perThreadStates.set(e.thread_id, list);
    }
    const stateTotals = new Map();
    for (const t of threads) {
        const end = t.resolved_at ?? t.last_activity_at;
        let prev = t.created_at, prevState = "queued";
        for (const e of perThreadStates.get(t.id) ?? []) {
            stateTotals.set(prevState, (stateTotals.get(prevState) ?? 0) + (e.at - prev));
            prev = e.at;
            prevState = e.state;
        }
        stateTotals.set(prevState, (stateTotals.get(prevState) ?? 0) + (end - prev));
    }
    const grand = [...stateTotals.values()].reduce((a, b) => a + b, 0);
    add("| State | Total time | Share |");
    add("| --- | --- | --- |");
    for (const [s, v] of [...stateTotals].sort((a, b) => b[1] - a[1]))
        add(`| ${s} | ${fmtMs(v)} | ${pct(v, grand)} |`);
    add();
    let maxParallel = 0, cur = 0;
    const points = runs.flatMap((r) => [[r.started_at, 1], [r.ended_at ?? r.started_at, -1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    for (const [, d] of points) {
        cur += d;
        maxParallel = Math.max(maxParallel, cur);
    }
    add(`**Peak parallel workers:** ${maxParallel} (limit: ${project.max_concurrent_workers})`);
    add();
    // 7. Output
    add("## 7. Output produced");
    add();
    const arts = store.get("SELECT COUNT(DISTINCT id) n, COUNT(*) versions, COALESCE(SUM(size_bytes),0) bytes FROM artifacts");
    const updates = store.get("SELECT COUNT(*) n FROM worker_updates");
    const mem = store.get("SELECT COUNT(*) n FROM events WHERE type = 'memory_updated'");
    const chats = store.get("SELECT COUNT(*) n FROM chat_messages");
    add(`- **Artifacts:** ${arts.n} (${arts.versions} versions, ${(arts.bytes / 1e6).toFixed(1)} MB)`);
    add(`- **Worker reports posted:** ${updates.n}`);
    add(`- **Memory note updates:** ${mem.n}`);
    add(`- **Chat messages:** ${chats.n} (you + coordinator)`);
    add();
    // 8. Milestones
    add("## 8. Milestone timeline");
    add();
    const milestones = store.all(`SELECT created_at, thread_id, type, payload_json FROM events
    WHERE type IN ('thread_created','thread_resolved','thread_reopened','supervisor_update','worktree_ready','worktree_finished','artifact_published')
    ORDER BY created_at`);
    for (const m of milestones) {
        let p = {};
        try {
            p = JSON.parse(m.payload_json);
        }
        catch { }
        const what = m.type === "thread_created" ? `▶ started **${m.thread_id}** ${short(p.title, 60)}`
            : m.type === "thread_resolved" ? `✔ resolved **${m.thread_id}** ${short(p.title, 60)}`
                : m.type === "thread_reopened" ? `↺ reopened **${m.thread_id}**`
                    : m.type === "supervisor_update" ? `⟳ supervisor update${p.problem ? ` (problem: ${short(p.problem, 60)})` : ""}`
                        : m.type === "worktree_ready" ? `⑂ worktree ready ${m.thread_id ?? ""}`
                            : m.type === "worktree_finished" ? `⑂ worktree finished ${m.thread_id ?? ""}`
                                : `★ artifact ${short(p.title ?? p.id, 50)}`;
        add(`- ${ts(m.created_at)} ${what}`);
    }
    add();
    // 9. Tool activity
    add("## 9. Tool activity");
    add();
    const toolCalls = store.all(`SELECT e.thread_id, e.created_at, json_extract(e.payload_json,'$.tool') AS tool, json_extract(e.payload_json,'$.ok') AS ok,
    json_extract(e.payload_json,'$.durationMs') AS ms, json_extract(e.payload_json,'$.errorKind') AS errorKind,
    json_extract(e.payload_json,'$.cmdHash') AS cmdHash, r.model AS runModel
    FROM events e LEFT JOIN runs r ON e.run_id = r.id WHERE e.type = 'tool_call'`);
    const toolFailed = toolCalls.filter((c) => !c.ok).length;
    let repeatedHoles = 0;
    let topFailureClass = "";
    if (!toolCalls.length) {
        add("No tool calls recorded yet. Records appear for threads that ran with this version or later; earlier runs have none.");
        add();
    }
    else {
        add(`${toolCalls.length} tool calls, ${toolFailed} failed (${pct(toolFailed, toolCalls.length)}). Names, durations and outcomes only — arguments are never recorded.`);
        add();
        add("| Tool | Calls | Failed | Failure rate | Total time |");
        add("| --- | --- | --- | --- | --- |");
        const byTool = new Map();
        for (const c of toolCalls) {
            const key = plain(c.tool) || "?";
            const agg = byTool.get(key) ?? { n: 0, failed: 0, ms: 0 };
            agg.n++;
            if (!c.ok)
                agg.failed++;
            agg.ms += c.ms ?? 0;
            byTool.set(key, agg);
        }
        for (const [tool, a] of [...byTool].sort((a, b) => b[1].failed - a[1].failed || b[1].n - a[1].n))
            add(`| ${tool} | ${a.n} | ${a.failed} | ${pct(a.failed, a.n)} | ${fmtMs(a.ms)} |`);
        add();
        add("| Thread | Calls | Failed | Failure rate |");
        add("| --- | --- | --- | --- |");
        const byThread = new Map();
        for (const c of toolCalls) {
            const agg = byThread.get(c.thread_id) ?? { n: 0, failed: 0 };
            agg.n++;
            if (!c.ok)
                agg.failed++;
            byThread.set(c.thread_id, agg);
        }
        for (const [id, a] of [...byThread].sort((a, b) => b[1].failed - a[1].failed || b[1].n - a[1].n)) {
            const t = threadById.get(id);
            add(`| ${id}${t ? ` ${short(t.title, 40)}` : ""} | ${a.n} | ${a.failed} | ${pct(a.failed, a.n)} |`);
        }
        add();
        if (toolFailed) {
            add("### Failure classes");
            add();
            add("Judged from the result text when the call was recorded; the text itself is never stored, so these are heuristics, not guarantees.");
            add();
            add("| Class | Failures | Share of failures |");
            add("| --- | --- | --- |");
            const labels = { classifier_block: "classifier block", permission_deny: "permission deny", command_error: "command error", tool_error: "tool/usage error" };
            const byKind = new Map();
            for (const c of toolCalls)
                if (!c.ok) {
                    const kind = typeof c.errorKind === "string" ? c.errorKind : "tool_error";
                    byKind.set(kind, (byKind.get(kind) ?? 0) + 1);
                }
            for (const [kind, n] of [...byKind].sort((a, b) => b[1] - a[1])) {
                add(`| ${labels[kind] ?? plain(kind)} | ${n} | ${pct(n, toolFailed)} |`);
                if (!topFailureClass)
                    topFailureClass = labels[kind] ?? String(kind);
            }
            add();
        }
        add("### Failures by tool × model");
        add();
        add("The model is the one recorded on the run that made the call; calls from runs without a recorded model are grouped as *not recorded*.");
        add();
        add("| Tool | Model | Calls | Failed | Failure rate |");
        add("| --- | --- | --- | --- | --- |");
        const byToolModel = new Map();
        for (const c of toolCalls) {
            const tool = plain(c.tool) || "?", model = typeof c.runModel === "string" && c.runModel ? plain(c.runModel) : "not recorded";
            const key = `${tool}${model}`;
            const agg = byToolModel.get(key) ?? { tool, model, n: 0, failed: 0 };
            agg.n++;
            if (!c.ok)
                agg.failed++;
            byToolModel.set(key, agg);
        }
        const toolModelRows = [...byToolModel.values()].sort((a, b) => b.failed - a.failed || b.n - a.n);
        for (const r of toolModelRows.slice(0, 15))
            add(`| ${r.tool} | ${r.model} | ${r.n} | ${r.failed} | ${pct(r.failed, r.n)} |`);
        if (toolModelRows.length > 15)
            add(`| … | ${toolModelRows.length - 15} more rows | | | |`);
        add();
        // Rabbit holes: the same shell command failing again and again. Only a fingerprint of the command is
        // stored, so the report cannot show the command itself — the thread's log (l in its tab) can.
        const holes = new Map();
        for (const c of toolCalls) {
            if (c.ok || typeof c.cmdHash !== "string" || !c.cmdHash)
                continue;
            const key = `${c.thread_id}:${c.cmdHash}`;
            const hole = holes.get(key) ?? { thread: c.thread_id, tool: plain(c.tool) || "?", hash: c.cmdHash, n: 0 };
            hole.n++;
            holes.set(key, hole);
        }
        const repeated = [...holes.values()].filter((h) => h.n >= 3).sort((a, b) => b.n - a.n);
        repeatedHoles = repeated.length;
        if (repeated.length) {
            add("### Repeated failing commands (rabbit holes)");
            add();
            add("The same shell command failed three or more times in one thread. Only a fingerprint of the command is stored, never the command itself; open the thread's log (l in its tab) to see it.");
            add();
            add("| Thread | Tool | Times failed | Fingerprint |");
            add("| --- | --- | --- | --- |");
            for (const h of repeated.slice(0, 10)) {
                const t = threadById.get(h.thread);
                add(`| ${h.thread}${t ? ` ${short(t.title, 30)}` : ""} | ${h.tool} | ${h.n} | \`${h.hash.slice(0, 8)}\` |`);
            }
            add();
        }
        add("### Failure rate by model × task kind");
        add();
        add("Task kind is the thread's delivery role (work phase, review phase) or *independent* for plain threads — the confound to control for when comparing models.");
        add();
        const roleOf = new Map();
        for (const m of store.all("SELECT thread_id, role FROM work_order_members"))
            roleOf.set(m.thread_id, m.role === "reviewer" ? "review" : "work");
        add("| Model | Task kind | Calls | Failed | Failure rate |");
        add("| --- | --- | --- | --- | --- |");
        const byModelKind = new Map();
        for (const c of toolCalls) {
            const model = typeof c.runModel === "string" && c.runModel ? plain(c.runModel) : "not recorded";
            const kind = roleOf.get(c.thread_id) ?? "independent";
            const key = `${model}${kind}`;
            const agg = byModelKind.get(key) ?? { model, kind, n: 0, failed: 0 };
            agg.n++;
            if (!c.ok)
                agg.failed++;
            byModelKind.set(key, agg);
        }
        for (const r of [...byModelKind.values()].sort((a, b) => a.model.localeCompare(b.model) || a.kind.localeCompare(b.kind)))
            add(`| ${r.model} | ${r.kind} | ${r.n} | ${r.failed} | ${pct(r.failed, r.n)} |`);
        add();
        add("### Failure rate by model × task kind over time");
        add();
        add("Grouped by the week (starting Monday) the call was made, so models can be compared within the same kind of work as the project evolves.");
        add();
        add("| Week of | Model | Task kind | Calls | Failed | Failure rate |");
        add("| --- | --- | --- | --- | --- | --- |");
        const weekOf = (at) => {
            const d = new Date(at);
            const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7));
            return `${monday.getFullYear()}-${String(monday.getMonth() + 1).padStart(2, "0")}-${String(monday.getDate()).padStart(2, "0")}`;
        };
        const byWeek = new Map();
        for (const c of toolCalls) {
            const week = weekOf(Number(c.created_at) || Date.now());
            const model = typeof c.runModel === "string" && c.runModel ? plain(c.runModel) : "not recorded";
            const kind = roleOf.get(c.thread_id) ?? "independent";
            const key = `${week}${model}${kind}`;
            const agg = byWeek.get(key) ?? { week, model, kind, n: 0, failed: 0 };
            agg.n++;
            if (!c.ok)
                agg.failed++;
            byWeek.set(key, agg);
        }
        const weeks = [...new Set([...byWeek.values()].map((r) => r.week))].sort().slice(-12);
        for (const r of [...byWeek.values()].filter((r) => weeks.includes(r.week)).sort((a, b) => a.week.localeCompare(b.week) || a.model.localeCompare(b.model) || a.kind.localeCompare(b.kind)))
            add(`| ${r.week} | ${r.model} | ${r.kind} | ${r.n} | ${r.failed} | ${pct(r.failed, r.n)} |`);
        add();
    }
    // Executive summary, spliced in right after the header.
    const resolved = threads.filter((t) => t.state === "resolved").length;
    const running = stateTotals.get("running") ?? 0;
    const queued = stateTotals.get("queued") ?? 0;
    const waiting = stateTotals.get("waiting_user") ?? 0;
    const topModel = perModel[0];
    const topThread = rows[0];
    const questionTimes = decs.filter((d) => d.kind === "question").map((d) => d.answered_at - d.created_at).sort((a, b) => a - b);
    const permissionTimes = decs.filter((d) => d.kind === "permission").map((d) => d.answered_at - d.created_at).sort((a, b) => a - b);
    const median = (xs) => xs.length ? fmtMs(xs[Math.floor(xs.length / 2)]) : null;
    const bottleneck = grand > 0
        ? queued >= running && queued >= waiting ? `scheduler-bound: ${pct(queued, grand)} of thread wall-clock sat queued and only ${pct(running, grand)} ran (peak ${maxParallel} of ${project.max_concurrent_workers} workers)`
            : waiting >= running ? `you were the bottleneck: ${pct(waiting, grand)} of thread wall-clock waited for you`
                : `model-bound: ${pct(running, grand)} of thread wall-clock was spent running`
        : null;
    const exec = ["## Executive summary", ""];
    exec.push(`- **Scale:** ${threads.length} threads (${resolved} resolved) · ${totals.runs} runs · ${span.first ? fmtMs(span.last - span.first) : "—"} · **${fmtUsd(totals.cost)}** total${resolved ? ` (${fmtUsd(totals.cost / resolved)} per resolved thread)` : ""}.`);
    exec.push(`- **Prompt caching:** ${pct(totals.cr, totals.tin + totals.cr)} hit ratio (${fmtTok(totals.cr)} cache reads vs ${fmtTok(totals.tin)} uncached input)${misses.length ? `, ${misses.length} cache-miss runs` : ", no cache-miss runs"}${pricedRuns ? ` — saved about **${fmtUsd(savedTotal)}** vs full-price input` : ""}.`);
    if (topModel)
        exec.push(`- **Cost is model-dependent:** costliest model ${plain(topModel.model)} at ${fmtUsd(topModel.cost)} over ${topModel.n} runs (${fmtUsd(topModel.cost / topModel.n)}/run)${topThread && topThread.cost > 0 ? `; costliest thread ${topThread.t.id} alone cost ${fmtUsd(topThread.cost)}` : ""}.`);
    if (bottleneck)
        exec.push(`- **Bottleneck:** ${bottleneck}.`);
    if (questionTimes.length || permissionTimes.length)
        exec.push(`- **Your answer times:** questions median ${median(questionTimes) ?? "—"}${permissionTimes.length ? `, permissions median ${median(permissionTimes)}` : ""}.`);
    if (rework.length)
        exec.push(`- **Rework:** ${rework.map((r) => `${r.t.id}${r.reopened > 1 ? ` (${r.reopened}×)` : ""}`).join(", ")} resolved and later reopened.`);
    if (failed.length)
        exec.push(`- **Failures:** ${failed.length} runs not settled (${fmtUsd(failed.reduce((a, r) => a + (r.cost_usd ?? 0), 0))}), mostly external — see section 4.`);
    if (toolCalls.length)
        exec.push(`- **Tool activity:** ${toolCalls.length} tool calls, ${toolFailed} failed (${pct(toolFailed, toolCalls.length)})${topFailureClass ? `, mostly ${topFailureClass}` : ""} — see section 9.`);
    if (repeatedHoles)
        exec.push(`- **Rabbit holes:** ${repeatedHoles} shell command${repeatedHoles === 1 ? "" : "s"} failed 3+ times in one thread — see section 9.`);
    exec.push("");
    L.splice(summaryAt, 0, ...exec);
    // Headline summary for the chat card
    const summary = [
        `${threads.length} threads · ${totals.runs} runs · ${span.first ? fmtMs(span.last - span.first) : "—"} · ${fmtUsd(totals.cost)} total`,
        `Tokens: ${fmtTok(totals.tin)} in + ${fmtTok(totals.tout)} out, cache hit ${pct(totals.cr, totals.tin + totals.cr)}${misses.length ? `, ${misses.length} cache-miss runs` : ""}${pricedRuns ? `, caching saved ~${fmtUsd(savedTotal)}` : ""}`,
        topModel ? `Costliest model: ${plain(topModel.model)} (${fmtUsd(topModel.cost)} over ${topModel.n} runs)` : "No runs yet",
        grand > 0 ? `Wall-clock: ${pct(queued, grand)} queued · ${pct(running, grand)} running · ${pct(waiting, grand)} waiting for you` : "",
        questionTimes.length ? `Your median answer time on questions: ${median(questionTimes)}` : "",
        failed.length ? `${failed.length} runs failed or were interrupted` : "No failed runs",
        toolCalls.length ? `Tools: ${toolCalls.length} calls, ${toolFailed} failed (${pct(toolFailed, toolCalls.length)})` : "",
        rework.length ? `Rework: ${rework.map((r) => r.t.id).join(", ")} reopened` : "",
    ].filter(Boolean);
    return { markdown: L.join("\n"), summary };
}
