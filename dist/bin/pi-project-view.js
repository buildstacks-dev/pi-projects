#!/usr/bin/env node
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
/** Rex closes or blanks a pane whose program ended, so say what went wrong and wait. */
async function fail(error) {
    console.error(`\nPi Projects could not show this view.\n\n${error?.stack ?? String(error)}\n\nPress any key to close.`);
    if (process.stdin.isTTY) {
        process.stdin.setRawMode(true);
        process.stdin.resume();
        await new Promise((resolve) => process.stdin.once("data", resolve));
    }
    process.exit(1);
}
globalThis.piProjectsViewerFailed = fail;
try {
    // The pane starts without Pi's module paths, so its packages are looked up in the installed Pi.
    const host = process.env.PI_HOST_NODE_MODULES;
    if (!host)
        throw new Error("PI_HOST_NODE_MODULES is not set. Open this view with /project overview in Pi.");
    const parentURL = pathToFileURL(`${host}/_.js`).href;
    registerHooks({
        resolve(specifier, context, next) {
            return /^(@earendil-works\/|typebox(\/|$))/.test(specifier) ? next(specifier, { ...context, parentURL }) : next(specifier, context);
        },
    });
    await import("../src/viewer/main.js");
}
catch (error) {
    await fail(error);
}
