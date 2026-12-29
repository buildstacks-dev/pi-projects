import { readFileSync } from "node:fs";
import path from "node:path";

/** A model and the provider details needed to recognise an outside agent (an ACP provider). */
export interface ModelEntry { model: string; api: string; provider: string }
export interface OutsideAgent { model: string; provider: string; notice: string }

/** The same check the worker bridge uses: an outside agent runs behind an API ending in -acp. */
export function isOutsideApi(api: unknown): boolean {
  return typeof api === "string" && api.endsWith("-acp");
}

export function outsideNotice(provider: string): string {
  return `${provider} can't use project tools: no progress updates, no messages to other threads, and it may change files without asking. Best for one-off tasks. Continue?`;
}

export function parseModelCatalog(json: string | undefined): ModelEntry[] {
  try {
    const parsed = JSON.parse(json ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((m) => m && typeof m.model === "string" && typeof m.api === "string" && typeof m.provider === "string") : [];
  } catch { return []; }
}

export function parseLearnedApis(json: string | undefined): Record<string, string> {
  try {
    const parsed = JSON.parse(json ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter(([, api]) => typeof api === "string")) as Record<string, string>;
  } catch { return {}; }
}

/** Undefined when the model is ordinary or cannot be determined, so unknown models never get the notice. */
export function outsideAgentFor(model: string | null | undefined, catalog: ModelEntry[], learned: Record<string, string> = {}): OutsideAgent | undefined {
  if (!model || !model.includes("/")) return undefined;
  const entry = catalog.find((m) => m.model === model);
  const api = entry?.api ?? learned[model];
  if (!isOutsideApi(api)) return undefined;
  const provider = entry?.provider.trim() || model.slice(0, model.indexOf("/"));
  return { model, provider, notice: outsideNotice(provider) };
}

/** Pi's own default model from settings, honoring project settings only when the folder is trusted. */
export function piDefaultFromSettings(agentDir: string, cwd: string, trusted: boolean): string | null {
  const read = (file: string): Record<string, any> => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } };
  const global = read(path.join(agentDir, "settings.json"));
  const project = trusted ? read(path.join(cwd, ".pi", "settings.json")) : {};
  const provider = project.defaultProvider ?? global.defaultProvider;
  const model = project.defaultModel ?? global.defaultModel;
  return typeof provider === "string" && provider && typeof model === "string" && model ? `${provider}/${model}` : null;
}
