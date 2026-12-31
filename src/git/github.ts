// GitHub CLI and Git remote helpers for optional /project deliver GitHub actions.
// Fixed argument arrays only, no shell. Issue, PR, review and comment text is sent through stdin and never in argv.
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { git, GitError, resolveCommit } from "./worktrees.js";

const SLOW = 10 * 60_000;

export type GithubErrorKind = "missing" | "auth" | "network" | "other" | "remote" | "unclear" | "secret";
export class GithubError extends Error {
  constructor(message: string, readonly kind: GithubErrorKind, readonly code: number | string | null = null, readonly stderr = "", readonly stdout = "") {
    super(message); this.name = "GithubError";
  }
}
export interface GhResult { stdout: string; stderr: string; code: number | null }
/** Growing pauses between retries/polls: base, 2x base, 4x base, capped at max. */
export function retryDelayMs(step: number, base: number, max: number): number {
  return Math.min(max, base * 2 ** Math.max(0, Math.min(step - 1, 10)));
}

const NETWORK = /\b(?:network|dial tcp|no such host|i\/o timeout|timeout|timed out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|TLS|temporary failure|could not resolve|bad gateway|service unavailable|gateway timeout|connection reset|connection refused|unexpected EOF|rate limit|secondary rate|HTTP 5\d\d)\b|^5\d\d\b/i;
const AUTH = /\b(?:not logged in|authentication|auth login|bad credentials|401|unauthorized|token expired|HTTP 401|HTTP 403|forbidden)\b/i;
const NO_CHECKS = /no checks reported|no check runs found|no status checks/i;

export function classifyGhError(prefix: string, code: number | string | null, stderr: string, stdout = ""): GithubError {
  const detail = (stderr.trim() || stdout.trim() || `exit ${String(code)}`).slice(0, 1200);
  if (NETWORK.test(stderr) || NETWORK.test(stdout)) return new GithubError(`${prefix}: GitHub could not be reached (${detail})`, "network", code, stderr, stdout);
  if (AUTH.test(stderr) || AUTH.test(stdout)) return new GithubError(`${prefix}: ${detail}`, "auth", code, stderr, stdout);
  return new GithubError(`${prefix}: ${detail}`, "other", code, stderr, stdout);
}

