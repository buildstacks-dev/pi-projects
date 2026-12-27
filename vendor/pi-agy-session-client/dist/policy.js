import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
// What AGY may do without asking. The PreToolUse hook (before an action) and
// the client's check (after AGY reports it) both use this file.
export const profiles = ['project-edits', 'ask-first'];
export function isProfile(value) { return profiles.includes(value); }
// Reading, searching and talking. AGY's own rules still apply to these.
// Everything that is not listed needs a question, including tools a later AGY adds.
const free = new Set(['read_file', 'view_file', 'list_dir', 'grep_search', 'find_by_name', 'codebase_search', 'search_web',
    'read_url', 'read_url_content', 'view_content_chunk', 'list_resources', 'read_resource', 'ask_question', 'update_steps',
    'send_message', 'manage_subagents']);
const edits = new Set(['write_file', 'edit_file']);
const freeKinds = new Set(['read', 'search', 'think', 'fetch']);
const editKinds = new Set(['edit', 'delete', 'move']);
// Changing these can change the rules themselves, or run code later.
const guarded = new Set(['.git', '.agents', '.agent', '.gemini']);
const stdioDevices = new Set(['/dev/null', '/dev/stdin', '/dev/stdout', '/dev/stderr']);
const wrappers = new Set(['env', 'command', 'nohup', 'nice', 'time', 'timeout']);
const shells = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
// These do not write into the worktree. Their effect is the system or the home
// directory, so it cannot be shown to stay in the folder. This is not a list
// of safe commands: a name that is absent is not therefore allowed.
const leavesTheFolder = new Set([
    'sudo', 'su', 'doas', 'brew', 'port', 'apt', 'apt-get', 'dpkg', 'yum', 'dnf', 'pacman', 'apk',
    'mas', 'pkgutil', 'installer', 'launchctl', 'systemctl', 'defaults', 'pipx', 'rustup',
    'nvm', 'fnm', 'pyenv', 'rbenv', 'mise', 'asdf',
]);
const escapingEnv = /^(?:HOME|GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_CONFIG|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_CONFIG_PARAMETERS|GIT_SSH_COMMAND|NPM_CONFIG_PREFIX|PREFIX|UV_TOOL_BIN_DIR|UV_TOOL_DIR|UV_PYTHON_INSTALL_DIR|PIP_TARGET|PIP_PREFIX|CARGO_HOME|GOPATH|GOBIN|GEM_HOME)=/;
export function isCommand({ name, kind }) {
    return name ? name === 'run_command' || name === 'manage_task' || (kind === 'execute' && !free.has(name)) : kind === 'execute';
}
export function isEdit({ name, kind }) { return name ? edits.has(name) || editKinds.has(kind) : editKinds.has(kind); }
export function actionPaths(args) {
    if (!args || typeof args !== 'object')
        return [];
    return [args.Path, args.path, args.TargetFile].filter(value => value !== undefined);
}
// Follows links in the part that exists. Undefined when it cannot tell.
function actual(path) {
    let rest = '';
    for (let at = path;;) {
        try {
            return join(realpathSync(at), rest);
        }
        catch { }
        try {
            lstatSync(at);
            return;
        }
        catch { } // a dangling link or unreadable
        const up = dirname(at);
        if (up === at)
            return;
        rest = join(basename(at), rest);
        at = up;
    }
}
function inside(value, cwd, root, guard, allowSelf = false) {
    if (typeof value !== 'string' || !value || value.startsWith('~') || /^[a-z][\w+.-]*:/i.test(value) || value.split(/[\\/]/).includes('..'))
        return false;
    const path = actual(resolve(cwd, value)), base = actual(root);
    if (!path || !base)
        return false;
    const rel = relative(base, path);
    if (!rel)
        return allowSelf;
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
        return false;
    return !guard || !rel.split(sep).some(part => guarded.has(part.toLowerCase()));
}
function commandLineOf(args) {
    if (!args || typeof args !== 'object')
        return undefined;
    const raw = args.CommandLine ?? args.commandLine ?? args.command;
    return typeof raw === 'string' && raw.trim() ? raw : undefined;
}
function commandCwdOf(args) {
    if (!args || typeof args !== 'object')
        return undefined;
    return args.Cwd ?? args.cwd;
}
/** Splits a shell line into segments. Unclosed quotes or substitutions cannot be placed, so they fail closed. */
function parseShell(line) {
    const segments = [];
    const nested = [];
    let seg = [];
    let token = '';
    let hasToken = false;
    let wasQuoted = false;
    let quote = null;
    const pushToken = () => {
        if (!hasToken)
            return;
        seg.push({ value: token, quoted: wasQuoted });
        token = '';
        hasToken = false;
        wasQuoted = false;
    };
    const pushSeg = () => { pushToken(); if (seg.length) {
        segments.push(seg);
        seg = [];
    } };
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote === "'") {
            if (ch === "'")
                quote = null;
            else
                token += ch;
            continue;
        }
        if (ch === '\\' && i + 1 < line.length) {
            hasToken = true;
            token += line[++i];
            continue;
        }
        if (quote === '"') {
            if (ch === '"') {
                quote = null;
                continue;
            }
            if (ch === '$' && line[i + 1] === '(') {
                const end = scanSubshell(line, i + 2);
                if (end < 0)
                    return;
                nested.push(line.slice(i + 2, end));
                token += line.slice(i, end + 1);
                i = end;
                continue;
            }
            if (ch === '`') {
                const end = line.indexOf('`', i + 1);
                if (end < 0)
                    return;
                nested.push(line.slice(i + 1, end));
                token += line.slice(i, end + 1);
                i = end;
                continue;
            }
            token += ch;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            hasToken = true;
            wasQuoted = true;
            continue;
        }
        if (ch === '$' && line[i + 1] === '(') {
            const end = scanSubshell(line, i + 2);
            if (end < 0)
                return;
            nested.push(line.slice(i + 2, end));
            hasToken = true;
            token += line.slice(i, end + 1);
            i = end;
            continue;
        }
        if (ch === '`') {
            const end = line.indexOf('`', i + 1);
            if (end < 0)
                return;
            nested.push(line.slice(i + 1, end));
            hasToken = true;
            token += line.slice(i, end + 1);
            i = end;
            continue;
        }
        if (ch === '\n' || ch === ';') {
            pushSeg();
            continue;
        }
        if ((ch === '&' || ch === '|') && line[i + 1] === ch) {
            pushSeg();
            i++;
            continue;
        }
        if (ch === '|' || ch === '&') {
            pushSeg();
            continue;
        }
        if (/\s/.test(ch)) {
            pushToken();
            continue;
        }
        if (ch === '>' || ch === '<') {
            pushToken();
            let op = ch;
            if (line[i + 1] === ch || line[i + 1] === '&')
                op += line[++i];
            seg.push({ value: op, quoted: false });
            continue;
        }
        if (ch === '#' && !hasToken) {
            while (i < line.length && line[i] !== '\n')
                i++;
            continue;
        }
        hasToken = true;
        token += ch;
    }
    if (quote)
        return;
    pushSeg();
    return { segments, nested };
}
function scanSubshell(line, start) {
    let depth = 1;
    let quote = null;
    for (let i = start; i < line.length; i++) {
        const ch = line[i];
        if (quote === "'") {
            if (ch === "'")
                quote = null;
            continue;
        }
        if (ch === '\\') {
            i++;
            continue;
        }
        if (quote === '"') {
            if (ch === '"')
                quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
        }
        if (ch === '(')
            depth++;
        else if (ch === ')' && --depth === 0)
            return i;
    }
    return -1;
}
function stripUrls(line) {
    return line.replace(/\b(?:https?|wss?|ssh|git\+ssh|git|ftp):\/\/[^\s"'`<>|;&)]+/gi, ' ');
}
/** True when a token is a filesystem target we can check, and it leaves the worktree. */
function tokenLeaves(token, quoted, cwd, root) {
    if (!token || token.startsWith('-'))
        return false;
    if (escapingEnv.test(token)) {
        const value = token.slice(token.indexOf('=') + 1);
        return !value || !inside(value, cwd, root, true, true);
    }
    // $() and backticks are checked as their own commands. Any other expansion
    // has a value we cannot place, quoted or not.
    if (/\$/.test(token) && !/\$\(/.test(token) && !/`/.test(token) && !/^\$\{?PWD\b/.test(token) && !/^[A-Za-z_]\w*=\$\{?PWD\b/.test(token))
        return true;
    if (!quoted && /[*?]/.test(token))
        return true;
    if (token.startsWith('~'))
        return true;
    const target = /^(?:[A-Za-z_]\w*)=(.*)$/.exec(token)?.[1] ?? token;
    if (!target || target.startsWith('$') || target.includes('`') || target.includes('$('))
        return false;
    if (/^[a-z][\w+.-]*:/i.test(target))
        return true;
    const pathLike = target.includes('/') || target === '.' || target === '..' || target.startsWith('.');
    if (!pathLike)
        return symlinkLeaves(cwd, target, root);
    return !inside(target, cwd, root, true, true);
}
function symlinkLeaves(cwd, name, root) {
    try {
        if (!lstatSync(resolve(cwd, name)).isSymbolicLink())
            return false;
    }
    catch {
        return false;
    }
    return !inside(name, cwd, root, true, true);
}
/**
 * A command is contained only when every filesystem effect we can identify
 * stays inside `root`. If a target cannot be placed there, this returns false
 * and the command asks. It does not treat a command name as safe.
 */
function effectsInside(line, cwd, root, repo, depth) {
    if (depth > 4 || !line.trim())
        return false;
    const text = stripUrls(line);
    if (/\$\{?HOME\b/i.test(text))
        return false;
    if (/(?:^|[\s"'=:<>|;&(,])~(?:\/|[\w.-]*\/|[\s"'=:;<>|&),]|$)/.test(text))
        return false;
    if (/\bfile:\/\//i.test(text))
        return false;
    if (/\bcore\.hooksPath\b/i.test(text) || /(?:^|[/\\"'=\s:])hooks\.json(?:$|[\s"'=:;<>|&),])/i.test(text))
        return false;
    if (/(?:^|[\s"'=:<>|;&(,])(?:\.\.(?:\/|[\s"'=:;<>|&),]|$)|[^\s"'=:<>|;&(,]*\/\.\.(?:\/|[\s"'=:;<>|&),]|$))/.test(text))
        return false;
    if (/(?:^|[\s"'=:<>|;&(,/])\.(?:git|agents|agent|gemini)(?:\/|[\s"'=:;<>|&),]|$)/i.test(text))
        return false;
    const abs = /(?:^|[\s"'=:<>|;&(,])(\/[^\s"'`<>|;&),]*)/g;
    for (let match; (match = abs.exec(text)) !== null;) {
        const path = match[1];
        if (stdioDevices.has(path))
            continue;
        if (!inside(path, cwd, root, true, true))
            return false;
    }
    const parsed = parseShell(line);
    if (!parsed)
        return false;
    if (parsed.nested.some(part => !effectsInside(part, cwd, root, repo, depth + 1)))
        return false;
    if (!parsed.segments.length)
        return false;
    return parsed.segments.every(seg => segmentInside(seg, cwd, root, repo, depth));
}
function wordsOf(seg) {
    const words = [];
    for (let i = 0; i < seg.length; i++) {
        const cur = seg[i].value;
        if (/^(?:\d*[<>]{1,2}&?\d*)$/.test(cur)) {
            if (/^[<>]{1,2}$/.test(cur))
                i++;
            continue;
        }
        words.push(cur);
    }
    return words;
}
function redirectLeaves(seg, cwd, root) {
    for (let i = 0; i < seg.length; i++) {
        const cur = seg[i].value;
        if (!/^[<>]{1,2}$/.test(cur))
            continue;
        const target = seg[i + 1]?.value;
        if (!target || !inside(target, cwd, root, true, true))
            return true;
    }
    return false;
}
function segmentInside(seg, cwd, root, repo, depth) {
    if (redirectLeaves(seg, cwd, root))
        return false;
    for (const token of seg)
        if (tokenLeaves(token.value, token.quoted, cwd, root))
            return false;
    const words = wordsOf(seg);
    let idx = 0;
    while (idx < words.length) {
        const word = words[idx];
        if (/^[A-Za-z_]\w*=/.test(word)) {
            if (escapingEnv.test(word) && !inside(word.slice(word.indexOf('=') + 1), cwd, root, true, true))
                return false;
            idx++;
            continue;
        }
        if (wrappers.has(word)) {
            idx++;
            while (idx < words.length && words[idx].startsWith('-'))
                idx++;
            if (word === 'timeout' && idx < words.length && !words[idx].startsWith('-'))
                idx++;
            continue;
        }
        break;
    }
    if (idx >= words.length)
        return true;
    const program = words[idx];
    const cmd = basename(program);
    const args = words.slice(idx + 1);
    if (cmd === 'cd' || cmd === 'pushd' || cmd === 'popd') {
        const target = args.find(arg => arg !== '--' && !arg.startsWith('-'));
        if (!target || target === '-')
            return false;
        return inside(target, cwd, root, true, true);
    }
    // The effect of these programs is not the worktree folder.
    if (leavesTheFolder.has(cmd))
        return false;
    if (shells.has(cmd) || cmd === 'eval' || cmd === 'source' || cmd === '.') {
        const flag = args.findIndex(arg => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg));
        const script = cmd === 'eval' ? args.join(' ') : flag >= 0 ? args[flag + 1] : undefined;
        if (script)
            return effectsInside(script, cwd, root, repo, depth + 1);
        // No script we can read: a bare shell, a pipe into one, or -c with nothing after it.
        if (args.length === 0 || args.every(arg => arg.startsWith('-')))
            return false;
        return args.every(arg => arg.startsWith('-') || inside(arg, cwd, root, true, true));
    }
    if (cmd === 'git')
        return gitStays(args, cwd, root);
    if (cmd === 'npm' || cmd === 'pnpm' || cmd === 'bun' || cmd === 'yarn')
        return jsInstallStays(cmd, args, cwd, root);
    if (cmd === 'uv')
        return uvStays(args);
    if (cmd === 'pip' || cmd === 'pip3' || ((cmd === 'python' || cmd === 'python3') && args.includes('pip'))) {
        return program.includes('/') && inside(program, cwd, root, true, true) && !args.some(arg => arg === '--user' || arg === '--system');
    }
    if ((cmd === 'cargo' || cmd === 'go' || cmd === 'gem') && args.includes('install'))
        return false;
    return true;
}
function gitStays(args, cwd, root) {
    let i = 0;
    while (i < args.length) {
        const arg = args[i];
        if (arg === '--git-dir' || arg.startsWith('--git-dir=') || arg === '--work-tree' || arg.startsWith('--work-tree='))
            return false;
        if (arg === '-C' || (arg.startsWith('-C') && arg !== '-C')) {
            const dir = arg === '-C' ? args[++i] : arg.slice(2);
            if (!dir || !inside(dir, cwd, root, true, true))
                return false;
            i++;
            continue;
        }
        if (arg === '-c' || arg === '--namespace' || arg === '--config-env') {
            i += 2;
            continue;
        }
        if (arg.startsWith('-')) {
            i++;
            continue;
        }
        break;
    }
    const sub = args[i];
    // push leaves the machine. worktree and remote retarget the checkout. A config
    // write can point hooks or the repository outside. None of those stay in the folder.
    if (sub === 'push' || sub === 'worktree' || sub === 'remote')
        return false;
    if (sub === 'config') {
        const rest = args.slice(i + 1);
        const reading = rest.some(arg => ['--get', '--get-all', '--get-regexp', '--list', '-l'].includes(arg));
        const writing = rest.some(arg => ['--global', '--system', '--unset', '--unset-all', '--replace-all', '--add'].includes(arg)) || !reading;
        if (writing)
            return false;
    }
    return true;
}
function jsInstallStays(cmd, args, cwd, root) {
    if (args.some(arg => arg === '-g' || arg === '--global' || arg === '--location=global'))
        return false;
    for (let i = 0; i < args.length - 1; i++)
        if (args[i] === '--location' && args[i + 1] === 'global')
            return false;
    for (let i = 0; i < args.length; i++) {
        const prefix = args[i] === '--prefix' ? args[i + 1] : args[i]?.startsWith('--prefix=') ? args[i].slice('--prefix='.length) : undefined;
        if (prefix !== undefined && !inside(prefix, cwd, root, true, true))
            return false;
    }
    const sub = args.find(arg => !arg.startsWith('-'));
    if (cmd === 'yarn' && sub === 'global')
        return false;
    if (sub === 'link' || sub === 'unlink')
        return false;
    if (sub === 'config' && args.some(arg => arg === 'set' || arg === 'delete' || arg === 'edit'))
        return false;
    return true;
}
function uvStays(args) {
    const sub = args.find(arg => !arg.startsWith('-'));
    // tool, python and self install outside the project. A local sync or pip install does not.
    if (sub === 'tool' || sub === 'self')
        return false;
    if (sub === 'python' && args.some(arg => arg === 'install' || arg === 'uninstall' || arg === 'upgrade'))
        return false;
    if (args.some(arg => arg === '--system'))
        return false;
    return true;
}
export function commandContainedInWorktree(action, cwd, worktree) {
    if (action.name && action.name !== 'run_command')
        return false;
    const line = commandLineOf(action.args);
    if (!line)
        return false;
    const root = actual(worktree.root);
    if (!root || !inside(cwd, cwd, root, true, true))
        return false;
    const explicit = commandCwdOf(action.args);
    const runCwd = explicit === undefined ? cwd
        : typeof explicit === 'string' && inside(explicit, cwd, root, true, true) ? resolve(cwd, explicit) : undefined;
    if (!runCwd || !inside(runCwd, runCwd, root, true, true))
        return false;
    if (action.paths.some(path => !inside(path, runCwd, root, true, true)))
        return false;
    const repo = worktree.repo ? actual(worktree.repo) ?? worktree.repo : undefined;
    const here = actual(runCwd);
    if (repo && here === repo)
        return false;
    return effectsInside(line, runCwd, root, repo, 0);
}
/** `notes` is where AGY keeps its own plans for a conversation. */
export function mayRunUnasked(action, profile, cwd, notes, worktree) {
    const { name, kind, paths, args } = action;
    if (name === 'manage_task')
        return ['list', 'status', 'kill'].includes(args?.Action);
    const root = worktree ? worktree.root : cwd;
    if (isEdit(action)) {
        return profile === 'project-edits' && kind !== 'execute' && paths.length > 0 &&
            paths.every(path => inside(path, cwd, root, true) || (!!notes && inside(path, cwd, notes, false)));
    }
    if (isCommand(action))
        return profile === 'project-edits' && !!worktree && commandContainedInWorktree(action, cwd, worktree);
    return name ? free.has(name) && (!kind || freeKinds.has(kind) || kind === 'other') : freeKinds.has(kind);
}
