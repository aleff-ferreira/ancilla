import type { ProviderAccountRecord } from "@ancilla/daemon";
import type { NewTask, TaskWorker } from "../assistant/tasks.js";
import { isLocalOrPrivateNetworkUrl } from "../companion/fleet.js";

export interface VoiceWorker extends TaskWorker {
  aliases: string[];
  local: boolean;
  automaticFor?: string[];
}

export interface Assignment {
  worker: VoiceWorker;
  goal: string;
  dependsOn: number[];
}

export type AssignmentIntent = { assignments: Assignment[] } | { problem: string };

const normalize = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const compact = (value: string): string => normalize(value).replaceAll(" ", "");

export function voiceWorkers(
  accounts: readonly ProviderAccountRecord[],
  sessions: readonly Pick<TaskWorker, "providerId" | "accountId" | "modelId">[] = [],
  preferences: Readonly<Record<string, string>> = {},
): VoiceWorker[] {
  const configured: VoiceWorker[] = accounts.flatMap((account) => {
    const models = [...new Set([account.defaultModelId, ...account.customModels].filter((id): id is string => Boolean(id)))];
    const local = account.providerId === "api" && (account.id === "api-mesh-local" || isLocalOrPrivateNetworkUrl(account.apiBaseUrl));
    return (models.length ? models : account.providerId !== "api" ? [null] : []).map((modelId) => {
      const primary = modelId === account.defaultModelId || models.length === 1;
      const aliases = [modelId ?? "", ...(primary ? [account.name, ...(account.providerId === "api" ? [] : [account.providerId])] : [])];
      if (modelId) aliases.push(`${modelId} on ${account.name}`);
      if (modelId === "ancilla-inkling") aliases.push("Inkling", "Inkling Mini", "Inkling 2 Mini", "Inkling Two Mini", "thinkingmachines/Inkling-2-Mini");
      if (modelId === "ancilla-qwen38-nariq-25") aliases.push("Nari", "Nari Q", "Nari queue", "NariQ 27B", "Qwen Nari", "Qwen three point eight", "Qwen3.8-27B-NariQ", "Qwen3.8-27B-NariQ-GGUF", "nari-labs/Qwen3.8-27B-NariQ-GGUF");
      return { providerId: account.providerId, accountId: account.id, modelId,
        label: primary ? account.name : modelId ?? account.name, aliases: aliases.filter(Boolean), local };
    });
  });
  for (const { providerId, accountId, modelId } of sessions) {
    if (!modelId || configured.some((w) => w.providerId === providerId && w.accountId === accountId && w.modelId === modelId)) continue;
    const account = accounts.find((a) => a.id === accountId && a.providerId === providerId);
    if (providerId === "api" && !account) continue;
    const local = !!account && configured.some((w) => w.accountId === account.id && w.local);
    configured.push({ providerId, accountId, modelId, label: modelId, aliases: [modelId], local });
  }
  for (const worker of configured) {
    if (worker.modelId && /(?:^|[^a-z0-9])qwen(?:\d|\b)/i.test(worker.modelId)) worker.aliases.push("Qwen");
    worker.automaticFor = Object.keys(preferences).filter((category) => worker.local && preferences[category] === worker.modelId);
  }
  return configured;
}

export function workerCategory(goal: string): "code" | "documents" | "tools" | null {
  if (/\b(?:function|code|implementation|bug|unit tests?|pull request|patch)\b/i.test(goal)) return "code";
  if (/\b(?:document|minutes|report|source|records?|citations?|paper|notes)\b/i.test(goal)) return "documents";
  if (/\b(?:look up|lookup|tool|ledger|fetch)\b/i.test(goal)) return "tools";
  return null;
}

export function automaticTaskWorker(goal: string, workers: readonly VoiceWorker[]): VoiceWorker | undefined {
  const category = workerCategory(goal);
  const preferred = category ? workers.filter(worker => worker.local && worker.automaticFor?.includes(category)) : [];
  return preferred.length === 1 ? preferred[0] : workers.find(worker => worker.local && worker.modelId === "ancilla-inkling");
}

export function resolveWorker(name: string, workers: readonly VoiceWorker[]): VoiceWorker | string {
  const key = compact(name.replace(/^(?:the\s+)?(?:model\s+)/i, ""));
  const matches = workers.filter((worker) => worker.aliases.some((alias) => compact(alias) === key));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) return `Which ${name} did you mean? I found ${matches.map((w) => w.modelId ?? w.label).join(" and ")}.`;
  return `I don't have a configured worker named ${name}.`;
}

