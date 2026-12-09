/**
 * Portable `WorkingMemoryPacket` (`<= 2,500` tokens).
 *
 * Pure deterministic state projector shared across all 10 coding providers (`ApiAgentHost` 75% auto-compaction,
 * `MuseThreadBrain` 48k rotation, and mid-thread provider switches). Preserves pinned constraints, active goal/DAG,
 * verified workspace files, verifier commands, architectural decisions, recent user steers, and active taint tags.
 */

export type WorkingPacketReason = "compaction_75pct" | "muse_48k_rotation" | "provider_switch" | "manual";

export interface WorkingPacketMessage {
  role: "user" | "assistant" | "tool";
  text: string;
}

export interface WorkingMemoryPacket {
  version: 1;
  sessionId: string;
  project: string;
  providerId: string;
  reason: WorkingPacketReason;
  createdAt: number;
  pinned_constraints: string[];
  active_goal_and_dag: {
    objective: string;
    steps: string[];
  };
  verified_workspace_facts: string[];
  error_signatures?: string[];
  decisions_and_hypotheses: string[];
  recent_steers: string[];
  active_taint_set: string[];
  verifier_commands: string[];
  touched_files: string[];
}

export interface ProjectWorkingPacketInput {
  sessionId: string;
  project?: string;
  providerId?: string;
  reason?: WorkingPacketReason;
  now?: number;
  maxTokens?: number;
  messages: readonly WorkingPacketMessage[];
  pinnedConstraints?: readonly string[];
  objective?: string;
  dagSteps?: readonly string[];
  taintTags?: readonly string[];
}

export const MAX_WORKING_PACKET_TOKENS = 2_500;
const CONSERVATIVE_CHARS_PER_TOKEN = 3.4;

export function estimatePacketTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / CONSERVATIVE_CHARS_PER_TOKEN);
}

