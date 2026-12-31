# Design record: select text and add a comment (#6)

**Status:** shipped in thread tabs (`c`) and project chat (`Ctrl+\`). Overview selection and anchoring the comment box to the selection are still deferred. This is the condensed decision record; the full spike, including everything tested on this machine, is in git history.

## The decision

Build select-and-comment on the selection that Pi/pi-tui already owns (`TuiAltScreen`), not on Rex's native terminal selection. Both the thread tabs and Pi's main chat reach the selection through public pi-tui methods, so **no Pi or Rex change was needed**.

## Why not Rex-native selection

- Pi fullscreen and the Projects viewers capture the mouse, so Rex's own selection is not the normal path in these panes.
- Rex (server 1.0.1, API revision 31) has no comment/quote action, no selected-text getter for actions, and no `session.prompt`. Its Lua `rex.ui.input` is a command-palette prompt that requires a custom action in the user's `init.lua` and asks every connected app.
- A Rex-native path would also require changes to the user's Rex configuration.

Other options considered and set aside: a clipboard-only quote shortcut (relies on stale clipboard state, with no link to the selection) and quoting whole messages (keyboard-robust, but does not satisfy arbitrary text selection).

## What shipped

- **Thread tabs** (`src/viewer/base-app.ts`, `thread-app.ts`, `comment.ts`): the viewer passes a `copySelection` callback to `TuiAltScreen` that records the selected text while keeping copy-on-select. With an active selection, `c` opens a comment box; Enter appends the quoted lines (`> `) plus the comment to that thread's reply draft. Comments collect in the draft in the order added; `r` opens the whole draft to edit or delete before one Enter sends. Nothing sends automatically, and Esc changes nothing.
- **Project chat** (`extensions/chat-comment.ts`, registered in `extensions/projects.ts`): `Ctrl+\` reads the active fullscreen selection through the public `TuiAltScreen` methods (`hasActiveSelection()`, `copyActiveSelectionToClipboard()`, `resetTextSelection()`) and `getNativeClipboard()`, asks for a comment in a small bottom-centered overlay, and appends the quote plus comment to the end of Pi's input box with `setEditorText` — keeping existing text and sending nothing. It needs fullscreen mode and a readable local clipboard (not over SSH) and says so in one line otherwise; without a selection it says `Select text first`.

## Ownership

| Layer | Responsibility |
| --- | --- |
| Rex | Terminal host and clipboard. No change required. |
| pi-tui | Owns mouse selection and copy-on-select; the public selection methods used here already exist in Pi 1.11 and 1.12. |
| Pi | Owns the main chat editor; no change needed — extensions use the public `TuiAltScreen` methods on the widget's `tui` and `setEditorText`. Do not rely on private fields. |
| Pi Projects | The viewers and the chat shortcut above. |

## Still deferred

- **Overview selection:** Overview rows consume the mouse press to select rows, which prevents text selection there; switching row selection to click is a separate change.
- **Anchoring:** the comment box is bottom-centered; positioning it at the selection needs a public selection-bounds API in pi-tui.
