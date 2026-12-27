# AGY ACP threads in Pi Projects

This page describes how the AGY integration works. The [README](../README.md#run-a-thread-on-agy) has the steps to use it.

**What was seen live, on AGY 1.6.4:** setup, model listing, a task with the full task text, a follow-up in the same session, and cleanup worked. AGY also created a file in its folder without asking, in its `default` mode. The permission settings below were built after that and are tested with a fake ACP program only.

## Setup and models

`src/config/agy.ts` owns the saved setup, `pi-projects-agy.json` in Pi's agent folder.

- **Who can write it.** Only the `/project agy` commands. No tool, supervisor operation or project file sets the program. This does not stop a worker with a shell, because workers run as you.
- **What is confirmed.** `/project agy setup` resolves links, requires an executable named `agy`, and shows the real path. "No" is selected first. The path is checked again before saving and before each session. A path that now leads elsewhere must be confirmed again.
- **How it is read.** The file must be a regular file that belongs to you and that others cannot write. The supervisor reads it at each session start, so it does not need a restart.
- **Environment.** `PI_PROJECTS_AGY_BIN` wins over the file, even when it is wrong; there is no fallback. `PI_PROJECTS_AGY_PERMISSIONS` may be unset, `project-edits` or `ask-first`, and wins over the saved choice. Anything else stops the start, including the older `request-review` and `default`. The hook is needed either way.

`/project agy models` runs `bin/pi-project-agy-models.ts` in its own process: `initialize`, `session/new`, then cleanup. It uses an empty temporary folder and sends no prompt. It needs its own process because the client refuses to run under any `--mode` flag, and Pi has one. The list is saved with the path it came from and is ignored for another program. IDs with unusual characters are dropped, because the list goes into the coordinator's prompt.

The coordinator sees the list and the permission setting. Once a list exists, an ID that is not on it is refused before a thread starts. The ACP session makes the final check.

## Sessions and messages

- The first message of a session starts with short notes: replies are posted to the user, questions go in the reply, and which text is the user's. Project instructions and the worktree description follow. The notes name no Projects tools, because AGY has none.
- `/retry` in a new session also sends the thread's task and earlier messages, without AGY's replies or old approvals. Other messages to a new session do not, and the thread's tab says so. The same earlier messages go to a Pi model that takes over an AGY thread.
- A reply longer than about 6000 characters keeps its end. A reply that breaks off is posted, and the thread fails. Images are left out, and the user is told.
- A permission request over 4096 characters is refused, and the user is told. For a file change, the new text is shortened first, and the question says by how much.
- A session that ends while idle, with cleanup confirmed, leaves the thread as it was. The next message starts a new session.

## Permission settings

The README has the table of what is and is not asked. The settings are `project-edits` and `ask-first` in the saved setup. The user picks one in `/project agy setup`; a setup without a choice, such as one from 0.5.4, does not start AGY.

### Why a mode is not enough

Google's [permission rules](https://antigravity.google/docs/cli/permissions) allow `write_file` in the workspace by default, which matches the live run. The [ACP page](https://antigravity.google/docs/cli/acp) says that `default` asks before edits, which does not. Projects therefore uses the mode only to know that AGY is not in `auto` or `accept-edits`.

### Before an action: the hook

- **Rule.** `vendor/pi-agy-session-client/src/policy.ts` decides what may run unasked. The hook and the check afterwards both use it. A tool that is not on its short list needs a question.
- **Entry.** AGY loads hooks only from fixed places, so the entry in `~/.gemini/config/hooks.json` is global. The client gives AGY two plain variables, `PI_PROJECTS_AGY_PROFILE` and `PI_PROJECTS_AGY_FOLDER`. Without the first one the entry prints `{}`, which in AGY 1.5.30 and later leaves the decision to AGY's own rules. Older versions may read `{}` as a refusal.
- **Answer.** Otherwise it runs `bin/pi-project-agy-hook.ts`. `{}` leaves a read, or an in-folder edit with no worktree, to AGY's own rules. `allow` is returned only when a worktree action is shown to stay in that folder, which is what stops AGY asking for it. `deny` is a hard block. It does not return `force_ask`: AGY can finish a command while that question is still open.
- **A command that must be asked does not start first.** The hook connects to the session and does not exit until the answer is `allow` or `deny`. AGY runs the hook synchronously, so the tool has not started. Refusing it returns `deny`.
- **Failure.** AGY ignores a hook that crashes, times out or prints bad JSON, and goes on. So the shell line itself answers `deny` when the program fails or prints nothing, and the program answers within 5 seconds. A failure of the shell line itself is still ignored by AGY.
- **Checks before each session.** The entry must be exactly the expected one. No `.agents/hooks.json` in the folder or above it may use the same name. AGY's `toolPermission` must not be `always-proceed`. The command is then run with sample actions. The file checks are repeated before each message.
- **Changes to the file.** `src/config/agy-hook.ts` shows the change, refuses a file that is not valid JSON, and writes only if the file is still the one shown. It keeps the other text exactly, except when it replaces an older Projects entry. After a Node or Projects update moves a program, run setup again.

AGY's `ask` rules in `settings.json` would also work, but they would change every agy session. `agy --settings` sets them for one session. Whether `agy acp` accepts it is not documented, so it is not used. A separate home folder would need its own sign-in.

### After an action: the check

`ActionGuard` (`src/guard.ts` in the client) compares each tool call that AGY reports with the answers given for that call's ID. The session ends when an action that needs approval:

- is completed without approval, or although it was refused,
- shows as running for 3 seconds without a question, unless another question is open, or
- is a command that failed without a question, since it may have run in part.

The thread fails and the user gets a message that names the action. This also works between turns, and for tool calls under another session ID. It cannot see what AGY does not report, or what an approved command does.

### Why there is no macOS sandbox around AGY

`sandbox-exec` could limit writes to the thread's folder and AGY's own state. It is not used, because:

- AGY uses `sandbox-exec` for its own terminal sandbox, and macOS refuses that inside a restricting one (`sandbox_apply: Operation not permitted`, tested on macOS 27.3). AGY's sandboxed commands would fail.
- An outside change that the user allows would still fail. So would commits in a worktree, whose Git data is in the main repository, and tools that write caches in the home folder.
- Which files AGY needs for sign-in, updates and its state cannot be found out without running it.
- It would not help with edits inside the folder.

### Modes and flags

The child receives exactly `acp`. The client rejects mode overrides and bypass flags such as `--mode`, `--dangerously-skip-permissions` and `--yolo`, and never switches modes.

Before any prompt, `session/new.modes.currentModeId` must be listed in `availableModes` and meet one of these conditions:

- `default` is current and the advertised IDs are exactly `default`, `accept-edits`, `auto`, `plan` (in any order, once each). This is the catalogue seen on 1.6.4.
- An ID named `request-review` is current and advertised.

Anything else fails the start. The client pins the accepted ID. A mode notification or option that disagrees with it ends the session.

## How it is built

- `vendor/pi-agy-session-client/` is based on T08's 0.1.0 client, with local permission changes in source and built files. Original handoff archive SHA-256: `d8c1922bbd78b005a57161eed4a9ca4df8f94e407505a035a363de0438705c96`. `package.json` maps `#agy-client` to `vendor/pi-agy-session-client/dist/adapter.js` and packages its runtime files, including the detached watchdog. No temporary path is needed.
- `extensions/projects.ts` leaves validation of AGY model availability to ACP. `src/supervisor/worker-runner.ts` and `agy-worker.ts` use `createTask` instead of Pi RPC. AGY owns the tools and loop. The supervisor sends one text delivery at a time, streams text and tool status to the thread, and posts the turn's text as a Projects update. The child receives the client's HOME, fixed PATH and LANG, and the two hook variables, not Projects credentials, socket or other ambient variables.
- `src/supervisor/router.ts` and `src/viewer/base-app.ts` use Projects' existing paused decision path with explicit `permission` kind and `acp_permission` method. Answer pairs are `approved` + `allow_once`, `declined` + `reject_once`, or `dismissed` + `dismissed` (no choice sent to ACP). A mismatch fails before responding. Only a user selection or the existing user-approval gate can authorize a request. Arbitrary agent option names are never treated as authority. The viewer defaults to rejection; Escape dismisses. T09's permission tests are unchanged.
- One worker owns one session across serial turns. Stopping cancels the turn, closes its dialog and awaits disposal. Shutdown, idle release and failures also await disposal. Restart does not load an old transcript. Busy switches to or from AGY are refused.
- SIGKILL cannot execute a shutdown handler. The detached watchdog detects loss of its owner and terminates the agent's POSIX group. A persistent open-session marker makes recovery fail the run and block reuse of the thread if cleanup could not be acknowledged. A lost watchdog also fails closed. Do not assume that processes which deliberately leave the group are covered.

## Verification

From the repository root, rebuild and test the vendored runtime first. Projects loads its `dist/adapter.js` directly; the Projects build does not compile vendor sources.

```sh
PATH="$PWD/node_modules/.bin:$PATH" PI_MODULES="$PWD/node_modules" vendor/pi-agy-session-client/check
npm run build && npm test
```

Last full run, for version 0.6.0: 24/24 client checks and 102/102 Projects tests passed.

`src/test/agy.test.ts` uses temporary executables generated from the vendored fake fixture. The tests exercise the observed four-mode catalogue, a literal `request-review` mode, pre-prompt refusals and mid-turn changes. They also cover coordinator routing, a three-turn session, isolated concurrent permissions, misleading labels, decline/approval/dismissal, child environment, cancellation, fresh restart, shutdown, SIGKILL and missing cleanup acknowledgement. A TERM-resistant child was gone before a successful stop was reported.

`src/test/agy-permissions.test.ts` covers both settings with a fake AGY that follows the hooks file: unasked and refused edits and commands, outside edits, a failing hook, a missing, changed, disabled or shadowed entry, and adding and removing the entry.

`src/test/agy-daily.test.ts` covers setup, listing, picking a model, the project default, the first prompt, retry, images, long and cut-off replies, and the thread log.

## AGY in a plain Pi session

The package also registers the vendored client's commands: `/agy-start`, `/agy`, `/agy-status`, `/agy-cancel` and `/agy-stop`. They use the same saved setup, read at each start, instead of the client's `--agy-bin` and `--agy-permissions` flags. Loading Pi registers the commands and starts nothing. They need Pi's own screen and a trusted folder, are not loaded in workers, and end AGY when the session ends.

## Limits

- AGY runs as the local user. The environment allowlist is not filesystem isolation. Projects cannot check where the program came from.
- Not verified live, and only a live run can show it:
  - AGY passes the two variables on to its hooks, and runs the global hooks file in `agy acp`.
  - A command that must be asked does not run before the answer. `deny` blocks it. `allow` is only for an action shown to stay in its worktree.
  - The question and the tool call use the same ID, and a refused action is reported as failed. If not, Projects ends good sessions.
  - What AGY reports for subagents, MCP tools and its own notes.
  - Stopping during a turn, changing the model, and cost or billing.
- AGY does not get the Git author that Projects supplies to Pi workers. In a worktree, commits need your own Git name and email.
