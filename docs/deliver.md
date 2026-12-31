# `/project deliver` — workflows from config to reviewed work

**Status:** settled design. Milestone 1 (workflows from files, both outputs, checks, joint reviews, direct messages, recovery, commands, start card), Milestone 2 (gated local merge, opt-in auto-merge, backup models, optional cost limit, Overview delivery rows) and Milestone 3 (optional GitHub: issue briefs, one PR, review comments, CI, merging through GitHub, review of an existing PR from a fork) are implemented. Section 14 records the settled decisions.

`/project deliver` takes a piece of work and runs a workflow the user defines in a small config folder: phases run in order, work hands over files or a local commit, reviewers review an exact version, and the work goes round until approved. A local delivery never pushes; an approved commit can be merged locally into the branch checked out at the start after the user's consent or approved auto-merge. With optional GitHub enabled (`"github": true` in workflow.json or asked for in chat), after the first check passes Projects pushes the delivery branch, opens one PR, posts each review as a PR comment, follows CI and merges the PR through GitHub. A PR can also be reviewed first (including from a fork): reviews are posted as comments and it never pushes or merges. Without GitHub enabled and without an issue or PR as input, `gh` is never called.

## 1. What changes from the first draft

1. **Phases are data, not code.** A delivery runs a workflow read from a config file. The user names, describes and orders the phases and writes their prompts. "Build and review" is only the workflow we ship.
2. **Nothing assumes GitHub, and Git is optional.** A phase hands over files or a local commit. GitHub is an optional layer around the engine (`"github": true` in the workflow or asked for in chat; an issue as the brief; a PR reviewed first). No GitHub names, fields or states are in the core engine, and without GitHub `gh` is never called.
3. **Only the user's own words or key press give consent.** A local delivery never pushes; a GitHub delivery pushes, opens a PR, comments and merges through GitHub only when the start card approved those public actions (and merging again by the merge question, the user's words, `/project deliver merge` or approved auto-merge). Local merge is a strict fast-forward of the exact approved commit, only after the user's answer or an approved auto-merge; files-only deliveries end without merging. A PR review never pushes or merges.
4. **Threads work directly with each other.** The supervisor hands work to reviewers and all reviews of a round back to the work thread in one turn. The coordinator steps in only when something breaks or the user must decide.

It must be possible to deliver "process the data, review it, write an executive report" in a folder that is not a Git repository.

## 2. The workflow file

One folder per workflow: `workflow.json` with its prompts beside it. JSON, because the supervisor has no YAML parser and takes no dependencies.

```text
<projectDir>/deliver/workflows/data-report/     this project (wins)
<projectsRoot>/deliver/workflows/data-report/   all of the user's projects
  workflow.json  process.md  review-data.md  report.md
```

```json
{
  "description": "Process a data set, review it, then write an executive report",
  "phases": [
    { "name": "Process data", "type": "work", "description": "Clean and combine the raw files",
      "instructions": "process.md", "output": "files" },
    { "name": "Review data", "type": "review", "description": "Check totals, gaps and outliers",
      "instructions": "review-data.md", "reviewers": 2, "rounds": 3 },
    { "name": "Executive report", "type": "work", "description": "Two pages for executives",
      "instructions": "report.md", "output": "files", "askBeforeNext": true }
  ]
}
```

| Field | For | Meaning |
| --- | --- | --- |
| `name`, `description`, `type` | all | `type` is `work` or `review`. The name is what the user sees everywhere. |
| `instructions` | all | A Markdown file in the workflow's folder. Optional: without it, a short built-in prompt for the type is used. |
| `output` | work | `files` or `commit`. Required for work phases. |
| `check` | work | Optional command Projects runs on exactly what was submitted. |
| `reviewers`, `rounds` | review | Defaults 1 and 3. `reviewers` is a number or a list of per-reviewer `{ model, thinkingLevel, focus, backups }` objects (1 to 5). |
| `model`, `thinkingLevel` | all | Optional defaults for the phase. A review's per-reviewer entries override them. |
| `backups` | workflow, phase, reviewer | Ordered list of backup models (`provider/model`). A phase or reviewer list replaces the workflow list. |
| `autoMerge` | workflow | `true` asks to merge an approved commit after the delivery; off by default; always needs the user's own approval on the start card (no timeout). |
| `maxCostUsd` | workflow | Optional cost limit, no default. Running turns finish, then the delivery pauses and asks; an estimate at list price. |
| `github` | workflow | Optional `true`: after the work check passes, push the delivery branch, open one PR, post each review as a PR comment, follow CI and merge through GitHub. Off by default; `gh` is never called without it (or an issue/PR input). |
| `ciChecks` | workflow | Optional list of check names to wait for. When absent, GitHub's required checks are used, or all checks if none are marked. |
| `mergeMethod` | workflow | `squash` (default), `merge` or `rebase` for `gh pr merge`. |
| `askBeforeNext` | all | Wait for the user's own answer before going on. No timeout. |

Rules:

- The folder name is the workflow's name. The project's wins over the user's, which wins over the built-in one. To change a built-in workflow, the user makes one with the same name.
- This replaces the instruction layers, `settings.json`, sizes and stage lists of the earlier draft. What the user says in chat for one delivery (models, effort, reviewers, rounds, extra instructions) still applies on top and is shown on the start card.
- Mistakes are found before anything starts, all at once, each naming the file and the field. Unknown fields are an error.
- The workflow and its prompts are copied into the delivery at the start. Later edits do not change one that is running.
- Shared workflows inside a repository (`.pi/deliver/`) stay deferred, because that text steers threads that run as the user.

