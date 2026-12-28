import { execFileSync } from "node:child_process";
import path from "node:path";
import { WireError } from "../protocol/wire.js";
import { pidStartedAt } from "../supervisor/util.js";
import { RexAdapter } from "./adapter.js";
const SHELLS = ["sh", "bash", "zsh", "fish", "nu", "ash", "dash", "ksh", "mksh", "oksh", "pdksh", "yash"];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Keeps at most one pane or tab per scope. An attached viewer socket is the only proof that a viewer is alive. */
export class RexReconciler {
    command;
    log;
    saved;
    views = new Map();
    opening = new Map();
    stopEvents;
    rex;
    block;
    /** Bumped when panes are closed, so an open that was already in flight closes what it made. */
    epoch = 0;
    constructor(command, log, saved) {
        this.command = command;
        this.log = log;
        this.saved = saved;
        for (const [scope, view] of Object.entries(saved?.load() ?? {}))
            this.views.set(scope, { ...view, attached: false, seenAt: Date.now() });
    }
    set(scope, view) { this.views.set(scope, view); this.save(); }
    forget(scope) { if (this.views.delete(scope))
        this.save(); }
    save() { this.saved?.save(Object.fromEntries([...this.views].map(([scope, { blockId, windowId }]) => [scope, { blockId, windowId }]))); }
    get available() { return !!this.rex && !!this.block; }
    /** The coordinator can move to another pane or reopen, so its latest hello always wins. */
    setCoordinator(bin, block) {
        if (!bin || !block) {
            this.stopEvents?.();
            this.stopEvents = this.rex = this.block = undefined;
            return;
        }
        if (this.block === block && this.rex?.bin === bin)
            return;
        this.stopEvents?.();
        this.rex = new RexAdapter(bin);
        this.block = block;
        // The user may have started Pi in a pane that Rex restored as a shell.
        for (const [scope, view] of this.views)
            if (view.blockId === block)
                this.forget(scope);
        this.stopEvents = this.rex.events(block, (event) => {
            if (!/clos|remov|exit/.test(String(event.type)))
                return;
            const ids = JSON.stringify(event);
            for (const [scope, view] of this.views)
                if (!view.attached && ids.includes(view.blockId))
                    this.forget(scope);
        });
    }
    attached(scope, blockId) {
        const known = this.views.get(scope);
        const id = blockId || known?.blockId;
        if (id)
            this.set(scope, { blockId: id, windowId: known?.blockId === id ? known.windowId : undefined, attached: true, seenAt: Date.now() });
    }
    detached(scope, blockId) {
        const view = this.views.get(scope);
        if (view && (!blockId || view.blockId === blockId)) {
            view.attached = false;
            view.seenAt = Date.now();
        }
    }
    /** Opens a thread's tab, or finds the open one, and switches the user's app to it. Returns why the app did not switch, if it did not. */
    async visit(scope, label, asker) {
        await this.open(scope, label, true);
        const { rex, block } = this, view = this.views.get(scope);
        if (!rex || !block || !view)
            return undefined;
        try {
            const windowId = (await rex.inspect(block, view.blockId))?.block?.window_id ?? view.windowId;
            if (windowId)
                await rex.show(asker || block, windowId);
            return undefined;
        }
        catch (error) {
            this.log(`rex: could not switch to ${scope}: ${error.message}`);
            return error.message;
        }
    }
    open(scope, label, focus) {
        const running = this.opening.get(scope);
        if (running && running.epoch === this.epoch)
            return running.work;
        const epoch = this.epoch;
        const work = this.ensure(scope, label, focus, epoch).finally(() => {
            // A newer open for the same scope may have replaced this entry after a closeAll.
            if (this.opening.get(scope)?.work === work)
                this.opening.delete(scope);
        });
        this.opening.set(scope, { epoch, work });
        if (scope === "overview")
            void this.sweep();
        return work;
    }
    /** Closes thread tabs that Rex restored as empty shells. */
    async sweep() {
        const { rex, block } = this;
        if (!rex || !block)
            return;
        await Promise.all([...this.views].map(async ([scope, view]) => {
            if (scope === "overview" || view.attached || this.opening.has(scope))
                return;
            const gone = !await rex.inspect(block, view.blockId);
            const left = gone ? "gone" : await this.leftover(rex, view);
            if (view.attached || this.views.get(scope) !== view || left === "viewer")
                return;
            if (left === "empty") {
                await rex.closeBlock(block, view.blockId);
                this.log(`rex: closed the empty pane of ${scope}`);
            }
            this.forget(scope);
        })).catch((error) => this.log(`rex: ${error.message}`));
    }
    /**
     * What is in a pane whose viewer is not connected. After a restart, Rex fills it with a new shell, which the user may
     * have started to use. Only a shell that shows nothing but its first prompt counts as empty.
     */
    async leftover(rex, view, attached = view.attached) {
        for (let tries = 0;; tries++) {
            const front = await rex.foreground(view.blockId);
            if (attached)
                return "viewer";
            if (front === null)
                return "empty";
            if (front) {
                if (commandOf(front.pid).includes(path.basename(this.command.script)))
                    return "viewer";
                if (SHELLS.includes(front.name.replace(/^-/, ""))) {
                    const lines = (await rex.screen(view.blockId).catch(() => "?\n?\n?\n?")).split("\n").filter((line) => line.trim() && !line.startsWith("Last login:"));
                    // Some prompts take a few lines. That is only told apart from a used shell while the shell is new.
                    const fresh = Date.now() - Date.parse(pidStartedAt(front.pid) ?? "") < 120_000;
                    return lines.length <= (fresh ? 3 : 1) ? "empty" : "used";
                }
                // Another program is in front of the pane, so it is in use.
                return "used";
            }
            // Rex could not say yet what is in the pane.
            if (tries === 5)
                return "used";
            await pause(500);
        }
    }
    async ensure(scope, label, focus, epoch) {
        const { rex, block } = this;
        if (!rex || !block)
            throw new WireError("REX_UNAVAILABLE", "Rex panes are not available for this coordinator");
        const stale = () => this.epoch !== epoch;
        let view = this.views.get(scope);
        if (view) {
            const info = await rex.inspect(block, view.blockId);
            if (stale())
                return;
            if (info) {
                // A viewer that just started may still be connecting.
                const left = await this.leftover(rex, view);
                if (stale())
                    return;
                while (left === "viewer" && !view.attached && Date.now() - view.seenAt < 5000) {
                    await pause(100);
                    if (stale())
                        return;
                }
                if (view.attached) {
                    const windowId = info.block?.window_id ?? view.windowId;
                    const home = scope === "overview" ? (await rex.inspect(block, block))?.block?.window_id : windowId;
                    if (stale())
                        return;
                    if (windowId === home) {
                        if (focus)
                            await (scope === "overview" ? rex.focusBlock(block, view.blockId) : rex.focusWindow(block, windowId));
                        return;
                    }
                }
                // Dead viewer, or an Overview left beside the coordinator's previous pane. A shell that is in use stays.
                if (view.attached || left !== "used")
                    await rex.closeBlock(block, view.blockId);
                if (stale())
                    return;
            }
            this.forget(scope);
        }
        if (stale())
            return;
        const { node, script, args, hostModules } = this.command;
        const command = [node, script, ...args, ...(scope === "overview" ? [] : ["--thread", scope])];
        const env = { PI_HOST_NODE_MODULES: hostModules, REX_BIN: rex.bin };
        const opened = scope === "overview" ? await rex.openOverview(block, label, env, command) : await rex.openTab(block, label, env, command);
        if (stale()) {
            await rex.closeBlock(block, opened.blockId);
            return;
        }
        view = this.views.get(scope);
        this.set(scope, { ...opened, attached: view?.attached ?? false, seenAt: Date.now() });
        this.log(`rex: opened ${scope} in ${opened.blockId}`);
        if (scope === "overview" && focus && !stale())
            await rex.focusBlock(block, opened.blockId);
    }
    /**
     * Closes this project's panes, for example when Pi quits. The supervisor stays alive; reopening opens new panes.
     * A pane that now holds another program or a shell the user has used is left alone.
     */
    async closeAll() {
        ++this.epoch;
        const { rex, block } = this;
        const pending = [...this.opening.values()].map((entry) => entry.work);
        const entries = [...this.views].map(([scope, view]) => ({ scope, view }));
        this.views.clear();
        this.save();
        // An open already in flight sees the new epoch and closes what it opened.
        await Promise.allSettled(pending);
        if (!rex || !block)
            return;
        const closing = new Set();
        await Promise.all(entries.map(async ({ scope, view }) => {
            // The coordinator's own pane is never ours to close.
            if (view.blockId === block)
                return;
            // Check what is in the pane now, in case the viewer exited and the user started using the shell or another app.
            if (!await rex.inspect(block, view.blockId))
                return;
            const left = await this.leftover(rex, view, false);
            if (left === "used") {
                this.log(`rex: left the pane of ${scope} open because it is in use`);
                return;
            }
            closing.add(view.blockId);
            await rex.closeBlock(block, view.blockId);
            this.log(`rex: closed the pane of ${scope}`);
        }));
        // A viewer that reattached to a pane while it was closing must not keep that old pane open or remembered.
        for (const [scope, view] of [...this.views]) {
            if (!closing.has(view.blockId))
                continue;
            if (this.views.get(scope) === view)
                this.forget(scope);
        }
    }
    dispose() { this.stopEvents?.(); }
}
const commandOf = (pid) => { try {
    return execFileSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" });
}
catch {
    return "";
} };
