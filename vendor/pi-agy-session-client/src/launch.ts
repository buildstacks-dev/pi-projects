import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import { isProfile, type Profile } from './policy.js';

export type Launch = Readonly<{
  binary: string;
  cwd: string;
  permissions: Profile;
  modelId?: string;
}>;

// No args, env, auth, managed install, PATH search or fallback configuration.
export function validate(input: Launch): Launch {
  for (const [i, arg] of process.argv.entries()) {
    if (/^--?[\w-]*(?:yolo|skip[-_]?permissions?|bypass)/i.test(arg) || /^--?(?:agy-)?mode(?:=|$)/i.test(arg)) {
      throw Error('Permission bypass and mode override flags are not allowed');
    }
    const mode = /^--(?:agy-)?(?:permissions?|permission-mode)(?:=(.*))?$/i.exec(arg);
    if (mode && !isProfile(mode[1] ?? process.argv[i + 1])) throw Error('Invalid permission flag');
  }
  const keys = ['binary', 'cwd', 'permissions', 'modelId'];
  if (!input || Object.getPrototypeOf(input) !== Object.prototype ||
      Reflect.ownKeys(input).some(k => typeof k !== 'string' || !keys.includes(k) ||
        !('value' in Object.getOwnPropertyDescriptor(input, k)!)) ||
      !keys.slice(0, 3).every(k => Object.hasOwn(input, k))) throw Error('Invalid AGY configuration');
  const { binary, cwd, permissions, modelId } = input;
  if (!isProfile(permissions)) throw Error('Explicit project-edits or ask-first permissions required');
  if (modelId !== undefined && (typeof modelId !== 'string' || !/^[a-zA-Z0-9][\w.:/@+-]*$/.test(modelId))) {
    throw Error('Invalid AGY model ID');
  }
  if (process.platform === 'win32' || !isAbsolute(binary) || basename(binary) !== 'agy' ||
      !isAbsolute(cwd) || !process.env.HOME || !isAbsolute(process.env.HOME)) {
    throw Error('POSIX, absolute agy path, cwd and HOME required');
  }
  try {
    const path = realpathSync(binary);
    if (basename(path) !== 'agy' || !statSync(path).isFile() || !statSync(cwd).isDirectory()) throw Error();
    accessSync(path, constants.X_OK);
    return { binary: path, cwd: realpathSync(cwd), permissions, modelId };
  } catch { throw Error('Installed agy executable or working directory unavailable'); }
}

// The two PI_PROJECTS_AGY_ names are markers, not secrets. The user's hook acts
// only when they are present, so ordinary agy sessions are not affected.
export function environment({ permissions, cwd }: Launch): NodeJS.ProcessEnv {
  // Node otherwise automatically propagates coverage even with explicit env.
  return Object.assign(Object.create(null), {
    HOME: process.env.HOME, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', NODE_V8_COVERAGE: undefined,
    PI_PROJECTS_AGY_PROFILE: permissions, PI_PROJECTS_AGY_FOLDER: cwd,
  });
}
