# `/project deliver` — workflows from config to reviewed work

**Status:** settled design. Milestone 1 (this document, workflows from files, both outputs, checks, joint reviews, direct messages, recovery, commands, start card) is implemented. GitHub and finishing comfort are later milestones (section 12). Section 14 records the settled decisions.

`/project deliver` takes a piece of work and runs a workflow the user defines in a small config folder: phases run in order, work hands over files or a local commit, reviewers review an exact version, and the work goes round until approved. Nothing is pushed or merged in M1.

## 1. What changes from the first draft

1. **Phases are data, not code.** A delivery runs a workflow read from a config file. The user names, describes and orders the phases and writes their prompts. "Build and review" is only the workflow we ship.
2. **Nothing assumes GitHub, and Git is optional.** A phase hands over files or a local commit. GitHub becomes a later, optional addition around the engine. No GitHub names, fields or states are in the engine.
3. **Only the user's own words or key press give consent.** Merging is not in M1; nothing is pushed.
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
| `reviewers`, `rounds` | review | Defaults 1 and 3. `reviewers` is a number or a list of per-reviewer `{ model, thinkingLevel, focus }` objects (1 to 5). |
| `model`, `thinkingLevel` | all | Optional defaults for the phase. A review's per-reviewer entries override them. |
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

The coordinator sees each workflow's name, description and validation errors in its state and can write a workflow folder for the user when asked. Mistake messages name the file and field; the coordinator is told when it tries to save or start a broken workflow.

### Per-delivery choices

The `deliver` tool accepts choices for one delivery without changing the file:

- top-level `model`, `thinkingLevel`, `reviewers`, `rounds`, `also` (extra instructions for every phase), `focus`;
- `phaseOverrides`: a list of `{ phase: <name or 1-based number>, model?, thinkingLevel?, reviewers?, rounds?, focus?, instructions? }`.

Provenance cannot be set by the model: every model, effort, reviewer or round the tool sets counts as chosen by the coordinator, and any provenance field the tool sends is ignored. The start card shows model, effort, reviewers and rounds for each phase and marks every value the coordinator chose. **If the coordinator chose any of them, the start card waits for the user's own approval with no timeout.** If all values come from the workflow file or the defaults, the normal 15-second countdown applies. The preview pins the resolved workflow and settings with a fingerprint; the `deliver` call must send that fingerprint, and if the workflow file or settings changed while the card was open the start is refused and a fresh card is required.

## 3. How a delivery runs

Phases run in order. Each work phase has one thread; each reviewer has its own. A review phase checks the work phase directly before it, so a work phase has at most one review phase, and a workflow cannot start with one. "Review only" is a delivery whose first input is an existing commit or folder: a review phase may come first only when the user gives that input.

The delivery's state is the current phase plus a small fixed status: `working`, `checking`, `reviewing`, `fixing`, `waiting_user`, `paused`, `done`, `stopped`, `failed`. No status or table names a phase.

1. **Working.** The work phase's thread does the work and calls `submit_work` once with a summary, test results and known gaps. For `files`, it writes to the output folder Projects gives it. For `commit`, it commits on its own branch and worktree.
2. **Checking.** Projects runs the phase's `check` command on exactly what was submitted. A failure goes back to the work thread without using a review round. A check that fails then passes on the automatic single rerun is reported as unreliable (flaky). A workflow with no check notes that fact. A check that cannot be set up is reported as a setup problem, not a failure of the change.
3. **Reviewing.** If the next phase is a review, all its reviewers get the same exact version at the same time, each in its own copy. Each calls `submit_review` once with the version, a verdict (`approved` or `changes_needed`) and findings.
4. **Handing over.** Only when every review of the round is in does Projects wake the work thread, with all reviews and findings in one message. Approvals and findings name the exact version; an old review never approves a changed version.
5. **Fixing.** The work thread answers every finding (`fixed`, `not_changed` with why, or `disagree` with evidence), updates its result and calls `submit_work`; the next round starts after checks pass. Out of rounds, the user gets one delivery question: allow two more rounds, leave it open and pause, or stop.
6. **Going on.** A phase with `askBeforeNext` waits for the user's own answer, with no timeout, before the next phase or completion. Each later phase gets the brief, its own instructions, and the approved output of every earlier phase by path or commit.
7. **Done.** All threads are ended, the final report is saved as a Context artifact and posted in project chat. Local branches and file snapshots are kept; nothing is pushed or merged.

