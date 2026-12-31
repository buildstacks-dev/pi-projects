import type { Core } from "./core.js";
import type { WorkerRunner } from "./worker-runner.js";

/** Decides which threads may run: creation order, dependencies, and the project's concurrency cap. */
export class Scheduler {
  private scheduled = false;
  private timer: NodeJS.Timeout;
  paused = false;
  constructor(private readonly core: Core, private readonly runner: WorkerRunner) {
    this.timer = setInterval(() => { if (!this.paused && !core.held()) this.runner.watchdog(); this.tick(); }, Math.min(5000, Math.max(50, core.timings.watchdogMs / 4)));
    this.timer.unref();
  }
  wake(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      try { this.tick(); } catch (error) { this.core.log.write(`scheduler: ${(error as Error).stack}`); }
    });
  }
  dispose(): void { this.paused = true; clearInterval(this.timer); }

  blockedBy(threadId: string): string[] {
    return this.core.store.all(`SELECT d.depends_on_thread_id AS id FROM thread_dependencies d JOIN threads t ON t.id = d.depends_on_thread_id
      WHERE d.thread_id = ? AND t.state <> 'resolved'`, threadId).map((r) => r.id);
  }
  private tick(): void {
    if (this.paused) return;
    const { store } = this.core;
    const cap: number = store.projectRow().max_concurrent_workers;
    const waiting = store.all(`SELECT thread_id AS id, MAX(wakes) AS wakes FROM deliveries WHERE status='queued' GROUP BY thread_id ORDER BY MIN(created_at), MIN(id)`);
    // Messages stay queued too: one that arrives as a turn ends would start another.
    if (!waiting.length || this.core.held()) return;
    for (const { id, wakes } of waiting) {
      if (this.runner.canAccept(id)) { this.runner.flush(id); continue; }
      if (this.runner.isBusy(id)) continue;
      const state = store.threadRow(id)!.state;
      if (!["queued", "idle", "waiting_user"].includes(state) || (!wakes && state !== "queued")) continue;
      if (this.blockedBy(id).length) continue;
      if (store.get("SELECT 1 AS x FROM work_order_members m JOIN work_orders w ON w.id=m.work_order_id WHERE m.thread_id=? AND w.status='paused' LIMIT 1", id)) continue;
      if (this.runner.slotsUsed(cap) >= cap) continue;
      while (this.runner.processCount() >= cap && this.runner.evictIdle(id)) { /* make room for one more process */ }
      this.runner.launch(id);
    }
  }
}
