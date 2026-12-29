# Design: select text and add a comment (#6)

**Status:** thread tabs and main-chat comments are implemented; Overview selection is still deferred. **Recommendation:** build select-and-comment on the selection that Pi/pi-tui already owns, not on Rex's terminal selection. Both the Pi Projects thread tabs and Pi's main chat use public pi-tui methods, so no Pi core change is needed.

The user's request is to select a block of text, add a short comment in a small input bubble, and insert the quoted text plus comment into the prompt. Today selecting text copies it and shows no comment step. The design below separates what was tested on this machine from what is assumed or only documented.

## What exists today (tested)

### Versions inspected

| Component | Version / details | How checked |
| --- | --- | --- |
| Rex server | 1.0.1, commit `fd6318a2`, API revision 31, built 2026-12-03 | `rex version --json` |
| Rex app client | 1.0.2, one connected app client | `rex client ls`, `rex client inspect` |
| Pi CLI | 1.12.0 | `pi --version` |
| `@earendil-works/pi-tui` | 1.12.0 | package metadata and source |
| `@earendil-works/pi-coding-agent` | 1.12.0 | package metadata, docs and source |
| Pi Projects | `d1825e5` on `origin/main` | worktree for this spike |

No Rex settings or open panes were changed. `rex config check` reports the user's `~/.config/rex/init.lua` has 2 bindings and 2 actions (both from `rex-sidecar`), 0 modes, 0 settings. Those were left alone.

### Rex: what it exposes

Tested read-only commands:

- `rex block types` lists only filesystem, onboarding, terminal shell, dial tunnel and listen tunnel. There is **no comment/input block type**.
- `rex actions` (server actions) has no selection/comment action. It does include `com.superlogical.terminal.clipboard_read`, `write`, `format`, `modes`, `process` and other terminal methods.
- `rex -C <client> actions` (Rex app actions) includes:
  - `pane.copy`, `pane.select_all`, `pane.paste`
  - copy mode: `pane.copy_mode.enter` (default `shift+cmd+c`), `.exit`, `.move`, `.select`, `.swap_ends`, `.yank`, `.search`, `.find`, `.count`
  - `client.setting.terminal.selection.copy_on_select` (and selection colour/corner settings)
  - There is **no comment/quote action** and no action that returns selected text.
- `rex api list` has **no `session.prompt` or `session.cancel_prompt`**. `rex api describe session.prompt` and `session.cancel_prompt` both fail with "API method not found". Rex's reference docs tag those as snapshot-only; this server (API revision 31) does not expose them. `com.superlogical.terminal.clipboard_read` is present, with `clipboard_written` as its event source. Per `rex api describe`, it reads short-lived copies (about one minute) that a program in a given terminal block copied via OSC 52; it is not an arbitrary OS clipboard read and not a Rex native selection.
- `rex events` streams events; the Rex Events reference documents event types including `terminal.selection_copied` ("You finish selecting text with the mouse"; fields `text`, `id`, `bytes`; `blob_read` when the text is too large) and `terminal.clipboard_written` ("The program writes to the clipboard"; field `text`). Pi Projects already streams `rex events -s BLOCK --json` in `src/rex/adapter.ts`. These event fields were read from the docs, not triggered: triggering a real mouse selection in the user's live pane would interfere with their panes.
- Custom UI exists in Lua: `rex do -e` reports `rex.ui.input` and `rex.ui.pick` as functions (`rex do` probe, no prompt shown). The docs say these work only inside a custom action's `run` function, are invoked from the command palette or `rex do`, ask every connected app, and are not anchored to selected text. Testing a live prompt was deliberately skipped because it would pop up in the user's open Rex app.
- `rex keymap` / `client.keymap` showed only the user's two sidecar bindings (`shift+cmd+e`, `shift+cmd+y`); built-in action shortcuts are in the app action list/docs, not in that keymap output.
- The app has selection settings (`copy_on_select`, colours, animation), but their current values were not inspected or changed.

**Rex conclusion so far:** Rex has rich terminal-native copy/copy-mode/clipboard support and a selection event for **Rex's own** mouse selection. It has no comment/quote API, no comment block, no public selected-text getter for actions, and no available server prompt on 1.0.1. Its Lua input prompt is a command-palette prompt, not a bubble anchored to a selection.

