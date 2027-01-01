// Single entry point for running the built tests, so CI, agents and docs all
// invoke them the same way. No arguments runs the whole suite; arguments are
// forwarded to node --test (files, globs, --test-name-pattern, ...).
// Keep dependency-free: this runs before anything else is guaranteed to work.
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const tests = args.length ? args : ["dist/src/test/**/*.test.js"];
const child = spawn(process.execPath, ["--test", "--test-concurrency=4", ...tests], { stdio: "inherit" });
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
