import { type Profile, type WorktreeScope } from './policy.js';
export type Launch = Readonly<{
    binary: string;
    cwd: string;
    permissions: Profile;
    modelId?: string;
    worktree?: WorktreeScope;
}>;
export declare function validate(input: Launch): Launch;
export declare function environment({ permissions, cwd, worktree }: Launch, gate?: string): NodeJS.ProcessEnv;
