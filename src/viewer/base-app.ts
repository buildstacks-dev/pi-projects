import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type EditorChoice, findEditors } from "./editors.js";
import { openFile } from "./open-file.js";
import {
  type Component, decodePrintableKey, Editor, isKeyRelease, matchesKey, type Terminal, TuiAltScreen, truncateToWidth,
} from "@earendil-works/pi-tui";
import { WireClient } from "../protocol/client.js";
import { readLock } from "../protocol/launch.js";
import { type DecisionView, type DurableEvent, type Snapshot, type ThreadView, VERSION } from "../protocol/wire.js";
import { bold, clean, cyan, dim, editorTheme, oneLine, red, wrap, yellow } from "./style.js";
import { throttle } from "./render-throttle.js";

export interface ViewerOptions { projectId: string; projectsRoot: string; threadId?: string; terminal: Terminal; onExit: (code: number) => void }
export interface Choice { label: string; description?: string; run: () => unknown }
type Prompt =
  | { kind: "confirm"; text: string; run: () => unknown }
  | { kind: "pick"; text: string; choices: Choice[]; index: number; dismiss?: () => unknown }
  | { kind: "edit"; key: string; text: string; run: (value: string) => unknown };

/** Lines that are rebuilt on every render. */
export class Lines implements Component {
  handleMouse?: Component["handleMouse"];
  constructor(private readonly build: (width: number) => string[]) {}
  render(width: number): string[] { return this.build(width).map((line) => truncateToWidth(line, width)); }
  invalidate(): void {}
}

/** Connection, prompts, notices and key handling shared by the Overview pane and the worker tabs. */
export abstract class BaseApp {
  readonly tui: TuiAltScreen;
  protected client?: WireClient;
  protected snapshot?: Snapshot;
  protected prompt?: Prompt;
  protected readonly footer: Component;
  private readonly editor: Editor;
  private readonly drafts = new Map<string, string>();
  private readonly renders: { request: () => void; dispose: () => void };
  private readonly clock: NodeJS.Timeout;
  private notice?: { text: string; error: boolean; until: number };
  private offline = "Connecting…";
  private loading = false;
  private loadAgain = false;
  private stopped = false;

  constructor(protected readonly options: ViewerOptions) {
    this.tui = new TuiAltScreen(options.terminal);
    this.renders = throttle(() => { if (!this.stopped) this.tui.requestRender(); });
    this.editor = new Editor(this.tui, editorTheme);
    this.editor.onSubmit = (text) => this.submit(text);
    this.editor.onChange = (text) => { if (this.prompt?.kind === "edit") this.drafts.set(this.prompt.key, text); };
    this.footer = { render: (width) => this.renderFooter(width), invalidate: () => this.editor.invalidate() };
    this.tui.addInputListener((data) => this.input(data));
    this.clock = setInterval(() => this.render(), this.clockMs);
  }

  protected clockMs = 5000;
  protected abstract scope: string;
  protected abstract load(client: WireClient): Promise<void>;
  protected abstract key(key: string, data: string): void;
  protected abstract hints(width: number): string[];
  protected event(_event: DurableEvent): void {}
  protected ephemeral(_frame: any): void {}
  /** Escape with nothing open. */
  protected back(): void {}

