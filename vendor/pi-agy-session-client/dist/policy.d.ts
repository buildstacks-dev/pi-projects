export declare const profiles: readonly ["project-edits", "ask-first"];
export type Profile = typeof profiles[number];
export declare function isProfile(value: unknown): value is Profile;
export type WorktreeScope = Readonly<{
    root: string;
    repo?: string;
}>;
export type Action = Readonly<{
    name?: string;
    kind?: string;
    paths: readonly unknown[];
    args?: Record<string, unknown>;
}>;
export declare function isCommand({ name, kind }: Action): boolean;
export declare function isEdit({ name, kind }: Action): boolean;
export declare function actionPaths(args?: Record<string, unknown>): unknown[];
export declare function commandContainedInWorktree(action: Action, cwd: string, worktree: WorktreeScope): boolean;
/** `notes` is where AGY keeps its own plans for a conversation. */
export declare function mayRunUnasked(action: Action, profile: Profile, cwd: string, notes?: string, worktree?: WorktreeScope): boolean;
