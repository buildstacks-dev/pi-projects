# Pi Projects — Engineering Specification (v0.4)

> **Historical.** This is the original v0.4 design spec, kept for context only. It is out of date — the code wins. For how the system works today, see [ARCHITECTURE.md](ARCHITECTURE.md).

> **Status:** Phase 1 is built, and this document describes it as built (supersedes `v0.3`, `v0.2`, `v0.1`). See Appendix A for what was and was not tested.  
> **Target Runtime:** Pi `1.11.0+` (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, `typebox`) + Rex with **API revision 31+** (Node.js `>=22.19.0`)  
> **Platforms:** macOS (`darwin`) is the Phase 1 reference platform. Linux (`linux`) is a Phase 1 target, and is called supported only once the Section 9 tests pass there. Windows (`win32`) is refused.  
> **External Runtime Dependencies:** **Zero** (`dependencies: {}` — uses Node's built-in `node:sqlite` `DatabaseSync`)  
> **Design Philosophy:** One calm coordinator conversation + isolated worker threads + a Rex-first persistent workspace (`Coordinator | Overview pane` + Worker tabs) where human attention sees everything on one screen.

---

## Changelog from v0.3 → v0.4

| Area | v0.4 Resolution |
| --- | --- |
| **Approvals are judged, not matched** | The coordinator and workers are agents that understand the user's reply in any wording. The `decisionId`-only approval rule is gone. The plugin then checks each yes itself: without the user's plain word for that question, it asks for a key press. New coordinator tool `answer_decision`; workers close their own questions with `close_decision` (Section 4.4). |
| **Background jobs** | New supervisor-owned jobs that survive idle-worker eviction and wake their thread when they finish (Section 5.6). |
| **Message ledger** | `Mxx` IDs are assigned in the `input` hook, which also fires for messages sent while the coordinator is working. `before_agent_start` does not. IDs travel inside the message text (Section 4.2). |
| **Delivery** | One `deliver()` path using RPC `prompt` + `streamingBehavior`. RPC `steer` to an idle worker queues forever. `applied` now has an exact definition (Section 5.2). |
| **Worker context** | Workers receive the task brief, project instructions, memory index and pinned files, plus an explicit project-trust rule (Section 5.3). |
| **Viewer startup** | `registerHooks` replaces `NODE_PATH` (which ES modules ignore), variables are passed with Rex `--env`, and build output paths are corrected (Sections 3.2, 6.2, 7.6). |
| **Packaging** | `dist/` ships prebuilt. No `prepare` build, because Pi installs git packages without dev dependencies (Section 3.3). |
| **Rex version gate** | Checks `api_revision` from `rex version --json`. The Rex app and its CLI can report different version numbers (Section 6.1). |
| **Supervisor lifecycle** | Defined start, exit, upgrade, crash recovery and coordinator-pane moves (Section 7.5). |
| **Corrections** | Artifact versions can be stored; run IDs are no longer frozen in worker `env`; `request_decision` ends the turn; worker environment, socket path and prompt-cache behavior are defined; the security boundary is stated plainly. |

### Changes since the v0.4 handoff (2026-12-24)

| Area | What changed |
| --- | --- |
| **One project per folder** | A folder has one project. `/project init` opens it if it exists, `/project open` finds it from the folder, and `/project archive` sets it aside for a fresh start. Opening a project of another folder moves Pi to that folder. Separate work on the same code goes in a thread with its own git worktree (Section 2.6). |
| **Worktrees per thread** | When the user asks, a thread gets its own branch and copy of the files. At the end the user chooses to merge, keep or discard it (Section 2.6). Package `0.5.0`, database version 2. |
| **The plugin checks approvals** | The coordinator could approve a paused command by citing any newer user message, even "what is the weather like?". The supervisor now refuses that (Section 4.4). |
| **After a sudden shutdown** | `/retry` tells a thread to continue its task even if only the news of a lost job was waiting for it. Panes that Rex restored as empty shells are closed or replaced, and a shell in use is left alone (Section 6.3). |
| **Readable logs** | `l` opens a thread's log as Markdown in the user's editor, and `L` the folder with all of the project's logs (Section 2.3). |
| **Going to a thread** | Enter on a thread switches the Rex app to its tab. Before, the tab opened but the app stayed where it was (Section 6.3). |
| **Updating while Pi is open** | A Pi that was started before an update made the supervisor restart without end. It now keeps working and says that Pi should be restarted (Section 7.5). |
| **Project commands** | Added `/project list`, `archive`, `goal` and `workers`. |
| **Changing a thread's model in chat** | New coordinator tool `set_thread_model` (Sections 4.6 and 4.7). The handoff promised this in Section 1.3 but gave the coordinator no tool for it. |
| **Opening files** | `rex open` refuses files that are already on the user's own computer. The viewer uses macOS `open` there and `rex open` only from another computer (Section 2.3). |
| **First message waits for setup** | A scheduler wake-up during start-up could send the first message before the model and effort were set (Section 5.1). |
| **Worker tab** | The live column has its own background and an adjustable width (Section 2.2). |
| **Overview files** | The files listed above the threads can be selected and opened, and the footer shows the keys for the selected row (Section 2.4). |
| **Data folder** | It stays the hidden `~/.pi/agent/projects`, outside the user's code. `PI_PROJECTS_ROOT` overrides it. The folder keeps itself out of Git (Section 7.1). |
| **Schema and wire** | Documented the tables, columns, wrapper and `op`s the build needed (Sections 4.5, 7.2 and 7.4). |

---

## 1. Product Vision, Principles & Scope

### 1.1 Core Experience (Modeled on Claude Code Projects)
Pi Projects separates a long-lived **Coordinator** conversation from the independent **Worker** sessions that execute tasks:

1. **Single Coordinator Timeline:** You throw ideas, tasks, questions, or quick corrections (*"Sorry - building == coding"*) into one interactive Pi session. The coordinator is a full agent with its own tools and judgment. It decides whether to answer directly, route to an existing worker thread, spawn a new thread, or record the user's answer to a pending question—choosing appropriate reasoning effort (`thinkingLevel`) and optional model overrides.
2. **Verbatim Attribution, Multi-Message Citations & Receipts:** Forwarded messages arrive at workers as immutable `<cited>` blocks copied by the supervisor from SQLite (supporting one or multiple non-consecutive user and coordinator context messages, plus attached images), strictly separated from coordinator-authored `<note>`s. Every routed message displays a compact TUI-only receipt in the coordinator timeline (`↳ M42 → T12 · queued` → `applied`) without polluting coordinator LLM context.
3. **Curated by Default, Pi-Detailed on Demand:** Project Chat and the **Overview pane** stay calm and readable via structured worker signals (live `✓ / ✱ / ○` checklist, one-line status subtitle, curated updates, lightweight `👍` message reactions, and decision cards). Stepping into a dedicated Rex Worker tab lets you press a single key (`v`) to reveal Pi's full live tool calls, diffs, streaming output, thinking blocks, and token/cost telemetry.
4. **Sibling Worker-to-Worker Coordination:** Workers in the same project can discover and message sibling workers through the supervisor (`list_peers`, `send_peer_message`) to coordinate safe merge handoffs or cross-reviews without interrupting the user.
5. **Rex-First Workspace:** Rather than rebuilding a desktop multi-pane IDE, image viewer, or markdown editor inside a single terminal modal, **Rex is the primary display surface**:
   - Left pane: interactive Pi Coordinator.
   - Right pane: persistent live **Overview pane** (`Threads`, `Context`, `Memory`, with inline `Needs You` & `Artifacts` shelf).
   - On-demand Rex tabs: dedicated Worker view (`rex window new`) for inspecting, toggling live Pi detail (`v`), or replying directly (`r`).
   - Native viewing: Context files (PNG screenshots, PDFs, `plan.md`, JSON) open in the native viewer or editor of the computer the user is sitting at (Section 2.3).
6. **One Project per Folder, Git-Independent, with Multi-Folder Context:** A folder has one project, and threads are how several pieces of work run side by side in it (Section 2.5). A project binds to a primary `workspaceRoot` directory (a single repo, a multi-repo parent folder like `~/Documents/Build/multi-agent-collaboration`, or a non-git folder) plus optional user-added linked folders (`allowedRoots`) and reference files. Git is never a prerequisite of a project. A thread can have its own worktree when the user asks for one (Section 2.6).
7. **Long-Running Work Is Normal:** Threads start servers, watchers and long scripts, go idle, and are woken when those finish. Freeing an idle worker never stops them.

### 1.2 Phase 1 vs. Phase 2 Scope Split

To make **Phase 1 rock-solid and fast to ship**, operational hardening that can temporarily be handled by user nudges is explicitly deferred to Phase 2.

| Capability | Phase 1 (Ship Solid) | Phase 2 (Harden & Scale) |
| --- | --- | --- |
| **Platform Support** | **macOS (`darwin`)** reference platform; **Linux (`linux`)** target, supported once its test run passes; install-time + startup preflight; **Windows (`win32`) refused** | Multi-host cross-server project views |
| **Coordinator + Routing** | Interactive Pi extension, `Mxx` chat ledger from the `input` hook, explicit commands + LLM routing, free-text answers to pending decisions (`answer_decision`), multi-message `<cited>` + `<note>` + image forwarding, TUI receipts (`appendEntry`), `↩ Txx` report cards (`registerMessageRenderer`) | Cross-project views, automated routing efficiency benchmarking |
| **Worker Execution** | Isolated subprocess per worker (`pi --mode rpc`, `detached: true`), full built-in/user extension parity (`PI_PROJECT_ROLE=worker`), `extension_ui_request` approval bridge, per-project concurrency cap (default `2`), `set_model` + `set_thinking_level` | Idle worker TTL auto-eviction, global cross-project RSS/concurrency ceiling, OS sandboxing (`sandbox-exec` on macOS, `bwrap`/namespaces on Linux) |
| **Background Jobs** | `start_job` / `list_jobs` / `job_output` / `stop_job`, owned by the supervisor, wake thread on exit | Restart policies, schedules, port detection |
| **Worker Channel** | Curated checklist (`✓ / ✱ / ○`), 5-min silence watchdog, `agent_before_settle` silent-finish guard, `post_update`, `request_decision` / `close_decision`, `react_to_message`, `no_reply_needed`, `resolve_self` + `v` toggle for live Pi detail | Side-by-side diff viewer, inline artifact annotations |
| **Peer Messaging** | Intra-project `list_peers` + `send_peer_message` via Supervisor UDS with 6-msg/10-min anti-loop cap | Priority queues, cross-project messaging |
| **Context & Rex UX** | Primary 2-pane split (`Coordinator \| Overview pane`), on-demand Worker tabs (`rex window new`), `/project add` + `+` / `p` pin controls, native file viewing, `rex events` push lifecycle, bundled `skills/rex/SKILL.md`, a git worktree per thread on request | Pull requests from a worktree |
| **Persistence & Errors** | Built-in `node:sqlite` (`DatabaseSync`) WAL + `busy_timeout`, idempotent `reqId`s, stale-socket recovery, `-pid` process-group kill, in-memory delta streaming, 15 fps render cap, `/reload` cleanup | Lid-close sleep/wake detection & automatic stream resume, automatic quota-exhaustion model fallback chains, headless approval TTL, event/blob GC |
| **Non-Rex Fallback** | Actionable Rex diagnostic + minimal status widget + `/project status` read-only summary when `REX_BLOCK` or `rex` CLI is absent | N/A (Rex remains the primary multi-pane surface) |

### 1.3 Known Phase 1 Limitations (Document Explicitly in `/project help`)
A coding assistant implementing Phase 1 **must not** over-engineer these—document them clearly in user-facing help:
1. **System Sleep / Network Drop:** If a laptop sleeps mid-turn and the provider HTTP/SSE stream drops, the worker transitions to `interrupted`. On wake, the user resumes manually (`/retry T12` or replying in the thread). Automatic sleep-jump detection and `"Resume all?"` banners ship in Phase 2.
2. **Provider Quota Exhaustion:** If a worker's model hits rate limits or quota exhaustion beyond Pi's built-in transient auto-retry, the run transitions to `failed` with the provider error surfaced in the Overview pane. The user or coordinator reassigns a model manually (`/retry T12 --model <provider/id>`, or asking in Project Chat, which uses `set_thread_model`). Automatic fallback chains ship in Phase 2.
3. **Idle Worker Memory:** Phase 1 enforces a per-project active cap (default `2`), disposes idle worker subprocesses when another queued thread in the project needs a slot (their background jobs keep running), and terminates worker processes on `resolve_self`, `/stop-task`, or `/project close`; global cross-project RSS ceilings ship in Phase 2.
4. **Workspace Isolation:** Workers operate in the task's `cwd`: the workspace root, a subfolder, or the thread's own worktree if the user asked for one. Without a worktree, threads in one project can change the same files. A worktree separates files, not permissions, and there are no OS sandboxes. So can projects whose folders overlap; `/project init` warns about that.
5. **Non-Rex Terminals:** Running outside Rex keeps Coordinator Pi + background workers functional via the status widget and `/project status` summary, without split panes or interactive multi-tab browsing.
6. **No Security Boundary Between Workers and You:** Workers run unsandboxed as your OS user, and Pi has no built-in per-tool approval. A worker with `bash` could edit project files, read the database, or connect to the supervisor socket and forge an approval. The rules in Section 4.4 guide honest agents; they do not contain a malicious one. OS sandboxing is Phase 2.

---

## 2. User Experience & Rex-First Interaction Design

### 2.1 Primary Rex Layout (Default 2-Pane Split: `Coordinator | Overview pane`)
When `/project init` or `/project open` runs inside Rex (or on `session_start` when resuming a bound coordinator session inside Rex), the extension ensures a single persistent right-hand split (`--ratio 38 --focus=false`) running `pi-project-view --project <id>`:

```text
REX TABS:  [ Project: multiagent ]   [ T12 · Harnesses ]   [ T08 · Design ]
┌─────────────────────────────────────────┬──────────────────────────────────┐
│ COORDINATOR (Native Interactive Pi)     │ OVERVIEW · multiagent  2 active  │
│                                         │ [Threads]  Context  Memory       │
│ YOU  Add agy & grok harnesses.          │ / search threads...              │
│      Use a new thread.                  │                                  │
│   ↳ M41 → T12 · Add harnesses (queued)  │ Artifacts (2)          [c] all   │
│                                         │   📄 How agents work · T08 · 1d  │
│ YOU  Sorry - building == coding         │                                  │
│   ↳ M42 → T12 · applied  👍             │ ! NEEDS YOU (1)                  │
│                                         │   T08  Approve data migration    │
│ ↩ T08 · Design workflow                 │                                  │
│   Ticket 1 landed. Ticket 2 changes     │ ● WORKING (2)                    │
│   saved data and is ready for approval. │ > T12  Add harnesses       6/7   │
│                                         │        Testing grok sandbox...   │
│                                         │   T09  Pilot checks        2/5   │
│                                         │        Running M2-1 suite...     │
│                                         │                                  │
│                                         │ ○ IDLE (1)   ✓ RESOLVED (3)      │
│                                         │   T05  Hosting plan              │
│                                         │                                  │
│ [Pi Editor — always targets Project]    │ [Enter] tab  [a] answer [r] reply│
│ > _                                     │ [Tab] view   [+] new    [/] find │
└─────────────────────────────────────────┴──────────────────────────────────┘
```

### 2.2 Dedicated Worker Tab (Curated Default + Live Pi Detail Toggle)
Pressing `Enter` or `w` on a thread in the Overview pane opens a dedicated Rex tab (`rex window new`) running `pi-project-view --project <id> --thread <tid>`, or finds the open one, and switches the app to it. Only this key press does that; no tab opens or takes focus by itself.

- **Default Mode (`Curated`):**
  - Header: `T12 · Add harnesses` | state badge | `model` + `thinkingLevel` | `cwd` | elapsed & `$cost`.
  - Forwarded relays with provenance badge (e.g. `2 messages forwarded from project chat ↗ · M41, M42`), showing verbatim `<cited>` user/coordinator blocks, coordinator `<note>`, and any worker emoji reactions (`👍`).
  - Peer coordination notices (`↔ Sent to T08 · Coordinate adding agy and grok` / `↔ From T08`).
  - Curated narrative `post_update` entries rendered with `Markdown`.
  - Pending `request_decision` or RPC permission card (options shown as shortcuts; a typed reply in any wording works too).
  - Running background jobs (`⚙ Run the team · 42m`), with `J` to view output or stop one.
  - Bottom collapsible checklist card (`✓` done, `✱` in progress, `○` pending, e.g. `Show 4 more`) + linked artifact pills (`[📄 How agents work] [🖼 5 files]`).
- **Detailed Mode (`v` key toggle):** Switches to (or, when width >= 120 cols, shows beside the curated view) Pi's raw live execution stream—assistant text deltas, tool calls (`bash`, `read`, `edit`, `write`, `mcp__*`) with collapsible outputs/diffs, thinking stream, and live context window % / token / cache stats from `get_session_stats`.
  - The live column takes 40% of the width at first. Drag the divider, or press `<` to widen it and `>` to narrow it. The choice is saved in `viewer.json` in the data folder and used for every thread.
  - Its background is a small step from the terminal's own background toward its text color. Rex may report only dark or light instead of an exact color; a plain gray is used then.
- **Direct Thread Composer (`r` key):** Opens an inline `Editor` pinned explicitly to that `threadId` (`[ Reply directly to T12 — Enter send · Esc save draft ]`). Drafts persist in viewer memory keyed by `(projectId, threadId)`. Typing in the Project Coordinator pane never redirects to `T12`, and opening `T12`'s tab never hijacks the Coordinator composer.

### 2.3 Context & Artifacts Viewing (`Context` Tab)
In the Overview pane's `Context` view:
- **Instructions Card:** `project-instructions.md` (`Enter` or `e` opens it in the default text editor).
- **Pinned Section:** Pinned artifacts and reference files stay at the top (`p` toggles pin/unpin on any item).
- **Linked Folders:** Primary `workspaceRoot` (`Default`) plus any extra `allowedRoots` added via `/project add <dir>` or `+`.
- **All Files & Artifacts Table (`Name | Origin/Owner | Size | Updated ↓`):** Lists both user-attached files (`Bikram · JSON · 7.9 kB`) and worker-published artifacts (`T08 · v2 · Docs`), with 1-line text snippet previews for Markdown/text files.
- **Native Opening (`o` or `Enter`, `src/viewer/open-file.ts`):** opens images, PDFs, HTML, Markdown and folders on the computer the user is sitting at. Rex opens a file only from a terminal on *another* computer, by downloading a copy, and refuses otherwise. So:
  - **Same computer:** macOS `open` (`open -t` for the instructions, and for a file no app claims), or `xdg-open` on Linux. On macOS, the viewer knows it is the same computer when the Rex app attached to its pane (`rex client ls`) is a local `Rex.app` process.
  - **Another computer:** `rex open <path>`. This opens a copy, so when the user opens the instructions, the viewer says which file to edit.
  - **Files that could run code** (`.command`, `.app`, `.pkg` and similar, or any executable file) are shown in their folder, never opened, because workers can publish files.
- **Readable Logs (`l`, `L`, `src/supervisor/log-writer.ts`):** Pi saves a session as JSON lines, which nobody wants to read.
  - `l` turns the thread's session into `logs/T03 <title>.md` and opens it: what the agent was sent, its thinking and answers, each tool call and its result, with times. The system prompt, bookkeeping and image data are left out. Output over 200 lines or 20,000 characters is cut in the middle; the file names the full session.
  - `L` does this for every thread, adds `Project chat.md`, the background jobs' output and `supervisor.log`, and opens the folder, for editors that work with folders.
  - The first time, the user picks an editor from those installed (Zed, VS Code, Cursor, Windsurf, VSCodium, Sublime Text, Nova, BBEdit) or the system's own app. `E` changes it. Rex has no setting for a file viewer.
  - A log is a copy made at that moment. Pressing the key again updates it if the thread has done more. The session is read and written line by line, so its length does not matter.
  - The files are in the project's data folder with mode `0600`. They hold everything the thread saw, secrets included, just as the session does.
  - From another computer, `l` sends the file through Rex to the default app there. Rex cannot send a folder, so `L` says where it is.
- **Adding Context (`+` key in `Context` tab or `/project add <path> [--pin]`):** Prompts for a file or folder path (supporting `~` and workspace-relative paths), stages files into content-addressed project storage (or links directories into `allowedRoots`), and exposes them immediately to coordinator and workers.

### 2.4 Focus, Attention & Keyboard Contract
- **Attention signaling:** When an unanswered decision/permission prompt is shown via `ctx.ui.custom`, pass `{ blocked: { kind: "question" | "permission", message } }` (OSC 7501 program-blocked status) so Rex highlights the pane/tab badge.
- **Draft & selection stability:** Coordinator editor text is never cleared by incoming worker events. Overview pane selection tracks `threadId` (never row index), so live status reordering never jumps the user's highlight right before `Enter` or `x`.
- **Overview pane keys:**
  - `↑/↓` or `j/k`, or a click: move selection. In `Threads`, this includes the three newest files above the threads. The first thread is selected at the start. The footer shows the keys for the selected kind of row.
  - `Enter` / `w`: open or focus dedicated Rex Worker tab (on a thread) / open the file (on a file, in any view)
  - `Tab` / `Shift+Tab` (or `1` / `2` / `3`): switch `Threads` / `Context` / `Memory`
  - `c`: jump directly to `Context`
  - `r`: quick inline reply to selected thread
  - `a`: answer pending decision/permission on selected `Needs You` item
  - `+`: new task prompt (in `Threads`) or attach file/folder path (in `Context`)
  - `p`: toggle pin on selected artifact/file
  - `o`: open selected artifact/folder natively (Section 2.3)
  - `l`: open the selected thread's log; `L`: open all logs; `E`: choose the editor (Section 2.3)
  - `x`: stop active worker run (requires `y/N` confirmation naming thread ID & title)
  - `/`: live fuzzy filter (`fuzzyFilter` from `@earendil-works/pi-tui`)
- **Worker tab keys:**
  - `v`: toggle `Curated` ↔ `Detailed` live Pi stream
  - `<` / `>`: widen / narrow the live column
  - `e`: expand/collapse full checklist items or tool output
  - `r`: focus direct thread reply composer
  - `a`: answer pending decision/permission card
  - `o`: pick/open linked thread artifact (Section 2.3)
  - `l`: open this thread's log; `L`: open all logs; `E`: choose the editor (Section 2.3)
  - `s`: stop active run (with confirmation)
  - `R`: reopen `resolved` thread or retry `failed` / `interrupted` thread
  - `J`: list background jobs; view output or stop one (with confirmation)
- **Quitting a viewer:** `q` or `Ctrl+C` restores the terminal and exits. The terminal is in raw mode, so the viewer must handle `Ctrl+C` itself.

### 2.5 One Project per Folder
A folder has at most one active project. Threads already run several pieces of work side by side, and two coordinators in one folder could overwrite each other's files without knowing. The rule is about the exact folder, after resolving symlinks.

- **`/project init [name]`:** creates the folder's project. If there is one, it opens that and says so; the name is not used. The check and the insert are one transaction, so two Pi sessions cannot both create one.
- **`/project open`:** opens this folder's project, or the nearest one in a folder above, as Git finds a repository. If there is none, it asks which project from another folder to open.
- **`/project open <name or id>`:** opens any project by ID, name or part of a name. Active projects are matched before archived ones.
- **The last conversation is resumed:** in any folder, opening switches to the conversation the project was last open in, also after a close or an archive. It is never a question.
  - It is not resumed if it is missing, unreadable, damaged (`extensions/conversation.ts` checks that every entry has what Pi relies on and that they link up to the first one; only a cut-off last line is accepted), belongs to another folder, or is open in another live Pi, which includes the one the project is taken over from. The user is told why. The current conversation then takes the project, or a new one if the current one is in another folder or also open in another Pi.
  - A conversation with messages that is left this way stays saved, and the user is told that `/resume` goes back to it.
  - `/new` and `/fork` in an open project take it along, and so does `/resume` to a conversation that held it before. Reports whose turn had not come yet move too. `/resume` to any other conversation leaves the project.
  - A cancelled or failed switch puts the index back as it was, including another Pi's lease and the archived mark.
  - A Pi whose project was taken over leaves it: it checks the lease before it shows an event, starts a turn or runs a command, and every 2 seconds. While the other Pi is still switching (`arriving`), it stays.
- **Pi moves with the project:** the coordinator and the workers always use the project's folder. Pi ties a conversation to one folder, so when the project belongs to another one, `/project open` switches with `ctx.switchSession()`:
  - Pi then reloads its tools, settings, `AGENTS.md` and trust for the new folder. The earlier conversation stays saved.
  - The earlier project's threads keep running. Its Overview pane closes and the new project's opens in its place.
  - It refuses while Pi is answering, or if the project's folder no longer exists.
  - Only a command can move Pi. A conversation from an earlier version whose folder differs from its project's gets a warning naming the command.
- **`/project list`:** every project with its name, ID and folder, most recently used first, then the archived ones. It marks those open here or in another Pi.
- **`/project close`:** stops the project's workers and jobs after confirmation, and leaves it.
- **`/project archive`:** does the same for the open project and frees its folder. Nothing is deleted. Opening an archived project brings it back, unless its folder has another active project by then.
- **Separate work on the same code:** ask for a thread in its own worktree (Section 2.6). A worktree the user made is another folder, so it can also have its own project.
- **Folder inside another project's folder:** allowed, because worktrees often live inside the repository. `/project init` warns that the two overlap.
- **Older data with several projects for one folder:** all are kept. `/project init` and `/project open` ask which to open until the others are archived.

### 2.6 Worktrees per Thread (`src/git/worktrees.ts`, `src/supervisor/worktree-manager.ts`)
A thread shares the project folder unless the user asks for a worktree, in chat (*"do this in a worktree"*) or with `/newtask --worktree <brief>`. The plugin does this itself, because the worker has to start inside the worktree. It uses the user's own `git`, and never talks to a remote.

**Before the thread starts**, the user hears about surprises, in a dialog:
- **Uncommitted changes:** the dialog names the files. A worktree starts from the last commit and does not contain them. The user starts anyway, or commits first.
- **No repository, or no commit:** the plugin asks before running `git init` and making the first commit. `.env` files, keys, `node_modules` and virtual environments stay out of that commit through `.git/info/exclude`; the user's `.gitignore` is not touched. It refuses the home folder, a folder that contains other repositories, and more than 20,000 files. Without a screen to ask on, it refuses.

**Creation** happens when the thread first runs, so a thread that waited for others starts from the newest commit. A failure fails the thread, and `/retry` tries again.
- The folder is `<project data>/worktrees/T03`, outside the user's code. The branch is `pi-t03-<title>`, with `-2` if that exists.
- If the task's folder is a subfolder or a repository inside the project folder, the worktree is of that repository, and the worker starts in the same subfolder.
- Git leaves ignored files out. The plugin copies `.env` and `.env.*`, plus ignored files listed in `.worktreeinclude`, a convention other worktree tools share. It clones `node_modules` only where the disk shares the data between copies (APFS on a Mac; Btrfs, XFS and similar on Linux). It never links, so a change in the worktree cannot reach the user's folder. The worker is told what was copied and what is missing.
- Project trust follows the folder the worktree came from.
- Git refuses to commit without a name and email. If the user has set none, the worker's commits use a stand-in, and no Git setting is changed.

**At the end**, `resolve_self` checks the worktree. With uncommitted changes it is refused, and the worker commits first. With no commits, the thread resolves and the folder is removed. Otherwise a decision with `source = "worktree"` asks the user what to do. `/resolve T03`, `/worktree T03` and the coordinator's `finish_worktree` lead to the same three choices:

| Choice | What happens |
| --- | --- |
| **Merge into `<branch>`** | The target branch is merged into the thread's branch, inside the worktree. The user's folder then moves forward with `git merge --ff-only`. The worktree and its branch are removed, and the thread is resolved. Nothing is pushed. |
| **Keep for later** | The thread is resolved. The folder and branch stay. |
| **Discard** | Anything uncommitted is saved in one last commit, then the folder and branch are deleted. The report gives the commit ID that brings the branch back until Git cleans up. |

- **Conflicts never reach the user's folder.** The merge in the worktree is undone, the worker is told to resolve it there and run its checks, and the user is asked again.
- **The user's uncommitted work is safe.** If the merge would overwrite it, or another branch is checked out, nothing changes and the user is asked again with the reason.
- **Only what the user was asked about is merged.** If the branch has moved since the question, the user is asked again.
- **A choice survives a crash.** It is stored before the work starts, and every step can be repeated.
- Files the thread published still open after the worktree is gone.
- A thread that started while no branch was checked out has no Merge option.
- Pull requests are not built yet. They come once the plugin has a GitHub repository to test with.

**Existing code:** the Pi extensions for worktrees found in December 2026 were young, and none covered both uncommitted changes and ignored files. `.worktreeinclude`, cloning and never linking are ideas taken from CodeRabbit's `git-worktree-runner`.

---

## 3. System Architecture, Packaging & Platform Enforcement

### 3.1 Process Topology

```text
┌──────────────────────────────┐       ┌─────────────────────────────────┐
│ Interactive Pi (Coordinator) │       │ Rex Viewers (Overview + Tabs)   │
│ dist/extensions/projects.js  │       │ dist/bin/pi-project-view.js     │
│ (runs in primary terminal)   │       │ (TuiAltScreen)                  │
└──────────────┬───────────────┘       └───────────────┬─────────────────┘
               │ NDJSON over Unix Domain Socket        │ NDJSON over UDS
               │ (<agentDir>/projects/<id>/run/supervisor.sock, 0600)
               └───────────────────┬───────────────────┘
                                   ▼
                 ┌────────────────────────────────────┐
                 │   Local Supervisor Daemon (Node)   │  <-- Detached POSIX bg process;
                 │   dist/bin/pi-project-supervisor.js│      parent of workers only
                 │   - node:sqlite WAL (durable DB)   │      (live transport = UDS + stdio RPC,
                 │   - Scheduler & Routing Validator  │       never SQLite polling)
                 │   - Peer Broker + Background Jobs  │
                 │   - Rex Layout Reconciler          │
                 └──────┬──────────────────────┬──────┘
                        │ NDJSON RPC (stdio)   │ NDJSON RPC (stdio)
                        │ detached: true (-pid)│ detached: true (-pid)
                        ▼                      ▼
           ┌────────────────────────┐ ┌────────────────────────┐
           │ Worker Subprocess T12  │ │ Worker Subprocess T09  │
           │ pi --mode rpc          │ │ pi --mode rpc          │
           │ PI_PROJECT_ROLE=worker │ │ PI_PROJECT_ROLE=worker │
           │ -e worker-bridge.js    │ │ -e worker-bridge.js    │
           └────────────────────────┘ └────────────────────────┘
```

> **Process Ownership & Transport Note:** `rex server` owns the terminal panes and tabs (your interactive Coordinator Pi and the `pi-project-view` Overview/Worker terminals). `pi-project-supervisor` is a detached background Node process on macOS/Linux that owns the worker `pi --mode rpc` subprocesses and background jobs as its children—so closing a Rex pane or quitting interactive Pi never kills active workers. Live messaging flows strictly over the Unix Domain Socket (`supervisor.sock`) and worker stdio RPC; SQLite (`project.sqlite`) is purely the durable state/audit ledger for crash recovery and history.

**Architectural Invariants:**
1. **Single Writer per Pi Transcript:** Only the supervisor spawns a `pi --mode rpc` process for `sessions/<threadId>.jsonl`. Coordinator and Rex viewers never open or write to a worker's Pi session JSONL.
2. **Full Pi CLI Parity Without Recursion:** Workers do **not** pass `--no-extensions` (which in Pi `1.11.0` strips `builtin:mcp`, `builtin:codemode`, `builtin:tool-search`, and user extensions). Instead, the supervisor sets `PI_PROJECT_ROLE=worker` in worker `env`; `extensions/projects.ts` returns immediately on line 1 when `process.env.PI_PROJECT_ROLE === "worker"`, and `-e <absPath>/dist/extensions/worker-bridge.js` loads worker-only channel tools.
3. **Pure-Node Supervisor Daemon:** `pi-project-supervisor.js` imports **only** Node.js built-ins (`node:sqlite`, `node:net`, `node:child_process`, `node:fs`, `node:path`, `node:crypto`, `node:os`). It has zero runtime imports from `@earendil-works/*` or external npm packages, so it can never fail due to host peer-dependency paths or C++ addon ABI mismatches.
4. **Host Module Resolution for `pi-project-view.js`:** `extensions/projects.ts` resolves Pi's active `node_modules` via `path.resolve(getPackageDir(), "../..")` (`getPackageDir` is exported by `@earendil-works/pi-coding-agent`) and passes it as `PI_HOST_NODE_MODULES` to the supervisor, which passes it to every viewer with Rex `--env`. `bin/pi-project-view.ts` uses `registerHooks` from `node:module` to resolve `@earendil-works/*` and `typebox` from there. **Do not use `NODE_PATH` or `Module._initPaths()`**: they do not affect ES module `import` and fail with `ERR_MODULE_NOT_FOUND`.
5. **Supervisor Owns Background Jobs:** Jobs are never children of a worker process, so stopping or evicting a worker cannot kill them.

### 3.2 Repository & Pi Package Layout

```text
pi-projects/
├── package.json                     # Pi package manifest (darwin + linux, zero runtime deps)
├── tsconfig.json                    # rootDir ".", outDir "dist"
├── scripts/
│   └── check-platform.mjs           # preinstall guard: enforces darwin/linux + Node >= 22.19 + node:sqlite
├── extensions/
│   ├── projects.ts                  # Coordinator extension (no-ops if PI_PROJECT_ROLE=worker)
│   └── worker-bridge.ts             # Worker-only extension (loaded explicitly via pi -e)
├── skills/
│   └── rex/
│       └── SKILL.md                 # Thin wrapper delegating to `<rexBin> skill show`
├── bin/                             # Compiled to dist/bin/
│   ├── pi-project-supervisor.ts     # Detached pure-Node supervisor daemon entrypoint
│   └── pi-project-view.ts           # registerHooks bootstrap -> src/viewer/main.ts
└── src/
    ├── test/                        # Unit + integration tests -> dist/src/test/
    ├── git/worktrees.ts            # The git commands behind thread worktrees
    ├── config/
    │   ├── paths.ts                 # Uses getAgentDir() for global & CONFIG_DIR_NAME for local
    │   └── preflight.ts             # Runtime OS, Node/node:sqlite, pi CLI, and rex CLI checks
    ├── protocol/
    │   ├── wire.ts                  # NDJSON UDS command/ack/event TypeScript & TypeBox schemas
    │   └── relay.ts                 # <relay>, <cited>, <note>, <peer-message> XML formatters
    ├── db/
    │   ├── index-db.ts              # Global index.sqlite (project registry + coordinator leases)
    │   ├── schema.ts                # Per-project project.sqlite DDL + migrations (node:sqlite)
    │   └── store.ts                 # Transactional repository + request_idempotency ledger
    ├── supervisor/
    │   ├── daemon.ts                # Exclusive lockfile, stale-socket recovery, UDS server
    │   ├── screen-lock.ts           # One thread at a time on the screen or a browser, across projects
    │   ├── scheduler.ts             # Concurrency cap (2), dependency DAG check, 5-min watchdog
    │   ├── rpc-process.ts           # ~100-LOC detached pi --mode rpc NDJSON client + -pid kill
    │   ├── worker-runner.ts         # Worker lifecycle, deliver(), extension_ui_request bridge, delta fanout
    │   ├── log-writer.ts            # Saved sessions as readable Markdown
    │   ├── jobs.ts                  # Supervisor-owned background jobs, logs, wake-on-exit
    │   ├── router.ts                # Target/state validation & peer message broker + loop cap
    │   ├── worktree-manager.ts      # Thread worktrees: create, ask, merge, keep, discard
    │   └── artifacts.ts             # Content-addressed sha256 staging, symlink/secret hygiene
    ├── rex/
    │   ├── adapter.ts               # Rex binary discovery, whoami, split, window, open, events
    │   └── reconciler.ts            # Tracks live Overview/Worker block & window IDs, prevents duplicates
    └── viewer/
        ├── main.ts                  # TuiAltScreen + ProcessTerminal bootstrap & UDS client
        ├── overview-app.ts          # Right-pane Overview pane (Threads / Context / Memory)
        ├── thread-app.ts            # Dedicated Worker tab (Curated default + `v` Pi detail)
        └── render-throttle.ts       # 15 fps coalesced frame scheduler
```

**Build output:** with `rootDir: "."` and `outDir: "dist"`, output mirrors the source tree: `dist/extensions/*`, `dist/bin/*`, `dist/src/**` and tests in `dist/src/test/**`. All relative imports and package paths must follow this layout.

### 3.3 `package.json` & Pi `1.11.0` Packaging Rules
Per Pi Packages documentation, host-supplied packages **must** live in `peerDependencies` with `"*"` and **must never** be listed in `dependencies`:

```json
{
  "name": "@local/pi-projects",
  "version": "0.4.0",
  "description": "Claude Code Projects-inspired multi-thread coordinator for Pi + Rex on macOS and Linux",
  "type": "module",
  "os": ["darwin", "linux"],
  "engines": {
    "node": ">=22.19.0"
  },
  "keywords": ["pi-package"],
  "files": [
    "dist/**/*",
    "skills/**/*",
    "scripts/**/*"
  ],
  "scripts": {
    "preinstall": "node ./scripts/check-platform.mjs",
    "build": "tsc -p tsconfig.json",
    "prepublishOnly": "npm run build && npm test",
    "test": "node --test \"dist/src/test/**/*.test.js\""
  },
  "bin": {
    "pi-project-supervisor": "./dist/bin/pi-project-supervisor.js",
    "pi-project-view": "./dist/bin/pi-project-view.js"
  },
  "pi": {
    "extensions": ["./dist/extensions/projects.js"],
    "skills": ["./skills"]
  },
  "peerDependencies": {
    "@earendil-works/pi-ai": "*",
    "@earendil-works/pi-agent-core": "*",
    "@earendil-works/pi-coding-agent": "*",
    "@earendil-works/pi-tui": "*",
    "typebox": "*"
  },
  "dependencies": {},
  "devDependencies": {
    "@types/node": "^22.19.0",
    "typescript": "^5.8.0"
  }
}
```

> **Ship `dist/` prebuilt; never build at install time.** Pi installs git packages with `npm install --omit=dev --legacy-peer-deps`, so neither `tsc` nor the host type packages are present and a `prepare` build fails the install. npm releases include `dist/` through `files`. For git installs, commit `dist/` on release tags and have CI fail if it differs from a fresh build. Local path installs run no npm step, so `npm run build` must be run first.

> **Local TypeScript Typechecking Note:** `@earendil-works/pi-tui@1.11.0` already declares `"engines": { "node": ">=22.19.0" }`, guaranteeing Node's built-in `node:sqlite` (`DatabaseSync`) is available everywhere Pi `1.11.0` runs. For offline local compilation against a standalone Pi installation, point `tsconfig.json` `compilerOptions.paths` for `@earendil-works/*` and `typebox` at `<piAgentDir>/install/releases/1.11.0/node_modules/*` so `npm run build` succeeds without adding runtime duplicates to `dependencies`.

### 3.4 Platform Support & Dependency Enforcement (Install-Time + Startup Preflight)

| Platform | Support | Technical Basis |
| --- | --- | --- |
| **macOS (`darwin`)** | **Reference platform (Phase 1)** | Native POSIX UDS (`0600`), process-group teardown (`process.kill(-pid)`), built-in `node:sqlite`, and Rex on `PATH` or inside `Rex.app` (`Contents/Helpers/Rex Server.rex/Contents/MacOS/rex`). |
| **Linux (`linux`)** | **Target; the first build's suite passed in a container (Node 22.19). Rex on Linux is untested** | Rex runs as a server only on Linux, viewed from a Rex client on another device. Same POSIX UDS (`0600`), `-pid` process-group kill, lockfiles, and `node:sqlite`; Rex on `PATH` or `~/.local/bin/rex` / `/usr/local/bin/rex` (including `rex server install` via `systemd`, with `rex open` sending files to connected macOS/iOS Rex clients). |
| **Windows (`win32`)** | **Unsupported (Phase 1)** | Refused at install time and extension load time. Supporting Windows cleanly would require Named Pipes (`\\.\pipe\...`) instead of `0600` Unix sockets, Windows Job Objects / `taskkill /T` instead of `process.kill(-pid)`, and Windows lockfile semantics. |

**Why Two Enforcement Layers Are Required (and What Each Enforces):**

1. **Layer 1 — Install-Time Gate (`package.json` + `scripts/check-platform.mjs`):**
   - For `pi install npm:...` and `pi install git:...`, npm/pnpm/Bun enforces `"os": ["darwin", "linux"]` (failing immediately with `EBADPLATFORM` on Windows) and `"engines": { "node": ">=22.19.0" }`.
   - `scripts/check-platform.mjs` (wired to `"preinstall"`) explicitly checks:
     - `process.platform === "darwin" || process.platform === "linux"` (exits `1` with clear message on `win32` or other OSes).
     - Node version `>= 22.19.0` and `await import("node:sqlite")` (`DatabaseSync` available).
     - Emits a clear non-fatal install warning if `rex` is not yet detected on the machine, pointing to `https://www.superlogical.com/rex`.

2. **Layer 2 — Load-Time & Startup Preflight (`src/config/preflight.ts`, called by `extensions/projects.ts` & `pi-project-supervisor`):**
   Because local path installs (`pi install ./local-package` or `pi -e ./pi-projects`) load directly without running `npm`, and because `npm` cannot verify external host binaries (`pi`, `rex`), `preflight.ts` runs fast deterministic checks on activation / `session_start` / `/project`:
   - **OS Gate (Hard Refusal):** If `process.platform !== "darwin" && process.platform !== "linux"`, `extensions/projects.ts` registers **zero** commands, tools, or background hooks, emits a single warning (`"pi-projects supports macOS and Linux only (current OS: <platform>); extension disabled."`), and returns cleanly without crashing synced Pi dotfiles.
   - **Node & `node:sqlite` Gate (Hard Refusal):** Verifies Node `>= 22.19.0` and `DatabaseSync` from `"node:sqlite"` loads cleanly; otherwise disables commands and reports the exact Node version mismatch.
   - **`pi` CLI Binary Gate (Hard Refusal on `/project init|open`):** Resolves the executable `pi` binary (`process.env.PI_BIN`, `process.argv[1]` / `~/.pi/agent/bin/pi`, or `which pi`) required to spawn `pi --mode rpc` workers.
   - **`rex` CLI & Active Rex Session Check (Workspace Mode vs. Minimal Fallback):** Resolves `rex`, checks `api_revision >= 31` from `rex version --json`, and verifies `process.env.REX_BLOCK` + `rex whoami --json`:
     - **Verified (`rexAvailable = true`):** Enables the full persistent `Overview pane` split, dedicated Worker tabs, and `rex events` lifecycle tracking.
     - **Missing binary or launched outside Rex (`rexAvailable = false`):** Surfaces one actionable diagnostic (naming where `rex` was searched or noting `REX_BLOCK` is unset) and drops gracefully to the **minimal non-Rex fallback** (footer status widget + `/project status` read-only summary in Pi while keeping Coordinator routing and background workers fully operational).

---

## 4. Coordinator Extension, Chat Ledger & Routing Policy

### 4.1 Activation Guards & Pi Extension Hooks (`extensions/projects.ts`)

```ts
export default function piProjectsExtension(pi: ExtensionAPI): void {
  // 1. Never activate coordinator inside a worker subprocess
  if (process.env.PI_PROJECT_ROLE === "worker") return;

  // 2. Refuse unsupported OSes (e.g. win32) before registering any commands/tools
  if (process.platform !== "darwin" && process.platform !== "linux") {
    pi.on("session_start", (_ev, ctx) => {
      if (ctx.hasUI) {
        ctx.ui.notify(
          `pi-projects requires macOS or Linux (detected ${process.platform}); disabled.`,
          "warning"
        );
      }
    });
    return;
  }
  // ... run preflight & register coordinator commands, tools, renderers, and hooks
}
```

| Hook / API | Required Behavior |
| --- | --- |
| `session_start` | Handle `event.reason` (`"startup" \| "reload" \| "new" \| "resume" \| "fork"`). Run `runPreflight()`. Look up `ctx.sessionManager.getSessionFile()` in `<agentDir>/projects/index.sqlite`. If bound to a project, or if `/new`, `/fork` or `/resume` carries one over from `previousSessionFile`: acquire coordinator lease, ensure project supervisor is running (passing `PI_BIN`, `PI_HOST_NODE_MODULES`, `REX_BIN`), connect UDS and report the current `REX_BLOCK` in `hello`, restore snapshot from `lastSeq`, update status widget (`ctx.ui.setWidget`), and (if `rexAvailable`) reconcile/open the right-hand Rex **Overview pane** split. |
| `session_before_switch` / `session_shutdown` | Unsubscribe from UDS, release coordinator lease in `index.sqlite`, clear all timers/widgets/listeners, and close the UDS socket cleanly. **Never** kill the supervisor or running workers when the coordinator exits—authorized runs finish and queue reports/decisions until reattachment. |
| `input` | Ignore when `event.source === "extension"` or the project is unbound. Records every message typed in project chat (Section 4.2). Do not record them in `before_agent_start`, which misses messages sent mid-run. Supports the fast prefix `@T12 <msg>` (same as `/to T12 <msg>`, no coordinator LLM turn; return `{ action: "handled" }`). Never swallow normal project conversation. |
| `before_agent_start` | Refresh prompt sections only, for both `messageType` values (`"user"` and `"custom"`). Mutate `event.systemPromptOptions.sections`; never return a replaced `systemPrompt`. Use separate sections so an unchanged one is not resent: `pi-projects-policy` (static rules from Sections 4.2–4.6), `project-instructions`, `project-memory` (`memory/INDEX.md`), and `pi-projects-state` (goal, `workspaceRoot` + `allowedRoots`, thread index with `id`, `title`, `state`, `model`, `thinkingLevel`, `cwd`, subtitle, running jobs, numbered pending decisions, pinned artifacts). |
| `message_end` | When `role === "assistant"` with non-empty text, send UDS `record_chat_message({ author: "coordinator", text })` and remember the returned `Mxx` for the next message tag. |
| `registerCommand` | Register `/project` (`init [name]`, `open [name or id]`, `list`, `overview`, `add <path> [--pin]`, `goal <text>`, `workers <n>`, `status`, `close`, `archive`, `help`), `/worktree <Txx> [merge\|keep\|discard]`, `/newtask [brief]`, `/to <Txx> [msg]`, `/stop-task <Txx> [--jobs]`, `/retry <Txx> [--model <provider/id>]`, `/resolve <Txx>`. Explicit commands execute deterministically before model routing. |
| `appendEntry` + `registerEntryRenderer` | Custom type `"pi-projects-receipt"`. Renders durable **TUI-only** receipts (`↳ M42 → T12 · Add harnesses · queued` → `applied 👍`) and peer-handoff notices without entering LLM context. Entries are immutable, so store only the `deliveryId` and initial status. The component reads the current status from an in-memory `Map<deliveryId, status>` inside `render()`. When a status event arrives, update the map and call `tui.requestRender()`, using the `tui` handle captured from the `ctx.ui.setWidget` factory. Rebuild the map from the snapshot on `session_start`. |
| `sendMessage` + `registerMessageRenderer` | Custom type `"pi-projects-report"`. Used for curated worker outcomes (`post_update` with `notifyProjectChat: true`, `request_decision` escalations, run failure, or `resolve_self`). `registerMessageRenderer` renders an attributed card with `↩ T08 · <Thread Title>` header. A decision card's `content` must include the decision ID, thread ID and full question, because that text is what the coordinator later matches a reply against. **Anti-echo policy:** For self-explanatory progress updates, pass `display: true, triggerTurn: false` (the card itself updates the timeline without a redundant LLM echo). Pass `triggerTurn: true, deliverAs: "followUp"` only when multiple threads complete together, a worker fails, or `request_decision` benefits from coordinator synthesis. |

> **Prompt-cache note:** Pi sends only changed sections. Models that accept system messages mid-conversation keep their cached prefix. Other models rebuild the cache once per change, so keep `pi-projects-state` compact and never put timestamps or elapsed times in it.

### 4.2 Message Ledger and IDs
1. In the `input` handler, `await` UDS `record_chat_message({ author: "user", text: event.text, images: event.images })`. The supervisor stores the original text and images and returns `M042`.
2. Return `{ action: "transform", text: event.text + "\n[M042 · previous coordinator message M041]", images: event.images }`. The tag puts the ID next to the message in context, permanently, including for messages sent mid-run. Omit the second half when there is no earlier coordinator message.
3. The policy section explains the tag: IDs are added by the system, refer to stored messages, and are used in `citedMessageIds` and `userMessageId`.
4. The ledger always holds the untagged original. Relays copy from the ledger, never from the transcript.
5. `input` does not fire for extension commands. `/to` and `/newtask` record their own message text in the command handler.
6. Direct replies typed in a Worker tab are also recorded as `Mxx`, with `thread_id` set. They are not injected into project chat.
7. If the supervisor does not answer within 2 seconds, let the message through untagged, show one warning, and reconnect. Never block the user's input.
8. After compaction, older IDs may leave the context. The coordinator can look them up with `list_messages`.

### 4.3 Dispatch Policy
Items 1–2 are deterministic. For the rest, the coordinator uses judgment, as a good colleague would.

1. **Explicit target (`/to T12`, `@T12`, or Worker Tab composer):** Bypass coordinator LLM. Validate thread belongs to active project. If `resolved`, prompt `Reopen T12?` via `ctx.ui.confirm()`. Never silently substitute another thread.
2. **Explicit new task (`/newtask` or user explicitly asks for *"a new thread"*):** Always call `start_task` to create a fresh thread even if similar to existing work.
3. **Pure status / project question:** Answer directly from the injected thread index or call `inspect_task` (read-only); never wake idle workers just to check progress.
4. **Unique reference match:** Explicit `Txx` ID, artifact owner, or reply to a specific worker report card → route to that thread and record `reason` in the receipt.
5. **Implicit continuation:** If one active/waiting/idle thread clearly owns the topic, call `route_message` citing the user's `Mxx` ID (plus any relevant prior coordinator/user `Mxx` IDs). If **two or more** threads plausibly match (e.g. vague *"fix the failing tests"* while two coding threads are active), and context does not settle it, ask one short question in chat and route nothing until answered.
6. **Independent new outcome:** Call `start_task` with a concise title, clear completion criteria, `citedMessageIds`, `cwd`, `thinkingLevel`, and optional `model` / `dependsOn`.

### 4.4 Answers and Approvals
**Principle: the user answers in their own words, and the agent reading them works out what they mean.** `y`, `1/ y  2/ y  3/ n`, `land it, rest can wait`, `Yes to all 3 questions` and `👍` are all real answers. There are no keywords, required formats, or IDs that the user must type. The agent reads the meaning. The plugin only decides whether a **yes** needs a key press before it counts.

**In project chat (coordinator):**
1. Pending decisions are listed, numbered, in `pi-projects-state` and in the decision cards.
2. When a message answers one or more of them, the coordinator calls `answer_decision` once per decision, giving the `Mxx` containing the answer.
3. The supervisor checks that the decision is pending and that `userMessageId` is a user-authored message recorded after the question was asked.
4. **A yes is checked again, by the plugin.** It counts at once if the user pressed a key for it, or if the cited message is nothing but a plain yes to that question: `yes T03`, `approve DEC014`, or `yes` typed at the question itself in the thread's tab. For anything else, the supervisor answers `NEEDS_CONFIRM` and the coordinator extension shows the question and the user's words in a dialog, with **No** selected so that a stray Enter approves nothing. Only that key press sends the approval. The `confirmed` flag is removed from whatever the model passes. Without a screen, the approval is refused and the question stays open.
   - This covers `approved` on a worker's question, anything but `declined` on a paused dialog (a choice or text can grant permission too), and merging or discarding a worktree.
   - Declining, keeping a worktree, and `answered` on a worker's question need no check.
   - A bare `yes` in project chat is confirmed as well. It may have been typed for something else just as the question appeared, and the plugin cannot tell.
5. The supervisor delivers the user's **verbatim message** plus the coordinator's reading to the worker. The worker can see both, and asks if they conflict.
6. `answer_decision` already delivers the message. The supervisor drops a second delivery of the same `Mxx` to the same thread, because some models also call `route_message`.
7. The coordinator asks one short question only when it truly cannot tell what a reply refers to, such as a bare `yes` with three unrelated questions open. Decisions the user did not address stay pending.

**In a Worker tab (worker):**
1. A direct reply is delivered verbatim to the worker, which interprets it itself.
2. The worker calls `close_decision` when the reply settles its question. `approved` needs a plain yes; the worker records looser wording as `answered`, with what the user said. If the user asked something back (*"what does it save?"*), the worker answers and the decision stays open.
3. If a run settles with its decision still open, the thread returns to `waiting_user` and the card stays in `Needs You`.

**Paused Pi dialogs (`source = "rpc_ui"`):** the worker is blocked and cannot read a reply. The coordinator answers through `answer_decision`, setting `answer` to what the dialog needs (yes/no, one of its options, or text). In the tab, `a` answers directly; free text typed there goes to the coordinator to interpret, or waits if no coordinator is attached.

**What counts as the user's approval:**
- The user's own words count wherever they typed them, including approval given before anyone asked (*"I give permission to merge all work"*). Workers apply it to what it plausibly covers.
- Words written by the coordinator, a `<note>`, a `<brief>`, or a `<peer-message>` are context and never approval. The coordinator may interpret a user's reply, but may not approve in the user's place, and the supervisor holds it to that.

### 4.5 Verbatim Multi-Message Relay XML Contract
Formatted exclusively by `src/protocol/relay.ts` inside the supervisor from immutable `chat_messages` rows in SQLite (never free-written by the coordinator LLM):

```xml
<relay delivery="DLV0042" from="coordinator" project="P1" sent-at="2026-12-24T22:16:07Z" reason="clarification">
  The messages below were selected by the coordinator and are not necessarily consecutive.
  User messages are copied verbatim from project chat by the supervisor.
  Coordinator messages and notes are context only and carry NO user approval.
  <cited id="M40" author="coordinator" at="2026-12-24T21:48:36Z">
Building of Builder Guard has started with Codex on ticket 1 of 7.
  </cited>
  <cited id="M41" author="user" at="2026-12-24T22:15:31Z">
Can we start a new thread to add agy and grok harnesses? building high effort, simple low effort...
  </cited>
  <cited id="M42" author="user" at="2026-12-24T22:16:04Z">
Sorry - building == coding
  </cited>
  <note author="coordinator">
Apply this clarification to the AGY role labels: "building" means coding tasks.
  </note>
</relay>
```

Every message sent to a worker is one of these wrappers, all carrying `delivery="DLV…"`. Escape XML special characters in user text. Because the text starts with `<`, a user message beginning with `/` can never run as a Pi command.

| Wrapper | Used for |
| --- | --- |
| `<task id="T12" title="…"><brief author="coordinator">…</brief> <cited …/> … </task>` | First message of a new thread |
| `<relay>` | Messages routed from project chat |
| `<direct-message author="user" id="M051">` | Reply typed in the Worker tab |
| `<decision-answer decision="DEC014" outcome="approved" interpreted-by="coordinator">` containing `<cited author="user">` and `<answer>` | Result of `answer_decision` |
| `<peer-message>` | Sibling worker message |
| `<job-finished job="J003" exit="0" description="…">` containing the last 40 log lines | Background job exit |
| `<project-system kind="progress-reminder">` or `kind="retry"` | The supervisor itself: the silence reminder, and `/retry` when nothing is queued |

### 4.6 Model & Effort (`thinkingLevel`) Routing Policy
- **Project Default:** Captured at `/project init` into `projects.default_model` (from `ctx.model`, e.g. `anthropic/claude-opus-5-6`) and `projects.default_thinking` (default `"medium"`). Unless overridden, the model stays consistent across threads.
- **Per-Task Effort Selection (`thinkingLevel`):** Coordinator chooses effort per task:
  - `"low"` — quick file/log audits, mechanical edits, status verifications.
  - `"medium"` — standard feature implementation, test fixes, routine reviews.
  - `"high"` (or `"xhigh"` when supported by the target model) — architecture/brainstorming, multi-agent workflow design, tricky debugging, security/plan reviews.
- **Explicit Model Override:** Used when requested by the user (e.g. *"switch from Grok to Sol"* or *"use Gemini Carbon for plan reviews"*) or on `/retry T12 --model <provider/id>`. Validated against `ctx.scopedModels` (when non-empty) or `ctx.modelRegistry` and applied in the worker via RPC `set_model` + `set_thinking_level`.
- **Changing an Existing Thread:** when the user asks in chat (*"switch T03 to Haiku"*), the coordinator calls `set_thread_model` with that message's ID. A running worker uses the new model from its next model call; a resting thread uses it at its next run. For a failed, interrupted or stopped thread, `retry: true` also runs it again. The coordinator never switches models on its own.

### 4.7 Coordinator Tools (`extensions/projects.ts`)

Use `Type` from `typebox` and `StringEnum` from `@earendil-works/pi-ai`:

```ts
// 1. start_task
Type.Object({
  title: Type.String({ minLength: 3, maxLength: 80 }),
  brief: Type.String({ description: "Clear task objective, scope boundaries, and completion criteria" }),
  citedMessageIds: Type.Array(Type.String(), { minLength: 1, description: "Mxx IDs of the messages to forward verbatim" }),
  cwd: Type.Optional(Type.String({ description: "Directory within workspaceRoot or allowedRoots" })),
  thinkingLevel: Type.Optional(StringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"])),
  model: Type.Optional(Type.String({ description: "Optional provider/modelId override" })),
  artifactIds: Type.Optional(Type.Array(Type.String())),
  dependsOn: Type.Optional(Type.Array(Type.String(), { description: "Thread IDs that must resolve first" })),
  worktree: Type.Optional(Type.Boolean({ description: "Only when the user asks for it (Section 2.6)" }))
})

// 2. route_message
Type.Object({
  threadId: Type.String(),
  citedMessageIds: Type.Array(Type.String(), { minLength: 1 }),
  coordinatorNote: Type.Optional(Type.String({ maxLength: 1000 })),
  delivery: StringEnum(["steer", "followUp"]),
  reason: Type.String({ maxLength: 120 }),
  artifactIds: Type.Optional(Type.Array(Type.String()))
})

// 3. inspect_task (read-only; never wakes an idle worker)
Type.Object({
  threadId: Type.String(),
  includeRecentUpdates: Type.Optional(Type.Boolean()),
  maxItems: Type.Optional(Type.Number({ minimum: 1, maximum: 50 }))
})

// 4. list_tasks (read-only)
Type.Object({
  states: Type.Optional(Type.Array(Type.String()))
})

// 5. attach_context — adds a user-referenced file or allowed folder to Project Context
Type.Object({
  path: Type.String({ description: "File or directory path referenced by the user" }),
  title: Type.Optional(Type.String({ maxLength: 80 })),
  pinToProject: Type.Optional(Type.Boolean({ default: false }))
})

// 6. resolve_task
Type.Object({
  threadId: Type.String(),
  resolved: Type.Boolean(),
  summary: Type.Optional(Type.String({ maxLength: 400 }))
})

// 7. update_memory
Type.Object({
  slug: Type.String({ pattern: "^[a-z0-9-]+$" }),
  title: Type.String({ maxLength: 80 }),
  content: Type.String({ maxLength: 8000 })
})

// 8. answer_decision — records what the user's reply meant and delivers it to the worker
Type.Object({
  decisionId: Type.String(),
  userMessageId: Type.String({ description: "The user message that contains the answer" }),
  outcome: StringEnum(["approved", "declined", "answered"]),
  answer: Type.String({ maxLength: 1000, description: "What the user decided, including any conditions" })
})

// 8b. finish_worktree — merge, keep or discard when no question about it is open
Type.Object({
  threadId: Type.String(),
  action: StringEnum(["merge", "keep", "discard"]),
  userMessageId: Type.String()
})

// 9. list_messages (read-only) — find older Mxx IDs, e.g. after compaction
Type.Object({
  query: Type.Optional(Type.String()),
  threadId: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Number({ minimum: 1, maximum: 50 }))
})

// 10. set_thread_model — changes an existing thread, only at the user's request
Type.Object({
  threadId: Type.String(),
  userMessageId: Type.String({ description: "The user message that asks for the change" }), // must be authored by the user
  model: Type.Optional(Type.String()),          // provider/modelId, or "default" for the project default
  thinkingLevel: Type.Optional(StringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"])),
  retry: Type.Optional(Type.Boolean())          // also run a failed, interrupted or stopped thread again
})
```

---

## 5. Worker Runtime, Curated Channel & Peer Messaging

### 5.1 Detached NDJSON RPC Worker Runner (`src/supervisor/rpc-process.ts` & `worker-runner.ts`)

Do **not** instantiate Pi's `RpcClient` class directly in the supervisor because `RpcClient` hides `private process`, does not expose `pid`, does not accept `detached: true`, and does not bridge `extension_ui_request`. Instead, implement `RpcWorkerProcess` (~100 LOC) around `child_process.spawn`:

```ts
const child = spawn(
  piBin, // Resolved executable path of active `pi` CLI
  [
    "--mode", "rpc",
    "--session", thread.sessionFile,
    "-e", workerBridgeJsPath, // dist/extensions/worker-bridge.js (NO --no-extensions!)
    ...trustArgs              // Section 5.3
  ],
  {
    cwd: resolvedTaskCwd,
    detached: true, // Dedicated POSIX process group on macOS & Linux (pgid === child.pid)
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...workerEnv(process.env), // Defined below
      PI_PROJECT_ROLE: "worker", // Causes extensions/projects.js to no-op immediately
      PI_PROJECT_ID: project.id,
      PI_THREAD_ID: thread.id,
      PI_WORKER_TOKEN: workerToken, // Random per process; identifies this thread's bridge connection
      PI_SUPERVISOR_SOCK: socketPath
    }
  }
);
```

**`workerEnv()`** passes the full environment through, so provider API keys, `PATH`, proxies and tool settings work as they do in the user's shell. It removes only `REX_BLOCK`, `REX_SESSION`, `NODE_PATH`, `PI_HOST_NODE_MODULES` and any inherited `PI_PROJECT_*` / `PI_THREAD_ID` / `PI_WORKER_TOKEN`. Removing `REX_BLOCK` stops workers from acting on the coordinator's pane. Never log environment values.

**Run identity:** a worker process serves many runs, so run IDs must not be in `env`. The supervisor tracks the current run per thread and assigns each bridge call to it, using the connection's token.

**Initialization sequence before sending the first prompt:**
1. Persist `runs.pid = child.pid` in SQLite immediately after spawn.
2. Attach `\n`-framed JSON stdout listener **before** issuing commands (eliminating fast-settle race conditions).
3. Send RPC setup commands (each carrying unique `id`, awaiting `{"type":"response","id":...,"success":true}`):
   - `{"type": "set_session_name", "name": "${thread.id} · ${thread.title}"}`
   - If `effectiveModel` is set: `{"type": "set_model", "provider": provider, "modelId": modelId}`
   - `{"type": "set_thinking_level", "level": thread.thinkingLevel}`
   - `{"type": "set_auto_retry", "enabled": true}`
   - `{"type": "set_auto_compaction", "enabled": true}`
   Until these finish, the thread accepts no deliveries. The scheduler can wake at any moment, and a message sent early would run on the wrong model or effort.
4. Send the `<task>` message through `deliver()` (Section 5.2), with images from cited messages as `ImageContent[]`.
5. **Authoritative end-of-run signal:** Wait for `event.type === "agent_settled"` (if `prompt` returns `disposition === "handled"`, no agent run started so settle immediately; inspect `event.aborted` on `agent_settled`). Query `{"type": "get_session_stats"}` on settle to record token/cache/cost metrics in `runs`.

### 5.2 One Delivery Path: `deliver()`
All messages to a worker, from any source, go through one function:

```ts
// Same call whether the worker is running or idle. Never use the RPC "steer" / "follow_up" commands:
// on an idle worker they return "queued" and start nothing.
send({ id, type: "prompt", message: xml, images, streamingBehavior: mode }); // mode: "steer" | "followUp"
```

- `disposition: "started"` means a new run began, so create the `runs` row. `"queued"` means it joined the current run. `"handled"` means an input handler consumed it; mark the delivery `failed` and surface it.
- `steer` arrives after the worker's current tool batch, not instantly. A worker may finish a step using old information and correct it in the next one.
- **`applied`** means Pi emitted `message_start` with `role === "user"` containing that `delivery="DLV…"` ID. The RPC response alone only proves acceptance.
- Starting a run needs a free concurrency slot. If there is none, the delivery stays `queued` in SQLite. Deliver in creation order per thread.
- On `/stop-task`, call `clear_queue` and mark unapplied deliveries `cancelled`. If a worker dies, unapplied deliveries return to `queued`.

### 5.3 What a Worker Knows When It Starts
`worker-bridge.ts` calls `get_worker_context` and fills these prompt sections in `before_agent_start`:

| Section | Content |
| --- | --- |
| `pi-projects-worker` | Static channel rules (Sections 4.4, 5.5, 5.6) |
| `project-instructions` | `project-instructions.md`, up to 16 KB, then a path to the full file |
| `project-memory` | `memory/INDEX.md`, plus the absolute `memory/` path for reading full notes |
| `project-files` | Titles and absolute paths of pinned files and this thread's attached artifacts |
| `project-worktree` | Only in a worktree: its folder and branch, what was copied, what is missing, and the rules for committing and finishing |

The task `brief`, title and cited messages arrive in the `<task>` message. Later edits to instructions or memory reach a worker on its next run.

**Project trust:** RPC mode cannot show Pi's trust prompt, so without a decision Pi silently skips the project's `.pi/` settings, extensions, skills and MCP servers (`AGENTS.md` and `CLAUDE.md` still load). Therefore:
- If the coordinator's `ctx.isProjectTrusted()` is true and the task `cwd` is inside `workspaceRoot`, pass `--approve`. For a worktree, the folder it came from counts.
- Otherwise pass neither flag, so Pi's own saved decision applies. If protected resources exist and no decision is saved, show one notice in the Worker tab: `Project settings skipped: run /trust in this folder to enable them.`
- Never trust a folder because a worker or a file asked for it.

### 5.4 Bridging `extension_ui_request` in RPC Mode (Deadlock Prevention)
In `pi --mode rpc`, `ctx.hasUI` is `true`. Whenever any built-in feature, MCP OAuth/permission gate, or user extension calls `ctx.ui.*`, `child.stdout` emits `{"type": "extension_ui_request", "id": reqId, "method": ...}`:

- **Fire-and-forget methods (`notify`, `setStatus`, `setWidget`, `setTitle`, `set_editor_text`):** Do not write a stdin response. Forward `notify` / `setStatus` as ephemeral `stream_status` events to `Detailed` viewers.
- **Blocking dialog methods (`confirm`, `select`, `input`, `editor`):**
  1. Worker execution pauses inside Pi awaiting `extension_ui_response` on `stdin`.
  2. Supervisor records a `decisions` row (`source = "rpc_ui"`, `rpc_request_id = req.id`, `kind = "permission"` for `confirm` and for a `select` that offers both allowing and refusing, otherwise `"question"`) and surfaces it in the Overview pane's `Needs You` section + Worker tab.
  3. Thread transitions to `waiting_user` while **retaining its live subprocess**. It gives up its concurrency slot (Section 5.4.1).
  4. When answered via Overview pane (`a`), Worker tab (`a`), or the coordinator's `answer_decision`, supervisor writes `{"type": "extension_ui_response", "id": req.id, "confirmed": ... | "value": ...}` to `child.stdin` and transitions back to `running`.
  5. On `/stop-task`, write `{"type": "extension_ui_response", "id": req.id, "cancelled": true}` before aborting.

#### 5.4.1 Prompts and screens a worker handles differently
Pi loads the worker bridge before other extensions and gives them all the same `ctx.ui` object, so the bridge replaces methods on it at `session_start`.

- **Custom screens:** in RPC mode Pi answers `ctx.ui.custom()` with `undefined`, which some extensions read as permission. The bridge rejects the call instead, so a permission gate that awaits it blocks the tool. The user is told once per run. An extension that asks only when `ctx.mode === "tui"` never calls it and cannot be detected.
- **Prompts during `session_start`:** Pi reads no stdin until those handlers finish, and exits if one waits. Until the first run begins, dialogs go to the supervisor over the socket (`worker_dialog`) and wait there. The supervisor extends its start-up timeout while such a question is open.
- **Slots:** a worker waiting for the user or the screen does not count against `max_concurrent_workers`. At most that many paused workers are left out, so waiting processes cannot pile up. After several answers at once, more workers than the cap may run for a while.
- **One thread on the screen:** before a tool whose name, package or file name suggests a screen or browser, the bridge calls `worker_screen` and waits. The thread keeps the screen until its run ends. `<projectsRoot>/screen.lock` names the supervisor that holds it, so this covers all projects, and a crashed holder is replaced. Programs started through `bash`, and the coordinator's own tools, are not covered.

### 5.5 Curated Channel Discipline: Silence Watchdog & `agent_before_settle` Guard
`extensions/worker-bridge.ts` injects a concise prompt section (`event.systemPromptOptions.sections["pi-projects-worker"]`) instructing the worker:
- Normal assistant prose and tool calls remain viewable in the Worker tab's **Detailed (`v`)** stream.
- Only explicit channel tools update the **Overview pane** or Project Chat.
- Every relayed user/coordinator turn **must** conclude with at least one explicit channel outcome (`post_update`, `request_decision`, `resolve_self`, `react_to_message`, or `no_reply_needed`).
- `request_decision` ends the turn. Ask everything needed in one go, then stop. The tool returns `terminate: true`; because Pi stops only when every tool result in the batch does so, the bridge also blocks later tool calls in that run (`tool_call` → `{ block: true, terminate: true }`).
- Start servers, watchers and anything longer than about two minutes with `start_job`, never with `&` or `nohup` in `bash`.

**Two Automated Guardrails:**
1. **5-Minute Silence Watchdog (Supervisor):** If a run stays `running` for 5 minutes of active execution without calling `update_checklist` or `post_update`, the supervisor sends one `deliver(..., "steer")` nudge asking the worker to call `update_checklist` with current `✓ / ✱ / ○` progress.
2. **`agent_before_settle` Silent-Finish Guard (`worker-bridge.ts` + Supervisor Fallback):**
   - `worker-bridge.ts` counts channel tool invocations per active run (`channelActionCount`) and tracks `settleNudgeSent`.
   - In `pi.on("agent_before_settle", (event) => ...)`: if `event.outcome === "completed"`, the run started from a `<relay>` or decision answer, `channelActionCount === 0`, and `!settleNudgeSent`:
     ```ts
     settleNudgeSent = true;
     return {
       entries: [{
         type: "custom_message",
         customType: "pi-projects-settle-guard",
         content: "You are about to finish without updating the user. Call post_update, request_decision, resolve_self, react_to_message, or no_reply_needed now.",
         display: false
       }],
       continue: true
     };
     ```
   - **Supervisor safety net:** If `agent_settled` still arrives with `aborted === false` and `runs.channel_actions === 0`, `worker-runner.ts` extracts the final assistant text block from the run and publishes a fallback `worker_update` (`notifyProjectChat: true`) so an answer never silently disappears.

### 5.6 Background Jobs (`src/supervisor/jobs.ts`)
In the reference project's logs, one thread ran a local board, a team runner and many "wait for ticket N" watchers this way, 48 background commands in two days, and was woken as each finished.

- **Start:** the supervisor runs `spawn("sh", ["-c", command], { cwd, detached: true, stdio: [ignore, logFd, logFd], env: workerEnv() })`, stores `pid` and process start time, and returns `J001` at once. Jobs are limited to 8 running per thread.
- **Output:** `jobs/<jobId>.log`, capped at 20 MiB. Past the cap, stop writing and record `log_truncated`. Workers read it with `job_output`.
- **Finish:** record the exit code. If `wakeOnExit` is true, deliver `<job-finished>` to the owning thread, starting a run if it is idle. Jobs that finish within 2 seconds of each other share one delivery. Do not wake `resolved` or `stopped` threads; show the result in the Overview pane instead.
- **Survival:** jobs keep running when their worker goes idle, is evicted, crashes, or is stopped with `/stop-task`. Jobs do not use a worker concurrency slot.
- **Stop:** `stop_job`, the `J` key, or `/stop-task T12 --jobs` sends `SIGTERM` to the job's process group, then `SIGKILL` after 3 seconds.
- **Resolve and close:** resolving a thread with running jobs returns `JOBS_RUNNING` and lists them; the worker stops them or stays open. `/project close` lists running jobs and asks before stopping them.
- **Supervisor restart:** a job whose PID and start time still match is adopted by polling, with exit code unknown when it ends. Others are marked `lost` and wake their thread.

### 5.7 Intra-Project Sibling Worker-to-Worker Messaging
1. Worker A calls `list_peers()` → supervisor returns sibling threads in the same project (`threadId`, `title`, `state`, `cwd`, `liveSubtitle`).
2. Worker A calls `send_peer_message({ toThreadId, summary, message, wakeIfIdle })`.
3. Supervisor enforces:
   - Same `projectId` membership.
   - **Anti-loop cap:** Maximum **6 peer messages** per `(fromThreadId, toThreadId)` pair within a rolling 10-minute window without an intervening user message. Exceeding the cap returns `PEER_LOOP_LIMIT`, instructing the worker to call `request_decision`.
4. Supervisor persists `peer_messages`, pushes a `peer_message` UDS event to any connected Overview pane / Worker tab, and delivers to Worker B wrapped in `<peer-message from="T12" title="Add harnesses" summary="...">...</peer-message>`:
   - If B is `running`: `deliver(..., "steer")`.
   - If B is `idle` and `wakeIfIdle !== false`: enqueues a run for B (respecting `max_concurrent_workers`).
   - If B is `resolved`: returns `{ delivered: false, reason: "TARGET_RESOLVED" }` (never silently reopens resolved work).

### 5.8 Worker Tools (`extensions/worker-bridge.ts`)

```ts
// 1. update_checklist — drives Overview pane subtitle + collapsible Worker tab checklist
Type.Object({
  heading: Type.String({ maxLength: 80 }),
  items: Type.Array(Type.Object({
    status: StringEnum(["done", "in_progress", "pending"]),
    text: Type.String({ maxLength: 180 })
  }), { minLength: 1, maxLength: 20 }),
  liveSubtitle: Type.Optional(Type.String({ maxLength: 90 }))
})

// 2. post_update — curated user-visible message in Thread (+ optional Project Chat card)
Type.Object({
  text: Type.String({ minLength: 1, maxLength: 6000 }),
  notifyProjectChat: Type.Optional(Type.Boolean({ default: true })),
  artifactIds: Type.Optional(Type.Array(Type.String()))
})

// 3. request_decision — moves thread to waiting_user and surfaces card in Needs You
Type.Object({
  question: Type.String({ maxLength: 500 }),
  options: Type.Optional(Type.Array(Type.Object({
    id: Type.String(),
    label: Type.String({ maxLength: 80 }),
    description: Type.Optional(Type.String({ maxLength: 200 }))
  }))),
  allowFreeform: Type.Optional(Type.Boolean({ default: true }))
})

// 4. react_to_message — lightweight emoji receipt (e.g. "+1" on a user clarification)
Type.Object({
  messageId: Type.String({ description: "Cited Mxx message ID to acknowledge" }),
  emoji: StringEnum(["+1", "eyes", "check", "heart"])
})

// 5. list_peers — list sibling threads in this project
Type.Object({})

// 6. send_peer_message — coordinate directly with a sibling worker
Type.Object({
  toThreadId: Type.String({ description: "Target thread ID (e.g. T08)" }),
  summary: Type.String({ maxLength: 100 }),
  message: Type.String({ minLength: 1, maxLength: 4000 }),
  wakeIfIdle: Type.Optional(Type.Boolean({ default: true }))
})

// 7. publish_artifact — registers a workspace file or generated output in Context
Type.Object({
  path: Type.String({ description: "Absolute or workspace-relative file path" }),
  title: Type.String({ maxLength: 80 }),
  pinToProject: Type.Optional(Type.Boolean({ default: false }))
})

// 8. resolve_self — marks thread resolved once work & checks are complete
Type.Object({
  summary: Type.String({ maxLength: 400 })
})

// 9. no_reply_needed — explicit silent completion when an earlier reaction/peer handoff sufficed
Type.Object({
  reason: Type.String({ maxLength: 160 })
})

// 10. close_decision — the user's direct reply settled this thread's question
Type.Object({
  decisionId: Type.String(),
  userMessageId: Type.String(),
  outcome: StringEnum(["approved", "declined", "answered", "withdrawn"]),
  answer: Type.String({ maxLength: 1000 })
})

// 11. start_job — long-running or background command, owned by the supervisor
Type.Object({
  command: Type.String(),
  description: Type.String({ maxLength: 100 }),
  cwd: Type.Optional(Type.String()),
  wakeOnExit: Type.Optional(Type.Boolean({ default: true }))
})

// 12. list_jobs — this thread's jobs
Type.Object({})

// 13. job_output
Type.Object({ jobId: Type.String(), tailLines: Type.Optional(Type.Number({ minimum: 1, maximum: 500, default: 100 })) })

// 14. stop_job
Type.Object({ jobId: Type.String() })

// 15. update_memory — same schema as the coordinator's; workers record decisions they learn
```

---

## 6. Rex Adapter & Bundled Skill Contract

### 6.1 Binary Discovery & Environment Verification (`src/rex/adapter.ts`)
Because GUI-bundled binaries on macOS and user-local installs on Linux are not always on non-interactive `$PATH`, `adapter.ts` resolves the **CLI** binary in strict order:
1. `process.env.REX_BIN` (if set and executable)
2. `which rex` on `$PATH`
3. **macOS `.app` bundle CLI fallbacks** (`process.platform === "darwin"`):
   - `/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex`
   - `~/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex`
4. **Linux user/system fallbacks** (`process.platform === "linux"`):
   - `~/.local/bin/rex`
   - `/usr/local/bin/rex`
   - `/usr/bin/rex`

> **CRITICAL MACOS BUNDLE WARNING:** **Never** execute `/Applications/Rex.app/Contents/MacOS/Rex` (or lowercase `/Applications/Rex.app/Contents/MacOS/rex` on case-insensitive APFS)! That 38 MB binary is the macOS Swift/Ghostty GUI application executable—spawning it ignores CLI flags and hangs until timeout. Always target `Contents/Helpers/Rex Server.rex/Contents/MacOS/rex`. Also note `rex --version` is **not** a valid flag (exits `rc=2`); use `rex version --json`.

**Rex Session Verification (`verifyRexSession()`):**
1. Check `process.env.REX_BLOCK` is non-empty.
2. Execute `execFile(rexBin, ["whoami", "--json"], { timeout: 3000 })` and verify exit `0` + valid JSON location (`session`, `window`, `block`).
3. Run `rex version --json` and require `api_revision >= 31`. Do not compare version strings or read `Info.plist`: on the reference Mac the app reports `1.0.2` while its bundled CLI and server report `1.0.1`, and everything here works.
4. `rex whoami` also succeeds outside Rex, so exit `0` alone proves nothing; `REX_BLOCK` must be set. If any check fails, mark `rexAvailable = false`, surface one clear diagnostic, and drop cleanly to the minimal non-Rex fallback.

### 6.2 Exact Rex CLI Commands Used by `RexAdapter`
All calls pass argument arrays to `execFile` / `spawn` (never shell string interpolation). Per `rex skill show`, pass the coordinator's full `REX_BLOCK` ID to `-s` where session scoping is required—a full block ID encodes its owning session even if the user moves the tab across Rex sessions:

| Operation | Exact Command Array |
| --- | --- |
| Open persistent **Overview pane** split | `[rexBin, "split", "-b", coordinatorBlockId, "--split=right", "--ratio", "38", "--focus=false", "--label", "Overview · " + safeProjectName, "--json", "--shell=none", "--env", "PI_HOST_NODE_MODULES=" + dir, "--env", "REX_BIN=" + rexBin, "--", nodeBin, piProjectViewJs, "--project", projectId]` |
| Open dedicated Worker tab | `[rexBin, "window", "new", "-s", coordinatorBlockId, safeTabLabel, "--focus=true", "--json", "--shell=none", "--env", "PI_HOST_NODE_MODULES=" + dir, "--env", "REX_BIN=" + rexBin, "--", nodeBin, piProjectViewJs, "--project", projectId, "--thread", threadId]` |
| Close a dead Overview/Worker block | `[rexBin, "block", "close", "-s", coordinatorBlockId, blockId]` (only blocks this adapter created) |
| Focus existing Worker tab | `[rexBin, "window", "focus", "-s", coordinatorBlockId, windowId]` |
| Focus existing Overview block | `[rexBin, "block", "focus", "-s", coordinatorBlockId, blockId]` |
| Verify block still alive | `[rexBin, "block", "inspect", "-s", coordinatorBlockId, blockId, "--json"]` |
| Stream layout events (no polling) | `[rexBin, "events", "-s", coordinatorBlockId, "--json"]` |
| Open Context file / image / doc | `[rexBin, "open", absFilePath]` *(invoked directly inside `pi-project-view` so it inherits the viewer pane's `REX_BLOCK` and connected client—including automatic file transfer when running on a remote Linux `rex server`)* |

**Rules for these commands:**
- **Rex does not pass the caller's environment to a new pane.** Setting `env` on `execFile` has no effect there. Use `--env NAME=VALUE`. Rex saves these values, so never pass secrets.
- `split --json` and `window new --json` return `.block_ids[0]`; `window new` also returns `.window_id`. Save full IDs.
- `--ratio 38` gives the **new** pane 38%.
- `nodeBin` must be an absolute path, because `--shell=none` skips shell setup.
- After a timeout, inspect the layout before retrying, or a duplicate pane may appear.

### 6.3 Reconnection & Duplicate-Pane Prevention (`src/rex/reconciler.ts`)
- Supervisor maintains an in-memory registry `rexViews: Map<"overview" | ThreadId, { windowId: string; blockId: string; viewerClientId?: string }>`.
- When a viewer connects over UDS (`op: "hello"`), it reports its `process.env.REX_BLOCK` and `scope` (`"overview"` or `threadId`).
- **Switching the app:** `--focus` and `rex window focus` make a tab the session's active tab, but Rex.app keeps showing the tab it was on. So after Enter the supervisor also runs `rex -C <client> do session.select session_id=… window_id=…`. The client is the `owner` of the pane where the key was pressed, so with several apps connected only that one switches. This needs Rex's Remote Control setting. If the app refuses, the pane shows the reason.
- Before calling `rex split` or `rex window new`, the reconciler checks whether a viewer UDS socket is already attached for that `scope` **The attached socket is the proof that a viewer is alive.** If one is attached, focus its pane or tab. If the block still exists but no viewer has been attached for 5 seconds, close that block and open a new one; Rex can keep a pane open after its program fails.
- Rex restores panes after a restart, but as plain shells. The reconciler remembers which panes were its own (`project_state`, key `rex_views`), closes those that hold an unused shell, and leaves one the user has typed in.
- The coordinator's block ID is taken from its latest `hello`, not from when the supervisor started, so panes open beside the coordinator after it moves or reopens.
- Closing the Overview pane or a Worker tab only detaches that viewer UDS socket; running workers continue uninterrupted.

### 6.4 Bundled Rex Skill (`skills/rex/SKILL.md`)
Bundled via `"pi": { "skills": ["./skills"] }`:
- Do **not** hardcode static Rex CLI flag tables inside `SKILL.md` (which go stale across Rex upgrades).
- Instruct the agent that whenever the user asks for ad-hoc terminal layout work outside Pi Projects' built-in commands, it should run `rex skill show` (falling back to `"/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex" skill show` on macOS or `~/.local/bin/rex skill show` on Linux if `rex` is not on `$PATH`).

---

## 7. Persistence, State Machine, Wire Protocol & TUI Viewer Reference

### 7.1 On-Disk Layout (`src/config/paths.ts`)
- **Global root:** `path.join(getAgentDir(), "projects")` (where `getAgentDir()` from `@earendil-works/pi-coding-agent` resolves `~/.pi/agent` or `PI_CODING_AGENT_DIR` / `--agent-dir`). The supervisor receives this resolved `projectsRoot` path via `--projects-root <dir>`.
- **Override:** `PI_PROJECTS_ROOT` replaces the global root. A relative path is resolved against the folder Pi started in.
- **Git:** the root holds a `.gitignore` containing `*`, written when it is missing. So the data stays out of Git even when the root is inside a repository, and the user's own `.gitignore` is never edited. A `.gitignore` already in the root is left alone.
- **Workspace-local optional hint:** `path.join(workspaceRoot, CONFIG_DIR_NAME, "project.json")` — read **only** after verifying `ctx.isProjectTrusted() === true`.

```text
<getAgentDir()>/projects/
├── .gitignore                     # Contains *; keeps this folder out of Git
├── viewer.json                    # Pane settings: live column width, editor for logs
├── index.sqlite                   # Global project registry & active coordinator session leases
└── <project-id>/                  # Mode 0700 directory (e.g. P-a1b2c3d4)
    ├── project.sqlite             # Durable project ledger (node:sqlite WAL, mode 0600)
    ├── project-instructions.md    # User-editable project instructions
    ├── memory/
    │   ├── INDEX.md               # Auto-regenerated compact index injected into prompts
    │   └── <slug>.md              # Sourced decision & architecture notes
    ├── sessions/
    │   └── <thread-id>.jsonl      # Pi-managed worker session transcript (single RPC writer)
    ├── objects/
    │   └── <sha256>               # Content-addressed artifact & image blobs (<= 25 MiB)
    ├── jobs/
    │   └── <job-id>.log           # Background job output (<= 20 MiB each)
    ├── logs/                      # Readable copies, made when the user opens them (Section 2.3)
    └── run/
        ├── supervisor.lock        # Exclusive lockfile ({ pid, startedAt, version, protocol, socketPath })
        ├── supervisor.sock        # Owner-only (0600) Unix Domain Socket
        └── supervisor.log         # Bounded rotating log (max 10 MiB, 2 backups)
```

**Socket path limit:** Unix socket paths are limited to 103 bytes on macOS and 107 on Linux. If `run/supervisor.sock` would be longer than 100 bytes (common in temporary test directories), use `/tmp/pi-projects-<uid>/<project-id>-<hash of the project directory>.sock` inside a `0700` directory owned by the user. Clients always read the real path from `supervisor.lock`.

### 7.2 SQLite Schemas (`node:sqlite` `DatabaseSync`)
Open both databases using `new DatabaseSync(dbPath)` from `"node:sqlite"` and immediately execute:
```sql
PRAGMA busy_timeout = 5000;   -- first, so the next line can wait
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
```

#### A. Global Registry Schema (`index.sqlite`)
```sql
CREATE TABLE IF NOT EXISTS projects_index (
  project_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  workspace_root TEXT NOT NULL,
  coordinator_session_file TEXT,
  active_coordinator_pid INTEGER,
  lease_updated_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER                           -- Set by /project archive; NULL = active
);
CREATE INDEX IF NOT EXISTS idx_projects_session ON projects_index(coordinator_session_file);
CREATE INDEX IF NOT EXISTS idx_projects_workspace ON projects_index(workspace_root);

CREATE TABLE IF NOT EXISTS conversations (      -- Every conversation that has held a project
  project_id TEXT NOT NULL,
  session_file TEXT NOT NULL,
  used_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, session_file)
);
CREATE TABLE IF NOT EXISTS open_conversations ( -- The conversation each running Pi is in, with or without a project
  pid INTEGER NOT NULL,
  session_file TEXT NOT NULL,
  arriving INTEGER NOT NULL DEFAULT 0,          -- 1 while that Pi is still switching to it
  PRIMARY KEY (pid, session_file)
);
```
*(Two links: `coordinator_session_file` means "open now, or when Pi quit", so `session_start` rebinds from it, and closing or archiving clears it. `conversations` is kept, and its newest row is the last conversation. An index from an earlier version has only the first link, which is used and then recorded. `open_conversations` matters after `/project close`: that Pi has no lease any more but is still in the conversation. Files are compared by device and inode, so a link does not hide one. `IndexDb.open()` checks the lease and this table and makes the change in one transaction.)*

*(Coordinator lease rule: if `active_coordinator_pid` is set and `process.kill(pid, 0)` succeeds on another live Pi process, `/project open` prompts `Another Pi session (PID <pid>) owns this project. Take over coordinator lease?` before rebinding.)*

*(One project per folder: `workspace_root` has no unique index, because older data may hold several projects for one folder. Creating and restoring a project each check for an active one in the same `BEGIN IMMEDIATE` transaction. `archived_at` is added to older databases when they are opened. SQLite does not wait when several processes switch a new file to WAL at once, so opening the index retries for a few seconds.)*

#### B. Per-Project Schema (`project.sqlite`)
```sql
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  workspace_root TEXT NOT NULL,
  allowed_roots_json TEXT NOT NULL DEFAULT '[]',
  coordinator_session_file TEXT,
  default_model TEXT,
  default_thinking TEXT NOT NULL DEFAULT 'medium',
  max_concurrent_workers INTEGER NOT NULL DEFAULT 2,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,                          -- T01, T02, ...
  project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  brief TEXT NOT NULL,
  state TEXT NOT NULL,                          -- queued|running|waiting_user|idle|stopping|stopped|interrupted|failed|resolved
  rev INTEGER NOT NULL DEFAULT 1,               -- Optimistic concurrency revision
  cwd TEXT NOT NULL,
  session_file TEXT NOT NULL,
  model TEXT,                                   -- NULL => inherit projects.default_model
  thinking_level TEXT NOT NULL DEFAULT 'medium',
  checklist_json TEXT,
  live_subtitle TEXT,                           -- 1-line Overview pane subtitle
  summary TEXT,
  last_error TEXT,
  last_activity_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  worktree_json TEXT                            -- NULL = works in the project folder. Added in version 2
);
CREATE INDEX IF NOT EXISTS idx_threads_project_state ON threads(project_id, state, last_activity_at DESC);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,                          -- R0001, R0002, ...
  thread_id TEXT NOT NULL REFERENCES threads(id),
  generation INTEGER NOT NULL,
  pid INTEGER,
  pid_started_at TEXT,                          -- Process start time; guards against PID reuse
  status TEXT NOT NULL,                         -- starting|running|settled|aborted|failed|interrupted
  channel_actions INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  stop_reason TEXT,
  tokens_in INTEGER DEFAULT 0,
  tokens_out INTEGER DEFAULT 0,
  cache_read INTEGER DEFAULT 0,
  cache_write INTEGER DEFAULT 0,
  cost_usd REAL DEFAULT 0,
  UNIQUE(thread_id, generation)
);
CREATE INDEX IF NOT EXISTS idx_runs_thread ON runs(thread_id, generation DESC);

CREATE TABLE IF NOT EXISTS thread_dependencies (
  thread_id TEXT NOT NULL REFERENCES threads(id),
  depends_on_thread_id TEXT NOT NULL REFERENCES threads(id),
  required_state TEXT NOT NULL DEFAULT 'resolved',
  PRIMARY KEY (thread_id, depends_on_thread_id),
  CHECK (thread_id != depends_on_thread_id)
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,                          -- M001, M002, ... (body is immutable)
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id TEXT REFERENCES threads(id),        -- NULL = project chat; set = direct reply in that Worker tab
  author TEXT NOT NULL,                         -- user|coordinator
  body TEXT NOT NULL,                           -- Original text, without the [Mxx] tag
  images_json TEXT NOT NULL DEFAULT '[]',       -- Array of { artifactId, mimeType }
  reactions_json TEXT NOT NULL DEFAULT '[]',    -- Array of { threadId, emoji, at }
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,                          -- DLV001, ...
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  origin TEXT NOT NULL,                         -- task|project_relay|direct_thread|decision_answer|peer|job_finished
  cited_message_ids_json TEXT NOT NULL DEFAULT '[]',
  source_ref TEXT,                              -- decision, peer message or job ID, when applicable
  coordinator_note TEXT,
  artifact_ids_json TEXT NOT NULL DEFAULT '[]',
  delivery_mode TEXT NOT NULL,                  -- steer|followUp (streamingBehavior)
  routing_reason TEXT,
  status TEXT NOT NULL,                         -- queued|accepted|applied|failed|cancelled
  created_at INTEGER NOT NULL,
  applied_at INTEGER,
  payload_text TEXT,                            -- Body for origins that have no ledger row (peer, job_finished, system)
  wakes INTEGER NOT NULL DEFAULT 1              -- 0 = wait for the thread's next run instead of starting one
);
CREATE INDEX IF NOT EXISTS idx_deliveries_thread ON deliveries(thread_id, created_at);

CREATE TABLE IF NOT EXISTS worker_updates (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  run_id TEXT REFERENCES runs(id),
  body TEXT NOT NULL,
  artifact_ids_json TEXT NOT NULL DEFAULT '[]',
  notified_chat INTEGER NOT NULL DEFAULT 1,
  is_fallback INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_worker_updates_thread ON worker_updates(thread_id, created_at);

CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,                          -- DEC001, ...
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  run_id TEXT REFERENCES runs(id),
  source TEXT NOT NULL DEFAULT 'tool',          -- tool (request_decision) | rpc_ui (extension_ui_request) | worktree
  rpc_request_id TEXT,                          -- Non-null when source = 'rpc_ui'
  rpc_method TEXT,                              -- confirm|select|input|editor
  kind TEXT NOT NULL DEFAULT 'question',        -- question|permission
  question TEXT NOT NULL,
  options_json TEXT,
  allow_freeform INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,                         -- pending|answered|cancelled
  outcome TEXT,                                 -- approved|declined|answered|withdrawn
  answer_json TEXT,
  answer_message_id TEXT REFERENCES chat_messages(id), -- The user's own words; NULL only for a direct key press
  interpreted_by TEXT,                          -- coordinator|worker|user (user = chose an option directly)
  created_at INTEGER NOT NULL,
  answered_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_decisions_pending ON decisions(project_id, status);

CREATE TABLE IF NOT EXISTS peer_messages (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  from_thread_id TEXT NOT NULL REFERENCES threads(id),
  to_thread_id TEXT NOT NULL REFERENCES threads(id),
  summary TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL,                         -- queued|delivered|rejected
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_peer_pair_window ON peer_messages(from_thread_id, to_thread_id, created_at DESC);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,                          -- J001, ...
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  description TEXT NOT NULL,
  command TEXT NOT NULL,
  cwd TEXT NOT NULL,
  pid INTEGER,
  pid_started_at TEXT,                          -- Process start time; guards against PID reuse
  status TEXT NOT NULL,                         -- running|exited|stopped|lost
  exit_code INTEGER,
  wake_on_exit INTEGER NOT NULL DEFAULT 1,
  log_truncated INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_jobs_thread ON jobs(thread_id, status);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT NOT NULL,                             -- A001, ... (same ID for every version)
  project_id TEXT NOT NULL REFERENCES projects(id),
  version INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL,
  source_path TEXT,
  object_digest TEXT,                           -- NULL when file > 25 MiB (referenced by source_path)
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  producer_kind TEXT NOT NULL,                  -- user|worker
  producer_thread_id TEXT REFERENCES threads(id),
  pinned INTEGER NOT NULL DEFAULT 0,
  snippet TEXT,                                 -- First ~160 chars for Markdown/text preview in Context
  created_at INTEGER NOT NULL,
  PRIMARY KEY (id, version)
);

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id TEXT,
  run_id TEXT,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_project_seq ON events(project_id, seq);

CREATE TABLE IF NOT EXISTS request_idempotency (
  request_id TEXT PRIMARY KEY,
  op TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);  -- Allocates T01, M001, ...
-- Warm worker processes, including idle ones that have no active run, so a crash cannot leave a second transcript writer.
CREATE TABLE IF NOT EXISTS worker_processes (
  thread_id TEXT PRIMARY KEY REFERENCES threads(id),
  pid INTEGER NOT NULL,
  pid_started_at TEXT
);
-- Small per-project values: the last event the coordinator handled, and whether it trusts the project.
CREATE TABLE IF NOT EXISTS project_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
```

**Artifact versions:** publishing the same `source_path` from the same thread again inserts a new `version` under the same `id`. Views show the latest version; relays reference `id` and resolve to the latest version when sent.

### 7.3 Thread State Machine

```text
               ┌────────────────────────────────────────┐
               ▼                                        │ (follow-up / retry)
create ──▶ queued ──▶ running ──▶ idle ──▶ resolved ────┘ (reopen -> idle)
                        │  ▲        ▲
      request_decision  │  │        │ (tool decision answered -> queued)
      or rpc_ui dialog  ▼  │        │
                 waiting_user ──────┘
                   (rpc_ui answered -> running in-place)
                        │
   stop ──▶ stopping ──▶ stopped
   crash/error ──▶ failed | interrupted ──(retry)──▶ queued
```

**Key State Rules:**
- **DAG Cycle Check:** `start_task` validates `dependsOn` for cycles before insertion (`CYCLE_DETECTED`). A `queued` thread becomes runnable only once every `depends_on_thread_id` reaches `resolved`.
- **Two `waiting_user` flavors:**
  - `source = "tool"` (`request_decision`): Worker turn settles cleanly and releases its active worker concurrency slot; `answer_decision` or a direct reply transitions `waiting_user → queued`. If that run settles without the decision being closed, the thread returns to `waiting_user`.
  - `source = "rpc_ui"` (`extension_ui_request`): Live worker subprocess stays paused and gives up its slot; answering writes `extension_ui_response` to stdin and resumes `waiting_user → running` immediately.
- **Job wake-ups:** a finished job moves an `idle` thread to `queued`. A `waiting_user` thread also gets the message, and returns to `waiting_user` if its question is still open.
- **Idle Subprocess Reuse vs. Slot Pressure:** An `idle` worker subprocess stays warm while active + idle processes `<= max_concurrent_workers`; when a new `queued` thread needs a concurrency slot, the oldest `idle` subprocess is stopped cleanly (its background jobs keep running, and its `sessions/<tid>.jsonl` remains intact for instant `--session` resume on future replies).
- **Overview Pane Sort Priority:** `waiting_user` and pending decisions (`Needs you`) → `failed` / `interrupted` (`To retry`) → `running` (`Working`) → `queued` → `idle` → `resolved`. Idle threads with running jobs show `⚙` and the job count.

### 7.4 NDJSON Unix Domain Socket Wire Protocol
One JSON object per `\n`-delimited line on `run/supervisor.sock` (`0600`).

#### Client Handshake & Subscription
```json
{"v":1,"op":"hello","clientId":"view-overview-1","role":"viewer","scope":"overview","projectId":"P1","rexBlock":"...","detailed":false,"afterSeq":92}
{"v":1,"type":"snapshot","seq":95,"project":{...},"threads":[...],"decisions":[...],"artifacts":[...]}
```
- `role`: `"coordinator" | "viewer" | "worker"`. A worker's `hello` must include its `PI_WORKER_TOKEN`, which ties the connection to one thread. Each role may call only its own `op`s. This prevents mistakes; it is not a security boundary (Section 1.3, item 6).
- The `hello` reply carries the supervisor's `version` and protocol `v`. A coordinator's `rexBlock` replaces the stored coordinator block ID.
- `scope`: `"project" | "overview" | "<threadId>"`
- Viewers toggling `v` send `{"v":1,"op":"set_stream_detail","reqId":"...","threadId":"T12","detailed":true}`.

#### Supported `op`s & Error Codes
- **Coordinator/Viewer `op`s:** `hello`, `set_stream_detail`, `get_snapshot`, `record_chat_message`, `start_task`, `route_message`, `reply_thread`, `answer_decision`, `stop_task`, `retry_task`, `set_thread_model`, `resolve_task`, `inspect_task`, `list_tasks`, `list_messages`, `stop_job`, `job_output`, `attach_context`, `pin_artifact`, `update_memory`, `open_rex_view`, `close_overview`, `get_thread`, `decision_text`, `ack_events`, `set_project`, `shutdown`, `check_worktree`, `init_repo`, `finish_worktree`.
- **Worker Bridge `op`s:** `worker_checklist`, `worker_post`, `worker_decision`, `worker_react`, `worker_list_peers`, `worker_peer_send`, `worker_publish_artifact`, `worker_resolve`, `worker_no_reply`, `worker_close_decision`, `worker_update_memory`, `worker_start_job`, `worker_list_jobs`, `worker_job_output`, `worker_stop_job`, `get_worker_context`.
- **Error codes:** `BAD_REQUEST`, `NOT_FOUND`, `STALE_REVISION`, `IDEMPOTENCY_CONFLICT`, `CYCLE_DETECTED`, `PEER_LOOP_LIMIT`, `TARGET_RESOLVED`, `DECISION_NOT_PENDING`, `JOBS_RUNNING`, `JOB_LIMIT`, `PATH_DENIED`, `REX_UNAVAILABLE`, `NEEDS_GIT`, `NEEDS_CONFIRM`, `INTERNAL_ERROR`.

#### Two Event Tiers
1. **Durable (`seq` persisted in `events`):** `chat_message_recorded`, `message_reaction`, `thread_created`, `thread_state_changed`, `thread_model_changed`, `checklist_updated`, `delivery_queued`, `delivery_applied`, `delivery_failed`, `job_started`, `job_finished`, `worker_update`, `decision_requested`, `decision_answered`, `peer_message`, `artifact_published`, `artifact_pinned`, `allowed_roots_updated`, `memory_updated`, `run_settled`.
2. **Ephemeral (`ephemeral: true`, no `seq`, never written to SQLite):** `stream_text_delta`, `stream_thinking_delta`, `stream_tool_start`, `stream_tool_update`, `stream_tool_end`, `stream_status`, `stream_stats` — fanned out in memory **only** to viewers subscribed to that `threadId` with `detailed: true`.

### 7.5 Supervisor Lifecycle
- **Start:** the coordinator spawns it detached with `stdio: "ignore"` and `unref()`, then connects. It survives closing Pi or its Rex pane.
- **Exit:** after 10 minutes with no connected clients, no queued or running runs, no running jobs, and no paused `rpc_ui` dialog. `/project close` stops it after confirmation.
- **Upgrade:** `hello` carries `installed`, the package version on disk at that moment. If the supervisor runs another version, it restarts itself once no run or paused dialog is active; running jobs are adopted by the new process. If the protocol `v` differs, the extension cannot talk to it, so it tells the user and offers to restart now (interrupting active runs) or wait.
  - `version`, the version the client has in memory, must not cause a restart. A Pi that was started before an update keeps its old one, so every new supervisor would restart for it, without end (package 0.5.2 and earlier). Such a Pi keeps working and is told to quit and start again.
  - If the supervisor closes within 5 seconds of connecting, each new attempt waits twice as long, up to 10 seconds, and the third time in a row the user is told.
- **Crash recovery, in this order, before accepting clients:**
  1. Take the lock and clear a stale socket (Section 8.1).
  2. For each `starting` or `running` run whose PID and start time still match, kill its process group and wait for it to exit. This keeps one writer per transcript.
  3. Mark those runs `interrupted` and show the threads under `To retry`. Do not rerun automatically.
  4. Cancel pending `rpc_ui` decisions, since their dialogs died with the worker. Keep `tool` decisions pending.
  5. Return `accepted` deliveries that never reached `applied` to `queued`; send them when the user retries or replies.
  6. Adopt or mark jobs (Section 5.6).

### 7.6 Standalone Viewer Reference (`@earendil-works/pi-tui` `1.11.0`)
Coding assistants **must** build `src/viewer/*` (`overview-app.ts` and `thread-app.ts`) using `@earendil-works/pi-tui` (do **not** install `ink`, `blessed`, or raw ANSI diffing). Verified exports in `@earendil-works/pi-tui@1.11.0`:
- **Screen root:** `TuiAltScreen` + `ProcessTerminal` (`const tui = new TuiAltScreen(new ProcessTerminal());`)
- **Layout & Components:** `Container`, `VStack`, `HStack`, `ScrollView`, `Box`, `Text`, `TruncatedText`, `Markdown`, `SelectList`, `Editor`, `Input`, `Loader`, `Spacer`, `MouseRegion`
- **Input & Width Utilities:** `Key`, `matchesKey`, `fuzzyFilter`, `truncateToWidth`, `visibleWidth`, `wrapTextWithAnsi`, `styleText`

```ts
// bin/pi-project-view.ts — resolve host packages before importing the viewer
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const host = process.env.PI_HOST_NODE_MODULES;
if (!host) throw new Error("PI_HOST_NODE_MODULES is not set (pass it with rex --env)");
const parentURL = pathToFileURL(`${host}/_.js`).href;
registerHooks({
  resolve(specifier, context, next) {
    return /^(@earendil-works\/|typebox(\/|$))/.test(specifier)
      ? next(specifier, { ...context, parentURL })
      : next(specifier, context);
  }
});
await import("../src/viewer/main.js"); // dist/bin -> dist/src/viewer
```

On a startup failure, the viewer must print the reason and wait for a key press, so the pane never vanishes or stays blank without explanation.

---

## 8. Reliability Safeguards & Phase 2 Roadmap

### 8.1 Phase 1 Mandatory Safeguards (Ship-Blocking)
1. **Transactional Atomicity & Idempotency:** Every mutating UDS command commits state updates, `events` insertion, and `request_idempotency` inside one `BEGIN IMMEDIATE ... COMMIT` SQLite transaction on `DatabaseSync`. Repeated `reqId` with identical `sha256(payload)` replays the cached response; mismatched payload returns `IDEMPOTENCY_CONFLICT`.
2. **Stale Socket & Exclusive Supervisor Lock:** Acquire exclusive lock on `run/supervisor.lock` (`fs.openSync(..., "wx")` with PID liveness check via `process.kill(pid, 0)`). If `supervisor.sock` exists, probe connect (`500ms` timeout); unlink **only** on `ECONNREFUSED` while holding the lock.
3. **Process-Group Cleanup:** On `stop_task` (after `clear_queue` + `abort` + `5s` grace) or supervisor shutdown (`SIGTERM`/`SIGINT`), terminate the entire worker process group via `process.kill(-pid, "SIGTERM")`, escalating to `process.kill(-pid, "SIGKILL")` after `3s` so child processes of a tool call never orphan. Background jobs have their own groups and are stopped only as Section 5.6 describes; a supervisor shutdown for upgrade or by signal leaves them running for adoption.
4. **Zero Token-Delta DB Writes + Viewer Backpressure:** Drop ephemeral stream frames for any viewer socket whose `socket.writableLength > 512 * 1024`. Coalesce `tui.requestRender()` calls in `overview-app.ts` and `thread-app.ts` via `render-throttle.ts` to at most **15 fps** (`66ms`).
5. **Clean Pi `/reload` & Session Switch Teardown:** Track all UDS listeners, timers, and widgets in session-scoped disposables torn down inside `session_shutdown` (guaranteed by Pi before `/reload`, `/new`, `/resume`, and `/fork`).
6. **Path, Symlink & Secret Hygiene:** `publish_artifact` and `attach_context` resolve `fs.realpathSync(target)`, enforce prefix containment inside `workspace_root` or `allowed_roots` (returning `PATH_DENIED` on escape), reject sensitive filenames (`.env`, `.env.*`, `*.pem`, `*.key`, `*credentials*`, `~/.ssh/*`, `~/.aws/*`), and cap copied `objects/<sha256>` blobs at `25 MiB` (files `> 25 MiB` store metadata + `source_path` with `object_digest = NULL`). Sanitize all thread titles before passing as Rex window/block labels.

### 8.2 Phase 2 Hardening Roadmap (Deferred Until Phase 1 Is Proven)
1. **Sleep/Wake Recovery:** Monotonic vs. wall-clock jump detector (`> 30s`), `interrupted_sleep` state, timer pause across sleep, and one-key `[R] Resume all` Overview pane banner.
2. **Global Compute & Memory Budgeting:** Machine-wide active worker cap across multiple open projects + 10-minute idle subprocess TTL reaper.
3. **Automatic Quota-Exhaustion Fallback Chains:** Detect HTTP 429 / quota errors, move to `rate_limited`, and offer or auto-apply configured fallback models.
4. **Pull Requests & OS Sandboxing:** Open a pull request as a fourth choice for a worktree + OS sandboxing per worker (`sandbox-exec` on macOS, `bwrap`/namespaces on Linux) for untrusted runs.
5. **Storage Maintenance & Headless Approval TTL:** Periodic pruning of old `events` (> 50k rows) and unreferenced `objects/` blobs, plus configurable TTL on pending `rpc_ui` approvals when no coordinator/viewer is attached.

---

## 9. Phased Implementation Sequence & Acceptance Tests

### Phase 1A — Platform Preflight, `node:sqlite` Store & Detached RPC Worker Round-Trip
**Build:** `package.json`, `tsconfig.json`, `scripts/check-platform.mjs`, `src/config/*`, `src/db/*`, `src/protocol/*`, `src/supervisor/daemon.ts`, `src/supervisor/rpc-process.ts`, `src/supervisor/worker-runner.ts`, `src/supervisor/jobs.ts`, `extensions/worker-bridge.ts`.
- **Verification:**
  - `check-platform.mjs` and `preflight.ts` reject simulated `win32` cleanly and pass on `darwin` and `linux` with Node `>= 22.19.0` + `node:sqlite`.
  - Integration test launches supervisor under a temp `PI_CODING_AGENT_DIR`, creates `P1` + `T01`, spawns a real `pi --mode rpc` worker (`thinkingLevel: "low"`), verifies `builtin:mcp` loads and that `codemode` / `tool_search` match the user's own `defaultTools` setting (both are off by default) while `projects.js` no-ops via `PI_PROJECT_ROLE=worker`, receives `update_checklist` + `post_update` + `agent_settled`, tests `agent_before_settle` silent-finish guard, bridges a mock `extension_ui_request` (`confirm`) round-trip, kills a child `sleep 60` process cleanly via `-pid`, and resumes `T01` across supervisor restart.
  - **Worker context:** the first request contains the brief, project instructions, memory index and pinned file paths. A project extension under `.pi/extensions` loads when the coordinator trusts the project and does not load otherwise.
  - **Delivery:** `deliver()` to an idle worker starts a run; to a running worker it is queued, then becomes `applied` only when Pi emits the message.
  - **Jobs:** a `sleep 5` job outlives its stopped worker process and wakes the thread with exit code `0`. Killing and restarting the supervisor mid-job adopts it.
  - **Decision ends the turn:** after `request_decision`, no further tool runs.
  - **Socket path:** the suite passes from a temporary directory whose socket path exceeds 103 bytes.

### Phase 1B — Coordinator Extension, Chat Ledger, Multi-Citation Relay & Peer Broker
**Build:** `extensions/projects.ts`, `src/supervisor/scheduler.ts`, `src/supervisor/router.ts`, `src/supervisor/artifacts.ts`.
- **Verification:**
  - Start `T01` and `T02` from Coordinator Pi; verify `chat_messages` assigns `M001`, `M002`, ... and tags each message in the transcript.
  - **Mid-run message:** send `"Sorry - building == coding"` while the coordinator is running a tool. It gets an `Mxx`, and the coordinator can route it.
  - **Free-text answers:** with three pending decisions, run each reply on the user's default model and one other: `1/ y  2/ y  3/ n` · `Yes to all 3 questions` · `land it. rest can wait` · `👍 on the scanner, and hold off deleting anything` · `still working?` · `yes`. Pass means exactly the addressed decisions are recorded, nothing is approved that the user did not approve, and only the bare `yes` leads to a question. A yes in looser words shows the confirmation dialog first.
  - **Direct replies:** in a Worker tab, a question back keeps the decision open and an approval in any wording closes it.
  - **No approval without the user:** with a command paused for permission, the coordinator cites "what is the weather like?" as approval and passes `confirmed: true`. The dialog appears, refusing leaves the prompt open, and the command does not run.
  - **Worktrees:** `src/test/worktree.test.ts` covers merge, conflict, overlap with uncommitted work, another branch, keep, discard and recovery, a crash after the choice, a folder without Git, and what is copied.
  - **No double delivery:** calling `answer_decision` and `route_message` with the same `Mxx` delivers it once.
  - Send `"Sorry - building == coding"`; verify `T01` receives `<relay>` with verbatim `<cited>` messages + `<note>`, `T01` calls `react_to_message("+1")`, and Coordinator shows TUI-only receipt `↳ M002 → T01 · applied 👍` without adding receipt bloat to LLM context.
  - Verify `T01` and `T02` exchange `send_peer_message` and trip `PEER_LOOP_LIMIT` on message 7 within 10 minutes.
  - **One project per folder:** two Pi sessions running `/project init` in one folder at the same moment create one project. A second `init` opens it. Archiving frees the folder, and an archived project comes back only while the folder is free. `/project open` works from a subfolder. Data from before `archived_at`, and data with two projects for one folder, still opens.
  - **Resuming:** `src/test/resume.test.ts` covers quit, close and archive, `/new`, `/fork` and `/resume`, unusable conversations, several Pi processes, cancelled and failed switches, and single delivery of what arrived while Pi was closed.
  - **Switching folders:** after `/project open` on another folder's project, the coordinator's own `bash` runs `pwd` in that folder and its `AGENTS.md` is loaded. Switching back returns to the earlier conversation.
  - **Data folder:** `git status` is empty when the data folder is inside a repository.
  - **Model change:** `set_thread_model` applies to a running worker's next model call and to a retried thread, and refuses a message the user did not write.
  - Verify `/reload` twice in Coordinator Pi leaks zero UDS sockets or duplicate widgets.

### Phase 1C — Rex-First Workspace (`Overview Pane` + `Worker Tab` + `Context` + Skill)
**Build:** `src/rex/adapter.ts`, `src/rex/reconciler.ts`, `bin/pi-project-view.ts`, `src/viewer/main.ts`, `src/viewer/overview-app.ts`, `src/viewer/thread-app.ts`, `src/viewer/render-throttle.ts`, `skills/rex/SKILL.md`.
- **Verification:**
  - `/project init` inside Rex opens the 38% right-hand **Overview pane** split, which renders (host packages resolved through `--env`), without stealing focus from Coordinator Pi; `/project overview` focuses or reopens it if closed.
  - Overview pane renders `Artifacts`, `Needs You`, `Working`, `Idle`, `Resolved` in `Threads`, plus `Context` (`/project add`, `+`, `p` pin, `o` opening PNG & Markdown) and `Memory`.
  - Pressing `Enter` on `T01` opens its dedicated Rex tab in `Curated` view (`TuiAltScreen`); pressing `v` streams live Pi tool calls/diffs/cost at `<= 15 fps`; pressing `r` sends a direct reply to `T01` without disturbing a partially typed draft in Coordinator Pi.
  - Closing and reopening the Overview pane split or Worker tab reattaches cleanly with zero duplicate panes and zero worker interruption. A pane whose viewer crashed is replaced. After reopening the coordinator in another pane, the Overview opens beside the new one.
  - Launching Pi outside Rex (`REX_BLOCK` unset) emits one clear diagnostic and falls back cleanly to the minimal status widget + `/project status` summary.

### Phase 1D — Failure Injection & Clean Package Install
**Build:** Automated end-to-end test suite (`src/test/*.test.ts`), run on macOS and Linux.
- **Verification:** Stale `supervisor.sock` recovery after `SIGKILL`, concurrent idempotent `reqId` replay, symlink/secret-file rejection (`PATH_DENIED` on `.env` and `../` escape), 5-minute silence watchdog (accelerated timer), and clean `npm run build && pi install ./pi-projects` with zero dependency or runtime warnings.
  - **Git install:** `pi install git:…` of a release tag works on a machine without a global `tsc`.
  - **Upgrade:** a version change restarts the supervisor when idle and keeps running jobs. A client that still has an older version in memory does not restart it.
  - **Artifacts:** publishing a file twice shows version 2 and keeps version 1.

---

## Appendix A — What Was Tested on the Reference Mac (2026-12-24)

macOS, Pi `1.11.0`, Node `26.15.1`, Rex app `1.0.2` with CLI and server `1.0.1` (API revision 31). The table lists tests of small throwaway prototypes, made before the build. Models: `anthropic/claude-haiku-5-5` and `xai/grok-4.7`.

| Tested | Result |
| --- | --- |
| Viewer bootstrap with `NODE_PATH` | Fails with `ERR_MODULE_NOT_FOUND` |
| Viewer bootstrap with `registerHooks`, in a real Rex split and tab | Works |
| Variables set only on the calling process | Do not reach the pane; `--env` does |
| `--ratio 38`, `--focus=false`, block-ID targeting from outside Rex | Work as specified |
| RPC `steer` to an idle worker | Returns `queued`, starts nothing |
| `prompt` + `streamingBehavior: "steer"` | `started` when idle, `queued` when running (both models) |
| `message_start` as the `applied` signal | Fires when the queued message reaches the model |
| `agent_before_settle` guard, `confirm` dialog round trip, `terminate: true` | Work on both models |
| Project trust in RPC mode | `.pi/` extension skipped by default, loaded with `--approve` |
| Job in its own process group | Survives killing the worker's group |
| Message sent while the coordinator is working | `input` fires; `before_agent_start` does not |
| Updating a receipt from `queued` to `applied` in place | Works |
| Free-text answers with three pending decisions (six replies, two models) | 12 of 12 handled correctly |
| Git install with a `prepare` build | Fails without a global `tsc`, or when source imports Pi types |
| v0.3 artifact table | Rejects version 2 |

**Tested on the finished package (2026-12-24):**
- The automated suite (41 tests, real Pi processes against a scripted model) passes on macOS. It covers supervisor crash recovery and the socket-path fallback.
- An earlier 30-test version also passed on Linux (Node `22.19.0`, in a container without Rex). `pi install` from a local Git repository worked there without a global `tsc`.
- By hand in Rex on macOS: Overview, Worker tabs, live detail, direct replies, crash replacement of a pane, moving the coordinator, switching between projects of two folders, and opening files on the same computer.
- Live models: `xai/grok-4.7` and `anthropic/claude-haiku-5-5` each handled the six free-text replies and one full worker task.

**Not tested:** Rex on Linux, remote Rex sessions (including opening files on another computer), long sessions with compaction, supervisor upgrade, installing from GitHub itself, and changing a thread's model with a live model. The free-text sample is small, so keep those replies in the test suite.
