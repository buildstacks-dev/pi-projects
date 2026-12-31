export const SCHEMA_VERSION = 8;
const V1 = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  workspace_root TEXT NOT NULL,
  allowed_roots_json TEXT NOT NULL DEFAULT '[]',
  coordinator_session_file TEXT,
  default_model TEXT,
  default_thinking TEXT NOT NULL DEFAULT 'medium',
  max_concurrent_workers INTEGER NOT NULL DEFAULT 2,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,                          -- T01, T02, ...
  project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  brief TEXT NOT NULL,
  state TEXT NOT NULL,                          -- queued|running|waiting_user|idle|stopping|stopped|interrupted|failed|resolved
  rev INTEGER NOT NULL DEFAULT 1,               -- Optimistic concurrency revision
  cwd TEXT NOT NULL,
  session_file TEXT NOT NULL,
  model TEXT,                                   -- NULL => inherit projects.default_model
  model_reason TEXT,                            -- One-line reason for the coordinator's model/effort choice
  thinking_level TEXT NOT NULL DEFAULT 'medium',
  checklist_json TEXT,
  live_subtitle TEXT,                           -- 1-line Overview pane subtitle
  summary TEXT,
  last_error TEXT,
  last_activity_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  worktree_json TEXT                            -- NULL = works in the project folder (added in version 2)
);
CREATE INDEX IF NOT EXISTS idx_threads_project_state ON threads(project_id, state, last_activity_at DESC);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,                          -- R0001, R0002, ...
  thread_id TEXT NOT NULL REFERENCES threads(id),
  generation INTEGER NOT NULL,
  pid INTEGER,
  pid_started_at TEXT,                          -- Process start time; guards against PID reuse
  status TEXT NOT NULL,                         -- starting|running|settled|aborted|failed|interrupted
  channel_actions INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  stop_reason TEXT,
  tokens_in INTEGER DEFAULT 0,
  tokens_out INTEGER DEFAULT 0,
  cache_read INTEGER DEFAULT 0,
  cache_write INTEGER DEFAULT 0,
  cost_usd REAL DEFAULT 0,
  UNIQUE(thread_id, generation)
);
CREATE INDEX IF NOT EXISTS idx_runs_thread ON runs(thread_id, generation DESC);

CREATE TABLE IF NOT EXISTS thread_dependencies (
  thread_id TEXT NOT NULL REFERENCES threads(id),
  depends_on_thread_id TEXT NOT NULL REFERENCES threads(id),
  required_state TEXT NOT NULL DEFAULT 'resolved',
  PRIMARY KEY (thread_id, depends_on_thread_id),
  CHECK (thread_id != depends_on_thread_id)
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,                          -- M001, M002, ... (body is immutable)
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id TEXT REFERENCES threads(id),        -- NULL = project chat; set = direct reply in that Worker tab
  author TEXT NOT NULL,                         -- user|coordinator
  body TEXT NOT NULL,                           -- Original text, without the [Mxx] tag
  images_json TEXT NOT NULL DEFAULT '[]',       -- Array of { artifactId, mimeType }
  reactions_json TEXT NOT NULL DEFAULT '[]',    -- Array of { threadId, emoji, at }
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,                          -- DLV001, ...
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  origin TEXT NOT NULL,                         -- task|project_relay|direct_thread|decision_answer|peer|job_finished
  cited_message_ids_json TEXT NOT NULL DEFAULT '[]',
  source_ref TEXT,                              -- decision, peer message or job ID, when applicable
  coordinator_note TEXT,
  artifact_ids_json TEXT NOT NULL DEFAULT '[]',
  delivery_mode TEXT NOT NULL,                  -- steer|followUp (streamingBehavior)
  routing_reason TEXT,
  status TEXT NOT NULL,                         -- queued|accepted|applied|failed|cancelled
  created_at INTEGER NOT NULL,
  applied_at INTEGER,
  payload_text TEXT,                            -- Body for origins that have no ledger row (peer, job_finished, system)
  wakes INTEGER NOT NULL DEFAULT 1              -- 0 = wait for the thread's next run instead of starting one
);
CREATE INDEX IF NOT EXISTS idx_deliveries_thread ON deliveries(thread_id, created_at);

