import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

export interface PreflightResult { ok: boolean; problem?: string }

export function checkRuntime(platform: string = process.platform, version: string = process.versions.node): PreflightResult {
  if (platform !== "darwin" && platform !== "linux")
    return { ok: false, problem: `pi-projects supports macOS and Linux only (current OS: ${platform}); extension disabled.` };
  const [major = 0, minor = 0] = version.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 19))
    return { ok: false, problem: `pi-projects requires Node.js >= 22.19.0 (current: ${version}); extension disabled.` };
  // Node 22 warns that SQLite is experimental, which would print over Pi's screen. Only that warning is dropped.
  const emitWarning = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: any[]) => {
    if (!String(warning).includes("SQLite is an experimental feature")) (emitWarning as any).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
    if (typeof DatabaseSync !== "function") throw new Error("DatabaseSync is missing");
  } catch (error) {
    return { ok: false, problem: `pi-projects could not load node:sqlite in Node ${version} (${(error as Error).message}); extension disabled.` };
  } finally { process.emitWarning = emitWarning; }
  return { ok: true };
}

export function isExecutable(file: string | undefined): file is string {
  if (!file) return false;
  try { accessSync(file, constants.X_OK); return true; } catch { return false; }
}

export function which(name: string): string | undefined {
  try {
    const found = execFileSync("which", [name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return isExecutable(found) ? found : undefined;
  } catch { return undefined; }
}

/** The `pi` executable used to start workers. `agentDir` is Pi's own agent directory. */
export function resolvePiBin(agentDir: string): string | undefined {
  const candidates = [process.env.PI_BIN, `${agentDir}/bin/pi`, which("pi"), process.argv[1]];
  return candidates.find((file) => isExecutable(file));
}

/** An absolute Node path: Rex starts viewers with --shell=none, and the supervisor outlives this process. */
export function resolveNodeBin(): string {
  return process.execPath;
}

/** Where Pi's own packages live: beside pi-coding-agent in Pi's installer layout, nested inside it after `npm install -g`. */
export function hostModulesDir(packageDir: string): string {
  const beside = path.resolve(packageDir, "../..");
  return [path.join(packageDir, "node_modules"), beside].find((dir) => existsSync(path.join(dir, "@earendil-works", "pi-tui"))) ?? beside;
}
