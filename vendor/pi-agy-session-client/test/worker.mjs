import { createTask } from '../dist/adapter.js';
const task = createTask(() => {});
const cwd = process.cwd();
await task.start({ cwd, binary: `${cwd}/agy`, permissions: 'project-edits' });
process.send('ready');
await task.prompt('wait');
