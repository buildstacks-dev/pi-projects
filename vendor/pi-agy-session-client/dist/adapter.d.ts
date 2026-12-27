import { type Launch } from './launch.js';
import { type Session } from './session.js';
export { permissionDetails } from './guard.js';
export { isProfile, type Profile, type WorktreeScope } from './policy.js';
export type { Launch, Session };
export type Decision = {
    outcome: 'approved';
    choice: 'allow_once';
} | {
    outcome: 'declined';
    choice: 'reject_once';
} | {
    outcome: 'dismissed';
};
export type Permission = {
    type: 'permission';
    requestId: string;
    toolCall: Readonly<Record<string, unknown>>;
    signal: AbortSignal;
};
/** The session is being ended because AGY acted without the approval its profile needs. */
export type Violation = {
    type: 'violation';
    message: string;
};
export type TaskEvent = Permission | Violation | {
    type: 'update';
    update: Readonly<Record<string, unknown>>;
};
export type Phase = 'stopped' | 'starting' | 'ready' | 'prompting' | 'cancelling' | 'stopping' | 'unconfirmed';
export interface Task {
    start(input: Launch): Promise<Session>;
    prompt(text: string): Promise<{
        stopReason: string;
    }>;
    respond(requestId: string, decision: Decision): 'allow_once' | 'reject_once' | 'cancelled' | 'stale';
    cancel(): Promise<void>;
    status(): {
        phase: Phase;
        session?: Session;
        permissionId?: string;
        violation?: string;
    };
    dispose(): Promise<void>;
}
export declare function createTask(onEvent: (event: TaskEvent) => void | Promise<void>): Task;
