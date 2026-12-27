import type { Profile, WorktreeScope } from "#agy-policy";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

/**
 * The entry that both permission settings need in AGY's own hooks file. AGY has no per-session place for it, so the entry is
 * global, and does nothing unless the marker that the ACP client sets is present. Only /project agy setup and remove change
 * the file, after the user has seen the change. AGY ignores a hook that fails, so its command fails closed with `deny` and is
 * tried before every session.
 */
export const HOOK = "pi-projects-permissions";
export const HOOK_TIMEOUT = 3600;
export const agyHooksFile = (): string => path.join(homedir(), ".gemini", "config", "hooks.json");
const agySettings = (): string => path.join(homedir(), ".gemini", "antigravity-cli", "settings.json");
const SETUP = "/project agy setup";
const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** Outside Projects sessions this prints {} and starts nothing. When the program fails or prints nothing, the action is denied. */
export function hookCommand(node = process.execPath, script = fileURLToPath(new URL("../../bin/pi-project-agy-hook.js", import.meta.url))): string {
  return `if [ -z "$PI_PROJECTS_AGY_PROFILE" ]; then echo '{}'; elif out=$(${quote(node)} ${quote(script)} 2>/dev/null) && [ -n "$out" ]; then printf '%s' "$out"; else echo '{"decision":"deny","reason":"The Pi Projects permission check failed, so this action was blocked."}'; fi`;
}
const entry = (command: string) => ({ PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command, timeout: HOOK_TIMEOUT }] }] });
const snippet = (value: unknown) => `  ${JSON.stringify(HOOK)}: ${JSON.stringify(value, null, 2).replaceAll("\n", "\n  ")}`;
/** Pi and its supervisor may run on different Node programs, so an entry with another one that still exists is fine too. */
function currentCommand(saved: any): string {
  const command = saved?.PreToolUse?.[0]?.hooks?.[0]?.command;
  const node = typeof command === "string" ? /out=\$\('([^']+)' /.exec(command)?.[1] : undefined;
  return node && path.isAbsolute(node) && existsSync(node) && command === hookCommand(node) ? command : hookCommand();
}

const read = (file: string): string | null => {
  try { return readFileSync(file, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !isLink(file)) return null;
    throw new Error(`${file} cannot be read`);
  }
};
const isLink = (file: string) => { try { return lstatSync(file).isSymbolicLink(); } catch { return false; } };
function parse(file: string, text: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {}
  throw new Error(`${file} is not a valid JSON object. Projects did not change it. Correct it first`);
}

export interface HookChange { file: string; before: string | null; after: string | null; text: string; rewrites: boolean }
/** What setup (or remove) would do to the hooks file. Undefined when there is nothing to do. Writes nothing. */
export function planHook(remove = false): HookChange | undefined {
  const file = agyHooksFile(), before = read(file);
  // An empty file has no hooks, and is what AGY itself creates for some of its settings.
  const blank = before === null || !before.replace(/^\uFEFF/, "").trim();
  const now = blank ? {} : parse(file, before);
  const own = Object.hasOwn(now, HOOK), fresh = entry(currentCommand(now[HOOK]));
  if (remove ? !own : own && isDeepStrictEqual(now[HOOK], fresh)) return undefined;
  const text = snippet(remove ? now[HOOK] : fresh), { [HOOK]: _, ...others } = now;
  const wanted = remove ? others : { ...others, [HOOK]: fresh };
  const alone = `{\n${text}\n}\n`;
  const good = (after: string) => { try { return isDeepStrictEqual(parse(file, after), wanted); } catch { return false; } };
  // Keep every other character of the file as it is, whenever that is possible.
  let after: string | null | undefined;
  if (blank) after = alone;
  else if (remove && before === alone) after = null;
  else if (remove) after = [`,\n${text}`, `\n${text},`, `\n${text}`].map((part) => before.replace(part, () => "")).find(good);
  else if (!own) {
    const end = before.lastIndexOf("}"), head = before.slice(0, end).trimEnd();
    after = [`${head}${Object.keys(now).length ? "," : ""}\n${text}${before.slice(head.length)}`].find(good);
  }
  return { file, before, after: after === undefined ? `${JSON.stringify(wanted, null, 2)}\n` : after, text, rewrites: after === undefined };
}
/** Call this only after the user has confirmed exactly this change. */
export function applyHook(change: HookChange): void {
  if (read(change.file) !== change.before) throw new Error(`${change.file} changed while you were confirming. Nothing was changed. Try again`);
  if (change.after === null) return rmSync(change.file);
  mkdirSync(path.dirname(change.file), { recursive: true, mode: 0o700 });
  const target = change.before === null ? change.file : realpathSync(change.file); // Keep a link to a file kept elsewhere.
  const temporary = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, change.after, { mode: 0o600, flag: "wx" });
    if (change.before !== null) chmodSync(temporary, statSync(target).mode & 0o777);
    renameSync(temporary, target);
  } catch (error) { rmSync(temporary, { force: true }); throw error; }
}

