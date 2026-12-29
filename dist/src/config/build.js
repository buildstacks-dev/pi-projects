import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
/** The built plugin this file belongs to. */
const DIST = fileURLToPath(new URL("../../", import.meta.url));
let known;
/**
 * Identifies the plugin's code on disk by its contents, so that a copy or a rebuild with the same result counts as unchanged.
 * Undefined while files are missing, for example during a build. Files are read again only when one of them was touched.
 */
export function installedBuild() {
    try {
        const files = [];
        const walk = (dir) => {
            for (const entry of readdirSync(path.join(DIST, dir), { withFileTypes: true })) {
                const name = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    if (name !== path.join("src", "test"))
                        walk(name);
                }
                else if (name.endsWith(".js"))
                    files.push(name);
            }
        };
        for (const dir of ["bin", "extensions", "src"])
            walk(dir);
        files.sort();
        for (const needed of ["bin/pi-project-supervisor.js", "extensions/worker-bridge.js"])
            if (!files.includes(path.normalize(needed)))
                return undefined;
        const stamp = files.map((file) => { const s = statSync(path.join(DIST, file), { bigint: true }); return `${file}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`; }).join("\n");
        if (known?.stamp === stamp)
            return known.build;
        const hash = createHash("sha256");
        for (const file of files)
            hash.update(`${file}\0`).update(createHash("sha256").update(readFileSync(path.join(DIST, file))).digest());
        known = { stamp, build: hash.digest("hex").slice(0, 16) };
        return known.build;
    }
    catch {
        return undefined;
    }
}
