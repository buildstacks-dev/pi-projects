import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ProjectPaths } from "../config/paths.js";
import { type MemoryView, WireError } from "../protocol/wire.js";

function write(file: string, content: string): void {
  writeFileSync(`${file}.tmp`, content, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}
export function listMemory(paths: ProjectPaths): MemoryView[] {
  let names: string[] = [];
  try { names = readdirSync(paths.memory); } catch {}
  return names.filter((n) => n.endsWith(".md") && n !== "INDEX.md").sort().map((name) => {
    const file = path.join(paths.memory, name);
    const title = /^#\s+(.+)$/m.exec(readFileSync(file, "utf8").slice(0, 500))?.[1] ?? name.slice(0, -3);
    return { slug: name.slice(0, -3), title, path: file, updatedAt: statSync(file).mtimeMs };
  });
}
const indexText = (paths: ProjectPaths) => listMemory(paths).map((m) => `- ${m.title} (${m.slug}.md)`).join("\n") + "\n";
/** The index, "" when there are no notes, or undefined when it cannot be read, which is not the same. */
export function readMemoryIndex(paths: ProjectPaths): string | undefined {
  try { return readFileSync(paths.memoryIndex, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
  }
  try { readdirSync(paths.memory); return indexText(paths).trim(); } catch { return undefined; }
}
function checkSlug(input: unknown): string {
  const slug = String(input ?? "");
  if (!/^[a-z0-9-]{1,80}$/.test(slug)) throw new WireError("BAD_REQUEST", "slug may use only a-z, 0-9 and -");
  // On a disk that ignores case, index.md is INDEX.md.
  if (slug === "index") throw new WireError("BAD_REQUEST", "index is reserved for the list of notes; use another slug");
  return slug;
}
export function updateMemory(paths: ProjectPaths, input: { slug: unknown; title: unknown; content: unknown }, source: string): { slug: string; path: string } {
  const slug = checkSlug(input.slug);
  const title = String(input.title ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  const content = String(input.content ?? "").slice(0, 8000);
  if (!title || !content.trim()) throw new WireError("BAD_REQUEST", "title and content are required");
  mkdirSync(paths.memory, { recursive: true, mode: 0o700 });
  const file = path.join(paths.memory, `${slug}.md`);
  write(file, `# ${title}\n\n${content.trim()}\n\n_Source: ${source}, ${new Date().toISOString().slice(0, 10)}_\n`);
  write(paths.memoryIndex, indexText(paths));
  return { slug, path: file };
}
/** Takes a note out of the index and moves it to memory/retired/. Each retirement gets its own file, so reusing a slug loses nothing. */
export function retireMemory(paths: ProjectPaths, input: { slug: unknown }): { slug: string; path: string } {
  const slug = checkSlug(input.slug);
  const file = path.join(paths.memory, `${slug}.md`);
  if (!existsSync(file)) throw new WireError("NOT_FOUND", `No note ${slug}`);
  const dir = path.join(paths.memory, "retired");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const base = path.join(dir, `${slug}.${new Date().toISOString().replace(/[:.]/g, "-")}`);
  let target = `${base}.md`;
  for (let n = 2; existsSync(target); n++) target = `${base}-${n}.md`;
  renameSync(file, target);
  write(paths.memoryIndex, indexText(paths));
  return { slug, path: target };
}
