import { type Profile } from './policy.js';
export type Launch = Readonly<{
    binary: string;
    cwd: string;
    permissions: Profile;
    modelId?: string;
}>;
export declare function validate(input: Launch): Launch;
export declare function environment({ permissions, cwd }: Launch): NodeJS.ProcessEnv;
