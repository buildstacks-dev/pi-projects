# Standalone Pi → AGY ACP client

**Original handoff report, partly out of date.** Permissions are now `project-edits` or `ask-first`, and AGY's `default` mode is known not to ask before edits. See `docs/agy-acp.md` in the repository root.

**Built and verified with a fake agent only.** No installation, real AGY launch, real credentials, paid call, or Projects modification. The official executable is intended to own the agent loop, tools and authentication. Pi registers commands only; no model, completion provider, tool proxy, or transcript injection.

## Reproduce locally

```sh
cd /private/tmp/agy-acp-ext.XYuoYj
PI_MODULES=/Users/bikram/.pi/agent/install/releases/1.12.0/node_modules ./check
```

`./check` builds with `tsc`, creates private test homes and fake `agy` executables in this package, and runs Node tests. `PI_MODULES` points at an existing Pi release with Node declarations; no download. Tested on macOS with Node 26.15.1, TypeScript 5.7.2 and Pi 1.12.0. **16/16 passed**, including a real offline Pi RPC `get_commands` check (no prompts), TUI doubles, config rejection before spawn, ACP v1 discovery, multiple turns, model negotiation, typed permissions, synthetic credential tripwires, cancellation, restart, shutdown and worker SIGKILL. A TERM-resistant fake child was gone before cleanup succeeded, including when its leader exited first.

## Projects handoff

Import `createTask` from `dist/adapter.js` (types alongside). Create one instance per worker task. Bind the callback to the worker's own event and decision channels, **not** Pi's agent loop. Illustrative host code, not a live test:

```ts
const task = createTask(async event => {
  if (event.type === 'update') return displayAgentUpdate(event.update);
  const decision = await askTypedPermission(event.toolCall, event.signal);
  task.respond(event.requestId, decision);
});
try {
  const info = await task.start({ binary, cwd, permissions: 'ask-first', modelId });
  // info = {sessionId, models, modelId}; start is also discovery.
  await task.prompt(text); // stream via callback; resolves {stopReason}
} finally {
  await task.dispose(); // also call on worker stop, even during a turn
}
```

- `start` needs trusted absolute paths and explicit `project-edits` or `ask-first`. It validates again on launch, runs only `agy acp`, requires AGY's ordinary mode to be advertised and active, and sets an optional advertised model only through ACP session configuration (`set_config_option`, or advertised legacy `set_model`). No MCP servers, client filesystem/terminal service, automatic login or fallback.
- `respond(id, decision)` accepts `{outcome:'approved', choice:'allow_once'}`, `{outcome:'declined', choice:'reject_once'}` or `{outcome:'dismissed'}`. Results: `allow_once`, `reject_once`, `cancelled`, `stale`. Match ACP option kinds, never labels. Ambiguity cancels; late replies cannot cross sessions. Close the dialog when its signal aborts.
- `status()` reports phase, session and pending permission ID. `cancel()` dismisses pending review and requests `session/cancel`; an unresponsive agent is disposed after 1 s. For hard stop or restart, await `dispose()` before another `start`. A new session has no previous context. A detached IPC watchdog handles worker death; it sends group TERM, escalates after 250 ms, and keeps checking until the group disappears. Unconfirmed cleanup rejects and blocks reuse.
- Pi entry `dist/extension.js`: trusted TUI only, flags `--agy-bin` and `--agy-permissions`, commands `/agy-start [modelId]`, `/agy <text>`, `/agy-status`, `/agy-cancel`, `/agy-stop`. Models are listed for AGY alone, not in Pi's provider picker. Loading the extension does not start an agent.

## Still blocked before live use

1. Projects currently classifies numbered permission dialogs as ordinary questions. It must route explicit permission events, not infer from menu text.
2. Projects can return an allow label with a contradictory decline. Preserve the typed outcome and choice end to end. Never derive approval from a label. This package does not change either Projects bug or wire the supervisor.
3. The trusted operator must pin the official binary (executable basename `agy`; no provenance check). Environment is limited to HOME, fixed PATH and LANG; AGY, not Pi, can use its own home. This is **not** filesystem isolation. Protect profile and Projects control paths separately. Supervision covers POSIX group members, not processes deliberately escaping into another session or an externally killed watchdog.
4. Official CLI mode/model compatibility, native permission behavior, auth and billing are unverified. Any real AGY process, even discovery, requires separate explicit approval. No deployment.
