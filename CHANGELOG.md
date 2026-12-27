# Changelog

## Unreleased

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
