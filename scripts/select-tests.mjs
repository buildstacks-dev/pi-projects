// Selects which built test files a change needs, from test-map.json next to this
// script. Usage:
//   node scripts/select-tests.mjs --base <sha> --head <sha>   changed files from git
//   node scripts/select-tests.mjs --files <path>...           explicit file list
//   node scripts/select-tests.mjs --self-test                 scenario checks, exit 1 on failure
// Prints space-separated dist test paths on stdout. --explain logs the reasoning
// to stderr. Safety rule: anything unmapped, unreadable or empty fails open to
// the full suite, so a stale map costs time, never coverage.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const ALL = "dist/src/test/**/*.test.js";
const map = JSON.parse(readFileSync(new URL("./test-map.json", import.meta.url), "utf8"));

const normalize = (p) => p.replace(/^dist\//, "").replace(/\.(ts|js|mjs)$/, "").replace(/\/+$/, "");
const testPath = (name) => `dist/src/test/${name}.test.js`;

function select(files) {
  const tests = new Set(map.core ?? []);
  const reasons = [];
  let full = files.length === 0;
  for (const raw of files) {
    const p = normalize(raw);
    if ((map.ignore ?? []).some((i) => p === normalize(i) || p.startsWith(normalize(i) + "/"))) {
      reasons.push(`${raw}: ignored, no tests`);
      continue;
    }
    if (p.startsWith("src/test/")) {
      const name = p.slice("src/test/".length).replace(/\.test$/, "");
      if (name === "helpers") { full = true; reasons.push(`${raw}: shared test helpers changed, full suite`); continue; }
      tests.add(name);
      reasons.push(`${raw}: test file changed, runs itself`);
      continue;
    }
    const matched = (map.rules ?? []).filter((r) => p === normalize(r.match) || p.startsWith(normalize(r.match) + "/"));
    if (matched.length === 0) { full = true; reasons.push(`${raw}: unmapped, full suite`); continue; }
    for (const r of matched) for (const t of r.tests) tests.add(t);
    reasons.push(`${raw}: ${matched.map((r) => r.tests.join("+")).join(", ")}`);
  }
  return { tests: full ? null : [...tests].map(testPath).sort(), reasons };
}

function changedFiles(base, head) {
  return execFileSync("git", ["diff", "--name-only", `${base}...${head}`], { encoding: "utf8" })
    .split("\n").map((l) => l.trim()).filter(Boolean);
}

function selfTest() {
  const core = map.core.map(testPath).sort();
  const cases = [
    { files: ["src/supervisor/router.ts"], want: ["supervisor", "worker", "permissions", "deliver"], name: "router maps to its area" },
    { files: ["dist/src/supervisor/router.js"], want: ["supervisor", "worker", "permissions", "deliver"], name: "dist paths normalize to src twins" },
    { files: ["src/viewer/thread-app.ts"], want: ["viewer", "viewer-theme"], name: "viewer area" },
    { files: ["src/test/worker.test.ts"], want: ["worker"], name: "a changed test runs itself" },
    { files: ["src/test/helpers.ts"], full: true, name: "helpers change fails open" },
    { files: ["src/brand/new-thing.ts"], full: true, name: "unmapped file fails open" },
    { files: [], full: true, name: "empty diff fails open" },
    { files: ["README.md"], want: [], name: "docs are ignored" },
    { files: ["extensions/policy.ts"], want: ["coordinator", "commands", "model-choice", "progress", "report", "worker", "context"], name: "policy reaches every behavior test" },
    { files: ["src/supervisor/log-writer.ts", "src/viewer/style.ts"], want: ["logs", "viewer-theme"], name: "unions multiple areas" },
  ];
  let failed = 0;
  for (const c of cases) {
    const { tests } = select(c.files);
    const got = tests === null ? null : tests.map((t) => t.replace("dist/src/test/", "").replace(".test.js", "")).sort();
    const want = c.full ? null : [...new Set([...map.core, ...(c.want ?? [])])].sort();
    const ok = c.full ? got === null : JSON.stringify(got) === JSON.stringify(want);
    if (!ok) { failed++; console.error(`self-test FAILED: ${c.name}\n  files: ${c.files.join(", ")}\n  got:  ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`); }
  }
  // every rule must name real test files, and core must too
  const existing = new Set(execFileSync("ls", ["dist/src/test"], { encoding: "utf8" }).split("\n").filter((f) => f.endsWith(".test.js")).map((f) => f.replace(".test.js", "")));
  for (const t of [...map.core, ...map.rules.flatMap((r) => r.tests)]) {
    if (!existing.has(t)) { failed++; console.error(`self-test FAILED: map names unknown test "${t}"`); }
  }
  if (failed === 0) console.log(`self-test ok (${cases.length} scenarios, ${existing.size} test files known)`);
  process.exit(failed === 0 ? 0 : 1);
}

const args = process.argv.slice(2);
if (args.includes("--self-test")) selfTest();
const explain = args.includes("--explain");
let files = [];
const filesIdx = args.indexOf("--files");
if (filesIdx !== -1) files = args.slice(filesIdx + 1).filter((a) => !a.startsWith("--"));
else {
  const base = args[args.indexOf("--base") + 1];
  const head = args[args.indexOf("--head") + 1];
  if (!base || !head || base.startsWith("--") || head.startsWith("--")) {
    console.error("usage: select-tests.mjs --base <sha> --head <sha> | --files <path>... | --self-test");
    process.exit(2);
  }
  try { files = changedFiles(base, head); } catch (error) {
    console.error(`select-tests: git diff failed (${error.message}), failing open to the full suite`);
    console.log(ALL);
    process.exit(0);
  }
}
const { tests, reasons } = select(files);
if (explain) for (const r of reasons) console.error(`  ${r}`);
console.log(tests === null ? ALL : tests.join(" "));