### Pi and pi-tui: what they expose

Source and type definitions in Pi 1.12.0:

- Pi defaults to `tuiMode: "fullscreen"` and `fullscreenCopyOnSelect: true` (Pi settings docs). In fullscreen, Pi creates a `TuiAltScreen` (`dist/modes/interactive/tui-renderer.js`), with `copySelection` wired to Pi's native clipboard copy. Pi's copy behavior in 1.12.0 (`interactive-mode.js:2649,2778,5869` and `core/keybindings.js`): `app.message.copy` defaults to `ctrl+x` and copies the active fullscreen selection only when copy-on-select is off and a selection exists; otherwise it copies the last assistant text. `/copy` always copies the last assistant text. (`tui.input.copy` is a TUI keybinding, default `ctrl+c`, described as "Copy selection"; in Pi's editor it is swallowed with the comment "Ctrl+C - let parent handle (exit/clear)", not the main-chat copy command.) No select/comment/quote flow exists in 1.12.0.
- `TuiAltScreen` owns mouse selection in fullscreen: press/drag selects, double-click selects a word, triple-click a line, release copies when `copyOnSelect` is true; unhandled primary-button presses start selection. Components can handle or capture mouse events before selection.
- Public `TuiAltScreen` selection API: `hasActiveSelection()`, `copyActiveSelectionToClipboard()`, `resetTextSelection()`, `getCopyOnSelect()/setCopyOnSelect()`, `flash()`. Constructor options include `copyOnSelect`, `copySelection(text)`, `mouse`, wheel/search/link options. There is **no public getter for the selected text or its coordinates**, and no "selection finished" event. Internally `getActiveSelectionText()` and `getSelectionBounds()` exist, but they are not part of the exported type definitions.
- The Pi extension UI (`ExtensionUIContext`) has `select`, `confirm`, `input`, `editor`, `notify`, `custom` (including overlays with anchors/margins/dynamic options), `setEditorText`, `pasteToEditor`, `getEditorText`, `onTerminalInput` and widgets. It has no separate selection API, but a widget factory receives Pi's `tui` object: in fullscreen it is the `TuiAltScreen` with the public methods above, so an extension can check `hasActiveSelection()`, copy the current selection with `copyActiveSelectionToClipboard()`, and read the just-copied text with `getNativeClipboard().getText()`. No private fields are needed.
- In RPC mode, `ctx.ui.custom()` returns `undefined` and `onTerminalInput()` is a no-op (Pi docs). Worker threads run in RPC mode. The Overview and thread tabs are not Pi interactive instances at all; they are Pi Projects viewers (`pi-project-view`) drawing with `TuiAltScreen`.
- `@earendil-works/pi-tui` exports `getNativeClipboard()` (read/write text where the platform supports it). Pi's own `copyToClipboard` is exported from the package; plain-text clipboard read is not exported from the package root.

Tested with a small fake-terminal harness against `@earendil-works/pi-tui` 1.12.0:

- Simulated SGR mouse press/drag/release over `TuiAltScreen` selected text and called the injected `copySelection(text)` with the exact selected substring; ANSI styling was stripped and trailing spaces trimmed.
- With `copyOnSelect: false`, release did **not** call `copySelection`; `copyActiveSelectionToClipboard()` did.
- With no `copySelection` option, release wrote the OSC 52 escape sequence to the terminal (the default copy path).
- An input listener added after `TuiAltScreen` was constructed saw **none** of the mouse sequences: the TuiAltScreen viewport listener consumes them first. Pi extensions' `onTerminalInput` therefore cannot observe Pi's fullscreen mouse selection.
- A component's `handleMouse` on press/drag can claim the gesture before selection; if it does, TuiAltScreen does not start a selection. If it does not, selection proceeds.

Tested in a real Pi 1.12.0 in a pseudo-terminal (fullscreen, Pi's own native clipboard, temporary agent/session folders; Pi 1.11.0 also has the same public `TuiAltScreen` methods):

- An extension shortcut that obtained `tui` from the widget factory and called only `tui.hasActiveSelection()`, `await tui.copyActiveSelectionToClipboard()` and `getNativeClipboard().getText()` read exactly the mouse-selected text (`alpha bravo`) from a real SGR drag.
- The selection stayed active across the shortcut press (`hasActiveSelection()` was true before and after, and the highlight stayed on screen), so pressing the shortcut does not clear the selection first.
- The same worked while the coordinator was still streaming an answer, and `copyActiveSelectionToClipboard()` + clipboard read returned the exact current selection, never old clipboard content. The tests restored the user's clipboard afterwards.
- Therefore the main-chat flow can live in pi-projects using only public functions; copying the selection to the system clipboard and reading it back is the supported way to obtain the selected text.

### Pi Projects viewer: what it does today

From `src/viewer/base-app.ts`, `thread-app.ts` and `overview-app.ts`:

- `BaseApp` creates `new TuiAltScreen(options.terminal)` with no options. That means defaults apply: mouse selection is on, copy-on-select is on, and copying uses the default OSC 52 path with a "Copied!" flash. The viewer does not read or use the selected text.
- `ThreadApp` uses a `VStack`/`HStack` layout with scroll views and its own `Lines` components. Its divider has `handleMouse` that captures drag to resize columns. The reply flow is `BaseApp.edit()` in the footer editor, followed by `reply_thread`; drafts survive Escape.
- `TuiAltScreen.showOverlay(component, options)` is available to the viewer (anchor/row/col/margins/size/visibility), so the viewer can render a small floating input without a separate Rex block.
- `OverviewApp`'s body handles left-button `press` to select rows. Because it consumes the press before TuiAltScreen's selection handler, text selection on Overview rows will not start. (Source-read; not separately exercised in a live viewer.)
- No viewer code reads the clipboard or listens to Rex selection events today.

### Assumed, not tested

- That a real mouse selection in a live viewer or Pi app behaves the same as the fake-terminal harness (expected, but not driven in the user's live panes).
- Whether Rex emits `terminal.selection_copied` reliably for selections made in a pane that is not capturing mouse, and whether copy-mode yank emits it. The docs tie it to mouse selection; copy-mode yank is not documented as emitting it.
- Whether Rex's native selection is reachable while Pi/viewer captures the mouse (presumably via a terminal modifier override such as Shift+drag, or after leaving Pi fullscreen). Not tested to avoid disturbing live panes.
- Whether the viewer's OSC 52 copy lands in the system clipboard in this Rex build. The user reports selecting currently copies, but the clipboard contents were not read or changed during this spike.
- Whether a `rex do` script (as opposed to a custom action) can show `rex.ui.input`; docs describe custom actions and `rex do`, but no live prompt was shown.
- Pi's actual user settings for `tuiMode`/`fullscreenCopyOnSelect` were not read; the defaults above are from Pi's docs.
- Multi-line selection, wrapped lines, wide characters/emoji and scroll during drag in a real terminal; the fake harness exercised a short single-line selection only.

## Options

### A. Build on Pi/pi-tui's own selection (recommended)

Use the selection that `TuiAltScreen` already owns in both Pi fullscreen and the Pi Projects viewer. Capture the selected text and let the user add a comment in a small overlay/editor, then insert `> quote` plus the comment into the prompt (main chat) or the thread reply editor (viewer).

- **For the viewer (can ship now, thread tabs first):** pass a `copySelection` callback to `TuiAltScreen` that records the selected text and still performs the existing copy; when an active selection is known, offer a "comment on selection" key; open an overlay input (or footer editor); on submit, append the formatted quote + comment to that thread's reply draft without discarding existing draft text. This needs no Rex or Pi core change, only pi-projects. It cannot anchor the bubble to the selection start/end without a public selection-bounds API, so the first overlay would be centered or bottom-anchored.
- **For Pi's main chat (implemented in pi-projects):** take the `tui` object the status widget already receives, check `mode === "fullscreen"` and `hasActiveSelection()`, call `copyActiveSelectionToClipboard()` and read the freshly copied text with `getNativeClipboard()`. Open an overlay comment box, then append the formatted quote + comment to Pi's input box with `setEditorText`, keeping existing text and sending nothing. No Pi core change is needed; no Pi Projects fork of the chat UI and no private fields. Where it cannot work (not fullscreen, no readable local clipboard such as over SSH, copy/read failure) it says so in one line.
- **Pros:** matches the actual mouse ownership; exact selected text; no clipboard round-trip; works with existing copy-on-select; reuses TuiAltScreen overlay/editor; no user Rex config changes; can be tested with Pi's fake-terminal style.
- **Cons:** the main-chat flow needs a clipboard round-trip and therefore a readable local clipboard (not over SSH); anchoring a bubble at the selection needs a small pi-tui API addition; Overview rows currently consume mouse presses and need a mouse-handling tweak before selection works there.

### B. Rex-native selection + `terminal.selection_copied` + Rex prompt/floating block

Listen to `rex events` for `terminal.selection_copied`, then ask for a comment through `rex.ui.input` (custom action) or open a small floating Rex block, then deliver quote + comment to Pi or the thread.

- **Pros:** works for any Rex pane/application, not just Pi; Rex already has copy mode, selection settings and a selection event; a custom action can show a command-palette text prompt.
- **Cons:** Pi fullscreen and both Pi Projects viewers capture the mouse, so Rex's native selection is not the normal path there; `selection_copied` is documented for mouse selection, not copy-mode yank; Rex has no selected-text getter for actions; `rex.ui.input` needs a custom action in the user's `init.lua` (and cannot run from an event handler), asks all connected apps, and is a palette prompt rather than a bubble; `session.prompt` is not present on the installed 1.0.1 server; a floating Rex block is a real pane/block (focus stealing, layout), and inserting its result into Pi's prompt still needs an IPC/keystroke bridge. It would also require the user's Rex settings/config to change.
- **Verdict:** not the primary path for #6. Keep Rex as the terminal/clipboard host; revisit only if selecting text outside Pi apps becomes a goal.

### C. Clipboard-based quote shortcut

Leave selection copy exactly as it is. Add a shortcut in Pi/pi-projects that reads the clipboard (`getNativeClipboard()` for the OS clipboard; Rex `clipboard_read` is only for a program's short-lived clipboard write on a specific terminal block, not the OS clipboard or Rex native selections), wraps it as a quote, asks for a comment, and inserts it.

- **Pros:** tiny; works in any pane/application that copies on selection; no change to selection internals or Rex config.
- **Cons:** relies on OS clipboard state (stale/overwritten content, large selections, clipboard permissions on remote hosts); Rex `clipboard_read` does not cover arbitrary OS clipboard text or native selections; no link to the selection/coordinates or source pane; selection still overwrites the clipboard; not really "select opens a comment bubble."
- **Verdict:** reasonable fallback if Pi's selection API cannot be changed, not the preferred design.

### D. Quote a whole message/entry instead of arbitrary text

Add a keyboard action that quotes a timeline item or a chat message into the reply/prompt editor, with a comment field.

- **Pros:** robust and keyboard-only; no mouse selection, ANSI stripping or clipboard concerns; structured context (thread/message id) is easy to include.
- **Cons:** does not satisfy arbitrary block selection (part of a line, part of a tool output); a separate UX from the user's Claude/Codex example.
- **Verdict:** useful later as an addition, not a replacement for selection quoting.

## Ownership

| Layer | Responsibility for #6 |
| --- | --- |
| **Rex** | Terminal host, mouse capture, native clipboard, copy mode. No change required for the recommended path. Optional future work only if non-Pi panes need selection-driven actions. |
| **pi-tui** | Owns mouse selection and copy-on-select. 1.12.0 (and 1.11.0) already has the public `hasActiveSelection`/`copyActiveSelectionToClipboard`/`resetTextSelection` methods and `getNativeClipboard`, which is enough for the thread tabs and main-chat comment flow without private fields. |
| **Pi (`pi-coding-agent`)** | Owns the main chat prompt/editor and creates the fullscreen `TuiAltScreen`. No Pi change is needed for select-and-comment: extensions reach the selection through the public `TuiAltScreen` methods on the widget's `tui` object and insert text with `setEditorText`/`pasteToEditor`. Do not rely on private-field casts. |
| **Pi Projects** | Owns the Overview, thread viewers and the main-chat comment wrapper. Thread tabs format quotes into reply drafts; the coordinator chat shortcut uses `TuiAltScreen` + `getNativeClipboard` + `ctx.ui.custom` overlay + `setEditorText`. Overview selection changes are deferred. No Rex settings changes. |

## Recommended design

1. **Selection source:** Pi/pi-tui selection in fullscreen and in the viewer, not Rex native selection.
2. **Thread tabs (first slice, pi-projects):**
   - Pass `copySelection` to the viewer's `TuiAltScreen` to remember the latest selection text while keeping the existing copy-on-select and "Copied!" behavior.
   - Only treat remembered text as current while `tui.hasActiveSelection()` is true. Clear the remembered text when the selection is cleared or replaced, so pressing the comment key after a click or `resetTextSelection()` cannot quote stale text.
   - When an active selection exists, show a hint (for example `[c] comment`); pressing it opens a small `TuiAltScreen.showOverlay` input (or the existing footer editor) with a one-line/multiline comment field.
   - On submit, build:
     ```text
     > selected line 1
     > selected line 2

     comment text
     ```
     and append it to the thread's reply draft without discarding any existing draft text (a blank line separates existing draft text from the new block), then open/focus the reply editor at the end so the user can revise and send with Enter. Escape cancels without changing the draft or selection.
   - No automatic send: the existing reply editor and Enter remain the send step.
3. **Overview and other panes (deferred):** Overview rows currently consume mouse `press` to select rows, which prevents text selection; making row selection use `click` is a separate follow-up. No Overview changes in the first slice.
4. **Main Pi chat (implemented in pi-projects):** with a project open, a shortcut on the main editor checks the fullscreen `tui` from the status widget, requires an active selection and a readable local clipboard, copies the selection with `copyActiveSelectionToClipboard()`, reads the new clipboard text with `getNativeClipboard()`, opens the shared small comment overlay, appends the quoted lines (`> `) plus comment to the end of Pi's input box with `setEditorText` (keeping existing text, never sending), clears the selection, and on `Esc` changes nothing. Repeating accumulates quotes; `Enter` in Pi's input box is still the only send step. It says `Select text first` without a selection and one line where it cannot work (not fullscreen, no readable clipboard or copy/read failure).
5. **Anchoring (later):** once pi-tui exposes the selection bounds, position the comment overlay near the selection end using `showOverlay` row/col/offset. Until then a centered or bottom-anchored overlay is acceptable and avoids relying on private fields.

## First slice and acceptance criteria (pi-projects only)

Scope: thread tabs only (`src/viewer/thread-app.ts` / `base-app.ts`), plus tests. No Overview, Rex, Pi core, or config changes.

Acceptance criteria:

1. A mouse drag selection in a thread tab still copies selected text as today (with copy-on-select on) and records the selected text without adding extra prompts to normal selection.
2. With an active selection, the footer/hint shows a comment affordance (proposed key: `c` in a thread tab; `c` is free there). With no active selection, `c` does nothing or reports "Select text first"; existing keys keep their behavior.
3. Pressing the comment key opens a small input overlay/editor. Typing a comment and submitting (Enter) appends the quoted selection and comment to the thread's reply draft (preserving any existing draft text), opens/focuses the reply editor, and leaves sending to the user.
4. The quote preserves line breaks, strips ANSI styling, trims trailing spaces per line, and prefixes each quoted line with `> `; the comment follows after a blank line. Empty comment submits nothing (stays open or closes without modifying the draft, consistently).
5. Escape cancels the comment input, leaves the existing reply draft unchanged, and preserves normal viewer input; `q` does not quit while typing in the comment input.
6. Selection/comment input does not break divider drag resizing, mouse clicks, scrolling, or existing reply drafts; narrow/short panes render the overlay without overflow.
7. Tests cover: simulated SGR drag + comment key + typed comment + Enter inserts the quoted block with comment; appending to an existing reply draft preserves its text; Escape cancels; no-selection key has no effect; clearing a selection and pressing `c` does not quote stale text (`hasActiveSelection()` is checked); multi-line selection quoting; existing viewer tests and full test suite pass; `npm run build` passes.
8. Document the feature in README/HELP/CHANGELOG only when implemented, not in this design spike.

Open questions for the user (only if they want to decide before implementation): preferred keybinding for commenting, and whether submitting should only fill the reply editor (recommended) or send immediately.
