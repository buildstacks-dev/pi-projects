# Developing Pi Projects

How to set up, build, test, debug and ship a change. For the rules a change must respect, read [AGENTS.md](AGENTS.md). For how the parts work and why, open [docs/architecture.html](docs/architecture.html) in a browser.

## Set up

You need macOS or Linux, Node 22.19 or later, Git, and Pi 1.11 or later. Rex is needed to use the plugin, not to run the tests.

```bash
git clone https://github.com/buildstacks-dev/pi-projects && cd pi-projects
npm ci --ignore-scripts
npm run build
npm test
```

`npm run build` first links the packages of your installed Pi into `node_modules` (`scripts/link-host.mjs`), so types and tests use the real ones. If it cannot find Pi, set `PI_HOST_NODE_MODULES` to the `node_modules` folder that holds `@earendil-works/pi-coding-agent`. It then empties `dist/` and compiles into it.

### If you also use this checkout as your plugin

Pi may load the plugin from this very folder. Then a build, a pull or another branch here changes the plugin you are using, and your project's supervisor restarts on the new code. Develop in a worktree instead:

```bash
git fetch origin
git worktree add .worktrees/my-change -b my-change origin/main
cd .worktrees/my-change && npm ci --ignore-scripts
```

Remove it when the change is merged: `git worktree remove .worktrees/my-change`.

## The parts

| Process | Starts from | Lives |
| --- | --- | --- |
| Your Pi, with the coordinator | `extensions/projects.ts` | Until you quit Pi |
| Supervisor, one per project | `bin/pi-project-supervisor.ts` → `src/supervisor/daemon.ts` | Until `/project stop`, or 10 minutes with nothing to do |
| Worker, one `pi --mode rpc` per active thread | `extensions/worker-bridge.ts` | While the thread works, then until its slot is needed |
| Pane, one per Overview or thread tab | `bin/pi-project-view.ts` → `src/viewer/main.ts` | Until closed |

They talk over a Unix socket with one JSON message per line; the types are in `src/protocol/wire.ts`. The supervisor owns the project's SQLite database and is the only one that starts workers and jobs.

How a message travels: `extensions/projects.ts` records what the user typed and gives it an ID → the coordinator calls a tool → `daemon.ts` handles the request → `router.ts` saves a delivery → `scheduler.ts` finds a free slot → `worker-runner.ts` starts or wakes the worker.

### Where data is

`~/.pi/agent/projects/<project-id>/`, or under `PI_PROJECTS_ROOT` if it is set:

- `project.sqlite`: threads, messages, questions, jobs, events
- `sessions/`: one Pi session file per thread
- `memory/`: notes, with retired ones in `memory/retired/`
- `jobs/`, `objects/`: job output and published files
- `run/`: `supervisor.lock` (the pid record), `supervisor.guard` (the lock) and `supervisor.log`; the socket is normally `run/supervisor.sock`, or under `/tmp/pi-projects-<uid>/` when the path is long

`index.sqlite` beside the project folders lists all projects and which conversation belongs to each.

## Tests

Most tests start a real supervisor and real Pi workers in a temporary folder. The model is a small local server whose answers the test scripts, so tests cost nothing and give the same answers each time.

```bash
npm test                                                   # everything
node --test dist/src/test/viewer.test.js                   # one file
node --test --test-name-pattern="part of the name" dist/src/test/viewer.test.js
```

Build before each run: tests use `dist/`. If you run them from inside a project thread and something behaves oddly, clear the thread's own variables first:

```bash
env -u PI_THREAD_ID -u PI_PROJECT_ID -u PI_PROJECT_ROLE -u PI_SUPERVISOR_SOCK -u PI_WORKER_TOKEN -u REX_BIN -u REX_BLOCK npm test
```

### Which file

| Area | Test file |
| --- | --- |
| Commands, chat cards, wakes, reopening | `coordinator.test.ts`, `resume.test.ts` |
| Threads, messages, jobs, stopping | `worker.test.ts`, `supervisor.test.ts` |
| Restart after an update, close and stop | `updates.test.ts` |
| Questions and approvals | `permissions.test.ts` |
| Prompt content, caching, memory | `context.test.ts` |
| Models | `model-choice.test.ts`, `model-defaults.test.ts`, `missing-model.test.ts` |
| Worktrees and scratch folders | `worktree.test.ts`, `scratch.test.ts` |
| Panes: keys, mouse, layout, colors | `viewer.test.ts`, `viewer-theme.test.ts` |
| Opening panes in Rex | `reconciler.test.ts` |
| Readable thread logs | `logs.test.ts` |
| Opening files | `open-file.test.ts` |
| Project progress | `progress.test.ts` |

### Writing one

`src/test/helpers.ts` has what you need:

- `world(respond)`: a project with a supervisor. `respond` gets each model request and returns text or tool calls.
- `coordinator(w)`: a real Pi with the extension, driven as a user would.
- `until("what", check)`: wait for a condition. Use it instead of a fixed `sleep`, which is slow here and too short on CI.
- `fakeRex(dir)`: a stand-in for Rex.

Always end with `await w.close()` in a `finally`. Otherwise a supervisor may keep running after the test.

