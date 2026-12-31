# Pi Projects

**Run several Pi agents from one conversation.** Ask one to investigate a failing test while another updates the docs. See their progress side by side in [Rex](https://www.superlogical.com/rex), answer questions, and get both reports back in the same chat.

- One **coordinator** routes the work: it starts worker **threads**, forwards your messages word for word, and collects their reports and questions.
- **Deliveries** run a workflow config: work phases hand over files or a commit, reviewers review the exact version, and all reviews of a round go back together, without the coordinator relaying between threads. GitHub is an optional addition: an issue as the brief, one PR, reviews as PR comments, CI and merging through GitHub, or a PR reviewed first. Nothing is pushed unless you approve GitHub publishing on the start card.
- Each thread is its own Pi process, working in the project folder or in its own git worktree; two run at once by default.
- [Rex](https://www.superlogical.com/rex) shows an Overview pane and a tab per thread, while you answer and steer from the same chat.

> **Beta:** threads run as you, **without a sandbox**, and can change files and run commands. See [Safety, cost and limits](#safety-cost-and-limits).

![The Overview and a thread's tab](https://raw.githubusercontent.com/buildstacks-dev/pi-projects/main/docs/screenshot.png)
*Demo data: the Overview on the left, a thread's tab on the right.*

## Three things to try

With a project open — see [Install](#install) and [Run your first thread](#run-your-first-thread) first — paste any of these into the chat. Change the task to fit your code.

**1. Plan, build, review**

> Start three threads: one to plan CSV export, one to implement the plan, and one to review it. Have the implementer and reviewer pass the work back and forth for at least three rounds, then tell me the result.

Threads hand work to each other, so you don't have to carry messages between them.

**2. Three approaches, side by side**

> Search is slow. Start three threads, each in its own worktree, and have each fix it a different way without looking at the others. Compare the results and recommend one.

Each works on its own branch and copy of the files, starting from your last commit. Nothing is merged until you choose.

**3. Three reviewers at once**

> Review this branch with three threads: one for bugs, one for security, one for missing tests and docs. Don't change any files. Give me one combined list.

The Overview shows what each thread is doing. Press `Enter` to open one or `a` to answer its question, or just say in chat, "Ask the security reviewer to check the upload path too." Two threads run at once by default, so a third waits; `/project workers 3` runs all three together.

## What you need

- **macOS or Linux.** Linux CI uses a stand-in for Rex, not a live Rex session.
- **Pi 1.11 or later**, with a working model login or API key.
- **Node 22.19 or later.**
- **[Rex](https://www.superlogical.com/rex), installed and running**, with Pi started inside a Rex pane. `/project init` and `/project open` need this; without it they explain what is missing and leave project data untouched.
- A folder for the project. Git is optional unless you want worktrees.

## Install

> **Beta safety:** workers run as you, **without a sandbox**, and can change files and run commands. Pi does not ask before each action unless an extension makes it ask. Use Projects only where you are comfortable with that. [Permissions and other limits](#safety-cost-and-limits).

Install from Git:

```bash
pi install git:github.com/buildstacks-dev/pi-projects
```

For the npm release, use `pi install npm:@buildstacks-dev/pi-projects@0.1.0-beta` instead once that version is available. Choose one source, not both.

<details>
<summary>Try it once without changing Pi's settings</summary>

Run this from your project folder inside a Rex pane:

```bash
trial=$(mktemp -d) && PI_PROJECTS_ROOT="$trial" pi -e git:github.com/buildstacks-dev/pi-projects
```

`mktemp -d` makes a private folder for this trial's project data, separate from your normal Pi project data. The folder is not removed for you. Continue at step 1 below in the Pi session you just started.

</details>

## Run your first thread

After installing, quit Pi if it’s open. In a Rex pane:

```bash
cd /path/to/your/project
pi
```

In Pi:

1. Type `/project init`. This starts this folder's project, or opens it if it already exists. The Overview opens beside your conversation.
2. Ask for one small, checkable outcome:

   > Start one thread to inspect and run this project's tests, then report failures and likely causes. Do not change files.

3. Watch **T01** appear under **Working** in the Overview. Its report and any questions come back to the same conversation.
4. Press `Enter` on the thread to open its tab. Press `?` for all keys, `a` to answer a question, `r` to reply, `w` for the tool-span waterfall ( `j`/`k` move, `Enter` opens a span and its run), and `q` to close the pane without stopping the thread. The Overview shows each thread's tool activity at a glance (`⚒ calls·failures`) and the tool it is running right now.

Next, ask the coordinator for two independent pieces of work, or ask for a worktree when a thread should not share your files. `/project help` is the complete in-product command and key reference.

Enter switches to a thread's Rex tab only when **Remote Control** is on in Rex's settings.

## Keep work separate

Threads share the project folder by default, so two threads can change the same files. Ask for a worktree in chat, or use `/project start-task --worktree <brief>`.

- A worktree is its own branch and folder, starting from your last commit. Uncommitted changes are not included.
- Resolving a thread keeps its committed branch and folder. Nothing is merged, discarded or pushed automatically.
- Use `/project worktree T12` later to merge, keep or discard that work. A merge asks for your choice; nothing is pushed.

<details>
<summary>What a worktree copies</summary>

A worktree gets `.env` files, files listed in `.worktreeinclude`, and, where the disk can do it without using extra space, `node_modules`. That includes any secrets in those files. The thread installs whatever else it needs. If the folder is not a Git repository, Pi Projects asks before making one.

</details>

## Deliver work with a workflow

Ask in chat (`deliver this with the data-report workflow`) or use `/project deliver`. You can also define your own workflow as a folder with `workflow.json` and prompt files under `<project data>/deliver/workflows/<name>/` (this project) or `<projectsRoot>/deliver/workflows/<name>/` (all your projects). The project's folder wins over the user's, which wins over the built-ins `build` (Build → Review commit), `plan-build` (Plan files, waits for you, then Build → Review) and `review` (one review phase, for a folder, commit or PR).

A workflow lists its phases in order. A work phase has an `output` of `files` (written to an output folder Pi Projects gives the thread; submitted as a read-only hash snapshot) or `commit` (its own local branch and worktree), and may have one shell `check` command. A review phase follows a work phase, has one or more reviewers (each with optional `model`, `thinkingLevel`, `focus` and `backups`) and `rounds`, and hands all its reviews to the work thread together. Any phase can set `askBeforeNext` to wait for your own answer before going on.

Optional workflow settings: `backups` is an ordered list of backup models (`provider/model`) for the workflow, a phase or a reviewer; a delivery member switches only on a clear quota, auth or unavailable error, keeps the same thread and context, and tells you, and a quota error skips backups on that provider and moves other members on it before their next run. Outside (`-acp`) agents are never backups, and a model you named for the delivery is never switched automatically. `maxCostUsd` pauses a delivery when the estimated spend reaches the limit (an estimate at list price), lets running turns finish, and asks whether to continue or stop; changing the brief clears that acknowledgment and asks again. `autoMerge: true` merges a reviewed commit into the branch that was checked out at the start after the delivery is approved (or merges the PR through GitHub when GitHub is on); it is off by default and always waits for your own approval on the start card (no timeout); a preview never approves it, consent is tied to that exact brief/input/settings, and changing the brief clears it.

GitHub is optional: put `"github": true` in `workflow.json`, ask for it in chat, or pass a GitHub issue as the brief (`deliver #26` / `/project deliver #26`, or an issue link) or review a PR first (`Review PR 40` / `/project deliver PR 40`, including from a fork). Without it, `gh` is never called; an issue alone only reads. The repository and Git remote are fixed at the start and shown; if `gh` is missing or signed out, or the remote is unclear or not GitHub, Projects tells you before starting and never falls back silently. Everything public (push the branch after the work check passes, open one PR, post each review as a PR comment, follow CI, merge through GitHub) needs your own approval on the start card with no timeout, and the card names the repository, remote and actions; for fork code it says the code will run on this computer. Issue, PR and comment text is untrusted data to threads and never goes in a command line; public PR and comment text has no local paths, logs, thread chat or environment values, and a long review is cut to GitHub's comment limit with a note. CI waits for the checks GitHub requires, or all checks if none are marked, or `ciChecks`; missing, pending or cancelled is not passed, a failure goes back to the work thread without using a round, and if no check appears after a fair wait Projects says so and asks. Merging through GitHub uses the same gates and consent as local merging, plus CI passed on the approved commit and the PR open at that head; Projects runs `gh pr merge --match-head-commit` (squash unless `mergeMethod` says merge or rebase), never force-pushes, never bypasses branch protection and never deletes remote branches. Your local branch is not touched and the message says how to update it. Reviewing a PR posts comments only and never pushes or merges. Stacked PRs, several issues in one delivery, shared repository workflow folders, other hosts and releases are later.

When a delivery with a reviewed commit ends, you get one question: merge the exact approved commit into the branch that was checked out at the start by strict fast-forward, or leave the branch; on a GitHub delivery it asks whether to merge the PR through GitHub or leave it open. A local delivery pushes nothing. `/project deliver merge [D01]` or your own words do the same. All gates are checked at that moment (every review phase approved that commit and brief version, checks passed on it, the target is contained in it, no open question, not paused; for GitHub, CI passed and the PR open with that commit as its head), one merge runs at a time per target, and the user folder must be on that branch with nothing uncommitted (including ignored files the merge would overwrite); if not, nothing changes and it says what to do. After a local merge, Projects keeps the delivery worktree and branch like other finished worktrees; the message says where they are, and `/project worktree Txx discard` removes them later. A GitHub merge leaves your local branch untouched and says how to update it. Discarding that worktree before a merge cancels the merge question. If the target moved (or GitHub has conflicts or requires an up-to-date branch), the work goes back to its thread to bring the target in, checks rerun, and reviewers confirm the new commit without using another round. A commit pushed by someone else, or a PR merged or closed by hand, stops action and records what happened. A workflow without a review phase cannot be merged by Projects. Files-only deliveries end without merging.

```text
/project deliver                        List workflows and deliveries
/project deliver <request | T12>        Start with the default build workflow
/project deliver <workflow> <request>   Start with a named workflow
/project deliver #26 | <issue link>     Use a GitHub issue as the brief (read only)
/project deliver PR 40 | <PR link>      Review a PR first (comments only, never push/merge)
/project deliver status [D01]           Phase, versions, checks, reviews and GitHub state
/project deliver pause|resume|stop [D01]
/project deliver merge [D01]            Merge the approved commit into the starting branch
```

Before anything starts, a card shows the workflow, its phases and each phase's model, effort, backups, reviewers, rounds and checks, plus any cost limit, whether auto-merge is on, and for GitHub the repository, remote, actions and any fork warning. If the coordinator chose any setting itself, the workflow enables auto-merge, or any GitHub public action is involved, the card waits for your approval with no timeout and names what will happen there; otherwise it starts after 15 seconds. Reviewer-to-implementer messages are refused only while reviews of a round are still coming in; during fixing the threads talk freely. A crash or supervisor restart resumes from the saved phase, round and submitted version, and finishes an interrupted merge or GitHub action cleanly without doing anything twice. Files-only deliveries stop at `done` with their snapshots kept; commit deliveries ask whether to merge into the starting branch or leave the branch (or merge the PR through GitHub), or merge automatically only when approved on the card. Overview shows one compact row per active delivery above its threads, with your phase names. A local delivery pushes nothing. Full design in [docs/deliver.md](docs/deliver.md).

## Report on the project

`/project report` writes a Markdown report of the project so far and shows a headline summary in chat. It opens with an executive summary — scale and total cost, the prompt-cache hit ratio and what caching saved, where the money went, whether the project was scheduler-bound, model-bound or waiting on you, your median answer times, rework, failures and tool activity. The sections below it are computed from the project's ledger: tokens, cost and cache hit ratio overall and per model, a cost breakdown by token kind (input, output, cache read, cache write dollars at the catalog's list prices, next to what was actually recorded), cache-miss runs, a per-thread leaderboard with separate in/out/cache-write columns and one subrow per model a thread used, model changes with the reason the coordinator recorded, reliability, collaboration (delivery origins, peer links, your answer times), where the wall-clock time went with peak parallelism, output produced, a milestone timeline, and tool activity — calls and failures per tool and per thread, from the tool-call records the supervisor keeps for every worker tool call (name, duration, outcome and result size only, never arguments), plus failure classes (classifier block, permission deny, command error, tool/usage error), failures by tool × model, repeated failing commands (rabbit holes, detected by a fingerprint of the command — the command itself is never stored), and failure rate by model × task kind (delivery work phase, review phase or independent thread), overall and week by week, for right-sizing models, plus a cost-by-task-kind table. The full report is saved as a versioned artifact (`Project report`) and as `reports/project-report.md` in the project data folder; running the command again versions the same artifact instead of creating new ones. The same tool-call records appear in each thread tab's timeline (✓/✗ with duration and result size) and in its tool-span waterfall (`w`: bars positioned by start time within each run, `j`/`k` to move, `Enter` to drill into a span and its run), so what a thread did stays visible after its live output is gone. A successful tool call also counts as progress for the silence watchdog, so a productive worker is not nudged mid-work while one stuck in a failure loop still is.

## Close, stop, resume

| Action | What happens |
| --- | --- |
| `/project close` | Leaves the project and closes its panes. Running and queued threads and background jobs continue, so model usage can continue too. |
| Quit Pi | Same as closing: the supervisor and its work keep running. |
| `/project open` | Reopens this folder's project (or the nearest one above it) in its last conversation, with reports, questions and failures from while it was closed. |
| `/project stop` | Lists the threads and jobs it will end, asks, then stops them and the project's supervisor. Use this to end the work. If you closed the project, `/project open` it first. |

To stop one run, select it in the Overview and press `x`, or press `s` in its tab. `/project stop-task T12 --jobs` also stops its background jobs.

## Update

```bash
pi update --extensions
```

Then quit Pi, start it again in a Rex pane, and use `/project open`. Running turns finish, new turns and messages wait, and the supervisor switches to the new code when it can; background jobs keep running. If the new code does not load, the old supervisor stays and the queue is kept. `/project restart` interrupts running turns after asking, if you choose not to wait.

A supervisor from before this update mechanism cannot notice the change. After you update and reopen, Pi asks that old supervisor to restart once no turn is running; leave Pi open until it has.

## Safety, cost and limits

- **Your model accounts pay for the work.** The coordinator and every worker use your Pi model login or API key. Pi Projects has no separate service or fee, but provider charges and quotas apply to all of those turns.
- **Two threads run at once by default.** More parallel work can mean more usage. `/project workers 1` lowers the limit; `/project stop` ends the project's work.
- **Only you approve.** A permission or pending question waits for your own words or key press; a report, model text or timeout never answers it. A plain "yes" picks a one-off or simple allow option, not a wider persistent one. **Ignore** dismisses a question without granting permission. A delivery start card with settings the coordinator chose, auto-merge or any GitHub public action waits for your approval with no timeout. A local delivery pushes nothing and merges only by strict fast-forward of an approved commit after your answer, `/project deliver merge`, or auto-merge approved on the start card. A GitHub delivery pushes, opens its PR, comments and merges through GitHub only after the actions named on the start card were approved, never bypassing branch protection or forcing, and a PR review never pushes or merges.
- **Approvals guide honest agents; they are not a security boundary.** A malicious or mistaken agent is not contained by them. Project-local extensions and settings still depend on Pi's project trust.
- **Interruptions happen.** Mac sleep or a dropped network marks a thread interrupted; use `/project retry-task T01`. A model quota, auth or unavailable failure shows the provider's message; a delivery with configured `backups` switches its thread automatically unless you named that model, and otherwise the delivery waits for you. Cost limits are estimates at list price.
- **Some screens cannot be shown.** A thread stops a step whose extension draws its own screen. One thread at a time uses a screen or browser, even across projects.

<details>
<summary>Permissions and project trust</summary>

Pi asks before running things only if an extension makes it ask, and workers load the same extensions as your Pi. An extension that asks about every edit outside the folder will pause threads that work across repositories.

For fewer prompts, [`@czottmann/pi-automode`](https://github.com/czottmann/pi-automode) was tested in threads. Give it a fixed, fast classifier model. If you allow Pi Projects tools, do not auto-allow `start_job`, which runs shell commands.

Project-local extensions, skills and settings are loaded only when Pi trusts the folder. A scratch folder does not inherit the coordinator's trust. A worktree of a trusted project uses the coordinator's trust decision.

</details>

<details>
<summary>Outside agents such as AGY</summary>

With [pi-agy](https://github.com/buildstacks-dev/pi-agy), a thread can use a model such as `agy/cli`. Models behind an ACP provider (their API ends in `-acp`) are complete outside agents, not plain models.

An outside agent runs its own tools. It cannot use the project's tools, post progress, or message other threads, and Pi's permission extensions do not cover it. In its Auto mode it can change files outside the project without asking. It gets the task and your messages, but not the project's instructions, memory or worktree notes.

Pi Projects shows these limits and asks before a thread or the project default uses one. Cancel changes nothing. Outside agents are for one-off tasks when you understand those limits; Projects does not restrict what they can do on the computer.

</details>

<details>
<summary>Logs and project data</summary>

Project data lives in `~/.pi/agent/projects/<project-id>/`, or under `PI_PROJECTS_ROOT` if set. The supervisor log is `run/supervisor.log` in that folder.

In the Overview or a thread tab, `l` opens a readable copy of that thread's log and `L` opens the folder with all logs. The first time, you choose an editor; `E` changes it. **A log holds everything the thread saw, so check it before sharing it.**

</details>

Security problems should be reported privately. See [SECURITY.md](SECURITY.md).

## Develop

See [DEVELOPMENT.md](DEVELOPMENT.md) for setup, tests and debugging, [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how the processes fit together, and [AGENTS.md](AGENTS.md) for the rules a change must follow. Release notes are in [CHANGELOG.md](CHANGELOG.md).

MIT licensed.