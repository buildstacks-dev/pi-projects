// Single entry point for running the built tests, so CI, agents and docs all
// invoke them the same way. No file arguments runs the whole suite; flags are
// forwarded to node --test alongside the default glob.
// Keep dependency-free: this runs before anything else is guaranteed to work.
import { spawn } from "node:child_process";

// Flags that take a separate value argument, so the value is not mistaken for a file.
const VALUE_FLAGS = new Set(["--test-name-pattern", "--test-skip-pattern", "--test-concurrency", "--test-timeout", "--test-reporter", "--test-reporter-destination"]);

function fileArgs(args) {
  const files = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      if (!arg.includes("=") && VALUE_FLAGS.has(arg)) i++;
      continue;
    }
    if (!arg.startsWith("-")) files.push(arg);
  }
  return files;
}

const args = process.argv.slice(2);
// Without the default glob, node --test falls back to discovering tests across
// the whole repo, including other agents' worktrees under .worktrees/.
const tests = fileArgs(args).length ? args : [...args, "dist/src/test/**/*.test.js"];
// Don't duplicate the concurrency flag when the caller passes their own.
const concurrency = args.some((a) => a.startsWith("--test-concurrency")) ? [] : ["--test-concurrency=4"];
const child = spawn(process.execPath, ["--test", ...concurrency, ...tests], { stdio: "inherit" });
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