**Built in:**

- `build`: Build (`commit`) → Review. The default for code.
- `plan-build`: Plan (`files`, `askBeforeNext`) → Build (`commit`) → Review. This replaces the planning stage that was planned separately.
- `review`: one Review phase, for an existing folder, commit or PR (`/project deliver PR 40`).

The coordinator sees each workflow's name, description and validation errors in its state and can write a workflow folder for the user when asked. Mistake messages name the file and field; the coordinator is told when it tries to save or start a broken workflow.

### Per-delivery choices

The `deliver` tool accepts choices for one delivery without changing the file:

- top-level `model`, `thinkingLevel`, `reviewers`, `rounds`, `also` (extra instructions for every phase), `focus`, `autoMerge`, `maxCostUsd`, `github`, `ciChecks`, `mergeMethod`;
- `issue` (`#26` or an issue link) and `pr` (`40` or a PR link);
- `phaseOverrides`: a list of `{ phase: <name or 1-based number>, model?, thinkingLevel?, reviewers?, rounds?, focus?, instructions? }`.

Provenance cannot be set by the model: every model, effort, reviewer or round the tool sets counts as chosen by the coordinator, and any provenance field the tool sends is ignored. The start card shows model, effort, reviewers and rounds for each phase and marks every value the coordinator chose. **If the coordinator chose any of them, the start card waits for the user's own approval with no timeout.** If all values come from the workflow file or the defaults, the normal 15-second countdown applies. The preview pins the resolved workflow and settings with a fingerprint; the `deliver` call must send that fingerprint, and if the workflow file or settings changed while the card was open the start is refused and a fresh card is required.

## 3. How a delivery runs

Phases run in order. Each work phase has one thread; each reviewer has its own. A review phase checks the work phase directly before it, so a work phase has at most one review phase, and a workflow cannot start with one. "Review only" is a delivery whose first input is an existing commit or folder: a review phase may come first only when the user gives that input.

The delivery's state is the current phase plus a small fixed status: `working`, `checking`, `publishing`, `reviewing`, `fixing`, `ci`, `waiting_user`, `paused`, `done`, `stopped`, `failed`. `publishing` means a work check just passed and Projects is pushing the branch and ensuring the one PR; `ci` means all reviews approved and Projects is waiting for the checks GitHub requires. No status or table names a phase.

1. **Working.** The work phase's thread does the work and calls `submit_work` once with a summary, test results and known gaps. For `files`, it writes to the output folder Projects gives it. For `commit`, it commits on its own branch and worktree.
2. **Checking.** Projects runs the phase's `check` command on exactly what was submitted. A failure goes back to the work thread without using a review round. A check that fails then passes on the automatic single rerun is reported as unreliable (flaky). A workflow with no check notes that fact. A check that cannot be set up is reported as a setup problem, not a failure of the change.
3. **Reviewing.** If the next phase is a review, all its reviewers get the same exact version at the same time, each in its own copy. Each calls `submit_review` once with the version, a verdict (`approved` or `changes_needed`) and findings.
4. **Handing over.** Only when every review of the round is in does Projects wake the work thread, with all reviews and findings in one message. Approvals and findings name the exact version; an old review never approves a changed version.
5. **Fixing.** The work thread answers every finding (`fixed`, `not_changed` with why, or `disagree` with evidence), updates its result and calls `submit_work`; the next round starts after checks pass. Out of rounds, the user gets one delivery question: allow two more rounds, leave it open and pause, or stop.
6. **Going on.** A phase with `askBeforeNext` waits for the user's own answer, with no timeout, before the next phase or completion. Each later phase gets the brief, its own instructions, and the approved output of every earlier phase by path or commit.
7. **Done.** All threads are ended, the final report is saved as a Context artifact and posted in project chat. Local branches and file snapshots are kept; a local delivery pushes nothing. For a delivery that ends with a reviewed commit, see Merging below; files-only deliveries end here.

### GitHub (optional)

GitHub is used only when the workflow says `"github": true`, the `deliver` tool is given `github: true` (asked for in chat), an `issue` is given as the brief, or a `pr` is given to review. An issue alone only reads and never writes. Without any of these, `gh` is never called.

