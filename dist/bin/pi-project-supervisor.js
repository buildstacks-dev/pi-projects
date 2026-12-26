#!/usr/bin/env node
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { checkRuntime } from "../src/config/preflight.js";
const runtime = checkRuntime();
if (!runtime.ok) {
    console.error(runtime.problem);
    process.exit(1);
}
const { values } = parseArgs({ options: { project: { type: "string" }, "projects-root": { type: "string" }, "agent-dir": { type: "string" } } });
const missing = ["project", "projects-root", "agent-dir"].find((name) => !values[name]);
if (missing || !process.env.PI_BIN) {
    console.error(`Missing ${missing ? `--${missing}` : "PI_BIN"}`);
    process.exit(2);
}
const { Daemon } = await import("../src/supervisor/daemon.js");
const daemon = new Daemon({
    projectId: values.project, projectsRoot: values["projects-root"], agentDir: values["agent-dir"], piBin: process.env.PI_BIN,
    hostModules: process.env.PI_HOST_NODE_MODULES ?? "", rexBin: process.env.REX_BIN,
    workerBridge: fileURLToPath(new URL("../extensions/worker-bridge.js", import.meta.url)),
    viewerScript: fileURLToPath(new URL("./pi-project-view.js", import.meta.url)),
    timings: process.env.PI_PROJECTS_TIMINGS ? JSON.parse(process.env.PI_PROJECTS_TIMINGS) : undefined,
});
daemon.onClosed = () => process.exit(0);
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
