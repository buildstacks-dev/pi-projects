import { parseArgs } from "node:util";
import { ProcessTerminal } from "@earendil-works/pi-tui";
import { OverviewApp } from "./overview-app.js";
import { ThreadApp } from "./thread-app.js";
const { values } = parseArgs({ options: { project: { type: "string" }, "projects-root": { type: "string" }, thread: { type: "string" } } });
if (!values.project || !values["projects-root"])
    throw new Error("Usage: pi-project-view --project <id> --projects-root <dir> [--thread <id>]");
if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error("pi-project-view needs a terminal");
const options = {
    projectId: values.project, projectsRoot: values["projects-root"], threadId: values.thread, terminal: new ProcessTerminal(),
    // A crash hands over to the "press a key" message, so only a normal quit ends the process here.
    onExit: (code) => { if (code >= 0)
        process.exit(code); },
};
const app = values.thread ? new ThreadApp(options) : new OverviewApp(options);
for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"])
    process.on(signal, () => app.quit());
const crash = (error) => {
    try {
        app.quit(-1);
    }
    catch { }
    void globalThis.piProjectsViewerFailed?.(error);
};
process.on("uncaughtException", crash);
process.on("unhandledRejection", crash);
app.start();
