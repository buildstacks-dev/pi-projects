import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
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
CREATE INDEX IF NOT EXISTS idx_projects_workspace ON projects_index(workspace_root);`);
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
  /** Brings an archived project back, unless its folder has another project by now. Returns that one instead. */
  restore(id: string): IndexRow | undefined {
    return this.atomically(() => {
      const taken = this.byWorkspace(this.get(id)!.workspace_root)[0];
      if (!taken) this.db.prepare("UPDATE projects_index SET archived_at=NULL WHERE project_id=?").run(id);
      return taken;
    });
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
  acquire(id: string, sessionFile: string, pid = process.pid): void {
    const now = Date.now();
    this.atomically(() => {
      // One session coordinates one project at a time.
      this.db.prepare("UPDATE projects_index SET coordinator_session_file = NULL WHERE coordinator_session_file = ? AND project_id <> ?").run(sessionFile, id);
      this.db.prepare("UPDATE projects_index SET coordinator_session_file=?, active_coordinator_pid=?, lease_updated_at=?, updated_at=? WHERE project_id=?")
        .run(sessionFile, pid, now, now, id);
    });
  }
  release(id: string, pid = process.pid): void {
    this.db.prepare("UPDATE projects_index SET active_coordinator_pid=NULL, lease_updated_at=? WHERE project_id=? AND active_coordinator_pid=?")
      .run(Date.now(), id, pid);
  }
  unbind(id: string): void {
    this.db.prepare("UPDATE projects_index SET coordinator_session_file=NULL, active_coordinator_pid=NULL WHERE project_id=?").run(id);
  }
}
