# Plan: cut CI usage without losing the checks that matter

**Changed after this plan was agreed (M346):** macOS no longer runs on a push to `main` either. It runs only with the label `test-all-os` or when the workflow is started by hand, because the project is already tested on the maintainer's Mac and a macOS job on every merge was using the free allowance.


**Status:** proposal, nothing changed. For the user to read. Written against `main` at the time of the branch.

## What it costs today

`buildstacks-dev` is on GitHub's free plan, and all 70 workflow runs so far report **zero billed minutes**. Nothing has been charged. The numbers below are real runner time, which counts against the free plan's monthly allowance (2,000 minutes for a free organization; macOS counts as 10).

From 24 jobs sampled across recent runs:

| Job | Average |
| --- | --- |
| Ubuntu | 3.0 minutes |
| macOS | 6.4 minutes |

Each pull request and each merge runs 4 jobs: Ubuntu and macOS, each with Pi 1.11 and 1.12. That is about **19 minutes per run, or 190 against the allowance** because of the macOS multiplier. A feature with three review rounds uses roughly **1,300 allowance minutes** before it is merged. At the recent pace the allowance would run out partway through a month, and jobs would then queue or be refused.

## What I propose

### 1. macOS only on `main` and when asked for

On a pull request, run only the two Ubuntu jobs. Run macOS when the branch is merged to `main`, when the pull request has the label `test-all-os`, or when someone starts the workflow by hand.

This matches how we already treat the results: a merge waits for Ubuntu, and macOS is checked afterwards. It removes about **85% of the allowance use**. The cost is that a macOS-only failure is found after the merge, as a red `main`, and fixed in a follow-up. That has happened once so far.

### 2. Cancel stale runs

Add `concurrency` with `cancel-in-progress: true`, grouped by the pull request, or by the branch for pushes. Pushing a fix then stops the run of the commit it replaces, instead of both running to the end. This changes nothing about which checks must pass: a merge waits for the run of the latest commit.

### 3. Skip docs-only changes

A change that only touches `*.md`, `docs/**` or `LICENSE` starts no run. The docs pull request used a full run, about 19 minutes, to check that no code changed.

### 4. Pin the two actions by commit

`actions/checkout` and `actions/setup-node` are referenced by tag. Pin each to its full commit, with the version in a comment, so a moved tag cannot change what CI runs. `permissions: contents: read` is already set and stays.

## What I would not change

- **Both Pi versions.** 1.11 and 1.12 have behaved differently, and the second job costs 3 minutes.
- **`fail-fast: false`.** One failure should not hide the others.
- **No cache.** `npm ci` takes about 1 second here, because the only dependency is TypeScript. Caching would add complexity for nothing measurable.
- **The 20 minute timeout.** Real jobs finish in 3 to 7 minutes, so it only catches a hung job.

## Security notes on the draft rules

Most of it is already how we work, or is covered above. A few items need a decision, and some do not apply:

- **Branch names.** Ours are `issue-N`, which match the issue. I would keep that rather than adopt `feat/` and `fix/`.
- **`pull_request_target`, secrets in logs, TLS checks, parameterized queries.** None of these exist in this repository. They are worth having as standing rules, not as tasks.
- **Dependabot.** There is no `.github/dependabot.yml`, and the only dependency is a dev dependency. I would add Dependabot only if you want automated update pull requests. Each one spends CI minutes, so I would not add it while cutting usage.
- **Required checks.** After this change, only the two Ubuntu jobs exist on a pull request. If you later add them as required checks in the branch protection rule, say so and I will match the workflow to the rule. GitHub skips a ruleset when it is changed in the same pull request, so that change should land on its own.

## How to check it

1. A draft pull request that changes code runs exactly two jobs, both Ubuntu, and both pass.
2. Pushing again cancels the first run.
3. A pull request that changes only a Markdown file runs nothing.
4. Adding the label `test-all-os` runs the macOS jobs.
5. After merging, `main` runs all four, and they pass.
