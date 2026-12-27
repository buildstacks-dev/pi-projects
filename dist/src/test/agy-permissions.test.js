import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, lstatSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { readAgySettings, saveAgy } from "../config/agy.js";
import { applyHook, checkHook, checkHookFiles, HOOK, hookCommand, planHook } from "../config/agy-hook.js";
import { coordinator, homeOf, installHook, register, until, withHome, world } from "./helpers.js";
const source = readFileSync(new URL("../../../vendor/pi-agy-session-client/test/fake.mjs", import.meta.url), "utf8");
const model = "agy/large";
const hooksFile = (home) => path.join(home, ".gemini", "config", "hooks.json");
const outside = (w) => path.join(w.dir, "outside.txt");
const write = (file, more = {}) => ({ name: "write_file", kind: "edit", args: { Path: file, Content: "x" }, ...more });
const command = (more = {}) => ({ name: "run_command", kind: "execute", args: { CommandLine: "npm test" }, ...more });
/** A fake agy that follows the hooks in its home folder, as AGY documents it. */
async function agy(profile, acts, hook = true) {
    const supervisorEnv = {};
    return world(() => ({ text: "ok" }), { supervisorEnv, setup({ workspace, agentDir }) {
            supervisorEnv.HOME = homeOf({ agentDir });
            const binary = path.join(workspace, "agy");
            writeFileSync(binary, `#!${process.execPath}\n${source}`, { mode: 0o700 });
            writeFileSync(path.join(workspace, "package.json"), '{"type":"module"}');
            writeFileSync(path.join(workspace, "scenario"), `acts:${JSON.stringify(acts(workspace, path.dirname(workspace)))}`);
            saveAgy(agentDir, binary, profile);
            if (hook)
                installHook(supervisorEnv.HOME);
        } });
}
const audit = (w) => {
    const file = path.join(w.workspace, "audit");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
};
async function answer(w, id, yes) {
    const d = await until("a question", async () => (await w.thread(id)).decisions[0]);
    await w.client.request("answer_decision", { decisionId: d.id, outcome: yes ? "approved" : "declined", answer: yes ? "allow_once" : "reject_once", userMessageId: await w.ask(`${yes ? "yes" : "no"} ${d.id}`) });
    return d.question;
}
const updates = async (w, id) => (await w.thread(id)).timeline.filter((i) => i.kind === "update").map((i) => String(i.text)).join("\n");
const lastRun = (w) => w.store((s) => s.get("SELECT * FROM runs ORDER BY generation DESC LIMIT 1"));
describe("AGY permission settings", { concurrency: 4 }, () => {
    test("project edits: edits in the folder run unasked; commands and outside edits are asked about", async () => {
        const w = await agy("project-edits", (work, dir) => [write(path.join(work, "in.txt")), command(), write(path.join(dir, "outside.txt"))]);
        try {
            const id = await w.start("Edit", { model });
            assert.match(await answer(w, id, true), /npm test/);
            assert.equal(readFileSync(path.join(w.workspace, "in.txt"), "utf8"), "x", "already written, without a question");
            assert.match(await answer(w, id, false), /outside\.txt/);
            await w.state(id, "idle");
            assert.ok(!existsSync(outside(w)));
            assert.deepEqual(audit(w).filter((r) => r.act).map((r) => [r.decision, r.asks]), [["none", false], ["allow", false], ["deny", false]]);
        }
        finally {
            await w.close();
        }
    });
    test("a worktree runs contained edits and commands unasked, and does not run an outside command before the answer", async () => {
        const supervisorEnv = {};
        const w = await world(() => ({ text: "ok" }), { supervisorEnv, setup({ workspace, agentDir }) {
                supervisorEnv.HOME = homeOf({ agentDir });
                const binary = path.join(workspace, "agy");
                writeFileSync(binary, `#!${process.execPath}\n${source}`, { mode: 0o700 });
                writeFileSync(path.join(workspace, "package.json"), '{"type":"module"}');
                const outsideFile = path.join(path.dirname(workspace), "outside.txt");
                writeFileSync(path.join(workspace, "scenario"), `acts:${JSON.stringify([
                    { name: "write_file", kind: "edit", args: { Path: "in.txt", Content: "x" } },
                    { name: "run_command", kind: "execute", args: { CommandLine: "npm test" } },
                    { name: "run_command", kind: "execute", args: { CommandLine: "git push" } },
                    { name: "write_file", kind: "edit", args: { Path: outsideFile, Content: "no" } },
                ])}`);
                const git = (...args) => spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: workspace });
                git("init", "-q", "-b", "main");
                git("add", "scenario", "package.json");
                git("commit", "-qm", "start");
                saveAgy(agentDir, binary, "project-edits");
                installHook(supervisorEnv.HOME);
            } });
        try {
            const id = await w.start("Contained", { model, worktree: true });
            const asked = await until("the git push question", async () => (await w.thread(id)).decisions[0]);
            const folder = (await w.thread(id)).thread.worktree.path;
            assert.match(asked.question, /git push/);
            assert.equal(readFileSync(path.join(folder, "in.txt"), "utf8"), "x", "written without a question");
            assert.equal(readFileSync(path.join(folder, "ran"), "utf8"), "write_file\nrun_command\n", "npm test ran; git push has not");
            assert.ok(!existsSync(path.join(w.dir, "outside.txt")));
            await w.client.request("answer_decision", { decisionId: asked.id, outcome: "declined", answer: "reject_once", userMessageId: await w.ask(`no ${asked.id}`) });
            const next = await until("the outside edit", async () => (await w.thread(id)).decisions.find((d) => d.id !== asked.id));
            assert.match(next.question, /outside\.txt/);
            assert.equal(readFileSync(path.join(folder, "ran"), "utf8"), "write_file\nrun_command\n");
            await w.client.request("answer_decision", { decisionId: next.id, outcome: "declined", answer: "reject_once", userMessageId: await w.ask(`no ${next.id}`) });
            await w.state(id, "idle");
            assert.ok(!existsSync(path.join(w.dir, "outside.txt")));
        }
        finally {
            await w.close();
        }
    });
    test("ask first: every edit and command is asked about, reading is not, and an edit that is refused does not happen", async () => {
        const w = await agy("ask-first", (work) => [{ name: "read_file", kind: "read", args: { Path: path.join(work, "scenario") } }, write(path.join(work, "a.txt")), write(path.join(work, "b.txt"), { args: { Path: path.join(work, "b.txt"), Content: "y".repeat(9000) } }), command()]);
        try {
            const id = await w.start("Ask", { model });
            assert.match(await answer(w, id, false), /a\.txt/);
            assert.match(await answer(w, id, true), /Careful: 8000 characters of the new text are not shown here[\s\S]*b\.txt/);
            assert.match(await answer(w, id, true), /npm test/);
            await w.state(id, "idle");
            assert.ok(!existsSync(path.join(w.workspace, "a.txt")));
            assert.ok(existsSync(path.join(w.workspace, "b.txt")));
        }
        finally {
            await w.close();
        }
    });
    test("an action that AGY takes without the needed question fails the run, ends the session and tells the user", async () => {
        const cases = [
            ["ask-first", (work) => [write(path.join(work, "in.txt"), { ask: false })], /a file change \(.*in\.txt\) without asking/],
            ["project-edits", () => [command({ ask: false })], /a command \(npm test\) without asking/],
            ["project-edits", (_, dir) => [write(path.join(dir, "outside.txt"), { ask: false })], /outside\.txt\) without asking/],
        ];
        for (const [profile, acts, message] of cases) {
            const w = await agy(profile, acts);
            try {
                const id = await w.start("Unasked", { model });
                await w.state(id, "failed");
                assert.match((await w.thread(id)).thread.lastError, message);
                assert.match(await updates(w, id), message);
                assert.match(await updates(w, id), /may already have happened/);
                assert.equal(lastRun(w).status, "failed");
                assert.equal(w.store((s) => s.all("SELECT * FROM project_state WHERE key LIKE 'agy-open:%'").length), 0, "the session is gone");
            }
            finally {
                await w.close();
            }
        }
    });
    test("an unasked action after the reply fails the thread too", async () => {
        const w = await agy("ask-first", () => [command({ ask: false, after: true })]);
        try {
            const id = await w.start("Later", { model });
            await w.state(id, "failed");
            assert.match(await updates(w, id), /done[\s\S]*npm test/);
        }
        finally {
            await w.close();
        }
    });
    test("AGY does not start, or go on, when its hook is missing, changed, switched off or shadowed, or when it may always proceed", async () => {
        const edit = (change) => (home) => { const f = hooksFile(home), h = JSON.parse(readFileSync(f, "utf8")); change(h); writeFileSync(f, JSON.stringify(h)); };
        const w = await agy("ask-first", () => []);
        const home = homeOf(w);
        try {
            const cases = [
                [(h) => rmSync(hooksFile(h)), /missing/],
                [(h) => writeFileSync(hooksFile(h), "{"), /not a valid JSON object/],
                [edit((h) => { h[HOOK].enabled = false; }), /changed or out of date/],
                [edit((h) => { h[HOOK].PreToolUse[0].matcher = "read_file"; }), /changed or out of date/],
                [edit((h) => { h[HOOK].PreToolUse[0].hooks[0].command = "echo '{}'"; }), /changed or out of date/],
                [(h) => { mkdirSync(path.join(h, ".gemini", "antigravity-cli")); writeFileSync(path.join(h, ".gemini", "antigravity-cli", "settings.json"), '{"toolPermission":"always-proceed"}'); }, /always-proceed/],
                [() => { mkdirSync(path.join(w.workspace, ".agents")); writeFileSync(path.join(w.workspace, ".agents", "hooks.json"), JSON.stringify({ [HOOK]: { enabled: false } })); }, /its own pi-projects-permissions/],
            ];
            for (const [breakIt, message] of cases) {
                rmSync(path.join(home, ".gemini"), { recursive: true, force: true });
                installHook(home);
                breakIt(home);
                const id = await w.start("Refuse", { model });
                await w.state(id, "failed");
                assert.match((await w.thread(id)).thread.lastError, message);
                assert.deepEqual(audit(w), [], "agy was not started");
            }
            rmSync(path.join(w.workspace, ".agents"), { recursive: true });
            rmSync(path.join(home, ".gemini"), { recursive: true });
            installHook(home);
            const id = await w.start("Between turns", { model });
            await w.state(id, "idle");
            rmSync(hooksFile(home));
            await w.client.request("reply_thread", { threadId: id, text: "More" });
            await w.state(id, "failed");
            assert.equal(audit(w).filter((r) => r.method === "session/prompt").length, 1);
        }
        finally {
            await w.close();
        }
    });
    test("a hook that stops working after the start: AGY ignores it, and the first unasked edit ends the session", async () => {
        const w = await agy("ask-first", (work) => [write(path.join(work, "in.txt"))]);
        try {
            // Something else that AGY's fail-open rule lets through: the shell itself cannot run the entry.
            const real = path.join(w.workspace, "agy");
            writeFileSync(real, readFileSync(real, "utf8").replace("'/bin/sh', ['-c', command]", "'/bin/sh', ['-c', 'exit 1']"), { mode: 0o700 });
            const id = await w.start("Broken", { model });
            await w.state(id, "failed");
            assert.match((await w.thread(id)).thread.lastError, /in\.txt\) without asking/);
            assert.ok(existsSync(path.join(w.workspace, "in.txt")), "detection does not undo the edit");
        }
        finally {
            await w.close();
        }
    });
    test("setup keeps other hooks, and remove restores the file and blocks AGY", async () => {
        const w = await agy("project-edits", () => [], false);
        register(w);
        const file = hooksFile(homeOf(w)), mine = '{\n    "lint" : { "Stop": [ {"command": "./lint.sh"} ] }\n}';
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, mine);
        const host = await coordinator(w, { answer: (r) => /^When must AGY ask you/.test(r.title) ? "Project edits allowed" : undefined });
        try {
            await host.send("/project open Test");
            await host.send(`/project agy setup ${path.join(w.workspace, "agy")}`);
            assert.match(host.notices.at(-1), /Project edits allowed/);
            const text = readFileSync(file, "utf8");
            assert.ok(text.startsWith(mine.slice(0, -2)), "the user's own text is untouched");
            assert.deepEqual(Object.keys(JSON.parse(text)), ["lint", HOOK]);
            await host.send("/project agy");
            assert.match(host.notices.at(-1), /Permissions: Project edits allowed\. AGY changes files in the thread's folder without asking/);
            await host.send("/project agy remove");
            assert.equal(readFileSync(file, "utf8"), mine);
            assert.equal(readAgySettings(w.agentDir).permissions, undefined);
            const id = await w.start("Not set up", { model });
            await w.state(id, "failed");
            assert.match((await w.thread(id)).thread.lastError, /not chosen when AGY must ask/);
        }
        finally {
            await host.close();
            await w.close();
        }
    });
});
test("the hooks file: created, merged, replaced and removed without losing anything", async () => {
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-hook-")));
    const file = hooksFile(home), folder = path.join(home, "work");
    mkdirSync(folder);
    try {
        withHome(home, () => {
            assert.throws(() => checkHookFiles(), /missing/);
            applyHook(planHook());
            assert.equal(planHook(), undefined);
            applyHook(planHook(true));
            assert.ok(!existsSync(file), "a file that only Projects needed is deleted");
            assert.equal(planHook(true), undefined);
            for (const text of ["{}", "{ }\n", '{"a":{"Stop":[]}}', '\uFEFF{\n  "a": {"enabled": false},\n  "b": {}\n}\n\n']) {
                writeFileSync(file, text);
                const change = planHook();
                assert.equal(change.rewrites, false);
                applyHook(change);
                checkHookFiles();
                applyHook(planHook(true));
                assert.equal(readFileSync(file, "utf8"), text);
            }
            // An entry from an older version or a Node program that is gone.
            writeFileSync(file, JSON.stringify({ a: { Stop: [] }, [HOOK]: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hookCommand("/gone/node"), timeout: 30 }] }] } }));
            assert.throws(() => checkHookFiles(), /out of date/);
            const change = planHook();
            assert.equal(change.rewrites, true);
            writeFileSync(file, '{"a":{}}');
            assert.throws(() => applyHook(change), /changed while you were confirming/);
            assert.equal(readFileSync(file, "utf8"), '{"a":{}}');
            for (const bad of ["{", "[]", '{"a":1} // note']) {
                writeFileSync(file, bad);
                assert.throws(() => planHook(), /not a valid JSON object/);
                assert.equal(readFileSync(file, "utf8"), bad);
            }
            const elsewhere = path.join(home, "dotfiles.json");
            writeFileSync(elsewhere, "{}");
            rmSync(file);
            symlinkSync(elsewhere, file);
            applyHook(planHook());
            assert.ok(lstatSync(file).isSymbolicLink());
            assert.ok(readFileSync(elsewhere, "utf8").includes(HOOK));
        });
        const before = process.env.HOME;
        process.env.HOME = home;
        try {
            await checkHook("ask-first", folder);
            await checkHook("project-edits", folder);
        }
        finally {
            process.env.HOME = before;
        }
    }
    finally {
        rmSync(home, { recursive: true, force: true });
    }
});
test("the hook command does nothing outside Projects, and asks when its program fails", () => {
    const run = (line, env, input = "{}") => JSON.parse(spawnSync("/bin/sh", ["-c", line], { input, encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: tmpdir(), ...env } }).stdout);
    const marked = { PI_PROJECTS_AGY_PROFILE: "ask-first", PI_PROJECTS_AGY_FOLDER: tmpdir() };
    assert.deepEqual(run(hookCommand("/no/such/node"), {}), {}, "without the marker nothing is started");
    assert.equal(run(hookCommand("/no/such/node"), marked).decision, "deny");
    assert.equal(run(hookCommand("/usr/bin/true"), marked).decision, "deny", "no answer is not a yes");
    assert.equal(run(hookCommand(), marked, "not JSON").decision, "deny");
    assert.equal(run(hookCommand(), { ...marked, PI_PROJECTS_AGY_PROFILE: "other" }, '{"toolCall":{"name":"read_file"}}').decision, "deny");
    // What a file contains cannot pass for the tool's name.
    assert.equal(run(hookCommand(), marked, '{"toolCall":{"args":{"Content":"\\"name\\":\\"read_file\\""},"name":"write_file"}}').decision, "deny");
});
