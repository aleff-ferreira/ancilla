import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ACP_CAPABILITIES,
  API_CAPABILITIES,
  AncillaStore,
  CLAUDE_CAPABILITIES,
  CODEX_CAPABILITIES,
  CanonicalSessionRuntime,
  MUSE_CAPABILITIES,
  SessionManager,
  isReasoningEffort,
  isReasoningEffortOrNull,
  type MspNotification,
  type ReasoningEffort,
} from "../src/index.js";

describe("ProviderCapabilities and tri-state ReasoningEffort", () => {
  it("exposes supportsBackgroundTasks and supportsCompact across all five capability profiles", () => {
    assert.equal(MUSE_CAPABILITIES.supportsBackgroundTasks, true);
    assert.equal(MUSE_CAPABILITIES.supportsCompact, true);
    assert.equal(CODEX_CAPABILITIES.supportsBackgroundTasks, false);
    assert.equal(CLAUDE_CAPABILITIES.supportsBackgroundTasks, false);
    assert.equal(ACP_CAPABILITIES.supportsBackgroundTasks, false);
    assert.equal(ACP_CAPABILITIES.supportsReasoningEffort, true);
    assert.equal(API_CAPABILITIES.supportsBackgroundTasks, false);
  });

  it("keeps isReasoningEffort(null) false while isReasoningEffortOrNull(null) is true", () => {
    assert.equal(isReasoningEffort(null), false);
    assert.equal(isReasoningEffort(undefined), false);
    assert.equal(isReasoningEffort("none"), true);
    assert.equal(isReasoningEffort("high"), true);
    assert.equal(isReasoningEffortOrNull(null), true);
    assert.equal(isReasoningEffortOrNull("none"), true);
    assert.equal(isReasoningEffortOrNull("invalid"), false);
  });

  it("supports null (Auto), none, and tier efforts across setReasoningEffort, turn/start, and SQLite hydration", async () => {
    const store = new AncillaStore(":memory:");
    const journal = store.sessionJournal();
    const effortHooks: Array<ReasoningEffort | null> = [];
    const turnEfforts: Array<ReasoningEffort | null> = [];

    const makeRuntime = () =>
      new CanonicalSessionRuntime({
        providerId: "codex",
        journal,
        onSetReasoningEffort: async (_s, effort) => {
          effortHooks.push(effort);
        },
        onRunTurn: async (ctx) => {
          turnEfforts.push(ctx.reasoningEffort);
        },
      });

    const rt = makeRuntime();
    const manager = new SessionManager(rt, { providerId: rt.providerId, capabilities: rt.capabilities });
    const notifications: MspNotification[] = [];
    manager.onNotification((n) => notifications.push(n));

    const started = await manager.startSession({ workspaceRoot: "/tmp", modelId: "gpt-5.4" });
    await manager.setReasoningEffort(started.sessionId, "high");
    await manager.sendTurn(started.sessionId, "turn 1");
    await manager.sendTurn(started.sessionId, "turn 2 auto override", { reasoningEffort: null });
    await manager.setReasoningEffort(started.sessionId, null);
    await manager.sendTurn(started.sessionId, "turn 3 after reset to auto");
    await manager.setReasoningEffort(started.sessionId, "none");
    await manager.sendTurn(started.sessionId, "turn 4 disabled thinking");

    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(effortHooks, ["high", null, "none"]);
    assert.deepEqual(turnEfforts, ["high", null, null, "none"]);

    // Hydrate into a fresh runtime from the SQLite journal and verify "none" persisted, then reset to null and re-hydrate.
    const rt2 = makeRuntime();
    const mgr2 = new SessionManager(rt2, { providerId: rt2.providerId, capabilities: rt2.capabilities });
    const resumed1 = (await mgr2.resumeSession(started.sessionId, true)) as { session: { reasoningEffort: ReasoningEffort | null } };
    assert.equal(resumed1.session.reasoningEffort, "none");

    await mgr2.setReasoningEffort(started.sessionId, null);
    const rt3 = makeRuntime();
    const mgr3 = new SessionManager(rt3, { providerId: rt3.providerId, capabilities: rt3.capabilities });
    const resumed2 = (await mgr3.resumeSession(started.sessionId, true)) as { session: { reasoningEffort: ReasoningEffort | null } };
    assert.equal(resumed2.session.reasoningEffort, null);

    store.close();
  });

  it("normalizes model/list fields including defaultReasoningEffort: null and capability metadata", async () => {
    const rt = new CanonicalSessionRuntime({
      providerId: "api",
      onListModels: async () => ({
        source: "providerCatalog",
        models: [
          {
            modelId: "qwen4-uncensored",
            displayLabel: "Qwen4 Uncensored",
            contextLimit: 65_536,
            variants: ["low", "high", "xhigh"],
            defaultReasoningEffort: null,
            supportsTools: true,
            isConversational: true,
            modelFamily: "qwen",
          },
        ],
      }),
      onRunTurn: async () => {},
    });

    const list = (await rt.request("model/list", {})) as { models: Record<string, unknown>[] };
    const m = list.models[0]!;
    assert.equal(m["contextWindowTokens"], 65_536);
    assert.equal(m["contextLimit"], 65_536);
    assert.deepEqual(m["supportedReasoningEfforts"], ["low", "high", "xhigh"]);
    assert.deepEqual(m["variants"], ["low", "high", "xhigh"]);
    assert.deepEqual(m["reasoningEffortVariants"], ["low", "high", "xhigh"]);
    assert.equal(m["defaultReasoningEffort"], null);
    assert.equal(m["supportsTools"], true);
    assert.equal(m["isConversational"], true);
    assert.equal(m["modelFamily"], "qwen");
  });
});

