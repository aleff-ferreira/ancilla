import type { ToolCall, ToolSpec } from "./brain.js";
import { phoneticSimilarity } from "./grounding.js";
import type { ToolResult } from "./host.js";
import { collapseSpelledLetters } from "./normalize.js";
import { sayable } from "./prompt.js";

/**
 * The call's read-only view of the harness: which threads run, which wait on the user, what was said in one, how much of
 * the plan is used. The server implements `HarnessReader`; nothing here can start, change or approve anything, and what is
 * returned is short plain lines (titles and project names, never folders, ids of files or credentials).
 */

export type ThreadState = "running" | "waiting" | "idle";

export interface HarnessThread {
  id: string;
  title: string;
  /** The project's name (the last part of its folder), never its path. */
  project: string;
  state: ThreadState;
  /** Epoch milliseconds of the last activity. */
  activityAt: number;
  /** Model currently assigned to this thread, when known. */
  modelId?: string | null;
  /** Provider running this thread (e.g. "api", "muse", "codex", "claude", "gemini"). */
  providerId?: string | null;
  /** True when this thread is currently open/focused in the user's UI. */
  isFocused?: boolean;
  /** Active turn ID when a turn is currently running. */
  activeTurnId?: string | null;
  /** Epoch milliseconds when the currently running turn started. */
  turnStartedAt?: number | null;
  /** Count of pending approvals on this thread. */
  pendingApprovals?: number;
  /** Count of pending user input questions on this thread. */
  pendingInputs?: number;
  /** Terminal status of the most recent completed turn (e.g. "completed", "failed", "cancelled"). */
  lastTerminal?: string | null;
  /** Last recorded turn error message, when the latest turn failed. */
  lastError?: string | null;
  /** Short live summary of what an active turn is currently executing (tool calls, reasoning). */
  liveSummary?: string | null;
  /** Linked assistant background task ID if this thread belongs to a background task. */
  linkedTaskId?: string | null;
}

export interface HarnessUsage {
  tier: string;
  windowPercent: number | null;
  weeklyPercent: number | null;
  /** Epoch milliseconds the weekly meter resets, when known. */
  weeklyResetsAt: number | null;
}

export interface HarnessMessage {
  role: "user" | "assistant";
  text: string;
}

export interface HarnessToolCallSnapshot {
  tool: string;
  status: "inProgress" | "completed" | "failed" | "cancelled";
  command?: string | null;
  outputSnippet?: string | null;
  exitCode?: number | null;
}

export interface HarnessThreadDetail {
  thread: HarnessThread;
  messages: HarnessMessage[];
  inProgressText?: string | null;
  latestReasoning?: string | null;
  completedToolCount?: number;
  failedToolCount?: number;
  recentTools?: HarnessToolCallSnapshot[];
  pendingPrompts?: string[];
  orchestratorRuns?: HarnessOrchestratorRunSummary[];
  source?: "live" | "persisted";
  observedAt?: number;
}

export interface HarnessOrchestratorRunSummary {
  id: string;
  project: string;
  prompt: string;
  status: string;
  wave: number;
  maxWaves: number;
  failure: string | null;
  updatedAt: number;
}

export interface HarnessReader {
  /** Threads, most recently active first (archived ones left out). */
  threads(): HarnessThread[];
  /** The last `count` messages of a thread, oldest first. */
  messages(threadId: string, count: number): Promise<HarnessMessage[]>;
  /** Rich live + persisted inspection of a thread (messages, active tool calls, reasoning, approvals, errors). */
  inspectThread?(threadId: string, count: number): Promise<HarnessThreadDetail | null>;
  /** Currently focused thread ID in the user's active UI window, when known. */
  focusedThreadId?(): string | null;
  /** The plan meter last seen, without asking anyone (for the digest); null when none. */
  cachedUsage(): HarnessUsage | null;
  /** The plan meter, read fresh; null when none has been read. */
  usage(): Promise<HarnessUsage | null>;
  /** Project names with their thread counts. */
  projects(): { name: string; threads: number }[];
  /** The project selected for this conversation, by name. */
  currentProject(): string | null;
  /** Optional summary of active or recently completed/failed orchestrator runs. */
  orchestratorRuns?(): HarnessOrchestratorRunSummary[];
}

const QUERY_NOISE_WORDS = new Set([
  "project",
  "projects",
  "projeto",
  "projetos",
  "proyecto",
  "proyectos",
  "thread",
  "threads",
  "trail",
  "trails",
  "tread",
  "treads",
  "conversa",
  "conversas",
  "hilo",
  "hilos",
  "task",
  "tasks",
  "tarefa",
  "tarefas",
  "tarea",
  "tareas",
  "folder",
  "pasta",
  "carpeta",
  "repo",
  "repository",
  "the",
  "of",
  "in",
  "for",
  "on",
  "at",
  "called",
  "named",
  "do",
  "da",
  "de",
  "no",
  "na",
  "del",
  "en",
  "chamado",
  "chamada",
  "llamado",
  "llamada",
]);

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  const prev = new Uint16Array(b.length + 1);
  const curr = new Uint16Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    prev.set(curr);
  }
  return prev[b.length]!;
}

function tokenizeName(raw: string, stripNoise: boolean): string[] {
  const normalized = raw
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
  const tokens = normalized.split(/[^a-z0-9]+/).filter(Boolean);
  if (!stripNoise) return tokens;
  const filtered = tokens.filter((t) => !QUERY_NOISE_WORDS.has(t));
  return filtered.length > 0 ? filtered : tokens;
}

function editDistanceAtMostOne(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
      continue;
    }
    edits += 1;
    if (edits > 1) return false;
    if (a.length > b.length) i += 1;
    else if (b.length > a.length) j += 1;
    else {
      i += 1;
      j += 1;
    }
  }
  if (i < a.length || j < b.length) edits += 1;
  return edits <= 1;
}

function tokenSimilarity(cand: string, q: string): number {
  if (cand === q) return 1;
  const shorter = cand.length <= q.length ? cand : q;
  const longer = cand.length <= q.length ? q : cand;
  if (shorter.length >= 4 && longer.startsWith(shorter)) {
    return 0.88;
  }
  if (shorter.length >= 4 && editDistanceAtMostOne(cand, q)) {
    return 0.82;
  }
  if (shorter.length >= 4) {
    const ratio = 1 - levenshteinDistance(cand, q) / longer.length;
    if (ratio >= 0.75) return Number((ratio * 0.92).toFixed(4));
  }
  if (shorter.length >= 4) {
    const phon = phoneticSimilarity(cand, q);
    if (phon >= 0.72) return Number((phon * 0.9).toFixed(4));
  }
  if (shorter.length >= 5 && longer.includes(shorter)) {
    return 0.72;
  }
  return 0;
}

