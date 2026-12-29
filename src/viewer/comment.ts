import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { clean } from "./style.js";

/** The selected text as clean lines, the way both the thread tab and the main chat quote it. */
export function selectionLines(selection: string): string[] {
  return stripTerminalSequences(selection).replace(/\r\n?/g, "\n").split("\n").map((line) => clean(line).trimEnd());
}

/** Formats a quoted selection and comment for the input box or reply draft, or undefined when either is blank. */
export function formatSelectionComment(selection: string, comment: string, draft = ""): string | undefined {
  const note = clean(stripTerminalSequences(comment).replace(/\r\n?/g, "\n")).trim();
  if (!note) return undefined;
  const lines = selectionLines(selection);
  if (!clean(lines.join("\n")).trim()) return undefined;
  const quote = lines.map((line) => `> ${line}`).join("\n");
  const block = `${quote}\n\n${note}`;
  return draft.trim() ? `${draft.trimEnd()}\n\n${block}` : block;
}
