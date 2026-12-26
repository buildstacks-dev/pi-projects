import { createHash } from "node:crypto";
import { copyFileSync, existsSync, openSync, readSync, closeSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isInside, realOrSelf } from "../config/paths.js";
import type { Store } from "../db/store.js";
import { WireError } from "../protocol/wire.js";

export const MAX_BLOB = 25 * 1024 * 1024;
const MIME: Record<string, string> = {
  ".md": "text/markdown", ".markdown": "text/markdown", ".txt": "text/plain", ".log": "text/plain", ".json": "application/json",
  ".html": "text/html", ".csv": "text/csv", ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml", ".yaml": "text/yaml",
  ".yml": "text/yaml", ".ts": "text/plain", ".js": "text/plain", ".py": "text/plain", ".sh": "text/plain", ".toml": "text/plain",
};

/** Files that must never be copied into project storage, whoever asks. */
export function isSensitive(target: string): boolean {
  const name = path.basename(target).toLowerCase();
  if (name === ".env" || name.startsWith(".env.") || /\.(pem|key)$/.test(name) || name.includes("credentials")) return true;
  const home = realOrSelf(homedir());
  return [".ssh", ".aws"].some((dir) => isInside(target, path.join(home, dir)));
}

/** Resolves symlinks first, so a link inside the workspace cannot point outside it. */
export function checkedPath(input: string, base: string, roots: string[] | null): string {
  const absolute = path.resolve(base, input);
  let real: string;
  try { real = realpathSync(absolute); } catch { throw new WireError("NOT_FOUND", `No such file or folder: ${input}`); }
  if (isSensitive(absolute) || isSensitive(real)) throw new WireError("PATH_DENIED", `${path.basename(input)} looks like a secret and cannot be shared`);
  if (roots && !roots.some((root) => isInside(real, realOrSelf(root))))
    throw new WireError("PATH_DENIED", `${input} is outside the project's folders`, { outside: true });
  return real;
}

function snippet(file: string, mime: string): string | null {
  if (!mime.startsWith("text/") && mime !== "application/json") return null;
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(1024);
    const text = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8");
    return text.replace(/^[#\s>*-]+/, "").replace(/\s+/g, " ").trim().slice(0, 160) || null;
  } finally { closeSync(fd); }
}

export function storeBlob(objectsDir: string, data: Buffer): string {
  const digest = createHash("sha256").update(data).digest("hex");
  const target = path.join(objectsDir, digest);
  if (!existsSync(target)) writeFileSync(target, data, { mode: 0o600 });
  return digest;
}

export function stageArtifact(store: Store, objectsDir: string, input: {
  file: string; title: string; producer: "user" | "worker"; threadId: string | null; pinned: boolean;
}): { id: string; version: number } {
  const info = statSync(input.file);
  if (!info.isFile()) throw new WireError("BAD_REQUEST", `${input.file} is not a file`);
  let digest: string | null = null;
  if (info.size <= MAX_BLOB) {
    digest = createHash("sha256").update(readFileSync(input.file)).digest("hex");
    const target = path.join(objectsDir, digest);
    if (!existsSync(target)) copyFileSync(input.file, target);
  }
  const mime = MIME[path.extname(input.file).toLowerCase()] ?? "application/octet-stream";
  const previous = store.get(
    "SELECT id, MAX(version) AS version, MAX(pinned) AS pinned FROM artifacts WHERE source_path = ? AND producer_kind = ? AND producer_thread_id IS ? GROUP BY id",
    input.file, input.producer, input.threadId);
  const id: string = previous?.id ?? store.nextId("A");
  const version: number = (previous?.version ?? 0) + 1;
  store.run("INSERT INTO artifacts VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)", id, store.projectId, version, input.title, input.file, digest, mime,
    info.size, input.producer, input.threadId, input.pinned || previous?.pinned ? 1 : 0, snippet(input.file, mime), Date.now());
  store.emit("artifact_published", input.threadId, { id, version, title: input.title });
  return { id, version };
}
