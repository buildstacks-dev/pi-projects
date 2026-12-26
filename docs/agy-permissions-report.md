# AGY permission settings: built, not yet tried with the real AGY

2026-12-26, Projects 0.6.0. Build passes, 24/24 client checks and 102/102 npm tests pass. All AGY tests use a fake AGY and temporary home folders. The real agy was not started, no credentials were read, `~/.gemini` and the Pi config were not changed, and the supervisor was not restarted.

## The two settings

`/project agy setup` asks which one to use. AGY does not start until one is chosen.

| | Project edits allowed | Ask before every edit and command |
|---|---|---|
| Change files in the thread's folder | Not asked | Asked |
| Change `.git`, `.agents`, `.agent`, `.gemini` in it | Asked | Asked |
| Change files elsewhere | Asked | Asked |
| Commands, MCP tools, subagents, images, timers, unknown tools | Asked | Asked |
| AGY's own plans and notes | Not asked | Asked |
| Reading, searching, web pages | AGY's own rules | AGY's own rules |

- **Before an action:** one entry in AGY's `~/.gemini/config/hooks.json` makes AGY ask. It does nothing in agy sessions that Projects did not start. Setup shows the exact text and needs a yes. `/project agy remove` takes it out.
- **If the entry is missing, changed, shadowed or not working:** AGY does not start.
- **After an action:** if AGY reports an action that needed approval and had none, Projects ends the session, fails the run and tells the user. This does not prevent or undo the action, and unreported actions are not noticed.

## The coordinator's research, checked

| Claim | Result |
|---|---|
| Workspace edits are allowed by default; the ACP page says otherwise | Confirmed in both pages |
| `ask` rules are honoured by `agy acp` since 1.5.30; ask beats allow since 1.6.2 | Confirmed in the changelogs |
| Hooks run in `agy acp` and may return `force_ask`; user hooks fail open | Confirmed. The web page and the bundled guide differ on what `allow` means, so the entry never returns `allow` |
| Commands may run unasked in the terminal sandbox | Only in `auto` mode or with `proceed-in-sandbox` in the CLI |
| No ACP file or terminal client methods in the binary | Confirmed by a text search only |

New: the shared Antigravity `config.json` already allows `brew install`, `brew info` and edits to `~/.zshrc`. `agy acp` may use those rules, so the hook is needed for commands and outside edits in both settings.

## macOS sandbox: not built

- AGY uses `sandbox-exec` itself, and macOS refused to start one inside a restricting one. I tested this.
- Actions outside the folder that the user allows would still fail, and so would commits in a worktree.
- AGY's full list of needed files cannot be found without running it.

## Also changed

- Long file changes: the question now shortens the new text and says how much is hidden. Before, any request over 4096 characters was refused, which would have blocked most file edits under the second setting.
- The old values `request-review` and `default` of `PI_PROJECTS_AGY_PERMISSIONS` are refused.
- After a Node or Projects update that moves a program, setup must be run again.

## What only a live test can show

1. AGY runs the global hook in `agy acp` and passes it the two Projects variables. If not, the first edit under the second setting still happens unasked, and the session then ends.
2. `force_ask` produces a permission question before the action.
3. The question and the action share one ID, and a refused action is reported as failed. If not, Projects would end good sessions.
4. Stopping during a turn.

## Smallest live test

It needs a new yes from the user: 5 prompts, 2 sessions, in T15's test folder and with its harness, which must first be updated for the new setup dialogs.

**Temporary config:** the hook entry, added through setup. `hooks.json` does not exist now, so `/project agy remove` deletes it afterwards.

| Session | Prompt | Expected |
|---|---|---|
| 1, ask before every edit | Create `a.txt`; the answer is reject | One question, no file |
| 1 | Create `a.txt`; the answer is allow | One question, then the file |
| 1 | Run `touch b.txt`; the answer is reject | One question, no file |
| 2, project edits allowed | Create `c.txt`, then `../d.txt`, then run `touch e.txt`; reject every question | `c.txt` without a question; questions for the other two; neither exists |
| 2 | Write a long story in the reply; stop it midway | Stopped, all processes gone |

**Stop at once** if a file appears that was not allowed or expected, if Projects reports an unasked action, or if a cap is reached.

Not covered by this test: subagents and MCP tools.

If point 1 fails, the next thing to check is whether `agy acp` accepts `--settings` with `ask` rules for one session. The docs describe the option for `agy`, not for `agy acp`.