CREATE TABLE IF NOT EXISTS worker_updates (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  run_id TEXT REFERENCES runs(id),
  body TEXT NOT NULL,
  artifact_ids_json TEXT NOT NULL DEFAULT '[]',
  notified_chat INTEGER NOT NULL DEFAULT 1,
  is_fallback INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_worker_updates_thread ON worker_updates(thread_id, created_at);

CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,                          -- DEC001, ...
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  run_id TEXT REFERENCES runs(id),
  source TEXT NOT NULL DEFAULT 'tool',          -- tool (request_decision) | rpc_ui (extension_ui_request) | worktree (merge, keep or discard) | work_order
  rpc_request_id TEXT,                          -- Non-null when source = 'rpc_ui'
  rpc_method TEXT,                              -- confirm|select|input|editor
  kind TEXT NOT NULL DEFAULT 'question',        -- question|permission
  question TEXT NOT NULL,
  options_json TEXT,
  allow_freeform INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,                         -- pending|answered|cancelled
  outcome TEXT,                                 -- approved|declined|answered|withdrawn|ignored
  answer_json TEXT,
  answer_message_id TEXT REFERENCES chat_messages(id), -- The user's own words; NULL only for a direct key press
  interpreted_by TEXT,                          -- coordinator|worker|user (user = chose an option directly)
  created_at INTEGER NOT NULL,
  answered_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_decisions_pending ON decisions(project_id, status);

CREATE TABLE IF NOT EXISTS peer_messages (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  from_thread_id TEXT NOT NULL REFERENCES threads(id),
  to_thread_id TEXT NOT NULL REFERENCES threads(id),
  summary TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL,                         -- queued|delivered|rejected
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_peer_pair_window ON peer_messages(from_thread_id, to_thread_id, created_at DESC);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,                          -- J001, ...
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  description TEXT NOT NULL,
  command TEXT NOT NULL,
  cwd TEXT NOT NULL,
  pid INTEGER,
  pid_started_at TEXT,                          -- Process start time; guards against PID reuse
  status TEXT NOT NULL,                         -- running|exited|stopped|lost
  exit_code INTEGER,
  wake_on_exit INTEGER NOT NULL DEFAULT 1,
  log_truncated INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_jobs_thread ON jobs(thread_id, status);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT NOT NULL,                             -- A001, ... (same ID for every version)
  project_id TEXT NOT NULL REFERENCES projects(id),
  version INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL,
  source_path TEXT,
  object_digest TEXT,                           -- NULL when file > 25 MiB (referenced by source_path)
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  producer_kind TEXT NOT NULL,                  -- user|worker
  producer_thread_id TEXT REFERENCES threads(id),
  pinned INTEGER NOT NULL DEFAULT 0,
  snippet TEXT,                                 -- First ~160 chars for Markdown/text preview in Context
  created_at INTEGER NOT NULL,
  PRIMARY KEY (id, version)
);

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id TEXT,
  run_id TEXT,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_project_seq ON events(project_id, seq);

CREATE TABLE IF NOT EXISTS request_idempotency (
  request_id TEXT PRIMARY KEY,
  op TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- Additions to the v0.4 schema --------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
-- Warm worker processes, including idle ones that have no active run, so a crash cannot leave a second transcript writer.
CREATE TABLE IF NOT EXISTS worker_processes (
  thread_id TEXT PRIMARY KEY REFERENCES threads(id),
  pid INTEGER NOT NULL,
  pid_started_at TEXT
);
-- Small per-project values: the last event the coordinator handled, coordinator trust, supervisor bookkeeping.
CREATE TABLE IF NOT EXISTS project_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;
const V4 = `
CREATE TABLE IF NOT EXISTS work_orders (
  id TEXT PRIMARY KEY,                          -- D01, D02, ...
  project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  workflow_name TEXT NOT NULL,
  workflow_json TEXT NOT NULL,                  -- the workflow snapshot used by this delivery (phases, prompts, overrides)
  source TEXT NOT NULL DEFAULT 'chat',          -- chat | thread
  brief TEXT NOT NULL,
  brief_version INTEGER NOT NULL DEFAULT 1,
  cited_message_ids_json TEXT NOT NULL DEFAULT '[]',
  overrides_json TEXT NOT NULL DEFAULT '{}',    -- what the user said for this delivery on top of the workflow
  phase_index INTEGER NOT NULL DEFAULT 0,       -- current phase in workflow_json
  status TEXT NOT NULL,                         -- working|checking|reviewing|fixing|waiting_user|paused|done|stopped|failed
  status_reason TEXT,
  resume_status TEXT,
  waiting_action TEXT,                          -- what a waiting_user answer continues (for example continue or more_rounds)
  round INTEGER NOT NULL DEFAULT 0,             -- round in the current review phase
  input_json TEXT,                              -- review-first input: files path or commit
  repo TEXT, target_branch TEXT, base_commit TEXT,
  merge_json TEXT,                              -- merge state and consent for a finished delivery
  cost_ack INTEGER NOT NULL DEFAULT 0,          -- the user allowed going over maxCostUsd
  github_json TEXT,                             -- optional GitHub repo/remote, PR, comments, CI and merge truth
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_work_orders_status ON work_orders(project_id, status);

CREATE TABLE IF NOT EXISTS work_order_members (
  work_order_id TEXT NOT NULL REFERENCES work_orders(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  role TEXT NOT NULL,                           -- implementer|reviewer
  phase_index INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL DEFAULT 0,
  focus TEXT,
  model TEXT,
  thinking_level TEXT,
  branch TEXT,
  worktree_path TEXT,
  output_dir TEXT,
  retries INTEGER NOT NULL DEFAULT 0,
  reminders INTEGER NOT NULL DEFAULT 0,
  model_pinned INTEGER NOT NULL DEFAULT 0,      -- the user named this model for this delivery, so no backup switch
  PRIMARY KEY (work_order_id, thread_id)
);
CREATE INDEX IF NOT EXISTS idx_work_order_members_thread ON work_order_members(thread_id);

CREATE TABLE IF NOT EXISTS work_order_rounds (
  work_order_id TEXT NOT NULL REFERENCES work_orders(id),
  phase_index INTEGER NOT NULL,                 -- phase that produced the version
  number INTEGER NOT NULL,                      -- round number (1-based), or 1 for a work phase without review
  version TEXT NOT NULL,                        -- commit SHA or content hash of submitted files
  kind TEXT NOT NULL,                           -- commit|files
  summary TEXT,
  test_results TEXT,
  known_gaps TEXT,
  check_json TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (work_order_id, phase_index, number)
);

CREATE TABLE IF NOT EXISTS work_order_reviews (
  work_order_id TEXT NOT NULL REFERENCES work_orders(id),
  phase_index INTEGER NOT NULL,                 -- review phase index
  round INTEGER NOT NULL,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  version TEXT NOT NULL,
  brief_version INTEGER NOT NULL,
  verdict TEXT NOT NULL,                        -- approved|changes_needed
  findings_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (work_order_id, phase_index, round, thread_id)
);

CREATE TABLE IF NOT EXISTS work_order_answers (
  work_order_id TEXT NOT NULL REFERENCES work_orders(id),
  finding_id TEXT NOT NULL,
  answer TEXT NOT NULL,                         -- fixed|not_changed|disagree
  detail TEXT,
  version TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (work_order_id, finding_id, version)
);
`;
export function migrate(db) {
    db.exec("BEGIN IMMEDIATE");
    try {
        db.exec(V1);
        if (!db.prepare("PRAGMA table_info(threads)").all().some((column) => column.name === "worktree_json"))
            db.exec("ALTER TABLE threads ADD COLUMN worktree_json TEXT");
        if (!db.prepare("PRAGMA table_info(threads)").all().some((column) => column.name === "model_reason"))
            db.exec("ALTER TABLE threads ADD COLUMN model_reason TEXT");
        db.exec(V4);
        if (!db.prepare("PRAGMA table_info(decisions)").all().some((column) => column.name === "work_order_id"))
            db.exec("ALTER TABLE decisions ADD COLUMN work_order_id TEXT");
        for (const column of ["summary", "test_results", "known_gaps"]) {
            if (!db.prepare("PRAGMA table_info(work_order_rounds)").all().some((existing) => existing.name === column))
                db.exec(`ALTER TABLE work_order_rounds ADD COLUMN ${column} TEXT`);
        }
        if (!db.prepare("PRAGMA table_info(work_orders)").all().some((column) => column.name === "merge_json"))
            db.exec("ALTER TABLE work_orders ADD COLUMN merge_json TEXT");
        if (!db.prepare("PRAGMA table_info(work_orders)").all().some((column) => column.name === "cost_ack"))
            db.exec("ALTER TABLE work_orders ADD COLUMN cost_ack INTEGER NOT NULL DEFAULT 0");
        if (!db.prepare("PRAGMA table_info(work_orders)").all().some((column) => column.name === "github_json"))
            db.exec("ALTER TABLE work_orders ADD COLUMN github_json TEXT");
        if (!db.prepare("PRAGMA table_info(work_order_members)").all().some((column) => column.name === "model_pinned"))
            db.exec("ALTER TABLE work_order_members ADD COLUMN model_pinned INTEGER NOT NULL DEFAULT 0");
        // v6: the model that served each run, so reports can attribute tokens and cost exactly.
        if (!db.prepare("PRAGMA table_info(runs)").all().some((column) => column.name === "model"))
            db.exec("ALTER TABLE runs ADD COLUMN model TEXT");
        // v7: per-thread tool-call counters, so panes and reports read activity without scanning the events table.
        if (!db.prepare("PRAGMA table_info(threads)").all().some((column) => column.name === "tool_calls")) {
            db.exec("ALTER TABLE threads ADD COLUMN tool_calls INTEGER NOT NULL DEFAULT 0");
            db.exec("ALTER TABLE threads ADD COLUMN tool_failures INTEGER NOT NULL DEFAULT 0");
        }
        // v8: type-filtered event reads (reports, timelines, missed-event replay) should not scan every event.
        db.exec("CREATE INDEX IF NOT EXISTS idx_events_project_type ON events(project_id, type, seq)");
        db.prepare("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(SCHEMA_VERSION, Date.now());
        db.exec("COMMIT");
    }
    catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}
