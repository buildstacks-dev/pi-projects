# Pi Projects

Run several Pi agents from one conversation. You talk to a coordinator; it starts worker threads, passes your messages on word for word, and brings back reports and questions. In [Rex](https://www.superlogical.com/rex), an Overview pane and a tab per thread show the work as it happens.

Needs macOS or Linux, Pi 1.11, and Node 22.19 or later. Rex is optional but recommended. On Linux, everything except Rex itself has been tested.

## Try it

```bash
npm install
npm run build
npm test
```

Load it for one Pi session, with project data kept apart from your normal Pi folder:

```bash
PI_PROJECTS_ROOT=/tmp/pi-projects-try pi -e ./dist/extensions/projects.js
```

Or install it into Pi:

```bash
pi install /path/to/pi-projects-plugin
```

Pi then loads it from that folder every time. After an update, quit Pi and start it again.

Then type `/project init` and say what you want done. `/project help` lists every command.

## One project per folder

A folder has one project, and threads run several pieces of work side by side in it.

- `/project init` starts this folder's project, or opens it if there is one.
- `/project open` opens this folder's project, or the nearest one above it. Add a name or ID to open another; Pi moves to that project's folder.
- `/project list` shows every project with its ID and folder.
- `/project archive` sets the project aside, without deleting anything, so the folder can start a new one.

## Separate work with worktrees

Threads share the project's files. To give one its own copy, ask for it ("do this in a worktree") or use `/newtask --worktree <brief>`. The thread works on its own branch, and at the end you choose to merge, keep or discard it. `/worktree T03` asks again at any time. Nothing is merged without your yes, and nothing is pushed.

- It starts from your last commit. If you have uncommitted changes, you are told which files it will not see.
- `.env` files are copied, and so are ignored files you list in a `.worktreeinclude` file. `node_modules` is copied where the disk can do that without using space, as on a Mac. The thread installs whatever else it needs.
- If the folder is not a Git repository, you are asked before one is made.

## Use a private scratch folder without Git

Ask the coordinator to start a thread in a private scratch folder, or give it the path to an existing one. Use `mktemp -d` to create a folder directly under the system temporary directory or `/tmp`. It must belong to you and have no group or other permissions. The coordinator calls `start_task` with `scratch: true` and the absolute `cwd`. Confirm the resolved path once for that thread. Projects does not copy or remove files, add the folder to other threads' roots, or grant Pi project trust.

For a thread already working in the wrong folder, stop it first (`/stop-task T05 --jobs`), then ask for a replacement in the existing scratch folder with the same brief and model. `/retry` retains the original working directory. A shell `cd` does not change Pi's directory either. Normal edits in the scratch folder no longer cross the `outsideCwd` boundary; other permission checks still apply. This is not a sandbox. Use `/project add <folder>` only if you intend to link a folder for the entire project.

## Run a thread on AGY

A thread can run on AGY, the Antigravity command-line agent, instead of Pi. AGY brings its own tools and sign-in. Pi stays the coordinator, and AGY does not appear in Pi's model list. You need an installed `agy` that you have signed in to; Projects never downloads it.

1. Type `/project agy setup`. It finds `agy` on your `PATH`, shows the full path and asks you to confirm it. To choose another file, add its path. Then you choose when AGY must ask you (see below), and confirm one addition to AGY's own hooks file. This starts nothing.
2. Type `/project agy models`. It starts `agy` for a moment, saves the models it offers and ends it. It sends no prompt. Nothing refreshes the list for you, so run it again after an AGY update.
3. Start a thread: `/newtask --agy <brief>` lets you pick a model. Or say "use AGY for this" in chat.

`/project agy` shows the setup and the models. `/project agy default` makes an AGY model the default for new threads in this project, and `/project agy default off` goes back to the Pi model. Existing threads keep their model.

### When AGY asks you

By itself, AGY changes files in its folder without asking, even in its `default` mode. So setup makes you choose. There is no default.

| | Project edits allowed | Ask before every edit and command |
|---|---|---|
| Change files in the thread's folder | Not asked | Asked |
| Change `.git`, `.agents`, `.agent` or `.gemini` in that folder | Asked | Asked |
| Change files elsewhere, including the main checkout | Asked | Asked |
| Commands in a worktree, when every effect stays in that folder (a local npm or uv install included) | Not asked | Asked |
| Commands with no worktree, or whose effect cannot be shown to stay there: git push, home, hooks, installs that leave the folder | Asked | Asked |
| MCP tools, subagents, images, timers, unknown tools | Asked | Asked |
| AGY's own plans and notes in `~/.gemini/antigravity-cli/brain` | Not asked | Asked |
| Read and search files, search the web, read web pages | AGY's own rules | AGY's own rules |

- **How it asks.** Both choices add one entry, `pi-projects-permissions`, to `~/.gemini/config/hooks.json`. AGY runs it before each action and does not start that action until the entry returns. An action that must be asked waits for your answer; refusing it blocks it, so it is not run first. The entry does nothing in agy sessions that Projects did not start. You see the exact text first, your other hooks stay, and `/project agy remove` takes it out.
- **If the entry is missing, changed or not working,** AGY does not start.
- **If AGY still acts without a needed question,** Projects ends its session, fails the run and tells you. This happens after AGY reports the action. It does not prevent or undo it, and an action that AGY does not report is not noticed.
- **An allowed command can do anything you can do,** including changing files without another question. AGY runs as you, without a sandbox.
- In a question about a long file change, part of the new text may be left out. The question says how much.

What is different in an AGY thread:

- Each permission answer covers one action, and Reject is the default. Projects also ends the session if AGY leaves its ordinary mode.
- Each reply is posted as a report. There is no checklist, effort setting, cost or file publishing, and AGY cannot mark itself done. Use `/resolve T01`.
- It takes text only, one message at a time. A message sent while it works waits its turn.
- After a stop, failure, model change or restart, AGY remembers nothing. `/retry T01` sends the thread's earlier messages again. With any other message, repeat what it needs to know.
- Stop a thread before you change it to or from AGY. If Projects cannot confirm that AGY has ended, the thread fails and cannot run again.

The setup is saved for you, not for a project, in `~/.pi/agent/pi-projects-agy.json`. No tool can change it, but workers run as you, without a sandbox. A changed setup is used from the next AGY session, without a restart. If the environment variable `PI_PROJECTS_AGY_BIN` is set when the project's supervisor starts, it is used instead.

To talk to AGY in a plain Pi session, use `/agy-start [model]`, then `/agy <text>`. `/agy-status`, `/agy-cancel` and `/agy-stop` manage it. The answer appears above the editor and does not enter Pi's conversation.

**Tested so far:** on AGY 1.6.4, setup, model listing, a normal task and a follow-up worked live. The permission choices above are tested only against a stand-in for AGY, so whether the real AGY follows them is not yet known. See [details and limits](docs/agy-acp.md).

## How it fits together

- `extensions/projects.ts` runs in your Pi conversation: commands, tools, message IDs, receipts and reports.
- `src/supervisor/` is one background process per project. It owns the SQLite database, worker processes and background jobs, and keeps going when you close Pi.
- `extensions/worker-bridge.ts` runs inside Pi workers (`pi --mode rpc`) and gives them their tools. AGY threads instead use `src/supervisor/agy-worker.ts` and the vendored ACP client.
- `src/viewer/` draws the Overview pane and thread tabs. `src/rex/` opens them.

Project data is in `~/.pi/agent/projects/<project-id>/`. The plugin's own log is `run/supervisor.log` in that folder.

## Check the memory

```bash
ps -axo pid,rss,etime,command | grep "[p]i-project-"
```

This lists the supervisor (one per open project) and the panes (one each), with memory in KB and how long they have run. A supervisor ends with `/project close`, or by itself 10 minutes after Pi and the panes are gone, unless a thread or job is still running. Each Pi worker has its own `pi` process. AGY sessions use `agy acp` and a cleanup watchdog instead.

## Read the logs

In the Overview or a thread's tab, press `l` to open that thread's log as readable Markdown, or `L` to open a folder with all of the project's logs. The first time, you choose the editor, such as Zed or VS Code. `E` changes it. A log is a copy, so press the key again to update it. It holds everything the thread saw, so check it before you share it.

Enter on a thread in the Overview goes to its tab. This needs Remote Control turned on in Rex's settings.

To keep the data elsewhere, set `PI_PROJECTS_ROOT`. The folder has its own `.gitignore`, so it stays out of Git even inside a repository.

## Good to know

- Workers run as you, without a sandbox. The approval rules guide honest agents; they do not contain a malicious one.
- `/project close` stops workers and background jobs. Quitting Pi does not.
- If the Mac sleeps mid-run, the thread is marked interrupted. Use `/retry T01`.
- Threads share the project folder and can change the same files, unless you ask for a worktree.
- An approval counts when you press a key for it or plainly say it, such as "yes T03". For looser wording you are asked to confirm.
- After a sudden shutdown, open Pi in the same folder and type `/project open`, then `/retry` for each interrupted thread.

## Permission prompts

Pi asks before running things only if an extension makes it ask. Pi worker threads load the same extensions as your Pi. AGY uses its own permissions via ACP.

- An extension's question pauses its thread and shows in the thread's tab, the Overview pane and your chat. Other threads keep running.
- Some extensions draw their own screen. A thread cannot show that, so the step is stopped and you are told.
- One thread at a time uses the screen or a browser, even across projects. The others wait. This is recognised by the tool's or package's name, and does not cover your main Pi chat.
- macOS asks for its own permissions separately, in its own window.

## Tests

`npm test` runs real Pi processes against a scripted local model in temporary folders. It needs Pi installed, uses no paid model, and does not touch your Pi settings.