### Handing over

| | `files` | `commit` |
| --- | --- | --- |
| Where the thread works | The project folder; it writes results to the output folder Projects gives it | Its own branch and worktree |
| What `submit_work` fixes | A read-only copy of the output folder, identified by a content hash | The commit; refused with uncommitted changes or the wrong branch |
| What reviewers get | That read-only copy | A detached worktree at that commit |
| Needs Git | No | Yes. Says so before starting if there is no repository |

For files, `submit_work` refuses an empty output folder, a link that leads outside it, more than 50 MiB, more than 5000 files, and links to folders. The submitted copy is read-only and identified by a SHA-256 hash over relative paths and content. Changing the working folder after submission never changes the submitted copy reviewers see.

### Brief versions

The brief is stored with the delivery and given to every thread. **A new brief version always restarts the workflow at its first phase.** Nothing from an older version counts any more: earlier reviews, check results, submissions, and answers to checkpoint (`askBeforeNext`) or out-of-rounds questions are discarded, and open delivery questions are cancelled. Threads, branches and outputs are kept, so the work is revised rather than redone blindly. Each thread gets one clear instruction to continue with the current brief version. If the delivery was paused or waiting for the user, it stays paused and does not start until `/project deliver resume`; otherwise it starts again at the first phase immediately. Stopped or failed deliveries cannot be revived by a brief change.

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
/project deliver status [D01]           Phase, status, versions, checks, reviews, findings
/project deliver pause [D01]            Stop after the current turns; resume continues
/project deliver resume [D01]           Continue a paused delivery
/project deliver stop [D01]             End its threads; outputs are kept
```

There are no flags and no top-level command. `/project deliver T12` uses the plan agreed in that thread as the brief.

### The start card

Before anything starts, chat shows one card with the workflow, every phase by the user's name, and each phase's model, effort, reviewers, rounds, check and capture settings. Values the coordinator chose are marked and the card waits for the user's own approval with no timeout. Otherwise a countdown (15 seconds) starts it; `Start now`, `Change in chat` and `Cancel` are the choices. With no screen to show it on, a card with no coordinator-chosen values starts and is written to chat; one with coordinator-chosen values is refused because only the user can approve them. A timeout never covers merge, a plan, a permission, or a question from a thread.

## 6. What is always in code

No workflow config can switch these off:

- all reviews of a round arrive together, and a review names the exact version;
- nothing goes past a failed check or a missing approval;
- a thread cannot review its own work;
- only the user's own words or key press answer a question or give permission;
- a delivery never pushes;
- a delivery member cannot call `resolve_self`;
- existing project databases keep opening; schema changes are additive.

## 7. Instructions and settings

Default instructions live in the workflow prompts and the short built-in prompts for phases without `instructions`. The workflow and its prompts are copied into the delivery when it starts, so editing a workflow folder later does not change a running delivery. There is no `settings.json` and no instruction-layer system in M1; per-delivery choices in chat are the only overrides.

Outside-agent models (ACP/`-acp`) cannot be work or review members in a delivery, because they cannot use project tools; starting one is refused with a clear message.

## 8. What the user sees

- **Start card:** workflow, phases, per-phase settings with coordinator-chosen marks, capture settings, brief, assumptions, and countdown or approval wait.
- **Chat:** the start card, questions that need the user, failure/escalation cards, and the final report. Stage changes do not fill chat and do not wake the coordinator.
- **Context:** local review artifacts per round and reviewer, and a final report artifact with every phase's version, check result, findings, answers, branches and file locations.
- **Status:** `/project deliver status` shows the workflow, phases, members, versions, checks and reviews.

## 9. Failure table

| Event | What happens |
| --- | --- |
| Worker fails or is interrupted | One automatic retry; then `waiting_user` and coordinator wake |
| Thread finishes without submitting | One reminder; then `waiting_user` and coordinator wake |
| Reviewer fails | Same; the round waits, and a missing review never counts as approval |
| Check fails | Back to the work thread with the log and output; no review round used; at most one flaky rerun |
| Check setup fails | `waiting_user` with a setup problem, coordinator woken |
| Out of rounds | One delivery question to the user (even if several reviewers raised findings) |
| Brief changes | New brief version restarts the workflow at its first phase; earlier reviews, checks, submissions and checkpoint/out-of-rounds answers no longer count; open questions cancelled; threads, branches and outputs kept; paused/waiting stays paused until resume |
| Files changed after submit | Submitted read-only copy and its hash never change |
| Supervisor crash/restart | Resumes from saved status, phase, round, submissions and checks; no duplicate reviews |
| Plugin update | Waits while a check runs; otherwise turns finish then supervisor hands over |
| `/project close` | Delivery continues |
| `/project stop` | Delivery is paused; `/project deliver resume` continues |
| `/project deliver stop` | Threads end; branches, snapshots and artifacts are kept |

## 10. M1 scope

**In:** workflow files and validation; built-ins `build` and `plan-build`; both file and commit outputs; checks with flaky rerun; joint review handover; rounds and out-of-rounds question; brief versions; per-delivery overrides with start-card approval rules; read-only file snapshots with hash versions; direct peer rules and escalation; retries/reminders; crash recovery; pause/resume/stop; commands, tools, start card; local review/final artifacts; schema v4 additive migration; all tests listed below.

**Out (M2):** gated local merge, automatic merging opt-in (off in M1), backup models, optional cost limit, Overview delivery rows, dependency setup reuse improvements.
**Out (M3):** GitHub issues as a source, PRs, review comments on PRs, CI, merging there, stacked PRs, shared repository workflow folders.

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

## 12. Later milestones (settled order)

1. **M1 (this PR):** workflows from files, both outputs, checks, joint reviews, direct messages, recovery, commands, start card.
2. **M2:** finishing and comfort, still without GitHub: gated local merge, automatic merging as opt-in (off by default), backup models, optional cost limit, Overview rows.
3. **M3:** GitHub as an optional addition: issues as a source, PRs, reviews as PR comments, CI, merging there, stacked PRs.
4. **Later if needed:** shared repository workflow folders with trust acceptance, custom phase types beyond work/review (for example data processing phases with their own handover).

## 13. Outside commands

Projects calls `git` itself with fixed arguments, never through a shell, and never puts workflow text, titles or model output into a command line. Checks run through `sh -c` as the user because the workflow's check is a shell command; output goes to a log file. Tokens stay with `gh` when GitHub is added in M3.

## 14. Settled decisions

From the original plan (all accepted with the workflow-first override):

1. **Planning stage:** accepted, now built in as the `plan-build` workflow with `askBeforeNext`, not a separate designing stage.
2. **Choosing models:** no price heuristics; models, effort and reviewer list come from the workflow file, the user's words, or coordinator choice with the user's approval on the card. Availability and non-ACP validation remain.
3. **Cost limit:** not in M1; optional opt-in later (M2), never a default based on uncertain prices.
4. **Setup before checks:** M1 runs the workflow phase's `check` command itself; commit checks reuse `copyIgnored()` clones where available; a separate setup field is deferred.
5. **Joint review handover:** in M1 from day one, with the direct peer rules.
6. **Instruction layers:** replaced by workflow prompts (built-in, user workflow, project workflow, per-delivery chat additions).
7. **Automatic merging:** off by default and not in M1; M2 only after code gates exist.
8. **Target moved re-confirmation:** M3 with GitHub, low-effort reviewer confirmation.
9. **GitHub default:** optional M3 addition; never silently falls back.
10. **Repository instructions and workflows:** deferred (project/user data folders only in M1).
11. **Name:** `/project deliver`.
12. **Workflows are data at the core; Git is optional; phases have user names and prompts; status is a small fixed set with no phase names in tables/statuses.**
13. **Reviewers** are a number or a list of `{model, thinkingLevel, focus}`; the separate `models` list is dropped.
14. **Per-delivery overrides** can be set by phase in the `deliver` tool; model-supplied provenance is never trusted (all tool overrides count as coordinator choices), the start card shows them and marks coordinator-chosen values, waits without timeout for the user's own approval when any exist, and is bound to a preview fingerprint so a changed workflow config cannot run under the old card.
15. **The coordinator can write workflow files**; the format is in its policy/instructions, and mistakes are returned naming file and field when it starts or previews one.
16. **A new brief version always restarts the workflow at its first phase.** Nothing from an older version counts (reviews, check results, submissions, checkpoint and out-of-rounds answers); open questions are cancelled; threads, branches and outputs are kept so work is revised; paused or waiting deliveries stay paused until the user resumes. The start card binds a preview fingerprint so a workflow changed after the card is shown cannot run under the old card.
17. **Check logs are kept** in `deliver/checks/` after cleanup so the check log path in the final report remains readable.
