import { createHash } from "node:crypto";
import { chmodSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  type ArtifactView, type DecisionView, type DeliveryView, type DurableEvent, type JobView, type ProjectProgress,
  type ProjectView, type ProgressItem, type ProgressStatus, type ThreadState, type ThreadView, type WakeView, WireError,
} from "../protocol/wire.js";
import { PRAGMAS } from "./index-db.js";
import { migrate } from "./schema.js";

type Row = Record<string, any>;
const PAD: Record<string, number> = { T: 2, M: 3, D: 2, DLV: 4, DEC: 3, J: 3, A: 3, R: 4, U: 4, P: 4 };

/** Transactional access to one project's ledger. All writes go through tx(), which publishes events after COMMIT. */
export class Store {
  readonly db: DatabaseSync;
  onEvents?: (events: DurableEvent[]) => void;
  private depth = 0;
  private events: DurableEvent[] = [];
  private callbacks: (() => void)[] = [];
  private statements = new Map<string, ReturnType<DatabaseSync["prepare"]>>();

  constructor(file: string, readonly projectId: string) {
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db.exec(PRAGMAS);
    migrate(this.db);
  }
  close(): void { this.statements.clear(); this.db.close(); }

  private prepare(sql: string) {
    let statement = this.statements.get(sql);
    if (!statement) this.statements.set(sql, statement = this.db.prepare(sql));
    return statement;
  }
  all<T = Row>(sql: string, ...args: SQLInputValue[]): T[] { return this.prepare(sql).all(...args) as T[]; }
  get<T = Row>(sql: string, ...args: SQLInputValue[]): T | undefined { return this.prepare(sql).get(...args) as T | undefined; }
  run(sql: string, ...args: SQLInputValue[]): number { return Number(this.prepare(sql).run(...args).changes); }

  tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.depth++;
    let result: T;
    try {
      result = fn();
      this.db.exec("COMMIT");
    } catch (error) {
      this.events = [];
      this.callbacks = [];
      this.db.exec("ROLLBACK");
      throw error;
    } finally { this.depth--; }
    const events = this.events, callbacks = this.callbacks;
    this.events = [];
    this.callbacks = [];
    if (events.length) this.onEvents?.(events);
    for (const callback of callbacks) callback();
    return result;
  }
  /** Runs after the surrounding transaction commits; never runs if it rolls back. */
  after(fn: () => void): void { if (this.depth) this.callbacks.push(fn); else fn(); }

  /** Replays the stored response for a repeated request, or runs it and stores the response, in one transaction. */
  idempotent<T>(reqId: string, op: string, body: unknown, fn: () => T): T {
    const hash = createHash("sha256").update(JSON.stringify([op, body])).digest("hex");
    return this.tx(() => {
      const seen = this.get("SELECT body_hash, response_json FROM request_idempotency WHERE request_id = ?", reqId);
      if (seen) {
        if (seen.body_hash !== hash) throw new WireError("IDEMPOTENCY_CONFLICT", `Request ${reqId} was already used with different content`);
        return JSON.parse(seen.response_json) as T;
      }
      const response = fn();
      this.run("INSERT INTO request_idempotency VALUES (?,?,?,?,?)", reqId, op, hash, JSON.stringify(response ?? null), Date.now());
      return response;
    });
  }

  emit(type: string, threadId: string | null, payload: Row = {}, runId: string | null = null): void {
    const at = Date.now();
    const result = this.prepare("INSERT INTO events (project_id,thread_id,run_id,type,payload_json,created_at) VALUES (?,?,?,?,?,?)")
      .run(this.projectId, threadId, runId, type, JSON.stringify(payload), at);
    this.events.push({ type, seq: Number(result.lastInsertRowid), threadId, runId, at, payload });
  }
  seq(): number { return Number(this.get("SELECT COALESCE(MAX(seq),0) AS n FROM events")!.n); }
  /** Everything of these types, however long ago: a project can work for days while it is closed in Pi. */
  eventsAfter(seq: number, types: string[]): DurableEvent[] {
    return this.all(`SELECT * FROM events WHERE seq > ? AND type IN (${types.map(() => "?").join(",")}) ORDER BY seq`, seq, ...types).map((r) => ({
      type: r.type, seq: r.seq, threadId: r.thread_id, runId: r.run_id, at: r.created_at, payload: JSON.parse(r.payload_json),
    }));
  }

  nextId(prefix: string): string {
    this.run("INSERT INTO counters (name,value) VALUES (?,1) ON CONFLICT(name) DO UPDATE SET value = value + 1", prefix);
    const value = this.get("SELECT value FROM counters WHERE name = ?", prefix)!.value;
    return prefix + String(value).padStart(PAD[prefix] ?? 3, "0");
  }
  state(key: string): string | undefined { return this.get("SELECT value FROM project_state WHERE key = ?", key)?.value; }
  setState(key: string, value: string): void {
    this.run("INSERT INTO project_state VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }

  // Project ---------------------------------------------------------------------------------------------------------
  createProject(p: { name: string; goal?: string; workspaceRoot: string; sessionFile: string | null; model: string | null; thinking: string }): void {
    const now = Date.now();
    this.run(`INSERT INTO projects (id,name,goal,workspace_root,coordinator_session_file,default_model,default_thinking,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`, this.projectId, p.name, p.goal ?? "", p.workspaceRoot, p.sessionFile, p.model, p.thinking, now, now);
  }
  projectRow(): Row {
    const row = this.get("SELECT * FROM projects WHERE id = ?", this.projectId);
    if (!row) throw new WireError("NOT_FOUND", `Project ${this.projectId} has no record`);
    return row;
  }
  project(dir: string): ProjectView {
    const p = this.projectRow();
    return {
      id: p.id, name: p.name, goal: p.goal, workspaceRoot: p.workspace_root, allowedRoots: JSON.parse(p.allowed_roots_json),
      defaultModel: p.default_model, defaultThinking: p.default_thinking, maxConcurrentWorkers: p.max_concurrent_workers, dir,
    };
  }

  // Threads ---------------------------------------------------------------------------------------------------------
  threadRow(id: string): Row | undefined { return this.get("SELECT * FROM threads WHERE id = ?", id); }
  /** Accepts T1, t01 and T01 alike. */
  requireThread(id: unknown): Row {
    const match = /^t0*(\d+)$/i.exec(String(id ?? "").trim());
    const row = match && this.threadRow("T" + match[1]!.padStart(2, "0"));
    if (!row) throw new WireError("NOT_FOUND", `No thread ${String(id)} in this project`);
    return row;
  }
  setThreadState(id: string, state: ThreadState, extra: { error?: string | null; reportDelivered?: boolean } = {}): void {
    const row = this.threadRow(id)!;
    if (row.state === state && extra.error === undefined) return;
    const now = Date.now();
    this.run("UPDATE threads SET state=?, rev=rev+1, last_error=?, last_activity_at=?, resolved_at=? WHERE id=?",
      state, extra.error === undefined ? (["failed", "interrupted"].includes(state) ? row.last_error : null) : extra.error,
      now, state === "resolved" ? now : null, id);
    // State changes make an earlier wake stale; a fresh idle finish with a delivered report records its own.
    this.clearWake(id);
    const member = !!this.get("SELECT 1 AS x FROM work_order_members WHERE thread_id=? LIMIT 1", id);
    const wakeAt = state === "idle" && extra.reportDelivered === true && !member ? now : null;
    if (wakeAt !== null) this.recordWake(id, row.title, "finished", null, wakeAt);
    this.emit("thread_state_changed", id, { state, from: row.state, title: row.title, error: extra.error ?? null, reportDelivered: extra.reportDelivered === true, wakeAt });
  }
  pendingWakes(): WakeView[] {
    try {
      const parsed = JSON.parse(this.state("pending_wakes") ?? "[]");
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  }
  private saveWakes(list: WakeView[]): void { this.setState("pending_wakes", JSON.stringify(list)); }
  /** The coordinator's top-level progress list. Stored as a small JSON value in project_state, so it survives restarts. */
  progress(): ProjectProgress {
    let parsed: any;
    try { parsed = JSON.parse(this.state("progress") ?? "null"); } catch { parsed = null; }
    const statuses: ProgressStatus[] = ["done", "in_progress", "pending"];
    const items: ProgressItem[] = (Array.isArray(parsed?.items) ? parsed.items : []).flatMap((item: any) =>
      item && typeof item.text === "string" && item.text.trim() && statuses.includes(item.status)
        ? [{ status: item.status as ProgressStatus, text: String(item.text), threadId: typeof item.threadId === "string" && item.threadId ? item.threadId : null }]
        : []);
    const updatedAt = typeof parsed?.updatedAt === "number" && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : null;
    return { items, updatedAt };
  }
  setProgress(items: ProgressItem[]): ProjectProgress {
    const progress: ProjectProgress = { items, updatedAt: Date.now() };
    this.setState("progress", JSON.stringify(progress));
    return progress;
  }
  recordWake(threadId: string, title: string, kind: WakeView["kind"], summary: string | null, at = Date.now()): void {
    const list = this.pendingWakes().filter((w) => w.threadId !== threadId);
    list.push({ threadId, title, kind, summary, at });
    this.saveWakes(list);
  }
  clearWake(threadId: string): void {
    const list = this.pendingWakes();
    const rest = list.filter((w) => w.threadId !== threadId);
    if (rest.length !== list.length) this.saveWakes(rest);
  }
  clearWakes(items: { threadId: string; at: number | null }[]): void {
    const list = this.pendingWakes();
    const rest = list.filter((wake) => !items.some((item) => item.threadId === wake.threadId && (item.at === null || item.at === wake.at)));
    if (rest.length !== list.length) this.saveWakes(rest);
  }
  private worktree(json: string | null): ThreadView["worktree"] {
    if (!json) return null;
    const { branch, target, path, repo, status } = JSON.parse(json);
    return { branch, target, path, repo, status };
  }
  threads(id?: string): ThreadView[] {
    const rows = id ? this.all("SELECT * FROM threads WHERE id = ?", id) : this.all("SELECT * FROM threads ORDER BY id");
    const deps = this.all("SELECT * FROM thread_dependencies");
    const jobs = new Map(this.all("SELECT thread_id, COUNT(*) AS n FROM jobs WHERE status='running' GROUP BY thread_id").map((r) => [r.thread_id, r.n]));
    const cost = new Map(this.all("SELECT thread_id, SUM(cost_usd) AS n, MAX(CASE WHEN status IN ('starting','running') THEN started_at END) AS s FROM runs GROUP BY thread_id").map((r) => [r.thread_id, r]));
    const reports = new Map(this.all(`SELECT thread_id, body FROM worker_updates WHERE notified_chat=1 AND id=(
      SELECT id FROM worker_updates w2 WHERE w2.thread_id=worker_updates.thread_id AND w2.notified_chat=1
      ORDER BY w2.created_at DESC, w2.id DESC LIMIT 1)`).map((r) => [r.thread_id, String(r.body).length > 1200 ? `${String(r.body).slice(0, 1199)}…` : String(r.body)]));
    return rows.map((r) => ({
      id: r.id, title: r.title, brief: r.brief, state: r.state, rev: r.rev, cwd: r.cwd, model: r.model,
      thinkingLevel: r.thinking_level, modelReason: r.model_reason ?? null, checklist: r.checklist_json ? JSON.parse(r.checklist_json) : null,
      liveSubtitle: r.live_subtitle, summary: r.summary, lastError: r.last_error, lastActivityAt: r.last_activity_at,
      createdAt: r.created_at, resolvedAt: r.resolved_at,
      reportDelivered: r.state === "idle" && !!this.get(`SELECT 1 FROM worker_updates WHERE thread_id=? AND notified_chat=1
        AND run_id=(SELECT id FROM runs WHERE thread_id=? ORDER BY generation DESC LIMIT 1) LIMIT 1`, r.id, r.id),
      lastReport: reports.get(r.id) ?? null,
      dependsOn: deps.filter((d) => d.thread_id === r.id).map((d) => d.depends_on_thread_id),
      runningJobs: Number(jobs.get(r.id) ?? 0), costUsd: Number(cost.get(r.id)?.n ?? 0), runStartedAt: cost.get(r.id)?.s ?? null,
      toolCalls: Number(r.tool_calls ?? 0), toolFailures: Number(r.tool_failures ?? 0),
      worktree: this.worktree(r.worktree_json),
    }));
  }

  // Decisions, artifacts, jobs, deliveries ----------------------------------------------------------------------------
  decisionView(r: Row): DecisionView {
    return {
      id: r.id, threadId: r.thread_id, source: r.source, method: r.rpc_method, kind: r.kind, question: r.question,
      options: r.options_json ? JSON.parse(r.options_json) : null, allowFreeform: !!r.allow_freeform, status: r.status,
      outcome: r.outcome, answer: r.answer_json ? JSON.parse(r.answer_json) : null, createdAt: r.created_at,
      workOrderId: r.work_order_id ?? null,
    };
  }
  pendingDecisions(threadId?: string): Row[] {
    return threadId
      ? this.all("SELECT * FROM decisions WHERE status='pending' AND thread_id=? ORDER BY id", threadId)
      : this.all("SELECT * FROM decisions WHERE status='pending' ORDER BY id");
  }
  artifactView(r: Row, objectsDir: string): ArtifactView {
    return {
      id: r.id, version: r.version, title: r.title, path: r.source_path ?? (r.object_digest ? `${objectsDir}/${r.object_digest}` : null),
      sourcePath: r.source_path, mimeType: r.mime_type, sizeBytes: r.size_bytes, producerKind: r.producer_kind,
      producerThreadId: r.producer_thread_id, pinned: !!r.pinned, snippet: r.snippet, createdAt: r.created_at,
    };
  }
  latestArtifacts(): Row[] {
    return this.all(`SELECT a.* FROM artifacts a JOIN (SELECT id, MAX(version) v FROM artifacts GROUP BY id) m
      ON a.id = m.id AND a.version = m.v ORDER BY a.pinned DESC, a.created_at DESC`);
  }
  jobView(r: Row): JobView {
    return {
      id: r.id, threadId: r.thread_id, description: r.description, command: r.command, cwd: r.cwd, status: r.status,
      exitCode: r.exit_code, startedAt: r.started_at, endedAt: r.ended_at, logTruncated: !!r.log_truncated,
    };
  }
  deliveryViews(limit = 200): DeliveryView[] {
    const reactions = new Map<string, { threadId: string; emoji: string }[]>(
      this.all("SELECT id, reactions_json FROM chat_messages WHERE reactions_json <> '[]'").map((r) => [r.id, JSON.parse(r.reactions_json)]));
    return this.all("SELECT * FROM deliveries ORDER BY created_at DESC, id DESC LIMIT ?", limit).map((r) => {
      const ids: string[] = JSON.parse(r.cited_message_ids_json);
      const own = ids.flatMap((id) => (reactions.get(id) ?? []).filter((x) => x.threadId === r.thread_id).map((x) => x.emoji));
      return { id: r.id, threadId: r.thread_id, origin: r.origin, status: r.status, citedMessageIds: ids, reactions: [...new Set(own)] };
    });
  }
}
