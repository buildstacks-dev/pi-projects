> **Superseded in part by the workflow-first design (folded into [deliver.md](deliver.md)):** phases, prompts, reviewer config and per-delivery overrides now come from workflow folders; Git is optional; the fixed status names no phase. The workflow design overrides the stage lists, instruction layers, `settings.json`, sizes, planning stage and GitHub ordering below. The review findings and the accepted decisions still apply where they do not conflict. Milestones below are the settled order after that change.

# `/project deliver` — Review and Milestone Plan

Review of [deliver.md](deliver.md) against `main` at `64597c9` (assuming the separate PR moving all top-level commands under `/project` and fixing #55 merges before this work starts).

---

## 1. Problems in the spec

### A. Outdated or wrong against the current code

1. **Wrong path for user-level instructions and settings (§8, §9).**
   The spec puts them in `~/.pi/agent/pi-projects/deliver/`. Actual plugin data lives under `projectsRoot` (`~/.pi/agent/projects/` or `PI_PROJECTS_ROOT` — see `extensions/projects.ts:75`, `src/config/paths.ts:12`, `src/viewer/base-app.ts:724` for `viewer.json`). Using a second root breaks `PI_PROJECTS_ROOT` isolation in tests (`AGENTS.md`). Put them under `<projectsRoot>/deliver/` (user-wide) and `<projectDir>/deliver/` (per-project private).

2. **`decisions.thread_id` is `NOT NULL` (`src/db/schema.ts:119-138`).**
   §12 says delivery questions live in `decisions` "instead of one thread". Today `decisions.thread_id` is `TEXT NOT NULL REFERENCES threads(id)`, and `src/supervisor/router.ts:558-566`, `extensions/policy.ts:111-114`, `src/viewer/overview-app.ts:93-96`, and `extensions/projects.ts:529` all assume `decision.threadId` names a real thread. Making `thread_id` nullable requires rebuilding the SQLite table and breaks older viewers during updates.
   - **Fix:** Keep `thread_id NOT NULL` (attaching delivery questions to the delivery's primary thread: implementer, planner, or first reviewer), add an additive nullable `work_order_id TEXT` column, and add `source = 'work_order'` handling alongside `source = 'worktree'` in `src/supervisor/router.ts:588-645` and `src/supervisor/daemon.ts:720-750`.

3. **Detached reviewer worktrees and `WorktreeManager` assumptions (`src/supervisor/worktree-manager.ts`, `src/git/worktrees.ts`).**
   - `addWorktree()` (`src/git/worktrees.ts:127`) only creates branch-backed worktrees; `readWork()`/`problem()`/`removeWorktree()` assume a branch exists and delete it with `git branch -D`.
   - `WorktreeManager.ready()` runs only on first worker boot (`src/supervisor/worker-runner.ts:144-146`). Between rounds, the supervisor must reset/update each reviewer's detached worktree to the new submitted commit before starting the next round.
   - `WorktreeManager.describe()` (`src/supervisor/worktree-manager.ts:105-119`) tells workers to commit and call `resolve_self`, which contradicts delivery workers (implementers call `submit_work`; reviewers are read-only and call `submit_review`).

4. **Supervisor-owned checks do not fit `JobManager` directly (`src/supervisor/jobs.ts`, `src/db/schema.ts:153`).**
   §12 suggests running checks and CI as jobs. `jobs` requires a `thread_id`, validates `cwd` against `threadRoots()` (`src/supervisor/jobs.ts:48` — which rejects a separate clean check worktree with `PATH_DENIED`), runs via `sh -c`, and wakes `job.thread_id` with `<job-finished>` (`src/supervisor/jobs.ts:98,117`). Checks need a small dedicated `CheckRunner` (process-group + log file, supervisor callback, no worker wake), and CI polling is a timer calling `execFile("gh", ...)`.

5. **Idle exit and plugin-update handover will interrupt deliveries (`src/supervisor/daemon.ts:793-851`).**
   `daemon.working()` only counts running jobs and queued deliveries; `daemon.replace()` only waits for `runner.activeCount()` and `worktrees.busy`. While a delivery is waiting on GitHub CI, backing off on network errors, or running `gh pr merge`, the supervisor would either idle-exit after 10 minutes or restart mid-merge. Both checks must include active delivery work (checking/CI/merging).

6. **Worker wakes, settle guard, and prompt-cache diffing need explicit hooks.**
   - **Suppressing coordinator wakes (§11):** `worker-runner.ts:375-397` posts `lastText` as a fallback update when `channel_actions === 0` and records a coordinator wake on `post_update`. Delivery tools (`submit_work`, `submit_review`, `submit_plan`) must count as channel actions and must **not** trigger `recordWake()`.
   - **Settle guard (`extensions/worker-bridge.ts:122,142`):** `mustReply` only triggers on `<task|relay|direct-message|decision-answer>` tags, and the nudge mentions `resolve_self`. Delivery XML tags (in `src/protocol/relay.ts`) must activate a delivery-specific settle guard, and `worker-bridge.ts` must register role-appropriate tools (via a `PI_DELIVERY_ROLE` env var set in `worker-runner.ts:153`) and hide `resolve_self`.
   - **Prompt-cache diffing (`extensions/project-context.ts:38-60`):** Adding an `Active deliveries:` section to `stateSection()` (`extensions/policy.ts:75`) requires matching parser entries in `project-context.ts` so `<project-update>` diffs stay minimal.
   - **Model metadata in `stateSection()` (§5):** `extensions/projects.ts:180,786` only passes `provider/id` strings; `project-context.ts:38` splits `Available models:` on `, `. Putting prices/context/efforts for all models into `stateSection()` breaks that parser and bloats every turn's prompt cache.

7. **Stale codebase references in the spec.**
   - `SCHEMA_VERSION` is already `3` (`src/db/schema.ts:3`, adding `model_reason` and `worktree_json`).
   - Completed worktrees are now retained automatically on resolve (#53, `src/supervisor/worktree-manager.ts:135`).
   - Top-level `progress` already occupies the top of Overview (`src/viewer/overview-app.ts:164-240`); §11 does not mention how delivery rows sit alongside it.
   - Outside agents (`-acp`, `src/supervisor/outside.ts`) now exist and appear in `knownModels(ctx)`. §1 excludes them, but nothing in the spec validates/rejects `-acp` models when starting a delivery or choosing backups — picking one would deadlock because `-acp` agents cannot call `submit_work`/`submit_review` (`extensions/worker-bridge.ts:136`).
   - Command name is `/project deliver`, not `/deliver` (§14 #11 is already overridden).

### B. Contradictions — especially direct thread communication vs. joint handover

1. **Step 1 coordinator relaying (§13) contradicts direct thread communication.**
   §13 says Step 1 leaves *"the coordinator still moves the work along, as today."* That builds throwaway coordinator orchestration only to replace it in Step 2, and violates the requirement that threads talk directly without the coordinator ferrying messages.
   - **Fix:** Put the supervisor-owned delivery state machine, `submit_work`, `submit_review`, and joint handover in **Milestone 1**. From day one, the coordinator starts the delivery and steps back; it wakes only when communication breaks or the user must decide.

2. **Refusing reviewer → implementer peer messages "during a round" (§12) contradicts implementer questions and reviewer-contradiction exchanges (§6, §12).**
   §12 says: *"During a round, peer messages from a reviewer to the implementer are refused with a pointer to `submit_review`, because one message would wake the implementer early. The implementer may ask a reviewer a question."* If "during a round" covers the whole round (including `fixing`), the reviewer cannot answer the implementer's question!
   - **How both invariants hold (direct communication + joint handover):**
     - **Stage-scoped peer rules:**
       - During **`reviewing`** (implementer is waiting on the round barrier): allow **`reviewer ↔ reviewer`** peer messages anytime, and refuse **`reviewer → implementer`** peer messages (returning: *"Review round N is in progress; call `submit_review` so all reviews are handed over together. You can message the implementer directly once reviews are handed over."*). This guarantees one reviewer cannot wake the implementer early or start edits mid-review.
       - During **`fixing`** (after joint handover has woken the implementer): allow **bidirectional `implementer ↔ reviewer`** and **`reviewer ↔ reviewer`** peer messages freely. Implementers can clarify findings or push back; reviewers can reply and settle contradictions with each other directly. Peer messages never count as approval — verdicts only enter through `submit_review` on a submitted commit.
     - **Round handoffs bypass the coordinator completely:** `submit_work` → supervisor checks → supervisor dispatches directly to all reviewers; once all N `submit_review` calls arrive, supervisor delivers one combined `<delivery-reviews>` message directly to the implementer.
     - **Per-round peer loop guard + coordinator escalation:** Today `PEER_LIMIT = 6` per 10 minutes (`src/supervisor/router.ts:13-14,689`) resets only on user/coordinator messages, which will trip during a 5-round autonomous delivery. Scope the limit **per delivery round** (e.g., 6 per pair per round), and when it trips, emit a delivery escalation that wakes the coordinator ("communication breakdown between T02 and T03").

3. **Review-only mode (`review PR 40`) vs. implementer/branch assumption (§3 vs. §6, §12).**
   §6 assumes every delivery creates a branch and an implementer thread. Review-only mode (`stages: ["check", "review"]`) has no implementer and no new branch: it must fetch the PR head (`git fetch origin pull/<n>/head` so fork PRs work too), run checks + reviewers on detached worktrees at that commit, post findings, and finish after round 1.

### C. Missing cases

- **Protecting delivery threads from manual/coordinator thread ops:** `daemon.ts` must block `resolve_task` and `finish_worktree` on threads belonging to an active delivery (otherwise `COORDINATOR_POLICY` will try to resolve idle delivery threads), and `stateSection()` must tag member threads as part of `D01`.
- **Crash-idempotent GitHub writes (§10):** Specify concrete deduplication keys: before `gh pr create`, query `gh pr list --head <branch>`; tag every PR review comment with an HTML marker `<!-- pi-deliver:D01:R2:T03:<sha> -->` and check existing comments before posting; truncate PR comments above GitHub's 65 KiB limit with a link/note.
- **Setup command vs. `copyIgnored()` (`src/git/worktrees.ts:152-186`):** Running `npm ci` in a fresh worktree on every submission is slow and fails offline. Reuse `copyIgnored()`'s APFS `node_modules` clone when lockfiles match the repo, and run `checks.setup` only when configured and needed (no clone or lockfile differs).
- **Model error classification for backup fallback (§10):** `worker-runner.ts:459` only gets a free-form `errorMessage` string from Pi (and Pi's `set_auto_retry` already retries transient errors). Blindly switching models on arbitrary errors or guessing unapproved models from a stale catalog while the user is away is unsafe. Only fall back along an explicit backup list on `set_model` failure or clear auth/quota/unavailable errors; otherwise stop in `waiting_user`.
- **Sessionless retry history (`src/supervisor/router.ts:281`):** `earlier()` only replays `task`, `project_relay`, and `direct_thread` deliveries; delivery-originated payloads must also survive a crash before the worker's first session write.

### D. Parts more complex than they are worth (drop, fold, or defer)

- **Subcommands and flags (§3):**
  - **Keep (5 verbs, 0 flags):**
    - `/project deliver <request | #issue | URL | T12>` (free-form; coordinator extracts local/stages/models/focus/rounds from natural language)
    - `/project deliver status [D01]` (instant read-only summary, no LLM turn)
    - `/project deliver pause [D01]`
    - `/project deliver resume [D01]`
    - `/project deliver stop [D01]`
    - `/project deliver merge [D01]` (deterministic user consent for a `ready` delivery; `D01` optional when only one delivery is active/ready)
  - **Drop or fold:**
    - Drop `/project deliver setup` — users set preferences in chat ("always use 2 reviewers") or edit `settings.json`.
    - Drop `/project deliver instructions` — fold into Overview's existing **Context** tab (`overview-app.ts:133`, `Enter` opens in editor) and chat.
    - Drop **all 9 CLI flags** (`--local`, `--stages`, `--merge`, `--size`, `--reviewers`, `--rounds`, `--implementer`, `--reviewer`, `--also`) — chat phrasing already covers every one without quoting bugs or help bloat.
- **Drop `designing` (`submit_design`) stage (§5, §12):** Redundant with the optional user-approved `planning` stage (§4 itself notes the design note is skipped when there is an approved plan). Keeping only `planning` removes a stage, a worker tool, and extra transitions.
- **Drop reviewer-contradiction sub-state-machine (§6):** With direct `implementer ↔ reviewer` and `reviewer ↔ reviewer` peer messages during `fixing`, contradictions are resolved in normal peer dialogue (and escalate via `request_decision` or out-of-rounds if unresolved).
- **Simplify the start card `e change` flow (§3):** Reuse `askModel`'s proven `ctx.ui.select` + timeout pattern (`extensions/projects.ts:853-881`) with `["Start now", "Change in chat", "Cancel"]` instead of building a custom multi-field TUI form editor and live countdown widget.
- **Drop price-based model selection (§5, §14 #2) and default `maxCostUsd` (§9, §14 #3):** List prices are `0` or meaningless on subscriptions, OAuth, and local/custom providers (Ollama/Opencode), and `runs.cost_usd` (`worker-runner.ts:331`) is post-turn and `$0` on crash. Keep existing coordinator model choice + user/saved preferences + code validation (available, non-ACP, valid effort); make `maxCostUsd` opt-in.
- **Defer mid-delivery size escalation (§5), shared repo `.pi/deliver/` instructions (§8, §14 #10), and the dedicated `DeliveryApp` Rex tab (§11):** Low initial value relative to state-machine, security-trust, and TUI maintenance cost (`src/rex/reconciler.ts`, `src/viewer/main.ts`).

### E. Section 14 audit

| # | Spec recommendation | Plan position |
| --- | --- | --- |
| 1 | Planning stage: yes | **Accept** (M3), and drop redundant `designing`/`submit_design` |
| 2 | Choosing models from Pi metadata/price: yes | **Push back** — use existing coordinator choice + preferences + validation (no price heuristics or prompt bloat) |
| 3 | Default `maxCostUsd`: yes | **Push back** — make opt-in; inaccurate on subscriptions/local models |
| 4 | Setup command before checks: yes | **Accept** (M1), paired with `copyIgnored()` APFS clone reuse |
| 5 | Joint review handover in step 1: yes | **Accept & strengthen** — full supervisor engine + direct handoffs in M1 |
| 6 | Start with 3 instruction layers: yes | **Accept** (M1), stored under `<projectsRoot>/deliver/` |
| 7 | Auto-merge only from step 2: yes | **Accept** (M2, off by default) |
| 8 | Re-confirm reviews if target moves: yes | **Accept** (M2, low-effort confirmation on update diff) |
| 9 | GitHub default when `gh` signed in: yes | **Accept** (M2, never silently fall back to local on issue) |
| 10 | Defer repo `.pi/deliver/` instructions: yes | **Accept** — defer beyond M3 until real usage asks for it |
| 11 | Name `/deliver` | **Overridden** — `/project deliver` |

---

## 2. Milestones (settled after the workflow-first change)

### Milestone 1: Workflow engine (this PR)

- **What the user can do afterwards:** define workflows as folders (`workflow.json` plus prompt files) under the project or user data folder; replace the built-in `build` and `plan-build`; run work phases that hand over `files` (read-only hash snapshots) or `commit` (local branch/worktree) with optional per-phase checks; run review phases with one or more reviewers (each with optional model/effort/focus) that hand all reviews over together; rely on direct peer messaging rules, retries, reminders, crash recovery, pause/resume/stop, the start card with coordinator-chosen approval, commands, tools and local artifacts. Works in a folder without Git for file-only workflows.
- **In:**
  - Additive schema v4: `work_orders`, `work_order_members`, `work_order_rounds`, `work_order_reviews`, `work_order_answers`; nullable `decisions.work_order_id` and `source = 'work_order'`; `Store.nextId("D")`.
  - Workflow loader/validator (`deliver-config.ts`): built-ins `build` and `plan-build`, user/project workflow folders (project wins), all-at-once validation naming file and field, prompt snapshot copied into the delivery, per-delivery overrides by phase with source tracking, reviewer number/array config, `needsApproval`.
  - `DeliveryManager` (`deliver.ts`): phases from data; fixed statuses `working|checking|reviewing|fixing|waiting_user|paused|done|stopped|failed`; files snapshots (empty/link/50 MiB/5000 files limits, read-only copy, SHA-256 version); commit branch/worktree with dirty/wrong-branch/HEAD validation; checks via `CheckRunner` (files clean copy or commit detached worktree, one flaky rerun, missing-check note, setup problem); joint review handover; per-phase rounds; out-of-rounds single question; `askBeforeNext`; brief versioning invalidating approvals; later phases get earlier approved outputs; review-first input validation; done report and local artifacts.
  - Worker tools `submit_work` (files or commit) and `submit_review` (version, verdict, findings); `PI_DELIVERY_ROLE`; `resolve_self` hidden for delivery members; delivery settle guard; fallback chat posts and coordinator wakes suppressed for members; worker delivery section includes phase name/instructions/brief/output.
  - Peer rules: reviewer↔reviewer any time; reviewer→work refused only while reviews are coming in; free both ways in fixing; per-round per-pair limit escalating to coordinator wake.
  - Failure/recovery: one auto retry, one reminder, then waiting_user + coordinator wake; check orphan cleanup; resume active stages; waiting questions and paused state survive; `/project close` continues, `/project stop` pauses, `/project deliver stop` keeps outputs; update handover blocked during checks; manual resolve/finish_worktree guarded; `-acp` models refused.
  - Commands `/project deliver` (list workflows + deliveries), `<request | T12>`, `<workflow> <request>`, `status`, `pause`, `resume`, `stop`; coordinator tools `deliver` and `update_delivery`; start card with per-phase settings, coordinator-chosen marks, no-timeout approval when coordinator chose any, normal countdown otherwise; coordinator policy workflow format and mistake reporting; `stateSection` workflows/deliveries; `project-context` diff support.
- **Out:** GitHub (`gh`), PRs, CI, merging (local or remote), `autoMerge`, backup models, cost limits, Overview delivery rows, shared repo workflow folders, custom phase types beyond work/review, setup commands.
- **Tests:** all tests listed in `deliver.md` section 11, in `src/test/deliver.test.ts`.
- **Rough size:** ~1,800 LOC production + ~1,000 LOC tests.

### Milestone 2: Finishing and comfort (still no GitHub) — implemented

- **What the user can do afterwards:** merge an approved delivery locally after explicit consent or with opt-in automatic merging; configure ordered backup models that switch on clear quota/auth/unavailable errors; set an optional cost limit; see compact delivery rows in Overview.
- **Done:** gated local merge engine (all gates in code: every review phase approved this commit and brief version, checks passed on it, target contained in it, not paused, no open question, explicit user consent in words, key press or `/project deliver merge`; strict fast-forward of the exact approved commit, never `mergeWorktree()`; dirty/switched user folder blocked with instructions; target moved goes back to the work thread, rechecks and re-confirms in the same round; crash between merge and save finishes cleanly and never merges twice; clean up only after merge without deleting unmerged work); opt-in `autoMerge` (off by default, requires the user's own approval on the start card with no timeout and named clearly, never a file/model/timeout/brief alone); ordered `backups` per workflow/phase/reviewer (quota skips its provider and moves other members on it before their next run; never outside `-acp`; pinned model or nothing left waits for user); optional `maxCostUsd` (no default; running turns finish, then pause and ask; estimate at list price); Overview active delivery rows with user's phase names, narrow and mouse-safe; additive schema v5; tests for all of it.
- **Dropped for now:** the separate dependency setup command (checks still reuse `copyIgnored()` clones).
- **Out:** GitHub issues/PRs/CI, stacked PRs, shared repo workflows.

### Milestone 3: GitHub as an optional addition — implemented

- **What the user can do afterwards:** use a GitHub issue as the brief (read once, marked untrusted), enable GitHub in workflow.json or ask for it in chat to push the delivery branch (never force), open one PR, post each review as a PR comment with crash markers and size caps, wait for required/configured/all CI checks, and merge through `gh pr merge --match-head-commit` (squash default or `mergeMethod`) with M2 gates, explicit/auto consent, target/conflict rework and truthful handling of hand changes. `review` first on PR 40 works for forks too: comments only, never pushes or merges. Every public action waits on the start card with no timeout and names the repository, remote, actions and fork warning.
- **In:** `src/git/github.ts` and `src/supervisor/deliver-github.ts`; gh and git with fixed argv, no shell, text through stdin; issue/PR input, idempotent PR creation and review comments with markers and length cap; public text sanitization; CI gate polling with growing pauses and required/`ciChecks`/all; new statuses `publishing` and `ci`; additive `work_orders.github_json`; merge gate integration; M2 rework for conflicts/up-to-date; network retries then ask; tests including fake `gh`, local bare repositories, forks, protected branches, flaky network and a crash between every external action and its save.
- **Out, later:** stacked PRs, several issues in one delivery, shared repository workflow folders with trust acceptance, hosts other than GitHub, releases/tags/publishing.

### Milestone 4 (later if usage asks): custom phase types and richer handover

- Add phase types beyond `work`/`review` only if real workflows need them (for example data-processing phases with their own handover rules), keeping joint handover, approval, consent and merge in code.

## 3. PR Strategy Recommendation

**Recommendation: 3 sequential PRs (PR 1 = M1 → merge → PR 2 = M2 → merge → PR 3 = M3), NOT one giant PR and NOT a simultaneous 3-PR stack.**

Why:
- **Why not 1 PR?** All three milestones together are ~3,200–4,000 LOC of production code plus ~2,000 LOC of tests across every layer of the system. With two reviewers doing up to 5 rounds and testing the real build, one PR would bury subtle bugs in state transitions, crash recovery, and consent gates.
- **Why not a simultaneous stack?** Because `dist/` is committed (`AGENTS.md`), every review-round edit to PR 1 forces rebases, `dist/` rebuilds, and re-reviews on PR 2 and PR 3. That is real overhead with zero benefit here.
- **Why 3 sequential PRs is the sweet spot:**
  1. Each PR stays reviewable (~1,000–1,500 LOC) and isolates one clean risk surface: **PR 1** = state machine, direct handoffs, joint handover, checks; **PR 2** = GitHub I/O, merge gates, consent, crash idempotency; **PR 3** = planning, stacked PRs, backup models, Overview UI.
  2. Each PR is immediately usable and safe on `main`.
  3. Once PR 2 merges, you can dogfood `/project deliver` on real work (including PR 3!) and adjust M3 based on real experience.

---

## 4. Open Decisions for the Coordinator

All ten recommendations below were accepted. The workflow-first design further settles: phases/prompts/reviewer config from workflow folders; fixed statuses with no phase names; reviewers as number or list with model/effort/focus; per-delivery per-phase overrides with source tracking and no-timeout approval when the coordinator chose values; coordinator may write workflow files and is told mistakes naming file and field; the coordinator tool exposes `phaseOverrides`.

1. **Sequential PRs vs. live stack.**
   *Recommendation:* **3 sequential PRs** (merge M1, then branch M2, then M3) to avoid `dist/` conflict churn during multi-round reviews.
2. **Peer messaging rule vs. joint handover.**
   *Recommendation:* Allow `reviewer ↔ reviewer` anytime and `implementer ↔ reviewer` during `fixing`; refuse `reviewer → implementer` **only during `reviewing`** (fixing §12's internal contradiction); scope `PEER_LIMIT` per round and escalate to coordinator if tripped.
3. **Subcommands and flags under `/project deliver`.**
   *Recommendation:* Keep only **5 control subcommands** (`status`, `pause`, `resume`, `stop`, `merge`, with optional `D01`) plus `/project deliver <request | #issue | T12>`, and **drop all 9 CLI flags**, `setup`, and `instructions` (fold instructions into Overview → Context and preferences into chat).
4. **Drop `designing` (`submit_design`) and reviewer-contradiction sub-state.**
   *Recommendation:* **Drop both.** M3's `planning` stage covers risky/unclear pre-build design, and direct peer messaging during `fixing` covers reviewer disagreements.
5. **Drop price-based model selection (§14 #2) and default `maxCostUsd` (§14 #3).**
   *Recommendation:* **Drop both.** Reuse the coordinator's existing model choice + user/saved preferences + availability/non-ACP/effort validation; keep `maxCostUsd` opt-in (unset by default).
6. **Storage path and deferring repo `.pi/deliver/` instructions.**
   *Recommendation:* Store user defaults in `<projectsRoot>/deliver/` (not `~/.pi/agent/pi-projects/deliver/`) and defer shared repository `.pi/deliver/` instructions + trust acceptance beyond M3.
7. **Start card UI (`e change`).**
   *Recommendation:* Chat summary + `ctx.ui.select` with 15s timeout (`Start now` / `Change in chat` / `Cancel`, matching `askModel`) instead of a custom interactive TUI form editor.
8. **Delivery questions in `decisions` table.**
   *Recommendation:* Keep `decisions.thread_id NOT NULL` (attached to the delivery's primary thread) and add nullable `work_order_id` + `source = 'work_order'` so migrations stay additive and existing viewers/consent checks work unchanged.
9. **Defer `DeliveryApp` Rex tab and mid-delivery size escalation.**
   *Recommendation:* **Defer both** until real usage of Overview grouping + `/project deliver status` + Context artifacts proves they are needed.
10. **Clean-worktree checks vs. dependency installation.**
    *Recommendation:* Reuse `copyIgnored()`'s APFS `node_modules` clone in the detached check worktree and run `checks.setup` only when configured and needed (no clone or lockfile changed).
