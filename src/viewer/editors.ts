import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { which } from "../config/preflight.js";

/** Editors that open a single file and a whole folder: name, Mac app, command. */
const KNOWN: [name: string, app: string, command: string][] = [
  ["Zed", "Zed", "zed"], ["VS Code", "Visual Studio Code", "code"], ["Cursor", "Cursor", "cursor"], ["Windsurf", "Windsurf", "windsurf"],
  ["VSCodium", "VSCodium", "codium"], ["Sublime Text", "Sublime Text", "subl"], ["Nova", "Nova", "nova"], ["BBEdit", "BBEdit", "bbedit"],
];
/** `open` is the program and its first arguments; the file or folder follows. */
export interface EditorChoice { name: string; open: string[] }

export function findEditors(platform: string = process.platform, folders = ["/Applications", path.join(homedir(), "Applications")]): EditorChoice[] {
  return KNOWN.flatMap(([name, app, command]) => {
    if (platform === "darwin") return folders.some((folder) => existsSync(path.join(folder, `${app}.app`))) ? [{ name, open: ["open", "-a", app] }] : [];
    const found = which(command);
    return found ? [{ name, open: [found] }] : [];
  });
}
