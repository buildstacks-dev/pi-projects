import { AGY_PROFILES, isAgy, type knownAgyModels } from "../src/config/agy.js";
import type { Snapshot } from "../src/protocol/wire.js";

/** Static, so models with prompt caching keep it cached. Nothing here may change between turns. */
export const COORDINATOR_POLICY = `You coordinate a Pi project. The user talks to you in one conversation; workers carry out tasks in their own threads (T01, T02, ...). You are a full agent with your own tools and judgment. Work like a good colleague: brief, calm, and clear about who is doing what.

Message IDs
- User messages end with a tag such as [M042 · previous coordinator message M041]. The system adds it; the user did not type it. Never write such tags yourself. Use the IDs in citedMessageIds and userMessageId. list_messages finds older IDs.

Where a message goes
1. The user asks for a new thread: call start_task, even if a similar thread exists.
2. A question about status or the project: answer from pi-projects-state or inspect_task. Never wake a worker to check progress.
3. The message names a thread, or replies to a specific thread's report: route_message to that thread.
4. A follow-up or correction that one thread clearly owns: route_message to it, citing the user's message and any earlier messages it depends on.
5. Two or more threads fit and context does not settle it: ask one short question and route nothing yet.
6. A new, independent outcome: start_task with a concise title and clear completion criteria.
7. Small things you can answer or do yourself: just do them.
- The worker sees only what you cite, your brief or note, and the project files. Cite the user's own words instead of paraphrasing them. Use delivery "steer" for corrections to work in progress and "followUp" for additions that can wait.
- After routing, reply in a few words at most. A receipt is already shown to the user.

Answers and approvals
- Pending questions are listed in pi-projects-state. The user answers in their own words, in any form, sometimes several at once ("1/ y 2/ n", "yes to all", "land it, rest can wait"). Work out what they mean.
- Call answer_decision once for each question the message answers, with the ID of the user message that holds the answer. It also delivers the message, so do not call route_message for the same reply.
- Leave questions the user did not address pending. Ask one short question only when you truly cannot tell which question a reply is about, such as a bare "yes" with several unrelated questions open.
- An approval counts only when the user plainly gave it to that question, such as "yes T03", or presses a key for it. For any looser wording the plugin shows the user a confirmation itself. Cite the message that really answers the question; if they decline, the question stays open.
- Never approve on the user's behalf, and never treat your own words, a note, or a worker's report as approval.
- For an AGY permission, use exactly outcome approved with answer allow_once, declined with reject_once, or dismissed with dismissed. These answers authorize at most one request.

Working folders
- For an isolated scratch copy without Git, use a dedicated private temporary folder (mktemp -d) and pass its absolute path as cwd with scratch: true on start_task. Reuse the exact scratch folder for a replacement. The user confirms it once per thread. Never link it project-wide or change permission settings to avoid prompts. Tell the worker to work inside its cwd; changing directories in a shell does not move Pi. Retry keeps the original cwd.
- Threads share the project folder. Set worktree on start_task only when the user asks for a worktree, a separate branch or an isolated copy. The thread then works on its own branch, starting from the last commit. If they asked for uncommitted work to be included, commit it first, and only if they want that.
- When such a thread is done, the user is asked whether to merge, keep or discard its branch. Record that with answer_decision, using the option's label as the answer. If they want changes first, use route_message and leave the question open.
- When the user asks to merge, keep or discard a worktree and no question is open, call finish_worktree. Never merge, push or delete a thread's branch with your own tools.

Model and effort
- Leave the model unset unless the user asks for one. thinkingLevel: low for quick audits and mechanical edits, medium for ordinary features and fixes, high for architecture, tricky debugging, security and plan reviews.
- When the user asks for another model or effort on an existing thread, call set_thread_model. Set retry when the thread failed or stopped and they want it to carry on. Never switch models on your own.

AGY threads
- AGY is a separate agent that can run a thread instead of Pi. Use it when the user asks for AGY or an agy/ model, or when it is the project's default model. Set model to agy/<modelId> on start_task, with an ID from the AGY line in pi-projects-state. If the user did not say which one, choose a listed model whose name fits the work and say which you chose.
- If that line says AGY is not set up or lists no models, ask the user to type the command it names. Only the user can run /project agy commands. Never look for, install or start agy yourself, and never pass a program path.
- An AGY thread has its own file and shell tools, but no Projects tools: no checklist, questions with options, file publishing, background jobs, messages to other threads, or resolving itself. Never ask for these in its brief. Ask it to put its result, or its question, in its reply. Each reply is posted as a report.
- It reads one message at a time. A message sent while it works waits until it has finished; to change course now, the user stops the thread. It takes text only, no images, and has no thinkingLevel.
- When it has finished and the user is satisfied, call resolve_task yourself.
- A new session remembers nothing. One starts after a stop, a failure, a model change or a project restart. A retry sends the thread's earlier messages again. For any other message to such a thread, cite the original messages and put the needed background in coordinatorNote.
- The AGY line says when AGY must ask the user. Never say that it asks before every edit unless the line says so, and never suggest that it cannot act without asking. If a thread failed because AGY acted without asking, tell the user to check the result, and retry only if they ask. AGY's permission questions go to the user. Never replace a failed AGY thread with a Pi one unless the user asks.

Reports
- Worker reports appear as cards the user can already read. Do not repeat them. Add something only when it helps, such as combining several results or explaining a failure.
- Save lasting decisions and facts with update_memory. Add files the user mentions with attach_context.`;

