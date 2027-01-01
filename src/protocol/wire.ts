// Shared wire types. This file is imported by the supervisor, so it must stay free of non-Node imports.
// (Tool parameter schemas use TypeBox and live beside the tools in extensions/.)

export const PROTOCOL = 1;
export const VERSION = "0.1.1-beta";

export type ErrorCode =
  | "BAD_REQUEST" | "NOT_FOUND" | "STALE_REVISION" | "IDEMPOTENCY_CONFLICT" | "CYCLE_DETECTED"
  | "PEER_LOOP_LIMIT" | "TARGET_RESOLVED" | "DECISION_NOT_PENDING" | "JOBS_RUNNING" | "JOB_LIMIT"
  | "PATH_DENIED" | "REX_UNAVAILABLE" | "PROTOCOL_MISMATCH" | "NEEDS_GIT" | "NEEDS_CONFIRM" | "RESTARTING" | "DISCONNECTED" | "INTERNAL_ERROR";

export class WireError extends Error {
  constructor(readonly code: ErrorCode, message: string, readonly data?: unknown) {
    super(message);
    this.name = "WireError";
  }
}

export type ThreadState =
  | "queued" | "running" | "waiting_user" | "idle" | "stopping" | "stopped" | "interrupted" | "failed" | "resolved";
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type DeliveryMode = "steer" | "followUp";
export type DeliveryStatus = "queued" | "accepted" | "applied" | "failed" | "cancelled";
export type WorkOrderStatus = "working" | "checking" | "publishing" | "reviewing" | "fixing" | "ci" | "waiting_user" | "paused" | "done" | "stopped" | "failed";
export type DeliveryRole = "implementer" | "reviewer";
export type WorkflowPhaseType = "work" | "review";
export type WorkflowOutput = "files" | "commit";
export interface WorkflowPhaseView {
  name: string; description: string; type: WorkflowPhaseType;
  instructions?: string | null; output?: WorkflowOutput | null; check?: string | null;
  reviewers?: number; rounds?: number; model?: string | null; models?: string[]; thinkingLevel?: string | null; askBeforeNext?: boolean; backups?: string[];
}
export interface WorkflowCatalogEntry { name: string; description: string; source: "project" | "user" | "built-in"; phases: WorkflowPhaseView[]; errors?: string[]; github?: boolean; ciChecks?: string[]; mergeMethod?: string }
export type Role = "coordinator" | "viewer" | "worker";

export type ProgressStatus = "done" | "in_progress" | "pending";
export interface ChecklistItem { status: ProgressStatus; text: string }
export interface Checklist { heading: string; items: ChecklistItem[] }
/** The coordinator's short top-level progress list, separate from per-thread checklists. */
export interface ProgressItem { status: ProgressStatus; text: string; threadId: string | null }
export interface ProjectProgress { items: ProgressItem[]; updatedAt: number | null }

