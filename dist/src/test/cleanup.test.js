import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { world } from "./helpers.js";
test("world cleanup does not scan a disappearing Rex lock for supervisors", async (t) => {
    const w = await world(() => ({ text: "ok" }));
    const lock = path.join(w.dir, "rex-state.json.lock");
    const read = fs.readdirSync;
    // Simulate Rex releasing its lock between listing the world and descending into it.
    t.mock.method(fs, "readdirSync", (dir, options) => {
        if (dir === lock || (dir === w.dir && options?.recursive))
            throw Object.assign(new Error(`ENOENT: scandir '${lock}'`), { code: "ENOENT" });
        return read(dir, options);
    });
    syncBuiltinESMExports();
    try {
        await w.close();
    }
    finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
        fs.rmSync(w.dir, { recursive: true, force: true });
    }
});
