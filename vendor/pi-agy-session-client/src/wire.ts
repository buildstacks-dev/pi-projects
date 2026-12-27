import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { environment, type Launch } from './launch.js';

export type Packet = Record<string, any>;
const limit = 8 * 1024 * 1024;

// This client serializes turns. Agent-initiated RPCs can still interleave.
export class Wire {
  private readonly child;
  private readonly gone: Promise<boolean>;
  private closed = false;
  private seq = 0;
  private pending?: { id: number; resolve: (value: Packet) => void; reject: (error: Error) => void };

  constructor(config: Launch, gate: string | undefined, receive: (packet: Packet) => void, failed: () => void) {
    const watchdog = fileURLToPath(new URL('./watchdog.js', import.meta.url));
    const child = this.child = spawn(process.execPath, [watchdog], {
      detached: true, cwd: config.cwd, env: environment(config, gate), stdio: ['pipe', 'pipe', 'ignore', 'ipc'],
    });
    this.gone = new Promise(resolve => {
      child.once('exit', code => { resolve(code === 0); failed(); });
      child.on('error', () => { if (!child.pid) resolve(true); failed(); });
    });
    child.stdin!.on('error', failed);
    child.stdout!.on('error', failed);
    child.stdout!.on('end', failed);
    let text = '';
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      try {
        const lines = (text + chunk).split('\n');
        text = lines.pop()!;
        if (text.length > limit) throw Error();
        for (const line of lines) {
          if (this.closed) return;
          if (line.length > limit) throw Error();
          const packet = JSON.parse(line);
          if (packet?.jsonrpc !== '2.0') throw Error();
          if (typeof packet.method === 'string') receive(packet);
          else {
            if (!this.pending || packet.id !== this.pending.id) throw Error();
            const { resolve, reject } = this.pending;
            this.pending = undefined;
            if (packet.error !== undefined || !packet.result || typeof packet.result !== 'object') {
              reject(Error('ACP request failed')); // no raw agent diagnostics
            } else resolve(packet.result);
          }
        }
      } catch { failed(); }
    });
    child.send({ config, gate }, error => { if (error) failed(); });
  }

  get awaitingReply() { return !!this.pending && !this.closed; }

  send(packet: Packet) {
    if (!this.closed) this.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', ...packet }) + '\n');
  }

  async call(method: string, params: Packet): Promise<Packet> {
    if (this.closed || this.pending) throw Error('ACP unavailable or busy');
    const id = ++this.seq;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await new Promise<Packet>((resolve, reject) => {
        this.pending = { id, resolve, reject };
        if (method !== 'session/prompt') timer = setTimeout(() => reject(Error('ACP startup timed out')), 15000);
        this.send({ id, method, params });
      });
    } finally { clearTimeout(timer); }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.pending?.reject(Error('ACP stopped'));
    this.pending = undefined;
    if (this.child.connected) this.child.disconnect();
    let timer: NodeJS.Timeout | undefined;
    try {
      const confirmed = await Promise.race([this.gone, new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), 5000);
      })]);
      if (!confirmed) throw Error('AGY cleanup unconfirmed; do not restart');
    } finally {
      clearTimeout(timer);
      this.child.stdin!.destroy();
      this.child.stdout!.destroy();
    }
  }
}
