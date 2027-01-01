import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ensureProjectDirs, projectPaths } from "../config/paths.js";
import { resolvePiBin } from "../config/preflight.js";
import { IndexDb } from "../db/index-db.js";
import { Store } from "../db/store.js";
import { WireClient } from "../protocol/client.js";
import { connectSupervisor, type LaunchOptions, readLock } from "../protocol/launch.js";
import type { DurableEvent, Snapshot, ThreadDetail } from "../protocol/wire.js";
import { RpcWorkerProcess } from "../supervisor/rpc-process.js";
import { pidStartedAt, sameProcess } from "../supervisor/util.js";

export const PI_BIN = resolvePiBin(path.join(homedir(), ".pi", "agent"));
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Processes this test run started, with their start times so a recycled PID is never touched. */
const started = new Map<number, string>();
export function trackProcess(pid: number | undefined, startedAt = pid ? pidStartedAt(pid) : null): void {
  if (pid && startedAt) started.set(pid, startedAt);
}
export function untrackProcess(pid: number | undefined): void { if (pid) started.delete(pid); }
function killGroups(signal: NodeJS.Signals): void {
  for (const [pid, startedAt] of [...started]) {
    if (!sameProcess(pid, startedAt)) { started.delete(pid); continue; }
    try { process.kill(-pid, signal); } catch { try { if (sameProcess(pid, startedAt)) process.kill(pid, signal); } catch {} }
  }
}
function killGroupNow(pid: number, startedAt: string | null, signal: NodeJS.Signals = "SIGKILL"): void {
  if (!sameProcess(pid, startedAt)) return;
  try { process.kill(-pid, signal); } catch { try { if (sameProcess(pid, startedAt)) process.kill(pid, signal); } catch {} }
}
function installSignalCleanup(): void {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    const handler = () => {
      killGroups("SIGKILL");
      process.removeListener(signal, handler);
      process.kill(process.pid, signal);
    };
    process.on(signal, handler);
  }
  process.on("exit", () => killGroups("SIGKILL"));
}
installSignalCleanup();

/** CI runners are several times slower than a developer Mac, so poll budgets scale there (CI=true, or PI_TEST_TIMEOUT_SCALE); the conditions never do. */
const TIMEOUT_SCALE = Number(process.env.PI_TEST_TIMEOUT_SCALE ?? (process.env.CI ? 3 : 1)) || 1;

export async function until<T>(what: string, check: () => T | Promise<T>, timeoutMs = 20_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs * TIMEOUT_SCALE;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(40);
  }
}

export interface Ask {
  /** Everything the model was sent, as text. */
  all: string; system: string; last: string; lastRole: string; thread: string; tools: string[]; turn: number; messages: any[]; model: string; effort?: string;
  /** The tool declarations as sent, and whether Pi sent this only to keep its prompt cache warm. */
  toolset: unknown[]; warm: boolean;
}
export interface Say { text?: string; tools?: { name: string; args: unknown }[]; delayMs?: number; status?: number; /** Prompt size to report. */ promptTokens?: number }

const flat = (content: any): string => typeof content === "string" ? content : Array.isArray(content) ? content.map((c) => c.text ?? (c.type === "image_url" ? "[image]" : "")).join("\n") : "";