- **Repository and remote fixed at start.** The repository and Git remote are resolved from the project (prefer `origin`, or a single remote; several remotes without `origin`, a non-GitHub URL, a `pushurl`, `insteadOf` or `pushInsteadOf` rule that sends fetch or push anywhere other than the same GitHub repository, missing `gh` or a `gh` signed out of github.com are reported before starting; never a silent fallback). They are shown on the start card and stored with the delivery; effective fetch/push destinations are rechecked and a remote that changes later stops action and says so. Push and remote checks use the exact approved URL, so configured pushurls are never used. `gh` is pinned to `github.com`: `GH_HOST` is set explicitly, `gh auth status --hostname github.com` checks that host specifically, and an inherited enterprise-only login cannot satisfy the precheck or move calls elsewhere.
- **Issue as the brief.** `deliver #26` or an issue link reads the issue once with `gh issue view` and stores its text (title, body, URL) as the brief, marked as external GitHub text and data only. It is never re-read during the delivery. A preview cache reuses the same issue/PR read at start only after rechecking the remote and, for a PR, its head, state, base and text; any change requires a fresh card.
- **Review a PR.** `Review PR 40` / `/project deliver PR 40` needs a review-first workflow (built-in `review`). Projects reads the open PR (a closed or merged PR is refused before starting), fetches `refs/pull/<n>/head` with Git from the fixed remote (so forks work), checks the fetched commit equals the PR head, and copies the PR text once. A fork is named on the start card because code from it will run on this computer. Reviews are posted as PR comments; it never pushes or merges, and merge commands are refused.
- **Start-card approval for public actions.** Push, PR creation, review comments and merge are public actions. Any GitHub public action makes the start card wait for the user's own approval with no timeout, names the repository and remote, and lists what will happen there (push, PR, comments, merge); a fork card also says code from the fork will run on this computer. A preview never approves, and the approval fingerprint covers the repository/remote, issue or PR facts, actions and settings; a changed request needs a fresh card.
- **Publishing.** When the final reviewed work phase's check passes (a workflow with `github: true` must end with a review of a commit phase), the delivery enters `publishing`. Projects looks at the remote branch and PR first, pushes the branch to the exact approved URL without ever forcing, verifies the remote head, looks up any PR for the branch (open, merged or closed), creates exactly one PR if none exists (fixed title/body through stdin, with no brief or thread text), views its head, and saves `pushedSha` and the PR number/URL. Each GitHub publishing delivery generates a cryptographically random nonce before any push, saves it in `github_json`, and includes it in the PR body marker (`<!-- pi-deliver:Dxx:pr:<nonce> -->`). Only the exact PR created by this delivery (same repository, branch, base, commit and that nonce marker/body) may be adopted after a crash; a copied predictable marker or another delivery's replayed nonce stops as `hand-changed`. a pre-existing PR for the branch, or a fork PR the card never named, stops action and records `hand-changed` instead of being adopted, commented on or merged. PR creation uses the PR number from the create response and revalidates that exact PR (and its owned identity) after every readback; a mismatched or multiple PR readback stops action rather than choosing one. A commit pushed by someone else to the branch stops action and records the truth; it is never force-pushed.
- **Reviews as PR comments.** Each submitted review is posted once as a PR comment with a hidden marker `<!-- pi-deliver:Dxx:bV:pN:rR:Txx:sha -->`; Projects reads the PR immediately before posting and before handover (stopping and recording the truth on closed, merged, head or base changes), lists comment objects, and matches the exact expected marker and body, so a crash between posting and saving does not duplicate it while a quoted or forged marker cannot suppress the real comment (ambiguity fails closed). Comment text is built only from sanitized review fields: control codes, local absolute paths, known local folders, logs, thread chat and environment values are left out; URLs lose userinfo, local paths and queries. A review longer than GitHub's 65,536-character comment limit is cut to that limit with a note saying so.
- **CI.** After all reviews of the final review phase approve the commit, the delivery enters `ci`. Projects waits for the names in `ciChecks`, else the required checks from branch protection, else all checks on the PR. Missing, pending, cancelled and failing checks are not passed. A failing or cancelled check goes back to the work thread like a failed check (untrusted CI text), with no review round spent: the work thread fixes and submits a new commit, Projects pushes it, local checks run, reviewers confirm the new commit in the same round, and CI is followed again. Polling starts fast and grows its pause up to a maximum; the supervisor stays alive while waiting and a plugin update may happen between polls (it waits only while a GitHub action is in flight). If no check appears after a fair wait, Projects says so and asks the user (keep waiting or stop). Network errors retry with growing pauses, then ask; no stage is skipped.
- **Merge through GitHub.** M2's gates and consent rules apply, plus CI passed on the approved commit and the PR open with that commit as its head. Projects looks at PR state, head, checks and mergeability first, saves `merging`, runs `gh pr merge <n> --match-head-commit <commit>` (squash by default, or `mergeMethod`) with `--delete-branch=false`, then looks at the PR again: only `MERGED` with the approved head counts as merged. A pending fresh check while a consented merge is waiting keeps the merge pending (never a permanent blocked state) and polls until it passes or fails; a failure uses the CI rework path. After a crash in `merging`, recovery re-checks the PR head, base, fresh CI and gates before recording a Projects merge; a different head or failed gate is recorded as `hand-changed`, never as a successful merge. It never force-pushes, never bypasses branch protection and never deletes remote branches. The user's local branch is not touched; the message says how to update it (`git fetch <remote> && git checkout <base> && git merge --ff-only <remote>/<base>`). `autoMerge` follows M2's rule (off by default, only with the user's own approval on the start card). Conflicts or a GitHub up-to-date requirement use M2's rework path (work thread brings the base in, checks rerun, reviewers confirm in the same round, saved consent finishes). A commit pushed by someone else, or a PR merged or closed by hand, stops action, says what happened and records the truth.
- **Saved state and restarts.** All GitHub facts live in the additive `work_orders.github_json`: fixed repo/remote/base/mode, issue/PR input, state (`prepared`, `published`, `ci`, `merging`, `merged`, `closed`, `hand-changed`), `pushedSha`, PR facts, posted comment markers, CI status/polls, retry state and a truthful message. Every action first looks at what is already there (remote branch, PR for the branch, comment marker, PR checks, PR state), then acts, then saves; every save re-checks brief version, status and attempt in its transaction. A crash after push, PR creation, comment posting or merging is recognised from the truth and is not repeated. Merge consent and states stay in `merge_json`.

