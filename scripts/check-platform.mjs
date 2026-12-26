// Install-time gate. Must stay dependency-free and runnable on any Node version.
import { execFileSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function checkPlatform({ platform = process.platform, version = process.versions.node } = {}) {
  if (platform !== "darwin" && platform !== "linux")
    return `pi-projects supports macOS and Linux only (current OS: ${platform}).`;
  const [major, minor] = version.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 19))
    return `pi-projects requires Node.js >= 22.19.0 (current: ${version}).`;
  const emitWarning = process.emitWarning;
  process.emitWarning = (warning, ...rest) => { if (!String(warning).includes("SQLite is an experimental feature")) emitWarning.call(process, warning, ...rest); };
  try {
    const { DatabaseSync } = await import("node:sqlite");
    if (typeof DatabaseSync !== "function") throw new Error("DatabaseSync missing");
  } catch (error) {
    return `pi-projects requires the built-in node:sqlite module (${error.message}).`;
  } finally { process.emitWarning = emitWarning; }
  return undefined;
}

function rexFound() {
  if (process.env.REX_BIN) return true;
  try { execFileSync("which", ["rex"], { stdio: "ignore" }); return true; } catch {}
  const helper = "Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex";
  return ["/Applications/" + helper, path.join(homedir(), "Applications", helper),
    path.join(homedir(), ".local/bin/rex"), "/usr/local/bin/rex", "/usr/bin/rex"].some((file) => {
    try { accessSync(file, constants.X_OK); return true; } catch { return false; }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const problem = await checkPlatform();
  if (problem) { console.error(problem); process.exit(1); }
  if (!rexFound())
    console.warn("pi-projects: Rex was not found. Panes and tabs need it: https://www.superlogical.com/rex");
}
