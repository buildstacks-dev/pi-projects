import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { clean } from "./style.js";

/** The selected text as clean lines, the way both the thread tab and the main chat quote it. */
export function selectionLines(selection: string): string[] {
  return stripTerminalSequences(selection).replace(/\r\n?/g, "\n").split("\n").map((line) => clean(line).trimEnd());
}

/** The quoted selection and comment block, or undefined when either is blank. */
export function selectionCommentBlock(selection: string, comment: string): string | undefined {
  const note = clean(stripTerminalSequences(comment).replace(/\r\n?/g, "\n")).trim();
  if (!note) return undefined;
  const lines = selectionLines(selection);
  if (!clean(lines.join("\n")).trim()) return undefined;
  const quote = lines.map((line) => `> ${line}`).join("\n");
  return `${quote}\n\n${note}`;
}

/** Formats a quoted selection and comment for a thread's reply draft, or undefined when either is blank. */
export function formatSelectionComment(selection: string, comment: string, draft = ""): string | undefined {
  const block = selectionCommentBlock(selection, comment);
  if (!block) return undefined;
  return draft.trim() ? `${draft.trimEnd()}\n\n${block}` : block;
}

/** Appends the quoted block to Pi's input box without changing any text that was already there. */
export function appendSelectionComment(selection: string, comment: string, draft = ""): string | undefined {
  const block = selectionCommentBlock(selection, comment);
  if (!block) return undefined;
  if (!draft) return block;
  const separator = draft.endsWith("\n\n") ? "" : draft.endsWith("\n") ? "\n" : "\n\n";
  return `${draft}${separator}${block}`;
}
