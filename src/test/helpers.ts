import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyHook, planHook } from "../config/agy-hook.js";
import { ensureProjectDirs, projectPaths } from "../config/paths.js";
import { resolvePiBin } from "../config/preflight.js";
import { IndexDb } from "../db/index-db.js";
import { Store } from "../db/store.js";
import { WireClient } from "../protocol/client.js";
import { connectSupervisor, type LaunchOptions, readLock } from "../protocol/launch.js";
import type { DurableEvent, Snapshot, ThreadDetail } from "../protocol/wire.js";
import { RpcWorkerProcess } from "../supervisor/rpc-process.js";

export const PI_BIN = resolvePiBin(path.join(homedir(), ".pi", "agent"));
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function until<T>(what: string, check: () => T | Promise<T>, timeoutMs = 20_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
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
}
export interface Say { text?: string; tools?: { name: string; args: unknown }[]; delayMs?: number; status?: number }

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
    res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "script", choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as any).port}/v1`, asks, close: () => { server.closeAllConnections(); server.close(); } };
}

export interface World {
  dir: string; agentDir: string; projectsRoot: string; workspace: string; projectId: string; client: WireClient; events: DurableEvent[];
  asks: Ask[]; launch: LaunchOptions;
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

export interface WorldOptions { timings?: Record<string, number>; supervisorEnv?: Record<string, string>; deep?: boolean; trusted?: boolean; setup?: (w: { workspace: string; agentDir: string; projectDir: string }) => void }

/** A real supervisor, real Pi workers and a scripted model, all inside one temporary folder. */
export async function world(respond: (ask: Ask) => Say | Promise<Say>, options: WorldOptions = {}): Promise<World> {
  if (!PI_BIN) throw new Error("Pi is not installed");
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), options.deep ? `pi-projects-${"long-".repeat(14)}` : "pi-projects-")));
  const agentDir = path.join(dir, "agent"), workspace = path.join(dir, "work"), projectsRoot = path.join(agentDir, "projects");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const model = await fakeModel(respond);
  writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({ providers: { fake: {
    baseUrl: model.url, api: "openai-completions", apiKey: "test-only", models: ["script", "other"].map((id) => ({ id, reasoning: true, input: ["text", "image"], cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } })),
  } } }));
  writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "script", quietStartup: true, retry: { enabled: false } }));
  const projectId = "P-test0001";
  const paths = projectPaths(projectsRoot, projectId);
  ensureProjectDirs(paths);
  options.setup?.({ workspace, agentDir, projectDir: paths.dir });
  const seed = new Store(paths.db, projectId);
  seed.createProject({ name: "Test", workspaceRoot: workspace, sessionFile: null, model: "fake/script", thinking: "low" });
  seed.close();
  const timings = { jobBatchMs: 100, jobPollMs: 100, stopGraceMs: 1500, stopKillMs: 1000, ...options.timings };
  const hostModules = path.resolve(fileURLToPath(new URL("../../../node_modules", import.meta.url)));
  const launch = { projectsRoot, projectId, agentDir, piBin: PI_BIN, hostModules, env: { PI_OFFLINE: "1", PI_PROJECTS_TIMINGS: JSON.stringify(timings), ...options.supervisorEnv } };
  const events: DurableEvent[] = [];

  const self: World = {
    dir, agentDir, projectsRoot, workspace, projectId, events, asks: model.asks, launch, client: undefined as any,
    async reconnect(extra = {}) {
      self.client?.close();
      const client = await connectSupervisor(launch);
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
      try { await self.client.request("shutdown", { stopJobs: true }); } catch {}
      self.client.close();
      const pid = self.supervisorPid();
      await until("supervisor exit", () => !readLock(projectsRoot, projectId), 8000).catch(() => { if (pid) try { process.kill(pid, "SIGKILL"); } catch {} });
      model.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
  try { await self.reconnect(); } catch (error) { model.close(); rmSync(dir, { recursive: true, force: true }); throw error; }
  return self;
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
export async function coordinator(w: World, options: { answer?: (request: any) => unknown; session?: string; extensions?: string[]; env?: Record<string, string>; cwd?: string } = {}): Promise<Host> {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: homeOf(w), PI_CODING_AGENT_DIR: w.agentDir, PI_OFFLINE: "1", PI_PROJECTS_TIMINGS: JSON.stringify({ jobBatchMs: 100, jobPollMs: 100, stopGraceMs: 1500, stopKillMs: 1000 }) };
  for (const name of ["REX_BLOCK", "PI_PROJECT_ROLE", "PI_PROJECTS_ROOT"]) delete env[name];
  Object.assign(env, options.env);
  const events: any[] = [], notices: string[] = [], dialogs: any[] = [];
  const extension = fileURLToPath(new URL("../../extensions/projects.js", import.meta.url));
  let settled = 0;
  const pi: RpcWorkerProcess = new RpcWorkerProcess(PI_BIN!, ["--mode", "rpc", ...[extension, ...(options.extensions ?? [])].flatMap((e) => ["-e", e]), ...(options.session ? ["--session", options.session] : [])], { cwd: options.cwd ?? w.workspace, env }, (event) => {
    events.push(event);
    if (event.type === "agent_settled") settled++;
    if (event.type !== "extension_ui_request") return;
    if (event.method === "notify") notices.push(event.message);
    if (!["confirm", "select", "input", "editor"].includes(event.method)) return;
    dialogs.push(event);
    const reply = options.answer?.(event) ?? (event.method === "confirm" ? true : event.options?.includes("Yes") ? "Yes" : undefined);
    pi.write({ type: "extension_ui_response", id: event.id, ...(reply === undefined ? { cancelled: true } : typeof reply === "boolean" ? { confirmed: reply } : { value: reply }) });
  });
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
    close: () => pi.kill(),
  };
  return host;
}
/** The home folder for AGY tests. The user's own ~/.gemini is never read or written. */
export const homeOf = (w: { agentDir: string }) => path.join(path.dirname(w.agentDir), "home");
export function withHome<T>(home: string, fn: () => T): T {
  const before = process.env.HOME;
  process.env.HOME = home;
  try { return fn(); } finally { process.env.HOME = before; }
}
export function installHook(home: string): void {
  withHome(home, () => { const change = planHook(); if (change) applyHook(change); });
}
/** Registers the test project, so `/project open Test` finds it. */
export function register(w: World): void { IndexDb.use(w.projectsRoot, (db) => db.add(w.projectId, "Test", w.workspace)); }
