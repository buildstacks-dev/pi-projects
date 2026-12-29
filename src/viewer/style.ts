import { stripVTControlCharacters } from "node:util";
import { type MarkdownTheme, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { BgRole, FgRole, Palette } from "../protocol/palette.js";
import type { ThreadState } from "../protocol/wire.js";

// Styles are looked up when they are used, so a new palette also restyles what is already on screen.
let palette: Palette | undefined;
/** A small step from the terminal's own background. Marks the selection and the live column when Pi's theme is not known. */
let tint = "";
export function setPalette(next: Palette | undefined): void { palette = next; }
export function setTint(next: string): void { tint = next; }

const sgr = (open: number, close: number) => (text: string) => `\u001b[${open}m${text}\u001b[${close}m`;
type Style = (text: string) => string;
export const bold = sgr(1, 22), italic = sgr(3, 23), underline = sgr(4, 24), inverse = sgr(7, 27), strike = sgr(9, 29);
const faint = sgr(2, 22), plain: Style = (text) => text;
/** A role of Pi's theme, or the terminal's own 16 colors when there is no theme to follow. */
const role = (name: FgRole, fallback: Style): Style => (text) => {
  const color = palette?.fg[name];
  return color ? `\u001b[${color}m${text}\u001b[${/^(?:\d+|38;5;\d+|38;2;\d+;\d+;\d+);2$/.test(color) ? "22;39" : "39"}m` : fallback(text);
};
export const muted = role("muted", faint), dim = role("dim", faint), rule = role("borderMuted", faint);
export const accent = role("accent", sgr(36, 39)), success = role("success", sgr(32, 39)), error = role("error", sgr(31, 39)), warning = role("warning", sgr(33, 39));
export const peer = role("customMessageLabel", sgr(35, 39)), thinking = role("thinkingText", faint), output = role("toolOutput", plain);
export const added = role("toolDiffAdded", sgr(32, 39)), removed = role("toolDiffRemoved", sgr(31, 39));
export const scrollbar = { scrollbarTrackStyle: role("scrollbarTrack", sgr(90, 39)), scrollbarThumbStyle: role("scrollbarThumb", sgr(37, 39)) };

const background = (name: BgRole): string => { const color = palette?.bg[name]; return palette ? (color && color !== "49" ? `\u001b[${color}m` : "") : tint; };
export const selectedBg = (): string => background("selectedBg"), panelBg = (): string => background("toolPendingBg");
/**
 * Finishes a line: text without a color of its own gets the theme's text color, a background fills the whole width, and
 * nothing carries over to the next line.
 */
export function paint(line: string, width = 0, bg = ""): string {
  const text = palette?.fg.text;
  const base = (text && text !== "39" ? `\u001b[${text}m` : "") + bg;
  const padded = bg ? line + " ".repeat(Math.max(0, width - visibleWidth(line))) : line;
  if (!base) return padded.includes("\u001b[") ? `${padded}\u001b[0m` : padded;
  return `${base}${padded.replace(/\u001b\[(?:0|39|49|22;39)?m/g, (reset) => reset + base)}\u001b[0m`;
}
/** Styles each line by itself, because a color that starts on one line is lost on the next. */
export const styled = (text: string, style: Style): string => text.split("\n").map((line) => (line ? style(line) : line)).join("\n");

export const markdownTheme: MarkdownTheme = {
  heading: role("mdHeading", (t) => bold(accent(t))), link: role("mdLink", sgr(34, 39)), linkUrl: role("mdLinkUrl", faint), code: role("mdCode", sgr(33, 39)),
  codeBlock: role("mdCodeBlock", plain), codeBlockBorder: role("mdCodeBlockBorder", faint), quote: (t) => italic(role("mdQuote", plain)(t)), quoteBorder: role("mdQuoteBorder", faint),
  hr: role("mdHr", faint), listBullet: role("mdListBullet", sgr(36, 39)), bold, italic, strikethrough: strike, underline,
};
export const editorTheme = { borderColor: rule, selectList: { selectedPrefix: accent, selectedText: accent, description: muted, scrollInfo: muted, noMatch: muted } };

export const STATE: Record<ThreadState, { mark: string; label: string; color: Style }> = {
  running: { mark: "●", label: "working", color: success }, waiting_user: { mark: "!", label: "needs you", color: warning },
  queued: { mark: "◌", label: "queued", color: muted }, idle: { mark: "○", label: "idle", color: muted },
  stopping: { mark: "◍", label: "stopping", color: warning }, stopped: { mark: "■", label: "stopped", color: muted },
  interrupted: { mark: "↯", label: "interrupted", color: warning }, failed: { mark: "✗", label: "failed", color: error }, resolved: { mark: "✓", label: "resolved", color: muted },
};
export const check = (status: "done" | "in_progress" | "pending"): string => (status === "done" ? success("✓") : status === "in_progress" ? accent("✱") : dim("○"));
/** The one loud element: a filled label. */
export const chip = (text: string): string => inverse(warning(bold(` ${text} `)));
/** Room for blank lines and secondary details. */
export const roomy = (rows: number): boolean => rows >= 20;
export const EMOJI: Record<string, string> = { "+1": "👍", eyes: "👀", check: "✅", heart: "❤️" };

/** Text from models, tools and files can hold escape codes; none of them may reach the terminal. */
export const clean = (text: string): string => stripVTControlCharacters(text).replace(/\t/g, "  ").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "");
export const oneLine = (text: string): string => clean(text).replace(/\s+/g, " ").trim();
export const cut = (text: string, width: number): string => truncateToWidth(text, width, "…");
/** Left text cut to fit, right text always shown. */
export function row(left: string, right: string, width: number): string {
  const space = Math.max(0, width - visibleWidth(right) - (right ? 1 : 0));
  const shown = cut(left, space);
  return right ? cut(shown + " ".repeat(Math.max(0, space - visibleWidth(shown)) + 1) + right, width) : shown;
}
export function wrap(text: string, width: number, indent = "", max = Infinity): string[] {
  const lines = text.split("\n").flatMap((line) => wrapTextWithAnsi(line, Math.max(8, width - visibleWidth(indent))));
  // A line that says "1 more line" would take the place of that line.
  const shown = lines.length > max + 1 ? [...lines.slice(0, max), muted(`… ${lines.length - max} more line${lines.length - max === 1 ? "" : "s"}`)] : lines;
  return shown.map((line) => cut(indent + line, width));
}
/** Like wrap, for places where the full text is one key away: the last line that fits ends in an ellipsis. */
export function clip(text: string, width: number, indent = "", max = 1): string[] {
  const lines = wrap(text, width, indent), shown = lines.slice(0, max);
  if (lines.length > max) shown[max - 1] = cut(`${shown[max - 1]!.trimEnd()}${" ".repeat(width)}`, Math.min(width, visibleWidth(shown[max - 1]!.trimEnd()) + 1));
  return shown;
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