function ghEnv(): NodeJS.ProcessEnv {
  // Pin github.com explicitly: GH_HOST inherited from the shell must never move requests to another host.
  return { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1", LC_ALL: "C" };
}

/** Runs gh with fixed arguments. Text goes through stdin only. Tokens stay with gh. */
export function gh(cwd: string, args: string[], options: { input?: string; timeout?: number } = {}): Promise<GhResult> {
  return new Promise((resolve, reject) => {
    const child = execFile("gh", args, { cwd, env: ghEnv(), timeout: options.timeout ?? 120_000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const out = String(stdout ?? ""), err = String(stderr ?? "");
      if (!error) return resolve({ stdout: out, stderr: err, code: 0 });
      const e = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
      if (e.code === "ENOENT") return reject(new GithubError("GitHub CLI (gh) is not installed. Install gh and sign in before using GitHub deliveries.", "missing"));
      if (e.killed || e.signal) return reject(new GithubError("gh timed out talking to GitHub", "network", null, err, out));
      const code = typeof e.code === "number" ? e.code : null;
      reject(classifyGhError(`gh ${args[0] ?? ""} failed`, code, err, out));
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input ?? "");
  });
}

export interface GithubRemoteFacts { remote: string; remoteUrl: string; repo: string }
export function parseGithubRepoUrl(url: string): string | null {
  const raw = url.trim();
  const match = /^(?:https?:\/\/|ssh:\/\/|git:\/\/)(?:[^@/]+@)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(raw)
    ?? /^(?:[^@/]+@)?(?:www\.)?github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(raw);
  if (!match) return null;
  const owner = match[1]!, name = match[2]!;
  if (!owner || !name || owner === "." || owner === ".." || name === "." || name === "..") return null;
  return `${owner}/${name}`;
}
/** The repository and remote are fixed from the project's Git remotes. Ambiguity is an error, never a silent choice. */
export async function resolveGithubRemote(repo: string): Promise<GithubRemoteFacts> {
  let remotes: string[];
  try { remotes = (await git(repo, ["remote"])).split("\n").map((s) => s.trim()).filter(Boolean); }
  catch (error) { throw new GithubError(`Could not read the Git remotes in ${repo}: ${(error as Error).message}`, "remote"); }
  if (!remotes.length) throw new GithubError("This project has no Git remote. Add a GitHub remote before using GitHub deliveries.", "unclear");
  const remote = remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0]! : null;
  if (!remote) throw new GithubError(`The Git remote is unclear: this repository has several remotes (${remotes.join(", ")}) and no origin. Name the right one as origin before using GitHub deliveries.`, "unclear");
  let remoteUrl: string;
  try { remoteUrl = (await git(repo, ["config", "--get", `remote.${remote}.url`])).trim(); }
  catch { throw new GithubError(`The URL of remote ${remote} is unclear.`, "unclear"); }
  const parsed = parseGithubRepoUrl(remoteUrl);
  if (!parsed) throw new GithubError(`Remote ${remote} is not a GitHub repository (${remoteUrl}). Only github.com is supported.`, "remote");
  const pushRaw = await git(repo, ["config", "--get-all", `remote.${remote}.pushurl`]).catch(() => "");
  for (const pushUrl of pushRaw.split("\n").map((line) => line.trim()).filter(Boolean)) {
    const pushRepo = parseGithubRepoUrl(pushUrl);
    if (!pushRepo || pushRepo.toLowerCase() !== parsed.toLowerCase())
      throw new GithubError(`Remote ${remote} has a pushurl (${pushUrl}) that is not the same GitHub repository (${parsed}). Remove that pushurl or point it at the same repository before using GitHub deliveries.`, "unclear");
  }
  await verifyGithubRemoteDestination(repo, { remote, remoteUrl, repo: parsed });
  return { remote, remoteUrl, repo: parsed };
}
export async function currentRemoteUrl(repo: string, remote: string): Promise<string | null> {
  return git(repo, ["config", "--get", `remote.${remote}.url`]).then((s) => s.trim(), () => null);
}
export interface EffectiveRemoteUrls { fetch: string[]; push: string[] }
/** The URLs Git would actually contact after insteadOf / pushInsteadOf / pushurl rewriting. */
export async function effectiveRemoteUrls(repo: string, remote: string): Promise<EffectiveRemoteUrls> {
  const read = async (args: string[]) => {
    try { return (await git(repo, args)).split("\n").map((line) => line.trim()).filter(Boolean); } catch (error) { throw new GithubError(`Could not resolve remote ${remote} destinations: ${(error as Error).message}`, "unclear"); }
  };
  const fetchUrls = await read(["remote", "get-url", "--all", remote]);
  const pushUrls = await read(["remote", "get-url", "--push", "--all", remote]);
  if (!fetchUrls.length || !pushUrls.length) throw new GithubError(`The URLs of remote ${remote} are unclear.`, "unclear");
  return { fetch: fetchUrls, push: pushUrls };
}
/** Re-checks that the raw remote and every Git-rewritten fetch/push destination still point at the approved repo. */
export async function verifyGithubRemoteDestination(repo: string, facts: { remote: string; remoteUrl: string; repo: string }): Promise<EffectiveRemoteUrls> {
  const raw = await currentRemoteUrl(repo, facts.remote);
  if (raw !== facts.remoteUrl) throw new GithubError(`The Git remote ${facts.remote} changed from ${facts.remoteUrl} to ${raw ?? "(none)"}. The repository is fixed at the start, so Projects stopped acting.`, "unclear");
  const urls = await effectiveRemoteUrls(repo, facts.remote);
  for (const [kind, list] of [["fetch", urls.fetch], ["push", urls.push]] as const) {
    for (const url of list) {
      const dest = parseGithubRepoUrl(url);
      if (!dest || dest.toLowerCase() !== facts.repo.toLowerCase())
        throw new GithubError(`Git URL rewriting (insteadOf/pushInsteadOf/pushurl) sends ${kind} for ${facts.remote} to ${url}, which is not the approved GitHub repository ${facts.repo}. Remove that rule before using GitHub deliveries.`, "unclear");
    }
  }
  return urls;
}

/** Says before anything starts whether gh is installed and signed in. */
export async function checkGhAuth(cwd: string): Promise<void> {
  const result = await gh(cwd, ["auth", "status", "--hostname", "github.com"]).catch((error) => {
    if (error instanceof GithubError && error.kind === "missing") throw error;
    if (error instanceof GithubError && error.kind === "auth") return null;
    return error as GithubError;
  });
  if (result === null) throw new GithubError("GitHub CLI (gh) is not signed in to github.com. Run gh auth login --hostname github.com before using GitHub deliveries.", "auth");
  if (result instanceof GithubError) throw result;
}

export interface GithubIssueData { number: number; url: string; title: string; body: string; state: string; repo: string }
const ISSUE_FIELDS = "number,url,title,body,state";
export async function readIssue(cwd: string, repo: string, number: number): Promise<GithubIssueData> {
  const { stdout } = await gh(cwd, ["issue", "view", String(number), "--repo", repo, "--json", ISSUE_FIELDS]);
  let data: any;
  try { data = JSON.parse(stdout); } catch { throw new GithubError("gh returned an unreadable issue", "other"); }
  return { number: Number(data.number ?? number), url: String(data.url ?? `https://github.com/${repo}/issues/${number}`), title: String(data.title ?? ""), body: String(data.body ?? ""), state: String(data.state ?? "OPEN"), repo };
}

export interface GithubPrData {
  number: number; url: string; state: string; headRefName?: string; head: string; base: string;
  headRepo: string; isCrossRepository: boolean; title: string; body: string;
  mergeable?: string; mergeStateStatus?: string; mergedAt?: string | null; mergeCommit?: string | null;
}
const PR_FIELDS = "number,url,state,headRefName,headRefOid,baseRefName,headRepository,headRepositoryOwner,isCrossRepository,title,body,mergeable,mergeStateStatus,mergedAt,mergeCommit,closedAt";
export function parseGithubPr(raw: any, fallbackRepo: string): GithubPrData {
  const owner = typeof raw?.headRepositoryOwner === "string" ? raw.headRepositoryOwner : raw?.headRepositoryOwner?.login ?? raw?.headRepositoryOwner?.name ?? "";
  const name = typeof raw?.headRepository === "string" ? raw.headRepository : raw?.headRepository?.name ?? "";
  const headRepo = raw?.isCrossRepository === true && owner && name ? `${owner}/${name}` : (owner && name ? `${owner}/${name}` : fallbackRepo);
  const mergeCommit = typeof raw?.mergeCommit === "string" ? raw.mergeCommit : raw?.mergeCommit?.oid ?? null;
  return {
    number: Number(raw?.number ?? 0), url: String(raw?.url ?? ""), state: String(raw?.state ?? "").toUpperCase(),
    headRefName: raw?.headRefName ? String(raw.headRefName) : undefined,
    head: String(raw?.headRefOid ?? ""), base: String(raw?.baseRefName ?? ""),
    headRepo, isCrossRepository: raw?.isCrossRepository === true, title: String(raw?.title ?? ""), body: String(raw?.body ?? ""),
    mergeable: raw?.mergeable ? String(raw.mergeable).toUpperCase() : undefined,
    mergeStateStatus: raw?.mergeStateStatus ? String(raw.mergeStateStatus).toUpperCase() : undefined,
    mergedAt: raw?.mergedAt ? String(raw.mergedAt) : null, mergeCommit,
  };
}
export async function readPr(cwd: string, repo: string, number: number): Promise<GithubPrData> {
  const { stdout } = await gh(cwd, ["pr", "view", String(number), "--repo", repo, "--json", PR_FIELDS]);
  let data: any;
  try { data = JSON.parse(stdout); } catch { throw new GithubError("gh returned an unreadable pull request", "other"); }
  const pr = parseGithubPr(data, repo);
  if (!pr.number) pr.number = number;
  if (!pr.url) pr.url = `https://github.com/${repo}/pull/${number}`;
  return pr;
}
export async function listPrsForHead(cwd: string, repo: string, branch: string): Promise<GithubPrData[]> {
  const { stdout } = await gh(cwd, ["pr", "list", "--repo", repo, "--head", branch, "--state", "all", "--json", "number,url,state,headRefOid,baseRefName,mergedAt,closedAt,title,isCrossRepository,headRefName"]);
  let parsed: any;
  try { parsed = JSON.parse(stdout); } catch { throw new GithubError("gh returned an unreadable pull request list", "other"); }
  const data = Array.isArray(parsed) ? parsed : [];
  return data.map((raw: any) => parseGithubPr(raw, repo));
}
export async function createPr(cwd: string, repo: string, payload: { title: string; body: string; head: string; base: string }): Promise<number> {
  // gh api accepts JSON through stdin, so title and body never enter argv.
  const { stdout } = await gh(cwd, ["api", `repos/${repo}/pulls`, "--method", "POST", "--input", "-"], { input: JSON.stringify(payload) });
  let data: any;
  try { data = JSON.parse(stdout); } catch { throw new GithubError("gh api returned an unreadable pull request response", "network"); }
  const number = Number(data?.number);
  if (!Number.isInteger(number) || number <= 0) throw new GithubError("gh api did not return the created pull request number", "network");
  return number;
}
export interface GithubComment { id?: number; body: string; author?: string }
/** Parses one or more JSON values from gh --paginate output, including concatenated JSON arrays. */
export function parseJsonValues(text: string): any[] {
  const values: any[] = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i]!)) i++;
    if (i >= text.length) break;
    if (text[i] !== "[" && text[i] !== "{") { i++; continue; }
    const start = i;
    let depth = 0, inString = false, escaped = false;
    for (; i < text.length; i++) {
      const ch = text[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === "[" || ch === "{") depth++;
      else if (ch === "]" || ch === "}") { depth--; if (depth === 0) { i++; break; } }
    }
    try {
      const parsed = JSON.parse(text.slice(start, i));
      if (Array.isArray(parsed)) values.push(...parsed); else values.push(parsed);
    } catch {}
  }
  return values;
}
export async function listPrComments(cwd: string, repo: string, number: number): Promise<GithubComment[]> {
  const { stdout } = await gh(cwd, ["api", `repos/${repo}/issues/${number}/comments`, "--paginate"]);
  return parseJsonValues(stdout).map((raw: any) => ({
    id: typeof raw?.id === "number" ? raw.id : undefined,
    body: String(raw?.body ?? ""),
    author: typeof raw?.user?.login === "string" ? raw.user.login : undefined,
  })).filter((c: GithubComment) => c.body !== "" || c.id !== undefined);
}
/** Exact posted-comment check: marker text quoted inside another comment never counts as the review; ambiguity fails closed. */
export function matchPostedComment(comments: GithubComment[], expectedBody: string, marker: string): "found" | "missing" | "ambiguous" {
  const norm = (value: string) => value.replace(/\r\n/g, "\n").replace(/\s+$/, "");
  const expected = norm(expectedBody);
  const bodies = comments.map((c) => norm(c.body));
  const exact = bodies.filter((b) => b === expected).length;
  if (exact === 1) return "found";
  if (exact > 1) return "ambiguous";
  const markerClaims = bodies.filter((b) => b.split("\n").some((line) => line.trim() === marker));
  return markerClaims.length ? "ambiguous" : "missing";
}
export async function postPrComment(cwd: string, repo: string, number: number, body: string): Promise<void> {
  await gh(cwd, ["api", `repos/${repo}/issues/${number}/comments`, "--method", "POST", "--input", "-"], { input: JSON.stringify({ body }) });
}
export interface GhCheck { name: string; state: string; bucket: string }
export async function prChecks(cwd: string, repo: string, number: number): Promise<GhCheck[]> {
  const result = await gh(cwd, ["pr", "checks", String(number), "--repo", repo, "--json", "name,state,bucket"]).catch((error) => {
    if (error instanceof GithubError && (error.kind === "network" || error.kind === "missing" || error.kind === "auth")) throw error;
    if (error instanceof GithubError && NO_CHECKS.test(error.stderr || error.stdout)) return { stdout: "[]", stderr: "", code: 0 };
    return error as GithubError;
  });
  if (result instanceof GithubError) {
    if (result.stdout.trim().startsWith("[")) {
      try { return (JSON.parse(result.stdout) as any[]).map((c) => ({ name: String(c.name ?? ""), state: String(c.state ?? "").toUpperCase(), bucket: String(c.bucket ?? "").toLowerCase() })); } catch {}
    }
    if (NO_CHECKS.test(result.stderr || "")) return [];
    throw result;
  }
  try {
    const list = JSON.parse(result.stdout || "[]");
    return (Array.isArray(list) ? list : []).map((c: any) => ({ name: String(c.name ?? ""), state: String(c.state ?? "").toUpperCase(), bucket: String(c.bucket ?? "").toLowerCase() }));
  } catch { throw new GithubError("gh returned unreadable check results", "other"); }
}
/** Required check names from branch protection, or null when none are marked (or protection is unreadable). Network errors still surface. */
export async function requiredCheckNames(cwd: string, repo: string, base: string): Promise<string[] | null> {
  const path = `repos/${repo}/branches/${encodeURIComponent(base)}/protection/required_status_checks`;
  const result = await gh(cwd, ["api", path, "--jq", ".contexts[]?, .checks[]?.context"]).catch((error) => {
    if (error instanceof GithubError && error.kind === "network") throw error;
    if (error instanceof GithubError && (error.kind === "other" || error.kind === "auth")) return null;
    return error as GithubError;
  });
  if (result === null || result instanceof GithubError) return null;
  const names = result.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  return names.length ? [...new Set(names)] : null;
}
export async function branchRequiresUpToDate(cwd: string, repo: string, base: string): Promise<boolean> {
  const path = `repos/${repo}/branches/${encodeURIComponent(base)}/protection/required_status_checks`;
  const result = await gh(cwd, ["api", path, "--jq", ".strict"]).catch((error) => {
    if (error instanceof GithubError && error.kind === "network") throw error;
    if (error instanceof GithubError) return null;
    return error as GithubError;
  });
  if (!result || result instanceof GithubError) return false;
  return result.stdout.trim() === "true";
}
export async function mergePr(cwd: string, repo: string, number: number, commit: string, method: "squash" | "merge" | "rebase"): Promise<GhResult> {
  const flag = method === "merge" ? "--merge" : method === "rebase" ? "--rebase" : "--squash";
  try {
    return await gh(cwd, ["pr", "merge", String(number), "--repo", repo, "--match-head-commit", commit, flag, "--delete-branch=false"], { timeout: SLOW });
  } catch (error) {
    if (error instanceof GithubError) return { stdout: error.stdout, stderr: error.stderr || error.message, code: typeof error.code === "number" ? error.code : 1 };
    throw error;
  }
}