/**
 * Scores how well `candidate` (e.g. `"amazonia_river"`) matches spoken/typed `query` (e.g. `"Amazon River"`,
 * `"trail of Amazonia River"`, `"R O S A L V A"`, `"Hosova"` -> `"Rosalva"`), returning a number in `[0, 1]`.
 */
export function scoreNameMatch(candidate: string, query: string): number {
  const expandedQuery = collapseSpelledLetters(query);
  const candClean = candidate.trim().toLowerCase();
  const queryClean = expandedQuery.trim().toLowerCase();
  if (!candClean || !queryClean) return 0;
  if (candClean === queryClean) return 1;

  const candTokens = tokenizeName(candidate, false);
  const queryTokens = tokenizeName(expandedQuery, true);
  if (candTokens.length === 0 || queryTokens.length === 0) return 0;
  if (candTokens.join(" ") === queryTokens.join(" ")) return 0.99;

  let matchedSum = 0;
  for (const qt of queryTokens) {
    let best = 0;
    for (const ct of candTokens) {
      const sim = tokenSimilarity(ct, qt);
      if (sim > best) best = sim;
    }
    matchedSum += best;
  }
  const queryCoverage = matchedSum / queryTokens.length;
  let score = 0;
  if (queryCoverage >= 0.6) {
    const candCoverage = Math.min(1, matchedSum / candTokens.length);
    score = Number((queryCoverage * 0.78 + candCoverage * 0.22).toFixed(4));
  }
  const wholePhon = phoneticSimilarity(candTokens.join(""), queryTokens.join(""));
  if (wholePhon >= 0.74) {
    score = Math.max(score, Number((wholePhon * 0.88).toFixed(4)));
  }
  return score;
}

export function resolveByFuzzyName<T>(items: readonly T[], getName: (item: T) => string, query: string, minScore = 0.65): T | null {
  const q = collapseSpelledLetters(query).trim();
  if (!q || items.length === 0) return null;
  const lower = q.toLowerCase();
  const exact = items.find((item) => getName(item).trim().toLowerCase() === lower);
  if (exact) return exact;

  const scored = items
    .map((item) => ({ item, score: scoreNameMatch(getName(item), q) }))
    .filter((entry) => entry.score >= minScore)
    .sort((a, b) => b.score - a.score);
  if (scored.length === 0) return null;
  if (scored.length > 1 && scored[0]!.score - scored[1]!.score < 0.08) return null;
  return scored[0]!.item;
}

export const HARNESS_TOOLS: readonly ToolSpec[] = [
  { name: "harness_overview", description: "One-call summary of Ancilla now: the project, what is running, what waits on the user, tasks, plan usage.", parameters: { type: "object", properties: {} } },
  {
    name: "list_threads",
    description: "Recent threads with id, title, project, state, OPEN focus tag, model, and live activity summary.",
    parameters: { type: "object", properties: { filter: { type: "string", enum: ["all", "active", "running", "waiting"] }, project: { type: "string" }, limit: { type: "number" } } },
  },
  {
    name: "read_thread",
    description: "Inspect a thread's live state (tools, reasoning, approvals, errors, messages). Pass \"current\", id, title, or model.",
    parameters: { type: "object", properties: { thread: { type: "string" }, project: { type: "string" }, count: { type: "number" } }, required: ["thread"] },
  },
  { name: "usage", description: "How much of the plan's five-hour and weekly limits is used.", parameters: { type: "object", properties: {} } },
  {
    name: "list_projects",
    description: "List or search all known Ancilla projects with their thread counts.",
    parameters: { type: "object", properties: { query: { type: "string" }, limit: { type: "number" } } },
  },
];

export const HARNESS_TOOL_NAMES: ReadonlySet<string> = new Set(HARNESS_TOOLS.map((t) => t.name));

export interface HarnessToolDeps {
  reader: HarnessReader;
  /** Tasks the user has running and tasks waiting on them. */
  taskCounts: () => { active: number; waiting: number };
  now?: () => number;
}

