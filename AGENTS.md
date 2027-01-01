# Pi Projects: notes for agents

A Pi extension that runs several Pi agents from one conversation: a coordinator, worker threads, worktrees and background jobs, with panes in Rex. TypeScript, no runtime dependencies.

Read this first. Then open only what your task needs: [DEVELOPMENT.md](DEVELOPMENT.md) for how to build, test and debug, [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how it works and why, [README.md](README.md) for what users see. `docs/Pi-Projects-Engineering-Spec-v0.4.md` is the original plan and is out of date; the code wins.

## The one thing that can hurt someone

**The main checkout may be the plugin a live project is running.** Building, pulling or switching branches there changes the code under running threads, and makes the user's supervisor restart.

- Work in a worktree: `git fetch origin && git worktree add .worktrees/<name> -b <name> origin/main`. In the main checkout, only read, unless the user asks for more.
- Never connect to, signal or stop the user's supervisor, Pi, panes or threads. Never write to `~/.pi`. Tests make their own temporary projects.
- Leave worktrees, branches and untracked files you did not make alone.

## Commands

```bash
npm ci --ignore-scripts      # once in a new worktree
npm run build                # type-check and write dist/; required before tests
npm test                     # everything, against real Pi with a scripted model
npm run build && npm test -- --test-name-pattern="part of the name" dist/src/test/viewer.test.js
```

- Tests run the **built** files. If you did not build, you tested the old code.
- `dist/` is committed, because Pi installs from Git without build tools. Commit it with the source. Never edit or hand-merge it: resolve conflicts in the source, then build.
- There is no linter. `tsc` in strict mode is the check.

**In a hurry?** A PR may skip its CI run with the `ci-skip` label, but only with a proof comment on the PR: the exact local command, the commit SHA it ran on, and the pass/fail summary. A human accepts the skip at merge time, and the nightly full suite still runs on `main`, so a bad skip is caught within a day.

## Where things are

| Change | Look in |
| --- | --- |
| Commands, coordinator tools, chat cards | `extensions/projects.ts` |
| What the coordinator is told, `/project help` | `extensions/policy.ts` |
| Project data in the prompt | `extensions/project-context.ts` |
| Which conversation a project resumes | `extensions/conversation.ts`, `src/db/index-db.ts` |
| Worker tools and worker rules | `extensions/worker-bridge.ts` |
| Requests, snapshots, start and shutdown | `src/supervisor/daemon.ts` |
| Messages, questions, approvals, peers | `src/supervisor/router.ts` |
| Running a worker's Pi process | `src/supervisor/worker-runner.ts` |
| Which thread runs next | `src/supervisor/scheduler.ts` |
| Taking over after a plugin update | `src/supervisor/update-watch.ts`, `src/config/build.ts` |
| Worktrees and local merges | `src/supervisor/worktree-manager.ts`, `src/git/worktrees.ts` |
| Tables, and types shared by all processes | `src/db/schema.ts`, `src/protocol/wire.ts` |
| Overview, thread tabs, shared pane behaviour | `src/viewer/overview-app.ts`, `thread-app.ts`, `base-app.ts` |
| Opening and closing panes | `src/rex/` |

## Rules the design depends on

- **The user's consent is never invented.** Only the user's own words or key press answer a question or permission. A model's text, a report or a timeout never does. A plain "yes" never picks a wider option.
- **One supervisor per project, one writer per conversation file.** Keep the locks and leases that guarantee it.
- **Nothing is lost or delivered twice**, also across a crash, restart, reconnect or closed Pi. Save first, then act; make each step safe to repeat.
- **Do not interrupt a running turn** unless the user chose to.
- **Existing projects must still open.** Database changes are additive and work on old files. A changed wire format needs a thought about old and new processes talking to each other.
- **Keep the start of the prompt stable.** Changing system prompt sections between turns breaks prompt caching. Send changes as updates (`project-context.ts`).
- **The supervisor uses Node only.** Nothing under `src/` outside `src/viewer/` and `src/test/` may import Pi packages; the supervisor loads neither directory. `src/protocol/wire.ts` imports nothing outside Node.
- **Model and file text is untrusted on screen.** Clean terminal control codes before drawing it.
- **Panes can be very small.** What the user is about to confirm or type must stay visible.

## Writing code

- Match the code around you: compact, long lines are fine, small functions, few abstractions. No new dependencies.
- Comments say why, not what.
- Make the smallest change that fixes the cause. Report unrelated problems instead of fixing them.
- Text for the user is plain and short: what happened, then what to do.
- Every behaviour change gets a test that fails without it. Never weaken a test to get it to pass.
- User-visible changes also update `README.md`, `HELP` in `extensions/policy.ts` and `CHANGELOG.md` under "Unreleased". Changes to how it works update `docs/ARCHITECTURE.md`.

## Traps we have already hit

- **Node versions:** CI runs 22.19, and your computer may have a newer one. With `node:sqlite`, use plain `?` placeholders; numbered ones like `?1` fail on 22.19.
- **A finished thread wakes the coordinator** about 1.5 seconds later. Tests that count events or model requests must wait for that turn first.
- **pi-tui owns mouse selection.** Never clear it because content changed, or copying breaks while a thread is writing.
- **A failure that "only happens in CI" is a bug** until shown otherwise. Do not rerun it away; look at the timing.
- **`RULES` in `worker-bridge.ts`, `COORDINATOR_POLICY` and tool descriptions are product code.** Rewording them changes how every thread behaves.

## Finishing

1. Read your own diff. Build, run the full tests, and check that `git status` shows only what you meant to change.
2. Try the change the way a user would, in a temporary project.
3. Push your branch and open a pull request that says what changed, how you checked it, and what you did not check. Never push to `main`, tag or publish.
4. Reviews go on the pull request, naming the commit reviewed. Do not merge your own PR. The coordinator merges it once the review approves the latest commit and the Ubuntu jobs pass. A macOS job that has failed also blocks; one that is still waiting does not.