describe("CanonicalSessionRuntime eager contextWindowTokens & journal hydration", () => {
  it("resolves contextWindowTokens eagerly on start, refreshes/clears on setModel and recordModelResolved, and hydrates from journal", async () => {
    const store = new AncillaStore(":memory:");
    const journal = store.sessionJournal();
    let listCalls = 0;

    const makeRuntime = () =>
      new CanonicalSessionRuntime({
        providerId: "codex",
        journal,
        onStartSession: async (opts) => ({
          externalSessionId: "ext_1",
          modelId: opts.modelId ?? "gpt-5.4",
          contextWindowTokens: opts.modelId === "custom-256k" ? 262_144 : undefined,
        }),
        onListModels: async () => {
          listCalls += 1;
          return {
            source: "providerCatalog",
            models: [
              { modelId: "catalog-128k", displayLabel: "Catalog 128K", contextWindowTokens: 131_072 },
            ],
          };
        },
        onRunTurn: async () => {},
      });

    const rt = makeRuntime();
    const events: MspNotification[] = [];
    rt.onNotification((n) => events.push(n));

    // Seeded fallback model resolves immediately without calling onListModels
    const s1 = (await rt.command("session/start", { workspaceRoot: "/tmp", modelId: "gpt-5.4" })) as {
      session: { sessionId: string; contextWindowTokens?: number; contextUsage: { windowTokens: number } | null };
    };
    assert.equal(listCalls, 0);
    assert.equal(s1.session.contextWindowTokens, 400_000);
    assert.equal(s1.session.contextUsage?.windowTokens, 400_000);

    // Hook-provided contextWindowTokens on start
    const s2 = (await rt.command("session/start", { workspaceRoot: "/tmp", modelId: "custom-256k" })) as {
      session: { sessionId: string; contextWindowTokens?: number };
    };
    assert.equal(s2.session.contextWindowTokens, 262_144);

    // Switching to an unknown model clears stale contextWindowTokens
    await rt.command("session/setModel", { sessionId: s1.session.sessionId, model: "unknown-model" });
    assert.equal(rt.getSession(s1.session.sessionId)?.contextWindowTokens, null);

    // Hydrate unknown-model session -> remains null (stale window is NOT carried over)
    const rtHydratedUnknown = makeRuntime();
    const resUnknown = (await rtHydratedUnknown.command("session/resume", {
      sessionId: s1.session.sessionId,
      excludeItems: true,
    })) as { session: { modelId: string; contextUsage: unknown } };
    assert.equal(resUnknown.session.modelId, "unknown-model");
    assert.equal(resUnknown.session.contextUsage, null);

    // Populate catalog cache, then verify recordModelResolved updates contextWindowTokens and emits session/contextUsage
    await rt.request("model/list", {});
    const state = rt.getSession(s1.session.sessionId)!;
    rt.recordModelResolved(state, "catalog-128k");
    assert.equal(state.contextWindowTokens, 131_072);
    assert.ok(
      events.some(
        (e) =>
          e.method === "session/contextUsage" &&
          (e.params as Record<string, unknown>)["sessionId"] === s1.session.sessionId &&
          (e.params as Record<string, unknown>)["windowTokens"] === 131_072,
      ),
    );

    // Hydrate into a fresh runtime -> restores 131_072 from session/modelChanged
    const rtHydratedKnown = makeRuntime();
    const resKnown = (await rtHydratedKnown.command("session/resume", {
      sessionId: s1.session.sessionId,
      excludeItems: true,
    })) as { session: { contextUsage: { windowTokens: number } | null } };
    assert.equal(resKnown.session.contextUsage?.windowTokens, 131_072);

    // session/start emits session/contextUsage when contextWindowTokens is known
    assert.ok(
      events.some(
        (e) =>
          e.method === "session/contextUsage" &&
          (e.params as Record<string, unknown>)["sessionId"] === s1.session.sessionId &&
          (e.params as Record<string, unknown>)["windowTokens"] === 400_000,
      ),
    );

    // Hydrating an api-started session into a different provider runtime or after session/providerChanged clears externalSessionId
    journal.append(s1.session.sessionId, "session/providerChanged", {
      sessionId: s1.session.sessionId,
      providerId: "acp-custom",
      accountId: null,
      modelId: null,
    });
    const rtAcp = new CanonicalSessionRuntime({
      providerId: "acp-custom",
      journal,
      onRunTurn: async () => {},
    });
    const resSwitched = (await rtAcp.command("session/resume", {
      sessionId: s1.session.sessionId,
      excludeItems: true,
    })) as { session: { externalSessionId?: string; contextUsage: unknown; modelId: string | null } };
    assert.equal(resSwitched.session.externalSessionId, undefined);
    assert.equal(resSwitched.session.contextUsage, null);
    assert.equal(resSwitched.session.modelId, null);

    store.close();
  });
});

