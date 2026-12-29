import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type EditorChoice, findEditors } from "./editors.js";
import { openFile } from "./open-file.js";
import {
  type Component, decodePrintableKey, Editor, isKeyRelease, matchesKey, type RgbColor, ScrollView, type Terminal, TuiAltScreen, truncateToWidth, visibleWidth, VStack,
} from "@earendil-works/pi-tui";
import { WireClient } from "../protocol/client.js";
import { readLock } from "../protocol/launch.js";
import { parsePalette } from "../protocol/palette.js";
import { type DecisionView, type DurableEvent, type Snapshot, type ThreadView, VERSION } from "../protocol/wire.js";
import { accent, bold, clean, editorTheme, error as failure, muted, oneLine, paint, roomy, row, rule, scrollbar, setPalette, setTint, STATE, styled, warning, wrap } from "./style.js";
import { throttle } from "./render-throttle.js";

export interface ViewerOptions { projectId: string; projectsRoot: string; threadId?: string; terminal: Terminal; onExit: (code: number) => void }
export interface Choice { label: string; description?: string; run: () => unknown }
type Prompt =
  | { kind: "confirm"; text: string; run: () => unknown }
  | { kind: "pick"; text: string; choices: Choice[]; index: number; dismiss?: () => unknown }
  | { kind: "edit"; key: string; text: string; run: (value: string) => unknown };

/** A key and what it does. The most useful ones come first. */
export type Hint = [key: string, label: string];
export interface HelpGroup { title: string; keys?: [key: string, label: string][]; text?: string[] }
/** How long a pane keeps Pi's last colors while no coordinator is connected, so a reload does not flash. */
const PALETTE_GRACE_MS = 5000;

/** Lines that are rebuilt on every render. */
export class Lines implements Component {
  handleMouse?: Component["handleMouse"];
  constructor(private readonly build: (width: number) => string[]) {}
  render(width: number): string[] { return this.build(width).map((line) => paint(truncateToWidth(line, width))); }
  invalidate(): void {}
}

