# Changelog

## Unreleased

- The Overview and thread tabs use the colors of the theme Pi is showing and follow changes while they are open, including the `system` theme, `light/dark` pairs and edits to the active custom theme. The colors go from the coordinator to the panes only; they are not project events and never reach a model. Without them the panes use the terminal's own colors, as before.
- New layout for both panes. The selected item has a full-width background and a bar, "Needs you" is the one filled label, headings are quiet, and progress and age line up in columns. Recent files moved below the active threads. Questions and errors wrap instead of being cut to one line, and short panes keep the model, the question and the keys in view.
- The bottom of each pane is one line with the main keys. `?` shows all keys, what the marks mean, and the project's default model, which is no longer in the Overview header. All shortcuts work as before.

- Changes to the project's state and note list no longer rewrite the start of the prompt on models that take no system messages mid-conversation. They are sent as short `<project-update>` blocks, marked as project data and not as user words or approval, at the point where Pi recorded them, for every model, in the coordinator and in threads. This is worked out from the session itself, so it holds after a resume, `/reload` or compaction. A note list or supervisor that cannot be read for a moment is no longer taken as a deletion.
- Notes can be retired with `retire_memory`, by the coordinator and by threads. A retired note leaves the index and Overview, and its contents are kept in `memory/retired/`. The slug `index` is now refused, because it would overwrite the list on disks that ignore case. Agents are told to keep only lasting facts in memory and to check affected notes when a thread is resolved.
- Finished-thread wakes, failures and answers typed in a thread's tab now wait until the coordinator's current turn has ended, so that it always acts on the current state. A wake is dropped if its thread is resolved in the meantime.
- Resolving or reopening a thread while the coordinator is idle no longer stops Pi's idle cache warming.

- The coordinator can now keep a short top-level progress list with `update_progress`, separate from per-thread checklists and optionally linked to threads. It appears as a progress block at the top of the Overview pane, persists in the project's data across reloads and restarts, shows nothing when there are no items, and caps and wraps its lines in narrow or short panes so the thread list stays in view. `/project status` also shows it, and the coordinator policy says when to create and update it.

- Pi Projects now requires Rex. `/project init` and `/project open` verify that Rex is installed, running, and that Pi is inside a Rex pane before starting a supervisor or binding the project; without Rex they print install/start/open steps and leave projects and their data untouched. A saved project session started outside Rex declines to rebind with the same message. README, `/project help` and the architecture notes now state that Rex is required.

- Quitting Pi now closes the open project's Overview and thread panes, while the supervisor, threads and background jobs keep running. Reloading or switching sessions keeps the panes, and `/project open` brings them back. A supervisor that is unreachable does not delay quitting.

- The coordinator now picks a model and thinking level for each new thread to fit the work, choosing only from the models shown in its state and recording a one-line reason when it does not use the project default. A specific model or effort requested by the user takes priority, and the reason appears in the start receipt (wrapped so model, effort and reason stay visible), coordinator state and thread header. A new `askModel` option asks you about an uncertain model or effort choice and starts with the proposal after about 10 seconds without a reply; cancelling the prompt does not start the thread, and the timeout applies only to model or effort choice, never to permissions, approvals or pending questions. You can override a thread's model or effort at any time with `set_thread_model`, `/model <provider/id> [thinking level]` or `/model default` in a viewer reply box, `/retry --model` or `/newtask --model`.

- New projects no longer store the coordinator's current model as the project default. They start with Pi's default model and say so when opened; existing projects keep their stored default until changed. `/project model` with no arguments shows the default and opens a picker in the TUI, accepts `provider/id` to set it, and accepts `default` to reset it. Resetting applies Pi's default on the next run of threads that inherit the project default, including idle workers and restored sessions, without changing thread-level overrides. If Pi settings name no default model, a fresh session's resolved default is remembered, and a restored session otherwise fails with an actionable error instead of silently reusing an old model. Project settings are only read when the worker is actually trusted for its folder. The project default is visible in `/project status` and the Overview. Thread headers, the coordinator state and start receipts show whether a thread uses its own model or inherits the project default.
- Report and question cards are now display-only entries and stay out of the coordinator's model context. The coordinator state carries pending questions and the start of each open thread's latest report (with `inspect_task` for the full report). Failures and answers typed in a thread's tab still wake the coordinator with the details, the batched finish or self-resolve wake keeps its behaviour, and user resolve and reopen actions still reach the coordinator on its next turn without waking it.
- Plain approvals in project chat now answer a sole pending permission or question, binding to the questions open when the user wrote the message, and map to a one-off or simple allow option. Session, always, project and time-limited scopes are used only when the user names them. Negations, mixed replies and approvals attributed to anyone but the user still need confirmation or are refused.
- The coordinator is now woken in one batched turn when threads finish with a report and become idle, or resolve themselves. Wakes are tracked durably by the supervisor: stale wakes are cancelled when a thread is resolved or starts another run, pending wakes survive a coordinator reload or reconnect, and a running older supervisor is handled until it restarts. Its policy owns the loop: it checks finished threads, resolves complete ones with `resolve_task`, routes follow-up work, and leaves threads open while another thread is still reviewing or waiting on them. The coordinator state marks why a thread cannot be resolved yet, such as an open question, running job, or worktree choice.

- Use `/reopen T12` in chat, or `D` to resolve and `R` to reopen or retry in Overview and thread tabs. User resolutions and reopens appear in coordinator chat without waking the model.

- Long AGY and other ACP runs no longer get a progress reminder that could replace their report. The coordinator sees when an idle thread sent a report, without marking it resolved.

## [0.8.0-beta.1] - 2026-12-27

First public beta.

- A coordinator in your Pi conversation starts worker threads, passes on your messages and brings back reports and questions.
- Threads can work in the project folder, in their own git worktree, or in a private scratch folder.
- Background jobs keep running while a thread is idle, and after you close Pi.
- Overview and thread tabs in Rex. Without Rex, use `/project status`.
- Threads on an outside agent, such as AGY, no longer do each message twice.
- Closing a project and opening it again at once works reliably.