  start(): void { this.tui.start(); void this.connect(); }
  quit(code = 0): void {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.clock);
    this.renders.dispose();
    this.client?.close();
    this.options.terminal.setProgramStatus({ state: "clear" });
    this.tui.stop();
    this.options.onExit(code);
  }
  protected render(): void { this.renders.request(); }

  // Connection ------------------------------------------------------------------------------------------------------------------------
  private async connect(): Promise<void> {
    while (!this.stopped) {
      const lock = readLock(this.options.projectsRoot, this.options.projectId);
      if (!lock) this.offline = "The project is not running. Open it in Pi with /project open.";
      else try {
        const client = await WireClient.connect(lock.socketPath, 1000);
        const hello = await client.hello({ role: "viewer", projectId: this.options.projectId, scope: this.scope, rexBlock: process.env.REX_BLOCK, version: VERSION });
        if (this.stopped) { client.close(); return; }
        this.client = client;
        this.snapshot = hello.snapshot;
        client.onEvent = (event) => { this.event(event); void this.refresh(); };
        client.onEphemeral = (frame) => { if (frame.type === "project_closed") this.quit(); else { this.ephemeral(frame); this.render(); } };
        client.onClose = () => { this.client = undefined; this.offline = "Reconnecting…"; this.render(); if (!this.stopped) setTimeout(() => void this.connect(), 300); };
        await this.refresh();
        return;
      } catch (error) { this.offline = `Cannot reach the project: ${(error as Error).message}`; }
      this.render();
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  protected async refresh(): Promise<void> {
    if (this.loading) { this.loadAgain = true; return; }
    this.loading = true;
    try {
      do {
        this.loadAgain = false;
        const client = this.client;
        if (!client) return;
        this.snapshot = await client.request("get_snapshot", {}, 10_000);
        await this.load(client);
        this.reportStatus();
      } while (this.loadAgain);
    } catch (error) { this.say((error as Error).message, true); } finally { this.loading = false; this.render(); }
  }
  protected pendingDecisions(): DecisionView[] { return this.snapshot?.decisions ?? []; }
  private reportStatus(): void {
    const decisions = this.pendingDecisions();
    this.options.terminal.setProgramStatus(decisions.length
      ? { state: "blocked", app: "pi-projects", kind: decisions.some((d) => d.kind === "permission") ? "permission" : "question", message: oneLine(`${decisions[0]!.threadId}: ${decisions[0]!.question}`) }
      : { state: "clear" });
  }
  protected async request(op: string, body: Record<string, unknown> = {}): Promise<any> {
    if (!this.client) throw new Error(this.offline);
    return this.client.request(op, body);
  }
  /** Runs an action and shows its error in the footer. */
  protected act(run: () => unknown): void { void (async () => run())().catch((error: Error) => this.say(error.message, true)); }

  // Footer and prompts ------------------------------------------------------------------------------------------------------------------
  protected say(text: string, error = false): void { this.notice = { text: oneLine(text), error, until: Date.now() + (error ? 8000 : 4000) }; this.render(); }
  protected confirm(text: string, run: () => unknown): void { this.prompt = { kind: "confirm", text, run }; this.render(); }
  protected pick(text: string, choices: Choice[], dismiss?: () => unknown): void {
    if (!choices.length) return;
    this.prompt = { kind: "pick", text, choices, index: 0, dismiss }; this.render();
  }
  /** Opens the editor. Drafts are kept by key until sent. */
  protected edit(key: string, text: string, run: (value: string) => unknown): void {
    this.prompt = { kind: "edit", key, text, run };
    this.editor.setText(this.drafts.get(key) ?? "");
    this.tui.setFocus(this.editor);
    this.render();
  }
  private submit(value: string): void {
    const prompt = this.prompt;
    if (prompt?.kind !== "edit") return;
    const text = value.trim();
    this.closePrompt();
    if (!text) return;
    this.act(async () => {
      try { await prompt.run(text); this.drafts.delete(prompt.key); } catch (error) { this.drafts.set(prompt.key, text); throw error; }
    });
  }
  protected closePrompt(): void { this.prompt = undefined; this.tui.setFocus(null); this.render(); }

  private renderFooter(width: number): string[] {
    const lines: string[] = [dim("─".repeat(width))];
    if (!this.client) lines.push(yellow(this.offline));
    if (this.notice && this.notice.until > Date.now()) lines.push(...wrap(this.notice.error ? red(this.notice.text) : cyan(this.notice.text), width, "", 3));
    const prompt = this.prompt;
    if (prompt?.kind === "confirm") lines.push(...wrap(`${yellow(clean(prompt.text))} ${bold("y/N")}`, width));
    else if (prompt?.kind === "pick") {
      lines.push(...wrap(bold(clean(prompt.text)), width, "", 8));
      prompt.choices.forEach((c, i) => lines.push(...wrap(`${i === prompt.index ? cyan("›") : " "} ${i < 9 ? bold(String(i + 1)) : " "} ${i === prompt.index ? cyan(oneLine(c.label)) : oneLine(c.label)}${c.description ? dim(` · ${oneLine(c.description)}`) : ""}`, width, "", 2)));
      lines.push(dim("[Enter] choose  [Esc] cancel"));
    } else if (prompt?.kind === "edit") {
      lines.push(...wrap(bold(clean(prompt.text)), width, "", 8), ...this.editor.render(width), dim("Enter send · Shift+Enter new line · Esc save draft"));
    } else lines.push(...this.hints(width).map(dim));
    return lines;
  }

  // Keys --------------------------------------------------------------------------------------------------------------------------------------
  private input(data: string): { consume: boolean } | undefined {
    if (isKeyRelease(data)) return { consume: true };
    // The terminal is in raw mode, so Ctrl+C arrives as a key.
    if (matchesKey(data, "ctrl+c")) { this.quit(); return { consume: true }; }
    const prompt = this.prompt;
    const escape = matchesKey(data, "escape");
    if (prompt?.kind === "edit") {
      if (!escape) { this.render(); return undefined; }
      this.closePrompt();
      return { consume: true };
    }
    const char = decodePrintableKey(data) ?? (data.length === 1 && data >= " " ? data : "");
    if (prompt?.kind === "confirm") {
      this.closePrompt();
      if (char.toLowerCase() === "y") this.act(prompt.run);
      return { consume: true };
    }
    if (prompt?.kind === "pick") {
      const step = matchesKey(data, "up") || char === "k" ? -1 : matchesKey(data, "down") || char === "j" ? 1 : 0;
      const direct = /^[1-9]$/.test(char) ? prompt.choices[Number(char) - 1] : undefined;
      if (escape) { this.closePrompt(); if (prompt.dismiss) this.act(prompt.dismiss); }
      else if (step) { prompt.index = (prompt.index + step + prompt.choices.length) % prompt.choices.length; this.render(); }
      else if (direct || matchesKey(data, "enter")) { this.closePrompt(); this.act((direct ?? prompt.choices[prompt.index]!).run); }
      return { consume: true };
    }
    if (escape) { this.back(); this.render(); return { consume: true }; }
    const named = (["up", "down", "enter", "tab", "shift+tab", "backspace"] as const).find((k) => matchesKey(data, k));
    if (!named && !char) return undefined; // Page keys, search and the mouse belong to the scroll view.
    if (!this.capturesText() && (char === "q")) { this.quit(); return { consume: true }; }
    this.key(named ?? char, data);
    this.render();
    return { consume: true };
  }
  protected capturesText(): boolean { return false; }

  // Actions both views share --------------------------------------------------------------------------------------------------------------------
  protected answer(decision: DecisionView): void {
    const head = `${decision.threadId} · ${decision.question}`;
    const send = (outcome: string, answer: string) => async () => {
      await this.request("answer_decision", { decisionId: decision.id, outcome, answer });
      this.say(`Answered ${decision.id}: ${answer}`);
    };
    const dialog = decision.source === "rpc_ui";
    const write = () => this.edit(`answer:${decision.id}`, head, async (text) => {
      if (!dialog) await this.request("reply_thread", { threadId: decision.threadId, text });
      else if (decision.method === "input" || decision.method === "editor") await send("answered", text)();
      else { await this.request("decision_text", { decisionId: decision.id, text }); this.say("Sent to the coordinator to interpret"); return; }
      this.say(`Sent to ${decision.threadId}`);
    });
    const choices: Choice[] = decision.method === "confirm" ? [{ label: "Yes", run: send("approved", "yes") }, { label: "No", run: send("declined", "no") }]
      : (decision.options ?? []).map((o) => ({ label: o.label, description: o.description, run: send("answered", o.label) }));
    if (!choices.length) return write();
    if (dialog || decision.allowFreeform) choices.push({ label: "Answer in your own words…", run: write });
    if (dialog && decision.method !== "confirm") choices.push({ label: "Cancel this request", run: send("declined", "declined") });
    this.pick(head, choices);
  }
  protected reply(threadId: string, title: string): void {
    this.edit(`reply:${threadId}`, `Reply directly to ${threadId} · ${title} (or /model <provider/id>)`, (text) => this.sendReply(threadId, title, text));
  }
  private async sendReply(threadId: string, title: string, text: string, reopen = false): Promise<void> {
    const command = /^\/model(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (command) { await this.changeModel(threadId, (command[1] ?? "").trim()); return; }
    try {
      await this.request("reply_thread", { threadId, text, reopen });
      this.say(`Sent to ${threadId}`);
    } catch (error) {
      if ((error as { code?: string }).code !== "TARGET_RESOLVED") throw error;
      this.confirm(`${threadId} · ${title} is resolved. Reopen it and send?`, () => this.sendReply(threadId, title, text, true));
    }
  }
  /** A viewer pane is the user's own keyboard, so this changes the model directly and never sends the command to the thread. */
  private async changeModel(threadId: string, rest: string): Promise<void> {
    const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    const parts = rest.split(/\s+/).filter(Boolean);
    if (!parts.length) {
      const t = this.snapshot?.threads.find((x) => x.id === threadId);
      const name = t?.model ?? this.snapshot?.project.defaultModel ?? "Pi's default model";
      this.say(`${threadId} uses ${name} (${t?.thinkingLevel ?? "medium"}). Type /model <provider/id> [${levels.join("|")}], or /model default.`);
      return;
    }
    const [first, second, ...more] = parts;
    if (more.length || (second && !levels.includes(second)))
      throw new Error(`Usage: /model <provider/id> [${levels.join("|")}], or /model default`);
    let model: string;
    if (first === "default") model = "default";
    else if (/^[^/\s]+\/.+$/.test(first ?? "")) model = first!;
    else throw new Error(`Usage: /model <provider/id> [${levels.join("|")}], or /model default`);
    const result = await this.request("set_thread_model", { threadId, model, ...(second ? { thinkingLevel: second } : {}) });
    this.say(`${result.threadId} now uses ${result.model} (${result.thinkingLevel}) ${result.applies}`);
    await this.refresh();
  }
  protected stateKeys(t: ThreadView | undefined, stop: string): string[] {
    if (!t || t.state === "stopping") return [];
    if (t.state === "resolved") return ["[R] reopen"];
    if (["running", "waiting_user", "queued"].includes(t.state)) return [`[${stop}] stop`];
    return t.state === "idle" ? ["[D] resolve"] : ["[D] resolve", "[R] run again"];
  }
  protected resolveThread(t: ThreadView): void {
    if (t.state === "resolved") return this.say(`${t.id} is already resolved`);
    this.confirm(`Resolve ${t.id} · ${t.title}?`, async () => {
      const result = await this.request("resolve_task", { threadId: t.id, resolved: true });
      this.say(result.decisionId ? "Press a to choose what to do with the worktree." : `Resolved ${t.id}`);
    });
  }
  protected reopenOrRetry(t: ThreadView): void {
    if (t.state === "resolved") this.act(async () => { await this.request("resolve_task", { threadId: t.id, resolved: false }); this.say(`Reopened ${t.id}. Press r to reply.`); });
    else if (["failed", "interrupted", "stopped"].includes(t.state)) this.act(async () => { await this.request("retry_task", { threadId: t.id }); this.say(`Running ${t.id} again`); });
    else this.say(`${t.id} does not need a retry`);
  }
  protected stopThread(threadId: string): void {
    const thread = this.snapshot?.threads.find((t) => t.id === threadId);
    if (!thread || !["running", "waiting_user", "queued"].includes(thread.state)) { this.say(`${threadId} is not running`); return; }
    const jobs = thread.runningJobs ? ` Its ${thread.runningJobs} background job(s) keep running.` : "";
    this.confirm(`Stop ${thread.id} · ${thread.title}?${jobs}`, async () => { await this.request("stop_task", { threadId }); this.say(`Stopping ${threadId}`); });
  }
  // Settings the panes remember, shared by all projects.
  private get settingsFile(): string { return path.join(this.options.projectsRoot, "viewer.json"); }
  protected settings(): Record<string, any> { try { return JSON.parse(readFileSync(this.settingsFile, "utf8")) ?? {}; } catch { return {}; } }
  protected remember(change: Record<string, unknown>): void { try { writeFileSync(this.settingsFile, JSON.stringify({ ...this.settings(), ...change }), { mode: 0o600 }); } catch {} }

  /** Writes a thread's log, or all of the project's, as readable files and opens them in the editor the user chose. */
  protected openLogs(threadId?: string): void {
    const { editor } = this.settings();
    if (editor === undefined) return this.chooseEditor(() => this.openLogs(threadId));
    this.say(threadId ? `Preparing the log of ${threadId}…` : "Preparing the logs…");
    this.act(async () => {
      const file = (await this.client?.request("write_logs", { threadId }, 120_000))?.path;
      if (!file) throw new Error(this.offline);
      const known = findEditors().find((e) => e.name === editor);
      this.say(`${await openFile(file, { editor: known })} · [E] changes the editor`);
    });
  }
  protected chooseEditor(then?: () => void): void {
    const pick = (editor: string) => () => { this.remember({ editor }); if (then) then(); else this.say(`Logs open in ${editor || "the system's own app"}`); };
    this.pick("Open logs in which editor?", [...findEditors().map((e: EditorChoice) => ({ label: e.name, run: pick(e.name) })),
      { label: "The system's own app", description: "Your default app for Markdown, and the file manager for folders", run: pick("") }]);
  }
  /** Goes to a thread's tab. */
  protected visit(threadId: string): void {
    this.act(async () => {
      const { problem } = await this.request("open_rex_view", { scope: threadId });
      if (problem) this.say(`The tab of ${threadId} is open, but Rex did not switch to it. Check that Remote Control is on in Rex's settings. ${problem}`, true);
    });
  }
  protected openFile(file: string | null, edit = false): void {
    if (!file) { this.say("This file is no longer available", true); return; }
    this.say(`Opening ${path.basename(file)}`);
    openFile(file, { edit }).then((message) => this.say(message), (error: Error) => this.say(`Could not open the file: ${error.message}`, true));
  }
}
