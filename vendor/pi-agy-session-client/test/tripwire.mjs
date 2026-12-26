import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';

// Probe before importing the adapter. The probe has a private HOME and only
// synthetic markers. Fail even if the client catches a credential read error.
const hits = [];
const home = process.env.HOME;
for (const api of [fs, fs.promises]) {
  for (const key of ['open', 'openSync', 'readFile', 'readFileSync', 'createReadStream', 'readdir', 'readdirSync', 'copyFile', 'copyFileSync']) {
    if (!api[key]) continue;
    const original = api[key];
    api[key] = function(path, ...args) {
      if (String(path).includes(home)) hits.push(key);
      return original.call(this, path, ...args);
    };
  }
}
syncBuiltinESMExports();
process.env = new Proxy(process.env, { get(target, name) {
  if (/TOKEN|SECRET|API_KEY|CREDENTIAL|SOCKET/.test(String(name))) hits.push(name);
  return target[name];
} });
const { createTask } = await import('../dist/adapter.js');
const task = createTask(() => {});
const cwd = process.cwd();
try {
  await task.start({ cwd, binary: `${cwd}/agy`, permissions: 'project-edits' });
  await task.prompt('simple');
} finally { await task.dispose(); }
assert.deepEqual(hits, []);