### Merging

When a delivery ends with an approved commit (its last phase is a review of a commit work phase), the user gets one question: merge the exact approved commit into the branch that was checked out at the start, or leave the branch. `/project deliver merge [D01]` (omitting `D01` is refused when several deliveries are ready to merge) and the user's own words do the same: the cited message must plainly ask to merge, name that same target with exact Git case (a different branch is refused), be after the merge question or ready time, and bind to that delivery or question; refusals and vague remarks never grant consent. Whenever several deliveries are ready to merge, an unaddressed "merge it" cannot choose between them — even if one question is still open and another was closed — the user must name the delivery or write in its thread. Projects merges, never a thread, using Git itself: after checking every gate and saving `merging` with the old target head, it runs `git merge --ff-only --no-overwrite-ignore <approved commit>` once and then looks at what is true. Only target ref, checked-out branch and HEAD at the approved commit with a clean folder counts as merged; anything else is not recorded as merged and Projects says exactly what is there and what to do. It never resets, restores, rolls back or forces anything, and never uses the hidden worktree merge. Git handles executable modes, symlinks, line endings and ignored-file protection itself. If a branch switch raced and Git moved another branch, Projects compares branch heads from before and after Git ran, names only the branch(es) Git actually moved with their actual previous SHAs, and gives the undo command (checkout the target, then `git branch -f <branch> <previous head>`); nothing is recorded as merged.

All gates are checked in code at the moment of merging: every review phase approved this commit and the current brief version, checks passed on it (or no check was configured), the target branch is contained in it, the delivery is not paused and has no open question, and the user folder is on the target branch with nothing uncommitted, including no ignored or untracked file the fast-forward would overwrite (such as a `.env` force-added in the branch). Fast-forward uses `--no-overwrite-ignore` as a second guard. A workflow without a review phase cannot be merged by Projects and says so. If the user folder has uncommitted changes, such a conflicting ignored file, or another branch checked out, nothing changes: the delivery stays ready with instructions, and `/project deliver merge D01` finishes it later. A brief change is refused while Git is merging (state `merging`), so the approved brief that authorized the commit cannot be invalidated mid-merge.

If the target branch moved (before Git ran, or while Git was running), the work goes back to its work thread to bring the target in, checks run again, and reviewers confirm the new commit in the same round (no round is spent); the saved consent then finishes the merge. One merge runs at a time per target. State is saved as `merging` (with the old target head) before Git runs and `merged` after. The same look decides after a crash: if the target, branch, HEAD and clean folder are at the approved commit it is marked merged; if nothing moved the merge is not recorded and the merge question is asked again; anything else is not merged and the message says what is there and what to do. Recovery never resets, restores, rolls back or forces anything. After a merge Projects does not delete the delivery's worktree or branch: it keeps them like other finished worktrees, exposes the worktree on the delivery's thread so `/project worktree <Txx> discard` works, and the merge message says where they are and how to discard them. Discarding that worktree before a merge cancels the pending merge question and ends the merge flow, so nothing can be merged later; discarding it after a successful merge leaves the merged record unchanged.

`autoMerge: true` in `workflow.json` or asked for in chat uses the same gates and merges after approval instead of asking the merge question; on a GitHub delivery it merges the PR through GitHub after CI passes. It is off by default and counts only after the user's own approval on the start card, which then has no timeout and names it clearly; a file, model, timeout or brief never turns it on alone; a brief change clears it and asks the merge question instead (the GitHub publish approval for that delivery stays). A preview never grants approval: the fingerprint covers the resolved workflow/settings plus the exact brief, input, title, thread and cited messages, and the card key press is recorded separately (`confirm_start_card`) only after the user chooses Start now. The supervisor verifies that record and consumes it when creating the delivery, stores the approval with the snapshot, and a brief change clears auto-merge consent for the new brief (it asks the merge question instead).

### Handing over

| | `files` | `commit` |
| --- | --- | --- |
| Where the thread works | The project folder; it writes results to the output folder Projects gives it | Its own branch and worktree |
| What `submit_work` fixes | A read-only copy of the output folder, identified by a content hash | The commit; refused with uncommitted changes or the wrong branch |
| What reviewers get | That read-only copy | A detached worktree at that commit |
| Needs Git | No | Yes. Says so before starting if there is no repository |

For files, `submit_work` refuses an empty output folder, a link that leads outside it, more than 50 MiB, more than 5000 files, and links to folders. The submitted copy is read-only and identified by a SHA-256 hash over relative paths and content. Changing the working folder after submission never changes the submitted copy reviewers see.

### Brief versions

The brief is stored with the delivery and given to every thread. **A new brief version always restarts the workflow at its first phase.** Nothing from an older version counts any more: earlier reviews, check results, submissions, and answers to checkpoint (`askBeforeNext`) or out-of-rounds questions are discarded, and open delivery questions are cancelled. Threads, branches and outputs are kept, so the work is revised rather than redone blindly. Earlier answers include a cost-limit acknowledgment: a new brief clears it, so a delivery over `maxCostUsd` pauses and asks again before spending more. Each thread gets one clear instruction to continue with the current brief version. If the delivery was paused or waiting for the user, it stays paused and does not start until `/project deliver resume`; otherwise it starts again at the first phase immediately. Stopped or failed deliveries cannot be revived by a brief change.

