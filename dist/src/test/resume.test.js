import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { whyNotResume } from "../../extensions/conversation.js";
import { IndexDb, sameFile } from "../db/index-db.js";
import { coordinator, register, sleep, until, world } from "./helpers.js";
const done = { text: "ok" };
const worker = (ask) => (ask.turn === 0 ? { tools: [{ name: "post_update", args: { text: `Report from ${ask.thread}` } }] } : done);
const respond = (ask) => (ask.thread === "coordinator" ? done : worker(ask));
const RESUME_HINT = /This folder has a Pi project\. Type \/project open to resume it\./;
const file = async (h) => (await h.pi.send({ type: "get_state" })).sessionFile;
const index = (w, fn) => IndexDb.use(w.projectsRoot, fn);
const last = (w) => index(w, (db) => db.lastConversation(w.projectId));
const lastAsk = (w) => w.asks.filter((a) => a.thread === "coordinator").at(-1);
/** Everything the index says, to show that nothing changed. */
const contents = (w) => {
    const db = new DatabaseSync(path.join(w.projectsRoot, "index.sqlite"));
    try {
        return ["projects_index", "conversations"].map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all());
    }
    finally {
        db.close();
    }
};
/** Lets a test run Pi's own session commands over RPC, and stop or break a switch. */
const extra = (w) => {
    const target = path.join(w.dir, "session-commands.js");
    writeFileSync(target, `import { existsSync, writeFileSync } from "node:fs";
export default (pi) => {
  pi.on("session_before_switch", (e) => {
    if (existsSync(${JSON.stringify(path.join(w.dir, "cancel"))})) return { cancel: true };
    if (existsSync(${JSON.stringify(path.join(w.dir, "break"))})) writeFileSync(e.targetSessionFile, "broken\\n");
  });
  pi.registerCommand("go", { description: "test", handler: (a, ctx) => ctx.switchSession(a.trim()) });
  pi.registerCommand("reload-now", { description: "test", handler: (_a, ctx) => ctx.reload() });
};`);
    return [target];
};
async function setup(run, answer = respond) {
    const w = await world(answer), hosts = [];
    register(w);
    try {
        await run(w, async (options) => { const h = await coordinator(w, { extensions: extra(w), ...options }); hosts.push(h); return h; });
    }
    finally {
        await Promise.all(hosts.map((h) => h.close()));
        await w.close();
    }
}
describe("resuming the last conversation", { concurrency: 4 }, () => {
    test("open goes back to the last conversation, also after close and after archive", () => setup(async (w, start) => {
        let host = await start();
        await host.send("/project open");
        await host.say("Remember the blue door");
        const first = host.sessionFile;
        for (const leave of [undefined, "/project close", "/project archive"]) {
            if (leave)
                await host.send(leave);
            await host.close();
            host = await start();
            assert.notEqual(await file(host), first);
            await host.send(leave === "/project archive" ? "/project open Test" : "/project open");
            assert.equal(await file(host), first, `after ${leave ?? "quitting"}`);
            assert.match(host.notices.at(-1), /open\. Pi is back in the project's last conversation\./);
            assert.doesNotMatch(host.notices.at(-1), /The conversation you were in/, "an empty conversation is not worth a mention");
            assert.equal(host.dialogs.length, 0, "resuming is not a question");
            await host.say("Go on");
            assert.match(lastAsk(w).all, /Remember the blue door/);
            assert.match(lastAsk(w).last, /^Go on\n\[M\d+/);
        }
    }));
    test("a fresh Pi in the project folder is told how to resume, but not again on /new", () => setup(async (w, start) => {
        let host = await start();
        await host.send("/project open");
        await until("the project to open", () => host.notices.some((n) => /Project Test is open/.test(n)));
        await host.close();
        host = await start();
        await until("the resume hint", () => host.notices.some((n) => RESUME_HINT.test(n)));
        await host.pi.send({ type: "new_session" });
        await host.say("hello after /new");
        assert.equal(host.notices.filter((n) => RESUME_HINT.test(n)).length, 1, "a session change is not a fresh start");
        await host.send("/reload-now");
        await host.say("hello after reload");
        assert.equal(host.notices.filter((n) => RESUME_HINT.test(n)).length, 1, "a reload is not a fresh start");
        await host.send("/project open");
        await until("the project to open again", () => host.notices.some((n) => /Project Test is open/.test(n)));
    }));
    test("the resume hint stays away after close, archive, or with two projects", () => setup(async (w, start) => {
        const hinted = (h) => h.notices.filter((n) => RESUME_HINT.test(n)).length;
        let host = await start();
        await host.send("/project open");
        await until("the project to open", () => host.notices.some((n) => /Project Test is open/.test(n)));
        await host.send("/project close");
        await host.close();
        host = await start();
        await host.say("hello after close");
        assert.equal(hinted(host), 0, "an explicit close is not a project left open");
        await host.close();
        // Leave it open, then mark it archived without clearing its conversation.
        host = await start();
        await host.send("/project open");
        await until("the project to open again", () => host.notices.some((n) => /Project Test is open/.test(n)));
        await host.close();
        const file = path.join(w.projectsRoot, "index.sqlite");
        let db = new DatabaseSync(file);
        db.prepare("UPDATE projects_index SET archived_at=? WHERE project_id=?").run(Date.now(), w.projectId);
        db.close();
        host = await start();
        await host.say("hello with an archived project");
        assert.equal(hinted(host), 0, "an archived project is not offered");
        await host.close();
        // Two active projects in one folder are ambiguous, so no single hint is shown.
        db = new DatabaseSync(file);
        db.prepare("UPDATE projects_index SET archived_at=NULL WHERE project_id=?").run(w.projectId);
        db.close();
        IndexDb.use(w.projectsRoot, (db) => db.add("P-other", "Other", w.workspace));
        db = new DatabaseSync(file);
        db.prepare("UPDATE projects_index SET coordinator_session_file=? WHERE project_id=?").run("/tmp/pi-projects-other-session", "P-other");
        db.close();
        host = await start();
        await host.say("hello with two projects");
        assert.equal(hinted(host), 0, "two projects in one folder are not guessed at");
    }));
    test("a closed project stays closed when its conversation is resumed", () => setup(async (w, start) => {
        const host = await start();
        await host.send("/project open");
        await host.say("hello");
        await host.send("/project close");
        await host.close();
        const again = await start({ session: host.sessionFile });
        await again.say("just talking");
        assert.doesNotMatch(lastAsk(w).last, /\[M\d+/);
        assert.equal(index(w, (db) => db.get(w.projectId).coordinator_session_file), null);
        await again.send("/project open");
        assert.equal(await file(again), host.sessionFile);
        assert.match(again.notices.at(-1), /Project Test is open\. Threads use/);
    }));
    test("/new keeps the project in an empty conversation, and later opens resume that one", () => setup(async (w, start) => {
        let host = await start();
        await host.send("/project open");
        await host.say("Old talk");
        const first = host.sessionFile;
        await host.pi.send({ type: "new_session" });
        const second = await file(host);
        assert.notEqual(second, first);
        await until("the notice", () => host.notices.some((n) => /open in this conversation now/.test(n)));
        await host.send("/project open");
        assert.match(host.notices.at(-1), /already open here/);
        assert.equal(await file(host), second);
        await host.say("New talk");
        assert.doesNotMatch(lastAsk(w).all, /Old talk/);
        assert.match(lastAsk(w).last, /\[M\d+/);
        await host.close();
        host = await start();
        await host.send("/project open");
        assert.equal(await file(host), second);
        // Going back to an earlier conversation of the project takes it along. A conversation it was never in does not get it.
        await host.send(`/go ${first}`);
        await host.say("Back again");
        assert.match(lastAsk(w).all, /Old talk/);
        assert.match(lastAsk(w).last, /\[M\d+/);
        assert.equal(last(w), first);
        const other = await start();
        await other.say("Unrelated");
        await other.close();
        await host.send(`/go ${other.sessionFile}`);
        await host.say("Hm");
        assert.doesNotMatch(lastAsk(w).last, /\[M\d+/);
        assert.equal(last(w), first);
        // After closing, /new is an ordinary conversation.
        await host.send("/project open");
        assert.equal(await file(host), first);
        await host.send("/project close");
        await host.pi.send({ type: "new_session" });
        await host.say("Alone");
        assert.doesNotMatch(lastAsk(w).last, /\[M\d+/);
    }));
    test("a fork of the conversation keeps the project", () => setup(async (w, start) => {
        const host = await start();
        await host.send("/project open");
        await host.say("One");
        await host.say("Two");
        const messages = (await host.pi.send({ type: "get_fork_messages" })).messages;
        await host.pi.send({ type: "fork", entryId: messages.at(-1).entryId });
        const forked = await file(host);
        assert.notEqual(forked, host.sessionFile);
        await host.say("Three");
        assert.match(lastAsk(w).all, /One/);
        assert.match(lastAsk(w).last, /\[M\d+/);
        assert.equal(last(w), forked);
    }));
    test("a conversation with messages stays saved, even one that Pi had not written yet", () => setup(async (w, start) => {
        const first = await start();
        await first.send("/project open");
        await first.say("Project talk");
        await first.close();
        const talk = await start();
        await talk.say("Private talk");
        await talk.send("/project open");
        assert.equal(await file(talk), first.sessionFile);
        assert.match(talk.notices.at(-1), /The conversation you were in stays saved; \/resume goes back to it/);
        assert.match(readFileSync(talk.sessionFile, "utf8"), /Private talk/);
        await talk.close();
        const shell = await start();
        await shell.pi.send({ type: "bash", command: "echo kept-output" });
        await shell.send("/project open");
        assert.equal(await file(shell), first.sessionFile);
        assert.match(shell.notices.at(-1), /stays saved/);
        await shell.send(`/go ${shell.sessionFile}`);
        assert.match(JSON.stringify((await shell.pi.send({ type: "get_messages" })).messages), /kept-output/);
    }));
    test("a last conversation that cannot be used is explained, and the current one takes the project", () => setup(async (w, start) => {
        const elsewhere = path.join(w.dir, "elsewhere");
        mkdirSync(elsewhere);
        const header = (cwd) => `${JSON.stringify({ type: "session", version: 3, id: "x", timestamp: new Date().toISOString(), cwd })}\n`;
        const entry = (id, parentId) => `${JSON.stringify({ type: "message", id, parentId, timestamp: new Date().toISOString(), message: { role: "user", content: `Line ${id}`, timestamp: 1 } })}\n`;
        // Valid JSON, but not entries that Pi can work with.
        const id = '"id":"abc","parentId":null';
        const unusable = [`{"type":"message",${id}}`, `{"type":"message",${id},"message":null}`, `{"type":"message",${id},"message":{"content":"x"}}`,
            `{"type":"message",${id},"message":{"role":"user","content":5}}`, `{"type":"message",${id},"message":{"role":"assistant","content":[null]}}`,
            "{}", "5", "[]", `{${id}}`, '{"type":"custom","customType":"x","parentId":null}', '{"type":"custom","customType":"x","id":"abc"}', `{"type":"compaction",${id}}`];
        for (const [i, line] of unusable.entries()) {
            const target = path.join(w.dir, `unusable-${i}.jsonl`);
            writeFileSync(target, `${header(w.workspace)}${line}\n`);
            assert.equal(whyNotResume(target, w.workspace), "is damaged", line);
            writeFileSync(target, `${header(w.workspace)}${line}\n${entry("a", null)}${entry("b", "a")}`);
            assert.equal(whyNotResume(target, w.workspace), "is damaged", `${line} beside a good branch`);
        }
        const fine = path.join(w.dir, "fine.jsonl");
        writeFileSync(fine, `${header(w.workspace)}${entry("a", null)}${JSON.stringify({ type: "from-a-later-pi", id: "b", parentId: "a", anything: [1] })}\n`
            + `${JSON.stringify({ type: "message", id: "c", parentId: "b", message: { role: "assistant", content: null } })}\n${JSON.stringify({ type: "message", id: "d", parentId: "c", message: { role: "bashExecution", command: "ls", output: "" } })}\n`);
        assert.equal(whyNotResume(fine, w.workspace), undefined);
        const cases = [
            ["gone", undefined, /was never saved or is gone/], ["garbage", "not a session\n", /cannot be read/],
            ["empty", "", /cannot be read/], ["cut", `${header(w.workspace)}{"type":"message","id":"1234",\n`, /is damaged/],
            ["no-message", `${header(w.workspace)}${unusable[0]}\n`, /is damaged/], ["no-fields", `${header(w.workspace)}{}\n`, /is damaged/],
            ["gap", `${header(w.workspace)}${entry("a", null)}{"type":"mess\n${entry("c", "b")}`, /is damaged/], ["foreign", header(elsewhere), /belongs to another folder/],
        ];
        for (const [name, text, why] of cases) {
            const target = path.join(w.dir, `${name}.jsonl`);
            if (text !== undefined)
                writeFileSync(target, text);
            index(w, (db) => { db.acquire(w.projectId, target); db.unbind(w.projectId); db.leave(target); });
            const host = await start();
            await host.send("/project open");
            assert.equal(await file(host), host.sessionFile, name);
            assert.match(host.notices.at(-1), why);
            assert.match(host.notices.at(-1), /so the project is in this one/);
            assert.equal(last(w), host.sessionFile);
            if (text !== undefined)
                assert.equal(readFileSync(target, "utf8"), text, "the file is left alone");
            assert.deepEqual(host.events.filter((e) => e.type === "extension_error"), []);
            await host.say("Does it work?");
            assert.match(lastAsk(w).last, /\[M\d+/, `${name}: the project is usable`);
            await host.close();
        }
        // Only the last line was cut off: the rest is still there.
        const torn = path.join(w.dir, "torn.jsonl");
        writeFileSync(torn, `${header(w.workspace)}${entry("a", null)}${entry("b", "a")}{"type":"mess`);
        index(w, (db) => { db.acquire(w.projectId, torn); db.unbind(w.projectId); db.leave(torn); });
        const host = await start();
        await host.send("/project open");
        assert.equal(await file(host), torn);
        await host.say("Go on");
        assert.match(lastAsk(w).all, /Line a[\s\S]*Line b/);
    }));
    test("a conversation that is open through a link counts as open", () => setup(async (w, start) => {
        const first = await start();
        await first.send("/project open");
        await first.say("Original");
        await first.send("/project close");
        await first.close();
        const link = path.join(w.dir, "link.jsonl"), folder = path.join(w.dir, "folder");
        symlinkSync(first.sessionFile, link);
        symlinkSync(path.dirname(first.sessionFile), folder);
        const base = path.basename(first.sessionFile), unsaved = "not-saved-yet.jsonl";
        assert.ok(sameFile(path.join(folder, unsaved), path.join(path.dirname(first.sessionFile), unsaved)));
        assert.ok(!sameFile(path.join(folder, unsaved), first.sessionFile));
        for (const alias of [link, path.join(folder, base)]) {
            const holder = await start({ session: alias });
            const host = await start();
            await host.send("/project open");
            assert.equal(await file(host), host.sessionFile, alias);
            assert.match(host.notices.at(-1), new RegExp(`in use by another Pi \\(PID ${holder.pi.pid}\\)`));
            await host.send("/project close");
            await holder.close();
            await host.close();
            index(w, (db) => { db.acquire(w.projectId, first.sessionFile); db.unbind(w.projectId); db.leave(first.sessionFile); });
        }
        // The same Pi in the same file: the project simply opens there.
        const same = await start({ session: link });
        await same.send("/project open");
        assert.equal(await file(same), link);
        assert.match(same.notices.at(-1), /Project Test is open\. Threads use/);
    }));
    test("a Pi whose project is taken over leaves it, so reports and wakes come once", () => setup(async (w, start) => {
        const one = await start();
        await one.send("/project open");
        await one.say("First Pi");
        const two = await start();
        // A takeover whose switch is still open, and is then cancelled, does not count.
        const claimed = index(w, (db) => db.open(w.projectId, "/not/there", { over: one.pi.pid, arriving: true, pid: two.pi.pid }));
        await sleep(2500);
        await one.say("Still here");
        assert.match(lastAsk(w).last, /\[M\d+/);
        index(w, (db) => db.undoOpen(w.projectId, "/not/there", claimed.before, two.pi.pid));
        assert.equal(index(w, (db) => db.leaseHolder(w.projectId)), one.pi.pid);
        await two.send("/project open");
        await until("the first Pi to leave", () => one.notices.some((n) => new RegExp(`not open here any more, because another Pi \\(PID ${two.pi.pid}\\)`).test(n)), 5000);
        await two.say("Second Pi");
        await w.start("Report once");
        await w.state("T01", "idle");
        const wakes = () => w.asks.filter((a) => a.thread === "coordinator" && /finished with a report and is idle/.test(a.last)).length;
        await until("the wake", () => wakes() > 0);
        await sleep(2000);
        assert.equal(wakes(), 1);
        assert.equal((await two.entries("pi-projects-report")).length, 1);
        assert.equal((await one.entries("pi-projects-report")).length, 0);
        await one.say("Without the project");
        assert.doesNotMatch(lastAsk(w).last, /\[M\d+/);
        assert.ok(!lastAsk(w).tools.includes("start_task"));
        await one.send("/project open");
        assert.match(one.dialogs.at(-1).title, /Take over/);
    }));
    test("leaving a project's conversation for another project says how to return", () => setup(async (w, start) => {
        const other = path.join(w.dir, "other");
        mkdirSync(other);
        const host = await start({ cwd: other });
        await host.say("No project yet");
        await host.send("/project open Test");
        assert.match(host.notices.at(-1), /stays saved; \/resume goes back to it \(press Tab there to list all folders\)/);
        await host.send("/project close");
        await host.send(`/go ${host.sessionFile}`);
        await host.send("/project init Other");
        await host.say("In Other");
        const id = index(w, (db) => db.list().find((p) => p.name === "Other").project_id);
        await host.send("/project open Test");
        assert.match(host.notices.at(-1), new RegExp(`stays saved; /project open ${id} goes back to it`));
        await host.send(`/project open ${id}`);
        assert.equal(await file(host), host.sessionFile);
    }));
    test("two Pi processes never share the project's conversation", () => setup(async (w, start) => {
        const one = await start();
        await one.send("/project open");
        await one.say("Mine");
        // Held by another Pi: asked first, and refusing changes nothing.
        let agree = false;
        const two = await start({ answer: (r) => (r.method === "confirm" ? agree : undefined) });
        const before = contents(w);
        await two.send("/project open");
        assert.match(two.dialogs[0].title, /Take over/);
        assert.deepEqual(contents(w), before);
        assert.equal(await file(two), two.sessionFile);
        // Closed there, but that Pi is still in the conversation, also after a reload.
        await one.send("/project close");
        await one.send("/reload-now");
        await two.send("/project open");
        assert.equal(two.dialogs.length, 1);
        assert.equal(await file(two), two.sessionFile);
        assert.match(two.notices.at(-1), new RegExp(`may still be in use by another Pi \\(PID ${one.pi.pid}\\)`));
        await two.say("Now mine");
        // Started in the conversation that another Pi has open: the project is not opened there, and open uses a new one.
        const three = await start({ session: two.sessionFile });
        await until("the warning", () => three.notices.some((n) => /Two must not write to one conversation/.test(n)));
        assert.equal(three.dialogs.length, 0);
        await three.send("/project open");
        assert.match(three.dialogs[0].title, /Take over/);
        const fresh = await file(three);
        assert.ok(![one.sessionFile, two.sessionFile].includes(fresh));
        assert.equal(last(w), fresh);
        // Once the other Pi has moved on, its conversation is free again.
        await three.say("Third");
        await three.send("/project close");
        await three.pi.send({ type: "new_session" });
        agree = true;
        await one.send("/project open");
        assert.equal(await file(one), fresh);
    }));
    test("a switch that is cancelled or fails changes nothing", () => setup(async (w, start) => {
        const first = await start();
        await first.send("/project open");
        await first.say("Keep me");
        await first.send("/project archive");
        await first.close();
        const saved = readFileSync(first.sessionFile, "utf8");
        const host = await start();
        const before = contents(w);
        writeFileSync(path.join(w.dir, "cancel"), "");
        await host.send("/project open Test");
        assert.match(host.notices.at(-1), /was not opened, because the switch .* was cancelled/);
        assert.deepEqual(contents(w), before);
        assert.equal(await file(host), host.sessionFile);
        renameSync(path.join(w.dir, "cancel"), path.join(w.dir, "break"));
        await host.send("/project open Test");
        assert.match(host.notices.at(-1), /not a valid/);
        assert.deepEqual(contents(w), before);
        assert.equal(await file(host), host.sessionFile);
        rmSync(path.join(w.dir, "break"));
        writeFileSync(first.sessionFile, saved);
        await host.send("/project open Test");
        assert.equal(await file(host), first.sessionFile);
    }));
    test("a cancelled takeover from another folder leaves the other Pi's hold in place", () => setup(async (w, start) => {
        const holder = await start();
        await holder.send("/project open");
        await holder.say("Mine");
        const elsewhere = path.join(w.dir, "elsewhere");
        mkdirSync(elsewhere);
        const host = await start({ cwd: elsewhere });
        const before = contents(w);
        writeFileSync(path.join(w.dir, "cancel"), "");
        await host.send("/project open Test");
        assert.match(host.dialogs[0].title, /Take over/);
        assert.deepEqual(contents(w), before);
        assert.equal(index(w, (db) => db.leaseHolder(w.projectId)), holder.pi.pid);
    }));
    test("what arrived while Pi was closed comes once, in the resumed conversation", () => setup(async (w, start) => {
        let host = await start();
        await host.send("/project open");
        await host.say("Ready?");
        const turns = () => w.asks.filter((a) => a.thread === "coordinator").length;
        await host.close();
        await w.start("Away work");
        await w.state("T01", "idle");
        const before = turns();
        for (let i = 0; i < 2; i++) {
            host = await start();
            await sleep(300);
            assert.equal((await host.entries("pi-projects-report")).length, 0, "nothing goes to the conversation that is left");
            await host.send("/project open");
            await until("the report", async () => (await host.entries("pi-projects-report")).length === 1);
            await until("the wake", () => turns() > before);
            await sleep(1800);
            assert.equal(turns(), before + 1, "one wake");
            assert.equal((await host.entries("pi-projects-report")).length, 1, "one report");
            await host.pi.send({ type: "abort" });
            await host.close();
        }
    }));
    test("a failure whose turn had not come yet moves to the new conversation", async () => {
        let release = () => { };
        const held = new Promise((resolve) => { release = resolve; });
        await setup(async (w, start) => {
            const host = await start();
            await host.send("/project open");
            await host.say("hello");
            await host.send("hold on");
            await until("the running turn", () => w.asks.some((a) => /hold on/.test(a.last)));
            await w.start("Will fail");
            await w.state("T01", "failed");
            await until("the card", async () => (await host.entries("pi-projects-report")).length === 1);
            await host.pi.send({ type: "new_session" });
            release();
            const failures = () => w.asks.filter((a) => a.thread === "coordinator" && /T01 · Will fail\] failed/.test(a.last));
            await until("the failure's turn", () => failures().length === 1);
            assert.doesNotMatch(failures()[0].all, /hold on/);
            await until("the turn to end", async () => !(await host.pi.send({ type: "get_state" })).isStreaming);
            await host.send(`/go ${host.sessionFile}`);
            await sleep(1500);
            assert.equal(failures().length, 1, "it does not come again in the earlier conversation");
        }, async (ask) => {
            if (ask.thread !== "coordinator")
                return { status: 400 };
            if (/hold on/.test(ask.last))
                await held;
            return done;
        });
    });
    test("an index from an earlier version keeps its link", () => setup(async (w, start) => {
        const first = await start();
        await first.send("/project open");
        await first.say("From before");
        await first.close();
        const db = new DatabaseSync(path.join(w.projectsRoot, "index.sqlite"));
        db.exec("DROP TABLE conversations; DROP TABLE open_conversations;");
        db.close();
        const host = await start();
        await host.send("/project open");
        assert.equal(await file(host), first.sessionFile);
        await host.pi.send({ type: "new_session" });
        assert.ok(index(w, (x) => x.hasHeld(w.projectId, first.sessionFile)));
        assert.ok(existsSync(first.sessionFile));
    }));
    test("only one of two processes can open a project, and undo respects a later owner", () => setup(async (w) => {
        const other = process.ppid;
        index(w, (db) => {
            const mine = db.open(w.projectId, "/a");
            assert.ok(mine.before);
            assert.deepEqual(db.open(w.projectId, "/b", { pid: other }), { blocker: process.pid });
            assert.ok(db.open(w.projectId, "/b", { over: process.pid, pid: other }).before);
            db.undoOpen(w.projectId, "/a", mine.before);
            assert.equal(db.get(w.projectId).active_coordinator_pid, other);
            assert.equal(db.lastConversation(w.projectId), "/b");
            db.unbind(w.projectId);
            assert.deepEqual(db.open(w.projectId, "/b"), { blocker: other }, "closed, but still in that conversation");
        });
    }));
});