/** Compares files only. `cwd` is the session's folder, whose own hooks could replace ours. */
export function checkHookFiles(cwd?: string): void {
  const file = agyHooksFile();
  let change: HookChange | undefined;
  try { change = planHook(); } catch (error) { throw new Error(`${(error as Error).message}, then run ${SETUP}.`); }
  if (change) throw new Error(`The Projects entry in ${file} is ${change.before?.includes(`"${HOOK}"`) ? "changed or out of date" : "missing"}, so AGY would not ask as you chose. Run ${SETUP}.`);
  for (let dir = cwd; dir; dir = path.dirname(dir) === dir ? undefined : path.dirname(dir)) for (const name of [".agents", ".agent"]) {
    const local = path.join(dir, name, "hooks.json");
    if (existsSync(local) && read(local)?.includes(HOOK)) throw new Error(`${local} has its own ${HOOK} entry, which could switch off the one you confirmed. Remove it first.`);
  }
  const settings = agySettings(), text = read(settings);
  if (text?.trim() && parse(settings, text).toolPermission === "always-proceed")
    throw new Error(`AGY is set to act without asking ("toolPermission": "always-proceed" in ${settings}). Change that in AGY first.`);
}

function tryHook(command: string, name: string, folder: string, profile?: Profile, worktree?: WorktreeScope, commandLine = "true"): Promise<string | undefined> {
  return new Promise((resolve) => {
    // The same shell and environment that AGY gives it.
    const child = spawn("/bin/sh", ["-c", command], { stdio: ["pipe", "pipe", "ignore"], timeout: 10_000, killSignal: "SIGKILL", env: {
      HOME: homedir(), PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8",
      ...(profile ? {
        PI_PROJECTS_AGY_PROFILE: profile, PI_PROJECTS_AGY_FOLDER: folder,
        ...(worktree ? { PI_PROJECTS_AGY_WORKTREE: worktree.root, ...(worktree.repo ? { PI_PROJECTS_AGY_REPO: worktree.repo } : {}) } : {}),
      } : {}),
    } });
    let output = "";
    child.stdin.on("error", () => {}).end(JSON.stringify({ toolCall: { id: "check", name, args: { Path: path.join(folder, "check.txt"), CommandLine: commandLine } }, cwd: folder }));
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    child.on("error", () => resolve(undefined)).on("close", (code) => {
      try { resolve(code === 0 ? JSON.parse(output).decision ?? "none" : undefined); } catch { resolve(undefined); }
    });
  });
}
/** Also runs the entry's own command with sample actions. Nothing is changed and AGY is not started. */
export async function checkHook(profile: Profile, cwd: string, worktree?: WorktreeScope): Promise<void> {
  checkHookFiles(cwd);
  const command = currentCommand(parse(agyHooksFile(), read(agyHooksFile()) ?? "")[HOOK]);
  const freeInWorktree = profile === "project-edits" && !!worktree;
  const expected = [
    "none",
    profile === "ask-first" ? "deny" : freeInWorktree ? "allow" : "none",
    freeInWorktree ? "allow" : "deny",
    "deny",
    "none",
  ];
  const got = await Promise.all([
    tryHook(command, "read_file", cwd, profile, worktree),
    tryHook(command, "write_file", cwd, profile, worktree),
    tryHook(command, "run_command", cwd, profile, worktree, "true"),
    tryHook(command, "run_command", cwd, profile, worktree, "git push"),
    tryHook(command, "run_command", cwd),
  ]);
  if (!isDeepStrictEqual(got, expected)) throw new Error(`The Projects check that AGY runs before each action does not work, so AGY was not started. Build or install Projects again, then run ${SETUP}.`);
}
