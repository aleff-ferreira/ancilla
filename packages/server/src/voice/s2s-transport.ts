import { CapabilityGuard, type MutatingSinkKind } from "../security/capabilityGuard.js";
import type { ToolCall, ToolSpec } from "./brain.js";
import type { ToolResult } from "./host.js";

/**
 * Optional Speech-to-Speech (`S2sVoiceTransport`) Adapter (OpenAI Realtime / Gemini Live compatible).
 *
 * Strictly enforces `CaMeL` / `WriteGate` invariants: read-only tools (`recall`, `list_tasks`, `task_status`)
 * execute directly, whereas ANY mutating tool call (`propose_change`, `use_connector`, `browse` action, etc.)
 * emitted by an S2S model is gated through `CapabilityGuard` + `requestHumanApproval` before execution.
 */

export interface S2sTransportOptions {
  provider: "openai-realtime" | "gemini-live";
  model: string;
  tools: readonly ToolSpec[];
  runTool: (call: ToolCall) => Promise<ToolResult>;
  requestHumanApproval?: (req: {
    call: ToolCall;
    approvalHash: string;
    reason: string;
  }) => Promise<boolean>;
}

const READ_ONLY_VOICE_TOOLS = new Set(["recall", "list_tasks", "task_status"]);

function parseJsonSafe(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}") as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export class S2sVoiceTransport {
  private readonly guard = new CapabilityGuard();
  private active = false;

  constructor(private readonly opts: S2sTransportOptions) {}

  get isConnected(): boolean {
    return this.active;
  }

  connect(): void {
    this.active = true;
  }

  close(): void {
    this.active = false;
  }

  /**
   * Dispatches a tool call emitted by the Speech-to-Speech stream, enforcing SHA-256 `WriteGate` / human
   * approval on every non-read-only tool call.
   */
  async handleToolCall(call: ToolCall, taintTags: readonly string[] = []): Promise<ToolResult> {
    if (READ_ONLY_VOICE_TOOLS.has(call.name) && taintTags.length === 0) {
      return this.opts.runTool(call);
    }

    const args = parseJsonSafe(call.arguments);
    const sink: MutatingSinkKind =
      call.name === "use_connector"
        ? "connector_write"
        : call.name === "browse"
          ? "browser_act"
          : "file_write";
    const decision = this.guard.evaluateSink({
      sink,
      target: call.name,
      args,
      taintTags: taintTags.length > 0 ? taintTags : ["external:s2s_audio"],
      yoloEnabled: false,
    });

    if (decision.requiresHumanApproval) {
      if (!this.opts.requestHumanApproval) {
        return {
          ok: false,
          text: `Action "${call.name}" requires explicit confirmation on screen (fingerprint ${decision.approvalHash.slice(0, 12)}).`,
        };
      }
      const allowed = await this.opts.requestHumanApproval({
        call,
        approvalHash: decision.approvalHash,
        reason: decision.reason,
      });
      if (!allowed) {
        return { ok: false, text: `The user declined "${call.name}".` };
      }
    }

    return this.opts.runTool(call);
  }
}
