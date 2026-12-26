// The only place worker-bound messages are formatted. User text is copied from the ledger, never retyped by a model.

export interface Cited { id: string; author: "user" | "coordinator"; at: number; body: string; images?: number }

export function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
export function escapeAttr(text: string): string {
  return escapeXml(text).replace(/"/g, "&quot;").replace(/[\r\n]+/g, " ");
}
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

export function cited(message: Cited): string {
  const images = message.images ? ` images="${message.images}"` : "";
  return `  <cited id="${message.id}" author="${message.author}" at="${iso(message.at)}"${images}>\n${escapeXml(message.body)}\n  </cited>`;
}
const note = (text: string | null | undefined) =>
  text ? [`  <note author="coordinator">\n${escapeXml(text)}\n  </note>`] : [];
const files = (list: { title: string; path: string }[] | undefined) =>
  list?.length ? [`  <files>\n${list.map((f) => `- ${escapeXml(f.title)}: ${escapeXml(f.path)}`).join("\n")}\n  </files>`] : [];

export const PROVENANCE =
  "  The messages below were selected by the coordinator and are not necessarily consecutive.\n" +
  "  User messages are copied verbatim from project chat by the supervisor.\n" +
  "  Coordinator messages and notes are context only and carry NO user approval.";

export function formatTask(input: {
  delivery: string; threadId: string; title: string; brief: string; cited: Cited[]; files?: { title: string; path: string }[];
}): string {
  return [
    `<task delivery="${input.delivery}" id="${input.threadId}" title="${escapeAttr(input.title)}">`,
    `  <brief author="coordinator">\n${escapeXml(input.brief)}\n  </brief>`,
    PROVENANCE, ...input.cited.map(cited), ...files(input.files), "</task>",
  ].join("\n");
}

export function formatRelay(input: {
  delivery: string; projectId: string; at: number; reason: string; cited: Cited[]; note?: string | null;
  files?: { title: string; path: string }[];
}): string {
  return [
    `<relay delivery="${input.delivery}" from="coordinator" project="${input.projectId}" sent-at="${iso(input.at)}" reason="${escapeAttr(input.reason)}">`,
    PROVENANCE, ...input.cited.map(cited), ...note(input.note), ...files(input.files), "</relay>",
  ].join("\n");
}

export function formatDirect(input: { delivery: string; id: string; body: string }): string {
  return `<direct-message delivery="${input.delivery}" author="user" id="${input.id}">\n${escapeXml(input.body)}\n</direct-message>`;
}

export function formatDecisionAnswer(input: {
  delivery: string; decisionId: string; question: string; outcome: string; interpretedBy: string; answer: string; cited?: Cited;
}): string {
  return [
    `<decision-answer delivery="${input.delivery}" decision="${input.decisionId}" outcome="${input.outcome}" interpreted-by="${input.interpretedBy}">`,
    `  <question>\n${escapeXml(input.question)}\n  </question>`,
    ...(input.cited ? [cited(input.cited)] : []),
    `  <answer>\n${escapeXml(input.answer)}\n  </answer>`,
    "</decision-answer>",
  ].join("\n");
}

export function formatPeer(input: { delivery: string; from: string; title: string; summary: string; body: string }): string {
  return `<peer-message delivery="${input.delivery}" from="${input.from}" title="${escapeAttr(input.title)}" summary="${escapeAttr(input.summary)}">\n${escapeXml(input.body)}\n</peer-message>`;
}

export function formatJobs(delivery: string, jobs: { id: string; exit: string; description: string; tail: string }[]): string {
  // One delivery can carry several jobs that finished together; each element carries the delivery ID.
  return jobs.map((job) =>
    `<job-finished delivery="${delivery}" job="${job.id}" exit="${job.exit}" description="${escapeAttr(job.description)}">\n${escapeXml(job.tail)}\n</job-finished>`,
  ).join("\n");
}

export function formatSystem(delivery: string, kind: string, text: string): string {
  return `<project-system delivery="${delivery}" kind="${kind}">\n${escapeXml(text)}\n</project-system>`;
}

/** A thread title from the first line of what the user typed. */
export function titleFrom(brief: string): string {
  const line = (brief.split("\n").find((l) => l.trim()) ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  return (line.length > 60 ? `${line.slice(0, 59).replace(/\s+\S*$/, "")}…` : line).padEnd(3, ".");
}
