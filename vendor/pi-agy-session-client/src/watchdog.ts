// Detached from the Pi worker, and outside the agent's process group. The
// private Node IPC link is a death notification even if the worker is SIGKILLed.
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { environment, validate, type Launch } from './launch.js';

if (!process.send || !process.connected) process.exit(1);
let group: number | undefined;
let stopping = false;

function signalGroup(signal: NodeJS.Signals | 0): boolean {
  try { process.kill(-group!, signal); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

async function stop() {
  if (stopping) return;
  stopping = true;
  if (group && signalGroup('SIGTERM')) {
    // Leader exit is NOT a cleanup acknowledgement. Keep probing the group.
    for (let n = 0; n < 10 && signalGroup(0); n++) await sleep(25);
    while (signalGroup('SIGKILL')) await sleep(25);
  }
  process.exit(0); // only after ESRCH, or before any agent was spawned
}

for (const event of ['disconnect', 'SIGTERM', 'SIGINT', 'SIGHUP', 'uncaughtException', 'unhandledRejection']) {
  process.on(event, stop);
}
process.once('message', (message: Launch | { config: Launch; gate?: string }) => {
  if (stopping || !process.connected) return void stop();
  const payload = message && typeof message === 'object' && 'config' in message ? message : { config: message, gate: undefined };
  const config = validate(payload.config);
  const gate = typeof payload.gate === 'string' ? payload.gate : undefined;
  // fd 0/1 are dedicated ACP pipes to the worker, never the IPC channel.
  const agent = spawn(config.binary, ['acp'], {
    cwd: config.cwd, detached: true, env: environment(config, gate), stdio: ['inherit', 'inherit', 'ignore'],
  });
  group = agent.pid;
  agent.once('error', stop);
  agent.once('exit', stop);
});
