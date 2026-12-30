# Pi Projects

> **Beta.** Threads run as you, without a sandbox, and can change files and run commands. Pi does not ask before each action unless you add an extension that does. See [Permission prompts](#permission-prompts).

Run several Pi agents from one conversation. You talk to a coordinator; it starts worker threads, passes your messages on word for word, and brings back reports and questions. In [Rex](https://www.superlogical.com/rex), an Overview pane and a tab per thread show the work as it happens.

![The Overview and a thread's tab](https://raw.githubusercontent.com/buildstacks-dev/pi-projects/main/docs/screenshot.png)
*Demo data: the Overview on the left, a thread's tab on the right.*

Needs macOS or Linux, Pi 1.11 or later, Node 22.19 or later, and [Rex](https://www.superlogical.com/rex). On Linux, everything except Rex itself has been tested.

## Install

```bash
pi install git:github.com/buildstacks-dev/pi-projects
```

Quit Pi and start it again. To try it once without installing, and with project data kept apart from your normal Pi folder:

```bash
PI_PROJECTS_ROOT=/tmp/pi-projects-try pi -e git:github.com/buildstacks-dev/pi-projects
```

Then type `/project init` and say what you want done. `/project help` lists every command.

Rex is required: `/project init` and `/project open` only run when Rex is installed, running, and Pi was started inside a Rex pane. Without Rex they explain what is needed and leave the project and its data untouched.

## One project per folder

A folder has one project, and threads run several pieces of work side by side in it.

- `/project init` starts this folder's project, or opens it if there is one. New projects do not copy the coordinator's model: threads use Pi's default model until you choose a project default with `/project model`.
- `/project open` opens this folder's project, or the nearest one above it. Add a name or ID to open another; Pi moves to that project's folder. The coordinator goes on in the project's last conversation, also after `/project close`, `/project stop` or `/project archive`.
- `/project list` shows every project with its ID and folder.
- `/project close` leaves the project. Threads, queued work and background jobs go on, and a thread that needs you waits. `/project open` then shows what happened.
- `/project stop` ends the work: it lists the threads and jobs it will end, asks, and then stops them and the project's supervisor. If other work started while you were asked, it asks again. To stop a closed project, open it first.
- `/project archive` stops the project and sets it aside, without deleting anything, so the folder can start a new one.

### Going on where you left off

After you quit Pi, start `pi` in the folder and type `/project open`: the last conversation is back, on screen and in the coordinator's context.

- For a fresh start, type `/new` while the project is open. The empty conversation keeps the project, and later opens resume that one.
- `/compact` and `/tree` work as usual. `/resume` to an earlier conversation of the project takes the project back there; `/resume` to any other one leaves the project.
- If you had already been talking before `/project open`, that conversation stays saved, and `/resume` goes back to it.
- If the last conversation is missing, unreadable, from another folder or still open in another Pi, you are told why, and the project opens in the current conversation or a new one. Two Pi processes never share one. When you take a project over from another Pi, that one leaves the project and says so.

## The panes

The Overview lists what needs you first, then threads to retry, working, queued and idle ones, recent files and resolved threads. The bottom line shows the main keys for what is selected; `?` shows all of them, what the marks mean and the project's default model. `Esc` goes back. `q` closes the current pane without stopping the thread.

In a thread's tab, select text with the mouse to copy it, then press `c` to comment on it. `Enter` in the comment box adds the quoted lines and your comment to that thread's reply draft and goes back to the thread, so you can comment on as many passages as you like. The bottom line shows how many comments are waiting. Press `r` to open the reply box with the whole draft in the order you added them, edit or delete anything, and press `Enter` once to send it all; nothing is sent before that. `Esc` in the comment box changes nothing.

In project chat, select text with the mouse and press `Ctrl+\` to comment on it. Look just above Pi's input box for the shortcut (in a narrow window, select text first). Plain `c` types a letter there. `Enter` in the comment box adds the quoted lines (`> `) and your comment to the end of Pi's input box, keeping what is already there, and sends nothing. Repeat for as many passages as you like, then press `Enter` in Pi's input box to send them together; `Esc` in the comment box changes nothing. It works while the coordinator is answering, uses the same quote format as a thread tab, and replaces no Pi shortcut. Without a selection it says `Select text first`. It needs Pi's fullscreen mode and a readable local clipboard, so over SSH or without a display it says so in one line; without an open project it does nothing.

The panes use the colors of the theme Pi is showing, and follow it while they are open: a change in `/settings`, a light/dark switch, or an edit to your active custom theme. If Pi's colors are not available, the panes use your terminal's own.

## Project progress at a glance

The coordinator can keep a short top-level list (pending, in progress, done) for the project with `update_progress`. It appears at the top of the Overview pane, separate from each thread's own checklist, and an item can name the thread it belongs to. It is saved with the project, so it survives reloads and restarts, and the block is hidden when there are no items. In narrow or short panes its text wraps and it shows only as many lines as fit while leaving room for the thread list.

## Manage a thread

Press `a` in Overview or a thread tab to answer a question. **Ignore** dismisses just that question without granting permission or changing a worktree. `Esc` leaves it open. **Needs you** clears when the last answer is recorded. For a follow-up that should leave the question open, use `r` instead.

| Action | Chat | Overview | Thread tab |
| --- | --- | --- | --- |
| Resolve a resting thread | `/resolve T12` | `D`, then confirm | `D`, then confirm |
| Reopen without starting work | `/reopen T12` | `R` | `R` |
| Stop a run | `/stop-task T12` | `x` | `s` |
| Retry after a stop, failure or interruption | `/retry T12` | `R` | `R` |

Select the thread first in Overview. Stopping leaves background jobs running unless you use `/stop-task T12 --jobs`. Before resolving, answer open questions and wait for runs and jobs to finish or stop them. Resolving keeps committed work in the thread's worktree and lets dependent threads start. It doesn't merge those commits into the shared folder.

The coordinator sees your resolve and reopen actions in chat on its next turn. Neither action starts a model turn. An idle thread can have delivered a report without being resolved.

Report and question cards are shown in chat only, so they do not stay in the coordinator's model context. Its state carries the pending questions and the start of each open thread's latest report; `inspect_task` gives the full report. Failures and answers typed in a thread's tab still wake the coordinator directly with what it needs.

When threads finish with a report and become idle, or resolve themselves, the coordinator is woken in one batched turn. It owns the loop: it checks finished threads, resolves complete ones, routes follow-up work, or tells you what is still blocking a thread. A thread that is waiting on another thread, such as a review round, stays open until that work is done.

## Project memory

The coordinator and threads save lasting decisions, constraints and hard-to-find facts as notes. The Memory view in Overview lists them. Models get the list of titles and read a note when it is relevant. Branches, versions, PRs and thread status do not belong in notes; agents are told to get those from Git and the project's state, and to check the affected notes when a thread is resolved.

An outdated note is retired with `retire_memory`. It leaves the list and Overview, and its contents stay in `memory/retired/<slug>.<time>.md` in the project's data folder, even if the name is used again. To bring a note back, ask the coordinator to read that file and save it with `update_memory`.

Changes to the note list and project state reach the model as short updates where they happened in the conversation. The start of each request stays the same until a new conversation, a compaction or a change of project, so the provider can reuse its prompt cache. Reuse is possible, not guaranteed: the provider decides, and other extensions, tool changes or a model switch can still change the prompt.

## Separate work with worktrees

Threads share the project's files. To give one its own copy, ask for it ("do this in a worktree") or use `/newtask --worktree <brief>`. When the thread resolves, its committed branch and folder stay in place without a question. The completion report shows the branch and path. Use `/worktree T03` later to merge, keep or discard it. Nothing is merged or discarded without your choice, and nothing is pushed. A failed merge can still ask for your attention.

- It starts from your last commit. If you have uncommitted changes, you are told which files it will not see.
- `.env` files are copied, and so are ignored files you list in a `.worktreeinclude` file. `node_modules` is copied where the disk can do that without using space, as on a Mac. The thread installs whatever else it needs.
- If the folder is not a Git repository, you are asked before one is made.

## Use a private scratch folder without Git

Ask the coordinator to start a thread in a private scratch folder, or give it the path to an existing one. Use `mktemp -d` to create a folder directly under the system temporary directory or `/tmp`. It must belong to you and have no group or other permissions. The coordinator calls `start_task` with `scratch: true` and the absolute `cwd`. Confirm the resolved path once for that thread. Projects does not copy or remove files, add the folder to other threads' roots, or grant Pi project trust.

For a thread already working in the wrong folder, stop it first (`/stop-task T05 --jobs`), then ask for a replacement in the existing scratch folder with the same brief and model. `/retry` retains the original working directory. A shell `cd` does not change Pi's directory either. Normal edits in the scratch folder no longer cross the `outsideCwd` boundary; other permission checks still apply. This is not a sandbox. Use `/project add <folder>` only if you intend to link a folder for the entire project.

## How it fits together

- `extensions/projects.ts` runs in your Pi conversation: commands, tools, message IDs, receipts and reports.
- `src/supervisor/` is one background process per project. It owns the SQLite database, worker processes and background jobs, and keeps going when you close Pi.
- `extensions/worker-bridge.ts` runs inside Pi workers (`pi --mode rpc`) and gives them their tools.
- `src/viewer/` draws the Overview pane and thread tabs. `src/rex/` opens them.

Project data is in `~/.pi/agent/projects/<project-id>/`. The plugin's own log is `run/supervisor.log` in that folder.

## Update the plugin

Update the plugin's files at any time, also while threads run. You do not have to close or stop the project.

1. The project's supervisor notices the changed code, also when the version number is the same. Turns that run may finish. New turns and messages wait in the queue, and background jobs keep running.
2. When the last turn has ended, the new supervisor takes over and the queued work continues. This also happens while no Pi is open.
3. Pi itself keeps the old code until you quit it and start it again. Then use `/project open`, which goes back to the project's conversation.

If a turn is long, or waits for your permission, the restart waits too. Pi and the panes show which threads it waits for. `/project restart` interrupts them after asking you; run them again with `/retry`. Before it makes way, the running supervisor checks that the updated code loads. If it does not, the old one stays, tells you why, and keeps the queue until the files are fixed. If the code loads but then fails to start, no supervisor runs: the queue is kept, the reason is in `run/supervisor.log`, and Pi shows it and keeps trying while the project is open.

A supervisor started before this feature existed cannot notice an update. After the update, quit Pi, start it again and use `/project open`: Pi then asks the old supervisor to restart as soon as no turn is running. Leave Pi open until it has.

## Check memory use

```bash
ps -axo pid,rss,etime,command | grep "[p]i-project-"
```

This lists the supervisor (one per open project) and the panes (one each), with memory in KB and how long they have run. A supervisor ends with `/project stop`, or by itself 10 minutes after Pi and the panes are gone, unless a thread or job is running or queued. Closing the project or quitting Pi closes the panes without stopping the supervisor. Each Pi worker has its own `pi` process.

## Read the logs

In the Overview or a thread's tab, press `l` to open that thread's log as readable Markdown, or `L` to open a folder with all of the project's logs. The first time, you choose the editor, such as Zed or VS Code. `E` changes it. A log is a copy, so press the key again to update it. It holds everything the thread saw, so check it before you share it.

Enter on a thread in the Overview goes to its tab. This needs Remote Control turned on in Rex's settings.

To keep the data elsewhere, set `PI_PROJECTS_ROOT`. The folder has its own `.gitignore`, so it stays out of Git even inside a repository.

## Good to know

- Workers run as you, without a sandbox. The approval rules guide honest agents; they do not contain a malicious one.
- `/project close` and quitting Pi close the project's Overview and thread panes, but the supervisor, threads and background jobs keep running; `/project open` brings the panes back. `/project stop` ends them.
- If the Mac sleeps mid-run, the thread is marked interrupted. Use `/retry T01`.
- Threads share the project folder and can change the same files, unless you ask for a worktree.
- Threads that do not name a model use the project's default. `/project model` shows it and opens a picker, `/project model <provider/id>` sets it, and `/project model default` resets it to Pi's default for threads that inherit it, including on their next run and in restored sessions. Setting an outside agent as the default shows the same limits notice first. `/project status` and the `?` help in the Overview show the project default. A thread started with `/newtask --model <provider/id>` (or changed with `set_thread_model` or `/retry T01 --model <provider/id>`) keeps its own model, and its tab header and start receipt show the model that will run. If a thread's model is no longer available, use `/retry T01 --model <provider/id>`.
- For new threads the coordinator may pick a model and thinking level to fit the work, choosing only from the available models in its state; a specific model or effort you ask for takes priority. It records a one-line reason, shown in the start receipt, its state and the thread header, and leaves the project defaults in place when they fit. If it is unsure about the model or effort, it may ask you; without a reply in about 10 seconds it starts with its proposal anyway, but cancelling the prompt does not start the thread. You can always override the model or effort afterwards: ask in chat (`set_thread_model`), type `/model <provider/id> [thinking level]` or `/model default` in the reply box (`r`) of a thread's tab or Overview, or use `/retry T01 --model <provider/id>` or `/newtask --model <provider/id>`. The `/model` command in the reply box changes the thread directly and is never sent to the worker. That ask-and-proceed timeout applies only to model or effort choice, never to permissions, approvals or pending questions.
- An approval counts when you press a key for it or plainly say it, such as "yes" when only one question is open or "yes T03". A plain yes picks a one-off or simple allow option; name a wider or persistent option to choose it. Negations, mixed replies and looser wording are asked to confirm.
- After a sudden shutdown, open Pi in the same folder and type `/project open`, then `/retry` for each interrupted thread.
- Pi Projects requires Rex. A saved project session started outside Rex declines to reopen the project, prints the same install/start/pane steps, and leaves existing project data untouched.

## Permission prompts

Pi asks before running things only if an extension makes it ask. Pi worker threads load the same extensions as your Pi.

- An extension's question pauses its thread and shows in the thread's tab, the Overview pane and your chat. Other threads keep running.
- Some extensions draw their own screen. A thread cannot show that, so the step is stopped and you are told.
- One thread at a time uses the screen or a browser, even across projects. The others wait. This is recognised by the tool's or package's name, and does not cover your main Pi chat.
- macOS asks for its own permissions separately, in its own window.
- **To work without constant prompts,** use an auto-mode extension, which lets a small model allow or block risky actions instead of asking you. [`@czottmann/pi-automode`](https://github.com/czottmann/pi-automode) 1.18.0 was tested in threads. Give it a fixed, fast classifier model, and add the Projects tools to its `permissions.allow` list, but not `start_job`, which runs shell commands. An extension that asks about every edit outside the folder will pause threads that work across repositories.

## Threads on outside agents such as AGY

With [pi-agy](https://github.com/buildstacks-dev/pi-agy) installed, a thread can use Google's Antigravity CLI: name a model such as `agy/cli`. Models behind an ACP provider (their API ends in `-acp`) are complete outside agents rather than plain models. AGY runs its own tools, so it cannot use the project tools: it cannot post progress updates, message other threads or resolve itself, and Pi's permission extensions do not cover it. In its Auto mode it can change files outside the project without asking. It gets the task and your messages, and reads `AGENTS.md` itself, but not the project's instructions, memory or worktree notes, which Projects sends through Pi's system prompt.

Before a thread or the project default uses such a model, Pi Projects shows its limits and asks you to continue or cancel. Cancel changes nothing: no thread is started and an existing thread keeps its model. Without a screen to ask on, the action is refused with the same explanation. The notice appears once per thread; after you continue, that thread is not asked again. The coordinator is told not to choose an outside agent unless you ask for it by name, and to relay messages for it without expecting progress updates. A thread's tab says that live progress is not available, and existing threads on such models keep working after an update.

Outside agents stay allowed for one-off tasks when you know these limits. Projects does not give them the project tools or limit what they can do on the computer.

## Develop

See [DEVELOPMENT.md](DEVELOPMENT.md) for setup, tests and debugging. Coding agents start with [AGENTS.md](AGENTS.md).

MIT licensed. See the [changelog](CHANGELOG.md).