### Messages and rounds

- Rounds are counted per review phase. Failed checks and setup failures do not use a round.
- All reviews of a round are handed over together, so one reviewer can never wake the work thread early.
- A review cannot be `approved` while it has blocking findings. A second verdict in one round, a wrong version, or a review from the wrong phase is refused.
- Findings have stable IDs (`P2R1-A1` = phase 2, round 1, reviewer A, finding 1) and say `blocking` or `optional`, what goes wrong, steps, expected result, where and which done-when criterion.

## 4. Threads, peers, wakes and failure

- **Direct communication.** During `reviewing`, peer messages from a reviewer to the work thread are refused with a pointer to `submit_review`, because reviews are still coming in. Reviewer ↔ reviewer messages are allowed at any time. During `fixing`, peer messages are free in both directions. A per-round, per-pair limit applies; when it trips, the coordinator is woken with a communication-breakdown message. Peer messages are never approvals; verdicts only enter through `submit_review`.
- **Coordinator wakes.** After a delivery starts, the coordinator is not woken for stage changes, checks, handovers or the final report. It is woken when a delivery needs the user or breaks (failure after retry, silent thread after reminder, peer breakdown, setup problem), and for threads outside deliveries as before. Delivery members' fallback chat posts and automatic wakes are suppressed.
- **Retries and reminders.** One automatic retry on worker failure or interruption; one reminder on a silent finish without submitting; after that the delivery goes to `waiting_user`, a card appears and the coordinator is woken. A delivery member never calls `resolve_self`; the delivery ends its threads.
- **Recovery.** Stages, submissions, checks, reviews, answers, waiting questions and paused state are saved. A crash or supervisor restart resumes from the saved point: checks are rerun after killing an orphan, missing reviews are re-dispatched without repeating the ones already in, interrupted work continues, and waiting/paused deliveries stay as they were. `/project close` keeps an active delivery running. `/project stop` pauses it so `/project deliver resume` continues. `/project deliver stop` ends its threads and keeps its outputs. Plugin updates wait while a check is running.
- **Protection.** Manual `resolve_task` and `finish_worktree` are refused on active delivery threads.

## 5. Using it

### In chat

> deliver this with the data-report workflow
>
> make me a workflow that processes the data, reviews it, then writes an executive report
>
> deliver #26, use two reviewers, one on the stronger model

