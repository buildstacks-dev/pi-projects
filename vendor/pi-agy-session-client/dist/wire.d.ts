import { type Launch } from './launch.js';
export type Packet = Record<string, any>;
export declare class Wire {
    private readonly child;
    private readonly gone;
    private closed;
    private seq;
    private pending?;
    constructor(config: Launch, gate: string | undefined, receive: (packet: Packet) => void, failed: () => void);
    get awaitingReply(): boolean;
    send(packet: Packet): void;
    call(method: string, params: Packet): Promise<Packet>;
    close(): Promise<void>;
}
