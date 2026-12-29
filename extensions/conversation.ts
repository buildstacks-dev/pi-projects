import { readFileSync } from "node:fs";
import { realOrSelf } from "../src/config/paths.js";

interface Line { type?: unknown; id?: unknown; parentId?: unknown; version?: unknown; cwd?: unknown }

/**
 * Why the project in `root` cannot go on in this saved conversation, or undefined if it can. Pi itself skips lines it cannot
 * read and shows what is left, so damage is looked for here. The file is only read, never repaired.
 */
export function whyNotResume(file: string, root: string): string | undefined {
  let lines: string[];
  try { lines = readFileSync(file, "utf8").split("\n").filter((line) => line.trim()); } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "was never saved or is gone" : "cannot be read";
  }
  const entries: Line[] = [];
  for (const line of lines) try { const entry = JSON.parse(line); if (entry && typeof entry === "object") entries.push(entry); } catch {}
  const [header, ...rest] = entries;
  if (header?.type !== "session" || typeof header.id !== "string") return "cannot be read";
  if (realOrSelf(String(header.cwd)) !== root) return "belongs to another folder";
  if (!rest.length) return lines.length > 1 ? "is damaged" : undefined;
  // Each entry names the one before it. A gap would hide everything above it. Files from before version 2 have no such links.
  if (Number(header.version ?? 1) < 2) return entries.length < lines.length ? "is damaged" : undefined;
  const parents = new Map(rest.map((entry) => [entry.id, entry.parentId]));
  // A last line that was cut off by a crash costs only that entry, so the conversation is still worth going back to.
  for (let id = rest.at(-1)!.id; id; ) {
    if (!parents.has(id)) return "is damaged";
    const parent = parents.get(id);
    parents.delete(id); // A loop would otherwise never end.
    id = parent;
  }
  return undefined;
}
