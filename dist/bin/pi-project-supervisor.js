#!/usr/bin/env node
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { installedBuild } from "../src/config/build.js";
import { checkRuntime } from "../src/config/preflight.js";
const runtime = checkRuntime();
if (!runtime.ok) {
    console.error(runtime.problem);
    process.exit(1);
}
const { values } = parseArgs({ options: { project: { type: "string" }, "projects-root": { type: "string" }, "agent-dir": { type: "string" }, check: { type: "boolean" } } });
// Read before the rest is loaded. If the files change in between, the supervisor restarts once more instead of running a mix.
const build = installedBuild();
const { Daemon } = await import("../src/supervisor/daemon.js");
const { startSuccessor } = await import("../src/protocol/launch.js");
// Asked by a running supervisor before it makes way for this code: loading everything was the test.
if (values.check)
    process.exit(0);
const missing = ["project", "projects-root", "agent-dir"].find((name) => !values[name]);
if (missing || !process.env.PI_BIN) {
    console.error(`Missing ${missing ? `--${missing}` : "PI_BIN"}`);
    process.exit(2);
}
const options = {
    projectId: values.project, projectsRoot: values["projects-root"], agentDir: values["agent-dir"], piBin: process.env.PI_BIN,
    hostModules: process.env.PI_HOST_NODE_MODULES ?? "", rexBin: process.env.REX_BIN,
};
const daemon = new Daemon({
    ...options, build, script: fileURLToPath(import.meta.url),
    workerBridge: fileURLToPath(new URL("../extensions/worker-bridge.js", import.meta.url)),
    viewerScript: fileURLToPath(new URL("./pi-project-view.js", import.meta.url)),
    timings: process.env.PI_PROJECTS_TIMINGS ? JSON.parse(process.env.PI_PROJECTS_TIMINGS) : undefined,
});
daemon.onClosed = (successor) => { void (successor ? startSuccessor(options) : Promise.resolve()).catch((error) => console.error(error)).finally(() => process.exit(0)); };
process.on("unhandledRejection", (error) => console.error("unhandled rejection:", error));
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"])
    process.on(signal, () => { void daemon.close(signal); });
try {
    await daemon.start();
}
catch (error) {
    console.error(error.message);
    process.exit(1);
}
