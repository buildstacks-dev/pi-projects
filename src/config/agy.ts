import { createTask, isProfile, type Profile } from "#agy-client";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The user's own AGY setup, in Pi's agent folder and so shared by all projects. Only /project agy writes it, after the user has
 * confirmed the path and chosen when AGY asks. It is never read from a project folder, and no tool or supervisor operation can change it.
 */
export interface AgyCatalog { binary: string; models: string[]; at: number }
export interface AgySettings { binary?: string; permissions?: Profile; catalog?: AgyCatalog }
export interface AgySetup { binary: string; permissions: Profile; source: "environment" | "saved" }

/** The two settings, in the words the user sees. The user picks one; there is no default. */
export const AGY_PROFILES: Record<Profile, { label: string; text: string }> = {
  "project-edits": { label: "Project edits allowed", text: "AGY changes files in the thread's folder without asking, and in a worktree also runs commands contained in that worktree. Commands without a worktree, actions outside the folder, git push, hooks, and other tools that can act still ask." },
  "ask-first": { label: "Ask before every edit and command", text: "AGY asks before each file change, command and other tool that can act." },
};

export const AGY_SETUP = "/project agy setup";
export const agySettingsFile = (agentDir: string): string => path.join(agentDir, "pi-projects-agy.json");
export const isAgy = (model: string | null | undefined): model is `agy/${string}` => model?.startsWith("agy/") === true;
/** What the ACP client accepts. The list comes from another program and ends up in prompts, so nothing else is kept. */
const MODEL = /^[a-zA-Z0-9][\w.:/@+-]{0,127}$/;
const MAX_MODELS = 200;

/** Resolves links, so what the user confirms is the file that runs. */
export function checkAgyBinary(file: string): string {
  if (!path.isAbsolute(file)) throw new Error(`${file || "An empty path"} is not an absolute path`);
  let real: string;
  try {
    real = realpathSync(file);
    if (!statSync(real).isFile()) throw new Error();
    accessSync(real, constants.X_OK);
  } catch { throw new Error(`${file} is unavailable or not a program`); }
  if (path.basename(real) !== "agy") throw new Error(`${real} is not named agy`);
  return real;
}

/** Looks only; it never runs or downloads anything. */
export function findAgy(env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const dir of [...(env.PATH ?? "").split(path.delimiter), path.join(homedir(), ".local", "bin")]) {
    if (!path.isAbsolute(dir)) continue;
    try { return checkAgyBinary(path.join(dir, "agy")); } catch {}
  }
  return undefined;
}

