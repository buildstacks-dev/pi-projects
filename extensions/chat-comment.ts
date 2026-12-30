import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component, CURSOR_MARKER, Editor, type EditorTheme, type Focusable, type KeyId, matchesKey, type NativeClipboard, type OverlayOptions, type TUI, truncateToWidth, visibleWidth,
} from "@earendil-works/pi-tui";
import { clip } from "../src/viewer/style.js";
import { appendSelectionComment, selectionLines } from "../src/viewer/comment.js";

/** Not a Pi default binding: Ctrl-\ sends 0x1c in common terminals and Rex. */
export const COMMENT_SHORTCUT: KeyId = "ctrl+\\";

export const SELECTION_FIRST = "Select text first";
export const NOT_FULLSCREEN = "Comment on selection needs Pi in fullscreen mode.";
export const NO_CLIPBOARD = "Comment on selection needs a readable clipboard, so it does not work here (for example over SSH).";
export const COPY_FAILED = "Could not copy the selection to read it.";
export const READ_FAILED = "Could not read the selection from the clipboard.";

/** Pi's own test for a clipboard that reaches the local machine rather than only the terminal. */
export function isRemoteClipboard(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.MOSH_CONNECTION || env.PI_CLIPBOARD_OSC52 === "1");
}

type SelectionTui = {
  hasActiveSelection(): boolean;
  copyActiveSelectionToClipboard(): Promise<boolean>;
  resetTextSelection(): void;
};

function selectionTui(tui: TUI | undefined): SelectionTui | undefined {
  if (!tui || tui.mode !== "fullscreen") return undefined;
  const candidate = tui as unknown as Partial<SelectionTui>;
  if (typeof candidate.hasActiveSelection !== "function" || typeof candidate.copyActiveSelectionToClipboard !== "function" || typeof candidate.resetTextSelection !== "function") return undefined;
  return candidate as SelectionTui;
}

export function chatStatus(tui: TUI, status: string, width: number): string {
  const view = selectionTui(tui);
  const hint = "Ctrl+\\ comment";
  const full = `${status} · ${hint} on selection`;
  if (view && visibleWidth(full) <= width) return full;
  // On narrow screens keep the project counts until the user selects text.
  return truncateToWidth(view?.hasActiveSelection() ? `${hint} · ${status}` : status, width);
}

export interface CommentOnSelectionOptions {
  tui?: TUI;
  clipboard?: NativeClipboard;
  remote?: boolean;
  getEditorText(): string;
  setEditorText(text: string): void;
  askComment(selection: string): Promise<string | undefined>;
  notify(message: string, level?: "info" | "warning" | "error"): void;
}

/** Takes the current fullscreen selection through the clipboard, asks for a comment and appends the quote to Pi's input box. */
export async function commentOnSelection(options: CommentOnSelectionOptions): Promise<"added" | "cancelled" | "refused"> {
  const view = selectionTui(options.tui);
  if (!view) { options.notify(NOT_FULLSCREEN, "warning"); return "refused"; }
  if (!view.hasActiveSelection()) { options.notify(SELECTION_FIRST, "info"); return "refused"; }
  if (options.remote || !options.clipboard) { options.notify(NO_CLIPBOARD, "warning"); return "refused"; }
  let copied = false;
  try { copied = await view.copyActiveSelectionToClipboard(); } catch { copied = false; }
  if (!copied) { options.notify(COPY_FAILED, "warning"); return "refused"; }
  let selection: string | null | undefined;
  try { selection = await options.clipboard.getText(); }
  catch { options.notify(READ_FAILED, "warning"); return "refused"; }
  if (selection === undefined) { options.notify(NO_CLIPBOARD, "warning"); return "refused"; }
  if (!selection) { options.notify(READ_FAILED, "warning"); return "refused"; }
  const comment = await options.askComment(selection);
  if (comment === undefined) return "cancelled";
  const next = appendSelectionComment(selection, comment, options.getEditorText());
  if (!next) return "cancelled";
  options.setEditorText(next);
  view.resetTextSelection();
  return "added";
}

function editorTheme(theme: Theme): EditorTheme {
  return {
    borderColor: (text) => theme.fg("borderMuted", text),
    selectList: {
      selectedPrefix: (text) => theme.fg("accent", text),
      selectedText: (text) => theme.fg("accent", text),
      description: (text) => theme.fg("muted", text),
      scrollInfo: (text) => theme.fg("muted", text),
      noMatch: (text) => theme.fg("muted", text),
    },
  };
}

function panelPainter(theme: Theme) {
  const base = theme.getBgAnsi("toolPendingBg");
  return (line: string, width: number): string => {
    const clipped = truncateToWidth(line, width);
    const padded = clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
    if (!base) return padded.includes("\u001b[") ? `${padded}\u001b[0m` : padded;
    return `${base}${padded.replace(/\u001b\[(?:0|39|49|22;39)?m/g, (reset) => reset + base)}\u001b[0m`;
  };
}

