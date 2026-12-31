// Classifying model failures and choosing the next backup model. No guessing: only clear quota, auth or unavailable errors switch.

export type ModelFailureKind = "quota" | "auth" | "unavailable";

const QUOTA = /\b(429|402)\b|quota|rate[ _-]?limit|too many requests|insufficient[ _-]?(quota|credit|credits|balance)|exceeded[^.\n]*(quota|limit)|billing|usage limit/i;
const AUTH = /\b(401|403)\b|unauthori[sz]ed|forbidden|invalid[ _-]?api[ _-]?key|authentication|api key|permission denied/i;
const UNAVAILABLE = /\b(404|502|503|504)\b|model[^.\n]*not found|not available|unavailable|overloaded|does not exist|no such model|service unavailable|connection refused|ECONNREFUSED|fetch failed/i;

export function classifyModelFailure(message: string): ModelFailureKind | null {
  if (!message) return null;
  if (QUOTA.test(message)) return "quota";
  if (AUTH.test(message)) return "auth";
  if (UNAVAILABLE.test(message)) return "unavailable";
  return null;
}
export function providerOf(model: string | null | undefined): string | null {
  if (!model) return null;
  const slash = model.indexOf("/");
  return slash > 0 ? model.slice(0, slash) : null;
}
/** First backup after the current model that is not on a quota-down provider and is not an outside agent. */
export function chooseBackup(current: string | null, backups: string[], downProviders: Set<string>, isOutside: (model: string) => boolean): string | null {
  const at = current ? backups.indexOf(current) : -1;
  const ordered = at >= 0 ? backups.slice(at + 1) : backups;
  for (const candidate of ordered) {
    if (candidate === current) continue;
    const provider = providerOf(candidate);
    if (provider && downProviders.has(provider)) continue;
    if (isOutside(candidate)) continue;
    return candidate;
  }
  return null;
}