export function readAgySettings(agentDir: string): AgySettings {
  const file = agySettingsFile(agentDir);
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`The AGY setup in ${file} cannot be read. Run ${AGY_SETUP}.`);
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0) throw new Error();
    const saved = JSON.parse(readFileSync(fd, "utf8"));
    if (saved?.version !== 1 || (saved.binary !== undefined && typeof saved.binary !== "string") ||
      (saved.permissions !== undefined && !isProfile(saved.permissions))) throw new Error();
    const c = saved.catalog;
    const catalog = typeof c?.binary === "string" && Array.isArray(c.models) && Number.isFinite(c.at)
      ? { binary: c.binary, at: c.at, models: usable(c.models) } : undefined;
    return { binary: saved.binary, permissions: saved.permissions, catalog };
  } catch { throw new Error(`The AGY setup in ${file} is damaged or can be changed by others. Run ${AGY_SETUP}.`); } finally { closeSync(fd); }
}
function write(agentDir: string, settings: AgySettings): void {
  const file = agySettingsFile(agentDir), temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(temporary, `${JSON.stringify({ version: 1, ...settings }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } catch (error) { rmSync(temporary, { force: true }); throw error; }
}
const usable = (models: readonly unknown[]): string[] =>
  [...new Set(models.filter((id): id is string => typeof id === "string" && MODEL.test(id)))].slice(0, MAX_MODELS);

/** Call this only after the user has confirmed exactly this path and chosen this setting. */
export function saveAgy(agentDir: string, confirmed: string, permissions: Profile): void {
  if (checkAgyBinary(confirmed) !== confirmed) throw new Error(`${confirmed} changed while you were confirming it. Nothing was saved.`);
  let catalog: AgyCatalog | undefined;
  try { catalog = readAgySettings(agentDir).catalog; } catch {} // Setup is also how a damaged file is repaired.
  write(agentDir, { binary: confirmed, permissions, catalog: catalog?.binary === confirmed ? catalog : undefined });
}
/** Forgets the choice, so AGY cannot start until the user sets it up again. */
export function forgetAgyPermissions(agentDir: string): void {
  const { permissions, ...rest } = readAgySettings(agentDir);
  if (permissions) write(agentDir, rest);
}
export function saveAgyModels(agentDir: string, binary: string, models: readonly string[]): string[] {
  const kept = usable(models);
  write(agentDir, { ...readAgySettings(agentDir), catalog: { binary, models: kept, at: Date.now() } });
  return kept;
}

/** Read again for every new session, so a running supervisor sees a changed setup. A set variable wins, even when it is wrong. */
export function resolveAgy(agentDir: string, env: NodeJS.ProcessEnv = process.env): AgySetup {
  const { PI_PROJECTS_AGY_BIN: override, PI_PROJECTS_AGY_PERMISSIONS: policy } = env;
  // The older values "request-review" and "default" promised a question that AGY does not ask, so they are refused too.
  if (policy !== undefined && !isProfile(policy))
    throw new Error("PI_PROJECTS_AGY_PERMISSIONS must be project-edits or ask-first. Correct or unset it, then start Pi and the project again.");
  const chosen = (): Profile => {
    const permissions = policy ?? readAgySettings(agentDir).permissions;
    if (!permissions) throw new Error(`You have not chosen when AGY must ask you. Run ${AGY_SETUP}.`);
    return permissions;
  };
  if (override !== undefined) {
    let binary: string;
    try { binary = checkAgyBinary(override); } catch (error) {
      throw new Error(`PI_PROJECTS_AGY_BIN must be the absolute path of agy: ${(error as Error).message}. Unset it to use ${AGY_SETUP}.`);
    }
    return { binary, permissions: chosen(), source: "environment" };
  }
  const { binary } = readAgySettings(agentDir);
  if (!binary) throw new Error(`AGY is not set up. Run ${AGY_SETUP}, then try again.`);
  let real: string;
  try { real = checkAgyBinary(binary); } catch (error) { throw new Error(`${(error as Error).message}. Run ${AGY_SETUP}.`); }
  if (real !== binary) throw new Error(`${binary} now leads to ${real}. Run ${AGY_SETUP} to confirm it.`);
  return { binary, permissions: chosen(), source: "saved" };
}

/** The models the user last listed for the program that would run now. Empty means unknown, not none. */
export function knownAgyModels(agentDir: string, env: NodeJS.ProcessEnv = process.env): { problem?: string; setup?: AgySetup; models: string[]; at?: number } {
  try {
    const setup = resolveAgy(agentDir, env);
    const { catalog } = readAgySettings(agentDir);
    return catalog?.binary === setup.binary ? { setup, models: catalog.models, at: catalog.at } : { setup, models: [] };
  } catch (error) { return { problem: (error as Error).message, models: [] }; }
}

/** Starts AGY, reads the models it offers and ends it. Sends no prompt. Runs in an empty folder, away from the user's files. */
export async function discoverAgyModels(binary: string): Promise<readonly string[]> {
  const cwd = mkdtempSync(path.join(realpathSync(tmpdir()), "pi-projects-agy-"));
  const task = createTask((event) => { if (event.type === "permission") task.respond(event.requestId, { outcome: "dismissed" }); });
  let models: readonly string[];
  try { ({ models } = await task.start({ binary, permissions: "ask-first", cwd })); } finally {
    await task.dispose(); // Rejects when the process may still be there, and then its folder stays too.
    rmSync(cwd, { recursive: true, force: true });
  }
  return models;
}

/** The same, from inside Pi. See bin/pi-project-agy-models.ts. */
export async function listAgyModels({ binary }: AgySetup): Promise<string[]> {
  const script = fileURLToPath(new URL("../../bin/pi-project-agy-models.js", import.meta.url));
  const child = spawn(process.execPath, [script, binary], { stdio: ["pipe", "pipe", "ignore"] });
  child.stdin.on("error", () => {});
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  await new Promise<void>((resolve, reject) => { child.once("error", reject); child.once("close", () => resolve()); });
  let result: { models?: string[]; error?: string } = {};
  try { result = JSON.parse(output); } catch {}
  if (!result.models) throw new Error(result.error ?? "it ended unexpectedly");
  return result.models;
}
