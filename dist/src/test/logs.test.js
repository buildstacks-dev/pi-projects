import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { entryToMarkdown, LogWriter } from "../supervisor/log-writer.js";
import { until, world } from "./helpers.js";
const at = "2026-12-24T10:00:00.000Z";
const message = (m) => entryToMarkdown({ type: "message", timestamp: at, message: m });
test("a saved session reads as a conversation", () => {
    const task = message({ role: "user", content: [{ type: "text", text: '<task id="T01" title="Fix">\n  <brief author="coordinator">\nUse a &lt;b&gt; tag &amp; test\n  </brief>\n</task>' }] });
    assert.match(task, /^## 2026-12-24 \d\d:\d\d:00 · To the agent\n\n`task id="T01" title="Fix"`\n/);
    assert.match(task, /`brief author="coordinator"`\n\nUse a <b> tag & test$/);
    const agent = message({ role: "assistant", content: [{ type: "thinking", thinking: "Let me\nlook", thinkingSignature: "SECRETSIG" }, { type: "text", text: "Looking." }, { type: "toolCall", name: "bash", arguments: { command: "ls -la" } }, { type: "toolCall", name: "write", arguments: { path: "a.md", content: "one\n```js\nx\n```" } }] });
    assert.match(agent, /\*Thinking\*\n\n> Let me\n> look\n\nLooking\.\n\n### bash\n\n```sh\nls -la\n```/);
    assert.match(agent, /- path: a\.md\n\ncontent:\n\n````\none\n```js/, "a code block inside content does not end the fence");
    assert.ok(!agent.includes("SECRETSIG"));
    assert.equal(message({ role: "toolResult", toolName: "bash", isError: true, durationMs: 2400, content: [{ type: "text", text: "\u001b[31mred\u001b[0m\r\n" }, { type: "image", mimeType: "image/png", data: "A".repeat(99) }] }), "**Error from bash** · 2s\n\n```\nred\n\n[image image/png]\n```");
    const long = message({ role: "toolResult", toolName: "bash", content: Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n") });
    assert.match(long, /line 99\n… 4800 lines left out …\nline 4900/);
    assert.equal(message({ role: "system", content: "x" }), "");
    assert.equal(entryToMarkdown({ type: "label", timestamp: at }), "");
});
test("very long sessions are written in one pass, half-written lines are skipped, and unchanged logs are reused", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pi-projects-logs-"));
    try {
        const session = path.join(dir, "T01.jsonl");
        const line = `${JSON.stringify({ type: "message", timestamp: at, message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "x".repeat(200_000) }] } })}\n`;
        writeFileSync(session, "");
        for (let i = 0; i < 400; i++)
            appendFileSync(session, line); // 80 MB
        appendFileSync(session, '{"type":"message","mess');
        const thread = { id: "T01", title: "A/B: test", cwd: "/x", created_at: 1, session_file: session };
        const writer = new LogWriter({ requireThread: () => thread }, { dir });
        const before = process.memoryUsage().rss;
        const [file, same] = await Promise.all([writer.thread("T01"), writer.thread("T01")]);
        assert.equal(file, same);
        assert.equal(path.basename(file), "T01 A B test.md");
        assert.ok(statSync(file).size > 7_000_000 && statSync(file).size < 9_000_000, String(statSync(file).size));
        assert.ok(process.memoryUsage().rss - before < 400e6);
        assert.equal(statSync(file).mode & 0o077, 0, "only the user can read it");
        const inode = statSync(file).ino;
        await writer.thread("T01");
        assert.equal(statSync(file).ino, inode);
        utimesSync(session, new Date(), new Date(Date.now() + 5000));
        thread.title = "New name";
        await writer.thread("T01");
        assert.deepEqual(readdirSync(path.join(dir, "logs")), ["T01 New name.md"]);
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("all logs of a project end up in one folder", async () => {
    const call = (name, args = {}) => ({ tools: [{ name, args }] });
    const w = await world((ask) => (ask.lastRole === "user" && !ask.last.includes("job-finished") ? call("start_job", { command: "echo from the job", description: "Say hello" }) : ask.last.includes("job-finished") ? call("post_update", { text: "Job done" }) : { text: "ok" }));
    try {
        const id = await w.start("Run a job");
        await until("the job", () => w.asks.some((a) => a.last.includes("job-finished")));
        await w.state(id, "idle");
        const { path: folder } = await w.client.request("write_logs", {});
        assert.equal(folder, path.join(w.projectsRoot, w.projectId, "logs"));
        assert.deepEqual(readdirSync(folder).sort(), ["Project chat.md", "T01 Run a job.md", "jobs", "supervisor.log"]);
        assert.match(readFileSync(path.join(folder, "T01 Run a job.md"), "utf8"), /# T01 · Run a job[\s\S]*### start_job[\s\S]*### post_update/);
        assert.match(readFileSync(path.join(folder, "jobs", readdirSync(path.join(folder, "jobs"))[0]), "utf8"), /from the job/);
        const { path: one } = await w.client.request("write_logs", { threadId: id });
        assert.ok(existsSync(one));
        await assert.rejects(w.client.request("write_logs", { threadId: "T99" }));
    }
    finally {
        await w.close();
    }
});
