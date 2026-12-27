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

## How it fits together

- `extensions/projects.ts` runs in your Pi conversation: commands, tools, message IDs, receipts and reports.
- `src/supervisor/` is one background process per project. It owns the SQLite database, worker processes and background jobs, and keeps going when you close Pi.
- `extensions/worker-bridge.ts` runs inside Pi workers (`pi --mode rpc`) and gives them their tools.
- `src/viewer/` draws the Overview pane and thread tabs. `src/rex/` opens them.

Project data is in `~/.pi/agent/projects/<project-id>/`. The plugin's own log is `run/supervisor.log` in that folder.

## Check the memory

```bash
ps -axo pid,rss,etime,command | grep "[p]i-project-"
```

This lists the supervisor (one per open project) and the panes (one each), with memory in KB and how long they have run. A supervisor ends with `/project close`, or by itself 10 minutes after Pi and the panes are gone, unless a thread or job is still running. Each Pi worker has its own `pi` process.

## Read the logs

In the Overview or a thread's tab, press `l` to open that thread's log as readable Markdown, or `L` to open a folder with all of the project's logs. The first time, you choose the editor, such as Zed or VS Code. `E` changes it. A log is a copy, so press the key again to update it. It holds everything the thread saw, so check it before you share it.

Enter on a thread in the Overview goes to its tab. This needs Remote Control turned on in Rex's settings.

To keep the data elsewhere, set `PI_PROJECTS_ROOT`. The folder has its own `.gitignore`, so it stays out of Git even inside a repository.

## Good to know

- Workers run as you, without a sandbox. The approval rules guide honest agents; they do not contain a malicious one.
- `/project close` stops workers and background jobs. Quitting Pi does not.
- If the Mac sleeps mid-run, the thread is marked interrupted. Use `/retry T01`.
- Threads share the project folder and can change the same files, unless you ask for a worktree.
- Threads that do not name a model use the project's default. `/project model <provider/id>` changes it. If a thread's model is no longer available, use `/retry T01 --model <provider/id>`.
- An approval counts when you press a key for it or plainly say it, such as "yes T03". For looser wording you are asked to confirm.
- After a sudden shutdown, open Pi in the same folder and type `/project open`, then `/retry` for each interrupted thread.

## Permission prompts

Pi asks before running things only if an extension makes it ask. Pi worker threads load the same extensions as your Pi.

- An extension's question pauses its thread and shows in the thread's tab, the Overview pane and your chat. Other threads keep running.
- Some extensions draw their own screen. A thread cannot show that, so the step is stopped and you are told.
- One thread at a time uses the screen or a browser, even across projects. The others wait. This is recognised by the tool's or package's name, and does not cover your main Pi chat.
- macOS asks for its own permissions separately, in its own window.

## Tests

`npm test` runs real Pi processes against a scripted local model in temporary folders. It needs Pi installed, uses no paid model, and does not touch your Pi settings.