Good tests here check what the user would notice, and fail without the change. For anything with timing, test both orders. For anything saved, also test after a restart.

### CI

GitHub runs the build and tests on Node 22.19, with Pi 1.11 and 1.12. A pull request and a push to `main` run only the two Ubuntu jobs. macOS runs only when a pull request has the label `test-all-os`, or when someone starts the workflow by hand; those jobs can wait in the queue for a long time. A new push to a pull request cancels its earlier run, and changes that only touch Markdown, `docs/**` or `LICENSE` start no run. A merge waits for both Ubuntu jobs on the latest commit. macOS is not run automatically.

Dependabot checks npm and GitHub Actions weekly and opens grouped minor and patch updates, at most 5 pull requests per ecosystem. Actions must be pinned to a full commit SHA. `main` is protected by a ruleset: force pushes and deletion are blocked, changes need a pull request, and the two Ubuntu checks (`test (ubuntu-latest, 1.11.0)` and `test (ubuntu-latest, 1.12.0)`) are required. A docs-only pull request starts no workflow, so its required checks stay pending; repository admins can bypass the ruleset for a pull request to merge it.

To run on CI's Node version:

```bash
npm i --prefix /tmp/node22 node@22.19.0
PATH=/tmp/node22/node_modules/.bin:$PATH npm test
```

## Try it by hand

Use separate project data and an empty folder, inside a Rex pane:

```bash
PLUGIN=$PWD                      # your worktree, already built
mkdir -p /tmp/pp-try/sessions && cd /tmp/pp-try
PI_PROJECTS_ROOT=/tmp/pp-try-data pi --session-dir /tmp/pp-try/sessions --no-extensions -e "$PLUGIN/dist/extensions/projects.js"
```

`--session-dir` keeps Pi's own session out of `~/.pi`.

`--no-extensions` keeps an installed copy of the plugin from loading as well. It also turns off your other extensions, including ones that add model providers; add those with more `-e` options. Threads use the model you choose, so real use costs tokens. Finish with `/project stop`, then delete both folders.

For panes, check a normal, a narrow and a very short size, and both a dark and a light theme.

## Debugging

- **Supervisor:** `run/supervisor.log` in the project's data folder.
- **A thread:** `l` in its tab opens a readable log. The raw one is `sessions/T01.jsonl`.
- **The database:** `sqlite3 -readonly project.sqlite "SELECT id,state,last_error FROM threads"`. Never write to a live one.
- **What is running:** `ps -axo pid,ppid,etime,command | grep -E '[p]i-project-|--mode rpc'`. This includes supervisors, panes and workers. Check that a process belongs to your test before you stop it.

| Variable | Use |
| --- | --- |
| `PI_PROJECTS_ROOT` | Keep project data somewhere else |
| `PI_HOST_NODE_MODULES` | Build and test against another Pi |
| `PI_BIN`, `REX_BIN` | Use another `pi` or `rex` command |
| `PI_PROJECTS_TIMINGS` | JSON that shortens waits; names are in `src/supervisor/core.ts` |
| `PI_PROJECTS_MODEL_ASK_MS` | How long the model question waits |

## Common changes

**A new coordinator tool.** Register it in `extensions/projects.ts`, add the operation to `COORDINATOR_OPS` and the `handle()` switch in `daemon.ts`, and say when to use it in `COORDINATOR_POLICY`. The policy costs tokens in every conversation, so keep it short.

**A new worker tool.** The same with `extensions/worker-bridge.ts`, where `RULES` tells workers how to use it. Add the operation to `WORKER_OPS` and `handleWorker()` in `daemon.ts`. Also decide what it does for a stopped or resolved thread.

**A new column or table.** Add it to `src/db/schema.ts`. A new column on an existing table also needs an `ALTER TABLE` step in `migrate()`. Test opening a database made before the change.

**A new event or field between processes.** Add it to `wire.ts` as optional. A supervisor and Pi from different versions may meet during an update, so both must cope when it is missing. Change `PROTOCOL` only when that is impossible.

**A new key in a pane.** Add the key, its hint in the bottom line, the `?` help, `HELP` in `extensions/policy.ts` and the README. Make sure it does nothing while the user is typing.

## Send a change

1. Update `CHANGELOG.md` under "Unreleased", in words a user would understand. Update the README, `HELP` and the architecture page where they no longer match.
2. Build, run all tests, and commit the source together with `dist/`.
3. Push your branch and open a pull request: what changed, how you checked it, known gaps. Use "Fixes #N", or "Part of #N" when the issue should stay open.
4. Someone other than the author reviews it by running it, not only by reading it. The review is a comment on the pull request that names the commit, with blocking and optional findings kept apart.
5. If `main` moved, merge it into your branch, resolve conflicts in the source, rebuild `dist/` and test again.
6. It is squash-merged once the review approves the latest commit and the Ubuntu jobs pass. A macOS job that has failed also blocks; one that is still waiting does not. The push to `main` runs the Ubuntu jobs again; it does not run macOS.

People who load the plugin from a checkout get the change with `git pull`. The supervisor picks it up between turns; Pi needs a restart.

Releases are made by the maintainer. The version is in both `package.json` and `src/protocol/wire.ts`, and they must match.
