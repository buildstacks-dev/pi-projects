import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** Pure path helpers. The caller supplies the root because only the extension may import Pi's getAgentDir(). */
export interface ProjectPaths {
  root: string; dir: string; db: string; instructions: string; memory: string; memoryIndex: string;
  sessions: string; objects: string; jobs: string; run: string; lock: string; socket: string; log: string;
}

export function projectPaths(projectsRoot: string, projectId: string): ProjectPaths {
  const dir = path.join(projectsRoot, projectId);
  const run = path.join(dir, "run");
  const preferred = path.join(run, "supervisor.sock");
  // sun_path is 104 bytes on macOS and 108 on Linux, including the terminator.
  const socket = Buffer.byteLength(preferred) > 100
    // The hash keeps copies of one project under different agent directories apart.
    ? path.join("/tmp", `pi-projects-${process.getuid?.() ?? 0}`, `${projectId}-${createHash("sha256").update(dir).digest("hex").slice(0, 12)}.sock`)
    : preferred;
  return {
    root: projectsRoot, dir, db: path.join(dir, "project.sqlite"),
    instructions: path.join(dir, "project-instructions.md"),
    memory: path.join(dir, "memory"), memoryIndex: path.join(dir, "memory", "INDEX.md"),
    sessions: path.join(dir, "sessions"), objects: path.join(dir, "objects"), jobs: path.join(dir, "jobs"),
    run, lock: path.join(run, "supervisor.lock"), socket, log: path.join(run, "supervisor.log"),
  };
}

export function ensureProjectDirs(paths: ProjectPaths): void {
  for (const dir of [paths.root, paths.dir, paths.memory, paths.sessions, paths.objects, paths.jobs, paths.run])
    mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export function expandHome(input: string, base: string): string {
  const expanded = input === "~" ? homedir() : input.startsWith("~/") ? path.join(homedir(), input.slice(2)) : input;
  return path.resolve(base, expanded);
}

export function isInside(target: string, root: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative));
}

export function realOrSelf(target: string): string {
  try { return realpathSync(target); } catch { return path.resolve(target); }
}
