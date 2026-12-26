import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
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
export function updateMemory(paths: ProjectPaths, input: { slug: unknown; title: unknown; content: unknown }, source: string): { slug: string; path: string } {
  const slug = String(input.slug ?? "");
  if (!/^[a-z0-9-]{1,80}$/.test(slug)) throw new WireError("BAD_REQUEST", "slug may use only a-z, 0-9 and -");
  const title = String(input.title ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  const content = String(input.content ?? "").slice(0, 8000);
  if (!title || !content.trim()) throw new WireError("BAD_REQUEST", "title and content are required");
  mkdirSync(paths.memory, { recursive: true, mode: 0o700 });
  const file = path.join(paths.memory, `${slug}.md`);
  write(file, `# ${title}\n\n${content.trim()}\n\n_Source: ${source}, ${new Date().toISOString().slice(0, 10)}_\n`);
  write(paths.memoryIndex, listMemory(paths).map((m) => `- ${m.title} (${m.slug}.md)`).join("\n") + "\n");
  return { slug, path: file };
}
