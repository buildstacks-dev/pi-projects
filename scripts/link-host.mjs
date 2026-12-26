// Development only: links the installed Pi's own packages into node_modules, so type-checking and tests use the real
// host packages without adding them to this package. Override the location with PI_HOST_NODE_MODULES.
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const has = (dir) => dir && existsSync(path.join(dir, "@earendil-works", "pi-coding-agent", "package.json"));

function find() {
  if (has(process.env.PI_HOST_NODE_MODULES)) return process.env.PI_HOST_NODE_MODULES;
  const install = path.join(process.env.PI_CODING_AGENT_DIR ?? path.join(homedir(), ".pi", "agent"), "install");
  try {
    const version = readFileSync(path.join(install, "current-version"), "utf8").trim();
    const dir = path.join(install, "releases", version, "node_modules");
    if (has(dir)) return dir;
  } catch {}
  try {
    const bin = realpathSync(execFileSync("which", ["pi"], { encoding: "utf8" }).trim());
    for (let dir = path.dirname(bin); dir !== path.dirname(dir); dir = path.dirname(dir)) {
      if (path.basename(dir) === "node_modules" && has(dir)) return dir;
      if (has(path.join(dir, "node_modules"))) return path.join(dir, "node_modules");
    }
  } catch {}
  return undefined;
}

const target = find();
if (!target) {
  console.error("Could not find an installed Pi. Install Pi 1.11.0+ or set PI_HOST_NODE_MODULES.");
  process.exit(1);
}
const modules = fileURLToPath(new URL("../node_modules", import.meta.url));
mkdirSync(modules, { recursive: true });
const scope = path.join(modules, "@earendil-works");
try { if (lstatSync(scope).isSymbolicLink()) rmSync(scope); } catch {}
mkdirSync(scope, { recursive: true });
// `npm install -g` nests Pi's other packages inside pi-coding-agent; Pi's own installer puts them side by side.
const nested = path.join(target, "@earendil-works", "pi-coding-agent", "node_modules");
for (const name of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-agent-core", "@earendil-works/pi-ai", "@earendil-works/pi-tui", "typebox"]) {
  const link = path.join(modules, name);
  const source = [path.join(nested, name), path.join(target, name)].find((dir) => existsSync(dir));
  if (!source) { console.error(`The installed Pi has no ${name}.`); process.exit(1); }
  try { if (lstatSync(link).isSymbolicLink()) rmSync(link); else continue; } catch {}
  symlinkSync(source, link);
}
