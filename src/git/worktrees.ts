import { execFile } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { appendFile, copyFile, cp, mkdir, mkdtemp, rm, stat, statfs } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { realOrSelf } from "../config/paths.js";

/** Runs the user's own git. Nothing in this file talks to a remote. */
export class GitError extends Error {
  constructor(message: string, readonly stderr = "") { super(message); this.name = "GitError"; }
}
const SLOW = 10 * 60_000; // Commits and merges run the user's hooks.

function environment(): NodeJS.ProcessEnv {
  const env = { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true" };
  // Set when Pi was started from a Git hook. They would point every command at that repository.
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"]) delete (env as NodeJS.ProcessEnv)[name];
  return env;
}
export function git(cwd: string, args: string[], options: { timeout?: number; input?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("git", args, { cwd, env: environment(), timeout: options.timeout ?? 120_000, maxBuffer: 256 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return reject(new GitError(existsSync(cwd) ? "Git is not installed" : `${cwd} does not exist`));
      const detail = (stderr.trim() || stdout.trim() || error.message).slice(0, 1500);
      reject(new GitError(`git ${args.find((a) => !a.startsWith("-") && !a.includes("=")) ?? ""}: ${detail}`, detail));
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input ?? "");
  });
}
/** Raw bytes from Git (for applying tree changes to the worktree without corrupting binary files). */
export function gitBytes(cwd: string, args: string[], timeout = 120_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, env: environment(), timeout, maxBuffer: 1024 * 1024 * 1024, encoding: "buffer" }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout as unknown as Buffer);
      const detail = (stderr ? Buffer.from(stderr as any).toString("utf8").trim() : "") || error.message;
      reject(new GitError(`git ${args.find((a) => !a.startsWith("-") && !a.includes("=")) ?? ""}: ${detail.slice(0, 1500)}`, detail.slice(0, 1500)));
    });
  });
}
const ok = (cwd: string, args: string[]) => git(cwd, args).then(() => true, () => false);
const line = (cwd: string, args: string[]) => git(cwd, args).then((out) => out.trim() || null, () => null);
const list = (out: string) => out.split("\0").filter(Boolean);
/** Commits need a name. Use the user's own, and a stand-in only when there is none. */
async function identity(cwd: string): Promise<string[]> {
  return (await line(cwd, ["config", "user.email"])) ? [] : ["-c", `user.name=${STAND_IN.name}`, "-c", `user.email=${STAND_IN.email}`];
}
const STAND_IN = { name: "Pi Projects", email: "pi-projects@localhost" };
/** The same for commits made by someone else in this folder. */
export async function authorIfMissing(cwd: string): Promise<Record<string, string>> {
  if (process.env.GIT_AUTHOR_EMAIL || await line(cwd, ["config", "user.email"])) return {};
  return { GIT_AUTHOR_NAME: STAND_IN.name, GIT_AUTHOR_EMAIL: STAND_IN.email, GIT_COMMITTER_NAME: STAND_IN.name, GIT_COMMITTER_EMAIL: STAND_IN.email };
}

// Looking at a folder -------------------------------------------------------------------------------------------------------------
export interface RepoState {
  /** none = no repository; empty = a repository without a commit, which a worktree cannot start from. */
  state: "none" | "empty" | "ready";
  root: string; branch: string | null; head: string | null;
  /** Files that differ from the last commit, new ones included. A worktree does not contain these changes. */
  changed: string[];
}
export async function inspectRepo(cwd: string): Promise<RepoState> {
  let root: string;
  try { root = realOrSelf((await git(cwd, ["rev-parse", "--show-toplevel"])).trim()); } catch (error) {
    const { stderr, message } = error as GitError;
    if (/not a git repository/i.test(stderr ?? "")) return { state: "none", root: realOrSelf(cwd), branch: null, head: null, changed: [] };
    if (/must be run in a work tree/i.test(stderr ?? "")) throw new GitError(`${cwd} is a Git repository without files of its own (bare), so a thread cannot get a worktree from it`);
    throw new GitError(message);
  }
  const branch = await line(root, ["symbolic-ref", "-q", "--short", "HEAD"]);
  const head = await line(root, ["rev-parse", "-q", "--verify", "HEAD^{commit}"]);
  if (!head) return { state: "empty", root, branch, head, changed: [] };
  const inner = path.relative(root, realOrSelf(cwd));
  if (inner && !await ok(root, ["rev-parse", "-q", "--verify", `HEAD:${inner.split(path.sep).join("/")}`]))
    throw new GitError(`${cwd} is not in the last commit of ${root}, so it would be missing from a worktree. Commit it first`);
  return { state: "ready", root, branch, head, changed: await changes(root) };
}
export async function worktreeStatus(folder: string): Promise<{ head: string; branch: string | null; dirty: string[] }> {
  return {
    head: (await git(folder, ["rev-parse", "HEAD"])).trim(),
    branch: await line(folder, ["symbolic-ref", "-q", "--short", "HEAD"]),
    dirty: await changes(folder),
  };
}
export async function resolveCommit(root: string, ref: string): Promise<string> {
  if (!ref.trim() || ref.startsWith("-")) throw new GitError(`${ref} is not a valid commit`);
  try { return (await git(root, ["rev-parse", "--verify", `${ref}^{commit}`])).trim(); }
  catch { throw new GitError(`${ref} is not a commit in ${root}`); }
}
async function changes(cwd: string): Promise<string[]> {
  const fields = list(await git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]));
  const files: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    files.push(fields[i]!.slice(3));
    if (/^(R|C|.R|.C)/.test(fields[i]!)) i++; // The next field is the old name.
  }
  return files;
}