function clause(text: string, workers: readonly VoiceWorker[]): { name: string; goal: string } | null {
  // App controls operate the current screen. Their tool and button names are not worker names.
  if (/^use\s+(?:(?:the|your)\s+)?(?:control[_ ]app\b|(?:call|app)\s+controls?\b|(?:end call|hang up)\s+button\b)/i.test(text)) return null;
  const front = /^(?:ask|tell|use|have|instruct|get)\s+(.{1,90}?)\s+(?:to\s+)(.+)$/i.exec(text);
  if (front) return { name: front[1]!, goal: front[2]! };
  const addressed = /^(.{1,60}?)\s+to\s+(.+)$/i.exec(text);
  if (addressed && workers.some((w) => w.aliases.some((alias) => compact(alias) === compact(addressed[1]!)))) {
    return { name: addressed[1]!, goal: addressed[2]! };
  }
  const imperative = /^(?:assign|delegate|send|give)\s+(?:this|the|a|my)\s+(?:task|request|job|work)\s+to\s+(.{1,90}?)(?:\s*[:,]\s*|\s+to\s+)(.+)$/i.exec(text);
  if (imperative) return { name: imperative[1]!, goal: imperative[2]! };
  const trailing = /^(?:assign|delegate|send|give)\s+(.+?)\s+to\s+(.{1,90})$/i.exec(text);
  if (trailing && !/^(?:this|the|a|my) (?:task|request|job|work)$/i.test(trailing[1]!)) return { name: trailing[2]!, goal: trailing[1]! };
  const have = /^(?:have|let|ask|use|assign (?:this |the )?task to)\s+(.+)$/i.exec(text);
  if (have) {
    const tail = have[1]!;
    const names = workers.flatMap((w) => w.aliases).sort((a, b) => b.length - a.length);
    const name = names.find((a) => tail.toLowerCase().startsWith(a.toLowerCase() + " "));
    if (name) return { name, goal: tail.slice(name.length).trim() };
  }
  return null;
}

export function assignmentIntent(utterance: string, workers: readonly VoiceWorker[], source: "voice" | "text" = "text"): AssignmentIntent | null {
  // An exact configured name takes precedence over a spelling from the English recognizer.
  if (source === "voice" && /\bnariku\b/i.test(utterance) && !workers.some(w => w.aliases.some(alias => compact(alias) === "nariku"))) {
    workers = workers.map(w => w.local && w.modelId === "ancilla-qwen38-nariq-25" ? { ...w, aliases: [...w.aliases, "Nariku"] } : w);
  }
  let text = utterance.trim().replace(/^(?:(?:hey\s+)?ancilla[,\s]+)?(?:(?:can|could|would|will)\s+you\s+)?(?:please?\s+)?/i, "").replace(/[.!?]+$/, "");
  const background = /^(?:start|create|queue|run)\s+(?:a\s+)?(?:new\s+)?background\s+(?:task|job)\s+(to|for)\s+(.+)$/is.exec(text);
  if (background) {
    text = background[2]!.trim();
    if (background[1]!.toLowerCase() === "for") {
      if (!/^.{1,90}?\s+to\s+\S/is.test(text)) return null;
      text = "ask " + text;
    } else {
      const suffix = /^(.+?)\s+(?:with|using)\s+(?:the\s+)?(model\s+)?([^.!?]{1,90})$/is.exec(text);
      if (suffix && (suffix[2] || workers.some(w => w.aliases.some(alias => compact(alias) === compact(suffix[3]!))))) {
        text = "ask " + suffix[3] + " to " + suffix[1];
      }
    }
  }
  const correction = /[,;.!]?\s+(?:actually|I mean|instead)[,\s]+(?:use|ask|have)\s+(.+)$/i.exec(text);
  if (correction) {
    const previous = clause(text.slice(0, correction.index), workers);
    if (previous) {
      const explicit = correction[1]!.trim();
      const corrected = typeof resolveWorker(explicit, workers) === "string" ? clause("ask " + explicit, workers) : null;
      const replacement = corrected?.name ?? correction[1]!;
      text = "ask " + replacement + " to " + (corrected?.goal ?? previous.goal);
    }
  }
  const parts = text.split(/\s*[,;.]?\s+(?:and\s+)?then\s+(?=(?:ask|have|tell|use|assign|delegate)\s)/i);
  const assignments: Assignment[] = [];
  let previous: number[] = [];
  for (const part of parts) {
    const request = clause(part, workers);
    if (!request) {
      if (background && parts.length === 1) {
        const worker = automaticTaskWorker(part, workers);
        if (worker) return { assignments: [{ worker, goal: part.trim(), dependsOn: [] }] };
      }
      return parts.length > 1 && assignments.length ? { problem: "Which worker should handle the next step?" } : null;
    }
    if (/^(?:me|you|them|him|her|someone|the user)$/i.test(request.name)) return null;
    const current: number[] = [];
    for (const name of request.name.split(/\s+and\s+/i)) {
      const worker = resolveWorker(name.trim(), workers);
      if (typeof worker === "string") return { problem: worker };
      current.push(assignments.length);
      assignments.push({ worker, goal: request.goal.trim(), dependsOn: [...previous] });
    }
    previous = current;
  }
  return assignments.length ? { assignments } : null;
}

export function requestsProjectWrite(goal: string): boolean {
  return /\b(?:edit|patch|modify|update|rename|delete|remove|overwrite|save|commit|install|implement|fix)\b/i.test(goal)
    || /\b(?:write|create|add|change)\b[^.!?]{0,55}\b(?:file|code|document|function|test|folder|directory|project|repository|repo|script|component)\b/i.test(goal);
}

export function taskTarget(worker: VoiceWorker): TaskWorker {
  return { providerId: worker.providerId, accountId: worker.accountId, modelId: worker.modelId, label: worker.label };
}

export function assignTaskSteps(spec: NewTask, assignments: readonly Assignment[], requestKey?: string): void {
  if (!assignments.length) return;
  if (requestKey) spec.voiceRequestKey = requestKey;
  spec.steps = assignments.map(({ goal, worker, dependsOn }) => ({
    title: goal.slice(0, 120), prompt: goal, effect: spec.allowWrites && requestsProjectWrite(goal) ? "write" : "read",
    verifier: null, worker: taskTarget(worker), dependsOn,
  }));
}
