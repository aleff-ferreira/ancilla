import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { LATEST_VERSION, migrate, rollbackTo, schemaVersion } from "../src/assistant/schema.js";
import { MemoryStore } from "../src/assistant/store.js";
import { distillProceduralSkill, matchProceduralSkill } from "../src/assistant/innerThoughts.js";
import { AssistantService } from "../src/assistant/service.js";
import { GLOBAL } from "../src/assistant/types.js";
import { FakeConnection, get, send, start, waitFor } from "./harness.js";

const tempDirs: string[] = [];
after(() => {
  for (const d of tempDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("CALM-V Phase 4 assistant.db v12, E_strict-gated skill distillation, erasure, and resume/events/calibration API", () => {
  it("migrates assistant.db cleanly to v12, rolls back to v11 dropping index & columns, and re-migrates cleanly", () => {
    assert.equal(LATEST_VERSION, 12);
    const dir = makeTempDir("ancilla-v12-mig-");
    const dbPath = join(dir, "assistant.db");
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA foreign_keys = ON");
    try {
      assert.equal(migrate(db), 12);
      assert.equal(schemaVersion(db), 12);
      const cols12 = (db.prepare("PRAGMA table_info(procedural_skills)").all() as Array<{ name: string }>).map((c) => c.name);
      assert.ok(cols12.includes("source_run_id"));
      assert.ok(cols12.includes("harbor_digest"));
      assert.ok(cols12.includes("isolation_tier"));
      const idx12 = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'procedural_skills_harbor'").get();
      assert.ok(idx12, "v12 must create procedural_skills_harbor index");

      // Roll back cleanly to v11 under foreign_keys = ON
      assert.equal(rollbackTo(db, 11), 11);
      assert.equal(schemaVersion(db), 11);
      const cols11 = (db.prepare("PRAGMA table_info(procedural_skills)").all() as Array<{ name: string }>).map((c) => c.name);
      assert.equal(cols11.includes("source_run_id"), false);
      assert.equal(cols11.includes("harbor_digest"), false);
      assert.equal(cols11.includes("isolation_tier"), false);
      const idx11 = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'procedural_skills_harbor'").get();
      assert.equal(idx11, undefined);

      // Re-migrate back to v12 cleanly
      assert.equal(migrate(db), 12);
      assert.equal(schemaVersion(db), 12);
    } finally {
      db.close();
    }
  });

  it("SleepWorker distills ONLY E_strict Harbor-verified orchestrator skills and enforces cryptographic erasure, tombstones, and wipe_before", async () => {
    const dir = makeTempDir("ancilla-v12-skill-");
    let nowMs = 1_700_000_000_000;
    const svc = AssistantService.open(dir, { log: () => {}, emit: () => {}, now: () => nowMs });
    try {
      svc.store.saveProfile({ enabled: true, name: "Ancilla" });

      // 1. Unverified orchestrator skill (missing harborDigest) MUST be rejected!
      const rejectedId = svc.enqueueVerifiedOrchestratorSkill({
        runId: "run-unverified",
        sessionId: "sess-1",
        repoRoot: "/tmp/myrepo",
        prompt: "Refactor auth middleware",
        strategy: "adaptive",
        topologyId: "top-1",
        harborDigest: "",
        isolationTier: "tier-a",
        verifiedChecks: [],
        steps: [{ title: "Edit auth.ts" }],
        createdAt: new Date(nowMs).toISOString(),
      });
      assert.equal(rejectedId, null, "enqueueVerifiedOrchestratorSkill must refuse empty harborDigest");

      // Also enqueue a raw queue item with origin="orchestrator" and no harborDigest directly to prove SleepWorker handler blocks it
      svc.sleepWorker.enqueue(
        "skill",
        {
          origin: "orchestrator",
          scope: { kind: "project", key: "/tmp/myrepo" },
          name: "Sneaky Unverified Skill",
          triggerPattern: "sneaky unverified skill",
          steps: [{ title: "Bad step" }],
          sourceRunId: "run-sneaky",
        },
        nowMs,
      );

      // 2. Verified E_strict orchestrator skill MUST be accepted and distilled by SleepWorker!
      const queuedId = svc.enqueueVerifiedOrchestratorSkill({
        runId: "run-verified-1",
        sessionId: "sess-1",
        repoRoot: "/tmp/myrepo",
        prompt: "Fix parser edge case in markdown tables",
        strategy: "repair-aware",
        topologyId: "top-1",
        harborDigest: "sha256-harbor-verified-abc",
        isolationTier: "tier-a",
        verifiedChecks: ["npm", "test"],
        steps: [{ title: "Fix markdown table parser", stepKind: "workspace-write" }],
        createdAt: new Date(nowMs).toISOString(),
      });
      assert.ok(queuedId, "verified orchestrator skill must enqueue cleanly");

      await svc.sleepWorker.runPass({ force: true });

      const matched = matchProceduralSkill(svc.store, "Fix parser edge case in markdown tables", {
        kind: "project",
        key: "/tmp/myrepo",
      });
      assert.ok(matched, "verified skill must be retrievable after SleepWorker pass");
      assert.equal(matched.sourceRunId, "run-verified-1");
      assert.equal(matched.harborDigest, "sha256-harbor-verified-abc");
      assert.equal(matched.isolationTier, "tier-a");

      const sneaky = matchProceduralSkill(svc.store, "sneaky unverified skill", {
        kind: "project",
        key: "/tmp/myrepo",
      });
      assert.equal(sneaky, null, "SleepWorker must refuse orchestrator skill missing harborDigest");

      // 3. Cryptographic erasure by runId deletes skill AND tombstones sourceRunId against re-distillation!
      const removed = svc.store.eraseProceduralSkillsByRunId("run-verified-1");
      assert.equal(removed, 1);
      assert.equal(
        matchProceduralSkill(svc.store, "Fix parser edge case in markdown tables", {
          kind: "project",
          key: "/tmp/myrepo",
        }),
        null,
      );
      const reDistilled = distillProceduralSkill(
        svc.store,
        {
          scope: { kind: "project", key: "/tmp/myrepo" },
          name: "Orchestrator: Fix parser",
          triggerPattern: "Fix parser edge case in markdown tables",
          steps: [{ title: "Retry" }],
          sourceRunId: "run-verified-1",
          harborDigest: "sha256-harbor-verified-abc",
          isolationTier: "tier-a",
        },
        nowMs + 1000,
      );
      assert.equal(reDistilled, null, "source tombstone must permanently block re-distilling erased runId");

      // 4. MemoryStore.erase() cascades to procedural_skills linked by source_run_id or matching text needle
      nowMs += 5_000;
      const item = svc.store.remember({ text: "Run run-cascade-99 secret refactor notes", scope: GLOBAL });
      distillProceduralSkill(
        svc.store,
        {
          scope: GLOBAL,
          name: "Cascade Skill",
          triggerPattern: "secret refactor notes",
          steps: [{ title: "Step 1" }],
          sourceRunId: "run-cascade-99",
          harborDigest: "sha256-cascade",
          isolationTier: "tier-b",
        },
        nowMs,
      );
      assert.ok(matchProceduralSkill(svc.store, "secret refactor notes", GLOBAL));
      svc.store.forget([item.id], "user");
      assert.equal(
        matchProceduralSkill(svc.store, "secret refactor notes", GLOBAL),
        null,
        "MemoryStore.erase() must cascade-delete matching derived procedural_skills",
      );

      // 5. MemoryStore.wipe() clears procedural_skills and sets wipe_before blocking older timestamps
      nowMs += 5_000;
      const preWipeTs = nowMs;
      distillProceduralSkill(
        svc.store,
        {
          scope: GLOBAL,
          name: "Pre-wipe Skill",
          triggerPattern: "pre wipe build task",
          steps: [{ title: "Build" }],
          sourceRunId: "run-pre-wipe",
          harborDigest: "sha256-pre-wipe",
          isolationTier: "tier-a",
        },
        nowMs,
      );
      nowMs += 1_000;
      svc.store.wipe();
      assert.equal(matchProceduralSkill(svc.store, "pre wipe build task", GLOBAL), null);
      const blockedByWipeBefore = distillProceduralSkill(
        svc.store,
        {
          scope: GLOBAL,
          name: "Stale Pre-wipe Skill",
          triggerPattern: "pre wipe build task",
          steps: [{ title: "Build" }],
          sourceRunId: "run-pre-wipe-2",
          harborDigest: "sha256-pre-wipe-2",
          isolationTier: "tier-a",
          sourceTimestamp: preWipeTs,
        },
        nowMs + 2_000,
      );
      assert.equal(blockedByWipeBefore, null, "wipe_before must reject stale pre-wipe skill timestamps");
    } finally {
      svc.close();
    }
  });

  it("exposes GET /api/orchestrator/calibration, GET /api/orchestrator/runs/:id/events, and POST /api/orchestrator/runs/:id/resume over HTTP", async () => {
    const dataDir = makeTempDir("ancilla-calm-v-http-data-");
    const projectDir = makeTempDir("ancilla-calm-v-http-proj-");
    const conn = new FakeConnection();
    let sessCount = 0;
    let turnCount = 0;

    conn.replies.set("session/start", () => ({
      session: { sessionId: `muse_calm_${++sessCount}`, modelId: "muse-wonder-full-1.0", createdAt: new Date().toISOString() },
    }));
    conn.replies.set("turn/start", (params: Record<string, unknown>) => {
      const sid = String(params["sessionId"]);
      const text = String(params["text"] ?? params["prompt"] ?? "");
      const tid = `turn_${++turnCount}`;
      setTimeout(() => {
        conn.notify("turn/started", { sessionId: sid, turn: { id: tid } });
        let reply = "Analyzed target workspace cleanly.\n\n### Key Findings\n- Completed step\n\nConfidence: high";
        if (text.includes("## YOUR DECISION")) {
          reply = JSON.stringify({
            thought: "Ready to synthesize.",
            action: "synthesize",
            waveGoal: "Synthesize",
            dispatches: [],
            synthesisGuidance: "Summarize everything cleanly.",
          });
        } else if (text.includes("FINAL EMERGENT SYNTHESIS") || text.includes("Synthesize")) {
          reply = "Resumed final synthesis completed cleanly.";
        }
        conn.notify("item/completed", {
          sessionId: sid,
          turnId: tid,
          item: { itemId: `m_${tid}`, kind: "agentMessage", text: reply },
        });
        conn.notify("turn/completed", {
          sessionId: sid,
          turnId: tid,
          terminal: "completed",
          usage: { inputTokens: 20, outputTokens: 15, cachedInputTokens: 0, totalTokens: 35 },
        });
      }, 5);
      return { turnId: tid };
    });

    const app = await start(conn, { dataDir });

    const projResp = await send(app.base, "/api/projects", { cwd: projectDir });
    assert.equal(projResp.status, 200, JSON.stringify(projResp.json));
    const opened = await send(app.base, "/api/sessions", { cwd: projectDir });
    assert.equal(opened.status, 200, JSON.stringify(opened.json));
    const sessionId = opened.json.session.sessionId as string;

    // 1. Calibration endpoint returns cleanly
    const calRes = await send(app.base, "/api/orchestrator/calibration", undefined, "GET");
    assert.equal(calRes.status, 200);
    assert.ok(Array.isArray(calRes.json.calibrations));

    // 2. Create a run via POST /api/orchestrator/runs and inspect its events
    const created = await send(app.base, "/api/orchestrator/runs", {
      commandId: "cmd-events-1",
      sessionId,
      prompt: "Summarize workspace",
      config: {
        orchestrator: { providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0" },
        executors: [{ providerId: "muse", accountId: null, modelId: "muse-wonder-full-1.0", executionMode: "read-only" }],
        strategy: "fast-delegate",
        verificationPolicy: "off",
        workspaceAccess: "read-only",
      },
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const runId = created.json.run.runId as string;

    await waitFor(
      async () => {
        const res = await get(app.base, `/api/orchestrator/runs/${runId}`);
        return res.run?.status === "completed" || res.run?.status === "partial" || res.run?.status === "failed";
      },
      "initial orchestrator run completes",
      10_000,
    );

    const eventsRes = await send(app.base, `/api/orchestrator/runs/${runId}/events`, undefined, "GET");
    assert.equal(eventsRes.status, 200);
    const events = eventsRes.json.events as Array<{ kind: string }>;
    assert.ok(events.some((e) => e.kind === "run_started"), `expected run_started event, got: ${JSON.stringify(events)}`);
    assert.ok(events.some((e) => e.kind === "run_completed"), `expected run_completed event, got: ${JSON.stringify(events)}`);

    // 3. Mark run as interrupted in store (simulating server crash) and test POST /api/orchestrator/runs/:runId/resume!
    const storedRec = app.server["store"].getOrchestratorRun(runId)!;
    app.server["store"].updateOrchestratorRun(runId, {
      status: "interrupted",
      state: { ...storedRec.state, status: "interrupted", phase: "done", failure: "Server restarted", synthesis: null },
    });

    const resumed = await send(app.base, `/api/orchestrator/runs/${runId}/resume`, {});
    assert.equal(resumed.status, 200, JSON.stringify(resumed.json));
    await waitFor(
      async () => {
        const res = await get(app.base, `/api/orchestrator/runs/${runId}`);
        return res.run?.status === "completed" && Boolean(res.run?.synthesis);
      },
      "resumed orchestrator run completes with synthesis",
      10_000,
    );

    // 4. Distill a verified procedural skill linked to runId and confirm DELETE /api/sessions/:id cryptographically erases & tombstones it!
    const assistant = app.server["assistantFor"](true);
    assert.ok(assistant, "assistant service should initialize for cryptographic erasure test");
    assistant!.store.saveProfile({ enabled: true, name: "Ancilla" });
    assistant!.enqueueVerifiedOrchestratorSkill({
      runId,
      sessionId,
      repoRoot: null,
      prompt: "Cascading erasure verification workflow",
      strategy: "adaptive",
      topologyId: "adaptive",
      harborDigest: "sha256-cascade-test",
      isolationTier: "tier-a",
      verifiedChecks: ["npm", "test"],
      steps: [{ title: "Run Harbor", stepKind: "workspace-write", prompt: "Fix code" }],
      createdAt: new Date().toISOString(),
    });
    await assistant!.sleepWorker.runPass({ force: true });
    const beforeDel = assistant!.store.all("SELECT id FROM procedural_skills WHERE source_run_id = ?", [runId]);
    assert.equal(beforeDel.length, 1, "expected distilled skill row before session deletion");

    const delRes = await send(app.base, `/api/sessions/${sessionId}`, undefined, "DELETE");
    assert.equal(delRes.status, 200, JSON.stringify(delRes.json));
    const afterDel = assistant!.store.all("SELECT id FROM procedural_skills WHERE source_run_id = ?", [runId]);
    assert.equal(afterDel.length, 0, "DELETE /api/sessions/:id must cryptographically erase procedural_skills linked to session orchestrator runs");
    assert.equal(assistant!.store.isSourceTombstoned(`orchestrator:${runId}`), true, "deleted session runId must be tombstoned in assistant.db");
  });
});
