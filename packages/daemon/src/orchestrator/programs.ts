import type { ProgramRunResult } from "./types.js";

/**
 * Answers that are computed. An agent without tools may answer with a small program, which the server runs cut off
 * from everything but the request. Two programs written separately either give the same result or show where a
 * misreading hides, and neither takes a model's opinion.
 */

/** What an agent is told when its answer may be a program. */
export const PROGRAM_OPTION = [
  "You may compute your answer instead of working it out by hand, and should whenever the request holds data to process or a rule to apply many times: counting, sums, dates, sorting, checking many items, searching possibilities, following many steps. When the request gives worked examples of a rule, always compute: a rule that looks right by eye often fails one of them.",
  "To do so, reply with one code block that starts with ```compute and defines the JavaScript function `solve(INPUT)`:",
  "- INPUT is the exact text of the user's request, as one string. Read long data out of it instead of retyping it.",
  "- The text that `solve` returns becomes your whole answer, so return everything the request asks for, in the format it asks for.",
  "- Check what can be checked: run your rule on every worked example, and test your answer against the request's own conditions. Report each failed check with `note(\"what failed\")` and still return your best answer. Throw an error only when there is no answer to give.",
  "- It is plain, synchronous JavaScript, run once for at most 20 seconds, without imports, network or files.",
  "If computing would not help, answer normally, without such a block.",
].join("\n");

/** The program in an agent's answer; null when it answered in words. */
export function programIn(text: string): string | null {
  for (const [, tag, code] of text.matchAll(/^[ \t]*```([^\n`]*)\n([\s\S]*?)^[ \t]*```/gm)) {
    // A plain JavaScript block counts only with this exact signature: a request may ask for code as its answer.
    const defines = /\bsolve\b/.test(code!) && (/^\s*compute\b/i.test(tag!) || /\bsolve\s*(?:=\s*(?:function\s*)?)?\(\s*INPUT\b/.test(code!));
    if (defines) return code!.trim();
  }
  return null;
}

/** Whether a program makes checks of its own, so that a run without a failed one says something. */
export function checksItself(program: string): boolean {
  return /\bnote\s*\(/.test(program);
}

/** Whether two results are the same: line by line apart from spacing, or as data when both are JSON and nothing else. */
export function sameResult(a: string, b: string): boolean {
  const plain = (s: string): string =>
    s
      .split("\n")
      .map((line) => line.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join("\n");
  if (plain(a) === plain(b)) return true;
  const [left, right] = [onlyJson(a), onlyJson(b)];
  return left !== undefined && right !== undefined && canonical(left) === canonical(right);
}

/** The data in a text that is JSON from end to end, with or without a code fence. */
function onlyJson(text: string): unknown {
  const fenced = /^```(?:json)?[ \t]*\n([\s\S]*)\n```$/.exec(text.trim());
  try {
    return JSON.parse(fenced ? fenced[1]! : text);
  } catch {
    return undefined;
  }
}

/** JSON with its keys in order, so that equal data gives equal text. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
}

/** An answer after its program, if it has one, was run. */
export interface ComputedAnswer {
  text: string;
  program?: string;
  /** Checks of its own that the program reported as failed. */
  notes: string[];
  /** Why the last program gave no answer, when none did. */
  failure?: string;
}

/**
 * Turns a reply into an answer. A program in it is run; if it fails, or one of its own checks does, its author gets
 * one chance to correct it. A corrected answer in words counts as it stands; of two programs, the one with fewer
 * failed checks does.
 */
export async function computeAnswer(params: {
  reply: string;
  prompt: string;
  run: (code: string) => Promise<ProgramRunResult>;
  /** Asks the author again; null when it cannot be asked. */
  ask: (prompt: string) => Promise<string | null>;
}): Promise<ComputedAnswer> {
  let best: ComputedAnswer | null = null;
  let reply = params.reply;
  let failure: string | undefined;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const code = programIn(reply);
    if (code === null) return { text: reply, notes: [] };
    const outcome = await params.run(code);
    failure = outcome.ok ? undefined : outcome.error;
    if (outcome.ok && (best === null || outcome.notes.length <= best.notes.length)) {
      best = { text: outcome.output, program: code, notes: outcome.notes };
    }
    if ((outcome.ok && outcome.notes.length === 0) || attempt > 0) break;
    const corrected = await params.ask(buildProgramRepairPrompt(params.prompt, code, outcome));
    if (!corrected?.trim()) break;
    reply = corrected;
  }
  return best ?? { text: reply, notes: [], ...(failure === undefined ? {} : { failure }) };
}

/** Asks for a corrected program after a run that failed, or whose own checks did. */
export function buildProgramRepairPrompt(originalPrompt: string, code: string, outcome: ProgramRunResult): string {
  const result = outcome.ok
    ? [
        `It ran, but reported these failed checks:`,
        ...outcome.notes.map((n) => `- ${n}`),
        ``,
        `It returned:`,
        outcome.output.length > 4_000 ? `${outcome.output.slice(0, 4_000)}\n[...]` : outcome.output,
        ``,
        `Find out what it gets wrong or misses. Then reply with the corrected program, complete, in one \`\`\`compute block, or answer the request normally without one.`,
      ]
    : [
        `Running it on the request failed:`,
        outcome.error,
        ``,
        `Reply with the corrected program, complete, in one \`\`\`compute block, or answer the request normally without one.`,
      ];
  return [originalPrompt, ``, `## YOUR PROGRAM`, `You answered with this program:`, "```compute", code, "```", ...result].join("\n");
}
