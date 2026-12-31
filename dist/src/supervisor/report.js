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
/** Builds the /project report from the ledger alone: no transcript parsing, so it stays cheap and crash-safe. */
export function buildReport(store) {
    const project = store.get("SELECT * FROM projects WHERE id = ?", store.projectId);
    const threads = store.all("SELECT * FROM threads ORDER BY created_at");
    const runs = store.all("SELECT * FROM runs ORDER BY started_at");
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
    add(`| Total cost | ${fmtUsd(totals.cost)} |`);
    add(`| Channel actions (worker tool calls) | ${totals.actions} |`);
    add();
    add("### Per model");
    add();
    add("| Model | Runs | In | Out | Cache read | Hit % | Cost |");
    add("| --- | --- | --- | --- | --- | --- | --- |");
    const perModel = store.all(`SELECT COALESCE(t.model, p.default_model) model, COUNT(*) n, SUM(r.tokens_in) tin, SUM(r.tokens_out) tout,
    SUM(r.cache_read) cr, SUM(r.cost_usd) cost FROM runs r JOIN threads t ON r.thread_id = t.id, projects p WHERE p.id = ?
    GROUP BY model ORDER BY cost DESC`, store.projectId);
    for (const r of perModel)
        add(`| ${plain(r.model)} | ${r.n} | ${fmtTok(r.tin)} | ${fmtTok(r.tout)} | ${fmtTok(r.cr)} | ${pct(r.cr, r.tin + r.cr)} | ${fmtUsd(r.cost)} |`);
    add();
    const misses = store.all(`SELECT r.id, r.thread_id, r.started_at, r.tokens_in, r.cache_read FROM runs r
    WHERE r.cache_read < 0.1 * r.tokens_in AND r.tokens_in > 1000
    AND EXISTS (SELECT 1 FROM runs r2 WHERE r2.thread_id = r.thread_id AND r2.started_at < r.started_at)
    ORDER BY r.tokens_in DESC LIMIT 10`);
    add(`### Cache misses (repeat runs with under 10% cache read)`);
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
    const changes = store.all("SELECT e.created_at, e.thread_id, e.payload_json, t.title FROM events e JOIN threads t ON e.thread_id = t.id WHERE e.type = 'thread_model_changed' ORDER BY e.created_at");
    const changeCount = new Map();
    for (const c of changes)
        changeCount.set(c.thread_id, (changeCount.get(c.thread_id) ?? 0) + 1);
    add("| Thread | Title | Model(s) | Runs | Wall | Active | Tokens (in+out) | Cache hit | Cost | Reopened |");
    add("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    const perThread = store.all(`SELECT r.thread_id, COUNT(*) n, SUM(r.tokens_in) tin, SUM(r.tokens_out) tout, SUM(r.cache_read) cr,
    SUM(r.cost_usd) cost, SUM(COALESCE(r.ended_at, r.started_at) - r.started_at) active FROM runs r GROUP BY r.thread_id`);
    const byThread = new Map(perThread.map((r) => [r.thread_id, r]));
    const reopened = new Map(store.all("SELECT thread_id, COUNT(*) n FROM events WHERE type = 'thread_reopened' GROUP BY thread_id").map((r) => [r.thread_id, r.n]));
    const rows = threads.map((t) => {
        const r = byThread.get(t.id);
        return { t, r, wall: (t.resolved_at ?? t.last_activity_at) - t.created_at, reopened: reopened.get(t.id) ?? 0 };
    }).sort((a, b) => (b.r?.cost ?? 0) - (a.r?.cost ?? 0));
    for (const { t, r, wall, reopened: re } of rows) {
        const changed = changeCount.get(t.id) ?? 0;
        const model = changed ? `${changed + 1} models` : short(t.model ?? project.default_model, 28) || "—";
        add(`| ${t.id} | ${short(t.title, 48)} | ${model} | ${r?.n ?? 0} | ${fmtMs(wall)} | ${fmtMs(r?.active)} | ${fmtTok((r?.tin ?? 0) + (r?.tout ?? 0))} | ${r ? pct(r.cr, r.tin + r.cr) : "—"} | ${fmtUsd(r?.cost)} | ${re || ""} |`);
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
        add("| When | Thread | Change |");
        add("| --- | --- | --- |");
        for (const c of changes) {
            let p = {};
            try {
                p = JSON.parse(c.payload_json);
            }
            catch { }
            add(`| ${ts(c.created_at)} | ${c.thread_id} ${short(c.title, 40)} | ${plain(p.model)} (thinking: ${plain(p.thinkingLevel)}) |`);
        }
        add();
    }
    const reasons = threads.filter((t) => t.model_reason).map((t) => `- **${t.id}** ${short(t.title, 50)}: ${short(t.model_reason, 120)}`);
    if (reasons.length) {
        add("Coordinator's stated reasons:");
        add();
        add(...reasons);
        add();
    }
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
    // Headline summary for the chat card
    const running = stateTotals.get("running") ?? 0;
    const queued = stateTotals.get("queued") ?? 0;
    const waiting = stateTotals.get("waiting_user") ?? 0;
    const topModel = perModel[0];
    const questionTimes = decs.filter((d) => d.kind === "question").map((d) => d.answered_at - d.created_at).sort((a, b) => a - b);
    const summary = [
        `${threads.length} threads · ${totals.runs} runs · ${span.first ? fmtMs(span.last - span.first) : "—"} · ${fmtUsd(totals.cost)} total`,
        `Tokens: ${fmtTok(totals.tin)} in + ${fmtTok(totals.tout)} out, cache hit ${pct(totals.cr, totals.tin + totals.cr)}${misses.length ? `, ${misses.length} cache-miss runs` : ""}`,
        topModel ? `Costliest model: ${plain(topModel.model)} (${fmtUsd(topModel.cost)} over ${topModel.n} runs)` : "No runs yet",
        grand > 0 ? `Wall-clock: ${pct(queued, grand)} queued · ${pct(running, grand)} running · ${pct(waiting, grand)} waiting for you` : "",
        questionTimes.length ? `Your median answer time on questions: ${fmtMs(questionTimes[Math.floor(questionTimes.length / 2)])}` : "",
        failed.length ? `${failed.length} runs failed or were interrupted` : "No failed runs",
        rework.length ? `Rework: ${rework.map((r) => r.t.id).join(", ")} reopened` : "",
    ].filter(Boolean);
    return { markdown: L.join("\n"), summary };
}
