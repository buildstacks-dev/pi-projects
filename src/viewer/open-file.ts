import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import { which } from "../config/preflight.js";
import type { EditorChoice } from "./editors.js";

export interface OpenOptions { edit?: boolean; platform?: string; rexBin?: string; rexBlock?: string; opener?: string; editor?: EditorChoice }

const run = (bin: string, args: string[]) => new Promise<{ ok: boolean; out: string; problem: string }>((resolve) => {
  execFile(bin, args, { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) =>
    resolve({ ok: !error, out: stdout, problem: error ? stderr.trim() || error.message : "" }));
});

/** Opening one of these would run it. Workers publish files, so these are only shown in their folder. */
function runs(file: string): boolean {
  if (/\.(app|command|tool|terminal|workflow|action|scpt|scptd|applescript|pkg|mpkg|dmg|jar|desktop|webloc|inetloc|fileloc|url)$/i.test(file)) return true;
  const info = statSync(file);
  return info.isFile() && (info.mode & 0o111) !== 0;
}

/** Is the Rex app that shows this pane running on this Mac? A pane reached over SSH belongs to an app somewhere else. */
async function shownHere(rex: string, block: string): Promise<boolean> {
  const apps = async (...args: string[]) => {
    try { return JSON.parse((await run(rex, ["client", "ls", ...args, "--json"])).out).clients.filter((c: any) => c.info?.kind === "app"); } catch { return []; }
  };
  try {
    // Like `rex open`: the app showing this pane, or else any connected one.
    const attached = await apps("-s", block);
    for (const { principal } of attached.length ? attached : await apps()) {
      const pid = principal?.transport === "unix" ? Number(principal.pid) : 0;
      if (pid > 0 && /\/Rex\.app\/Contents\/MacOS\//.test((await run("/bin/ps", ["-o", "comm=", "-p", String(pid)])).out)) return true;
    }
  } catch {}
  return false;
}

/** Opens a file or folder on the computer the user is sitting at. Resolves to what to tell them; rejects with the reason it failed. */
export async function openFile(file: string, o: OpenOptions = {}): Promise<string> {
  const { edit = false, platform = process.platform, rexBin = process.env.REX_BIN, rexBlock = process.env.REX_BLOCK } = o;
  const mac = platform === "darwin";
  try { statSync(file); } catch { throw new Error(`${file} no longer exists`); }

  const folder = statSync(file).isDirectory();
  if (rexBin && rexBlock && !(mac && await shownHere(rexBin, rexBlock))) {
    // Rex sends files, not folders. Without an app on another computer this one is where the user is.
    if (folder && (await run(rexBin, ["client", "ls", "-s", rexBlock, "--quiet"])).out.trim()) throw new Error(`Rex cannot send a folder to another computer. It is at ${file}`);
  }
  if (!folder && rexBin && rexBlock && !(mac && await shownHere(rexBin, rexBlock))) {
    const sent = await run(rexBin, ["open", file]);
    // `rex open` downloads a copy to the other computer, so changes made there stay there.
    if (sent.ok) return edit ? `Opened a copy. To change the original, edit ${file}` : `Opened ${path.basename(file)}`;
    // Rex refuses files that are already on the user's own computer, and cannot send any without its app. Those are opened below.
    if (!/only from a terminal on another computer|no app client is connected/i.test(sent.problem)) throw new Error(sent.problem);
  }

  if (o.editor) {
    const [program, ...args] = o.editor.open;
    const opened = await run(program!, [...args, file]);
    if (!opened.ok) throw new Error(opened.problem);
    return `Opened ${path.basename(file)} in ${o.editor.name}`;
  }
  const bin = o.opener ?? which(mac ? "open" : "xdg-open");
  if (!bin) throw new Error(`no program to open files was found. It is at ${file}`);
  if (runs(file)) {
    const shown = await run(bin, mac ? ["-R", file] : [path.dirname(file)]);
    if (!shown.ok) throw new Error(shown.problem);
    return `${path.basename(file)} could run code, so it is shown in its folder instead`;
  }
  let opened = await run(bin, edit && mac ? ["-t", file] : [file]);
  if (!opened.ok && mac && !edit && /No application/i.test(opened.problem)) opened = await run(bin, ["-t", file]);
  if (!opened.ok) throw new Error(opened.problem);
  return `Opened ${path.basename(file)}`;
}
