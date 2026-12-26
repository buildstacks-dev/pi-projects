import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

// What AGY may do without asking the user. The PreToolUse hook (before an
// action) and the client's check (after AGY reports it) both use this file.
export const profiles = ['project-edits', 'ask-first'] as const;
export type Profile = typeof profiles[number];
export function isProfile(value: unknown): value is Profile { return profiles.includes(value as Profile); }

export type Action = Readonly<{ name?: string; kind?: string; paths: readonly unknown[]; args?: Record<string, unknown> }>;

// Reading, searching and talking. AGY's own rules still apply to these, such
// as its question before it reads outside the folder. Everything that is not
// listed needs a question, including tools that a later AGY adds.
const free = new Set(['read_file', 'view_file', 'list_dir', 'grep_search', 'find_by_name', 'codebase_search', 'search_web',
  'read_url', 'read_url_content', 'view_content_chunk', 'list_resources', 'read_resource', 'ask_question', 'update_steps',
  'send_message', 'manage_subagents']);
const edits = new Set(['write_file', 'edit_file']);
const freeKinds = new Set(['read', 'search', 'think', 'fetch']);
const editKinds = new Set(['edit', 'delete', 'move']);
// Changing these can change the rules themselves, or run code later.
const guarded = new Set(['.git', '.agents', '.agent', '.gemini']);

export function isCommand({ name, kind }: Action) {
  return name ? name === 'run_command' || name === 'manage_task' || (kind === 'execute' && !free.has(name)) : kind === 'execute';
}
export function isEdit({ name, kind }: Action) { return name ? edits.has(name) || editKinds.has(kind!) : editKinds.has(kind!); }

// Follows links in the part that exists. Undefined when it cannot tell.
function actual(path: string): string | undefined {
  let rest = '';
  for (let at = path; ;) {
    try { return join(realpathSync(at), rest); } catch {}
    try { lstatSync(at); return; } catch {} // a dangling link or unreadable
    const up = dirname(at);
    if (up === at) return;
    rest = join(basename(at), rest);
    at = up;
  }
}
function inside(value: unknown, cwd: string, root: string, guard: boolean): boolean {
  if (typeof value !== 'string' || !value || value.startsWith('~') || /^[a-z][\w+.-]*:/i.test(value) || value.split(/[\\/]/).includes('..')) return false;
  const path = actual(resolve(cwd, value)), base = actual(root);
  if (!path || !base) return false;
  const rel = relative(base, path);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  return !guard || !rel.split(sep).some(part => guarded.has(part.toLowerCase()));
}

/** `notes` is where AGY keeps its own plans and notes for a conversation. */
export function mayRunUnasked(action: Action, profile: Profile, cwd: string, notes?: string): boolean {
  const { name, kind, paths, args } = action;
  if (name === 'manage_task') return ['list', 'status', 'kill'].includes(args?.Action as string);
  if (isEdit(action)) {
    return profile === 'project-edits' && kind !== 'execute' && paths.length > 0 &&
      paths.every(path => inside(path, cwd, cwd, true) || (!!notes && inside(path, cwd, notes, false)));
  }
  if (isCommand(action)) return false;
  return name ? free.has(name) && (!kind || freeKinds.has(kind) || kind === 'other') : freeKinds.has(kind!);
}