function args(call: ToolCall): Record<string, unknown> {
  try {
    const raw = JSON.parse(call.arguments === "" ? "{}" : call.arguments) as unknown;
    return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function count(value: unknown, fallback: number, max: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(max, Math.max(1, n));
}

/** "3 min ago", "2 h ago", "4 d ago". */
export function ago(then: number, now: number): string {
  const s = Math.max(0, Math.round((now - then) / 1000));
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

export type ThreadResolution =
  | {
      kind: "resolved";
      thread: HarnessThread;
      matchedBy: "focused" | "id" | "sole-running" | "latest" | "model" | "title" | "fuzzy";
      alternates?: HarnessThread[];
    }
  | { kind: "ambiguous"; reason: string; candidates: HarnessThread[] }
  | { kind: "not_found"; reason: string; running: HarnessThread[]; focused: HarnessThread | null };

const DEICTIC_ONLY_RE =
  /^(?:(?:the\s+)?(?:this|current|open|focused|active)\s+(?:thread|tread|chat|conversation|session|one)|this|current|open|focused|here|it|that\s+one|(?:a\s+|o\s+)?(?:esta|essa|esse|este|ese)\s+(?:thread|tread|conversa|sessao|hilo|chat|sesion)|hilo\s+actual|conversa\s+atual)$/i;

const RUNNING_ONLY_RE = /^(?:(?:the\s+)?(?:currently\s+)?(?:running|ongoing|working|active)(?:\s+(?:thread|tread|one))?|rodando|corriendo|en\s+curso)$/i;

const HAS_DEICTIC_RE = /\b(?:this|current|open|focused|here|esta|essa|esse|este|ese|atual|actual)\b/i;
const HAS_RUNNING_HINT_RE = /\b(?:running|working|ongoing|active|doing|progress|thinking|currently|rodando|corriendo|fazendo|haciendo)\b/i;
const WANTS_OTHER_RE = /\b(?:other|another|outr[ao]|otr[ao])\b/i;

const REF_FILLER_WORDS = new Set([
  "the", "a", "an", "this", "that", "current", "currently", "open", "focused", "active", "running", "working", "ongoing",
  "other", "another", "outro", "outra", "otro", "otra",
  "thread", "threads", "tread", "treads", "chat", "conversation", "session", "one", "using", "with", "on", "in", "at", "for", "of", "to", "from",
  "model", "modelo", "provider", "called", "named", "about", "doing", "going", "happening", "saying", "happened", "status", "progress",
  "update", "updates", "news", "latest", "state", "situation", "summary", "you", "we", "up",
  "right", "now", "still", "yet", "waiting", "done", "finish", "finished", "complete", "completed",
  "stuck", "hung", "frozen", "stalled", "blocked", "fail", "failed", "failing", "idle", "stopped",
  "approval", "input", "permission",
  "please", "what", "whats", "how", "hows", "thats", "its", "is", "are", "was", "were", "has", "have", "had", "been", "did", "does", "do",
  "isnt", "hasnt", "havent", "didnt", "doesnt", "wasnt", "werent",
  "if", "whether", "already",
  "check", "inspect", "read", "tell", "me", "my", "our",
  "essa", "esta", "esse", "este", "atual", "conversa", "sessao", "usando", "com", "do", "da", "de", "no", "na",
  "acontecendo", "terminou", "acabou", "travou", "falhou",
  "hilo", "actual", "sesion", "con", "del", "el", "la", "en",
  "pasando", "termino", "acabo", "fallo",
]);

function stripRefFillers(raw: string): string {
  const tokens = collapseSpelledLetters(raw)
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .split(/[^a-z0-9._:/-]+/)
    .filter(Boolean);
  return tokens.filter((t) => !REF_FILLER_WORDS.has(t)).join(" ").trim();
}

function matchProjectFromThreads(threads: readonly HarnessThread[], candidate: string): string | null {
  const q = candidate.trim();
  if (!q) return null;
  const projectNames = [...new Set(threads.map((t) => t.project).filter(Boolean))];
  const qLow = q.toLowerCase();
  const exact = projectNames.find((name) => name.toLowerCase() === qLow || name.toLowerCase().replace(/:$/, "") === qLow.replace(/:$/, ""));
  if (exact) return exact;
  let best: { name: string; score: number } | null = null;
  for (const name of projectNames) {
    const score = scoreNameMatch(name, q);
    if (score >= 0.78 && (!best || score > best.score)) {
      best = { name, score };
    }
  }
  return best?.name ?? null;
}

function extractInlineProject(
  threads: readonly HarnessThread[],
  ref: string,
): { project: string; remainder: string } | null {
  const clauseRe =
    /\b(?:in|from|on|no|na|en)\s+(?:the\s+)?(?:project\s+|folder\s+|projeto\s+|proyecto\s+)?([a-z0-9][a-z0-9._:-]{0,40}(?:\s+[a-z0-9._:-]{1,30})?)(?=\s+(?:thread|tread|chat|session|conversa|hilo|doing|going|working|running|now|right|is|are|was|were)\b|$)/gi;
  let match: RegExpExecArray | null;
  while ((match = clauseRe.exec(ref)) !== null) {
    const rawCandidate = (match[1] ?? "").trim();
    if (!rawCandidate || REF_FILLER_WORDS.has(rawCandidate.toLowerCase())) continue;
    // Try full candidate first, then single first word (e.g. "General doing" -> "General").
    const words = rawCandidate.split(/\s+/);
    const fullProj = matchProjectFromThreads(threads, rawCandidate);
    if (fullProj) {
      const remainder = `${ref.slice(0, match.index)} ${ref.slice(match.index + match[0].length)}`.replace(/\s+/g, " ").trim();
      return { project: fullProj, remainder };
    }
    if (words.length > 1) {
      const firstWord = words[0]!;
      const firstProj = matchProjectFromThreads(threads, firstWord);
      if (firstProj) {
        const consumedLen = match[0].toLowerCase().indexOf(firstWord.toLowerCase()) + firstWord.length;
        const remainder = `${ref.slice(0, match.index)} ${ref.slice(match.index + consumedLen)}`.replace(/\s+/g, " ").trim();
        return { project: firstProj, remainder };
      }
    }
  }
  return null;
}

const MODEL_PHONETIC_STOP_LEAD = new Set([
  "can", "could", "will", "would", "should", "shall", "may", "might", "must",
  "do", "does", "did", "have", "has", "had", "been", "being", "get", "got", "give",
  "take", "make", "need", "want", "put", "set", "run", "ran", "ten", "only", "just",
  "more", "most", "some", "many", "each", "every", "than", "then",
]);

function modelMatchScore(thread: HarnessThread, rawQuery: string, cleanedQuery: string): number {
  const candidates: string[] = [];
  if (thread.modelId && thread.modelId.trim()) {
    const m = thread.modelId.trim();
    candidates.push(m);
    const slash = m.lastIndexOf("/");
    const bare = slash >= 0 ? m.slice(slash + 1) : m;
    if (bare !== m) candidates.push(bare);
    const prefix = /^([a-zA-Z]{3,}[0-9]+(?:\.[0-9]+)?|[a-zA-Z]{4,}[-_][0-9]+(?:\.[0-9]+)?)[-_].+$/.exec(bare);
    if (prefix?.[1]) candidates.push(prefix[1]);
    const alphaFamily = /^([a-zA-Z]{5,})[-_][0-9]/.exec(bare);
    if (alphaFamily?.[1] && !candidates.includes(alphaFamily[1])) candidates.push(alphaFamily[1]);
  }
  if (thread.providerId && thread.providerId.trim() && thread.providerId !== "api") {
    candidates.push(thread.providerId.trim());
  }
  if (candidates.length === 0) return 0;

  const queries = [...new Set([cleanedQuery, rawQuery.trim().toLowerCase()].filter((q) => q.length >= 2))];
  const cleanedTokens = cleanedQuery.split(/\s+/).filter((t) => t.length >= 2);
  let best = 0;
  for (const cand of candidates) {
    const candLow = cand.toLowerCase();
    for (const q of queries) {
      if (candLow === q) return 1;
      if (q.length >= 4 && candLow.includes(q)) best = Math.max(best, 0.94);
      if (candLow.length >= 4 && q.includes(candLow)) best = Math.max(best, 0.92);
      const nameSim = scoreNameMatch(cand, q);
      if (nameSim >= 0.72) best = Math.max(best, nameSim);
      const phon = phoneticSimilarity(cand, q);
      if (phon >= 0.8) best = Math.max(best, Number((phon * 0.96).toFixed(4)));
    }
    // Check 2-word phonetic windows (e.g. "router queen four" -> "queen four" matches "qwen4")
    if (cleanedTokens.length >= 2) {
      for (let i = 0; i + 1 < cleanedTokens.length; i += 1) {
        const w1 = cleanedTokens[i]!;
        if (MODEL_PHONETIC_STOP_LEAD.has(w1)) continue;
        const bigram = `${w1} ${cleanedTokens[i + 1]!}`;
        const phon = phoneticSimilarity(cand, bigram);
        if (phon >= 0.85) {
          best = Math.max(best, Number((phon * 0.92).toFixed(4)));
        }
      }
    }
  }
  return best;
}

/**
 * Deterministic, multi-signal thread reference resolver shared across voice tools and app control.
 * Resolves focused/deictic references, IDs, model/provider constraints, running state, titles, and fuzzy names
 * without silently confusing unrelated threads or guessing across genuine ambiguity.
 */
export function resolveThreadReference(
  threads: readonly HarnessThread[],
  rawRef: string,
  opts: { focusedThreadId?: string | null; project?: string | null; preferRunning?: boolean } = {},
): ThreadResolution {
  const allRunning = threads.filter((t) => t.state === "running");
  const allFocused =
    (opts.focusedThreadId ? threads.find((t) => t.id === opts.focusedThreadId) : null) ??
    threads.find((t) => t.isFocused === true) ??
    null;

  const rawInitialRef = collapseSpelledLetters(rawRef).trim();
  const initialLower = rawInitialRef.toLowerCase();

  // Exact full-ID lookup always wins even if a project hint was omitted/noisy.
  if (initialLower.length >= 8) {
    const exactId = threads.find((t) => t.id.toLowerCase() === initialLower);
    if (exactId) return { kind: "resolved", thread: exactId, matchedBy: "id" };
  }

  let ref = rawInitialRef;
  let rawProj = (opts.project ?? "").trim();
  if (rawProj === "" && ref !== "") {
    const inlineProj = extractInlineProject(threads, ref);
    if (inlineProj) {
      rawProj = inlineProj.project;
      ref = inlineProj.remainder;
    }
  }
  const lower = ref.toLowerCase();

  let scoped: readonly HarnessThread[] = threads;
  if (rawProj !== "") {
    const projLow = rawProj.toLowerCase();
    const projBare = projLow.replace(/:$/, "");
    const filtered = threads.filter((t) => {
      const tp = t.project.toLowerCase();
      return (
        tp === projLow ||
        tp.replace(/:$/, "") === projBare ||
        (projLow.length >= 2 && tp.includes(projLow)) ||
        scoreNameMatch(t.project, rawProj) >= 0.65
      );
    });
    if (filtered.length === 0) {
      return {
        kind: "not_found",
        reason: `No threads found in project "${rawProj}".`,
        running: allRunning,
        focused: allFocused,
      };
    }
    scoped = filtered;
  }

  const scopedRunning = scoped.filter((t) => t.state === "running");
  const scopedFocused =
    (opts.focusedThreadId ? scoped.find((t) => t.id === opts.focusedThreadId) : null) ??
    scoped.find((t) => t.isFocused === true) ??
    null;

  const hasDeictic = HAS_DEICTIC_RE.test(rawInitialRef);
  const hasRunningHint = opts.preferRunning === true || HAS_RUNNING_HINT_RE.test(rawInitialRef);
  const wantsOther = WANTS_OTHER_RE.test(rawInitialRef);
  const cleaned = stripRefFillers(ref);

  const resolveDeictic = (allowEmptyLatest: boolean): ThreadResolution => {
    if (scopedFocused) {
      return { kind: "resolved", thread: scopedFocused, matchedBy: "focused" };
    }
    if (scopedRunning.length === 1) {
      return { kind: "resolved", thread: scopedRunning[0]!, matchedBy: "sole-running" };
    }
    if (scopedRunning.length > 1) {
      return {
        kind: "ambiguous",
        reason: "More than one thread is currently running and no single thread is focused. Specify which thread by id, title, or project.",
        candidates: scopedRunning.slice(0, 6),
      };
    }
    if (allowEmptyLatest) {
      const newest = scoped[0];
      if (!newest) return { kind: "not_found", reason: "There are no threads.", running: allRunning, focused: allFocused };
      return { kind: "resolved", thread: newest, matchedBy: "latest" };
    }
    if (scoped.length === 1) {
      return { kind: "resolved", thread: scoped[0]!, matchedBy: "latest" };
    }
    if (scoped.length > 1) {
      return {
        kind: "ambiguous",
        reason: rawProj
          ? `More than one thread exists in project "${rawProj}". Specify which thread by id or title.`
          : "No thread is currently open or running. Specify which thread you mean.",
        candidates: scoped.slice(0, 6),
      };
    }
    return { kind: "not_found", reason: "There are no threads.", running: allRunning, focused: allFocused };
  };

  // 1. Explicit "latest" / "last"
  if (
    lower === "latest" ||
    lower === "last" ||
    /^(?:the\s+)?(?:latest|last|newest|most\s+recent)\s+(?:thread|tread|chat|session|conversation)$/.test(lower)
  ) {
    const newest = scoped[0];
    if (!newest) {
      return { kind: "not_found", reason: "There are no threads.", running: allRunning, focused: allFocused };
    }
    return { kind: "resolved", thread: newest, matchedBy: "latest" };
  }

  // 2. Empty or explicit deictic ("this thread", "the current thread", "the open thread", "this thread right now")
  if (lower === "" || DEICTIC_ONLY_RE.test(lower) || (cleaned === "" && hasDeictic && !wantsOther)) {
    return resolveDeictic(lower === "" && rawProj === "");
  }

  // 3. Explicit "running" / "ongoing" or filler-only running ref ("the running thread")
  if (RUNNING_ONLY_RE.test(lower) || (cleaned === "" && hasRunningHint && !wantsOther)) {
    if (scopedRunning.length === 1) {
      return { kind: "resolved", thread: scopedRunning[0]!, matchedBy: "sole-running" };
    }
    if (scopedRunning.length > 1) {
      return {
        kind: "ambiguous",
        reason: "More than one thread is currently running. Specify which one by id, title, model, or project.",
        candidates: scopedRunning.slice(0, 6),
      };
    }
    return {
      kind: "not_found",
      reason: "No thread is currently running.",
      running: [],
      focused: scopedFocused ?? allFocused,
    };
  }

  // 3b. Pure "other thread" with no other qualifiers
  if (cleaned === "" && wantsOther) {
    const others = scopedFocused ? scoped.filter((t) => t.id !== scopedFocused.id) : [...scoped];
    const otherRunning = others.filter((t) => t.state === "running");
    if (otherRunning.length === 1) return { kind: "resolved", thread: otherRunning[0]!, matchedBy: "sole-running" };
    if (others.length === 1) return { kind: "resolved", thread: others[0]!, matchedBy: "latest" };
    if (others.length > 1) {
      return {
        kind: "ambiguous",
        reason: "More than one other thread exists. Specify which thread by id, title, model, or project.",
        candidates: (otherRunning.length > 1 ? otherRunning : others).slice(0, 6),
      };
    }
    return { kind: "not_found", reason: "There is no other thread.", running: allRunning, focused: allFocused };
  }

  // 4. ID prefix match
  const byId = scoped.filter((t) => t.id.toLowerCase().startsWith(lower));
  if (byId.length === 1) return { kind: "resolved", thread: byId[0]!, matchedBy: "id" };
  if (byId.length > 1) {
    return {
      kind: "ambiguous",
      reason: "More than one thread fits that id prefix. Use a longer id from list_threads.",
      candidates: byId.slice(0, 6),
    };
  }

  const disambiguateGroup = (
    rawGroup: HarnessThread[],
    matchedBy: "model" | "title" | "fuzzy",
    ambiguousLabel: string,
  ): ThreadResolution => {
    let group = rawGroup;
    if (wantsOther && scopedFocused && group.length > 1 && group.some((t) => t.id === scopedFocused.id)) {
      const withoutFocused = group.filter((t) => t.id !== scopedFocused.id);
      if (withoutFocused.length > 0) group = withoutFocused;
    }
    if (group.length === 1) {
      return { kind: "resolved", thread: group[0]!, matchedBy };
    }
    if (!wantsOther && scopedFocused && group.some((t) => t.id === scopedFocused.id) && (hasDeictic || scopedFocused.state === "running")) {
      return {
        kind: "resolved",
        thread: scopedFocused,
        matchedBy,
        alternates: group.filter((t) => t.id !== scopedFocused.id).slice(0, 4),
      };
    }
    const runningInGroup = group.filter((t) => t.state === "running");
    if (runningInGroup.length === 1 && (hasRunningHint || hasDeictic || matchedBy === "model")) {
      return {
        kind: "resolved",
        thread: runningInGroup[0]!,
        matchedBy,
        alternates: group.filter((t) => t.id !== runningInGroup[0]!.id).slice(0, 4),
      };
    }
    if (!wantsOther && scopedFocused && group.some((t) => t.id === scopedFocused.id) && matchedBy === "model") {
      return {
        kind: "resolved",
        thread: scopedFocused,
        matchedBy,
        alternates: group.filter((t) => t.id !== scopedFocused.id).slice(0, 4),
      };
    }
    return {
      kind: "ambiguous",
      reason: ambiguousLabel,
      candidates: group.slice(0, 6),
    };
  };

  // 5. Substring title match (direct needle first, then filler-stripped needle)
  const directTitle = scoped.filter((t) => t.title.toLowerCase().includes(lower));
  if (directTitle.length > 0) {
    return disambiguateGroup(directTitle, "title", "More than one thread fits that. Use an id from list_threads.");
  }

  // 6. Model / provider match (e.g. "qwen4", "this thread using qwen4", "Queen four", "medgemma", "router thread using qwen4")
  const modelScored = scoped
    .map((thread) => ({ thread, score: modelMatchScore(thread, ref, cleaned) }))
    .filter((entry) => entry.score >= 0.74)
    .sort((a, b) => b.score - a.score || (b.thread.state === "running" ? 1 : 0) - (a.thread.state === "running" ? 1 : 0) || b.thread.activityAt - a.thread.activityAt);
  if (modelScored.length > 0) {
    const topScore = modelScored[0]!.score;
    const topMatches = modelScored.filter((e) => topScore - e.score < 0.08).map((e) => e.thread);
    // When multiple threads share the matched model, narrow them using any remaining title/project tokens
    // (e.g. "the router thread using qwen4" narrows across multiple qwen4 threads to the router thread).
    if (topMatches.length > 1 && cleaned) {
      const cleanedTokens = cleaned.split(/\s+/).filter((tok) => tok.length >= 2);
      const modelTokenIndices = new Set<number>();
      for (let i = 0; i < cleanedTokens.length; i += 1) {
        const tok = cleanedTokens[i]!;
        if (topMatches.some((t) => modelMatchScore(t, tok, tok) >= 0.74)) {
          modelTokenIndices.add(i);
        }
      }
      for (let i = 0; i + 1 < cleanedTokens.length; i += 1) {
        if (modelTokenIndices.has(i) || modelTokenIndices.has(i + 1)) continue;
        const tok = cleanedTokens[i]!;
        if (MODEL_PHONETIC_STOP_LEAD.has(tok)) continue;
        const bigram = `${tok} ${cleanedTokens[i + 1]!}`;
        if (topMatches.some((t) => modelMatchScore(t, bigram, bigram) >= 0.74)) {
          modelTokenIndices.add(i);
          modelTokenIndices.add(i + 1);
        }
      }
      const extraTokens = cleanedTokens.filter((tok, idx) => !modelTokenIndices.has(idx) && !REF_FILLER_WORDS.has(tok));
      if (extraTokens.length > 0) {
        const extraNeedle = extraTokens.join(" ");
        const exactSub = topMatches.filter((t) => {
          const hay = `${t.title} ${t.project}`.toLowerCase();
          return extraTokens.every((tok) => hay.includes(tok));
        });
        if (exactSub.length > 0 && exactSub.length < topMatches.length) {
          return disambiguateGroup(
            exactSub,
            "title",
            `More than one thread matches "${rawRef}". Use an id from list_threads.`,
          );
        }
        const fuzzySub = topMatches
          .map((t) => ({
            t,
            score: Math.max(scoreNameMatch(t.title, extraNeedle), scoreNameMatch(`${t.project} ${t.title}`, extraNeedle)),
          }))
          .filter((e) => e.score >= 0.65)
          .sort((a, b) => b.score - a.score);
        if (fuzzySub.length > 0) {
          const best = fuzzySub[0]!.score;
          const narrowed = fuzzySub.filter((e) => best - e.score < 0.1).map((e) => e.t);
          if (narrowed.length > 0 && narrowed.length < topMatches.length) {
            return disambiguateGroup(
              narrowed,
              "fuzzy",
              `More than one thread matches "${rawRef}". Use an id from list_threads.`,
            );
          }
        }
      }
    }
    return disambiguateGroup(
      topMatches,
      "model",
      `More than one thread matches model "${rawRef}". Use an id from list_threads.`,
    );
  }

  // 7. Cleaned title substring match (handles "the GL.iNet router thread", "the other router thread")
  if (cleaned.length >= 3 && cleaned !== lower) {
    const cleanedTitle = scoped.filter((t) => t.title.toLowerCase().includes(cleaned));
    if (cleanedTitle.length > 0) {
      return disambiguateGroup(cleanedTitle, "title", "More than one thread fits that. Use an id from list_threads.");
    }
  }

  // 7b. Pure project reference when no title/model matched (e.g. "General" or "C:")
  if (rawProj === "" && cleaned.length >= 1) {
    const exactProj = matchProjectFromThreads(scoped, cleaned);
    if (exactProj) {
      const projThreads = scoped.filter((t) => t.project === exactProj);
      if (projThreads.length === 1) {
        return { kind: "resolved", thread: projThreads[0]!, matchedBy: "fuzzy" };
      }
      const projRunning = projThreads.filter((t) => t.state === "running");
      if (projRunning.length === 1) {
        return { kind: "resolved", thread: projRunning[0]!, matchedBy: "sole-running", alternates: projThreads.filter((t) => t.id !== projRunning[0]!.id).slice(0, 4) };
      }
      if (projThreads.length > 1) {
        return {
          kind: "ambiguous",
          reason: `More than one thread exists in project "${exactProj}". Specify which thread by id or title.`,
          candidates: projThreads.slice(0, 6),
        };
      }
    }
  }

  // 8. Fuzzy match over title, project+title, and model+title
  const fuzzyQuery = cleaned.length >= 2 ? cleaned : ref;
  const scored = scoped
    .map((thread) => ({
      thread,
      score: Math.max(
        scoreNameMatch(thread.title, fuzzyQuery),
        scoreNameMatch(`${thread.project} ${thread.title}`, fuzzyQuery),
        thread.modelId ? scoreNameMatch(`${thread.modelId} ${thread.title}`, fuzzyQuery) : 0,
      ),
    }))
    .filter((entry) => entry.score >= 0.65)
    .sort((a, b) => b.score - a.score);
  if (scored.length === 1) return { kind: "resolved", thread: scored[0]!.thread, matchedBy: "fuzzy" };
  if (scored.length > 1) {
    if (scored[0]!.score - scored[1]!.score >= 0.1) return { kind: "resolved", thread: scored[0]!.thread, matchedBy: "fuzzy" };
    const tied = scored.filter((e) => scored[0]!.score - e.score < 0.1).map((e) => e.thread);
    return disambiguateGroup(tied, "fuzzy", "More than one thread fits that. Use an id from list_threads.");
  }

  return {
    kind: "not_found",
    reason: "No thread fits that.",
    running: scopedRunning,
    focused: scopedFocused ?? allFocused,
  };
}

export function formatThreadListLine(t: HarnessThread, now: number): string {
  const hasMeta = Boolean(t.modelId || t.providerId || t.isFocused || t.liveSummary);
  if (!hasMeta) {
    return `${t.id.slice(0, 8)} | ${sayable(t.title, 70)} | ${t.project} | ${t.state} | ${ago(t.activityAt, now)}`;
  }
  const tags: string[] = [];
  if (t.isFocused) tags.push("OPEN");
  if (t.providerId || t.modelId) {
    tags.push(t.providerId && t.modelId ? `${t.providerId}:${t.modelId}` : (t.modelId ?? t.providerId ?? ""));
  }
  const suffix = tags.length > 0 ? ` | ${tags.join(" · ")}` : "";
  const live = t.liveSummary ? ` | ${sayable(t.liveSummary, 90)}` : "";
  return `${t.id.slice(0, 8)} | ${sayable(t.title, 65)} | ${t.project} | ${t.state} | ${ago(t.activityAt, now)}${suffix}${live}`;
}

export function formatDurationCompact(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return remS > 0 ? `${m}m ${remS}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h ${remM}m` : `${h}h`;
}

export function formatThreadDetail(
  detail: HarnessThreadDetail,
  now: number,
  alternates?: readonly HarnessThread[],
): string {
  const t = detail.thread;
  const metaParts: string[] = [`id=${t.id.slice(0, 8)}`, `project=${t.project}`, `state=${t.state}`];
  if (t.providerId) metaParts.push(`provider=${t.providerId}`);
  if (t.modelId) metaParts.push(`model=${t.modelId}`);
  if (t.isFocused) metaParts.push("open on screen");
  if (t.state === "running" && t.turnStartedAt) {
    metaParts.push(`running for ${formatDurationCompact(now - t.turnStartedAt)}`);
  }
  const lines: string[] = [`Thread "${sayable(t.title, 80)}" (${metaParts.join(", ")})`];

  if (t.lastTerminal === "failed" && t.lastError) {
    lines.push(`Last turn failed: ${sayable(t.lastError, 260)}`);
  }
  if (detail.pendingPrompts && detail.pendingPrompts.length > 0) {
    lines.push(`Waiting on user (${detail.pendingPrompts.length}): ${detail.pendingPrompts.slice(0, 3).map((p) => sayable(p, 160)).join("; ")}`);
  }
  const totalTools = (detail.completedToolCount ?? 0) + (detail.recentTools?.filter((tc) => tc.status === "inProgress").length ?? 0);
  if (totalTools > 0 || (detail.recentTools && detail.recentTools.length > 0)) {
    const doneCount = detail.completedToolCount ?? 0;
    const failCount = detail.failedToolCount ?? 0;
    const inFlight = detail.recentTools?.filter((tc) => tc.status === "inProgress") ?? [];
    const header = [
      `${doneCount} tool call${doneCount === 1 ? "" : "s"} completed`,
      ...(failCount > 0 ? [`${failCount} failed`] : []),
      ...(inFlight.length > 0 ? [`${inFlight.length} running now`] : []),
    ].join(", ");
    lines.push(`Activity: ${header}.`);
    for (const tc of (detail.recentTools ?? []).slice(-5)) {
      const cmd = tc.command ? `: ${sayable(tc.command, 140)}` : "";
      const out = tc.outputSnippet ? ` -> ${sayable(tc.outputSnippet, 140)}` : "";
      const exitStr = typeof tc.exitCode === "number" ? ` (exit ${tc.exitCode})` : "";
      lines.push(`- [${tc.status}] ${tc.tool}${cmd}${exitStr}${out}`);
    }
  }
  if (detail.latestReasoning && detail.latestReasoning.trim() !== "") {
    lines.push(`Latest thinking: ${sayable(detail.latestReasoning, 320)}`);
  }
  if (detail.inProgressText && detail.inProgressText.trim() !== "") {
    lines.push(`Reply in progress: ${sayable(detail.inProgressText, 400)}`);
  }
  if (detail.messages.length > 0) {
    lines.push("Recent messages:");
    for (const m of detail.messages) {
      lines.push(`${m.role === "user" ? "User" : "Assistant"}: ${sayable(m.text, 500)}`);
    }
    if (t.state === "running" && !detail.inProgressText && detail.messages[detail.messages.length - 1]?.role === "user") {
      lines.push("(No final assistant reply yet — turn is still running.)");
    }
  } else if (!detail.latestReasoning && !detail.inProgressText && !(detail.recentTools && detail.recentTools.length > 0)) {
    lines.push("(no messages or execution activity recorded yet)");
  }
  if (detail.orchestratorRuns && detail.orchestratorRuns.length > 0) {
    lines.push(`Orchestrator runs (${detail.orchestratorRuns.length}):`);
    for (const r of detail.orchestratorRuns.slice(-3)) {
      lines.push(`- ${r.id.slice(0, 8)} [${r.status} W${r.wave}/${r.maxWaves}] "${sayable(r.prompt, 90)}"${r.failure ? ` — ${sayable(r.failure, 120)}` : ""}`);
    }
  }
  if (alternates && alternates.length > 0) {
    lines.push(
      `Other matching thread${alternates.length === 1 ? "" : "s"}: ${alternates
        .map((a) => `${a.id.slice(0, 8)} "${sayable(a.title, 45)}" (${a.project}, ${a.state}${a.modelId ? `, ${a.modelId}` : ""})`)
        .join("; ")}`,
    );
  }
  const sourceLabel = detail.source === "live" ? "live thread state" : "persisted thread history";
  lines.push(`[Source: ${sourceLabel}${detail.observedAt ? ` · updated ${ago(detail.observedAt, now)}` : ""}]`);
  return lines.join("\n");
}

function threadLine(t: HarnessThread, now: number): string {
  return formatThreadListLine(t, now);
}

function usageLine(u: HarnessUsage, now: number): string {
  const parts: string[] = [];
  if (u.windowPercent !== null) parts.push(`${Math.round(u.windowPercent)}% of the five-hour limit`);
  if (u.weeklyPercent !== null) parts.push(`${Math.round(u.weeklyPercent)}% of the weekly limit${u.weeklyResetsAt !== null ? `, resets in ${Math.max(1, Math.round((u.weeklyResetsAt - now) / 3_600_000))} h` : ""}`);
  return parts.length === 0 ? "No plan usage has been read yet." : `Plan ${u.tier}: ${parts.join("; ")}.`;
}

/**
 * The compact "Right now" block for a call's context: running threads, what waits on the user, usage only when high.
 * Null when there is nothing worth saying, so a quiet harness adds nothing to the prompt.
 */
export function ambientDigest(reader: HarnessReader, taskCounts: { active: number; waiting: number }, now: number): string | null {
  const usage = reader.cachedUsage();
  const threads = reader.threads();
  const lines: string[] = [];
  const focusedId = reader.focusedThreadId?.() ?? null;
  const focused = (focusedId ? threads.find((t) => t.id === focusedId) : null) ?? threads.find((t) => t.isFocused === true) ?? null;
  if (focused) {
    const meta = [focused.id.slice(0, 8), focused.project, focused.state, ...(focused.modelId ? [focused.modelId] : [])].join(", ");
    lines.push(
      `Open thread: "${sayable(focused.title, 50)}" (${meta})${focused.liveSummary ? ` — ${sayable(focused.liveSummary, 85)}` : ""}.`,
    );
  }
  const running = threads.filter((t) => t.state === "running");
  const waiting = threads.filter((t) => t.state === "waiting");
  const shortThreadTag = (t: HarnessThread): string =>
    t.modelId ? `${sayable(t.title, 44)} [${t.modelId}, ${t.project}]` : sayable(t.title, 50);
  if (running.length > 0) lines.push(`Running now: ${running.slice(0, 3).map(shortThreadTag).join("; ")}${running.length > 3 ? ` and ${running.length - 3} more` : ""}.`);
  if (waiting.length > 0) lines.push(`Waiting on the user: ${waiting.slice(0, 3).map(shortThreadTag).join("; ")}${waiting.length > 3 ? ` and ${waiting.length - 3} more` : ""}.`);
  if (taskCounts.waiting > 0) lines.push(`${taskCounts.waiting} background task${taskCounts.waiting === 1 ? "" : "s"} wait${taskCounts.waiting === 1 ? "s" : ""} on the user.`);
  const orchRuns = reader.orchestratorRuns?.() ?? [];
  const activeOrch = orchRuns.filter((r) => r.status === "running" || r.status === "queued");
  const recentFailedOrch = orchRuns.filter(
    (r) => (r.status === "failed" || r.status === "partial") && now - r.updatedAt <= 10 * 60_000,
  );
  if (activeOrch.length > 0 && lines.length < 5) {
    lines.push(
      `Orchestrator running: ${activeOrch.slice(0, 2).map((r) => `${r.project} (W${r.wave}/${r.maxWaves}: ${sayable(r.prompt, 45)})`).join("; ")}.`,
    );
  }
  if (recentFailedOrch.length > 0 && lines.length < 5) {
    const f = recentFailedOrch[0]!;
    lines.push(
      `Recent orchestrator ${f.status} in ${f.project}: "${sayable(f.prompt, 45)}"${f.failure ? ` (${sayable(f.failure, 70)})` : ""}.`,
    );
  }
  if (usage && ((usage.weeklyPercent ?? 0) >= 80 || (usage.windowPercent ?? 0) >= 80) && lines.length < 5) lines.push(usageLine(usage, now));
  return lines.length === 0 ? null : `Right now in Ancilla:\n${lines.join("\n")}`;
}

export class HarnessTools {
  constructor(private readonly deps: HarnessToolDeps) {}

  specs(): ToolSpec[] {
    return [...HARNESS_TOOLS];
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private resolveWithInfo(ref: string, project?: string): { thread: HarnessThread; alternates?: HarnessThread[] } {
    const threads = this.deps.reader.threads();
    const res = resolveThreadReference(threads, ref, {
      focusedThreadId: this.deps.reader.focusedThreadId?.() ?? null,
      project: project ?? null,
    });
    if (res.kind === "resolved") {
      return { thread: res.thread, ...(res.alternates ? { alternates: res.alternates } : {}) };
    }
    const now = this.now();
    if (res.kind === "ambiguous") {
      const list = res.candidates.map((c) => `- ${formatThreadListLine(c, now)}`).join("\n");
      throw new Error(`${res.reason}\n${list}`);
    }
    const hints: string[] = [];
    if (res.focused) hints.push(`Open thread: ${formatThreadListLine(res.focused, now)}`);
    if (res.running.length > 0) {
      hints.push(`Running threads:\n${res.running.slice(0, 4).map((r) => `- ${formatThreadListLine(r, now)}`).join("\n")}`);
    }
    throw new Error(hints.length > 0 ? `${res.reason}\n${hints.join("\n")}` : res.reason);
  }

  async run(call: ToolCall): Promise<ToolResult> {
    const a = args(call);
    const { reader } = this.deps;
    const now = this.now();
    try {
      switch (call.name) {
        case "harness_overview": {
          const threads = reader.threads();
          const running = threads.filter((t) => t.state === "running");
          const waiting = threads.filter((t) => t.state === "waiting");
          const tasks = this.deps.taskCounts();
          const usage = await reader.usage().catch(() => null);
          const focusedId = reader.focusedThreadId?.() ?? null;
          const focused = (focusedId ? threads.find((t) => t.id === focusedId) : null) ?? threads.find((t) => t.isFocused === true) ?? null;
          const lines = [
            `Project: ${reader.currentProject() ?? "none yet"}.`,
            ...(focused
              ? [`Open thread: "${sayable(focused.title, 60)}" (${focused.id.slice(0, 8)}, ${focused.project}, ${focused.state}${focused.modelId ? `, ${focused.modelId}` : ""}).`]
              : []),
            running.length === 0 ? "Nothing is running." : `Running (${running.length}): ${running.slice(0, 5).map((t) => sayable(t.title, 60)).join("; ")}.`,
            waiting.length === 0 ? "Nothing waits on the user." : `Waiting on the user (${waiting.length}): ${waiting.slice(0, 5).map((t) => sayable(t.title, 60)).join("; ")}.`,
            `Tasks: ${tasks.active} active, ${tasks.waiting} waiting on the user.`,
            usage ? usageLine(usage, now) : "No plan usage has been read yet.",
          ];
          return { ok: true, text: lines.join("\n") };
        }
        case "list_threads": {
          const rawFilter = typeof a["filter"] === "string" ? a["filter"].trim().toLowerCase() : "";
          const filter =
            rawFilter === "running" || rawFilter === "ongoing" || rawFilter === "working"
              ? "running"
              : rawFilter === "waiting"
                ? "waiting"
                : rawFilter === "active"
                  ? "active"
                  : "all";
          const rawProject = typeof a["project"] === "string" ? a["project"].trim() : "";
          const project = rawProject.toLowerCase();
          const limit = count(a["limit"], 8, 20);
          const found = reader
            .threads()
            .filter(
              (t) =>
                (filter === "all" || (filter === "active" ? t.state === "running" || t.state === "waiting" : t.state === filter)) &&
                (project === "" || t.project.toLowerCase().includes(project) || scoreNameMatch(t.project, rawProject) >= 0.65),
            )
            .slice(0, limit);
          return { ok: true, text: found.length === 0 ? "No threads fit that." : found.map((t) => threadLine(t, now)).join("\n") };
        }
        case "read_thread": {
          const { thread, alternates } = this.resolveWithInfo(
            typeof a["thread"] === "string" ? a["thread"] : "",
            typeof a["project"] === "string" ? a["project"] : undefined,
          );
          const msgLimit = count(a["count"], 6, 10);
          if (reader.inspectThread) {
            const detail = await reader.inspectThread(thread.id, msgLimit);
            if (detail) {
              return { ok: true, text: formatThreadDetail(detail, now, alternates) };
            }
          }
          const messages = await reader.messages(thread.id, msgLimit);
          if (messages.length === 0) return { ok: true, text: `${sayable(thread.title, 70)}: nothing has been said in it yet.` };
          return { ok: true, text: `${sayable(thread.title, 70)} (${thread.state})\n${messages.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${sayable(m.text, 500)}`).join("\n")}` };
        }
        case "usage": {
          const usage = await reader.usage();
          return { ok: true, text: usage ? usageLine(usage, now) : "No plan usage has been read yet." };
        }
        case "list_projects": {
          const projects = reader.projects();
          if (projects.length === 0) return { ok: true, text: "No projects yet." };
          const rawQuery = typeof a["query"] === "string" ? collapseSpelledLetters(a["query"]).trim() : "";
          const limit = count(a["limit"], 20, 100);
          if (rawQuery !== "") {
            const qLower = rawQuery.toLowerCase();
            const scored = projects
              .map((p) => {
                const lower = p.name.toLowerCase();
                let score = scoreNameMatch(p.name, rawQuery);
                if (lower === qLower) score = 1;
                else if (lower.includes(qLower)) score = Math.max(score, 0.9);
                return { p, score };
              })
              .filter((e) => e.score >= 0.55)
              .sort((x, y) => y.score - x.score || y.p.threads - x.p.threads);
            if (scored.length === 0) {
              return { ok: true, text: `No project matched "${rawQuery}" across ${projects.length} projects.` };
            }
            return {
              ok: true,
              text: scored
                .slice(0, limit)
                .map(({ p }) => `${p.name}: ${p.threads} thread${p.threads === 1 ? "" : "s"}`)
                .join("\n"),
            };
          }
          const body = projects
            .slice(0, limit)
            .map((p) => `${p.name}: ${p.threads} thread${p.threads === 1 ? "" : "s"}`)
            .join("\n");
          const suffix =
            projects.length > limit
              ? `\n(${projects.length - limit} more projects; pass query to search all ${projects.length} projects.)`
              : "";
          return { ok: true, text: `${body}${suffix}` };
        }
        default:
          return { ok: false, text: `There is no tool called ${call.name}.` };
      }
    } catch (error) {
      return { ok: false, text: error instanceof Error ? error.message : `That did not work: ${String(error)}` };
    }
  }
}
