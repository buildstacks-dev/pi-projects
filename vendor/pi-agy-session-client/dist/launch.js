import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, relative, sep } from 'node:path';
import { isProfile } from './policy.js';
// No args, env, auth, managed install, PATH search or fallback configuration.
export function validate(input) {
    for (const [i, arg] of process.argv.entries()) {
        if (/^--?[\w-]*(?:yolo|skip[-_]?permissions?|bypass)/i.test(arg) || /^--?(?:agy-)?mode(?:=|$)/i.test(arg)) {
            throw Error('Permission bypass and mode override flags are not allowed');
        }
        const mode = /^--(?:agy-)?(?:permissions?|permission-mode)(?:=(.*))?$/i.exec(arg);
        if (mode && !isProfile(mode[1] ?? process.argv[i + 1]))
            throw Error('Invalid permission flag');
    }
    const keys = ['binary', 'cwd', 'permissions', 'modelId', 'worktree'];
    if (!input || Object.getPrototypeOf(input) !== Object.prototype ||
        Reflect.ownKeys(input).some(k => typeof k !== 'string' || !keys.includes(k) ||
            !('value' in Object.getOwnPropertyDescriptor(input, k))) ||
        !keys.slice(0, 3).every(k => Object.hasOwn(input, k)))
        throw Error('Invalid AGY configuration');
    const { binary, cwd, permissions, modelId, worktree } = input;
    if (!isProfile(permissions))
        throw Error('Explicit project-edits or ask-first permissions required');
    if (modelId !== undefined && (typeof modelId !== 'string' || !/^[a-zA-Z0-9][\w.:/@+-]*$/.test(modelId))) {
        throw Error('Invalid AGY model ID');
    }
    if (process.platform === 'win32' || !isAbsolute(binary) || basename(binary) !== 'agy' ||
        !isAbsolute(cwd) || !process.env.HOME || !isAbsolute(process.env.HOME)) {
        throw Error('POSIX, absolute agy path, cwd and HOME required');
    }
    let validWorktree;
    try {
        const path = realpathSync(binary);
        const realCwd = realpathSync(cwd);
        const realHome = realpathSync(process.env.HOME);
        if (basename(path) !== 'agy' || !statSync(path).isFile() || !statSync(realCwd).isDirectory())
            throw Error();
        accessSync(path, constants.X_OK);
        if (worktree !== undefined) {
            const wtKeys = ['root', 'repo'];
            if (!worktree || Object.getPrototypeOf(worktree) !== Object.prototype ||
                Reflect.ownKeys(worktree).some(k => typeof k !== 'string' || !wtKeys.includes(k) ||
                    !('value' in Object.getOwnPropertyDescriptor(worktree, k))) ||
                typeof worktree.root !== 'string' || !isAbsolute(worktree.root) ||
                (worktree.repo !== undefined && (typeof worktree.repo !== 'string' || !isAbsolute(worktree.repo)))) {
                throw Error('Invalid AGY worktree configuration');
            }
            const realRoot = realpathSync(worktree.root);
            if (!statSync(realRoot).isDirectory() || realRoot === '/' || realRoot === realHome)
                throw Error();
            const rel = relative(realRoot, realCwd);
            if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
                throw Error();
            let realRepo;
            if (worktree.repo !== undefined) {
                realRepo = realpathSync(worktree.repo);
                if (!statSync(realRepo).isDirectory() || realRepo === realRoot)
                    throw Error();
            }
            validWorktree = realRepo ? { root: realRoot, repo: realRepo } : { root: realRoot };
        }
        return { binary: path, cwd: realCwd, permissions, modelId, ...(validWorktree ? { worktree: validWorktree } : {}) };
    }
    catch {
        throw Error('Installed agy executable or working directory unavailable');
    }
}
// The PI_PROJECTS_AGY_ names are markers (and the session's permission gate),
// not secrets. The user's hook acts only when they are present, so ordinary agy
// sessions are not affected.
export function environment({ permissions, cwd, worktree }, gate) {
    // Node otherwise automatically propagates coverage even with explicit env.
    return Object.assign(Object.create(null), {
        HOME: process.env.HOME, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', NODE_V8_COVERAGE: undefined,
        PI_PROJECTS_AGY_PROFILE: permissions, PI_PROJECTS_AGY_FOLDER: cwd,
        ...(gate ? { PI_PROJECTS_AGY_GATE: gate } : {}),
        ...(worktree ? { PI_PROJECTS_AGY_WORKTREE: worktree.root, ...(worktree.repo ? { PI_PROJECTS_AGY_REPO: worktree.repo } : {}) } : {}),
    });
}
