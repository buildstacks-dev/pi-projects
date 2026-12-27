import type { Packet } from './wire.js';
export type GateRequest = Readonly<{
    toolCall: Packet;
    cwd?: string;
    conversationId?: string;
    reply: (response: Packet) => void;
}>;
/**
 * Per-session Unix socket that AGY's PreToolUse hook connects to synchronously.
 * Holding the connection open blocks AGY before a tool can execute until the
 * user answers, and replying {"decision":"deny"} hard-blocks execution.
 */
export declare class PermissionGate {
    readonly path: string;
    private readonly dir;
    private readonly server;
    private readonly open;
    private closed;
    private constructor();
    static create(onRequest: (req: GateRequest) => void): Promise<PermissionGate>;
    private handle;
    close(): void;
}
