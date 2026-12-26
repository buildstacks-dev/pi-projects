import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openFile } from "../viewer/open-file.js";
test("files open with the right program on this computer and on another one", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pi-open-"));
    const log = path.join(dir, "log");
    const script = (name, body) => { const file = path.join(dir, name); writeFileSync(file, `#!/bin/sh\necho "${name} $*" >> "${log}"\n${body}\n`); chmodSync(file, 0o755); return file; };
    const calls = () => { const text = existsSync(log) ? readFileSync(log, "utf8") : ""; rmSync(log, { force: true }); return text.trim().split("\n").filter((l) => !l.includes("client ls")); };
    try {
        const page = path.join(dir, "page one.html"), notes = path.join(dir, "notes.md"), risky = path.join(dir, "go.command");
        for (const file of [page, notes, risky])
            writeFileSync(file, "x");
        const opener = script("opener", 'case "$1" in *.md) echo "No application knows how to open it" >&2; exit 1;; esac');
        const refuse = script("rex-here", 'case "$1" in client) echo "{\\"clients\\":[]}";; *) echo "Rex opens a file link only from a terminal on another computer, by downloading the file." >&2; exit 1;; esac');
        const accept = script("rex-away", 'case "$1" in client) echo "{\\"clients\\":[]}";; esac');
        const broken = script("rex-broken", "echo Remote Control is off >&2; exit 1");
        const here = { platform: "darwin", opener, rexBin: refuse, rexBlock: "block:1" };
        assert.equal(await openFile(page, here), "Opened page one.html");
        assert.deepEqual(calls(), [`rex-here open ${page}`, `opener ${page}`]);
        await openFile(notes, { ...here, edit: true });
        assert.equal(calls().at(-1), `opener -t ${notes}`);
        await openFile(notes, { ...here, rexBin: "" });
        assert.deepEqual(calls(), [`opener ${notes}`, `opener -t ${notes}`], "a file without an app opens as text");
        assert.match(await openFile(risky, here), /shown in its folder/);
        assert.equal(calls().at(-1), `opener -R ${risky}`);
        await openFile(page, { ...here, rexBin: accept });
        assert.deepEqual(calls(), [`rex-away open ${page}`]);
        assert.match(await openFile(notes, { ...here, rexBin: accept, edit: true }), /Opened a copy/);
        await assert.rejects(openFile(page, { ...here, rexBin: broken }), /Remote Control is off/);
        await assert.rejects(openFile(path.join(dir, "gone.md"), here), /no longer exists/);
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
