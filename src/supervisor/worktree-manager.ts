import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { isInside } from "../config/paths.js";
import {
  addWorktree, authorIfMissing, branchExists, copyIgnored, freeBranch, inspectRepo, lastCommit, mergeWorktree, readWork, removeWorktree, type Work,
} from "../git/worktrees.js";
import { formatSystem } from "../protocol/relay.js";
import { WireError, type WorktreeStatus } from "../protocol/wire.js";
import type { Core } from "./core.js";
import type { Router } from "./router.js";
import type { WorkerRunner } from "./worker-runner.js";

type Row = Record<string, any>;
export type WorktreeAction = "merge" | "keep" | "discard";
/** Stored with the thread as worktree_json. */
export interface Worktree {
  repo: string; source: string; path: string; branch: string; status: WorktreeStatus;
  base: string | null; target: string | null; copied: string[]; left: string[]; submodules?: boolean;
  /** The commit the user was asked about. Only that one may be merged. */
  asked?: string;
  /** A failed explicit merge sent back to the worker needs fresh consent after repairs. */
  retryMerge?: boolean;
  /** The user's choice, until it has been carried out. A restart continues it. */
  finishing?: WorktreeAction;
}
export const worktreeOf = (thread: Row): Worktree | null => (thread.worktree_json ? JSON.parse(thread.worktree_json) : null);
const present = (w: Worktree | null): w is Worktree => !!w && (w.status === "ready" || w.status === "kept");
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const some = (files: string[], max = 8) => `${files.slice(0, max).join(", ")}${files.length > max ? ` and ${files.length - max} more` : ""}`;

export function parseAction(answer: string): WorktreeAction {
  const word = /^\s*(merge|keep|discard)\b/i.exec(answer)?.[1]?.toLowerCase();
  if (!word) throw new WireError("BAD_REQUEST", "answer must be Merge, Keep or Discard. If the user wants more work first, send their message to the thread with route_message instead");
  return word as WorktreeAction;
}

/** Gives a thread its own worktree and, when the user says so, merges, keeps or discards it. */
export class WorktreeManager {
  private chain: Promise<unknown> = Promise.resolve();
  private working = 0;
  /** Set by the daemon so a discarded delivery worktree also ends its delivery merge flow. */
  onDiscard?: (threadId: string) => void;
  constructor(private readonly core: Core, private readonly router: Router, private readonly runner: WorkerRunner) {}
  private get store() { return this.core.store; }
  get busy(): boolean { return this.working > 0; }
  /** One Git change at a time, so two threads never merge into the same folder together. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    this.working++;
    const next = this.chain.then(work);
    this.chain = next.catch(() => {}).finally(() => { this.working--; });
    return next;
  }
  async settled(): Promise<void> { while (this.working) await this.chain; }
  /** Runs Git work in the same serial queue as merges and worktree changes. */
  runGit<T>(work: () => Promise<T>): Promise<T> { return this.serial(work); }
  private save(threadId: string, w: Worktree): void {
    this.store.run("UPDATE threads SET worktree_json=?, rev=rev+1 WHERE id=?", JSON.stringify(w), threadId);
  }
  private read(threadId: string): Worktree | null { return worktreeOf(this.store.threadRow(threadId)!); }