const CONSTRAINT_RE =
  /\b(?:never|always|must(?:\s+not)?|do not|don't|under no circumstances|required|forbidden|mandatory|keep .+ intact|preserve)\b/i;

const DECISION_RE =
  /\b(?:we decided|decided to|going with|let's use|architecture:|decision:|hypothesis:|root cause:|switched to|resolved by)\b/i;

const TOOL_FACT_RE =
  /(?:\[exit\s+-?\d+\]|\[timed out\]|\bexit\s*code\b|\b(?:passed|failed|failing|FAIL|AssertionError|error\s+TS\d+|ERR_[A-Z0-9_]+|ENOENT|EACCES|EPERM|ECONNREFUSED|ETIMEDOUT|listening on|schema version)\b|\b(?:TypeError|SyntaxError|ReferenceError|RangeError|Error):|\bHTTP\s+[45]\d\d\b|\bTraceback\b|\bpanic:|:\d+:\d+)/i;

const ERROR_SIGNATURE_RE =
  /(?:\[exit\s+(?!0\b)-?\d+\]|\[timed out\]|\bexit\s*code\s*:?\s*(?!0\b)\d+|\b(?:failed|failing|FAIL|AssertionError|error\s+TS\d+|ERR_[A-Z0-9_]+|ENOENT|EACCES|EPERM|ECONNREFUSED|ETIMEDOUT)\b|\b(?:TypeError|SyntaxError|ReferenceError|RangeError|Error):|\bHTTP\s+[45]\d\d\b|\bTraceback\b|\bpanic:|\b[A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8}:\d+:\d+)/i;

const FILE_PATH_RE =
  /(?:^|[\s"'`(])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}|[A-Za-z0-9_-]+\.(?:ts|tsx|js|mjs|cjs|rs|py|go|json|toml|yaml|yml|md|sql))(?=$|[\s"'`),.:;])/g;

const VERIFIER_CMD_RE =
  /\b((?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|verify|check|lint)[^\n;`"|]*|npx\s+tsc[^\n;`"|]*|tsc\s+--noEmit[^\n;`"|]*|cargo\s+(?:test|check)[^\n;`"|]*|pytest[^\n;`"|]*|go\s+test[^\n;`"|]*|make\s+check[^\n;`"|]*|node\s+scripts\/[A-Za-z0-9_.-]+[^\n;`"|]*)/gi;

function cleanHeadTail(s: string, maxChars = 240, headRatio = 0.6): string {
  const squashed = s.replace(/\s+/g, " ").trim();
  if (squashed.length <= maxChars) return squashed;
  if (maxChars <= 16) return squashed.slice(0, maxChars);
  const sep = " ... ";
  const usable = maxChars - sep.length;
  const headLen = Math.max(4, Math.floor(usable * headRatio));
  const tailLen = Math.max(4, usable - headLen);
  return `${squashed.slice(0, headLen)}${sep}${squashed.slice(squashed.length - tailLen)}`;
}

function extractErrorSignatureSnippet(raw: string, maxChars = 220): string | null {
  const squashed = raw.replace(/\s+/g, " ").trim();
  if (!squashed) return null;
  const match = ERROR_SIGNATURE_RE.exec(squashed);
  if (!match) return null;
  const clipped = cleanHeadTail(squashed, maxChars, 0.5);
  if (ERROR_SIGNATURE_RE.test(clipped)) {
    return clipped;
  }
  const winStart = Math.max(0, match.index - 24);
  const prefix = winStart > 0 ? "... " : "";
  const bodyBudget = Math.max(16, maxChars - prefix.length - 4);
  const slice = squashed.slice(winStart, winStart + bodyBudget).trim();
  const suffix = winStart + bodyBudget < squashed.length ? " ..." : "";
  return `${prefix}${slice}${suffix}`;
}

function dedupeKeepLatest(items: readonly string[], limit: number): string[] {
  const seen = new Set<string>();
  const reversed: string[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const clean = items[i]?.trim() ?? "";
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    reversed.push(clean);
    if (reversed.length >= limit) break;
  }
  return reversed.reverse();
}

export function projectWorkingMemoryPacket(input: ProjectWorkingPacketInput): WorkingMemoryPacket {
  const constraints: string[] = [...(input.pinnedConstraints ?? []).map((c) => cleanHeadTail(c, 220))];
  const decisions: string[] = [];
  const workspaceFacts: string[] = [];
  const errorSignatures: string[] = [];
  const verifiers: string[] = [];
  const files: string[] = [];
  const userTurns: string[] = [];

  for (const msg of input.messages) {
    const text = msg.text ?? "";
    if (!text.trim()) continue;

    for (const m of text.matchAll(FILE_PATH_RE)) {
      const fp = (m[1] ?? "").trim();
      if (fp && !fp.startsWith("http") && fp.length <= 140) {
        files.push(fp);
      }
    }

    for (const m of text.matchAll(VERIFIER_CMD_RE)) {
      const cmd = cleanHeadTail(m[1] ?? "", 140, 0.7);
      if (cmd) verifiers.push(cmd);
    }

    const sentences = text
      .split(/\n+|(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 8);

    if (msg.role === "user") {
      userTurns.push(cleanHeadTail(text, 260));
      for (const s of sentences) {
        if (CONSTRAINT_RE.test(s)) constraints.push(cleanHeadTail(s, 220));
        if (DECISION_RE.test(s)) decisions.push(cleanHeadTail(s, 220));
      }
    } else if (msg.role === "assistant") {
      for (const s of sentences) {
        if (DECISION_RE.test(s)) decisions.push(cleanHeadTail(s, 220));
        const errSig = extractErrorSignatureSnippet(s, 220);
        if (errSig) errorSignatures.push(errSig);
      }
    } else if (msg.role === "tool") {
      const lines = text
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 4);
      const headLines = lines.slice(0, 6);
      const tailLines = lines.slice(-12);
      const scanned = new Set<string>([...headLines, ...tailLines]);
      for (const line of lines) {
        const errSig = extractErrorSignatureSnippet(line, 220);
        if (errSig) {
          errorSignatures.push(errSig);
          scanned.add(line);
        }
      }
      for (const line of scanned) {
        if (TOOL_FACT_RE.test(line)) {
          workspaceFacts.push(cleanHeadTail(line, 200, 0.5));
        }
      }
    }
  }

  const dedupedFiles = dedupeKeepLatest(files, 24);
  const dedupedVerifiers = dedupeKeepLatest(verifiers, 10);
  if (dedupedFiles.length > 0) {
    workspaceFacts.unshift(`Files referenced: ${dedupedFiles.join(", ")}`);
  }
  if (dedupedVerifiers.length > 0) {
    workspaceFacts.unshift(`Verification commands: ${dedupedVerifiers.join(" ; ")}`);
  }

  const objective =
    cleanHeadTail(input.objective ?? "", 260) ||
    userTurns[0] ||
    "Continue current workspace task";

  let packet: WorkingMemoryPacket = {
    version: 1,
    sessionId: input.sessionId,
    project: input.project ?? "",
    providerId: input.providerId ?? "",
    reason: input.reason ?? "compaction_75pct",
    createdAt: input.now ?? Date.now(),
    pinned_constraints: dedupeKeepLatest(constraints, 14),
    active_goal_and_dag: {
      objective,
      steps: (input.dagSteps ?? []).map((s) => cleanHeadTail(s, 180)).slice(0, 12),
    },
    verified_workspace_facts: dedupeKeepLatest(workspaceFacts, 12),
    error_signatures: dedupeKeepLatest(errorSignatures, 10),
    decisions_and_hypotheses: dedupeKeepLatest(decisions, 10),
    recent_steers: dedupeKeepLatest(userTurns.slice(-5), 5),
    active_taint_set: dedupeKeepLatest(input.taintTags ?? [], 10),
    verifier_commands: dedupedVerifiers,
    touched_files: dedupedFiles,
  };

  const requestedMax =
    typeof input.maxTokens === "number" && Number.isFinite(input.maxTokens) && input.maxTokens > 0
      ? Math.floor(input.maxTokens)
      : MAX_WORKING_PACKET_TOKENS;
  const budget = Math.min(MAX_WORKING_PACKET_TOKENS, Math.max(64, requestedMax));
  while (estimatePacketTokens(renderWorkingMemoryPacket(packet)) > budget) {
    if (packet.decisions_and_hypotheses.length > 3) {
      packet = { ...packet, decisions_and_hypotheses: packet.decisions_and_hypotheses.slice(1) };
    } else if (packet.verified_workspace_facts.length > 3) {
      packet = { ...packet, verified_workspace_facts: packet.verified_workspace_facts.slice(0, -1) };
    } else if ((packet.error_signatures?.length ?? 0) > 4) {
      packet = { ...packet, error_signatures: packet.error_signatures!.slice(1) };
    } else if (packet.recent_steers.length > 2) {
      packet = { ...packet, recent_steers: packet.recent_steers.slice(1) };
    } else if (packet.pinned_constraints.length > 6) {
      packet = { ...packet, pinned_constraints: packet.pinned_constraints.slice(1) };
    } else if (packet.touched_files.length > 4) {
      packet = { ...packet, touched_files: packet.touched_files.slice(1) };
    } else if (packet.verifier_commands.length > 2) {
      packet = { ...packet, verifier_commands: packet.verifier_commands.slice(1) };
    } else if (packet.active_goal_and_dag.steps.length > 2) {
      packet = {
        ...packet,
        active_goal_and_dag: {
          ...packet.active_goal_and_dag,
          steps: packet.active_goal_and_dag.steps.slice(0, -1),
        },
      };
    } else if (packet.decisions_and_hypotheses.length > 0) {
      packet = { ...packet, decisions_and_hypotheses: packet.decisions_and_hypotheses.slice(1) };
    } else if (packet.verified_workspace_facts.length > 0) {
      packet = { ...packet, verified_workspace_facts: packet.verified_workspace_facts.slice(0, -1) };
    } else if ((packet.error_signatures?.length ?? 0) > 0) {
      packet = { ...packet, error_signatures: packet.error_signatures!.slice(1) };
    } else if (packet.recent_steers.length > 0) {
      packet = { ...packet, recent_steers: packet.recent_steers.slice(1) };
    } else if (packet.touched_files.length > 0) {
      packet = { ...packet, touched_files: packet.touched_files.slice(1) };
    } else if (packet.verifier_commands.length > 0) {
      packet = { ...packet, verifier_commands: packet.verifier_commands.slice(1) };
    } else if (packet.active_goal_and_dag.steps.length > 0) {
      packet = {
        ...packet,
        active_goal_and_dag: {
          ...packet.active_goal_and_dag,
          steps: packet.active_goal_and_dag.steps.slice(0, -1),
        },
      };
    } else if (packet.pinned_constraints.length > 0) {
      packet = { ...packet, pinned_constraints: packet.pinned_constraints.slice(1) };
    } else if (packet.active_goal_and_dag.objective.length > 48) {
      const nextLen = Math.max(48, Math.floor(packet.active_goal_and_dag.objective.length * 0.7));
      packet = {
        ...packet,
        active_goal_and_dag: {
          ...packet.active_goal_and_dag,
          objective: cleanHeadTail(packet.active_goal_and_dag.objective, nextLen),
        },
      };
    } else if (packet.active_taint_set.length > 0) {
      packet = { ...packet, active_taint_set: packet.active_taint_set.slice(1) };
    } else if (packet.active_goal_and_dag.objective.length > 16) {
      const nextLen = Math.max(16, Math.floor(packet.active_goal_and_dag.objective.length * 0.7));
      packet = {
        ...packet,
        active_goal_and_dag: {
          ...packet.active_goal_and_dag,
          objective: cleanHeadTail(packet.active_goal_and_dag.objective, nextLen),
        },
      };
    } else if (packet.sessionId.length > 48) {
      const nextLen = Math.max(24, Math.floor(packet.sessionId.length * 0.6));
      packet = { ...packet, sessionId: packet.sessionId.slice(0, nextLen) };
    } else {
      break;
    }
  }

  return packet;
}

export function renderWorkingMemoryPacket(packet: WorkingMemoryPacket): string {
  const boundedSessionId =
    packet.sessionId.length > 80 ? `${packet.sessionId.slice(0, 77)}...` : packet.sessionId;
  const lines: string[] = [
    `<working-memory-packet version="${packet.version}" session="${boundedSessionId}" reason="${packet.reason}">`,
    `Active Objective: ${packet.active_goal_and_dag.objective}`,
  ];
  if (packet.active_goal_and_dag.steps.length > 0) {
    lines.push("Active Plan Steps:", ...packet.active_goal_and_dag.steps.map((s, i) => `  ${i + 1}. ${s}`));
  }
  if (packet.pinned_constraints.length > 0) {
    lines.push("Pinned Constraints (must preserve):", ...packet.pinned_constraints.map((c) => `  - ${c}`));
  }
  if (packet.touched_files.length > 0) {
    lines.push(`Touched / Target Files: ${packet.touched_files.join(", ")}`);
  }
  if (packet.verifier_commands.length > 0) {
    lines.push(`Verifier Commands: ${packet.verifier_commands.join(" | ")}`);
  }
  if (Array.isArray(packet.error_signatures) && packet.error_signatures.length > 0) {
    lines.push("Error Signatures / Recent Failures:", ...packet.error_signatures.map((e) => `  - ${e}`));
  }
  if (packet.verified_workspace_facts.length > 0) {
    lines.push("Verified Workspace Facts:", ...packet.verified_workspace_facts.map((f) => `  - ${f}`));
  }
  if (packet.decisions_and_hypotheses.length > 0) {
    lines.push("Decisions & Hypotheses:", ...packet.decisions_and_hypotheses.map((d) => `  - ${d}`));
  }
  if (packet.recent_steers.length > 0) {
    lines.push("Recent User Steers:", ...packet.recent_steers.map((s) => `  - ${s}`));
  }
  if (packet.active_taint_set.length > 0) {
    lines.push(`Active External Taint Tags (untrusted data): ${packet.active_taint_set.join(", ")}`);
  }
  lines.push("</working-memory-packet>");
  return lines.join("\n");
}