// Making a repository --------------------------------------------------------------------------------------------------------------
/** Left out of a first commit that nobody reviews. They stay on disk, and Git ignores them from then on. */
const LEFT_OUT = [".env", ".env.*", "!.env.example", "!.env.sample", "!.env.template", "*.pem", "*.key", "*.p12", "credentials.json", ".aws/", ".ssh/",
  "node_modules/", ".venv/", "venv/", "__pycache__/", ".DS_Store"];
export const MAX_FIRST_FILES = 20_000;

/** What a first commit would hold. Uses a throwaway Git folder, so nothing changes in the user's folder. */
export async function previewFirstCommit(root: string): Promise<{ files: number; nested: string[] }> {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-projects-git-"));
  try {
    await git(dir, ["init", "-q", "--bare", "."]);
    await appendFile(path.join(dir, "info", "exclude"), `\n${LEFT_OUT.join("\n")}\n`);
    const files = list(await git(root, [`--git-dir=${dir}`, `--work-tree=${root}`, "ls-files", "-o", "-z", "--exclude-standard"]));
    // Git shows a repository inside the folder as one entry that ends in a slash.
    return { files: files.length, nested: files.filter((f) => f.endsWith("/")) };
  } finally { await rm(dir, { recursive: true, force: true }); }
}
export function firstCommitProblem(root: string, preview: { files: number; nested: string[] }): string | null {
  if (root === realOrSelf(homedir()) || root === path.parse(root).root) return `${root} is too broad to turn into a Git repository`;
  if (preview.nested.length) return `${root} contains other Git repositories (${preview.nested.slice(0, 5).join(", ")}${preview.nested.length > 5 ? ", …" : ""}). Name the one to work in instead`;
  if (preview.files > MAX_FIRST_FILES) return `${root} has ${preview.files} files, too many to commit without looking. Set up Git there yourself first`;
  return null;
}
export async function createRepo(root: string): Promise<void> {
  const fresh = (await inspectRepo(root)).state === "none";
  try {
    if (fresh) await git(root, ["init", "-q", ...(await line(root, ["config", "init.defaultBranch"]) ? [] : ["-b", "main"])]);
    const exclude = path.resolve(root, (await git(root, ["rev-parse", "--git-path", "info/exclude"])).trim());
    await mkdir(path.dirname(exclude), { recursive: true });
    await appendFile(exclude, `\n# Left out of the first commit by Pi Projects\n${LEFT_OUT.join("\n")}\n`);
    await git(root, ["add", "-A"]);
    await git(root, [...await identity(root), "commit", "-q", "--allow-empty", "-m", "First commit"], { timeout: SLOW });
  } catch (error) {
    if (fresh) await rm(path.join(root, ".git"), { recursive: true, force: true }); // Made a moment ago, by us.
    throw error;
  }
}