/** An OpenAI-compatible endpoint whose answers are scripted by the test, so real Pi runs without a real model. */
export async function fakeModel(respond: (ask: Ask) => Say | Promise<Say>): Promise<{ url: string; asks: Ask[]; close: () => void }> {
  const asks: Ask[] = [];
  let calls = 0;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || "{}");
    const messages: any[] = body.messages ?? [];
    const all = messages.map((m) => flat(m.content)).join("\n");
    const final = messages.at(-1);
    const ask: Ask = {
      all, system: messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => flat(m.content)).join("\n"),
      last: flat(final?.content), lastRole: final?.role, thread: /<task delivery="[^"]+" id="(T\d+)"/.exec(all)?.[1] ?? "coordinator",
      tools: (body.tools ?? []).map((t: any) => t.function.name), turn: messages.filter((m) => m.role === "assistant").length, messages,
      model: body.model, effort: body.reasoning_effort,
      toolset: body.tools ?? [], warm: (body.max_completion_tokens ?? body.max_tokens) === 1,
    };
    asks.push(ask);
    const say = await respond(ask);
    if (say.delayMs) await sleep(say.delayMs);
    if (say.status) { res.writeHead(say.status, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: "scripted failure" } })); return; }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta: unknown, finish: string | null = null) =>
      res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "script", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    chunk({ role: "assistant", content: say.text ?? "" });
    say.tools?.forEach((t, index) => chunk({ tool_calls: [{ index, id: `call_${++calls}`, type: "function", function: { name: t.name, arguments: JSON.stringify(t.args) } }] }));
    chunk({}, say.tools?.length ? "tool_calls" : "stop");
    res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "script", choices: [], usage: { prompt_tokens: say.promptTokens ?? 100, completion_tokens: 10, total_tokens: (say.promptTokens ?? 100) + 10 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as any).port}/v1`, asks, close: () => { server.closeAllConnections(); server.close(); } };
}

/** Installs a stand-in outside agent (an ACP provider) in a test agent folder. It runs no real agent and spends no plan. */
export function installOutsideProvider(agentDir: string, options: { provider?: string; name?: string; api?: string; delayMs?: number } = {}): void {
  const provider = options.provider ?? "outside", name = options.name ?? "Outside", api = options.api ?? "outside-acp", delay = options.delayMs ?? 900;
  mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
  writeFileSync(path.join(agentDir, "extensions", `${provider}.ts`), `
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
let turns = 0;
export default (pi) => pi.registerProvider(${JSON.stringify(provider)}, { name: ${JSON.stringify(name)}, api: ${JSON.stringify(api)}, baseUrl: "acp://local", apiKey: "none",
  models: [{ id: "agent", name: "Agent", input: ["text"], reasoning: false, contextWindow: 100000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  streamSimple(model) {
    const stream = createAssistantMessageEventStream();
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const message = { role: "assistant", provider: model.provider, model: model.id, api: model.api, timestamp: Date.now(), stopReason: "stop", usage, content: [{ type: "text", text: "Outside turn " + ++turns }] };
    stream.push({ type: "start", partial: message });
    setTimeout(() => {
      stream.push({ type: "done", reason: "stop", message });
      stream.end();
    }, ${delay});
    return stream;
  } });
`);
}

export interface World {
  dir: string; agentDir: string; projectsRoot: string; projectRoots: Set<string>; workspace: string; projectId: string; client: WireClient; events: DurableEvent[];
  asks: Ask[]; launch: LaunchOptions;
  /** The copy of the plugin this world runs, if it asked for one. */
  plugin?: string;
  ask(text: string): Promise<string>;
  start(title: string, extra?: Record<string, unknown>): Promise<string>;
  snapshot(): Promise<Snapshot>;
  thread(id: string): Promise<ThreadDetail>;
  state(id: string, state: string, timeoutMs?: number): Promise<void>;
  reconnect(options?: Record<string, unknown>): Promise<WireClient>;
  supervisorPid(): number;
  store<T>(fn: (store: Store) => T): T;
  close(): Promise<void>;
}

export interface WorldOptions { /** Run a copy of the plugin, which the test may change; or the dist folder of another version. */ plugin?: boolean | string; timings?: Record<string, number>; supervisorEnv?: Record<string, string>; deep?: boolean; trusted?: boolean; /** Default model: script, other, or native, which takes system messages mid-conversation. */ model?: string; settings?: Record<string, unknown>; modelFields?: Record<string, unknown>; setup?: (w: { workspace: string; agentDir: string; projectDir: string }) => void; /** How long close() waits for a supervisor to stop before SIGKILL. */ closeWaitMs?: number }

/** A real supervisor, real Pi workers and a scripted model, all inside one temporary folder. */
export async function world(respond: (ask: Ask) => Say | Promise<Say>, options: WorldOptions = {}): Promise<World> {
  if (!PI_BIN) throw new Error("Pi is not installed");
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), options.deep ? `pi-projects-${"long-".repeat(14)}` : "pi-projects-")));
  const agentDir = path.join(dir, "agent"), workspace = path.join(dir, "work"), projectsRoot = path.join(agentDir, "projects");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const model = await fakeModel(respond);
  writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({ providers: { fake: {
    baseUrl: model.url, api: "openai-completions", apiKey: "test-only", models: ["script", "other", "native"].map((id) => ({ id, ...(id === "native" ? { compat: { supportsMidConvoSystemMessages: true } } : {}), reasoning: true, input: ["text", "image"], cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, ...options.modelFields })),
  } } }));
  writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: options.model ?? "script", quietStartup: true, retry: { enabled: false }, ...options.settings }));
  const projectId = "P-test0001";
  const paths = projectPaths(projectsRoot, projectId);
  ensureProjectDirs(paths);
  options.setup?.({ workspace, agentDir, projectDir: paths.dir });
  const seed = new Store(paths.db, projectId);
  seed.createProject({ name: "Test", workspaceRoot: workspace, sessionFile: null, model: `fake/${options.model ?? "script"}`, thinking: "low" });
  seed.close();
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const plugin = options.plugin ? path.join(dir, "plugin") : undefined;
  let connect = connectSupervisor;
  if (plugin) {
    mkdirSync(plugin);
    cpSync(typeof options.plugin === "string" ? options.plugin : path.join(root, "dist"), path.join(plugin, "dist"), { recursive: true, filter: (f) => !f.includes(`${path.sep}src${path.sep}test`) });
    cpSync(path.join(root, "package.json"), path.join(plugin, "package.json"));
    symlinkSync(path.join(root, "node_modules"), path.join(plugin, "node_modules"));
    // It starts the supervisor that lies beside it.
    connect = (await import(pathToFileURL(path.join(plugin, "dist/src/protocol/launch.js")).href)).connectSupervisor;
  }
  const timings = { updateSettleMs: 300, jobBatchMs: 100, jobPollMs: 100, stopGraceMs: 1500, stopKillMs: 1000, ...options.timings };
  const hostModules = path.resolve(fileURLToPath(new URL("../../../node_modules", import.meta.url)));
  const launch = { projectsRoot, projectId, agentDir, piBin: PI_BIN, hostModules, env: { PI_OFFLINE: "1", PI_PROJECTS_TIMINGS: JSON.stringify(timings), ...options.supervisorEnv } };
  const events: DurableEvent[] = [];

  const self: World = {
    dir, agentDir, projectsRoot, projectRoots: new Set([projectsRoot]), workspace, projectId, events, asks: model.asks, launch, plugin, client: undefined as any,
    async reconnect(extra = {}) {
      self.client?.close();
      const client = await connect(launch);
      const lock = readLock(projectsRoot, projectId);
      if (lock) trackProcess(lock.pid, lock.pidStartedAt ?? pidStartedAt(lock.pid));
      client.onEvent = (event) => events.push(event);
      await client.hello({ role: "coordinator", projectId, projectTrusted: options.trusted ?? false, ...extra });
      return self.client = client;
    },
    async ask(text) { return (await self.client.request("record_chat_message", { author: "user", text })).messageId; },
    async start(title, extra = {}) {
      const id = await self.ask(`Please do: ${title}`);
      return (await self.client.request("start_task", { title, brief: `Brief for ${title}`, citedMessageIds: [id], ...extra })).threadId;
    },
    snapshot: () => self.client.request("get_snapshot"),
    thread: (id) => self.client.request("get_thread", { threadId: id }),
    async state(id, state, timeoutMs) {
      let last = "";
      try { await until(`${id} to be ${state}`, async () => (last = (await self.thread(id)).thread.state) === state, timeoutMs); } catch (error) {
        throw new Error(`${(error as Error).message}; it is ${last}: ${(await self.thread(id)).thread.lastError ?? ""}`);
      }
    },
    supervisorPid: () => readLock(projectsRoot, projectId)?.pid ?? 0,
    store(fn) { const store = new Store(paths.db, projectId); try { return fn(store); } finally { store.close(); } },
    async close() {
      const waitMs = options.closeWaitMs ?? 8000;
      try {
        if (self.client.closed && self.supervisorPid()) await self.reconnect();
        const lock = readLock(projectsRoot, projectId);
        if (lock) trackProcess(lock.pid, lock.pidStartedAt ?? pidStartedAt(lock.pid));
        const pid = lock?.pid, startedAt = pid ? lock?.pidStartedAt ?? pidStartedAt(pid) : null;
        try { await self.client.request("shutdown", { stopJobs: true }); } catch {}
        self.client.close();
        await until("supervisor exit", () => !readLock(projectsRoot, projectId), waitMs).catch(() => killGroupNow(pid ?? 0, startedAt));
        if (pid) untrackProcess(pid);
      } catch {
        self.client?.close();
        const lock = readLock(projectsRoot, projectId);
        const pid = lock?.pid, startedAt = pid ? lock?.pidStartedAt ?? pidStartedAt(pid) : null;
        await until("supervisor exit", () => !readLock(projectsRoot, projectId), waitMs).catch(() => killGroupNow(pid ?? 0, startedAt));
        if (pid) untrackProcess(pid);
      }
      model.close();
      // Projects the test made itself. Closing a project leaves its supervisor running.
      // Never walk the whole world: Rex can remove its lock directory during traversal.
      const others: { pid: number; startedAt: string | null }[] = [];
      for (const root of self.projectRoots) {
        if (!existsSync(root)) continue;
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          if (!entry.isDirectory() || !entry.name.startsWith("P-")) continue;
          const lock = readLock(root, entry.name);
          if (lock) others.push({ pid: lock.pid, startedAt: lock.pidStartedAt ?? pidStartedAt(lock.pid) });
        }
      }
      for (const other of others) if (sameProcess(other.pid, other.startedAt)) try { process.kill(other.pid, "SIGTERM"); } catch {}
      await until("the other supervisors to exit", () => !others.some((other) => sameProcess(other.pid, other.startedAt)), waitMs).catch(() => {});
      for (const other of others) {
        if (!sameProcess(other.pid, other.startedAt)) continue;
        killGroupNow(other.pid, other.startedAt, "SIGKILL");
        untrackProcess(other.pid);
      }
      if (others.some((other) => sameProcess(other.pid, other.startedAt)))
        await until("the killed secondary supervisors to exit", () => !others.some((other) => sameProcess(other.pid, other.startedAt)), 1000).catch(() => {});
      // Read-only delivery snapshots use 0555 folders; make the test folder removable first.
      const unlock = (folder: string) => {
        try { chmodSync(folder, 0o700); } catch {}
        try { for (const entry of readdirSync(folder, { withFileTypes: true })) { const child = path.join(folder, entry.name); if (entry.isSymbolicLink()) continue; if (entry.isDirectory()) unlock(child); else try { chmodSync(child, 0o600); } catch {} } } catch {}
      };
      unlock(dir);
      // Processes the test started may still be writing their last files on a slow machine.
      for (let tries = 1; ; tries++) {
        try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); break; } catch (error) { if (tries === 10) throw error; await sleep(500); }
      }
    },
  };
  try { await self.reconnect(); } catch (error) { model.close(); rmSync(dir, { recursive: true, force: true }); throw error; }
  return self;
}

/** A stand-in for the rex command. Its panes live in a file; a lock keeps parallel calls from overwriting each other. */
export const FAKE_REX = `#!${process.execPath}
const fs = require("node:fs"), file = __dirname + "/rex-state.json", lock = file + ".lock", a = process.argv.slice(2);
const out = (v) => console.log(typeof v === "string" ? v : JSON.stringify(v));
const spin = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const acquire = () => { for (;;) { try { fs.mkdirSync(lock); return; } catch (e) { if (e.code !== "EEXIST") throw e; spin(2); } } };
const release = () => { try { fs.rmdirSync(lock); } catch {} };
const writeState = (s) => { const tmp = file + "." + process.pid + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(s)); fs.renameSync(tmp, file); };
if (a[0] === "whoami") out({ ok: true });
else if (a[0] === "version") out({ api_revision: 31 });
else if (a[0] === "events") {
  if (process.env.FAKE_REX_STUBBORN_EVENTS) { process.stdin.resume(); setInterval(() => {}, 1000); }
  else {
    const parent = process.ppid;
    process.stdin.resume();
    process.stdin.on("end", () => process.exit(0));
    process.stdin.on("error", () => process.exit(0));
    setInterval(() => { if (process.ppid !== parent || process.ppid === 1) process.exit(0); }, 250);
  }
}
else {
  let code = 0;
  acquire();
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    const pane = s.panes[a[0] === "block" && a[1] === "inspect" ? a[4] : a[0] === "block" && a[1] === "call" ? a[3] : a[0] === "capture" ? a[2] : s.cur];
    let write = false;
    if (a[0] === "split") { const win = s.panes[s.cur]?.window ?? "w0", id = "new" + ++s.n; s.panes[id] = { window: win, owner: "client:mac", front: null }; s.opened.push(id); write = true; out({ block_ids: [id], window_id: win }); }
    else if (a[0] === "window" && a[1] === "new") { const id = "new" + ++s.n; s.panes[id] = { window: "w" + s.n, owner: "client:mac", front: null }; s.opened.push(id); write = true; out({ block_ids: [id], window_id: "w" + s.n }); }
    else if (a[0] === "window") {}
    else if (a[0] === "-C") { (s.shown ??= []).push(a.join(" ")); write = true; }
    else if (a[0] === "block" && a[1] === "inspect") { if (!pane) code = 1; else out({ session_id: "s1", block: { window_id: pane.window, owner: pane.owner } }); }
    else if (a[0] === "block" && a[1] === "close") { delete s.panes[a[4]]; write = true; }
    else if (a[0] === "block" && a[1] === "call") { if (!pane) code = 1; else out({ foreground: pane.front }); }
    else if (a[0] === "block" && a[1] === "focus") {}
    else if (a[0] === "capture") out(pane?.screen ?? "");
    else code = 1;
    if (write) writeState(s);
  } finally { release(); }
  process.exit(code);
}
`;
/** Installs the Rex stand-in in a test folder and returns its paths. The state file is only created once. */
export function fakeRex(dir: string): { bin: string; state: string } {
  const bin = path.join(dir, "rex.cjs"), state = path.join(dir, "rex-state.json");
  // Linux refuses to write a program that is still running, and an earlier Pi in the same folder may have left one.
  if (!existsSync(bin)) { writeFileSync(bin, FAKE_REX); chmodSync(bin, 0o755); }
  if (!existsSync(state)) writeFileSync(state, JSON.stringify({ n: 0, opened: [], shown: [], cur: "chat", panes: { chat: { window: "w0", owner: "client:mac", front: null } } }));
  return { bin, state };
}
export function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch { return false; } }
export function run(command: string, args: string[], options: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): { child: ChildProcess; done: Promise<{ code: number | null; output: string }> } {
  const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout!.on("data", (c) => { output += c; });
  child.stderr!.on("data", (c) => { output += c; });
  return { child, done: new Promise((resolve) => child.on("close", (code) => resolve({ code, output }))) };
}

export interface Host {
  pi: RpcWorkerProcess; events: any[]; notices: string[]; dialogs: any[]; sessionFile: string;
  /** Sends text as the user and waits until the coordinator is idle again. */
  say(text: string): Promise<void>;
  send(text: string, streamingBehavior?: string): Promise<void>;
  entries(customType: string): Promise<any[]>;
  close(): Promise<void>;
}
/** The coordinator: real Pi with the built extension, driven over RPC. `answer` replies to dialogs. */
export async function coordinator(w: World, options: { answer?: (request: any) => unknown; ignore?: (request: any) => boolean; session?: string; extensions?: string[]; env?: Record<string, string>; cwd?: string; rex?: boolean } = {}): Promise<Host> {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: homeOf(w), PI_CODING_AGENT_DIR: w.agentDir, PI_OFFLINE: "1", PI_PROJECTS_TIMINGS: JSON.stringify({ updateSettleMs: 300, jobBatchMs: 100, jobPollMs: 100, stopGraceMs: 1500, stopKillMs: 1000 }) };
  for (const name of ["REX_BIN", "REX_BLOCK", "PI_PROJECT_ROLE", "PI_PROJECTS_ROOT"]) delete env[name];
  // CI has no Rex. Unless a test asks for none or supplies its own, use a stand-in that passes verification.
  if (options.rex !== false) { const { bin } = fakeRex(w.dir); env.REX_BIN = bin; env.REX_BLOCK = "chat"; }
  Object.assign(env, options.env);
  if (env.PI_PROJECTS_ROOT) {
    const root = path.resolve(options.cwd ?? w.workspace, env.PI_PROJECTS_ROOT);
    if (!root.startsWith(w.dir + path.sep)) throw new Error(`Test project root outside world: ${root}`);
    w.projectRoots.add(root);
  }
  const events: any[] = [], notices: string[] = [], dialogs: any[] = [];
  const extension = w.plugin ? path.join(w.plugin, "dist/extensions/projects.js") : fileURLToPath(new URL("../../extensions/projects.js", import.meta.url));
  let settled = 0;
  const pi: RpcWorkerProcess = new RpcWorkerProcess(PI_BIN!, ["--mode", "rpc", ...[extension, ...(options.extensions ?? [])].flatMap((e) => ["-e", e]), ...(options.session ? ["--session", options.session] : [])], { cwd: options.cwd ?? w.workspace, env }, (event) => {
    events.push(event);
    if (event.type === "agent_settled") settled++;
    if (event.type !== "extension_ui_request") return;
    if (event.method === "notify") notices.push(event.message);
    if (!["confirm", "select", "input", "editor"].includes(event.method)) return;
    dialogs.push(event);
    if (options.ignore?.(event)) return;
    const reply = options.answer?.(event) ?? (event.method === "confirm" ? true : event.options?.includes("Yes") ? "Yes" : undefined);
    pi.write({ type: "extension_ui_response", id: event.id, ...(reply === undefined ? { cancelled: true } : typeof reply === "boolean" ? { confirmed: reply } : { value: reply }) });
  });
  trackProcess(pi.pid, pi.startedAt);
  pi.exit.then(() => untrackProcess(pi.pid));
  const state = await pi.send({ type: "get_state" });
  const host: Host = {
    pi, events, notices, dialogs, sessionFile: state.sessionFile,
    async send(text, streamingBehavior) { await pi.send({ type: "prompt", message: text, streamingBehavior }); },
    async say(text) {
      const before = settled;
      await host.send(text);
      if (!text.startsWith("/") && !text.startsWith("@")) await until("the coordinator to finish", () => settled > before);
    },
    // Pi writes the session file only after the first model answer, so ask Pi itself.
    async entries(customType) { return (await pi.send({ type: "get_entries" })).entries.filter((e: any) => e.customType === customType); },
    close: async () => { try { await pi.kill(); } finally { untrackProcess(pi.pid); } },
  };
  return host;
}
/** Changes the world's copy of the plugin the way an update without a new version number does. */
export function updatePlugin(w: World, code = "\n// updated"): void { appendFileSync(path.join(w.plugin!, "dist/src/protocol/palette.js"), code); }
/** A private home for a test supervisor. The user's own home is never read or written. */
export const homeOf = (w: { agentDir: string }) => path.join(path.dirname(w.agentDir), "home");
/** Registers the test project, so `/project open Test` finds it. */
export function register(w: World): void { IndexDb.use(w.projectsRoot, (db) => db.add(w.projectId, "Test", w.workspace)); }