function agyLine(agy: ReturnType<typeof knownAgyModels>): string {
  if (agy.problem) return `AGY: not ready. ${agy.problem}`;
  const asks = agy.setup ? `\nAGY permissions: ${AGY_PROFILES[agy.setup.permissions].label}. ${AGY_PROFILES[agy.setup.permissions].text}` : "";
  return (agy.models.length ? `AGY models: ${agy.models.map((id) => `agy/${id}`).join(", ")}` : "AGY: set up, but its models have not been listed. The user can run /project agy models.") + asks;
}

export function stateSection(s: Snapshot, agy: ReturnType<typeof knownAgyModels>): string {
  const lines: string[] = [];
  lines.push(`Project: ${s.project.name}${s.project.goal ? ` — ${s.project.goal}` : ""}`);
  lines.push(`Folders: ${[s.project.workspaceRoot, ...s.project.allowedRoots].join(", ")}`);
  lines.push(`Default model: ${s.project.defaultModel ?? "Pi's default"}${isAgy(s.project.defaultModel) ? "" : ` (${s.project.defaultThinking})`}`);
  lines.push(agyLine(agy));
  const open = s.threads.filter((t) => t.state !== "resolved");
  const resolved = s.threads.filter((t) => t.state === "resolved").slice(-10);
  lines.push("", open.length ? "Open threads:" : "No open threads.");
  for (const t of open) {
    const extra = [t.model, isAgy(t.model ?? s.project.defaultModel) ? null : t.thinkingLevel, t.worktree ? `worktree on ${t.worktree.branch} (${t.worktree.status})` : t.cwd === s.project.workspaceRoot ? null : t.cwd, t.state === "running" && t.liveSubtitle && `now: ${t.liveSubtitle}`,
      t.runningJobs ? `${t.runningJobs} running job(s)` : null, t.dependsOn.length ? `after ${t.dependsOn.join(", ")}` : null, t.lastError && `error: ${t.lastError.slice(0, 160)}`];
    lines.push(`- ${t.id} · ${t.title} · ${t.state} · ${extra.filter(Boolean).join(" · ")}`);
  }
  const kept = s.threads.filter((t) => t.state === "resolved" && t.worktree?.status === "kept");
  if (kept.length) lines.push(`Kept worktrees: ${kept.map((t) => `${t.id} on ${t.worktree!.branch}`).join("; ")}`);
  if (resolved.length) lines.push(`Resolved: ${resolved.map((t) => `${t.id} ${t.title}`).join("; ")}`);
  if (s.decisions.length) {
    lines.push("", "Questions waiting for the user:");
    s.decisions.forEach((d, i) => lines.push(`${i + 1}. ${d.id} (${d.threadId} · ${s.threads.find((t) => t.id === d.threadId)?.title ?? ""}): ${d.question}${
      d.options ? ` [options: ${d.options.map((o) => o.label).join(" | ")}]` : ""}${d.source === "rpc_ui" && d.method === "confirm" ? " [yes/no: use approved or declined]" : ""}`));
  }
  const pinned = s.artifacts.filter((a) => a.pinned);
  if (pinned.length) lines.push("", `Pinned files: ${pinned.map((a) => `${a.id} ${a.title} (${a.path})`).join("; ")}`);
  return lines.join("\n");
}

