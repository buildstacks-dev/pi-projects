/**
 * Pi's theme as the panes need it: one color per role, already resolved for this terminal. The coordinator reads it from
 * Pi and the supervisor passes it on. It is display data only; it is never stored, recorded as an event or shown to a model.
 */
export const FG_ROLES = ["text", "muted", "dim", "accent", "success", "error", "warning", "border", "borderMuted", "customMessageLabel", "thinkingText",
  "toolOutput", "toolDiffAdded", "toolDiffRemoved", "scrollbarTrack", "scrollbarThumb", "mdHeading", "mdLink", "mdLinkUrl", "mdCode", "mdCodeBlock",
  "mdCodeBlockBorder", "mdQuote", "mdQuoteBorder", "mdHr", "mdListBullet"] as const;
export const BG_ROLES = ["selectedBg", "toolPendingBg"] as const;
export type FgRole = (typeof FG_ROLES)[number];
export type BgRole = (typeof BG_ROLES)[number];
/** SGR parameters, such as "38;2;120;90;200". A foreground that Pi draws faint ends in ";2". */
export interface Palette { fg: Partial<Record<FgRole, string>>; bg: Partial<Record<BgRole, string>> }

/** Without these the palette is not usable. A pane falls back to its own color for any other missing role. */
const REQUIRED: FgRole[] = ["text", "muted", "dim", "accent", "success", "error", "warning"];
const N = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const FG = new RegExp(`^(?:39|3[0-7]|9[0-7]|38;5;${N}|38;2;${N};${N};${N})(?:;2)?$`);
const BG = new RegExp(`^(?:49|4[0-7]|10[0-7]|48;5;${N}|48;2;${N};${N};${N})$`);

/** Keeps only plain color codes, so nothing else can reach a terminal. Undefined when the palette is not usable. */
export function parsePalette(value: unknown): Palette | undefined {
  const source = value as { fg?: Record<string, unknown>; bg?: Record<string, unknown> } | null | undefined;
  if (!source || typeof source !== "object") return undefined;
  const pick = <R extends string>(roles: readonly R[], from: unknown, valid: RegExp): Partial<Record<R, string>> => {
    const out: Partial<Record<R, string>> = {};
    if (from && typeof from === "object") for (const role of roles) {
      const color = (from as Record<string, unknown>)[role];
      if (typeof color === "string" && valid.test(color)) out[role] = color;
    }
    return out;
  };
  const palette = { fg: pick(FG_ROLES, source.fg, FG), bg: pick(BG_ROLES, source.bg, BG) };
  return REQUIRED.every((role) => palette.fg[role]) ? palette : undefined;
}

/** The parts of Pi's Theme that are read here. */
export interface ThemeColors { getFgAnsi(role: any): string; getBgAnsi(role: any): string }
export function readPalette(theme: ThemeColors): Palette | undefined {
  const codes = (read: () => string): string | undefined => {
    // A Pi without this role throws.
    try { return [...read().matchAll(/\u001b\[([\d;]+)m/g)].map((m) => m[1]).join(";"); } catch { return undefined; }
  };
  return parsePalette({
    fg: Object.fromEntries(FG_ROLES.map((role) => [role, codes(() => theme.getFgAnsi(role))])),
    bg: Object.fromEntries(BG_ROLES.map((role) => [role, codes(() => theme.getBgAnsi(role))])),
  });
}