/** One line of keys. The least useful are left out when they do not fit; `last` always stays. */
export function hintLine(hints: Hint[], width: number, last?: Hint): string {
  const draw = ([key, label]: Hint) => `${bold(key)} ${muted(label)}`;
  const shown = hints.map(draw), end = last ? [draw(last)] : [];
  while (shown.length && visibleWidth([...shown, ...end].join("   ")) > width) shown.pop();
  return [...shown, ...end].join("   ");
}
const pad = (text: string, width: number): string => text + " ".repeat(Math.max(0, width - visibleWidth(text)));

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
  private root!: Component;
  private help = false;
  private readonly helpScroll = new ScrollView(new Lines((width) => this.renderHelp(width)), { primary: true, scrollbar: "auto", ...scrollbar });
  private readonly helpRoot: Component;
  private paletteTimer?: NodeJS.Timeout;

  constructor(protected readonly options: ViewerOptions) {
    this.tui = new TuiAltScreen(options.terminal);
    this.renders = throttle(() => { if (!this.stopped) this.tui.requestRender(); });
    this.editor = new Editor(this.tui, editorTheme);
    this.editor.onSubmit = (text) => this.submit(text);
    this.editor.onChange = (text) => { if (this.prompt?.kind === "edit") this.drafts.set(this.prompt.key, text); };
    this.footer = { render: (width) => this.renderFooter(width).map((line) => paint(line)), invalidate: () => this.editor.invalidate() };
    this.helpRoot = new VStack([
      { component: new Lines((width) => [` ${row(bold("Help"), muted(this.scope === "overview" ? "Overview" : this.scope), width - 2)}`]), shrink: 0 },
      { component: this.helpScroll, grow: 1, shrink: 1, basis: 0, minSize: 1 }, { component: this.footer, shrink: 0 },
    ]);
    this.tui.addInputListener((data) => this.input(data));
    this.clock = setInterval(() => this.render(), this.clockMs);
  }

  protected clockMs = 5000;
  protected abstract scope: string;
  protected abstract load(client: WireClient): Promise<void>;
  protected abstract key(key: string, data: string): void;
  protected abstract hints(narrow: boolean): Hint[];
  protected abstract helpGroups(): HelpGroup[];
  /** The colors changed: forget anything that was styled before. */
  protected restyled(): void {}
  protected layout(root: Component): void { this.root = root; this.tui.setLayoutRoot(root); }
  protected event(_event: DurableEvent): void {}
  protected ephemeral(_frame: any): void {}
  /** Escape with nothing open. */
  protected back(): void {}

  start(): void { this.tui.start(); this.watchTerminal(); void this.connect(); }
  quit(code = 0): void {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.clock);
    clearTimeout(this.paletteTimer);
    this.renders.dispose();
    this.client?.close();
    this.options.terminal.setProgramStatus({ state: "clear" });
    this.tui.stop();
    this.options.onExit(code);
  }
  protected render(): void { this.renders.request(); }

  // Colors ----------------------------------------------------------------------------------------------------------------------------
  /** Applies the palette the project shares. Without a usable one, the last colors stay for a moment and then the terminal's own return. */
  private usePalette(value: unknown): void {
    const palette = parsePalette(value);
    if (palette) {
      clearTimeout(this.paletteTimer);
      this.paletteTimer = undefined;
      setPalette(palette);
      this.repaint();
    } else if (!this.stopped) this.paletteTimer ??= setTimeout(() => { this.paletteTimer = undefined; setPalette(undefined); this.repaint(); }, PALETTE_GRACE_MS);
  }
  private repaint(): void {
    this.restyled();
    this.editor.invalidate();
    this.render();
  }
  /** Follows the terminal's own background, for panes that have no palette. */
  private watchTerminal(): void {
    let exact = false;
    const use = ({ background, foreground }: { background?: RgbColor; foreground?: RgbColor }) => {
      if (!background) return;
      exact = true;
      // A small step from the terminal's own background toward its text color suits light and dark themes.
      const to = foreground ?? (background.r + background.g + background.b > 382 ? { r: 0, g: 0, b: 0 } : { r: 255, g: 255, b: 255 });
      const mix = (from: number, target: number) => Math.round(from + (target - from) * 0.07);
      setTint(`\u001b[48;2;${mix(background.r, to.r)};${mix(background.g, to.g)};${mix(background.b, to.b)}m`);
      this.render();
    };
    // Rex may report only "dark" or "light", so a plain gray stands in until the exact background is known.
    const scheme = (value: "dark" | "light") => {
      if (exact) return;
      setTint(value === "dark" ? "\u001b[48;5;235m" : "\u001b[48;5;254m");
      this.render();
    };
    const ask = () => void this.tui.queryTerminalColors({ timeoutMs: 1000, onLateReply: use }).then(use, () => {});
    // Fires for the reply to the query below, and again when the terminal switches theme.
    this.tui.onTerminalColorSchemeChange((value) => { exact = false; scheme(value); ask(); });
    this.tui.setTerminalColorSchemeNotifications(true);
    this.options.terminal.write("\u001b[?996n");
    ask();
  }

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
        this.usePalette(hello.palette);
        client.onEvent = (event) => { this.event(event); void this.refresh(); };
        client.onEphemeral = (frame) => { if (frame.type === "project_closed") this.quit(); else if (frame.type === "palette") this.usePalette(frame.palette); else { this.ephemeral(frame); this.render(); } };
        client.onClose = () => { this.client = undefined; this.offline = "Reconnecting…"; this.usePalette(undefined); this.render(); if (!this.stopped) setTimeout(() => void this.connect(), 300); };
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

  private renderFooter(full: number): string[] {
    const width = Math.max(8, full - 2), rows = this.options.terminal.rows || 40, short = !roomy(rows);
    const lines: string[] = [];
    if (!this.client) lines.push(warning(this.offline));
    if (this.notice && this.notice.until > Date.now()) lines.push(...wrap((this.notice.error ? failure : accent)(this.notice.text), width, "", 3));
    const prompt = this.prompt;
    const question = prompt ? wrap(styled(clean(prompt.text), prompt.kind === "confirm" ? warning : bold), width, "", short ? 4 : 8) : [];
    if (prompt?.kind === "confirm") lines.push(...question, hintLine([["y", "yes"], ["any other key", "no"]], width));
    else if (prompt?.kind === "pick") {
      lines.push(...question);
      // Keep the chosen row in view when a short pane cannot show them all.
      const room = Math.max(1, rows - 7 - lines.length), all = prompt.choices.length;
      const first = all <= room ? 0 : Math.max(0, Math.min(prompt.index - Math.floor(room / 2), all - room));
      prompt.choices.slice(first, first + room).forEach((c, n) => {
        const i = first + n, on = i === prompt.index;
        lines.push(...wrap(`${on ? accent("›") : " "} ${i < 9 ? bold(String(i + 1)) : " "} ${on ? accent(oneLine(c.label)) : oneLine(c.label)}${c.description ? muted(` · ${oneLine(c.description)}`) : ""}`, width, "", all > room || short ? 1 : 2));
      });
      lines.push(hintLine([["Enter", "choose"], ["Esc", "cancel"], ...(all > room ? [["↑ ↓", `${all} choices`] as Hint] : [])], width));
    } else if (prompt?.kind === "edit") {
      lines.push(...question, ...this.editor.render(width), hintLine([["Enter", "send"], ["Esc", "save draft"], ["Shift+Enter", "new line"]], width));
    } else if (this.help) lines.push(hintLine([["Esc", "back"], ["↑ ↓", "scroll"]], width));
    else lines.push(hintLine(this.hints(width < 62), width, ["?", "help"]));
    return [rule("─".repeat(width)), ...lines].map((line) => ` ${line}`);
  }
  private renderHelp(full: number): string[] {
    const width = Math.max(8, full - 2);
    const block = (group: HelpGroup, w: number): string[] => [bold(accent(group.title)),
      ...(group.keys ?? []).flatMap(([key, label]) => wrap(muted(label), Math.max(8, w - 10)).map((line, i) => `${i ? " ".repeat(10) : `  ${pad(bold(key), 8)}`}${line}`)),
      ...(group.text ?? []).flatMap((text) => wrap(muted(text), w, "  ")), ""];
    const groups = this.helpGroups();
    if (width < 76) return ["", ...groups.flatMap((group) => block(group, width))].map((line) => ` ${line}`);
    const half = Math.floor(width / 2), columns: string[][] = [[], []];
    groups.forEach((group, i) => columns[i % 2]!.push(...block(group, half - 2)));
    return ["", ...Array.from({ length: Math.max(columns[0]!.length, columns[1]!.length) }, (_, i) => ` ${pad(columns[0]![i] ?? "", half)}${columns[1]![i] ?? ""}`)];
  }
  /** What the marks mean, for the help of both panes. */
  protected readonly marks: () => HelpGroup = () => ({ title: "Marks", keys: [
    ...(["waiting_user", "running", "queued", "idle", "stopped", "interrupted", "failed", "resolved"] as const).map((s): [string, string] => [STATE[s].color(STATE[s].mark), STATE[s].label]),
    ["⎇", "has its own worktree"], ["⚙", "background jobs running"]] });
  private toggleHelp(open: boolean): void {
    this.help = open;
    if (open) this.helpScroll.scrollToStart();
    // The other view keeps its scroll position while it is not laid out.
    this.tui.setLayoutRoot(open ? this.helpRoot : this.root);
    this.render();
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
    if (this.help) {
      if (escape || char === "?") this.toggleHelp(false);
      else if (char === "q") this.quit();
      else if (matchesKey(data, "up") || char === "k") this.helpScroll.scrollBy(-1);
      else if (matchesKey(data, "down") || char === "j") this.helpScroll.scrollBy(1);
      else if (!char) return undefined;
      return { consume: true };
    }
    if (char === "?" && !this.capturesText()) { this.toggleHelp(true); return { consume: true }; }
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
  protected stateKeys(t: ThreadView | undefined, stop: string): Hint[] {
    if (!t || t.state === "stopping") return [];
    if (t.state === "resolved") return [["R", "reopen"]];
    if (["running", "waiting_user", "queued"].includes(t.state)) return [[stop, "stop"]];
    return t.state === "idle" ? [["D", "resolve"]] : [["R", "run again"], ["D", "resolve"]];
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
      this.say(`${await openFile(file, { editor: known })} · E changes the editor`);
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