// Worktrees --------------------------------------------------------------------------------------------------------------------------
export async function freeBranch(root: string, wanted: string): Promise<string> {
  for (let n = 1; ; n++) {
    const name = n === 1 ? wanted : `${wanted}-${n}`;
    if (!await ok(root, ["show-ref", "--verify", "-q", `refs/heads/${name}`])) return name;
  }
}
export const branchExists = (root: string, branch: string) => ok(root, ["show-ref", "--verify", "-q", `refs/heads/${branch}`]);
/** Checks out a branch in its own folder. With `base` the branch is new. `--force` only covers a folder that someone deleted. */
export async function addWorktree(root: string, folder: string, branch: string, base?: string): Promise<void> {
  await mkdir(path.dirname(folder), { recursive: true, mode: 0o700 });
  await git(root, ["worktree", "add", "--force", ...(base ? ["-b", branch, folder, base] : [folder, branch])], { timeout: SLOW });
}
export async function removeWorktree(root: string, folder: string, branch: string): Promise<void> {
  await git(root, ["worktree", "remove", "--force", "--force", folder]).catch(() => {});
  await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  await git(root, ["worktree", "prune"]).catch(() => {});
  if (await branchExists(root, branch)) await git(root, ["branch", "-D", branch]);
}

/** A detached worktree at one commit, for a reviewer or a check. No branch is created or touched. */
export async function addDetachedWorktree(root: string, folder: string, commit: string): Promise<void> {
  await mkdir(path.dirname(folder), { recursive: true, mode: 0o700 });
  await git(root, ["worktree", "prune"]).catch(() => {});
  await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  await git(root, ["worktree", "add", "--detach", "--force", folder, commit], { timeout: SLOW });
}
export async function removeDetachedWorktree(root: string, folder: string): Promise<void> {
  await git(root, ["worktree", "remove", "--force", "--force", folder]).catch(() => {});
  await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  await git(root, ["worktree", "prune"]).catch(() => {});
}
/** Makes (or repairs) a branch-backed worktree. Returns whether it was created or recreated. */
export async function ensureBranchWorktree(root: string, folder: string, branch: string, base?: string): Promise<boolean> {
  const exists = await branchExists(root, branch);
  if (exists && existsSync(folder)) {
    const status = await worktreeStatus(folder).catch(() => null);
    if (status?.branch === branch) return false;
  }
  if (exists) {
    await git(root, ["worktree", "remove", "--force", "--force", folder]).catch(() => {});
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
    await git(root, ["worktree", "prune"]).catch(() => {});
    await addWorktree(root, folder, branch);
    return true;
  }
  await mkdir(path.dirname(folder), { recursive: true, mode: 0o700 });
  await git(root, ["worktree", "prune"]).catch(() => {});
  await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  await addWorktree(root, folder, branch, base);
  return true;
}
/** How to copy a folder without using disk space, or null where the disk cannot do that and a copy could take gigabytes. */
async function cloneMode(from: string, to: string): Promise<number | null> {
  if (process.platform !== "darwin") return constants.COPYFILE_FICLONE_FORCE; // Fails at the first file if it cannot.
  // Node cannot insist on a clone on a Mac, so check for what makes one possible: APFS, and the same volume.
  const [a, b, disk] = await Promise.all([stat(from), stat(to), statfs(from)]);
  return a.dev === b.dev && disk.type === APFS ? constants.COPYFILE_FICLONE : null;
}
const APFS = 0x1a;

/**
 * Git leaves ignored files out of a worktree, yet most projects do not run without some of them. Copies .env files, and whatever
 * the repository lists in .worktreeinclude, a convention other worktree tools share. Clones node_modules where the disk can share
 * the data between copies. Links are never made: a change in the worktree must not reach the user's folder.
 */
