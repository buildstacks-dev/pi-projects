---
name: rex
description: Control the Rex terminal (panes, tabs, sessions, reading or typing in another pane). Use when the user asks for terminal layout work that Pi Projects' own commands do not cover.
---

# Rex

Pi Projects already opens its own panes. Use `/project overview` for the Overview pane, and Enter on a thread in it for that thread's tab. Do not close or rearrange those panes unless the user asks.

For anything else, read the instructions that ship with the installed Rex. They match its version, so do not rely on remembered flags:

```bash
rex skill show
```

If `rex` is not on PATH, use the full path:

- macOS: `"/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex" skill show`
- Linux: `~/.local/bin/rex skill show`

Never run `Rex.app/Contents/MacOS/Rex`. That is the graphical app, and it hangs when called from a shell.

You are inside Rex only when `REX_BLOCK` is set. `rex whoami` also succeeds elsewhere, so it proves nothing.
