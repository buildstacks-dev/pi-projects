import { type Action, type Profile, type WorktreeScope } from './policy.js';
import type { Packet } from './wire.js';
export declare function callAction(call: Packet): Action;
export declare class ActionGuard {
    private readonly profile;
    private readonly cwd;
    private readonly asking;
    private readonly violated;
    private readonly worktree?;
    private readonly calls;
    private readonly notes;
    private stopped;
    constructor(profile: Profile, cwd: string, asking: () => boolean, violated: (message: string) => void, worktree?: WorktreeScope | undefined);
    private call;
    /** The latest answer counts. No answer, or a refused question, is not permission. */
    answered(session: unknown, toolCall: Packet | undefined, allowed: boolean): void;
    observe(session: unknown, update: Packet | undefined): void;
    private wait;
    private report;
    stop(): void;
}
/** The action for a permission question. AGY repeats itself on the wire, so the
 * copies are left out. Only the text of a file change may be shortened, and
 * `hidden` says by how much. Undefined when it is too long to ask about. */
export declare function permissionDetails(toolCall: Packet): {
    text: string;
    hidden: number;
} | undefined;