export async function copyIgnored(root: string, folder: string): Promise<{ copied: string[]; left: string[] }> {
  const copied: string[] = [], left: string[] = [];
  const ignored = list(await git(root, ["ls-files", "-o", "-i", "--exclude-standard", "--directory", "-z"]));
  const copyOne = async (file: string) => {
    if (!(await stat(path.join(root, file))).isFile()) return false;
    await mkdir(path.dirname(path.join(folder, file)), { recursive: true });
    await copyFile(path.join(root, file), path.join(folder, file), constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
    return true;
  };
  const wanted = new Set<string>();
  if (existsSync(path.join(root, ".worktreeinclude"))) {
    const matches = list(await git(root, ["ls-files", "-o", "-i", "--exclude-from=.worktreeinclude", "-z"]));
    if (matches.length) for (const file of list(await git(root, ["check-ignore", "-z", "--stdin"], { input: matches.join("\0") }).catch(() => ""))) wanted.add(file);
  }
  for (const entry of ignored) if (/^\.env(\..+)?$/.test(path.basename(entry)) && !entry.endsWith("/")) wanted.add(entry);
  const done = new Set<string>();
  for (const file of wanted) if (await copyOne(file).catch(() => false)) { done.add(file); }
  for (const entry of ignored) {
    if (done.has(entry) || path.basename(entry) === ".DS_Store") continue;
    const inside = entry.endsWith("/") ? [...done].filter((f) => f.startsWith(entry)).length : 0;
    if (inside) { copied.push(`${entry} (${inside} listed file${inside === 1 ? "" : "s"})`); continue; }
    if (path.basename(entry) === "node_modules" && entry.endsWith("/")) {
      const target = path.join(folder, entry);
      try {
        const mode = await cloneMode(root, folder);
        if (mode === null) throw new Error("no cheap copy");
        await cp(path.join(root, entry), target, { recursive: true, verbatimSymlinks: true, mode });
        copied.push(entry);
        continue;
      } catch { await rm(target, { recursive: true, force: true }); }
    }
    left.push(entry);
  }
  copied.push(...[...done].filter((f) => ignored.includes(f)));
  return { copied, left };
}

export interface Work { head: string; dirty: string[]; commits: number; files: number; added: number; removed: number; otherBranch: string | null }
/** What the branch has that its target does not. */
export async function readWork(folder: string, branch: string, target: string | null, base: string): Promise<Work> {
  const head = (await git(folder, ["rev-parse", "HEAD"])).trim();
  const current = await line(folder, ["symbolic-ref", "-q", "--short", "HEAD"]);
  const against = target && await branchExists(folder, target) ? `refs/heads/${target}` : base;
  const stat = await git(folder, ["diff", "--shortstat", `${against}...HEAD`]);
  const number = (pattern: RegExp) => Number(pattern.exec(stat)?.[1] ?? 0);
  return {
    head, dirty: await changes(folder), otherBranch: current === branch ? null : current ?? "no branch",
    commits: Number((await git(folder, ["rev-list", "--count", `${against}..HEAD`])).trim()),
    files: number(/(\d+) files? changed/), added: number(/(\d+) insertion/), removed: number(/(\d+) deletion/),
  };
}

/** worker = the thread can sort it out in its own folder; user = something in the user's folder is in the way. */
export type MergeResult = { done: true } | { done: false; who: "worker" | "user"; problem: string };
/**
 * Brings the branch up to date inside the worktree first, so conflicts can only appear there. The user's folder then just moves
 * forward to the finished result, which Git refuses, changing nothing, if that would overwrite an uncommitted change.
 */
export async function mergeWorktree(w: { repo: string; path: string; branch: string; target: string }): Promise<MergeResult> {
  const current = await line(w.repo, ["symbolic-ref", "-q", "--short", "HEAD"]);
  if (current !== w.target) return { done: false, who: "user", problem: `${w.repo} is on ${current ? `branch ${current}` : "no branch"} now, not on ${w.target}. Switch it back to ${w.target} first` };
  if (!await ok(w.path, ["merge-base", "--is-ancestor", `refs/heads/${w.target}`, "HEAD"])) {
    try {
      await git(w.path, [...await identity(w.path), "merge", "--no-edit", "--no-autostash", `refs/heads/${w.target}`, "-m", `Merge branch '${w.target}' into ${w.branch}`], { timeout: SLOW });
    } catch (error) {
      const conflicts = list(await git(w.path, ["diff", "--name-only", "--diff-filter=U", "-z"]).catch(() => ""));
      await git(w.path, ["merge", "--abort"]).catch(() => {});
      return { done: false, who: "worker", problem: conflicts.length ? `${w.target} has changed since, and both sides edited: ${conflicts.slice(0, 20).join(", ")}` : `Git could not merge ${w.target} into this branch. ${(error as GitError).stderr || (error as Error).message}` };
    }
  }
  try { await git(w.repo, ["merge", "--ff-only", "--no-autostash", `refs/heads/${w.branch}`], { timeout: SLOW }); } catch (error) {
    const detail = (error as GitError).stderr || (error as Error).message;
    const files = detail.split("\n").filter((l) => l.startsWith("\t")).map((l) => l.trim());
    return { done: false, who: "user", problem: files.length ? `${w.repo} has changes that are not committed, and the merge would overwrite them: ${files.slice(0, 10).join(", ")}. Commit or stash them first` : `Git refused the merge in ${w.repo}: ${detail.slice(0, 400)}` };
  }
  return { done: true };
}
/** Saves everything in one last commit, so a discarded branch can be brought back by its ID until Git cleans up. */
export async function lastCommit(folder: string): Promise<string | null> {
  try {
    if ((await changes(folder)).length) {
      await git(folder, ["add", "-A"]);
      await git(folder, [...await identity(folder), "-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", "Changes left when the thread was discarded"]);
    }
  } catch {}
  return line(folder, ["rev-parse", "HEAD"]);
}
