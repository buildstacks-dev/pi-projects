/**
 * Pi's theme as the panes need it: one color per role, already resolved for this terminal. The coordinator reads it from
 * Pi and the supervisor passes it on. It is display data only; it is never stored, recorded as an event or shown to a model.
 */
export const FG_ROLES = ["text", "muted", "dim", "accent", "success", "error", "warning", "border", "borderMuted", "customMessageLabel", "thinkingText",
    "toolOutput", "toolDiffAdded", "toolDiffRemoved", "scrollbarTrack", "scrollbarThumb", "mdHeading", "mdLink", "mdLinkUrl", "mdCode", "mdCodeBlock",
    "mdCodeBlockBorder", "mdQuote", "mdQuoteBorder", "mdHr", "mdListBullet"];
export const BG_ROLES = ["selectedBg", "toolPendingBg"];
/** Without these the palette is not usable. A pane falls back to its own color for any other missing role. */
const REQUIRED = ["text", "muted", "dim", "accent", "success", "error", "warning"];
const N = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const FG = new RegExp(`^(?:39|3[0-7]|9[0-7]|38;5;${N}|38;2;${N};${N};${N})(?:;2)?$`);
const BG = new RegExp(`^(?:49|4[0-7]|10[0-7]|48;5;${N}|48;2;${N};${N};${N})$`);
/** Keeps only plain color codes, so nothing else can reach a terminal. Undefined when the palette is not usable. */
export function parsePalette(value) {
    const source = value;
    if (!source || typeof source !== "object")
        return undefined;
    const pick = (roles, from, valid) => {
        const out = {};
        if (from && typeof from === "object")
            for (const role of roles) {
                const color = from[role];
                if (typeof color === "string" && valid.test(color))
                    out[role] = color;
            }
        return out;
    };
    const palette = { fg: pick(FG_ROLES, source.fg, FG), bg: pick(BG_ROLES, source.bg, BG) };
    return REQUIRED.every((role) => palette.fg[role]) ? palette : undefined;
}
export function readPalette(theme) {
    const codes = (read) => {
        // A Pi without this role throws.
        try {
            return [...read().matchAll(/\u001b\[([\d;]+)m/g)].map((m) => m[1]).join(";");
        }
        catch {
            return undefined;
        }
    };
    return parsePalette({
        fg: Object.fromEntries(FG_ROLES.map((role) => [role, codes(() => theme.getFgAnsi(role))])),
        bg: Object.fromEntries(BG_ROLES.map((role) => [role, codes(() => theme.getBgAnsi(role))])),
    });
}