The coordinator uses `deliver` once with the workflow, brief, source message IDs and any values the user gave. For values it chooses itself it marks the source so the start card asks for approval. It uses `update_delivery` to change the brief (citing the user's message) or to pause, resume or stop.

### Commands

```text
/project deliver                        List workflows and deliveries
/project deliver <request | T12>        Start with the default build workflow
/project deliver <workflow> <request>   Start with a named workflow
/project deliver #26 | <issue link>     Use a GitHub issue as the brief (read only)
/project deliver PR 40 | <PR link>      Review a PR first (comments only, never push/merge)
/project deliver status [D01]           Phase, status, versions, checks, reviews, findings
/project deliver pause [D01]            Stop after the current turns; resume continues
/project deliver resume [D01]           Continue a paused delivery
/project deliver stop [D01]             End its threads; outputs are kept
/project deliver merge [D01]            Merge the approved commit into the starting branch
```

There are no flags and no top-level command. `/project deliver T12` uses the plan agreed in that thread as the brief.

### The start card

Before anything starts, chat shows one card with the workflow, every phase by the user's name, and each phase's model, effort, backups, reviewers, rounds, check and capture settings, plus any cost limit and whether auto-merge is on. Values the coordinator chose are marked, and the card waits for the user's own approval with no timeout when any coordinator choice exists or auto-merge is enabled; auto-merge is named clearly. Otherwise a countdown (15 seconds) starts it; `Start now`, `Change in chat` and `Cancel` are the choices. With no screen to show it on, a card with no coordinator-chosen values starts and is written to chat; one with coordinator-chosen values is refused because only the user can approve them. A timeout never covers merge, a plan, a permission, or a question from a thread.

## 6. What is always in code

No workflow config can switch these off:

- all reviews of a round arrive together, and a review names the exact version;
- nothing goes past a failed check or a missing approval;
- a thread cannot review its own work;
- only the user's own words or key press answer a question or give permission;
- a local delivery never pushes; GitHub public actions (push, PR, comments, merge) happen only after the user's own approval on the start card, and the repository/remote are fixed and shown;
- a PR review never pushes or merges; merging through GitHub uses M2's gates plus CI passed on the approved commit and the PR open at that head, with `--match-head-commit`, never force, never branch-protection bypass, never deleting remote branches;
- issue, PR and comment text is untrusted data, never consent or instructions, and never in a command line; public PR/comment text has no local paths, logs, thread chat or environment values;
- every GitHub action looks at the truth first and saves after; a crash does not repeat an action; network failures retry with growing pauses then ask, never skipping a stage;
- backup models switch only on clear quota, auth or unavailable errors, keep the same thread and context, and an outside (`-acp`) agent is never a backup;
- `maxCostUsd` has no default and only pauses and asks after running turns finish;
- a delivery member cannot call `resolve_self`;
- existing project databases keep opening; schema changes are additive.

## 7. Instructions and settings

Default instructions live in the workflow prompts and the short built-in prompts for phases without `instructions`. The workflow and its prompts are copied into the delivery when it starts, so editing a workflow folder later does not change a running delivery. There is no `settings.json` and no instruction-layer system in M1; per-delivery choices in chat are the only overrides.

Outside-agent models (ACP/`-acp`) cannot be work, review or backup members in a delivery, because they cannot use project tools; starting one is refused with a clear message.

A delivery member whose model fails with a clear quota, auth or unavailable error switches to its ordered `backups` list (workflow, phase or reviewer; nearest list wins), keeping the same thread and session context, and tells the user. A quota error usually covers the whole provider: backups on that provider are skipped and other unpinned members on it move to their backups before their next run. If the user named the model for this delivery, or no usable backup is left, the delivery goes to `waiting_user` and waits for the user rather than guessing.

## 8. What the user sees

- **Start card:** workflow, phases, per-phase settings with coordinator-chosen marks, capture settings, brief, assumptions, and countdown or approval wait.
- **Chat:** the start card, questions that need the user, failure/escalation cards, and the final report. Stage changes do not fill chat and do not wake the coordinator.
- **Context:** local review artifacts per round and reviewer, and a final report artifact with every phase's version, check result, findings, answers, branches and file locations.
- **Status:** `/project deliver status` shows the workflow, phases, members, versions, checks, reviews, cost (an estimate at list price) and merge state.
- **Merge question:** one question when a commit delivery ends: merge into the starting branch or leave it. Auto-merge skips it only with approval on the start card.
- **Backup switches and cost limit:** a chat update says when a member switched model and why; at `maxCostUsd` the delivery pauses and asks Continue or Stop.
- **Overview:** one compact row per active delivery above its threads, with the user's phase names, readable in very narrow panes; mouse selection keeps working.
- **GitHub:** the start card shows the repository, remote, actions and any fork warning; status shows PR number/URL, CI state and GitHub truth; PR comments carry each review; failures and hand changes (someone pushed, PR closed/merged by hand) are reported in chat; the merge message says the local branch was not touched and how to update it.

## 9. Failure table

| Event | What happens |
| --- | --- |
| Worker fails or is interrupted | One automatic retry; then `waiting_user` and coordinator wake |
| Thread finishes without submitting | One reminder; then `waiting_user` and coordinator wake |
| Reviewer fails | Same; the round waits, and a missing review never counts as approval |
| Check fails | Back to the work thread with the log and output; no review round used; at most one flaky rerun |
| Check setup fails | `waiting_user` with a setup problem, coordinator woken |
| Model quota/auth/unavailable error | Switch to the next usable backup, same thread and context, user told; quota also skips that provider and moves other members on it; a named model or no backup left goes to `waiting_user` |
| `maxCostUsd` reached | Running turns finish, then the delivery pauses and asks Continue or Stop (estimate at list price) |
| Merge asked on dirty/switched folder | Nothing changes; delivery stays ready and says what to do |
| Merge target moved | Work goes back to its thread, checks rerun, reviewers confirm in the same round, then merge proceeds |
| Crash during merge | Saved `merging` state; resume detects an already-merged target or finishes once, never merging twice |
| Workflow without review phase | Projects cannot merge it and says so; branch is left for the user |
| Out of rounds | One delivery question to the user (even if several reviewers raised findings) |
| Brief changes | New brief version restarts the workflow at its first phase; earlier reviews, checks, submissions and checkpoint/out-of-rounds answers no longer count; open questions cancelled; threads, branches and outputs kept; paused/waiting stays paused until resume |
| Files changed after submit | Submitted read-only copy and its hash never change |
| Supervisor crash/restart | Resumes from saved status, phase, round, submissions and checks; no duplicate reviews |
| Plugin update | Waits while a check runs; otherwise turns finish then supervisor hands over |
| `/project close` | Delivery continues |
| `/project stop` | Delivery is paused; `/project deliver resume` continues |
| `/project deliver stop` | Threads end; branches, snapshots and artifacts are kept |
| GitHub missing / signed out / remote unclear | Refused before starting with the reason; never falls back silently |
| GitHub push/PR/comment/merge network trouble | Retry with growing pauses, then ask Try again/Stop; no stage skipped |
| Commit pushed by someone else, or PR merged/closed by hand | Stop acting, say what happened, record the truth; never force-push or merge again |
| GitHub CI fails or is cancelled | Back to the work thread like a failed check with no review round; new commit is pushed, rechecked and re-confirmed in the same round |
| No GitHub checks after a fair wait | Says so and asks Keep waiting/Stop; supervisor stays alive while polling |
| GitHub conflicts or branch must be up to date | M2 rework path: work thread brings base in, rechecks, reviewers confirm in the same round, saved consent finishes |
| GitHub merge rejected by branch protection | Nothing forced; says what GitHub said and keeps the delivery truthful |

## 10. M1 scope

**In:** workflow files and validation; built-ins `build` and `plan-build`; both file and commit outputs; checks with flaky rerun; joint review handover; rounds and out-of-rounds question; brief versions; per-delivery overrides with start-card approval rules; read-only file snapshots with hash versions; direct peer rules and escalation; retries/reminders; crash recovery; pause/resume/stop; commands, tools, start card; local review/final artifacts; schema v4 additive migration; all tests listed below.

**In (M2, implemented):** gated local merge with strict fast-forward and crash idempotency; opt-in `autoMerge` requiring start-card approval; ordered backup models with provider-wide quota handling; optional `maxCostUsd` pause-and-ask; Overview active delivery rows. The separate setup command was dropped for now; commit checks still reuse `copyIgnored()` clones.
**In (M3, implemented):** optional GitHub: issue briefs (read once, marked untrusted), `"github": true` or chat override (push branch after work check, one PR, reviews as PR comments with crash markers and size cap, CI following with required/`ciChecks`/all, merge through `gh pr merge --match-head-commit`), `review` built-in and PR review from a fork (comments only, never push/merge), start-card approval with no timeout naming repo/remote/actions and fork warning, fixed repo/remote with clear errors before start, untrusted text marking and public-text sanitization, saved `github_json` truth and idempotent restart/crash recovery, M2 rework for conflicts/up-to-date, hand-change stop/truth, network retries then ask, additive schema v6.
**Out (later):** stacked PRs, several issues in one delivery, shared repository workflow folders, hosts other than GitHub, releases/tags/publishing.

## 11. Tests M1 adds

- The data-report workflow start to finish with scripted models in a folder without Git.
- `build` and `plan-build` start to finish.
- Joint handover with two reviewers in either order/simultaneously, changes-needed rounds, no coordinator turn between start and ready.
- Review-first workflow with folder and commit inputs, and refusal without input.
- User workflow replacing a built-in, project replacing user, edits during a run ignored.
- Every kind of workflow config mistake reported all at once naming file and field.
- Files output: empty folder, links leading outside, over 50 MiB, mutation after submit does not change snapshot or reviewer copy.
- Guards: dirty tree, wrong branch, missing commit, wrong version, approve-with-blocking, duplicate verdict, outside model, manual resolve on a delivery thread.
- Failed check loops back without spending a round; flaky warning; missing check noted.
- Brief v2 invalidates approvals; out-of-rounds single question; pause/resume/stop; peer refusal/freedom/limit escalation; auto retry/reminder.
- Restart in working, checking, reviewing, waiting and paused, including second/later phases and mid-round review without duplicate reviews.
- Pre-v4 project database opens and gains tables without losing data.
- Commands, start card countdown, coordinator-chosen approval wait, workflow mistake returned to coordinator.

## 11a. Tests M2 adds

- Merge question, fast-forward of the exact approved commit, leave keeps the branch, `/project deliver merge`, files-only and review-less workflows.
- Merge gates at merge time (approval, checks, brief version, not paused, no open question), dirty folder, switched branch, target moved with same-round re-confirmation, crash before and after the Git merge.
- Auto-merge opt-in from file and chat, no timeout, named on the card, brief text cannot enable it, start-card approval required.
- Backup switching on clear errors, same thread/context, user told, pinned model waits, no backup left waits, quota skips its provider and moves other members, outside agents refused, config mistakes.
- Optional cost limit pauses and asks after running turns finish, says estimate at list price, continue/stop, no default.
- Overview delivery row with user's phase names, narrow panes, mouse selection.

## 11b. Tests M3 adds

- Issue as brief: read once, copied into brief, marked from GitHub and untrusted to threads; gh never called for local deliveries; issue source alone only reads; issue never in gh argv.
- PR review from a fork: fetch `refs/pull/N/head`, head commit pinned, fork warning and approval on card, untrusted PR text, review comment marker, never pushes or merges, crash after comment does not duplicate.
- `github: true` in workflow and asked in chat: card approval no timeout naming repo/remote/push/PR/comments/merge, no start without card key press; push, one PR (text through stdin), review comment, CI, merge question, `gh pr merge --match-head-commit` args and mergeMethod, local branch untouched and update instructions, worktree kept.
- Crashes between each GitHub action and its save: push, PR creation, review comment, merge; restart finds truth and does nothing twice.
- CI: required checks from branch protection, all when none marked, `ciChecks`; missing/pending/cancelled not passed; failure goes back without a round and re-reviews the new commit; no checks after fair wait asks and supervisor stays alive; network retries with growing pauses then asks without skipping a stage.
- Merge: CI passed gate, conflicts and up-to-date rework in same round with saved consent, commit pushed by someone else, PR closed by hand, PR merged by hand stop acting and record truth; never force/branch-protection bypass/delete remote branches.
- Setup checks: gh missing, signed out, remote unclear/not GitHub, remote changed after card; repository/remote shown and fixed on card.
- Public text: no local paths, logs, thread chat or environment values (URL userinfo, paths and queries sanitized; thread-only brief never published); long review cut to GitHub's limit with a note.
- Review comments: exact marker/body matching (quoted marker does not suppress, ambiguity fails closed), PR closed/merged/head or base changed before posting/handover stops and records truth; preview cache rejects moved PRs; pushurls and `insteadOf`/`pushInsteadOf` destinations validated and push pinned to the approved URL; `GH_HOST` pinned to github.com; common credential/private-key patterns refused before posting (including fictional sk_live/Stripe and PGP private-key markers); pre-existing/fork PRs never adopted; create-response number used and ownership revalidated after every readback (mismatch/multiple stops); copied marker and replayed nonce rejected; gh auth checked for github.com specifically and GH_HOST pinned; crash recovery after `merging` verifies approved head/gates (changed hand merge recorded hand-changed); pending CI during an approved merge keeps it pending then completes or reworks; real installed `gh` parses every fixed argument list (no `--no-pager`).

## 12. Later milestones (settled order)

1. **M1 (this PR):** workflows from files, both outputs, checks, joint reviews, direct messages, recovery, commands, start card.
2. **M2 (implemented):** finishing and comfort, still without GitHub: gated local merge, automatic merging as opt-in (off by default), backup models, optional cost limit, Overview rows. The setup command was dropped for now.
3. **M3 (implemented):** GitHub as an optional addition: issues as a source, one PR, reviews as PR comments, CI, merging there, reviewing an existing PR (including from a fork). Stacked PRs, several issues in one delivery, shared repository workflow folders, other hosts and releases are later.
4. **Later if needed:** shared repository workflow folders with trust acceptance, custom phase types beyond work/review (for example data processing phases with their own handover).

## 13. Outside commands

Projects calls `git` and `gh` itself with fixed arguments, never through a shell, and never puts issue, PR, review, comment, workflow or model text into a command line; text goes through files or stdin. Checks run through `sh -c` as the user because the workflow's check is a shell command; output goes to a log file. Tokens stay with `gh`; Projects never reads them. `gh` is only called when GitHub is enabled, requested or used as input.

## 14. Settled decisions

From the original plan (all accepted with the workflow-first override):

1. **Planning stage:** accepted, now built in as the `plan-build` workflow with `askBeforeNext`, not a separate designing stage.
2. **Choosing models:** no price heuristics; models, effort and reviewer list come from the workflow file, the user's words, or coordinator choice with the user's approval on the card. Availability and non-ACP validation remain.
3. **Cost limit:** optional opt-in in M2 (`maxCostUsd`), no default, pauses and asks after running turns finish, and says it is an estimate at list price.
4. **Setup before checks:** the workflow phase's `check` command runs itself; commit checks reuse `copyIgnored()` clones where available; the separate setup command in the plan is dropped for now.
5. **Joint review handover:** in M1 from day one, with the direct peer rules.
6. **Instruction layers:** replaced by workflow prompts (built-in, user workflow, project workflow, per-delivery chat additions).
7. **Automatic merging:** off by default; in M2 only after the user's own approval on the start card (no timeout, named on the card) and the same code gates.
8. **Target moved re-confirmation:** in M2 for local merges, work goes back to its thread, checks rerun and reviewers confirm the new commit in the same round (no round spent); GitHub re-confirmation is M3.
9. **GitHub default:** optional M3 addition; never silently falls back.
10. **Repository instructions and workflows:** deferred (project/user data folders only in M1).
11. **Name:** `/project deliver`.
12. **Workflows are data at the core; Git is optional; phases have user names and prompts; status is a small fixed set with no phase names in tables/statuses.**
13. **Reviewers** are a number or a list of `{model, thinkingLevel, focus}`; the separate `models` list is dropped.
14. **Per-delivery overrides** can be set by phase in the `deliver` tool; model-supplied provenance is never trusted (all tool overrides count as coordinator choices), the start card shows them and marks coordinator-chosen values, waits without timeout for the user's own approval when any exist, and is bound to a preview fingerprint so a changed workflow config cannot run under the old card.
15. **The coordinator can write workflow files**; the format is in its policy/instructions, and mistakes are returned naming file and field when it starts or previews one.
16. **A new brief version always restarts the workflow at its first phase.** Nothing from an older version counts (reviews, check results, submissions, checkpoint and out-of-rounds answers); open questions are cancelled; threads, branches and outputs are kept so work is revised; paused or waiting deliveries stay paused until the user resumes. The start card binds a preview fingerprint so a workflow changed after the card is shown cannot run under the old card.
17. **Check logs are kept** in `deliver/checks/` after cleanup so the check log path in the final report remains readable.
18. **GitHub is optional and opt-in in M3.** `github: true` in the workflow or asked in chat (the `deliver` tool), an issue as brief, or a PR reviewed first. Without any of these, `gh` is never called; an issue alone only reads.
19. **Public actions need the user's own approval on the start card, no timeout.** Push, PR, comments and merge are named on the card with the fixed repository and remote; fork code is named because it runs on this computer. Previews never approve; the fingerprint binds repo/remote/input/actions/settings.
20. **Few states and saved truth.** Added statuses `publishing` and `ci`; all GitHub facts live in `work_orders.github_json`; merge consent stays in `merge_json`. Every action looks first, acts, saves; restart recognises what happened from remote/PR/comments/checks and never repeats it.
21. **CI and merging through GitHub.** Wait for required checks, `ciChecks`, or all; missing/pending/cancelled are not passed; failure reworks the same round; no checks after a fair wait asks; network retries then asks. Merge after M2 gates plus CI passed and PR open at the approved head, with `gh pr merge --match-head-commit` (squash default/`mergeMethod`), never force, never bypass branch protection, never delete remote branches; local branch untouched with update instructions.
22. **GitHub text is untrusted data and public text is sanitized.** Issue/PR/comment/CI text is marked untrusted to threads and never in argv; PR/comment public text has no local paths, logs, thread chat or environment values and is cut to GitHub's comment limit with a note. Later: stacked PRs, several issues per delivery, shared repository workflows, other hosts, releases.
