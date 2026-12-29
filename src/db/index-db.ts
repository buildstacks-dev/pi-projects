import { chmodSync, existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const PRAGMAS = `
PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
`;

export interface IndexRow {
  project_id: string; name: string; workspace_root: string; coordinator_session_file: string | null;
  active_coordinator_pid: number | null; lease_updated_at: number | null; created_at: number; updated_at: number;
  /** Set aside by the user. An archived project no longer counts as its folder's project. */
  archived_at: number | null;
}

/** True if both paths lead to one file, also through links. A conversation that Pi has not saved yet is known only by its folder and name. */
export function sameFile(a: string, b: string): boolean {
  if (a === b) return true;
  const stat = (file: string) => statSync(file, { bigint: true, throwIfNoEntry: false });
  try {
    const [x, y] = [stat(a), stat(b)];
    if (x && y) return x.dev === y.dev && x.ino === y.ino;
    if (x || y) return false;
    const real = (file: string) => path.join(realpathSync(path.dirname(file)), path.basename(file));
    return real(a) === real(b);
  } catch { return false; }
}

/** The outcome of IndexDb.open(). Only `before` means that the project is open now; the other two changed nothing. */
export interface Opened {
  /** The folder's other project, which keeps an archived one from coming back. */
  taken?: IndexRow;
  /** Another live Pi that holds the project, or has the conversation open. */
  blocker?: number;
  /** What undoOpen() needs to put everything back. */
  before?: { rows: IndexRow[]; usedAt?: number };
}

export function pidAlive(pid: number | null | undefined): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Global registry of projects and coordinator leases. Opened briefly by the extension; never held open. */
export class IndexDb {
  private readonly db: DatabaseSync;
  constructor(projectsRoot: string) {
    mkdirSync(projectsRoot, { recursive: true, mode: 0o700 });
    // Keeps the data out of Git when the folder is inside a repository. A file that is already there is the user's.
    const ignore = path.join(projectsRoot, ".gitignore");
    if (!existsSync(ignore)) try { writeFileSync(ignore, "# Pi Projects data. Nothing in this folder belongs in Git.\n*\n", { flag: "wx" }); } catch {}
    const file = path.join(projectsRoot, "index.sqlite");
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    // SQLite does not wait its turn when several processes switch a new file to WAL at once, so retry here.
    for (let tries = 0; ; tries++) try { this.db.exec(PRAGMAS); break; } catch (error) {
      if (tries === 100 || !/locked|busy/.test((error as Error).message)) { this.db.close(); throw error; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 + Math.random() * 30);
    }
    this.db.exec(`
CREATE TABLE IF NOT EXISTS projects_index (
  project_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  workspace_root TEXT NOT NULL,
  coordinator_session_file TEXT,
  active_coordinator_pid INTEGER,
  lease_updated_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_projects_session ON projects_index(coordinator_session_file);
CREATE INDEX IF NOT EXISTS idx_projects_workspace ON projects_index(workspace_root);
-- Every conversation that has held a project. Unlike coordinator_session_file, it is kept when the project is closed.
CREATE TABLE IF NOT EXISTS conversations (
  project_id TEXT NOT NULL,
  session_file TEXT NOT NULL,
  used_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, session_file)
);
-- The conversation each running Pi is in, with or without a project, so that no other Pi opens the same file.
-- "arriving" is set while a Pi is still switching to it. Until that is done, the switch can be undone.
CREATE TABLE IF NOT EXISTS open_conversations (
  pid INTEGER NOT NULL,
  session_file TEXT NOT NULL,
  arriving INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (pid, session_file)
);`);
    // Indexes made before archiving existed lack the column. Another process may add it at the same moment.
    const has = () => this.db.prepare("PRAGMA table_info(projects_index)").all().some((c: any) => c.name === "archived_at");
    if (!has()) try { this.db.exec("ALTER TABLE projects_index ADD COLUMN archived_at INTEGER"); } catch (error) { if (!has()) throw error; }
  }
  private atomically<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const result = fn(); this.db.exec("COMMIT"); return result; } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  static use<T>(projectsRoot: string, fn: (db: IndexDb) => T): T {
    const db = new IndexDb(projectsRoot);
    try { return fn(db); } finally { db.db.close(); }
  }
  add(id: string, name: string, workspaceRoot: string): void {
    const now = Date.now();
    this.db.prepare("INSERT INTO projects_index (project_id,name,workspace_root,created_at,updated_at) VALUES (?,?,?,?,?)")
      .run(id, name, workspaceRoot, now, now);
  }
  /** Registers a new project, unless its folder already has one. Returns that one instead. */
  claim(id: string, name: string, workspaceRoot: string): IndexRow | undefined {
    return this.atomically(() => {
      const taken = this.byWorkspace(workspaceRoot)[0];
      if (!taken) this.add(id, name, workspaceRoot);
      return taken;
    });
  }
  archive(id: string): void {
    this.db.prepare("UPDATE projects_index SET archived_at=?, coordinator_session_file=NULL, active_coordinator_pid=NULL WHERE project_id=?").run(Date.now(), id);
  }
  list(): IndexRow[] {
    return this.db.prepare("SELECT * FROM projects_index ORDER BY updated_at DESC").all() as unknown as IndexRow[];
  }
  get(id: string): IndexRow | undefined {
    return this.db.prepare("SELECT * FROM projects_index WHERE project_id = ?").get(id) as unknown as IndexRow | undefined;
  }
  bySession(file: string): IndexRow | undefined {
    return this.db.prepare("SELECT * FROM projects_index WHERE coordinator_session_file = ?").get(file) as unknown as IndexRow | undefined;
  }
  /** The folder's project. Only data from before "one project per folder" can hold more than one. */
  byWorkspace(root: string): IndexRow[] {
    return this.db.prepare("SELECT * FROM projects_index WHERE workspace_root = ? AND archived_at IS NULL ORDER BY updated_at DESC").all(root) as unknown as IndexRow[];
  }
  /** Another live process that owns the project, if any. */
  leaseHolder(id: string, self = process.pid): number | undefined {
    const pid = this.get(id)?.active_coordinator_pid;
    return pid && pid !== self && pidAlive(pid) ? pid : undefined;
  }
  /** The conversation the project is open in, or was open in last. */
  lastConversation(id: string): string | undefined {
    const bound = this.get(id)?.coordinator_session_file;
    if (bound) return bound;
    return (this.db.prepare("SELECT session_file FROM conversations WHERE project_id=? ORDER BY used_at DESC LIMIT 1").get(id) as { session_file: string } | undefined)?.session_file;
  }
  hasHeld(id: string, file: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM conversations WHERE project_id=? AND session_file=?").get(id, file);
  }
  /** Another live Pi that has this conversation open. A Pi with an earlier version is only known by the project it holds. */
  openIn(file: string, self = process.pid): number | undefined {
    const rows = this.db.prepare(`SELECT pid, session_file FROM open_conversations UNION SELECT active_coordinator_pid, coordinator_session_file
      FROM projects_index WHERE active_coordinator_pid IS NOT NULL AND coordinator_session_file IS NOT NULL`).all() as { pid: number; session_file: string }[];
    return rows.find((row) => row.pid !== self && pidAlive(row.pid) && sameFile(row.session_file, file))?.pid;
  }
  /** True while a Pi has claimed the project for a conversation, but has not opened it there yet. */
  arriving(id: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM projects_index p JOIN open_conversations o ON o.pid=p.active_coordinator_pid AND o.session_file=p.coordinator_session_file
      WHERE p.project_id=? AND o.arriving=1`).get(id);
  }
  /** For the Pi that has the project open: who has it now instead (0 for nobody), or undefined while it is still this one. */
  lostTo(id: string, self = process.pid): number | undefined {
    const row = this.get(id);
    if (!row || row.active_coordinator_pid === self) return undefined;
    // A switch that is not done yet can still be cancelled, which gives the project back.
    if (pidAlive(row.active_coordinator_pid) && this.arriving(id)) return undefined;
    return row.active_coordinator_pid ?? 0;
  }
  /** Records that this Pi is now in this conversation and no other. */
  enter(file: string, pid = process.pid): void {
    this.atomically(() => {
      for (const row of this.db.prepare("SELECT DISTINCT pid FROM open_conversations").all() as { pid: number }[])
        if (!pidAlive(row.pid)) this.db.prepare("DELETE FROM open_conversations WHERE pid=?").run(row.pid);
      this.db.prepare("DELETE FROM open_conversations WHERE pid=? AND session_file<>?").run(pid, file);
      this.db.prepare("INSERT OR IGNORE INTO open_conversations (pid,session_file) VALUES (?,?)").run(pid, file);
    });
  }
  leave(file: string, pid = process.pid): void {
    this.db.prepare("DELETE FROM open_conversations WHERE pid=? AND session_file=?").run(pid, file);
  }
  /**
   * Opens the project in a conversation for this Pi, and brings it back if it was archived. The checks and the change are one
   * step, so two Pi processes cannot both open it. `over` is the Pi the user agreed to take the project over from. `arriving` is for a
   * conversation that Pi still has to switch to.
   */
  open(id: string, file: string, { over, arriving = false, pid = process.pid }: { over?: number; arriving?: boolean; pid?: number } = {}): Opened {
    return this.atomically(() => {
      const row = this.get(id)!;
      const taken = row.archived_at ? this.byWorkspace(row.workspace_root)[0] : undefined;
      if (taken) return { taken };
      const holder = this.leaseHolder(id, pid);
      const blocker = holder && holder !== over ? holder : this.openIn(file, pid);
      if (blocker) return { blocker };
      const rows = this.db.prepare("SELECT * FROM projects_index WHERE project_id=? OR coordinator_session_file=?").all(id, file) as unknown as IndexRow[];
      const used = this.db.prepare("SELECT used_at FROM conversations WHERE project_id=? AND session_file=?").get(id, file) as { used_at: number } | undefined;
      this.db.prepare("UPDATE projects_index SET archived_at=NULL WHERE project_id=?").run(id);
      this.bindTo(id, file, pid, arriving);
      return { before: { rows, usedAt: used?.used_at } };
    });
  }
  /** Puts back what open() changed, unless another Pi has opened the project since. */
  undoOpen(id: string, file: string, before: NonNullable<Opened["before"]>, pid = process.pid): void {
    this.atomically(() => {
      this.leave(file, pid);
      const now = this.get(id);
      if (now?.coordinator_session_file !== file || (now.active_coordinator_pid && now.active_coordinator_pid !== pid)) return;
      for (const row of before.rows) {
        if (row.project_id === id) this.db.prepare("UPDATE projects_index SET coordinator_session_file=?, active_coordinator_pid=?, lease_updated_at=?, updated_at=?, archived_at=? WHERE project_id=?")
          .run(row.coordinator_session_file, row.active_coordinator_pid, row.lease_updated_at, row.updated_at, row.archived_at, id);
        else this.db.prepare("UPDATE projects_index SET coordinator_session_file=? WHERE project_id=? AND coordinator_session_file IS NULL").run(file, row.project_id);
      }
      if (before.usedAt === undefined) this.db.prepare("DELETE FROM conversations WHERE project_id=? AND session_file=?").run(id, file);
      else this.db.prepare("UPDATE conversations SET used_at=? WHERE project_id=? AND session_file=?").run(before.usedAt, id, file);
    });
  }
  /** Binds without asking whether another Pi holds the project. */
  acquire(id: string, sessionFile: string, pid = process.pid): void {
    this.atomically(() => this.bindTo(id, sessionFile, pid));
  }
  private bindTo(id: string, file: string, pid: number, arriving = false): void {
    const now = Date.now();
    // An earlier version of the plugin did not record the conversation that is replaced here.
    const previous = this.get(id)?.coordinator_session_file;
    if (previous) this.db.prepare("INSERT OR IGNORE INTO conversations (project_id,session_file,used_at) VALUES (?,?,?)").run(id, previous, now);
    this.db.prepare(`INSERT INTO conversations (project_id,session_file,used_at) VALUES (?,?,max(?,(SELECT coalesce(max(used_at),0)+1 FROM conversations WHERE project_id=?)))
      ON CONFLICT DO UPDATE SET used_at=excluded.used_at`).run(id, file, now, id);
    this.db.prepare("INSERT INTO open_conversations (pid,session_file,arriving) VALUES (?,?,?) ON CONFLICT DO UPDATE SET arriving=excluded.arriving").run(pid, file, arriving ? 1 : 0);
    // One session coordinates one project at a time.
    this.db.prepare("UPDATE projects_index SET coordinator_session_file = NULL WHERE coordinator_session_file = ? AND project_id <> ?").run(file, id);
    this.db.prepare("UPDATE projects_index SET coordinator_session_file=?, active_coordinator_pid=?, lease_updated_at=?, updated_at=? WHERE project_id=?")
      .run(file, pid, now, now, id);
  }
  release(id: string, pid = process.pid): void {
    this.db.prepare("UPDATE projects_index SET active_coordinator_pid=NULL, lease_updated_at=? WHERE project_id=? AND active_coordinator_pid=?")
      .run(Date.now(), id, pid);
  }
  unbind(id: string): void {
    this.db.prepare("UPDATE projects_index SET coordinator_session_file=NULL, active_coordinator_pid=NULL WHERE project_id=?").run(id);
  }
}
