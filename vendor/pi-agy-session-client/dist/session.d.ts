import type { Launch } from './launch.js';
import type { Packet, Wire } from './wire.js';
export type Session = Readonly<{
    sessionId: string;
    models: readonly string[];
    modelId?: string;
}>;
export declare class ModeGuard {
    private pinned?;
    private configured;
    private observe;
    confirm(modes?: Packet): void;
    checkConfig(modes: Packet[]): void;
    checkUpdate(update: Packet): void;
}
export declare function openSession(wire: Wire, config: Launch, guard: ModeGuard): Promise<Session>;
