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

export function estimatePacketTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3.8);
}

const CONSTRAINT_RE =
  /\b(?:never|always|must(?:\s+not)?|do not|don't|under no circumstances|required|forbidden|mandatory|keep .+ intact|preserve)\b/i;

const DECISION_RE =
  /\b(?:we decided|decided to|going with|let's use|architecture:|decision:|hypothesis:|root cause:|switched to|resolved by)\b/i;

const FILE_PATH_RE =
  /(?:^|[\s"'`(])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}|[A-Za-z0-9_-]+\.(?:ts|tsx|js|mjs|cjs|rs|py|go|json|toml|yaml|yml|md|sql))(?=$|[\s"'`),.:;])/g;

const VERIFIER_CMD_RE =
  /\b((?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|verify|check|lint)[^\n;`"|]*|npx\s+tsc[^\n;`"|]*|tsc\s+--noEmit[^\n;`"|]*|cargo\s+(?:test|check)[^\n;`"|]*|pytest[^\n;`"|]*|go\s+test[^\n;`"|]*|make\s+check[^\n;`"|]*|node\s+scripts\/[A-Za-z0-9_.-]+[^\n;`"|]*)/gi;

function cleanLine(s: string, maxChars = 240): string {
  const squashed = s.replace(/\s+/g, " ").trim();
  return squashed.length > maxChars ? `${squashed.slice(0, maxChars - 3)}...` : squashed;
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
  const constraints: string[] = [...(input.pinnedConstraints ?? []).map((c) => cleanLine(c, 220))];
  const decisions: string[] = [];
  const workspaceFacts: string[] = [];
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
      const cmd = cleanLine(m[1] ?? "", 140);
      if (cmd) verifiers.push(cmd);
    }

    const sentences = text
      .split(/\n+|(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 8 && s.length <= 360);

    if (msg.role === "user") {
      userTurns.push(cleanLine(text, 260));
      for (const s of sentences) {
        if (CONSTRAINT_RE.test(s)) constraints.push(cleanLine(s, 220));
        if (DECISION_RE.test(s)) decisions.push(cleanLine(s, 220));
      }
    } else if (msg.role === "assistant") {
      for (const s of sentences) {
        if (DECISION_RE.test(s)) decisions.push(cleanLine(s, 220));
      }
    } else if (msg.role === "tool") {
      for (const s of sentences.slice(0, 6)) {
        if (/\b(?:passed|failed|exit code|error TS\d+|listening on|schema version)\b/i.test(s)) {
          workspaceFacts.push(cleanLine(s, 200));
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
    cleanLine(input.objective ?? "", 260) ||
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
      steps: (input.dagSteps ?? []).map((s) => cleanLine(s, 180)).slice(0, 12),
    },
    verified_workspace_facts: dedupeKeepLatest(workspaceFacts, 12),
    decisions_and_hypotheses: dedupeKeepLatest(decisions, 10),
    recent_steers: dedupeKeepLatest(userTurns.slice(-5), 5),
    active_taint_set: dedupeKeepLatest(input.taintTags ?? [], 10),
    verifier_commands: dedupedVerifiers,
    touched_files: dedupedFiles,
  };

  const budget = Math.min(MAX_WORKING_PACKET_TOKENS, Math.max(400, input.maxTokens ?? MAX_WORKING_PACKET_TOKENS));
  while (estimatePacketTokens(renderWorkingMemoryPacket(packet)) > budget) {
    if (packet.decisions_and_hypotheses.length > 3) {
      packet = { ...packet, decisions_and_hypotheses: packet.decisions_and_hypotheses.slice(1) };
    } else if (packet.verified_workspace_facts.length > 3) {
      packet = { ...packet, verified_workspace_facts: packet.verified_workspace_facts.slice(0, -1) };
    } else if (packet.recent_steers.length > 2) {
      packet = { ...packet, recent_steers: packet.recent_steers.slice(1) };
    } else if (packet.pinned_constraints.length > 6) {
      packet = { ...packet, pinned_constraints: packet.pinned_constraints.slice(1) };
    } else {
      break;
    }
  }

  return packet;
}

export function renderWorkingMemoryPacket(packet: WorkingMemoryPacket): string {
  const lines: string[] = [
    `<working-memory-packet version="${packet.version}" session="${packet.sessionId}" reason="${packet.reason}">`,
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
