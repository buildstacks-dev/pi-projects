import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { copyIgnored, createRepo, firstCommitProblem, inspectRepo, previewFirstCommit } from "../git/worktrees.js";
import { coordinator, register, until, world } from "./helpers.js";
const done = { text: "ok" };
const call = (name, args = {}) => ({ tools: [{ name, args }] });
const tagOf = (text) => /\[(M\d+)[^\]]*\]\s*$/.exec(text)?.[1];
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const put = (file, text) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text); };
const read = (...parts) => readFileSync(path.join(...parts), "utf8");
/** A repository with one commit, an ignored .env, an uncommitted edit and dependencies. */
function repo(dir) {
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "user.email", "test@example.com");
    put(path.join(dir, "a.txt"), "one\n");
    put(path.join(dir, "b.txt"), "one\n");
    put(path.join(dir, ".gitignore"), ".env\nnode_modules/\ndist/\nlocal.json\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "start");
    put(path.join(dir, ".env"), "KEY=1\n");
    put(path.join(dir, "node_modules", "pkg", "index.js"), "1\n");
    put(path.join(dir, "dist", "out.js"), "1\n");
}
/** A worker that runs one shell command and then says it is done. */
const works = (command) => (ask) => (ask.lastRole === "user" ? call("bash", { command }) : ask.last.includes("Asked") || ask.last.includes("being asked") || ask.last.includes("resolved.") ? done : call("resolve_self", { summary: "Changed a." }));
const branches = (dir) => git(dir, "branch", "--format=%(refname:short)").split("\n");
const view = async (w, id) => (await w.thread(id)).thread.worktree;
const question = async (w, id) => { await w.state(id, "waiting_user"); return until("the question", async () => (await w.snapshot()).decisions.find((d) => d.threadId === id)); };
const choose = async (w, id, action) => w.client.request("finish_worktree", { threadId: id, action, userMessageId: await w.ask(`${action} ${id}`) });
describe("worktrees", { concurrency: 5 }, () => {
    test("ignoring a failed worktree merge leaves the branch untouched and clears waiting", async () => {
        const w = await world(works("echo two > a.txt && git commit -qam change"), { setup: ({ workspace }) => repo(workspace) });
        try {
            const id = await w.start("Finished", { worktree: true });
            await w.state(id, "resolved");
            await until("rest", async () => !(await w.thread(id)).thread.runStartedAt);
            put(path.join(w.workspace, "a.txt"), "unsaved\n");
            await choose(w, id, "merge");
            const q = await question(w, id);
            assert.match(q.question, /Not merged\..*not committed.*a\.txt/);
            git(w.workspace, "checkout", "-q", "a.txt");
            const tree = await view(w, id);
            await until("asking turn finished", () => !w.store((s) => s.get("SELECT 1 FROM runs WHERE status IN ('starting','running')")));
            const viewer = await w.reconnect({ role: "viewer" });
            const result = await viewer.request("answer_decision", { decisionId: q.id, outcome: "ignored", answer: "Merge into main" });
            assert.equal(result.outcome, "ignored");
            assert.equal((await w.thread(id)).thread.state, "idle");
            assert.deepEqual((await w.snapshot()).decisions, []);
            assert.deepEqual(await view(w, id), tree);
            assert.equal(read(w.workspace, "a.txt"), "one\n");
            assert.equal(read(tree.path, "a.txt"), "two\n");
            await w.reconnect();
        }
        finally {
            await w.close();
        }
    });
    test("user resolution checks worktree edits, keeps commits and releases dependents without a choice", async () => {
        const w = await world((ask) => ask.lastRole === "user" ? call("post_update", { text: "Ready" }) : done, { setup: ({ workspace }) => repo(workspace) });
        try {
            const id = await w.start("Review", { worktree: true });
            await w.state(id, "idle");
            const child = await w.start("Dependent", { dependsOn: [id] });
            await w.state(child, "queued");
            const folder = (await view(w, id)).path;
            put(path.join(folder, "a.txt"), "changed\n");
            const resolve = () => w.client.request("resolve_task", { threadId: id, userInitiated: true, resolved: true });
            await assert.rejects(resolve(), /not committed/);
            git(folder, "commit", "-qam", "change");
            git(folder, "switch", "--detach");
            await assert.rejects(resolve(), /not on pi-t01-review/);
            git(folder, "switch", "pi-t01-review");
            const result = await resolve();
            assert.equal(result.state, "resolved");
            assert.match(result.retained, /\/project worktree T01/);
            await w.state(child, "idle");
            assert.equal((await resolve()).state, "resolved");
            await w.client.request("resolve_task", { threadId: id, resolved: false });
            await w.state(id, "idle");
            // Already integrated by the user outside Projects is not the same as unused.
            git(w.workspace, "merge", "--ff-only", "pi-t01-review");
            await w.client.request("resolve_task", { threadId: id });
            await w.state(id, "resolved");
            assert.equal((await view(w, id)).status, "kept");
            assert.equal(read(w.workspace, "a.txt"), "changed\n");
            assert.equal(read(folder, "a.txt"), "changed\n");
            git(w.workspace, "worktree", "remove", folder);
            assert.equal((await resolve()).state, "resolved");
            await w.client.request("resolve_task", { threadId: id, resolved: false });
            await assert.rejects(resolve(), /missing worktree/);
            assert.ok(!w.events.some((e) => ["decision_requested", "decision_answered", "worktree_finished"].includes(e.type)));
        }
        finally {
            await w.close();
        }
    });
    test("a bare discard cannot ride on an unrelated pending question", async () => {
        const w = await world((ask) => {
            if (ask.lastRole !== "user")
                return done;
            if (ask.all.includes("Brief for Question"))
                return call("request_decision", { question: "Ship it?" });
            return call("post_update", { text: "Ready" });
        }, { setup: ({ workspace }) => repo(workspace) });
        try {
            const tree = await w.start("Tree", { worktree: true });
            await w.state(tree, "idle");
            const branch = (await view(w, tree)).branch;
            const ask = await w.start("Question");
            await w.state(ask, "waiting_user");
            assert.equal((await w.snapshot()).decisions.length, 1);
            const bare = await w.ask("discard");
            await assert.rejects(w.client.request("finish_worktree", { threadId: tree, action: "discard", userMessageId: bare }), { code: "NEEDS_CONFIRM" });
            assert.ok(branches(w.workspace).includes(branch), "the branch is still there");
            await choose(w, tree, "discard");
            await until("the branch to go", async () => !branches(w.workspace).includes(branch));
        }
        finally {
            await w.close();
        }
    });
    test("a thread works on its own branch, and nothing changes in the folder until the user merges", async () => {
        const w = await world(works("pwd > where.txt; cat .env > seen.txt; echo two > a.txt; git add -A; git commit -qm change"), { setup: ({ workspace }) => { repo(workspace); put(path.join(workspace, "b.txt"), "mine\n"); } });
        try {
            const id = await w.start("Change A", { worktree: true });
            await w.state(id, "resolved");
            assert.deepEqual((await w.snapshot()).decisions, []);
            const { branch, path: folder } = await view(w, id);
            assert.equal(branch, "pi-t01-change-a");
            assert.equal(realpathSync(folder), realpathSync(path.join(w.projectsRoot, w.projectId, "worktrees", "T01")));
            assert.equal(read(folder, "where.txt").trim(), folder);
            assert.equal(read(folder, "seen.txt"), "KEY=1\n", ".env came along");
            assert.equal(read(folder, "b.txt"), "one\n", "uncommitted changes did not");
            assert.match(w.asks[0].system, /your own Git worktree/);
            assert.match(w.asks[0].system, /Copied from the user's folder because Git ignores them: .*\.env/);
            assert.match(w.asks[0].system, /not here: .*dist\//);
            assert.equal(read(w.workspace, "a.txt"), "one\n");
            await until("rest", async () => !(await w.thread(id)).thread.runStartedAt);
            await choose(w, id, "merge");
            await until("merged", async () => (await view(w, id)).status === "merged");
            assert.equal(read(w.workspace, "a.txt"), "two\n");
            assert.equal(read(w.workspace, "b.txt"), "mine\n", "the user's uncommitted edit is untouched");
            assert.equal((await view(w, id)).status, "merged");
            assert.ok(!existsSync(folder));
            assert.deepEqual(branches(w.workspace), ["main"]);
            assert.ok(w.events.some((e) => e.type === "worktree_finished" && /Merged into main.*Nothing was pushed/.test(e.payload.summary)));
        }
        finally {
            await w.close();
        }
    });
    test("a conflict goes back to the thread, and the user is asked again", async () => {
        const w = await world((ask) => {
            if (ask.last.includes("merge-needs-work"))
                return call("bash", { command: "git merge main; echo both > a.txt; git add -A; git commit -qm resolved" });
            return works("echo theirs > a.txt; git commit -qam theirs")(ask);
        }, { setup: ({ workspace }) => repo(workspace) });
        try {
            const id = await w.start("Conflict", { worktree: true });
            await w.state(id, "resolved");
            await until("rest", async () => !(await w.thread(id)).thread.runStartedAt);
            put(path.join(w.workspace, "a.txt"), "ours\n");
            git(w.workspace, "commit", "-qam", "ours");
            await choose(w, id, "merge");
            const second = await question(w, id);
            assert.equal(read(w.workspace, "a.txt"), "ours\n");
            assert.equal(git(w.workspace, "status", "--porcelain"), "", "no conflict in the user's folder");
            assert.ok(w.asks.some((a) => /both sides edited: a\.txt/.test(a.last)));
            assert.match(second.question, /branch pi-t01-conflict: 2 commits.*Changed a\./);
            assert.deepEqual([second.source, second.options.map((o) => o.label)], ["worktree", ["Merge into main", "Keep for later", "Discard"]]);
            await until("rest", async () => !(await w.thread(id)).thread.runStartedAt);
            const answer = async (text, value) => w.client.request("answer_decision", { decisionId: second.id, userMessageId: await w.ask(text), outcome: "answered", answer: value });
            await assert.rejects(answer("looks nice", "Merge into main"), { code: "NEEDS_CONFIRM" });
            await assert.rejects(answer("looks nice", "Discard"), { code: "NEEDS_CONFIRM" });
            await assert.rejects(answer("rename it first", "rename it"), /Merge, Keep or Discard/);
            await answer("merge T01", "Merge into main");
            await w.state(id, "resolved");
            assert.equal(read(w.workspace, "a.txt"), "both\n");
        }
        finally {
            await w.close();
        }
    });
    test("a merge that would overwrite uncommitted work, or land on another branch, is refused", async () => {
        const w = await world(works("echo two > a.txt; git commit -qam two"), { setup: ({ workspace }) => repo(workspace) });
        try {
            const id = await w.start("Overlap", { worktree: true });
            await w.state(id, "resolved");
            await until("rest", async () => !(await w.thread(id)).thread.runStartedAt);
            put(path.join(w.workspace, "a.txt"), "unsaved\n");
            await choose(w, id, "merge");
            const again = await question(w, id);
            await assert.rejects(w.client.request("resolve_task", { threadId: id }), /open questions/);
            assert.match(again.question, /Not merged\..*not committed.*a\.txt/);
            assert.equal(read(w.workspace, "a.txt"), "unsaved\n");
            git(w.workspace, "checkout", "-q", "a.txt");
            git(w.workspace, "checkout", "-q", "-b", "other");
            await choose(w, id, "merge");
            await until("the branch reason", async () => (await w.snapshot()).decisions.some((d) => /on branch other now, not on main/.test(d.question)));
            git(w.workspace, "checkout", "-q", "main");
            await choose(w, id, "merge");
            await w.state(id, "resolved");
            assert.equal(read(w.workspace, "a.txt"), "two\n");
        }
        finally {
            await w.close();
        }
    });
    test("keep leaves the branch for later, discard can be undone by commit ID, and published files survive", async () => {
        const w = await world((ask) => {
            if (ask.lastRole === "user")
                return call("bash", { command: "echo two > a.txt; echo '# Report' > report.md; git add -A; git commit -qm two" });
            if (ask.turn === 1)
                return call("publish_artifact", { path: "report.md", title: "Report" });
            return ask.turn === 2 ? call("resolve_self", { summary: "Done." }) : done;
        }, { setup: ({ workspace }) => repo(workspace) });
        try {
            const id = await w.start("Keep", { worktree: true });
            await w.state(id, "resolved");
            await until("rest", async () => !(await w.thread(id)).thread.runStartedAt);
            await choose(w, id, "keep");
            await until("explicit keep", () => w.events.some((e) => e.type === "worktree_finished" && e.payload.by === "user" && e.payload.resolved));
            const kept = await view(w, id);
            assert.equal(kept.status, "kept");
            assert.ok(existsSync(kept.path) && branches(w.workspace).includes(kept.branch));
            await choose(w, id, "discard");
            await until("the discard", async () => (await view(w, id)).status === "discarded");
            assert.ok(!existsSync(kept.path));
            assert.deepEqual(branches(w.workspace), ["main"]);
            assert.equal(read(w.workspace, "a.txt"), "one\n");
            const summary = w.events.findLast((e) => e.type === "worktree_finished").payload.summary;
            git(w.workspace, "branch", "back", /git branch \S+ (\w+)/.exec(summary)[1]);
            assert.equal(git(w.workspace, "show", "back:a.txt"), "two");
            const [report] = (await w.snapshot()).artifacts;
            assert.equal(path.basename(report.path), "report.md");
            assert.equal(read(report.path), "# Report\n");
        }
        finally {
            await w.close();
        }
    });
    test("uncommitted work must be committed first, and a thread that changed nothing leaves nothing", async () => {
        const w = await world((ask) => {
            if (ask.all.includes("Brief for Nothing"))
                return ask.lastRole === "user" ? call("resolve_self", { summary: "Nothing to do." }) : done;
            if (ask.lastRole === "user")
                return call("bash", { command: "echo two > a.txt" });
            if (/not committed: a\.txt/.test(ask.last))
                return call("bash", { command: "git commit -qam two" });
            return ask.last.includes("resolved.") ? done : call("resolve_self", { summary: "Done." });
        }, { setup: ({ workspace }) => repo(workspace) });
        try {
            const dirty = await w.start("Dirty", { worktree: true }), nothing = await w.start("Nothing", { worktree: true });
            await w.state(dirty, "resolved");
            assert.equal((await view(w, dirty)).status, "kept");
            await w.state(nothing, "resolved");
            await until("the cleanup", async () => (await view(w, nothing)).status === "unused");
            assert.deepEqual(branches(w.workspace), ["main", "pi-t01-dirty"]);
        }
        finally {
            await w.close();
        }
    });
    test("restart cancels only unchanged legacy housekeeping without recording an answer", async () => {
        const w = await world(works("echo two > a.txt; git commit -qam two"), { setup: ({ workspace }) => repo(workspace) });
        try {
            const ids = await Promise.all(["Clean", "Dirty", "Changed", "Blocked", "Failed merge"].map((name) => w.start(name, { worktree: true })));
            await Promise.all(ids.map((id) => w.state(id, "resolved")));
            await until("rest", () => !w.store((s) => s.get("SELECT 1 FROM runs WHERE status IN ('starting','running')")));
            const trees = await Promise.all(ids.map((id) => view(w, id)));
            await w.client.request("shutdown", {});
            await until("shutdown", () => !w.supervisorPid());
            w.store((s) => s.tx(() => {
                ids.forEach((id, i) => {
                    const tree = trees[i];
                    const old = { ...JSON.parse(s.threadRow(id).worktree_json), status: "ready", asked: git(tree.path, "rev-parse", "HEAD") };
                    s.run("UPDATE threads SET worktree_json=? WHERE id=?", JSON.stringify(old), id);
                    s.setThreadState(id, "waiting_user");
                    const question = i === 4 ? "Not merged. Check the target." : `The work is ready on branch ${tree.branch}: 1 commit, 1 file changed (+1 −1). Changed a.\nWhat should happen with it?`;
                    s.run("INSERT INTO decisions(id, project_id, thread_id, source, kind, question, status, created_at) VALUES(?,?,?,'worktree','question',?,'pending',?)", `old${i}`, w.projectId, id, question, Date.now());
                });
                s.run("INSERT INTO decisions(id, project_id, thread_id, source, kind, question, status, created_at) VALUES('real',?,?,'tool','question','Ship it?','pending',?)", w.projectId, ids[3], Date.now());
            }));
            put(path.join(trees[1].path, "a.txt"), "dirty\n");
            git(trees[2].path, "commit", "--allow-empty", "-qm", "new work");
            await w.reconnect();
            await w.state(ids[0], "resolved");
            assert.equal((await view(w, ids[0])).status, "kept");
            assert.equal(read(trees[0].path, "a.txt"), "two\n");
            assert.equal(read(w.workspace, "a.txt"), "one\n");
            const row = w.store((s) => s.get("SELECT * FROM decisions WHERE id='old0'"));
            assert.deepEqual([row.status, row.outcome, row.answer_json, row.interpreted_by, row.answer_message_id], ["cancelled", null, null, null, null]);
            assert.deepEqual((await w.snapshot()).decisions.map((d) => d.id), ["old1", "old2", "old3", "old4", "real"]);
            await assert.rejects(w.client.request("resolve_task", { threadId: ids[3] }), /open questions/);
        }
        finally {
            await w.close();
        }
    });
    test("an upgrade during a legacy merge repair still asks before merging, but only once", async () => {
        const w = await world((ask) => {
            if (ask.last.includes("merge-needs-work"))
                return call("bash", { command: "git merge main; echo both > a.txt; git add -A; git commit -qm resolved" });
            if (ask.all.includes("merge-needs-work"))
                return done;
            return works("echo theirs > a.txt; git commit -qam theirs")(ask);
        }, { setup: ({ workspace }) => repo(workspace) });
        try {
            const id = await w.start("Upgrade", { worktree: true });
            await w.state(id, "resolved");
            await until("rest", async () => !(await w.thread(id)).thread.runStartedAt);
            put(path.join(w.workspace, "a.txt"), "ours\n");
            git(w.workspace, "commit", "-qam", "ours");
            await choose(w, id, "merge");
            // Git rewrites a.txt while it merges and aborts inside the worktree, so a read can land between unlink and rewrite.
            await until("repair", async () => { try {
                return read((await view(w, id)).path, "a.txt") === "both\n";
            }
            catch {
                return false;
            } });
            await w.state(id, "idle");
            await w.client.request("shutdown", {});
            await until("shutdown", () => !w.supervisorPid());
            w.store((s) => s.tx(() => s.run("UPDATE threads SET worktree_json=json_remove(worktree_json,'$.retryMerge') WHERE id=?", id)));
            await w.reconnect();
            await w.client.request("resolve_task", { threadId: id });
            assert.match((await question(w, id)).question, /Merge needs confirmation/);
            assert.equal(read(w.workspace, "a.txt"), "ours\n");
            await choose(w, id, "keep");
            await w.state(id, "resolved");
            await w.client.request("resolve_task", { threadId: id, resolved: false });
            await w.client.request("shutdown", {});
            await until("shutdown", () => !w.supervisorPid());
            await w.reconnect();
            await w.client.request("resolve_task", { threadId: id });
            await w.state(id, "resolved");
            assert.deepEqual((await w.snapshot()).decisions, []);
        }
        finally {
            await w.close();
        }
    });
    test("a restart finishes a merge the user already chose", async () => {
        const w = await world(works("echo two > a.txt; git commit -qam two"), { setup: ({ workspace }) => repo(workspace) });
        try {
            const id = await w.start("Crash", { worktree: true });
            await w.state(id, "resolved");
            await until("rest", async () => !(await w.thread(id)).thread.runStartedAt);
            process.kill(w.supervisorPid(), "SIGKILL");
            await until("the crash", () => { try {
                process.kill(w.supervisorPid(), 0);
                return false;
            }
            catch {
                return true;
            } });
            // As if it had crashed right after the user chose.
            w.store((s) => { const t = JSON.parse(s.threadRow(id).worktree_json); s.tx(() => s.run("UPDATE threads SET worktree_json=? WHERE id=?", JSON.stringify({ ...t, finishing: "merge" }), id)); });
            await w.reconnect();
            await until("resumed merge", async () => (await view(w, id)).status === "merged");
            assert.equal(read(w.workspace, "a.txt"), "two\n");
        }
        finally {
            await w.close();
        }
    });
    test("asking in chat: uncommitted files are named, Git is set up only with a yes, and secrets stay out of the commit", async () => {
        const w = await world((ask) => {
            if (ask.thread !== "coordinator")
                return works("echo two > a.txt; git add -A; git commit -qm two")(ask);
            return ask.last.includes("worktree please") ? call("start_task", { title: "Change A", brief: "Change it", citedMessageIds: [tagOf(ask.last)], worktree: true }) : done;
        }, { setup: ({ workspace }) => { put(path.join(workspace, "a.txt"), "one\n"); put(path.join(workspace, ".env"), "KEY=1\n"); put(path.join(workspace, "node_modules", "p.js"), "1\n"); } });
        register(w);
        let yes = false;
        const host = await coordinator(w, { answer: (d) => (d.method === "select" ? (yes ? "Yes" : "No") : yes) });
        try {
            await host.send("/project open");
            await host.say("worktree please");
            assert.match(host.dialogs.at(-1).title, /^Set up Git in this folder\?/);
            assert.match(host.dialogs.at(-1).title, /runs git init and saves 1 file as the first commit/);
            assert.ok(!existsSync(path.join(w.workspace, ".git")));
            assert.equal((await w.snapshot()).threads.length, 0);
            yes = true;
            await host.say("worktree please, again: worktree please");
            assert.equal(git(w.workspace, "ls-files"), "a.txt");
            await w.state("T01", "resolved");
            await until("retention report", async () => (await host.entries("pi-projects-report")).some((e) => e.data.kind === "resolved" && /Kept pi-t01-change-a.*\/project worktree T01/.test(e.data.body)));
            assert.equal(read((await view(w, "T01")).path, ".env"), "KEY=1\n");
            put(path.join(w.workspace, "new.txt"), "x");
            yes = false;
            await host.say("one more worktree please");
            assert.match(host.dialogs.at(-1).message, /will not contain these uncommitted changes:\n\nnew\.txt/);
            assert.equal((await w.snapshot()).threads.length, 1);
            yes = true;
            await host.send("/project worktree T01 merge");
            await until("explicit merge", async () => (await view(w, "T01")).status === "merged");
            assert.equal(read(w.workspace, "a.txt"), "two\n");
            await until("the report", async () => (await host.entries("pi-projects-report")).some((e) => e.data.kind === "resolved" && /Merged into main/.test(e.data.body)));
        }
        finally {
            await host.close();
            await w.close();
        }
    });
});
test("what is copied into a worktree, and what is never committed", async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "pi-projects-copy-")));
    try {
        const root = path.join(dir, "repo"), folder = path.join(dir, "tree");
        mkdirSync(root);
        repo(root);
        put(path.join(root, "app", ".env.local"), "L=1\n");
        put(path.join(root, ".gitignore"), ".env*\nnode_modules/\ndist/\nlocal.json\nsecret/\n");
        git(root, "add", "-A");
        git(root, "commit", "-qm", "x");
        put(path.join(root, "local.json"), "{}");
        put(path.join(root, "loose.txt"), "not ignored");
        put(path.join(root, ".worktreeinclude"), "local.json\nloose.txt\ndist/out.js\n");
        symlinkSync("pkg", path.join(root, "node_modules", "link"));
        mkdirSync(folder);
        const { copied, left } = await copyIgnored(root, folder);
        assert.equal(read(folder, ".env"), "KEY=1\n");
        assert.equal(read(folder, "app", ".env.local"), "L=1\n");
        assert.equal(read(folder, "local.json"), "{}");
        assert.equal(read(folder, "dist", "out.js"), "1\n");
        assert.ok(!existsSync(path.join(folder, "loose.txt")), "only ignored files are copied");
        if (process.platform === "darwin") { // APFS clones; other disks leave it to the thread.
            assert.equal(read(folder, "node_modules", "link", "index.js"), "1\n");
            writeFileSync(path.join(folder, "node_modules", "pkg", "index.js"), "changed");
            assert.equal(read(root, "node_modules", "pkg", "index.js"), "1\n", "a clone, not a link");
        }
        else
            assert.ok([...copied, ...left].includes("node_modules/"));
        const plain = path.join(dir, "plain");
        put(path.join(plain, "code.js"), "1");
        put(path.join(plain, "server.pem"), "k");
        put(path.join(plain, "node_modules", "x.js"), "1");
        assert.deepEqual(await previewFirstCommit(plain), { files: 1, nested: [] });
        assert.equal((await inspectRepo(plain)).state, "none", "a preview changes nothing");
        await createRepo(plain);
        assert.equal(git(plain, "ls-files"), "code.js");
        assert.equal((await inspectRepo(plain)).state, "ready");
        assert.match(firstCommitProblem(dir, await previewFirstCommit(dir)), /contains other Git repositories \(plain\/, repo\/\)/);
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
