import { stripVTControlCharacters } from "node:util";
import { type MarkdownTheme, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ThreadState } from "../protocol/wire.js";

// The terminal's own 16 colors, so panes follow the user's light or dark theme.
const sgr = (open: number, close: number) => (text: string) => `\u001b[${open}m${text}\u001b[${close}m`;
export const bold = sgr(1, 22), dim = sgr(2, 22), italic = sgr(3, 23), underline = sgr(4, 24), inverse = sgr(7, 27), strike = sgr(9, 29);
export const red = sgr(31, 39), green = sgr(32, 39), yellow = sgr(33, 39), blue = sgr(34, 39), magenta = sgr(35, 39), cyan = sgr(36, 39);

export const markdownTheme: MarkdownTheme = {
  heading: (t) => bold(cyan(t)), link: blue, linkUrl: dim, code: yellow, codeBlock: (t) => t, codeBlockBorder: dim, quote: italic, quoteBorder: dim,
  hr: dim, listBullet: cyan, bold, italic, strikethrough: strike, underline,
};
export const editorTheme = { borderColor: dim, selectList: { selectedPrefix: cyan, selectedText: cyan, description: dim, scrollInfo: dim, noMatch: dim } };

export const STATE: Record<ThreadState, { mark: string; label: string; color: (t: string) => string }> = {
  running: { mark: "●", label: "working", color: green }, waiting_user: { mark: "!", label: "needs you", color: yellow },
  queued: { mark: "◌", label: "queued", color: cyan }, idle: { mark: "○", label: "idle", color: dim },
  stopping: { mark: "◍", label: "stopping", color: yellow }, stopped: { mark: "■", label: "stopped", color: dim },
  interrupted: { mark: "↯", label: "interrupted", color: yellow }, failed: { mark: "✗", label: "failed", color: red }, resolved: { mark: "✓", label: "resolved", color: green },
};
export const EMOJI: Record<string, string> = { "+1": "👍", eyes: "👀", check: "✅", heart: "❤️" };

/** Text from models, tools and files can hold escape codes; none of them may reach the terminal. */
export const clean = (text: string): string => stripVTControlCharacters(text).replace(/\t/g, "  ").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "");
export const oneLine = (text: string): string => clean(text).replace(/\s+/g, " ").trim();
/** Left text cut to fit, right text always shown. */
export function row(left: string, right: string, width: number): string {
  const space = Math.max(0, width - visibleWidth(right) - (right ? 1 : 0));
  const cut = truncateToWidth(left, space);
  return right ? truncateToWidth(cut + " ".repeat(Math.max(0, space - visibleWidth(cut)) + 1) + right, width) : cut;
}
export function wrap(text: string, width: number, indent = "", max = Infinity): string[] {
  const lines = text.split("\n").flatMap((line) => wrapTextWithAnsi(line, Math.max(8, width - visibleWidth(indent))));
  const shown = lines.length > max ? [...lines.slice(0, max), dim(`… ${lines.length - max} more lines`)] : lines;
  return shown.map((line) => truncateToWidth(indent + line, width));
}
export function age(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  return s < 60 ? "now" : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`;
}
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
export function size(bytes: number): string {
  return bytes < 1000 ? `${bytes} B` : bytes < 1e6 ? `${(bytes / 1e3).toFixed(1)} kB` : `${(bytes / 1e6).toFixed(1)} MB`;
}
