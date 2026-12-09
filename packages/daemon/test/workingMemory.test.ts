import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  estimatePacketTokens,
  projectWorkingMemoryPacket,
  renderWorkingMemoryPacket,
  type WorkingMemoryPacket,
} from "../src/providers/workingMemory.js";

describe("WorkingMemoryPacket projection and budgeting", () => {
  it("estimates tokens conservatively using 3.4 chars per token", () => {
    assert.equal(estimatePacketTokens(""), 0);
    assert.equal(estimatePacketTokens("a".repeat(34)), 10);
    assert.equal(estimatePacketTokens("a".repeat(35)), 11);
  });

  it("preserves both head and tail details on long constraints, decisions, and user steers", () => {
    const longConstraint =
      "Constraint: always preserve " +
      "middle filler detail ".repeat(18) +
      "and keep tail_invariant_token intact.";
    const longDecision =
      "Decision: we decided to route " +
      "intermediate pipeline rationale ".repeat(18) +
      "through tail_router_v2.";
    const longUserTurn =
      "Objective start " +
      "background explanation words ".repeat(18) +
      "final target endpoint_tail_marker.";

    const packet = projectWorkingMemoryPacket({
      sessionId: "sess_head_tail",
      messages: [
        { role: "user", text: longUserTurn },
        { role: "user", text: longConstraint },
        { role: "assistant", text: longDecision },
      ],
    });

    assert.ok(packet.pinned_constraints.some((c) => c.includes("Constraint: always") && c.includes("tail_invariant_token")));
    assert.ok(packet.decisions_and_hypotheses.some((d) => d.includes("Decision: we decided") && d.includes("tail_router_v2")));
    assert.ok(packet.recent_steers.some((s) => s.includes("Objective start") && s.includes("endpoint_tail_marker")));
  });

  it("extracts tail lines, long lines (>360 chars), and error signatures from tool outputs", () => {
    const filler = Array.from({ length: 120 }, (_, i) => `step log line ${i}: compiling module_${i}.ts`).join("\n");
    const longErrorLine =
      `error TS2345: Argument of type '${"VeryLongGenericTypeName<Alpha, Beta, Gamma> | ".repeat(12)}string' ` +
      `is not assignable to parameter of type 'number' at src/runtime/core.ts:412:19`;
    const toolText = `${filler}\n${longErrorLine}\nAssertionError: expected 200 to equal 502 (HTTP 502)\n[exit 1]`;

    const packet = projectWorkingMemoryPacket({
      sessionId: "sess_tool_tail",
      messages: [{ role: "tool", text: toolText }],
    });

    const sigs = packet.error_signatures ?? [];
    assert.ok(sigs.some((s) => s.includes("error TS2345") && s.includes("src/runtime/core.ts:412:19")));
    assert.ok(sigs.some((s) => s.includes("AssertionError") && s.includes("HTTP 502")));
    assert.ok(sigs.some((s) => s.includes("[exit 1]")));

    const rendered = renderWorkingMemoryPacket(packet);
    assert.match(rendered, /Error Signatures \/ Recent Failures:/);
    assert.match(rendered, /error TS2345/);
    assert.match(rendered, /\[exit 1\]/);
  });

  it("renders legacy WorkingMemoryPacket JSON without error_signatures cleanly", () => {
    const legacy: WorkingMemoryPacket = {
      version: 1,
      sessionId: "legacy_1",
      project: "/work/demo",
      providerId: "api",
      reason: "manual",
      createdAt: 1_700_000_000_000,
      pinned_constraints: ["Keep schema backwards compatible"],
      active_goal_and_dag: { objective: "Verify render", steps: [] },
      verified_workspace_facts: [],
      decisions_and_hypotheses: [],
      recent_steers: [],
      active_taint_set: [],
      verifier_commands: [],
      touched_files: [],
    };
    const rendered = renderWorkingMemoryPacket(legacy);
    assert.doesNotMatch(rendered, /Error Signatures/);
    assert.match(rendered, /Active Objective: Verify render/);
  });

  it("strictly enforces small token budgets such as maxTokens=400", () => {
    const files = Array.from({ length: 30 }, (_, i) => `packages/daemon/src/module_${i}.ts`);
    const commands = Array.from({ length: 12 }, (_, i) => `npm run test -- --grep suite_${i}`);
    const steps = Array.from({ length: 12 }, (_, i) => `Step ${i + 1}: implement and verify subsystem ${i + 1} thoroughly`);
    const toolLines = [
      ...files,
      ...commands,
      ...Array.from({ length: 15 }, (_, i) => `Error: failure_${i} at packages/daemon/src/module_${i}.ts:${i + 1}:5`),
      "[exit 1]",
    ].join("\n");

    const packet = projectWorkingMemoryPacket({
      sessionId: "sess_tight_budget",
      maxTokens: 400,
      objective: "Complete large refactoring across many modules while keeping every test passing " + "extra detail ".repeat(30),
      dagSteps: steps,
      pinnedConstraints: Array.from({ length: 12 }, (_, i) => `Must preserve invariant number ${i} across restarts`),
      taintTags: ["web_fetch", "web_search"],
      messages: [
        { role: "user", text: "Always keep strict workspace isolation. " + "Context note ".repeat(40) },
        { role: "assistant", text: "Decision: we decided to split the runtime layer into clean modules. " + "Detail ".repeat(30) },
        { role: "tool", text: toolLines },
      ],
    });

    const rendered = renderWorkingMemoryPacket(packet);
    const tokens = estimatePacketTokens(rendered);
    assert.ok(tokens <= 400, `expected <= 400 tokens, got ${tokens}`);
  });

  it("strictly enforces small positive budgets such as maxTokens=250 and maxTokens=150", () => {
    const messages = [
      { role: "user" as const, text: "Always preserve strict workspace isolation. " + "Context note ".repeat(40) },
      { role: "assistant" as const, text: "Decision: we decided to split the runtime layer. " + "Detail ".repeat(30) },
      { role: "tool" as const, text: "Error: boom at src/app.ts:12:4\n[exit 1]" },
    ];
    const objective = "Obj " + "x_".repeat(50);
    const dagSteps = Array.from({ length: 15 }, (_, i) => `Step ${i} ` + "y_".repeat(20));
    const pinnedConstraints = Array.from({ length: 6 }, (_, i) => `Must preserve invariant ${i}`);

    const packet250 = projectWorkingMemoryPacket({
      sessionId: "s_250",
      maxTokens: 250,
      objective,
      dagSteps,
      pinnedConstraints,
      taintTags: ["web_fetch"],
      messages,
    });
    const tokens250 = estimatePacketTokens(renderWorkingMemoryPacket(packet250));
    assert.ok(tokens250 <= 250, `expected <= 250 tokens, got ${tokens250}`);
    assert.deepEqual(packet250.active_taint_set, ["web_fetch"]);

    const packet150 = projectWorkingMemoryPacket({
      sessionId: "s_150",
      maxTokens: 150,
      objective,
      dagSteps,
      pinnedConstraints,
      taintTags: ["web_fetch"],
      messages,
    });
    const tokens150 = estimatePacketTokens(renderWorkingMemoryPacket(packet150));
    assert.ok(tokens150 <= 150, `expected <= 150 tokens, got ${tokens150}`);
  });

  it("extracts colon-terminated JS error labels (Error:, TypeError:, SyntaxError:, ReferenceError:, RangeError:) from tool outputs", () => {
    const filler = Array.from({ length: 40 }, (_, i) => `log line ${i}: ok`).join("\n");
    const toolText = [
      filler,
      "TypeError: Cannot read properties of undefined (reading 'id')",
      "SyntaxError: Unexpected token '}' at parser.ts:12:3",
      "ReferenceError: missingVar is not defined",
      "RangeError: Maximum call stack size exceeded",
      "Error: ENOENT: no such file or directory",
      filler,
    ].join("\n");
    const packet = projectWorkingMemoryPacket({
      sessionId: "sess_err_labels",
      messages: [{ role: "tool", text: toolText }],
    });
    const sigs = packet.error_signatures ?? [];
    assert.ok(sigs.some((s) => s.includes("TypeError: Cannot read properties")));
    assert.ok(sigs.some((s) => s.includes("SyntaxError: Unexpected token")));
    assert.ok(sigs.some((s) => s.includes("ReferenceError: missingVar")));
    assert.ok(sigs.some((s) => s.includes("RangeError: Maximum call stack")));
    assert.ok(sigs.some((s) => s.includes("Error: ENOENT:")));
  });

  it("extracts assistant-reported errors and middle error signatures from long single-line outputs", () => {
    const longMiddleTool =
      `${"prefix ".repeat(300)}TypeError: middle blob failure at core.ts:99:1${" suffix".repeat(300)}`;
    const longMiddleAssistant =
      `${"analysis ".repeat(260)}ReferenceError: lateConfig is not defined at router.ts:44:7${" tail".repeat(260)}`;

    const packet = projectWorkingMemoryPacket({
      sessionId: "550e8400-e29b-41d4-a716-446655440000",
      messages: [
        { role: "assistant", text: "Error: ENOENT missing config.json in app.js." },
        { role: "tool", text: longMiddleTool },
        { role: "assistant", text: longMiddleAssistant },
      ],
    });

    const sigs = packet.error_signatures ?? [];
    assert.ok(sigs.some((s) => s.includes("ENOENT missing config.json")));
    assert.ok(sigs.some((s) => s.includes("TypeError: middle blob failure at core.ts:99:1")));
    assert.ok(sigs.some((s) => s.includes("ReferenceError: lateConfig is not defined at router.ts:44:7")));
    assert.equal(packet.sessionId, "550e8400-e29b-41d4-a716-446655440000");
  });

  it("bounds overly long sessionId under maxTokens=64 while keeping normal UUID sessionIds intact", () => {
    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    const normalPacket = projectWorkingMemoryPacket({
      sessionId: uuid,
      maxTokens: 64,
      messages: [{ role: "user", text: "Always preserve invariants." }],
    });
    const normalRendered = renderWorkingMemoryPacket(normalPacket);
    assert.ok(normalRendered.includes(`session="${uuid}"`));
    assert.ok(estimatePacketTokens(normalRendered) <= 64);

    const hugeSessionId = "sess_" + "x".repeat(250);
    const boundedPacket = projectWorkingMemoryPacket({
      sessionId: hugeSessionId,
      maxTokens: 64,
      messages: [{ role: "user", text: "Always preserve invariants." }],
    });
    const boundedRendered = renderWorkingMemoryPacket(boundedPacket);
    const boundedTokens = estimatePacketTokens(boundedRendered);
    assert.ok(boundedTokens <= 64, `expected <= 64 tokens, got ${boundedTokens}`);
  });
});
