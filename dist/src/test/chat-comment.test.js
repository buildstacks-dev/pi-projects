import assert from "node:assert/strict";
import { test } from "node:test";
import { matchesKey } from "@earendil-works/pi-tui";
import { chatStatus, COMMENT_SHORTCUT, commentOnSelection, COPY_FAILED, isRemoteClipboard, makeCommentBox, NO_CLIPBOARD, NOT_FULLSCREEN, READ_FAILED, SELECTION_FIRST, } from "../../extensions/chat-comment.js";
import { appendSelectionComment, formatSelectionComment } from "../viewer/comment.js";
const plainTheme = {
    fg: (_color, text) => text,
    bg: (_color, text) => text,
    bold: (text) => text,
    getBgAnsi: () => "",
};
function fakeTUI(mode = "fullscreen") {
    const state = { active: true, copied: 0, resets: 0, copyResult: true, copyText: "selected" };
    let readValue = "old clipboard";
    let onCopy = () => { readValue = state.copyText; };
    const tui = {
        mode,
        hasActiveSelection: () => state.active,
        async copyActiveSelectionToClipboard() {
            state.copied++;
            if (state.copyResult instanceof Error)
                throw state.copyResult;
            if (state.copyResult)
                onCopy();
            return state.copyResult;
        },
        resetTextSelection() { state.resets++; },
    };
    return {
        tui: tui,
        state,
        setReadValue(value) { readValue = value; },
        onCopy(fn) { onCopy = fn; },
        clipboard(onRead) {
            const clipboard = {
                reads: 0,
                async getText() {
                    clipboard.reads++;
                    onRead?.();
                    if (readValue instanceof Error)
                        throw readValue;
                    return readValue;
                },
                async getImage() { return null; },
            };
            return clipboard;
        },
    };
}
function setup() {
    const fake = fakeTUI();
    const clipboard = fake.clipboard();
    const notes = [];
    const asked = [];
    let editor = "Existing text  ";
    let comment = "Why?";
    return {
        fake, clipboard, notes, asked,
        get editor() { return editor; },
        set editor(value) { editor = value; },
        set comment(value) { comment = value; },
        options: {
            tui: fake.tui,
            clipboard,
            remote: false,
            getEditorText: () => editor,
            setEditorText: (text) => { editor = text; },
            askComment: async (selection) => { asked.push(selection); return comment; },
            notify: (message) => { notes.push(message); },
        },
    };
}
test("main chat comment: quotes the current selection and appends to the input without sending", async () => {
    const h = setup();
    h.fake.state.copyText = "alpha  \nbravo\u001b[31m";
    const outcome = await commentOnSelection(h.options);
    assert.equal(outcome, "added");
    assert.equal(h.fake.state.copied, 1, "copies the selection first");
    assert.equal(h.fake.state.resets, 1, "clears the selection after adding");
    assert.equal(h.clipboard.reads, 1, "reads only after and because the copy succeeded");
    assert.deepEqual(h.asked, ["alpha  \nbravo\u001b[31m"]);
    assert.equal(h.editor, appendSelectionComment(h.asked[0], "Why?", "Existing text  "));
    assert.equal(h.editor, "Existing text  \n\n> alpha\n> bravo\n\nWhy?");
    assert.deepEqual(h.notes, []);
});
test("main chat comment: keeps trailing whitespace, blank lines and whitespace-only drafts exactly", () => {
    assert.equal(appendSelectionComment("q", "c", "Existing text  \n\n"), "Existing text  \n\n> q\n\nc");
    assert.equal(appendSelectionComment("q", "c", "   "), "   \n\n> q\n\nc");
    assert.equal(appendSelectionComment("q", "c", "line  \n"), "line  \n\n> q\n\nc");
    assert.equal(appendSelectionComment("q", "c", "\n\n"), "\n\n> q\n\nc");
    assert.equal(appendSelectionComment("q", "c", ""), "> q\n\nc");
    assert.equal(appendSelectionComment("q", "   ", "keep  "), undefined);
    assert.equal(formatSelectionComment("q", "c", "keep  \n"), "keep\n\n> q\n\nc", "thread tab keeps its trimming format");
});
test("main chat comment: repeated comments accumulate in the input in order", async () => {
    const h = setup();
    h.editor = "";
    h.fake.state.copyText = "first passage";
    h.comment = "One";
    assert.equal(await commentOnSelection(h.options), "added");
    assert.equal(h.editor, "> first passage\n\nOne");
    h.fake.state.active = true;
    h.fake.state.copyText = "second\npassage";
    h.comment = "Two";
    assert.equal(await commentOnSelection(h.options), "added");
    assert.equal(h.editor, "> first passage\n\nOne\n\n> second\n> passage\n\nTwo");
    assert.equal(h.fake.state.resets, 2);
});
test("main chat comment: Esc and empty comments change nothing and keep the selection", async () => {
    const h = setup();
    const before = h.editor;
    h.comment = undefined;
    assert.equal(await commentOnSelection(h.options), "cancelled");
    assert.equal(h.editor, before);
    assert.equal(h.fake.state.resets, 0);
    h.comment = "   \n ";
    assert.equal(await commentOnSelection(h.options), "cancelled");
    assert.equal(h.editor, before);
    assert.equal(h.fake.state.resets, 0);
    h.fake.state.copyText = "   ";
    h.comment = "Ignored";
    assert.equal(await commentOnSelection(h.options), "cancelled");
    assert.equal(h.editor, before);
});
test("main chat comment: says Select text first and never quotes stale clipboard content", async () => {
    const h = setup();
    h.fake.state.active = false;
    h.fake.state.copyText = "stale old clipboard";
    const before = h.editor;
    assert.equal(await commentOnSelection(h.options), "refused");
    assert.deepEqual(h.notes, [SELECTION_FIRST]);
    assert.equal(h.fake.state.copied, 0);
    assert.equal(h.clipboard.reads, 0);
    assert.deepEqual(h.asked, []);
    assert.equal(h.editor, before);
});
test("main chat comment: copy failure never reads the old clipboard", async () => {
    const h = setup();
    h.fake.state.copyResult = false;
    h.fake.setReadValue("old clipboard");
    assert.equal(await commentOnSelection(h.options), "refused");
    assert.deepEqual(h.notes, [COPY_FAILED]);
    assert.equal(h.clipboard.reads, 0, "old clipboard content is never read");
    assert.deepEqual(h.asked, []);
    h.notes.length = 0;
    h.fake.state.copyResult = new Error("boom");
    assert.equal(await commentOnSelection(h.options), "refused");
    assert.deepEqual(h.notes, [COPY_FAILED]);
    assert.equal(h.clipboard.reads, 0);
});
test("main chat comment: unavailable or failed clipboard reads give one-line messages", async () => {
    const h = setup();
    h.fake.onCopy(() => { });
    h.fake.setReadValue(undefined);
    assert.equal(await commentOnSelection(h.options), "refused");
    assert.deepEqual(h.notes, [NO_CLIPBOARD]);
    h.notes.length = 0;
    h.fake.setReadValue(null);
    assert.equal(await commentOnSelection(h.options), "refused");
    assert.deepEqual(h.notes, [READ_FAILED]);
    h.notes.length = 0;
    h.fake.setReadValue(new Error("nope"));
    assert.equal(await commentOnSelection(h.options), "refused");
    assert.deepEqual(h.notes, [READ_FAILED]);
    h.notes.length = 0;
    const before = h.fake.state.copied;
    const noClipboard = { ...h.options, clipboard: undefined };
    assert.equal(await commentOnSelection(noClipboard), "refused");
    assert.deepEqual(h.notes, [NO_CLIPBOARD]);
    assert.equal(h.fake.state.copied, before, "does not copy when no clipboard can be read");
    assert.ok(h.notes.every((n) => !n.includes("\n")), "messages stay on one line");
});
test("main chat comment: not fullscreen and remote sessions are refused in one line", async () => {
    const h = setup();
    const regular = { ...h.options, tui: fakeTUI("regular").tui };
    assert.equal(await commentOnSelection(regular), "refused");
    assert.deepEqual(h.notes, [NOT_FULLSCREEN]);
    h.notes.length = 0;
    const remote = { ...h.options, remote: true };
    assert.equal(await commentOnSelection(remote), "refused");
    assert.deepEqual(h.notes, [NO_CLIPBOARD]);
    assert.ok(h.notes.every((n) => !n.includes("\n")));
});
test("project widget advertises the fullscreen shortcut even in a narrow selection", () => {
    const h = setup();
    const status = "◆ Example · 1 working";
    assert.equal(chatStatus(h.fake.tui, status, 80), `${status} · Ctrl+\\ comment on selection`);
    assert.match(chatStatus(h.fake.tui, status, 24), /^Ctrl\+\\ comment/);
    assert.equal(chatStatus(fakeTUI("regular").tui, status, 80), status);
    assert.ok(matchesKey("\x1c", COMMENT_SHORTCUT));
    assert.ok(matchesKey("\x1b[92;5u", COMMENT_SHORTCUT));
    assert.ok(!matchesKey("c", COMMENT_SHORTCUT));
});
test("main chat comment: remote clipboard detection and shortcut choice", () => {
    assert.equal(isRemoteClipboard({}), false);
    assert.equal(isRemoteClipboard({ SSH_CONNECTION: "1 2 3 4" }), true);
    assert.equal(isRemoteClipboard({ SSH_CLIENT: "1 2 3" }), true);
    assert.equal(isRemoteClipboard({ MOSH_CONNECTION: "x" }), true);
    assert.equal(isRemoteClipboard({ PI_CLIPBOARD_OSC52: "1" }), true);
    assert.equal(COMMENT_SHORTCUT, "ctrl+\\");
});
test("main chat comment box: shows the quote preview and returns Enter text or Esc cancel", () => {
    const fakeTui = { terminal: { rows: 30, columns: 80 }, requestRender() { } };
    let done = Symbol("unset");
    const box = makeCommentBox(fakeTui, plainTheme, "\u001b[31malpha\u001b[0m\nbeta", (value) => { done = value; });
    const screen = box.render(64).join("\n").replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
    assert.match(screen, /Comment on selection/);
    assert.match(screen, /alpha/);
    assert.match(screen, /beta/);
    assert.match(screen, /add to input/);
    box.handleInput("Look here");
    box.handleInput("\r");
    assert.equal(done, "Look here");
    let cancelled = Symbol("unset");
    let called = 0;
    const other = makeCommentBox(fakeTui, plainTheme, "quote", (value) => { called++; cancelled = value; });
    other.handleInput("typed");
    other.handleInput("\u001b");
    other.handleInput("\r");
    assert.equal(cancelled, undefined);
    assert.equal(called, 1, "Esc settles the box once");
});
test("main chat comment box: narrow widths still draw a box", () => {
    const fakeTui = { terminal: { rows: 8, columns: 20 }, requestRender() { } };
    const box = makeCommentBox(fakeTui, plainTheme, "quote", () => { });
    const lines = box.render(20).join("\n").replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
    assert.match(lines, /Comment/);
    const tiny = box.render(5).join("\n").replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
    assert.match(tiny, /^Co/);
});