export interface ProjectView {
  id: string; name: string; goal: string; workspaceRoot: string; allowedRoots: string[];
  defaultModel: string | null; defaultThinking: ThinkingLevel; maxConcurrentWorkers: number; dir: string;
}
/** planned = made when the thread first runs; unused = removed because the thread changed nothing. */
export type WorktreeStatus = "planned" | "ready" | "kept" | "merged" | "discarded" | "unused";
export interface WorktreeView { branch: string; target: string | null; path: string; repo: string; status: WorktreeStatus }
export interface ThreadView {
  id: string; title: string; brief: string; state: ThreadState; rev: number; cwd: string;
  model: string | null; thinkingLevel: ThinkingLevel; modelReason: string | null; checklist: Checklist | null; liveSubtitle: string | null;
  reportDelivered: boolean;
  lastReport: string | null;
  summary: string | null; lastError: string | null; lastActivityAt: number; createdAt: number;
  resolvedAt: number | null; dependsOn: string[]; runningJobs: number; costUsd: number; runStartedAt: number | null;
  /** Tool-call activity, recorded since the trace phases; missing on older supervisors. */
  toolCalls?: number; toolFailures?: number;
  /** The tool the worker is running right now, when any. */
  currentTool?: string | null;
  worktree: WorktreeView | null;
  /** The provider's own name when this thread runs on an outside agent (an ACP provider), otherwise null. */
  outsideAgent?: string | null;
}
export interface DecisionView {
  id: string; threadId: string; source: "tool" | "rpc_ui" | "worktree" | "work_order"; method: string | null; kind: "question" | "permission";
  question: string; options: { id: string; label: string; description?: string }[] | null; allowFreeform: boolean;
  status: string; outcome: string | null; answer: string | null; createdAt: number;
  /** Set when this question belongs to a delivery rather than only one thread. */
  workOrderId?: string | null;
}
export interface ArtifactView {
  id: string; version: number; title: string; path: string | null; sourcePath: string | null; mimeType: string;
  sizeBytes: number; producerKind: "user" | "worker"; producerThreadId: string | null; pinned: boolean;
  snippet: string | null; createdAt: number;
}
export interface JobView {
  id: string; threadId: string; description: string; command: string; cwd: string; status: string;
  exitCode: number | null; startedAt: number; endedAt: number | null; logTruncated: boolean;
}
export interface DeliveryView {
  id: string; threadId: string; origin: string; status: DeliveryStatus; citedMessageIds: string[]; reactions: string[];
}
export interface MemoryView { slug: string; title: string; path: string; updatedAt: number }
export interface WakeView { threadId: string; title: string; kind: "finished" | "resolved"; summary: string | null; at: number }
/** The plugin's code changed on disk. The supervisor restarts once the turns in `holding` have ended; new ones wait for that. */
export interface RestartView { holding: string[]; problem: string | null }
/** One /project deliver work order as shown to the coordinator and panes. */
export interface WorkOrderView {
  id: string; title: string; workflowName: string; workflowDescription: string; phases: WorkflowPhaseView[];
  source: string; brief: string; briefVersion: number;
  phaseIndex: number; phaseName: string; status: WorkOrderStatus; statusReason: string | null;
  round: number; roundsLimit: number; input: string | null;
  branch: string | null; branches: string[]; targetBranch: string | null; worktreePath: string | null;
  version: string | null; checkStatus: string | null; checkSummary: string | null;
  implementerThreadIds: string[]; reviewerThreadIds: string[];
  reviewsIn: number; reviewsTotal: number; blockingFindings: number;
  costUsd: number; maxCostUsd: number | null; autoMerge: boolean;
  mergeState: string | null; mergeMessage: string | null;
  githubRepo?: string | null; githubRemote?: string | null; githubMode?: string | null; githubState?: string | null;
  githubPr?: number | null; githubPrUrl?: string | null; githubCi?: string | null; githubMessage?: string | null;
  createdAt: number; updatedAt: number; endedAt: number | null;
}
export interface Snapshot {
  seq: number; version: string; project: ProjectView; threads: ThreadView[]; decisions: DecisionView[];
  artifacts: ArtifactView[]; jobs: JobView[]; deliveries: DeliveryView[]; memory: MemoryView[];
  pendingWakes: WakeView[]; progress: ProjectProgress;
  rexAvailable: boolean; coordinatorAttached: boolean;
  /** Missing from a supervisor that does not notice updates itself. */
  restart?: RestartView | null;
  /** Missing from an older supervisor. */
  workOrders?: WorkOrderView[];
  workflows?: WorkflowCatalogEntry[];
}
/** What stopping would end. A turn is named with its start, so that a yes to one turn does not cover the thread's next one. */
export interface Work { turns: string[]; queued: string[]; jobs: string[] }
export function workOf(threads: ThreadView[], jobs: JobView[]): Work {
  return {
    turns: threads.filter((t) => t.runStartedAt && t.state !== "stopping").map((t) => `${t.id}@${t.runStartedAt}`),
    queued: threads.filter((t) => t.state === "queued" && !t.runStartedAt).map((t) => t.id), jobs: jobs.map((j) => j.id),
  };
}
/** Why new turns are waiting while the plugin's code has changed on disk. */
export function restartText({ restart, threads }: Snapshot): string {
  if (!restart) return "";
  const waits = restart.holding.map((id) => (threads.find((t) => t.id === id)?.state === "waiting_user" ? `${id} (needs the user)` : id));
  if (restart.problem) return `${restart.problem} New turns wait until this is fixed; queued work is kept.`;
  return waits.length ? `Pi Projects was updated. The project's supervisor restarts when these turns have ended: ${waits.join(", ")}. New turns wait until then.`
    : "Pi Projects was updated. The project's supervisor is about to restart; new turns wait for a moment.";
}
export interface TimelineItem { at: number; kind: string; id: string; [key: string]: unknown }
export interface ThreadDetail {
  thread: ThreadView; timeline: TimelineItem[]; decisions: DecisionView[]; jobs: JobView[]; artifacts: ArtifactView[];
  notice: string | null;
}

export interface DurableEvent {
  type: string; seq: number; threadId: string | null; runId: string | null; at: number; payload: any;
}

/** Splits a byte stream into JSON records on LF only (U+2028/2029 are valid inside JSON strings). */
export class LineDecoder {
  private chunks: Buffer[] = [];
  constructor(private readonly onLine: (line: string) => void) {}
  push(chunk: Buffer): void {
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(10, start);
      if (end < 0) break;
      this.chunks.push(chunk.subarray(start, end));
      const line = Buffer.concat(this.chunks).toString("utf8").replace(/\r$/, "");
      this.chunks = [];
      start = end + 1;
      if (line) this.onLine(line);
    }
    if (start < chunk.length) this.chunks.push(Buffer.from(chunk.subarray(start)));
  }
}