// Git actions against the fixed remote -----------------------------------------------------------------------------------------------
export async function lsRemoteBranch(cwd: string, remote: string, branch: string): Promise<string | null> {
  let out: string;
  try { out = await git(cwd, ["ls-remote", "--heads", remote, `refs/heads/${branch}`], { timeout: 120_000 }); }
  catch (error) {
    const message = (error as GitError).message || (error as Error).message;
    const kind: GithubErrorKind = NETWORK.test(message) ? "network" : "other";
    throw new GithubError(`git ls-remote failed: ${message.slice(0, 800)}`, kind);
  }
  const line = out.split("\n").find((l) => l.trim());
  if (!line) return null;
  const sha = line.split(/\s+/)[0]!;
  return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : null;
}
export async function pushBranch(cwd: string, remote: string, branch: string): Promise<void> {
  try { await git(cwd, ["push", remote, `refs/heads/${branch}:refs/heads/${branch}`], { timeout: SLOW }); }
  catch (error) {
    const message = ((error as GitError).stderr || (error as Error).message || "").slice(0, 1200);
    const kind: GithubErrorKind = NETWORK.test(message) ? "network" : /non-fast-forward|rejected|fetch first|failed to push/i.test(message) ? "other" : "other";
    throw new GithubError(`git push failed: ${message}`, kind);
  }
}
export async function fetchPullHead(cwd: string, remote: string, number: number, expectedHead?: string): Promise<string> {
  try {
    await git(cwd, ["fetch", "--no-tags", remote, `refs/pull/${number}/head`], { timeout: SLOW });
    const commit = await resolveCommit(cwd, "FETCH_HEAD");
    if (expectedHead && commit !== expectedHead) return commit;
    return commit;
  } catch (error) {
    if (error instanceof GithubError) throw error;
    const message = ((error as GitError).stderr || (error as Error).message || "").slice(0, 1000);
    throw new GithubError(`Could not fetch PR #${number} from ${remote}: ${message}`, NETWORK.test(message) ? "network" : "other");
  }
}

