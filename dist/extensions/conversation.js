import { readFileSync } from "node:fs";
import { realOrSelf } from "../src/config/paths.js";
const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
/** Pi treats missing content as empty. */
const usableContent = (content) => content == null || typeof content === "string" || (Array.isArray(content) && content.every(isObject));
/**
 * Whether Pi can work with this entry. Pi does not check entries itself, and one it cannot handle makes it fail halfway through
 * the switch. Only what Pi relies on is asked for, so entries of other extensions and of later Pi versions pass.
 */
function usable(entry, linked) {
    if (typeof entry.type !== "string")
        return false;
    if (linked && (typeof entry.id !== "string" || !entry.id || (entry.parentId !== null && typeof entry.parentId !== "string")))
        return false;
    switch (entry.type) {
        case "message": return isObject(entry.message) && typeof entry.message.role === "string" && usableContent(entry.message.content);
        case "custom_message": return usableContent(entry.content);
        case "compaction": return typeof entry.summary === "string";
        case "context_edit": return entry.replacement === null || (isObject(entry.replacement) && usableContent(entry.replacement.content));
        default: return true;
    }
}
/**
 * Why the project in `root` cannot go on in this saved conversation, or undefined if it can. Pi itself skips lines it cannot
 * read and shows what is left, so damage is looked for here. The file is only read, never repaired.
 */
export function whyNotResume(file, root) {
    let lines;
    try {
        lines = readFileSync(file, "utf8").split("\n").filter((line) => line.trim());
    }
    catch (error) {
        return error.code === "ENOENT" ? "was never saved or is gone" : "cannot be read";
    }
    const entries = [];
    for (const line of lines)
        try {
            const entry = JSON.parse(line);
            if (entry)
                entries.push(entry);
        }
        catch { }
    const [header, ...body] = entries;
    if (!isObject(header) || header.type !== "session" || typeof header.id !== "string")
        return "cannot be read";
    if (realOrSelf(String(header.cwd)) !== root)
        return "belongs to another folder";
    // Files from before version 2 have no IDs and links.
    const linked = Number(header.version ?? 1) >= 2;
    if (!body.every((entry) => isObject(entry) && usable(entry, linked)))
        return "is damaged";
    const rest = body.filter((entry) => entry.type !== "session");
    if (!rest.length)
        return lines.length > 1 ? "is damaged" : undefined;
    // Each entry names the one before it. A gap would hide everything above it.
    if (!linked)
        return entries.length < lines.length ? "is damaged" : undefined;
    const parents = new Map(rest.map((entry) => [entry.id, entry.parentId]));
    // A last line that was cut off by a crash costs only that entry, so the conversation is still worth going back to.
    for (let id = rest.at(-1).id; id;) {
        if (!parents.has(id))
            return "is damaged";
        const parent = parents.get(id);
        parents.delete(id); // A loop would otherwise never end.
        id = parent;
    }
    return undefined;
}
