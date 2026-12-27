import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Packet } from './wire.js';

export type GateRequest = Readonly<{
  toolCall: Packet;
  cwd?: string;
  conversationId?: string;
  reply: (response: Packet) => void;
}>;

const LIMIT = 4 * 1024 * 1024;

function socketDir(): string {
  const base = tmpdir();
  // macOS sun_path limit is 104 bytes; keep the socket path safely short.
  const parent = join(base, 'agy-gate-123456', 's').length <= 96 ? base : '/tmp';
  return mkdtempSync(join(parent, 'agy-gate-'));
}

/**
 * Per-session Unix socket that AGY's PreToolUse hook connects to synchronously.
 * Holding the connection open blocks AGY before a tool can execute until the
 * user answers, and replying {"decision":"deny"} hard-blocks execution.
 */
export class PermissionGate {
  readonly path: string;
  private readonly dir: string;
  private readonly server: Server;
  private readonly open = new Set<Socket>();
  private closed = false;

  private constructor(dir: string, sockPath: string, server: Server) {
    this.dir = dir;
    this.path = sockPath;
    this.server = server;
  }

  static async create(onRequest: (req: GateRequest) => void): Promise<PermissionGate> {
    const dir = socketDir();
    chmodSync(dir, 0o700);
    const sockPath = join(dir, 's');
    const server = createServer();
    const gate = new PermissionGate(dir, sockPath, server);
    server.on('connection', socket => gate.handle(socket, onRequest));
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(sockPath, () => {
          server.off('error', reject);
          chmodSync(sockPath, 0o600);
          resolve();
        });
      });
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    return gate;
  }

  private handle(socket: Socket, onRequest: (req: GateRequest) => void) {
    if (this.closed) { socket.destroy(); return; }
    this.open.add(socket);
    let answered = false;
    const reply = (response: Packet) => {
      if (answered) return;
      answered = true;
      this.open.delete(socket);
      if (!socket.destroyed) socket.end(JSON.stringify(response) + '\n');
    };
    socket.on('close', () => { answered = true; this.open.delete(socket); });
    socket.on('error', () => { answered = true; this.open.delete(socket); socket.destroy(); });

    let buf = '';
    socket.setEncoding('utf8').on('data', (chunk: string) => {
      if (answered) return;
      buf += chunk;
      if (buf.length > LIMIT) {
        reply({ decision: 'deny', reason: 'Permission request exceeded size limit.' });
        return;
      }
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      try {
        const parsed = JSON.parse(buf.slice(0, nl));
        if (!parsed || typeof parsed !== 'object' || !parsed.toolCall || typeof parsed.toolCall.name !== 'string') {
          reply({ decision: 'deny', reason: 'Invalid permission check payload.' });
          return;
        }
        onRequest({
          toolCall: parsed.toolCall,
          cwd: typeof parsed.cwd === 'string' ? parsed.cwd : undefined,
          conversationId: typeof parsed.conversationId === 'string' ? parsed.conversationId : undefined,
          reply,
        });
      } catch {
        reply({ decision: 'deny', reason: 'Invalid permission check payload.' });
      }
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    const deny = JSON.stringify({ decision: 'deny', reason: 'The AGY session ended.' }) + '\n';
    for (const socket of this.open) {
      try { socket.end(deny); } catch {}
      socket.destroy();
    }
    this.open.clear();
    try { this.server.close(); } catch {}
    rmSync(this.dir, { recursive: true, force: true });
  }
}
