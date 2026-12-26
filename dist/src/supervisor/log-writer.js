import { copyFileSync, createReadStream, createWriteStream, linkSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import path from "node:path";
import { createInterface } from "node:readline";
/** Longer output is cut in the middle, so that one huge result does not bury the rest. The session file still has all of it. */
const MAX_LINES = 200, MAX_CHARS = 20_000;
const when = (at) => {
    const d = new Date(at);
    if (Number.isNaN(d.getTime()))
        return "";
    const two = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
};
/** Colors, cursor moves and other terminal codes make no sense in a file. */
const plain = (text) => text.replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-_])/g, "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
function shorten(text) {
    const lines = text.split("\n");
    if (lines.length > MAX_LINES)
        text = [...lines.slice(0, MAX_LINES / 2), `… ${lines.length - MAX_LINES} lines left out …`, ...lines.slice(-MAX_LINES / 2)].join("\n");
    return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS / 2)}\n… ${text.length - MAX_CHARS} characters left out …\n${text.slice(-MAX_CHARS / 2)}` : text;
}
function fence(text, language = "") {
    const body = shorten(plain(text)).replace(/\s+$/, "");
    const ticks = "`".repeat(Math.max(3, ...[...body.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    return body ? `${ticks}${language}\n${body}\n${ticks}` : "*(empty)*";
}
const quote = (text) => plain(text).trim().split("\n").map((l) => `> ${l}`.trimEnd()).join("\n");
/** The messages the plugin sends are XML. Markdown previews hide tags, so show them as labels. */
function unwrap(text) {
    if (!/^\s*<(task|relay|direct-message|decision-answer|peer-message|job-finished|project-system)\b/.test(text))
        return plain(text).trim();
    return plain(text).replace(/^[ \t]*<\/[a-z][\w-]*>[ \t]*$/gm, "").replace(/^[ \t]*<([a-z][^<>\n]*)>[ \t]*$/gm, (_m, tag) => `\`${tag.replace(/`/g, "'")}\`\n`)
        .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\n{3,}/g, "\n\n").trim();
}
const parts = (content) => (typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : []);
const textOf = (content) => parts(content).map((p) => (p.type === "text" ? p.text : p.type === "image" ? `[image ${p.mimeType ?? ""}]` : "")).filter(Boolean).join("\n");
function call(name, args) {
    if (name === "bash" && typeof args.command === "string")
        return fence(args.command, "sh");
    const long = Object.entries(args ?? {}).filter(([, v]) => typeof v === "string" && v.includes("\n"));
    const short = Object.entries(args ?? {}).filter(([k]) => !long.some(([l]) => l === k));
    const simple = short.filter(([, v]) => typeof v !== "object" || v === null), nested = short.filter((e) => !simple.includes(e));
    return [simple.map(([k, v]) => `- ${k}: ${plain(String(v))}`).join("\n"), nested.length ? fence(JSON.stringify(Object.fromEntries(nested), null, 2), "json") : "", ...long.map(([k, v]) => `${k}:\n\n${fence(v)}`)].filter(Boolean).join("\n\n") || "*(no arguments)*";
}
/** One line of a saved Pi session as Markdown, or nothing for bookkeeping. */
export function entryToMarkdown(e) {
    const m = e.message ?? {}, at = when(e.timestamp);
    switch (e.type) {
        case "model_change": return `*${at} · Model: ${e.provider}/${e.modelId}*`;
        case "thinking_level_change": return `*${at} · Effort: ${e.thinkingLevel}*`;
        case "compaction": return `## ${at} · Earlier conversation summarized\n\n${plain(e.summary ?? "")}`;
        case "branch_summary": return `## ${at} · Summary of another branch\n\n${plain(e.summary ?? "")}`;
        case "custom_message": return e.display === false ? "" : `## ${at} · ${e.customType}\n\n${unwrap(textOf(e.content))}`;
        case "message": break;
        default: return "";
    }
    if (m.role === "user")
        return `## ${at} · To the agent\n\n${unwrap(textOf(m.content))}`;
    if (m.role === "bashExecution")
        return `### Command by the user\n\n${fence(m.command ?? "", "sh")}\n\n${fence(m.output ?? "")}`;
    if (m.role === "toolResult")
        return `**${m.isError ? "Error from" : "Result of"} ${m.toolName}**${m.durationMs >= 1000 ? ` · ${Math.round(m.durationMs / 1000)}s` : ""}\n\n${fence(textOf(m.content))}`;
    if (m.role !== "assistant")
        return ""; // The system prompt repeats in every session and says nothing about this one.
    const body = parts(m.content).map((p) => p.type === "thinking" ? (p.thinking?.trim() ? `*Thinking*\n\n${quote(p.thinking)}` : "")
        : p.type === "toolCall" ? `### ${p.name}\n\n${call(p.name, p.arguments ?? {})}` : p.type === "text" ? plain(p.text ?? "").trim() : "");
    if (m.errorMessage)
        body.push(`**Error:** ${plain(m.errorMessage)}`);
    const text = body.filter(Boolean).join("\n\n");
    return text && `## ${at} · Agent\n\n${text}`;
}
/** One thing that happened in a thread, from the project's own records. An AGY thread has no Pi session to read. */
function itemToMarkdown(i) {
    const at = when(i.at);
    if (i.kind === "update")
        return `## ${at} · Agent\n\n${plain(i.text).trim()}`;
    if (i.kind === "decision")
        return `### ${at} · Asked the user · ${i.outcome ?? i.status}\n\n${fence(i.question)}`;
    if (i.kind === "peer_in")
        return `## ${at} · From ${i.peer}\n\n${plain(i.text).trim()}`;
    if (!i.messages?.length)
        return "";
    return `## ${at} · To the agent${i.status === "applied" ? "" : ` · ${i.status}`}\n\n${i.messages.map((m) => `**${m.author === "user" ? "You" : "Coordinator"} · ${m.id}**\n\n${plain(m.text).trim()}`).join("\n\n")}${i.note ? `\n\n*Coordinator:* ${plain(i.note).trim()}` : ""}`;
}
const fileName = (id, title, end) => `${id} ${title.replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60).replace(/[ .]+$/, "")}`.trim() + end;
const modified = (file) => { try {
    return statSync(file).mtimeMs;
}
catch {
    return 0;
} };
/** Turns the saved sessions of a project into files that people can read, in `logs/` beside the project's other data. */
export class LogWriter {
    store;
    paths;
    recorded;
    dir;
    writing = new Map();
    /** `recorded` gives an AGY thread's history from the project's own records, and nothing for a Pi thread. */
    constructor(store, paths, recorded = () => undefined) {
        this.store = store;
        this.paths = paths;
        this.recorded = recorded;
        this.dir = path.join(paths.dir, "logs");
    }
    thread(id) {
        // The key may be pressed twice, or in two panes.
        const running = this.writing.get(id);
        if (running)
            return running;
        const work = this.write(id).finally(() => this.writing.delete(id));
        this.writing.set(id, work);
        return work;
    }
    async all() {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        for (const t of this.store.all("SELECT id FROM threads ORDER BY id"))
            await this.thread(t.id);
        this.chat();
        for (const j of this.store.all("SELECT * FROM jobs"))
            this.share(path.join(this.paths.jobs, `${j.id}.log`), path.join(this.dir, "jobs", fileName(`${j.thread_id} ${j.id}`, j.description, ".log")));
        this.share(this.paths.log, path.join(this.dir, "supervisor.log"));
        return this.dir;
    }
    async write(id) {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        const t = this.store.requireThread(id);
        const file = path.join(this.dir, fileName(t.id, t.title, ".md"));
        const saved = modified(t.session_file);
        // Written after the last change to the session: nothing to add.
        const agy = this.recorded(t.id);
        if (saved && !agy && modified(file) > saved)
            return file;
        const temporary = `${file}.${process.pid}.tmp`;
        const out = createWriteStream(temporary, { mode: 0o600 });
        const failed = once(out, "error").then(([error]) => { throw error; });
        failed.catch(() => { });
        const put = async (text) => { if (text && !out.write(`${text}\n\n`))
            await Promise.race([once(out, "drain"), failed]); };
        try {
            await put(`# ${t.id} · ${plain(t.title)}`);
            await put([`- Folder: ${t.cwd}`, `- Started: ${when(t.created_at)}`, `- Copied: ${when(Date.now())}. This is a copy; open the log again to update it.`, agy ? "- AGY keeps its own session. This log has the messages, replies and questions that passed through Projects." : `- Full session: ${t.session_file}`].join("\n"));
            if (agy)
                for (const item of agy)
                    await put(itemToMarkdown(item));
            if (!saved) {
                if (!agy)
                    await put("*This thread has not run yet.*");
            }
            else
                for await (const line of createInterface({ input: createReadStream(t.session_file, "utf8"), crlfDelay: Infinity })) {
                    // The last line of a running session can be half written.
                    let entry;
                    try {
                        entry = JSON.parse(line);
                    }
                    catch {
                        continue;
                    }
                    await put(entryToMarkdown(entry));
                }
            out.end();
            await Promise.race([once(out, "close"), failed]);
            for (const old of readdirSync(this.dir))
                if (old.startsWith(`${t.id} `) && old.endsWith(".md") && old !== path.basename(file))
                    rmSync(path.join(this.dir, old), { force: true });
            renameSync(temporary, file);
            return file;
        }
        catch (error) {
            out.destroy();
            rmSync(temporary, { force: true });
            throw error;
        }
    }
    chat() {
        const messages = this.store.all("SELECT * FROM chat_messages WHERE thread_id IS NULL ORDER BY created_at, id");
        writeFileSync(path.join(this.dir, "Project chat.md"), `# Project chat\n\n${messages.map((m) => `## ${when(m.created_at)} · ${m.author === "user" ? "You" : "Coordinator"} · ${m.id}\n\n${plain(m.body).trim()}`).join("\n\n")}\n`, { mode: 0o600 });
    }
    /** The same file under a readable name, so a log that is still growing stays current. */
    share(from, to) {
        try {
            if (!statSync(from).size)
                return;
            mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
            rmSync(to, { force: true });
            try {
                linkSync(from, to);
            }
            catch {
                copyFileSync(from, to);
            }
        }
        catch { } // A job that wrote nothing has no log.
    }
}
