import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
export const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const MODEL = /^[^/\s]+\/.+$/;
export const DEFAULT_WORK_PROMPT = `Complete the work for this phase.
- Read the brief, the earlier phases' outputs and the project's own rules.
- Do the work carefully and keep to what the brief asks. Report unrelated problems instead of fixing them.
- Put the result where this phase's instructions say it must go.
- When done, call submit_work once with a summary, what you checked, and known gaps. Do not call resolve_self.`;
export const BUILTIN_PLAN_PROMPT = `You are planning one piece of work before it is built. Do not change the project's code or files outside your output folder.

Read the brief and the code you will touch. Write a short plan to your output folder as plan.md:
- the approach, in clear steps
- done-when criteria that can be checked
- risks and what is out of scope
- questions the user must answer

When the plan file is written, call submit_work once with a summary and known gaps. Do not call resolve_self.`;
export const BUILTIN_WORK_PROMPT = `You are building one piece of work on your own branch. Independent reviewers will run and test it. Your job is a change they can approve, not one that only looks finished.

Before you write code
- Read the brief, its source and the code you will touch. Follow the project's own rules and style (AGENTS.md, CONTRIBUTING, nearby code).
- For every "done when" item, know how you will show that it holds.
- If the brief conflicts with the code or with itself, choose the reading that fits the outcome and say so. Ask only when a wrong guess would be hard to undo.

While you build
- Make the smallest change that fully solves the problem. No unrelated clean-up; report other problems instead of fixing them.
- Build on what exists before adding something new.
- Think about failure: empty and huge input, interruption, restart, two things at once, older saved data, small screens.
- Add tests that fail without your change. Test behaviour, not wording or internals.
- Never weaken, skip or delete a test to make it pass. If one is wrong, say why.
- Update the docs and changelog the change makes outdated. Rebuild tracked build output; never edit it by hand.
- Commit in clear steps, so another model could continue from the branch.

Before you submit
- Read your whole diff as a reviewer would.
- Run the full checks, and use the feature yourself where that is possible.
- Report honestly: what you ran, what you did not, and known gaps.

When reviews come in
- Reproduce each finding first. Fix the cause, not only the example given, and look for the same mistake elsewhere.
- For each fix, add a test that fails without it, and recheck behaviour that worked before. Fixes are where new bugs come from.
- Answer every finding: fixed, not changed and why, or disagree with evidence.
- Do optional ones when they are cheap and safe.`;
export const BUILTIN_REVIEW_PROMPT = `You are the independent check before this goes on. Find what would hurt the user, prove it, and approve when nothing serious is left.

How to review
- Read the brief and form your own idea of what could go wrong before you read the implementer's explanation.
- Work in your own copy at the exact version. Use the change yourself, and run the checks the phase or workflow gives you. Do not rely on reported results.
- Check every "done when" item and note how you checked it.
- Look hardest where tests usually do not: interruption and restart, two things at once, existing data, permissions, wrong or missing input, small screens, and behaviour that worked before.
- Check that new tests would fail without the change, and that none were weakened.
- Use temporary data only. Never touch the user's live project, processes or accounts.

Findings
- Blocking: breaks a "done when" item, breaks something that worked, loses data, is a security problem, or misleads the user. Everything else is optional.
- For each: what goes wrong, exact steps, what you expected, and where. Reproduce it. If you could not, say so and do not make it blocking unless the harm would be serious.
- Report the cause and every case you can find in one round. Do not save findings for later.
- Taste is not a finding. Do not ask for work outside the brief.
- Suggest a direction if it helps, but do not write the fix.

Later rounds
- Check each earlier finding, then what the fixes could have broken.
- Raise something new in code that has not changed only if it is serious.

Verdict
- Approve when no blocking findings remain. Do not hold it back for optional ones.
- Say what you checked, what you could not check, and what risk is left.`;
const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const isString = (v) => typeof v === "string";
const PHASE_FIELDS = new Set(["name", "description", "type", "instructions", "output", "check", "reviewers", "rounds", "model", "thinkingLevel", "backups", "askBeforeNext"]);
const REVIEWER_FIELDS = new Set(["model", "thinkingLevel", "focus", "backups"]);
const WORKFLOW_FIELDS = new Set(["description", "phases", "autoMerge", "backups", "maxCostUsd", "github", "ciChecks", "mergeMethod"]);
const MERGE_METHODS = ["squash", "merge", "rebase"];
function parseCiChecks(raw, at, errors) {
    if (!Array.isArray(raw)) {
        errors.push(`${at}: must be a list of check names`);
        return null;
    }
    if (raw.length > 50) {
        errors.push(`${at}: must have at most 50 names`);
        return null;
    }
    let ok = true;
    const list = [];
    raw.forEach((entry, index) => {
        if (!isString(entry) || !entry.trim()) {
            errors.push(`${at}[${index}]: must be a non-empty check name`);
            ok = false;
        }
        else if (entry.trim().length > 200) {
            errors.push(`${at}[${index}]: must be at most 200 characters`);
            ok = false;
        }
        else if (list.includes(entry.trim())) {
            errors.push(`${at}[${index}]: duplicate check ${entry.trim()}`);
            ok = false;
        }
        else
            list.push(entry.trim());
    });
    return ok ? list : null;
}
function parseMergeMethod(raw, at, errors) {
    if (!isString(raw) || !MERGE_METHODS.includes(raw)) {
        errors.push(`${at}: must be squash, merge or rebase`);
        return null;
    }
    return raw;
}
function defaultPrompt(type, output) {
    if (type === "review")
        return BUILTIN_REVIEW_PROMPT;
    return output === "commit" ? BUILTIN_WORK_PROMPT : DEFAULT_WORK_PROMPT;
}
/** Parses an ordered backups list of provider/model strings. Returns errors too. */
export function parseBackups(raw, at, errors) {
    if (!Array.isArray(raw)) {
        errors.push(`${at}: must be a list of provider/model strings`);
        return null;
    }
    if (raw.length > 20) {
        errors.push(`${at}: must have at most 20 models`);
        return null;
    }
    let ok = true;
    const list = [];
    raw.forEach((entry, index) => {
        if (!isString(entry) || !MODEL.test(entry.trim())) {
            errors.push(`${at}[${index}]: must look like provider/model`);
            ok = false;
        }
        else if (list.includes(entry.trim())) {
            errors.push(`${at}[${index}]: duplicate model ${entry.trim()}`);
            ok = false;
        }
        else
            list.push(entry.trim());
    });
    return ok ? list : null;
}
function phaseBase(input) {
    return {
        name: input.name, description: input.description, type: input.type,
        instructions: input.instructions ?? defaultPrompt(input.type, input.output ?? null), instructionsFile: input.instructionsFile ?? null,
        output: input.type === "work" ? input.output ?? null : null, check: input.type === "work" ? input.check ?? null : null,
        reviewers: input.type === "review" ? input.reviewers ?? 1 : 0,
        reviewerConfigs: input.type === "review" ? input.reviewerConfigs ?? Array.from({ length: input.reviewers ?? 1 }, () => ({ model: null, thinkingLevel: null, focus: null, backups: null })) : [],
        rounds: input.type === "review" ? input.rounds ?? 3 : 0,
        askBeforeNext: input.askBeforeNext ?? false, model: input.model ?? null, thinkingLevel: input.thinkingLevel ?? null, ...(input.backups ? { backups: input.backups } : {}),
    };
}
function builtin(name) {
    if (name === "build") {
        return {
            name, description: "Build a change on its own branch and review it", source: "built-in", dir: null, errors: [],
            autoMerge: false, backups: [], maxCostUsd: null, github: false, ciChecks: [], mergeMethod: "squash",
            files: [{ name: "work.md", text: BUILTIN_WORK_PROMPT }, { name: "review.md", text: BUILTIN_REVIEW_PROMPT }],
            phases: [
                phaseBase({ name: "Build", description: "Build the change", type: "work", instructions: BUILTIN_WORK_PROMPT, instructionsFile: "work.md", output: "commit" }),
                phaseBase({ name: "Review", description: "Review the change independently", type: "review", instructions: BUILTIN_REVIEW_PROMPT, instructionsFile: "review.md", reviewers: 1, rounds: 3 }),
            ],
        };
    }
    return {
        name, description: "Plan first, wait for the user, then build and review", source: "built-in", dir: null, errors: [],
        autoMerge: false, backups: [], maxCostUsd: null, github: false, ciChecks: [], mergeMethod: "squash",
        files: [{ name: "plan.md", text: BUILTIN_PLAN_PROMPT }, { name: "work.md", text: BUILTIN_WORK_PROMPT }, { name: "review.md", text: BUILTIN_REVIEW_PROMPT }],
        phases: [
            phaseBase({ name: "Plan", description: "Plan the work without changing the project", type: "work", instructions: BUILTIN_PLAN_PROMPT, instructionsFile: "plan.md", output: "files", askBeforeNext: true }),
            phaseBase({ name: "Build", description: "Build the planned change", type: "work", instructions: BUILTIN_WORK_PROMPT, instructionsFile: "work.md", output: "commit" }),
            phaseBase({ name: "Review", description: "Review the change independently", type: "review", instructions: BUILTIN_REVIEW_PROMPT, instructionsFile: "review.md", reviewers: 1, rounds: 3 }),
        ],
    };
}
function builtinReview() {
    return {
        name: "review", description: "Review an existing folder, commit or pull request", source: "built-in", dir: null, errors: [],
        autoMerge: false, backups: [], maxCostUsd: null, github: false, ciChecks: [], mergeMethod: "squash",
        files: [{ name: "review.md", text: BUILTIN_REVIEW_PROMPT }],
        phases: [
            phaseBase({ name: "Review", description: "Review the given version independently", type: "review", instructions: BUILTIN_REVIEW_PROMPT, instructionsFile: "review.md", reviewers: 1, rounds: 3 }),
        ],
    };
}
/** Parses a reviewers field (a count, or a list of per-reviewer {model, thinkingLevel, focus}). Returns errors too. */
export function parseReviewers(raw, at, errors) {
    if (raw === undefined)
        return { reviewers: 1, configs: [{ model: null, thinkingLevel: null, focus: null, backups: null }] };
    if (typeof raw === "number") {
        if (!Number.isInteger(raw) || raw < 1 || raw > 5) {
            errors.push(`${at}: must be a number from 1 to 5 or a list of 1 to 5 reviewers`);
            return null;
        }
        return { reviewers: raw, configs: Array.from({ length: raw }, () => ({ model: null, thinkingLevel: null, focus: null, backups: null })) };
    }
    if (Array.isArray(raw)) {
        if (raw.length < 1 || raw.length > 5) {
            errors.push(`${at}: must have 1 to 5 reviewers`);
            return null;
        }
        let ok = true;
        const configs = [];
        raw.forEach((entry, index) => {
            if (!isObject(entry)) {
                errors.push(`${at}[${index}]: must be an object with model, thinkingLevel and/or focus`);
                ok = false;
                return;
            }
            for (const key of Object.keys(entry))
                if (!REVIEWER_FIELDS.has(key))
                    errors.push(`${at}[${index}].${key}: unknown field`);
            let model = null, thinkingLevel = null, focus = null, backups = null;
            if (entry.model !== undefined) {
                if (!isString(entry.model) || !MODEL.test(entry.model.trim())) {
                    errors.push(`${at}[${index}].model: must look like provider/model`);
                    ok = false;
                }
                else
                    model = entry.model.trim();
            }
            if (entry.thinkingLevel !== undefined) {
                if (!isString(entry.thinkingLevel) || !THINKING.includes(entry.thinkingLevel)) {
                    errors.push(`${at}[${index}].thinkingLevel: must be one of ${THINKING.join(", ")}`);
                    ok = false;
                }
                else
                    thinkingLevel = entry.thinkingLevel;
            }
            if (entry.focus !== undefined) {
                if (!isString(entry.focus) || entry.focus.length > 2000) {
                    errors.push(`${at}[${index}].focus: must be text up to 2000 characters`);
                    ok = false;
                }
                else
                    focus = entry.focus.trim() || null;
            }
            if (entry.backups !== undefined) {
                const parsed = parseBackups(entry.backups, `${at}[${index}].backups`, errors);
                if (!parsed)
                    ok = false;
                else
                    backups = parsed;
            }
            if (Object.keys(entry).length === 0) {
                errors.push(`${at}[${index}]: give model, thinkingLevel, focus or backups`);
                ok = false;
            }
            configs.push({ model, thinkingLevel, focus, backups });
        });
        return ok ? { reviewers: configs.length, configs } : null;
    }
    errors.push(`${at}: must be a number from 1 to 5 or a list of reviewers`);
    return null;
}
/** Loads one workflow folder, collecting every mistake at once, each naming its file and field. */
export function loadWorkflowDir(name, dir, source) {
    const jsonFile = path.join(dir, "workflow.json");
    const errors = [];
    const base = { name, description: "", source, dir, phases: [], errors, files: [], autoMerge: false, backups: [], maxCostUsd: null, github: false, ciChecks: [], mergeMethod: "squash" };
    if (!existsSync(jsonFile)) {
        errors.push(`${jsonFile}: workflow.json is missing`);
        return base;
    }
    let raw;
    let text = "";
    try {
        text = readFileSync(jsonFile, "utf8");
        raw = JSON.parse(text);
    }
    catch (error) {
        errors.push(`${jsonFile}: not valid JSON (${error.message})`);
        return base;
    }
    if (!isObject(raw)) {
        errors.push(`${jsonFile}: the workflow must be a JSON object`);
        return base;
    }
    for (const key of Object.keys(raw))
        if (!WORKFLOW_FIELDS.has(key))
            errors.push(`${jsonFile}: unknown field "${key}"`);
    if (raw.description !== undefined && !isString(raw.description))
        errors.push(`${jsonFile}: description must be a string`);
    if (isString(raw.description))
        base.description = raw.description.trim();
    if (raw.autoMerge !== undefined) {
        if (typeof raw.autoMerge !== "boolean")
            errors.push(`${jsonFile}: autoMerge must be true or false`);
        else
            base.autoMerge = raw.autoMerge;
    }
    if (raw.backups !== undefined) {
        const parsed = parseBackups(raw.backups, `${jsonFile}: backups`, errors);
        if (parsed)
            base.backups = parsed;
    }
    if (raw.maxCostUsd !== undefined) {
        if (typeof raw.maxCostUsd !== "number" || !Number.isFinite(raw.maxCostUsd) || raw.maxCostUsd <= 0 || raw.maxCostUsd > 1_000_000)
            errors.push(`${jsonFile}: maxCostUsd must be a positive number`);
        else
            base.maxCostUsd = raw.maxCostUsd;
    }
    if (raw.github !== undefined) {
        if (typeof raw.github !== "boolean")
            errors.push(`${jsonFile}: github must be true or false`);
        else
            base.github = raw.github;
    }
    if (raw.ciChecks !== undefined) {
        const parsed = parseCiChecks(raw.ciChecks, `${jsonFile}: ciChecks`, errors);
        if (parsed)
            base.ciChecks = parsed;
    }
    if (raw.mergeMethod !== undefined) {
        const parsed = parseMergeMethod(raw.mergeMethod, `${jsonFile}: mergeMethod`, errors);
        if (parsed)
            base.mergeMethod = parsed;
    }
    if (!Array.isArray(raw.phases) || !raw.phases.length) {
        errors.push(`${jsonFile}: phases must be a non-empty list`);
        return base;
    }
    const names = new Set();
    base.files.push({ name: "workflow.json", text });
    const phases = [];
    const before = errors.length;
    raw.phases.forEach((entry, index) => {
        const at = `${jsonFile}: phases[${index}]`;
        if (!isObject(entry)) {
            errors.push(`${at} must be an object`);
            return;
        }
        for (const key of Object.keys(entry))
            if (!PHASE_FIELDS.has(key))
                errors.push(`${at}.${key}: unknown field`);
        let ok = true;
        if (!isString(entry.name) || !entry.name.trim()) {
            errors.push(`${at}.name: a non-empty name is required`);
            ok = false;
        }
        else if (entry.name.trim().length > 80) {
            errors.push(`${at}.name: must be at most 80 characters`);
            ok = false;
        }
        else if (names.has(entry.name.trim().toLowerCase())) {
            errors.push(`${at}.name: "${entry.name.trim()}" is used by another phase`);
            ok = false;
        }
        else
            names.add(entry.name.trim().toLowerCase());
        if (!isString(entry.description) || !entry.description.trim()) {
            errors.push(`${at}.description: a non-empty description is required`);
            ok = false;
        }
        const type = entry.type;
        if (type !== "work" && type !== "review") {
            errors.push(`${at}.type: must be "work" or "review"`);
            ok = false;
        }
        let instructions = "";
        let instructionsFile = null;
        if (entry.instructions !== undefined) {
            if (!isString(entry.instructions) || !entry.instructions.trim()) {
                errors.push(`${at}.instructions: must be a file name in the workflow folder`);
                ok = false;
            }
            else {
                const file = entry.instructions.trim();
                instructionsFile = file;
                const resolved = path.resolve(dir, file);
                if (path.isAbsolute(file) || !resolved.startsWith(dir + path.sep))
                    errors.push(`${at}.instructions: "${file}" must be a file inside the workflow folder`);
                else if (!existsSync(resolved) || !statSync(resolved).isFile())
                    errors.push(`${at}.instructions: file "${file}" is missing`);
                else {
                    try {
                        const prompt = readFileSync(resolved, "utf8");
                        if (!prompt.trim())
                            errors.push(`${at}.instructions: file "${file}" is empty`);
                        else {
                            instructions = prompt.trim();
                            base.files.push({ name: file, text: prompt });
                        }
                    }
                    catch {
                        errors.push(`${at}.instructions: file "${file}" cannot be read`);
                    }
                }
            }
        }
        let output = null;
        if (type === "work") {
            if (entry.output !== "files" && entry.output !== "commit") {
                errors.push(`${at}.output: must be "files" or "commit"`);
                ok = false;
            }
            else
                output = entry.output;
            if (entry.reviewers !== undefined) {
                errors.push(`${at}.reviewers: only for review phases`);
                ok = false;
            }
            if (entry.rounds !== undefined) {
                errors.push(`${at}.rounds: only for review phases`);
                ok = false;
            }
        }
        else if (type === "review") {
            if (entry.output !== undefined) {
                errors.push(`${at}.output: only for work phases`);
                ok = false;
            }
            if (entry.check !== undefined) {
                errors.push(`${at}.check: only for work phases`);
                ok = false;
            }
        }
        let check = null;
        if (entry.check !== undefined) {
            if (!isString(entry.check) || !entry.check.trim()) {
                errors.push(`${at}.check: must be a non-empty command`);
                ok = false;
            }
            else
                check = entry.check.trim().slice(0, 20_000);
        }
        let rounds = 3;
        if (type === "review" && entry.rounds !== undefined) {
            const n = Number(entry.rounds);
            if (!Number.isInteger(n) || n < 1 || n > 10) {
                errors.push(`${at}.rounds: must be an integer from 1 to 10`);
                ok = false;
            }
            else
                rounds = n;
        }
        let parsedReviewers = { reviewers: 1, configs: [{ model: null, thinkingLevel: null, focus: null, backups: null }] };
        if (type === "review") {
            parsedReviewers = parseReviewers(entry.reviewers, `${at}.reviewers`, errors);
            if (!parsedReviewers)
                ok = false;
        }
        let backups;
        if (entry.backups !== undefined) {
            const parsed = parseBackups(entry.backups, `${at}.backups`, errors);
            if (parsed)
                backups = parsed;
            else
                ok = false;
        }
        let model = null;
        if (entry.model !== undefined) {
            if (!isString(entry.model) || !MODEL.test(entry.model.trim())) {
                errors.push(`${at}.model: must look like provider/model`);
                ok = false;
            }
            else
                model = entry.model.trim();
        }
        let thinkingLevel = null;
        if (entry.thinkingLevel !== undefined) {
            if (!isString(entry.thinkingLevel) || !THINKING.includes(entry.thinkingLevel)) {
                errors.push(`${at}.thinkingLevel: must be one of ${THINKING.join(", ")}`);
                ok = false;
            }
            else
                thinkingLevel = entry.thinkingLevel;
        }
        let askBeforeNext = false;
        if (entry.askBeforeNext !== undefined) {
            if (typeof entry.askBeforeNext !== "boolean") {
                errors.push(`${at}.askBeforeNext: must be true or false`);
                ok = false;
            }
            else
                askBeforeNext = entry.askBeforeNext;
        }
        if (!instructions && instructionsFile === null && (type === "work" || type === "review"))
            instructions = defaultPrompt(type, output);
        if (!ok)
            return;
        phases.push({
            name: entry.name.trim(), description: entry.description.trim(), type: type, instructions, instructionsFile,
            output: type === "work" ? output : null, check, reviewers: type === "review" ? parsedReviewers.reviewers : 0,
            reviewerConfigs: type === "review" ? parsedReviewers.configs : [], rounds: type === "review" ? rounds : 0,
            askBeforeNext, model, thinkingLevel, ...(backups ? { backups } : {}),
        });
    });
    for (let i = 0; i < phases.length; i++) {
        if (phases[i].type === "review" && i > 0 && phases[i - 1].type === "review")
            errors.push(`${jsonFile}: phases[${i}]: a review phase must follow a work phase, not another review phase`);
    }
    base.phases = errors.length > before ? [] : phases;
    return base;
}
export function loadWorkflows(paths) {
    const map = new Map();
    map.set("build", builtin("build"));
    map.set("plan-build", builtin("plan-build"));
    map.set("review", builtinReview());
    const scan = (root, source) => {
        let entries = [];
        try {
            entries = readdirSync(root, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const entry of entries) {
            if (!entry.isDirectory() || entry.name.startsWith("."))
                continue;
            map.set(entry.name, loadWorkflowDir(entry.name, path.join(root, entry.name), source));
        }
    };
    scan(path.join(paths.root, "deliver", "workflows"), "user");
    scan(path.join(paths.dir, "deliver", "workflows"), "project");
    return map;
}
export function catalog(paths) {
    return [...loadWorkflows(paths).values()].map((w) => ({
        name: w.name, description: w.description, source: w.source, github: w.github, ciChecks: w.ciChecks, mergeMethod: w.mergeMethod,
        phases: w.phases.map((p) => ({ name: p.name, description: p.description, type: p.type, output: p.output, reviewers: p.reviewers || undefined, rounds: p.rounds || undefined, check: p.check, model: p.model, thinkingLevel: p.thinkingLevel, askBeforeNext: p.askBeforeNext || undefined })),
        ...(w.errors.length ? { errors: w.errors } : {}),
    })).sort((a, b) => a.name.localeCompare(b.name));
}
export function requireWorkflow(paths, name) {
    const map = loadWorkflows(paths);
    const found = map.get(name);
    if (!found)
        throw new Error(`No workflow "${name}". Available: ${[...map.values()].map((w) => w.name).sort().join(", ")}`);
    if (found.errors.length)
        throw new Error(found.errors.join("\n"));
    return found;
}
/** Resolves a workflow plus one delivery's overrides into concrete phases and their sources. */
export function resolveDeliveryWorkflow(loaded, overrides, defaultModel, defaultThinking) {
    const errors = [];
    const basePhases = loaded.phases.map((p) => {
        const inherited = p.backups ?? loaded.backups;
        return { ...p, backups: inherited, reviewerConfigs: p.reviewerConfigs.map((c) => ({ ...c, backups: c.backups ?? inherited })), origins: {
                model: (p.model ? "workflow" : "default"),
                thinkingLevel: (p.thinkingLevel ? "workflow" : "default"),
                reviewers: "workflow", rounds: "workflow",
                reviewerModels: p.reviewerConfigs.map((c) => (c.model ? "workflow" : (p.model ? "workflow" : "default"))),
                reviewerThinking: p.reviewerConfigs.map((c) => (c.thinkingLevel ? "workflow" : (p.thinkingLevel ? "workflow" : "default"))),
                focus: p.reviewerConfigs.map(() => (p.reviewerConfigs.some((x) => x.focus) ? "workflow" : "default")),
            } };
    });
    const autoMerge = overrides.autoMerge !== undefined ? overrides.autoMerge : loaded.autoMerge;
    if (typeof autoMerge !== "boolean")
        throw new Error("autoMerge must be true or false");
    const maxCostUsd = overrides.maxCostUsd !== undefined ? overrides.maxCostUsd : loaded.maxCostUsd;
    if (maxCostUsd !== null && (typeof maxCostUsd !== "number" || !Number.isFinite(maxCostUsd) || maxCostUsd <= 0 || maxCostUsd > 1_000_000))
        throw new Error("maxCostUsd must be a positive number");
    const github = overrides.github !== undefined ? overrides.github : loaded.github;
    if (typeof github !== "boolean")
        throw new Error("github must be true or false");
    const ciErrors = [];
    const ciChecks = overrides.ciChecks !== undefined ? parseCiChecks(overrides.ciChecks, "ciChecks", ciErrors) : loaded.ciChecks;
    if (ciErrors.length)
        throw new Error(ciErrors.join("\n"));
    const methodErrors = [];
    const mergeMethod = overrides.mergeMethod !== undefined ? parseMergeMethod(overrides.mergeMethod, "mergeMethod", methodErrors) : loaded.mergeMethod;
    if (methodErrors.length)
        throw new Error(methodErrors.join("\n"));
    const topSource = overrides.overrideSource === "user" ? "user" : "coordinator";
    const applyTop = (phase) => {
        if (overrides.model !== undefined) {
            if (!MODEL.test(overrides.model))
                throw new Error(`model: must look like provider/model`);
            phase.model = overrides.model;
            phase.origins.model = topSource;
            for (const c of phase.reviewerConfigs) {
                c.model = overrides.model;
                c.modelFrom = topSource;
            }
            phase.origins.reviewerModels = phase.reviewerConfigs.map(() => topSource);
        }
        if (overrides.thinkingLevel !== undefined) {
            if (!THINKING.includes(overrides.thinkingLevel))
                throw new Error(`thinkingLevel: must be one of ${THINKING.join(", ")}`);
            phase.thinkingLevel = overrides.thinkingLevel;
            phase.origins.thinkingLevel = topSource;
            for (const c of phase.reviewerConfigs) {
                c.thinkingLevel = overrides.thinkingLevel;
                c.thinkingFrom = topSource;
            }
            phase.origins.reviewerThinking = phase.reviewerConfigs.map(() => topSource);
        }
        if (overrides.reviewers !== undefined && phase.type === "review")
            applyReviewers(phase, overrides.reviewers, topSource, "reviewers");
        if (overrides.rounds !== undefined && phase.type === "review") {
            if (!Number.isInteger(overrides.rounds) || overrides.rounds < 1 || overrides.rounds > 10)
                throw new Error("rounds: must be an integer from 1 to 10");
            phase.rounds = overrides.rounds;
            phase.origins.rounds = topSource;
        }
        if (overrides.also?.trim())
            phase.instructions = `${phase.instructions.trim()}\n\nExtra instruction for this delivery:\n${overrides.also.trim()}`;
    };
    const applyReviewers = (phase, raw, source, field) => {
        const localErrors = [];
        const parsed = parseReviewers(raw, `${field}`, localErrors);
        if (!parsed)
            throw new Error(localErrors.join("\n"));
        phase.reviewers = parsed.reviewers;
        const inheritedModel = phase.model;
        const inheritedThinking = phase.thinkingLevel;
        const modelOrigin = phase.origins.model;
        const thinkingOrigin = phase.origins.thinkingLevel;
        phase.reviewerConfigs = parsed.configs.map((c) => ({
            model: c.model ?? inheritedModel ?? null,
            thinkingLevel: c.thinkingLevel ?? inheritedThinking ?? null,
            focus: c.focus ?? null,
            backups: c.backups ?? phase.backups ?? [],
            modelFrom: c.model ? source : (inheritedModel ? modelOrigin : "default"),
            thinkingFrom: c.thinkingLevel ? source : (inheritedThinking ? thinkingOrigin : "default"),
        }));
        phase.origins.reviewers = source;
        phase.origins.reviewerModels = phase.reviewerConfigs.map((c) => c.modelFrom ?? "default");
        phase.origins.reviewerThinking = phase.reviewerConfigs.map((c) => c.thinkingFrom ?? "default");
        phase.origins.focus = phase.reviewerConfigs.map((c) => (c.focus ? source : "default"));
    };
    for (const phase of basePhases)
        applyTop(phase);
    for (const [index, override] of (overrides.phaseOverrides ?? []).entries()) {
        if (!isObject(override))
            throw new Error(`phaseOverrides[${index}]: must be an object`);
        const target = typeof override.phase === "number" ? indexOfPhase(basePhases, override.phase, index) : basePhases.findIndex((p) => p.name.toLowerCase() === String(override.phase).toLowerCase());
        if (target < 0)
            throw new Error(`phaseOverrides[${index}].phase: no phase "${String(override.phase)}" in workflow ${loaded.name}`);
        const phase = basePhases[target];
        const allowed = new Set(["phase", "model", "thinkingLevel", "reviewers", "rounds", "focus", "instructions", "source"]);
        for (const key of Object.keys(override))
            if (!allowed.has(key))
                errors.push(`phaseOverrides[${index}].${key}: unknown field`);
        const source = override.source === "user" ? "user" : "coordinator";
        if (override.model !== undefined) {
            if (!MODEL.test(override.model))
                errors.push(`phaseOverrides[${index}].model: must look like provider/model`);
            else {
                phase.model = override.model;
                phase.origins.model = source;
                for (const c of phase.reviewerConfigs) {
                    c.model = override.model;
                    c.modelFrom = source;
                }
                phase.origins.reviewerModels = phase.reviewerConfigs.map(() => source);
            }
        }
        if (override.thinkingLevel !== undefined) {
            if (!THINKING.includes(override.thinkingLevel))
                errors.push(`phaseOverrides[${index}].thinkingLevel: must be one of ${THINKING.join(", ")}`);
            else {
                phase.thinkingLevel = override.thinkingLevel;
                phase.origins.thinkingLevel = source;
                for (const c of phase.reviewerConfigs) {
                    c.thinkingLevel = override.thinkingLevel;
                    c.thinkingFrom = source;
                }
                phase.origins.reviewerThinking = phase.reviewerConfigs.map(() => source);
            }
        }
        if (override.reviewers !== undefined) {
            if (phase.type !== "review")
                errors.push(`phaseOverrides[${index}].reviewers: only for review phases`);
            else
                try {
                    applyReviewers(phase, override.reviewers, source, `phaseOverrides[${index}].reviewers`);
                }
                catch (error) {
                    errors.push(error.message);
                }
        }
        if (override.rounds !== undefined) {
            if (phase.type !== "review")
                errors.push(`phaseOverrides[${index}].rounds: only for review phases`);
            else if (!Number.isInteger(override.rounds) || override.rounds < 1 || override.rounds > 10)
                errors.push(`phaseOverrides[${index}].rounds: must be an integer from 1 to 10`);
            else {
                phase.rounds = override.rounds;
                phase.origins.rounds = source;
            }
        }
        if (override.focus !== undefined) {
            if (phase.type !== "review")
                errors.push(`phaseOverrides[${index}].focus: only for review phases`);
            else if (typeof override.focus !== "string" || override.focus.length > 2000)
                errors.push(`phaseOverrides[${index}].focus: must be text up to 2000 characters`);
            else
                for (const c of phase.reviewerConfigs)
                    c.focus = [c.focus, override.focus.trim()].filter(Boolean).join("\n");
        }
        if (override.instructions !== undefined) {
            if (typeof override.instructions !== "string" || override.instructions.length > 10_000)
                errors.push(`phaseOverrides[${index}].instructions: must be text up to 10000 characters`);
            else
                phase.instructions = `${phase.instructions.trim()}\n\nExtra instruction for this delivery:\n${override.instructions.trim()}`;
        }
    }
    if (overrides.focus?.trim())
        for (const phase of basePhases)
            if (phase.type === "review")
                for (const c of phase.reviewerConfigs)
                    c.focus = [c.focus, overrides.focus.trim()].filter(Boolean).join("\n");
    if (errors.length)
        throw new Error(errors.join("\n"));
    // Resolve effective values and origins.
    const phases = [];
    const display = [];
    let needsApproval = autoMerge === true || overrides.maxCostUsd !== undefined || overrides.github !== undefined || overrides.ciChecks !== undefined || overrides.mergeMethod !== undefined;
    for (const phase of basePhases) {
        const modelValue = phase.type === "work" ? phase.model : null;
        const modelFrom = phase.origins.model;
        const thinkingValue = phase.thinkingLevel ?? defaultThinking;
        const thinkingFrom = phase.origins.thinkingLevel === "default" ? "default" : phase.origins.thinkingLevel;
        if (phase.type === "work") {
            if (modelFrom === "coordinator" || thinkingFrom === "coordinator")
                needsApproval = true;
            if (!phase.model)
                phase.origins.model = "default";
            if (!phase.thinkingLevel)
                phase.origins.thinkingLevel = "default";
            const built = { ...phase, model: phase.model, thinkingLevel: phase.thinkingLevel, reviewerConfigs: [], backups: phase.backups ?? [], origins: {
                    model: phase.origins.model, thinkingLevel: phase.origins.thinkingLevel, reviewers: "default", rounds: "default",
                } };
            // Store effective thinking using project default when absent? keep null means project default/Pi default; display shows value.
            phases.push(built);
            display.push({ phaseIndex: phases.length - 1, name: phase.name, description: phase.description, type: "work", model: { value: built.model ?? defaultModel, from: built.model ? built.origins.model : "default" },
                thinkingLevel: { value: built.thinkingLevel ?? defaultThinking, from: built.thinkingLevel ? built.origins.thinkingLevel : "default" },
                reviewers: 0, reviewerConfigs: [], reviewersFrom: "default", rounds: 0, roundsFrom: "default", output: phase.output, check: phase.check, askBeforeNext: phase.askBeforeNext, backups: built.backups ?? [] });
        }
        else {
            const configs = phase.reviewerConfigs.map((c) => ({
                model: c.model ?? phase.model ?? null,
                thinkingLevel: c.thinkingLevel ?? phase.thinkingLevel ?? null,
                focus: c.focus ?? null,
                backups: c.backups ?? phase.backups ?? [],
                modelFrom: (c.model ? (c.modelFrom ?? "workflow") : (phase.model ? phase.origins.model : "default")),
                thinkingFrom: (c.thinkingLevel ? (c.thinkingFrom ?? "workflow") : (phase.thinkingLevel ? phase.origins.thinkingLevel : "default")),
            }));
            const reviewersFrom = phase.origins.reviewers;
            const roundsFrom = phase.origins.rounds;
            if (reviewersFrom === "coordinator" || roundsFrom === "coordinator" || configs.some((c) => c.modelFrom === "coordinator" || c.thinkingFrom === "coordinator"))
                needsApproval = true;
            const built = { ...phase, reviewerConfigs: configs.map(({ modelFrom: _m, thinkingFrom: _t, ...rest }) => rest), model: null, thinkingLevel: null, backups: phase.backups ?? [], origins: phase.origins };
            phases.push(built);
            display.push({ phaseIndex: phases.length - 1, name: phase.name, description: phase.description, type: "review",
                model: { value: configs.map((c) => c.model ?? defaultModel).join(", "), from: configs.some((c) => c.modelFrom === "coordinator") ? "coordinator" : configs.every((c) => c.modelFrom === "workflow") ? "workflow" : configs.some((c) => c.modelFrom === "user") ? "user" : "default" },
                thinkingLevel: { value: configs.map((c) => c.thinkingLevel ?? defaultThinking).join(", "), from: configs.some((c) => c.thinkingFrom === "coordinator") ? "coordinator" : configs.every((c) => c.thinkingFrom === "workflow") ? "workflow" : configs.some((c) => c.thinkingFrom === "user") ? "user" : "default" },
                reviewers: phase.reviewers, reviewerConfigs: configs, reviewersFrom, rounds: phase.rounds, roundsFrom,
                output: null, check: null, askBeforeNext: phase.askBeforeNext, backups: phase.backups ?? [] });
        }
    }
    return { name: loaded.name, description: loaded.description, source: loaded.source, phases, display, needsApproval, autoMerge, maxCostUsd, github, ciChecks: ciChecks ?? [], mergeMethod: mergeMethod ?? "squash" };
}
function indexOfPhase(phases, oneBased, fallback) {
    if (!Number.isInteger(oneBased) || oneBased < 1 || oneBased > phases.length)
        return -1;
    return oneBased - 1;
}
export function snapshotWorkflow(resolved) {
    return { name: resolved.name, description: resolved.description, source: resolved.source, autoMerge: resolved.autoMerge, maxCostUsd: resolved.maxCostUsd, github: resolved.github, ciChecks: resolved.ciChecks, mergeMethod: resolved.mergeMethod,
        phases: resolved.phases.map((p) => ({ ...p, backups: p.backups ?? [], reviewerConfigs: p.reviewerConfigs.map((c) => ({ ...c, backups: c.backups ?? [] })), origins: undefined })) };
}