/** The same small comment box as a thread tab, as an overlay component for Pi's main chat. */
export function makeCommentBox(tui: TUI, theme: Theme, selection: string, done: (value: string | undefined) => void): Component & Focusable {
  const commentEditor = new Editor(tui, editorTheme(theme), { paddingX: 0 });
  let settled = false;
  const finish = (value: string | undefined): void => { if (settled) return; settled = true; done(value); };
  commentEditor.onSubmit = (value) => finish(value);
  const previewText = selectionLines(selection).join("\n");
  return {
    get focused() { return commentEditor.focused; },
    set focused(value: boolean) { commentEditor.focused = value; },
    handleInput: (data) => {
      if (matchesKey(data, "escape")) { finish(undefined); return; }
      commentEditor.handleInput(data);
    },
    handleMouse: (event) => (event.type === "press" || event.type === "click" ? { handled: true, focus: true, render: false } : undefined),
    invalidate: () => commentEditor.invalidate(),
    render: (width) => {
      const paint = panelPainter(theme);
      if (width < 6) return [paint(truncateToWidth(theme.bold("Comment"), width), width)];
      const inner = width - 4, rows = tui.terminal.rows || 40;
      const budget = Math.max(4, Math.min(rows >= 10 ? rows - 3 : rows, 12)), interior = Math.max(1, budget - 3);
      const border = theme.fg("borderMuted", "│");
      const frame = (line: string) => {
        const clipped = truncateToWidth(line, inner);
        return paint(`${border} ${clipped}${" ".repeat(Math.max(0, inner - visibleWidth(clipped)))} ${border}`, width);
      };
      const previewMax = interior >= 6 ? 2 : interior >= 4 ? 1 : 0;
      const preview = previewMax ? clip(previewText, Math.max(1, inner - 2), "", previewMax).map((line) => `${theme.fg("accent", "▎")} ${theme.fg("muted", line)}`) : [];
      const editorBudget = Math.max(1, interior - preview.length);
      const rawBox = commentEditor.render(inner);
      let shownBox = rawBox;
      if (rawBox.length > editorBudget) {
        const middle = rawBox.slice(1, -1);
        const cursor = Math.max(0, middle.findIndex((line) => line.includes(CURSOR_MARKER) || line.includes("\u001b_pi:fc\u0007") || line.includes("\u001b[7m")));
        if (editorBudget >= 3) {
          const keep = editorBudget - 2, from = Math.max(0, Math.min(cursor - Math.floor(keep / 2), middle.length - keep));
          shownBox = [rawBox[0]!, ...middle.slice(from, from + keep), rawBox.at(-1)!];
        } else {
          const from = Math.max(0, Math.min(cursor - Math.floor(editorBudget / 2), middle.length - editorBudget));
          shownBox = middle.slice(from, from + editorBudget);
        }
      }
      const label = inner >= 22 ? " Comment on selection " : inner >= 10 ? " Comment " : "";
      const dashes = Math.max(0, width - 2 - (label ? visibleWidth(label) + 1 : 0));
      const top = paint(`${theme.fg("borderMuted", `┌${label ? "─" : ""}`)}${label ? theme.bold(theme.fg("accent", label)) : ""}${theme.fg("borderMuted", `${"─".repeat(dashes)}┐`)}`, width);
      const keys: [string, string][] = inner < 22 ? [["Enter", "add"], ["Esc", "no"]]
        : [["Enter", inner < 31 ? "add" : "add to input"], ["Esc", "cancel"], ["Shift+Enter", "new line"]];
      const hint = keys.map(([key, text]) => `${theme.bold(key)} ${theme.fg("muted", text)}`).join("   ");
      const bottom = paint(theme.fg("borderMuted", `└${"─".repeat(width - 2)}┘`), width);
      return [top, ...preview.map(frame), ...shownBox.map(frame), frame(hint), bottom];
    },
  };
}

export function commentOverlayOptions(tui: TUI): OverlayOptions {
  const columns = tui.terminal.columns || 80;
  return { anchor: "bottom-center", width: Math.max(12, Math.min(64, columns - 4)), maxHeight: "100%", offsetY: -2, margin: { left: 1, right: 1 } };
}

/** Opens Pi's comment overlay and resolves with the comment, or undefined when the user presses Esc. */
export function askForComment(ui: Pick<ExtensionUIContext, "custom">, tui: TUI, selection: string): Promise<string | undefined> {
  return ui.custom<string | undefined>((overlayTui, theme, _keybindings, done) => makeCommentBox(overlayTui, theme, selection, done), { overlay: true, overlayOptions: commentOverlayOptions(tui) });
}