// Public text ----------------------------------------------------------------------------------------------------------------------
export const GITHUB_COMMENT_LIMIT = 65536;
const URL_RE = /https?:\/\/[^\s<>"'`)]+/g;
function envValues(): string[] {
  const values: string[] = [];
  const skip = new Set(["true", "false", "null", "none", "0", "1", "/", "C", "POSIX", "en_US.UTF-8", "C.UTF-8", "xterm-256color"]);
  for (const value of Object.values(process.env)) {
    if (!value || value.length < 4 || skip.has(value) || /^\d+$/.test(value)) continue;
    values.push(value);
  }
  return [...new Set(values)].sort((a, b) => b.length - a.length);
}
function redactKnown(text: string, roots: string[], secrets: string[]): string {
  let out = text;
  for (const root of roots) out = out.split(root).join("[local path]");
  for (const value of secrets) out = out.split(value).join("[redacted]");
  return out;
}
/** URLs keep a safe GitHub path, but drop userinfo, queries, fragments and local paths/tokens everywhere. */
function sanitizeUrl(raw: string, roots: string[], secrets: string[]): string {
  let url: URL;
  try { url = new URL(raw); } catch { return "[link]"; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "[link]";
  const rawHost = url.host.toLowerCase();
  const host = redactKnown(rawHost, roots, secrets);
  let pathPart = "";
  if (url.pathname && url.pathname !== "/") {
    const githubPath = /^(?:www\.)?github\.com$/.test(rawHost) && /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/(?:issues|pull)\/\d+|\/(?:tree|blob)\/[^\s?#]+)*\/?$/.test(url.pathname);
    if (githubPath) pathPart = redactKnown(url.pathname, roots, secrets);
    else pathPart = "/[link]";
  }
  const hadQuery = url.search && url.search !== "?";
  return `${url.protocol}//${host}${pathPart}${hadQuery ? "?[redacted]" : ""}`;
}
/** Removes local absolute paths, known local folders, environment values, URL secrets/paths and control codes before text becomes public. */
export function sanitizePublicText(text: string, localPaths: string[] = []): string {
  let out = String(text ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, " ");
  const roots = [...localPaths, homedir()].filter((p) => p && p.length > 1).sort((a, b) => b.length - a.length);
  const secrets = envValues();
  const urls: string[] = [];
  out = out.replace(URL_RE, (url) => { urls.push(sanitizeUrl(url, roots, secrets)); return `\u0000URL${urls.length - 1}\u0000`; });
  out = redactKnown(out, roots, secrets);
  out = out.replace(/(^|[\s"'`(=:,;\[])(?:~|\/)[^\s"'`<>()\[\]]+(?:\/[^\s"'`<>()\[\]]+)+\/?/g, "$1[local path]");
  out = out.replace(/(^|[\s"'`(=:,;\[])[A-Za-z]:\\[^\s"'`<>()]+/g, "$1[local path]");
  out = out.replace(/\u0000URL(\d+)\u0000/g, (_, index) => urls[Number(index)] ?? "");
  return out.replace(/[ \t]+\n/g, "\n").trim();
}
const SECRET_PATTERNS: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bwhsec_[A-Za-z0-9]{16,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /\bAuthorization:\s*Bearer\s+[A-Za-z0-9._~+\/-]{20,}/i,
];
export function hasLikelySecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}
export function truncatePublicComment(body: string, limit = GITHUB_COMMENT_LIMIT): string {
  if (body.length <= limit) return body;
  const note = "\n\n(Review cut to fit GitHub's 65,536-character comment limit. The full review is stored in the project.)";
  let max = limit - note.length;
  let cut = body.slice(0, max);
  // Avoid ending in the middle of a surrogate pair.
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return cut + note;
}
export interface PublicFinding { id: string; blocking: boolean; title?: string; what: string; steps?: string; expected?: string; where?: string; criterion?: string }
export function commentMarker(orderId: string, briefVersion: number, phaseIndex: number, round: number, threadId: string, version: string): string {
  return `<!-- pi-deliver:${orderId}:b${briefVersion}:p${phaseIndex}:r${round}:${threadId}:${version} -->`;
}
export function publicReviewComment(input: {
  orderId: string; briefVersion: number; phaseIndex: number; round: number; threadId: string; verdict: string; version: string;
  findings: PublicFinding[]; localPaths?: string[];
}): string {
  const clean = (value: string | undefined, max = 4000) => value ? sanitizePublicText(value, input.localPaths).slice(0, max) : "";
  const marker = commentMarker(input.orderId, input.briefVersion, input.phaseIndex, input.round, input.threadId, input.version);
  const lines = [
    marker,
    `### ${input.orderId} · Review ${input.threadId} · Round ${input.round} · ${input.verdict}`,
    "",
    `Version: ${/^[0-9a-f]{7,64}$/i.test(input.version) ? input.version : sanitizePublicText(input.version, input.localPaths).slice(0, 100)}`,
    "",
  ];
  if (!input.findings.length) lines.push("No findings.", "");
  for (const finding of input.findings) {
    lines.push(`#### ${finding.id} · ${finding.blocking ? "blocking" : "optional"}${finding.title ? ` · ${clean(finding.title, 160)}` : ""}`, "", clean(finding.what));
    if (finding.steps) lines.push("", `Steps: ${clean(finding.steps)}`);
    if (finding.expected) lines.push("", `Expected: ${clean(finding.expected, 2000)}`);
    if (finding.where) lines.push("", `Where: ${clean(finding.where, 1000)}`);
    if (finding.criterion) lines.push("", `Criterion: ${clean(finding.criterion, 1000)}`);
    lines.push("");
  }
  const output = lines.join("\n").trimEnd();
  if (hasLikelySecret(output)) throw new GithubError("The review contains what looks like a credential or private key, so Projects refused to post it publicly. Remove the secret from the reviewed result and start again.", "secret");
  return truncatePublicComment(output);
}