  // Starting -------------------------------------------------------------------------------------------------------------------------
  /** Called while the thread is created. The folder appears when the thread first runs, so it starts from the newest commit. */
  plan(threadId: string, title: string, source: string, repo: string): void {
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/, "");
    const folder = path.join(this.core.paths.dir, "worktrees", threadId);
    this.save(threadId, {
      repo, source, path: folder, branch: `pi-${threadId.toLowerCase()}${slug ? `-${slug}` : ""}`, status: "planned", base: null, target: null, copied: [], left: [],
    });
    this.store.run("UPDATE threads SET cwd=? WHERE id=?", path.join(folder, path.relative(repo, source)), threadId);
  }
  /** Runs before the worker starts. Makes the worktree, or puts it back if its folder is gone. */
  ready(threadId: string): Promise<void> {
    if (!this.read(threadId)) return Promise.resolve();
    return this.serial(async () => {
      const w = this.read(threadId)!;
      if (present(w) && existsSync(w.path)) {
        if (w.status === "kept") this.store.tx(() => this.save(threadId, { ...w, status: "ready" }));
        return;
      }
      if (present(w) && await branchExists(w.repo, w.branch)) {
        await addWorktree(w.repo, w.path, w.branch);
        const extras = await copyIgnored(w.repo, w.path);
        this.store.tx(() => this.save(threadId, { ...w, ...extras, status: "ready" }));
        return;
      }
      const repo = await inspectRepo(w.source);
      if (repo.state !== "ready") throw new Error(`${w.source} is no longer in a Git repository with a commit, so this thread cannot get its worktree`);
      // Left by a crash while the folder was being made. Nothing has worked in it yet.
      if (w.base && existsSync(w.path)) await removeWorktree(repo.root, w.path, w.branch);
      const next: Worktree = {
        ...w, repo: repo.root, branch: await freeBranch(repo.root, w.branch), base: repo.head, target: repo.branch, status: "planned",
        asked: undefined, finishing: undefined, submodules: existsSync(path.join(repo.root, ".gitmodules")),
      };
      this.store.tx(() => this.save(threadId, next));
      await addWorktree(repo.root, next.path, next.branch, repo.head!);
      const extras = await copyIgnored(repo.root, next.path);
      this.store.tx(() => {
        this.save(threadId, { ...next, ...extras, status: "ready" });
        this.store.emit("worktree_ready", threadId, { branch: next.branch, target: next.target });
      });
    });
  }
  /** The worker has to commit, which Git refuses without a name. */
  async workerEnv(threadId: string): Promise<Record<string, string>> {
    const w = this.read(threadId);
    return present(w) ? authorIfMissing(w.path) : {};
  }
  /** What the worker has to know about its folder. */
  describe(threadId: string): string {
    const w = this.read(threadId);
    if (!w) return "";
    return [
      `The user wants this thread's work kept apart, so you have your own Git worktree: ${w.path}, on branch ${w.branch}. It started from commit ${w.base?.slice(0, 10)}${w.target ? ` of ${w.target}` : ""} in ${w.repo}.`,
      `- Change files only in your worktree. If a message names a path under ${w.repo}, use the same path under ${w.path}. You may read ${w.repo}, for example to see changes that are not committed there, but never change it.`,
      "- Commit your work on this branch, with clear messages. Do not push, switch branches, merge into another branch or remove the worktree unless the user asks for it.",
      w.copied.length ? `- Copied from the user's folder because Git ignores them: ${some(w.copied, 12)}.` : "",
      w.left.length ? `- Ignored files that are not here: ${some(w.left, 12)}. Create or install what you need, such as dependencies.` : "",
      w.submodules ? "- Submodules are empty here. Run git submodule update --init if you need them." : "",
      "- When the work and its checks are complete, commit everything and call resolve_self. The branch and folder are kept automatically. Do not ask about cleanup.",
      "- If a merge fails and the user answers the worktree question directly to you, call close_decision with outcome answered and the answer Merge, Keep or Discard.",
    ].filter(Boolean).join("\n");
  }

  // Asking ----------------------------------------------------------------------------------------------------------------------------
  /** Read before a thread is resolved, because Git is slow and the ledger's transactions are not. */
  async work(threadId: string): Promise<Work | null> {
    const w = this.read(threadId);
    if (!present(w)) return null;
    if (!existsSync(w.path)) throw new WireError("BAD_REQUEST", `Cannot check the missing worktree at ${w.path}. Restore it first`);
    return readWork(w.path, w.branch, w.target, w.base!);
  }
  problem(threadId: string, work: Work): string | null {
    const w = this.read(threadId)!;
    if (work.otherBranch) return `The worktree is on ${work.otherBranch}, not on ${w.branch}. Bring the work back to ${w.branch} first`;
    if (work.dirty.length) return `The worktree has changes that are not committed: ${some(work.dirty)}. Commit them, or delete what should not be kept`;
    return null;
  }
  /** Retention is part of resolution, not a Keep action attributed to the user. */
  retain(threadId: string): string {
    const w = this.read(threadId)!;
    this.save(threadId, { ...w, status: "kept", asked: undefined });
    return `Kept ${w.branch} in ${w.path}. Use /project worktree ${threadId} to merge or discard it later.`;
  }
  /** Only after a failed explicit merge. */
  ask(threadId: string, work: Work, problem = ""): string {
    const w = this.read(threadId)!;
    const thread = this.store.threadRow(threadId)!;
    this.dropQuestion(threadId);
    this.save(threadId, { ...w, asked: work.head, finishing: undefined, retryMerge: undefined });
    const size = `${plural(work.commits, "commit")}, ${plural(work.files, "file")} changed (+${work.added} −${work.removed})`;
    return this.router.insertDecision({
      threadId, runId: this.runner.runId(threadId), source: "worktree", kind: "question", freeform: true,
      question: `${problem ? `Not merged. ${problem}.` : `Merge needs confirmation on branch ${w.branch}: ${size}.${thread.summary ? ` ${thread.summary}` : ""}`}\nWhat should happen with it?`,
      options: [
        ...(w.target ? [{ id: "merge", label: `Merge into ${w.target}`, description: `Adds the work to ${w.repo}. Nothing is pushed.` }] : []),
        { id: "keep", label: "Keep for later", description: "Leaves the branch and its folder as they are" },
        { id: "discard", label: "Discard", description: "Deletes the branch and its folder" },
      ],
    });
  }
  private dropQuestion(threadId: string): void {
    for (const d of this.store.pendingDecisions(threadId)) if (d.source === "worktree") this.router.cancelDecision(d.id);
  }

  // Finishing --------------------------------------------------------------------------------------------------------------------------
  /** Records the user's choice inside the caller's transaction and carries it out afterwards. */
  choose(threadId: string, action: WorktreeAction, anyState = false): void {
    const w = this.read(threadId);
    if (!present(w)) throw new WireError("BAD_REQUEST", `${threadId} has no worktree to ${action}`);
    if (action === "merge" && !w.target) throw new WireError("BAD_REQUEST", `${w.repo} was not on a branch when ${threadId} started, so there is nothing to merge into. Keep it, and merge ${w.branch} yourself`);
    const jobs = this.store.all("SELECT id FROM jobs WHERE thread_id=? AND status='running'", threadId).map((j) => j.id);
    if (jobs.length && action !== "keep") throw new WireError("JOBS_RUNNING", `${threadId} still has running jobs: ${jobs.join(", ")}. Stop them first`);
    // A choice made outside the question covers whatever is there now.
    this.save(threadId, { ...w, finishing: action, retryMerge: undefined, asked: anyState ? undefined : w.asked });
    this.store.after(() => this.carryOut(threadId));
  }
  /** Choices that a crash or restart cut short. The user already made them, and every step can be repeated. */
  resume(): void {
    for (const t of this.store.all("SELECT * FROM threads WHERE worktree_json IS NOT NULL")) {
      const w = worktreeOf(t)!;
      if (w.finishing) { this.carryOut(t.id); continue; }
      // Before retryMerge, the repair delivery was the only durable record of the promised follow-up.
      if (!present(w) || w.retryMerge || w.asked || t.state === "resolved") continue;
      const repair = this.store.get(`SELECT created_at FROM deliveries WHERE thread_id=? AND origin='system' AND routing_reason='merge needs work'
        AND status IN ('queued','accepted','applied') ORDER BY created_at DESC LIMIT 1`, t.id);
      if (!repair || this.store.get("SELECT 1 FROM decisions WHERE thread_id=? AND source='worktree' AND created_at>=?", t.id, repair.created_at) ||
          this.store.get("SELECT 1 FROM events WHERE thread_id=? AND type IN ('worktree_finished','thread_resolved') AND created_at>=?", t.id, repair.created_at)) continue;
      this.store.tx(() => this.save(t.id, { ...w, retryMerge: true }));
    }
  }
  private carryOut(threadId: string): void {
    this.working++;
    void (async () => {
      // The worker may still be ending the turn in which it asked.
      while (this.runner.isBusy(threadId) && !this.runner.shuttingDown) await new Promise((resolve) => setTimeout(resolve, 50));
      if (!this.runner.shuttingDown) await this.serial(() => this.finish(threadId));
    })().catch((error: Error) => {
      this.core.log.write(`${threadId} worktree: ${error.stack}`);
      this.store.tx(() => {
        const w = this.read(threadId)!;
        this.save(threadId, { ...w, finishing: undefined });
        if (this.store.threadRow(threadId)!.state === "waiting_user" && !this.store.pendingDecisions(threadId).length) this.store.setThreadState(threadId, "idle");
        this.say(threadId, `The worktree could not be finished: ${error.message}\nIts branch is ${w.branch}. Try again with /project worktree ${threadId}.`);
      });
    }).finally(() => { this.working--; this.core.wake(); });
  }
  private async finish(threadId: string): Promise<void> {
    const w = this.read(threadId)!;
    const action = w.finishing;
    if (!action || !present(w)) return;
    if (action === "keep") return this.close(threadId, { ...w, status: "kept" }, `Kept on branch ${w.branch}, in ${w.path}. Use /project worktree ${threadId} to merge or discard it later.`);
    await this.runner.release(threadId);
    if (action === "discard") {
      const last = existsSync(w.path) ? await lastCommit(w.path) : null;
      this.rescueFiles(threadId, w, false);
      await removeWorktree(w.repo, w.path, w.branch);
      this.onDiscard?.(threadId);
      return this.close(threadId, { ...w, status: "discarded" }, `Discarded branch ${w.branch}.${last ? ` Until Git cleans up, git branch ${w.branch} ${last.slice(0, 10)} brings it back.` : ""}`);
    }
    if (!existsSync(w.path)) await addWorktree(w.repo, w.path, w.branch);
    const work = await readWork(w.path, w.branch, w.target, w.base!);
    if (w.asked && work.head !== w.asked) {
      this.store.tx(() => { this.ask(threadId, work, "The work changed after you were asked"); });
      return;
    }
    const problem = this.problem(threadId, work);
    const result = problem ? { done: false as const, who: "worker" as const, problem } : await mergeWorktree({ ...w, target: w.target! });
    if (result.done) {
      this.rescueFiles(threadId, w, true);
      await removeWorktree(w.repo, w.path, w.branch);
      return this.close(threadId, { ...w, status: "merged" }, `Merged into ${w.target} in ${w.repo}: ${plural(work.commits, "commit")}, ${plural(work.files, "file")} changed. Nothing was pushed.`);
    }
    if (result.who === "user") {
      const now = await readWork(w.path, w.branch, w.target, w.base!); // Bringing it up to date may have added a merge commit.
      this.store.tx(() => { this.ask(threadId, now, result.problem); });
      return;
    }
    this.store.tx(() => {
      this.dropQuestion(threadId);
      this.save(threadId, { ...w, finishing: undefined, asked: undefined, retryMerge: true });
      if (this.store.threadRow(threadId)!.state === "resolved") this.store.setThreadState(threadId, "idle");
      this.say(threadId, `Not merged yet. ${result.problem}. ${threadId} is sorting that out in its worktree and will ask again. ${w.repo} is unchanged.`);
      this.router.createDelivery({
        threadId, origin: "system", reason: "merge needs work",
        payload: formatSystem("{{delivery}}", "merge-needs-work", `The user chose to merge, but it did not go through. ${result.problem}.\nFix this in your worktree. If ${w.target} has moved on, run git merge ${w.target} there, resolve the conflicts so that both sides' intent survives, and run the checks again. Commit, then call resolve_self. The user is asked again.`),
      });
    });
  }
  private say(threadId: string, text: string): void { this.runner.postUpdate(threadId, null, { text, notifyProjectChat: true }); }
  private close(threadId: string, w: Worktree, summary: string): void {
    this.store.tx(() => {
      this.dropQuestion(threadId);
      this.save(threadId, { ...w, finishing: undefined, asked: undefined });
      // A message that arrived meanwhile is new work for the thread, so leave it open.
      const open = ["queued", "running"].includes(this.store.threadRow(threadId)!.state);
      if (!open) this.store.setThreadState(threadId, "resolved");
      this.store.emit("worktree_finished", threadId, { by: "user", title: this.store.threadRow(threadId)!.title, status: w.status, summary, resolved: !open });
    });
  }
  /** The worker found nothing to change: remove the folder without asking. */
  dropUnused(threadId: string): void {
    void this.serial(async () => {
      const w = this.read(threadId)!;
      await this.runner.release(threadId);
      this.rescueFiles(threadId, w, false);
      await removeWorktree(w.repo, w.path, w.branch);
      this.store.tx(() => this.save(threadId, { ...w, status: "unused" }));
    }).catch((error: Error) => this.core.log.write(`${threadId} worktree: ${error.message}`));
  }
  /** Files the thread published must still open once the worktree is gone. */
  private rescueFiles(threadId: string, w: Worktree, merged: boolean): void {
    for (const a of this.store.all("SELECT DISTINCT id, source_path FROM artifacts WHERE producer_thread_id=? AND source_path IS NOT NULL", threadId)) {
      if (!isInside(a.source_path, w.path)) continue;
      const own = path.join(w.repo, path.relative(w.path, a.source_path));
      let next: string | null = merged && existsSync(own) ? own : null;
      if (!next && existsSync(a.source_path)) try {
        next = path.join(this.core.paths.dir, "files", a.id, path.basename(a.source_path));
        mkdirSync(path.dirname(next), { recursive: true, mode: 0o700 });
        copyFileSync(a.source_path, next);
      } catch { next = null; }
      this.store.tx(() => { this.store.run("UPDATE artifacts SET source_path=? WHERE id=? AND source_path=?", next, a.id, a.source_path); });
    }
  }
}