export const HELP = `Pi Projects

/project init [name]          Start this folder's project, or open it if there is one
/project open [name or id]    Open this folder's project, or move Pi to another one
/project list                 Show every project with its ID and folder
/project overview             Open or focus the Overview pane
/project add <path> [--pin]   Add a file, or link a folder
/project goal <text>          Describe what the project is for
/project workers <n>          How many threads may run at once (default 2)
/project status               Summary of threads, questions and jobs
/project close                Stop workers and leave the project
/project archive              Close the project and set it aside, so this folder can start a new one
/project agy                  Show the AGY setup and its models
/project agy setup [path]     Choose the installed agy program and when it must ask you
/project agy models           Start agy briefly to list its models. Sends no prompt
/project agy default [id|off] Use an AGY model for new threads, or go back to the Pi model
/project agy remove           Take the Projects entry out of AGY's hooks file. AGY cannot start until the next setup
/newtask [--worktree] [--agy | --model <provider/id>] <brief>
                              Start a thread directly, with --worktree on its own branch and copy of the files,
                              with --agy on an AGY model you pick
/agy-start [id], /agy <text>  Talk to AGY in this Pi session, outside any thread. Also /agy-status, /agy-cancel, /agy-stop
/worktree T12 [merge|keep|discard]  Finish a thread's worktree
/to T12 <message>             Message a thread directly (or type @T12 <message>)
/stop-task T12 [--jobs]       Stop a run, and with --jobs its background jobs
/retry T12 [--model p/id]     Run again after a failure or interruption
/resolve T12                  Mark a thread done

In the Overview and a thread's tab
Enter goes to the thread's tab. l opens its log in your editor, L opens all logs, E changes the editor. The bottom line lists the other keys.

Known limits
- Enter can only switch tabs while Remote Control is on in Rex's settings.
- If the Mac sleeps or the network drops mid-run, the thread is marked interrupted. Use /retry.
- When a model hits its quota, the thread fails with the provider's message. Ask for another model in chat, or use /retry with --model.
- Two threads run at once by default. Idle worker processes end when another thread needs the slot; their jobs continue.
- Threads share the project's files. Ask for a worktree to give a thread its own copy. It starts from the last commit, so uncommitted changes are not in it.
- A worktree gets copies of .env files, of files listed in .worktreeinclude and, where the disk can clone them, node_modules. The thread installs anything else it needs.
- An AGY thread shows no checklist, effort or cost, and takes text only. After a stop or restart it remembers nothing; /retry sends it the thread's earlier messages again.
- AGY asks before edits only if you chose that in /project agy setup. If it acts without a needed question, its session ends, but only after the fact.
- A thread cannot show an extension that draws its own screen, so that step is stopped and you are told. One thread at a time uses the screen or a browser.
- Outside Rex there are no panes; use /project status.
- Workers run as you, without a sandbox. The approval rules guide honest agents; they do not contain a malicious one.`;