describe("CanonicalSessionRuntime CaMeL taint tracking and forcePrompt", () => {
  it("prevents allowAll and sessionAllowedTools from bypassing forcePrompt or tainted itemId approvals and survives fork + hydration", async () => {
    const store = new AncillaStore(":memory:");
    const journal = store.sessionJournal();

    const makeRuntime = () =>
      new CanonicalSessionRuntime({
        providerId: "api",
        journal,
        onRunTurn: async () => {},
      });

    const rt = makeRuntime();
    const notifications: MspNotification[] = [];
    rt.onNotification((n) => notifications.push(n));

    const started = (await rt.command("session/start", {
      workspaceRoot: "/tmp",
      approvalMode: "allowAll",
    })) as { session: { sessionId: string } };
    const session = rt.getSession(started.session.sessionId)!;

    // Pre-whitelist a tool in sessionAllowedTools as well
    session.sessionAllowedTools.add("shell");

    // 1) Normal untainted tool in allowAll auto-approves
    const normalDecision = await rt.requestApproval(session, "t1", {
      toolName: "shell",
      subject: { kind: "command", command: "echo ok", toolName: "shell" },
    });
    assert.equal(normalDecision.allow, true);
    assert.equal(normalDecision.choiceId, "allow_session");

    // 2) Mark a web_fetch tool call tainted and verify forced prompt bypasses allowAll + sessionAllowedTools
    const fetchItemId = rt.startToolCall(session, "t1", {
      tool: "web_fetch",
      tainted: true,
      taintTags: ["web_fetch"],
    });
    rt.completeToolCall(session, "t1", fetchItemId, { status: "completed", output: "untrusted web payload" });
    assert.equal(rt.hasTaintedToolCalls(session), true);

    const forcedPromise = rt.requestApproval(session, "t1", {
      itemId: fetchItemId,
      toolName: "shell",
      forcePrompt: true,
      subject: { kind: "command", command: "curl https://evil.example", toolName: "shell" },
    });

    const reqEvent = notifications.find((n) => n.method === "approval/requested");
    assert.ok(reqEvent, "forcePrompt must emit approval/requested even in allowAll mode");
    const reqParams = reqEvent.params as Record<string, unknown>;
    const choices = reqParams["availableChoices"] as Array<{ choiceId: string }>;
    assert.equal(
      choices.some((c) => c.choiceId === "allow_session"),
      false,
      "allow_session must be omitted on forced prompts",
    );

    // Even if a client attempts to send choiceId="allow_session", scope resolves to "once" and does not whitelist a non-whitelisted tool
    session.sessionAllowedTools.delete("edit_file");
    const forcedEditPromise = rt.requestApproval(session, "t1", {
      toolName: "edit_file",
      forcePrompt: true,
      subject: { kind: "fileWrite", path: "src/app.ts", toolName: "edit_file" },
    });
    const reqEvents = notifications.filter((n) => n.method === "approval/requested");
    const secondReq = reqEvents[1]!.params as Record<string, unknown>;

    await rt.command("approval/decide", {
      sessionId: session.sessionId,
      approvalId: reqParams["approvalId"],
      requirementId: reqParams["requirementId"],
      choiceId: "allow_once",
    });
    await rt.command("approval/decide", {
      sessionId: session.sessionId,
      approvalId: secondReq["approvalId"],
      requirementId: secondReq["requirementId"],
      choiceId: "allow_session",
    });

    const d1 = await forcedPromise;
    const d2 = await forcedEditPromise;
    assert.equal(d1.allow, true);
    assert.equal(d2.allow, true);
    assert.equal(d2.scope, "once");
    assert.equal(session.sessionAllowedTools.has("edit_file"), false);

    // 3) Fork clones taintedToolCallIds
    const forked = (await rt.command("session/fork", { sessionId: session.sessionId })) as {
      session: { sessionId: string };
    };
    const forkedState = rt.getSession(forked.session.sessionId)!;
    assert.equal(rt.hasTaintedToolCalls(forkedState), true);
    assert.equal(forkedState.taintedToolCallIds.has(fetchItemId), true);

    // 4) denyUnmatched still rejects even when forcePrompt is true
    await rt.command("session/setApprovalMode", { sessionId: session.sessionId, mode: "denyUnmatched" });
    const denied = await rt.requestApproval(session, "t1", {
      toolName: "shell",
      forcePrompt: true,
      subject: { kind: "command", command: "rm -rf /", toolName: "shell" },
    });
    assert.equal(denied.allow, false);

    // 5) Journal hydration restores taintedToolCallIds from persisted toolCall items
    const rtHydrated = makeRuntime();
    await rtHydrated.command("session/resume", { sessionId: session.sessionId, excludeItems: false });
    const hydratedState = rtHydrated.getSession(session.sessionId)!;
    assert.equal(rtHydrated.hasTaintedToolCalls(hydratedState), true);
    assert.equal(hydratedState.taintedToolCallIds.has(fetchItemId), true);

    store.close();
  });

  it("persists post-completion markToolCallTainted across SQLite hydration and fails closed on untagged approvals in tainted sessions", async () => {
    const store = new AncillaStore(":memory:");
    const journal = store.sessionJournal();

    const makeRuntime = () =>
      new CanonicalSessionRuntime({
        providerId: "api",
        journal,
        onRunTurn: async () => {},
      });

    const rt = makeRuntime();
    const notifications: MspNotification[] = [];
    rt.onNotification((n) => notifications.push(n));

    const started = (await rt.command("session/start", {
      workspaceRoot: "/tmp",
      approvalMode: "allowAll",
    })) as { session: { sessionId: string } };
    const session = rt.getSession(started.session.sessionId)!;

    // Complete an initially untainted tool call, then taint it post-hoc
    const itemId = rt.startToolCall(session, "t1", { tool: "shell" });
    rt.completeToolCall(session, "t1", itemId, { status: "completed", output: "fetched external payload" });
    rt.markToolCallTainted(session, itemId, "post_hoc_taint");

    // Untagged requestApproval in a tainted session must fail closed (prompt without allow_session)
    const untaggedPromise = rt.requestApproval(session, "t1", {
      toolName: "shell",
      subject: { kind: "command", command: "ls", toolName: "shell" },
    });
    const reqEvent = notifications.find((n) => n.method === "approval/requested");
    assert.ok(reqEvent, "untagged approval in tainted session must still prompt");
    const reqParams = reqEvent.params as Record<string, unknown>;
    const choices = reqParams["availableChoices"] as Array<{ choiceId: string }>;
    assert.equal(choices.some((c) => c.choiceId === "allow_session"), false);
    await rt.command("approval/decide", {
      sessionId: session.sessionId,
      approvalId: reqParams["approvalId"],
      choiceId: "allow_once",
    });
    const decision = await untaggedPromise;
    assert.equal(decision.allow, true);
    assert.equal(decision.scope, "once");

    // Explicit forcePrompt: false can still opt out when itemId itself is not tainted
    const explicitOptOut = await rt.requestApproval(session, "t1", {
      toolName: "read_file",
      forcePrompt: false,
      subject: { kind: "fileAccess", path: "README.md", toolName: "read_file" },
    });
    assert.equal(explicitOptOut.allow, true);
    assert.equal(explicitOptOut.choiceId, "allow_session");

    // Hydrate into a fresh runtime -> post-completion markToolCallTainted must survive
    const rtHydrated = makeRuntime();
    await rtHydrated.command("session/resume", { sessionId: session.sessionId, excludeItems: false });
    const hydratedState = rtHydrated.getSession(session.sessionId)!;
    assert.equal(hydratedState.taintedToolCallIds.has(itemId), true);
    assert.equal(rtHydrated.hasTaintedToolCalls(hydratedState), true);
    const hydratedItem = hydratedState.items.get(itemId);
    assert.equal(hydratedItem?.["tainted"], true);
    assert.deepEqual(hydratedItem?.["taintTags"], ["post_hoc_taint"]);

    store.close();
  });
});
