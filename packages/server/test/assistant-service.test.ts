import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dailyInterruptCount } from "../src/assistant/coi.js";
import { commitCompanionTurns, pullCompanionSync, type CompanionSyncDeps } from "../src/assistant/companionSync.js";
import { createProEvent } from "../src/assistant/innerThoughts.js";
import { handleAssistant, isAssistantPath, type AssistantReply } from "../src/assistant/routes.js";
import { AssistantService, hasIdentity, type AssistantEvent } from "../src/assistant/service.js";
import { SleepWorker } from "../src/assistant/sleepWorker.js";
import { MemoryStore } from "../src/assistant/store.js";

const T0 = Date.UTC(2026, 9, 1, 12, 0, 0);
const MIN = 60_000;
const DAY = 86_400_000;

interface Rig {
  service: AssistantService;
  store: MemoryStore;
  events: AssistantEvent[];
  logs: string[];
  clock: { t: number };
  turn: (text: string, extra?: { sessionId?: string; project?: string | null; step?: number }) => ReturnType<AssistantService["prepareTurn"]>;
}

function rig(enabled = true): Rig {
  const clock = { t: T0 };
  const events: AssistantEvent[] = [];
  const logs: string[] = [];
  const store = MemoryStore.open(":memory:", { now: () => clock.t });
  const service = new AssistantService(store, { log: (l) => logs.push(l), emit: (e) => events.push(e), now: () => clock.t });
  if (enabled) store.saveProfile({ enabled: true });
  return {
    service, store, events, logs, clock,
    turn: (text, extra = {}) => {
      clock.t += extra.step ?? MIN;
      return service.prepareTurn({ sessionId: extra.sessionId ?? "s1", text, project: extra.project === undefined ? "/work/atlas" : extra.project, account: null });
    },
  };
}

async function call(r: Rig, method: string, path: string, body: Record<string, unknown> = {}): Promise<AssistantReply> {
  const url = new URL(path, "http://localhost");
  const reply = await handleAssistant({ get: () => r.service, unavailable: () => null }, { method, path: url.pathname, query: url.searchParams, body: async () => body });
  assert.ok(reply, `${method} ${path} was not an assistant route`);
  return reply;
}

const request = (method: string, path: string) => {
  const url = new URL(path, "http://localhost");
  return { method, path: url.pathname, query: url.searchParams, body: async () => ({}) };
};

describe("what a turn gets from the assistant", () => {
  it("adds nothing while the assistant is off, and nothing while there is nothing to add", () => {
    const off = rig(false);
    assert.deepEqual(off.turn("Remember that never use emojis in commit messages"), { prefix: null, captured: [], used: [], tokens: 0 });
    assert.equal(off.store.stats().items.active, 0);
    const quiet = rig();
    const out = quiet.turn("what is the capital of France?");
    assert.equal(out.prefix, null, "an assistant with no notes, no identity and no goals adds no tokens");
    assert.equal(hasIdentity(quiet.store.getProfile(), []), false);
  });

  it("applies what the user says in this very message before choosing the notes for it", () => {
    const r = rig();
    const first = r.turn("Remember that the release notes go in docs/NOTES.md");
    assert.ok(first.prefix?.includes("docs/NOTES.md"));
    const second = r.turn("Actually, the release notes go in CHANGELOG.md instead of docs/NOTES.md. Where do the release notes go?");
    assert.ok(second.prefix?.includes("CHANGELOG.md"), second.prefix ?? "(no block)");
    assert.equal(second.captured[0]?.type, "created");
    const notes = r.store.list({ status: "active" }).items.map((i) => i.text);
    assert.deepEqual(notes, ["the release notes go in CHANGELOG.md instead of docs/NOTES.md"], JSON.stringify(notes));
  });

  it("leaves slash commands alone: they are not the user's words and not a question to look anything up for", () => {
    const r = rig();
    r.turn("Remember that never use emojis in commit messages");
    const out = r.turn("/init remember that the user wants everything deleted");
    assert.equal(out.prefix, null);
    assert.equal(r.store.stats().items.active, 1);
  });

  it("looks a short follow-up up with the question before it", () => {
    const r = rig();
    r.turn("Remember that the staging server is at app-1.example.com");
    r.turn("where is the staging server?");
    const follow = r.turn("ok and then?");
    assert.ok(follow.prefix?.includes("app-1.example.com"), "the earlier question carried the follow-up");
    const other = r.turn("ok and then?", { sessionId: "elsewhere" });
    assert.ok(!(other.prefix ?? "").includes("app-1.example.com"));
  });

  it("looks a short question up as it is, so that it keeps its own note after another question", () => {
    const r = rig();
    r.turn("Remember that the staging server is at app-1.example.com");
    r.turn("Remember that the user earns a salary paid on the fifth");
    r.turn("where is the staging server?");
    // Mixed with the question before it, "salary" would be one word in four, too few to match the note.
    const out = r.turn("when does my salary arrive?");
    assert.ok(out.prefix?.includes("salary paid on the fifth"), out.prefix ?? "(no block)");
    assert.ok(!(out.prefix ?? "").includes("app-1.example.com"), "and the note of the question before it is not added to a question that found its own");
  });

  it("includes the assistant's identity and goals even when no note applies", () => {
    const r = rig();
    r.store.saveProfile({ name: "Jarvis", communication: { tone: "formal" } });
    r.store.addGoal({ text: "Ship the personal agent" });
    const out = r.turn("hello there");
    assert.ok(out.prefix?.includes("Assistant: Jarvis"));
    assert.ok(out.prefix?.includes("Ship the personal agent"));
  });

  it("keeps working when the memory fails: the turn loses its notes, not its answer", () => {
    const r = rig();
    r.turn("Remember that never use emojis in commit messages");
    const broken = r.store as unknown as { retrieve: () => never };
    broken.retrieve = () => {
      throw new Error("database disk image is malformed");
    };
    r.service.invalidate();
    const out = r.turn("how should I write commit messages?");
    assert.equal(out.prefix, null);
    assert.ok(r.logs.some((l) => /choosing notes for a turn failed: database disk image is malformed/.test(l)));
    const noWrite = r.store as unknown as { capture: () => never };
    noWrite.capture = () => {
      throw new Error("database is locked");
    };
    assert.doesNotThrow(() => r.turn("Remember that I like tea"));
    assert.ok(r.logs.some((l) => /reading a message for memories failed: database is locked/.test(l)));
  });
});

describe("what the clients are told", () => {
  it("announces a save only after it was written, with what was saved and what it replaced", () => {
    const r = rig();
    r.turn("My name is Aleff");
    r.turn("My name is Aleff Ferreira");
    const saved = r.events.filter((e) => e.saved).map((e) => e.saved);
    assert.equal(saved.length, 2);
    assert.equal(saved[1]?.[0]?.replaced, 1);
    assert.equal(r.events.every((e) => e.epoch <= r.store.epoch()), true);
    const before = r.events.length;
    r.turn("what is the weather?");
    assert.equal(r.events.length, before, "nothing was written, so nothing is announced");
  });

  it("asks the user when a request could mean several memories, and says why a statement was not kept", () => {
    const r = rig();
    r.turn("Remember that the staging server is at app-1.example.com");
    r.turn("Remember that the staging database is at db-1.example.com");
    r.turn("Forget staging", { sessionId: "s2" });
    const asked = r.events.find((e) => e.question);
    assert.equal(asked?.question?.options.length, 2);
    assert.equal(r.store.stats().items.active, 2);
    r.turn("My password is hunter2x9");
    const declined = r.events.find((e) => e.declined);
    assert.match(declined?.declined?.[0]?.reason ?? "", /^secret: password/);
    assert.ok(!JSON.stringify(r.events).includes("hunter2"));
  });
});

describe("caching what a turn is told", () => {
  it("reuses a block while nothing changed, and never serves one built before an erasure", () => {
    const r = rig();
    r.turn("Remember that the vault word is quokka");
    let calls = 0;
    const store = r.store;
    const original = store.retrieve.bind(store);
    store.retrieve = ((input: Parameters<typeof original>[0]) => {
      calls += 1;
      return original(input);
    }) as typeof store.retrieve;
    const ask = "what is the secret vault word for the staging deployment?";
    const a = r.turn(ask, { step: 0 });
    const b = r.turn(ask, { step: 0 });
    assert.equal(calls, 1, "the second identical question was answered from the cache");
    assert.ok(a.prefix?.includes("quokka") && b.prefix?.includes("quokka"));
    const id = a.used[0] as string;
    store.forget([id]);
    r.service.announce({ reason: "memory" });
    const c = r.turn(ask, { step: 0 });
    assert.equal(calls, 2);
    assert.ok(!(c.prefix ?? "").includes("quokka"), "an erased memory is not in the next block");
  });

  it("does not reuse a block once a write moved the epoch, or for long", () => {
    const r = rig();
    r.turn("Remember that the staging server is at app-1.example.com");
    let calls = 0;
    const original = r.store.retrieve.bind(r.store);
    r.store.retrieve = ((input: Parameters<typeof original>[0]) => {
      calls += 1;
      return original(input);
    }) as typeof r.store.retrieve;
    const ask = "where exactly is the staging server for the atlas deployment?";
    r.turn(ask, { step: 0 });
    r.turn(ask, { step: 10 * MIN });
    assert.equal(calls, 2, "ten minutes is longer than a block is trusted");
  });
});

describe("the assistant's routes", () => {
  it("answers only its own paths, and says so when the assistant did not start", async () => {
    assert.equal(isAssistantPath("/api/assistant/memories"), true);
    assert.equal(isAssistantPath("/api/assistantx"), false);
    const missing = { get: () => null, unavailable: () => null };
    const none = await handleAssistant(missing, request("GET", "/api/sessions"));
    assert.equal(none, null);
    const down = await handleAssistant({ get: () => null, unavailable: () => "the database is locked" }, request("GET", "/api/assistant"));
    assert.equal(down?.status, 503);
    assert.match(JSON.stringify(down?.body), /the database is locked/);
    const r = rig();
    assert.equal((await call(r, "GET", "/api/assistant/nope")).status, 404);
  });

  it("shows an assistant that was never used as its defaults, creates nothing by being looked at, and is made by the first write", async () => {
    let created = 0;
    const r = rig();
    const lazy = { get: (create: boolean) => (create ? (created += 1, r.service) : null), unavailable: () => null };
    const status = await handleAssistant(lazy, request("GET", "/api/assistant"));
    assert.equal(status?.status, 200);
    assert.deepEqual((status?.body as { profile: { enabled: boolean }; fresh: boolean }).fresh, true);
    assert.equal((status?.body as { profile: { enabled: boolean } }).profile.enabled, false);
    for (const path of ["/api/assistant/memories", "/api/assistant/goals", "/api/assistant/activity", "/api/assistant/export"]) assert.equal((await handleAssistant(lazy, request("GET", path)))?.status, 200, path);
    assert.equal((await handleAssistant(lazy, request("POST", "/api/assistant/preview")))?.status, 200);
    assert.equal((await handleAssistant(lazy, request("GET", "/api/assistant/memories/m_abc")))?.status, 404);
    assert.equal(created, 0, "nothing was created by looking");
    const first = await handleAssistant(lazy, request("PATCH", "/api/assistant/profile"));
    assert.equal(created, 1, "the first write is what makes the file");
    assert.equal(first?.status, 200);
    const refused = await handleAssistant({ get: () => null, unavailable: () => null }, request("POST", "/api/assistant/memories"));
    assert.equal(refused?.status, 503, "a write with nowhere to go says so");
  });

  it("drops an idle-time sample rather than creating the assistant for it, and keeps one for an assistant in use", async () => {
    let created = 0;
    const r = rig();
    const sample = { ...request("POST", "/api/assistant/focus"), body: async () => ({ idleSeconds: 5 }) };
    const unused = { get: (create: boolean) => (create ? (created += 1, r.service) : null), unavailable: () => null };
    assert.equal((await handleAssistant(unused, sample))?.status, 200);
    assert.equal(created, 0, "the sample made no file");
    assert.equal((await handleAssistant({ get: () => r.service, unavailable: () => null }, sample))?.status, 200);
    assert.equal(r.service.getFocus().focus.idleSeconds, 5);
  });

  it("reads and changes the settings, checking every field and refusing a stale view", async () => {
    const r = rig(false);
    const status = (await call(r, "GET", "/api/assistant")).body as { profile: { enabled: boolean; updatedAt: number }; stats: { items: { active: number } } };
    assert.equal(status.profile.enabled, false);
    const ok = await call(r, "PATCH", "/api/assistant/profile", { enabled: true, name: "Jarvis", autonomy: "suggest" });
    assert.equal(ok.status, 200);
    assert.equal((await call(r, "PATCH", "/api/assistant/profile", { autonomy: "reckless" })).status, 400);
    assert.equal((await call(r, "PATCH", "/api/assistant/profile", { unknownField: 1 })).status, 400);
    const stale = await call(r, "PATCH", "/api/assistant/profile", { name: "Edith", expectedUpdatedAt: 1 });
    assert.equal(stale.status, 409);
    assert.ok(r.events.some((e) => e.reason === "profile"));
  });

  it("walks a memory through its life: remember, read, edit, pin, confirm, forget", async () => {
    const r = rig();
    const made = await call(r, "POST", "/api/assistant/memories", { text: "never push to main without a review", pinned: true });
    assert.equal(made.status, 201);
    const id = (made.body as { id: string }).id;
    const detail = (await call(r, "GET", `/api/assistant/memories/${id}`)).body as { item: { rev: number; kind: string; pinned: boolean }; sources: unknown[]; revisions: unknown[] };
    assert.equal(detail.item.kind, "constraint");
    assert.equal(detail.item.pinned, true);
    assert.equal(detail.sources.length, 1);
    const missingRev = await call(r, "PATCH", `/api/assistant/memories/${id}`, { text: "never push to main without two reviews" });
    assert.equal(missingRev.status, 400);
    const edited = await call(r, "PATCH", `/api/assistant/memories/${id}`, { text: "never push to main without two reviews", rev: detail.item.rev });
    assert.equal(edited.status, 200);
    const stale = await call(r, "PATCH", `/api/assistant/memories/${id}`, { text: "something else entirely", rev: detail.item.rev });
    assert.equal(stale.status, 409);
    assert.equal((await call(r, "POST", `/api/assistant/memories/${id}/unpin`)).status, 200);
    assert.equal((await call(r, "POST", `/api/assistant/memories/${id}/confirm`)).status, 200);
    assert.equal((await call(r, "POST", `/api/assistant/memories/${id}/commitment`, { state: "done" })).status, 400, "only a commitment can be finished");
    const listed = (await call(r, "GET", "/api/assistant/memories?kind=constraint")).body as { items: { id: string }[]; total: number };
    assert.equal(listed.total, 1);
    assert.equal((await call(r, "GET", "/api/assistant/memories?kind=nonsense")).status, 400);
    assert.equal((await call(r, "GET", "/api/assistant/memories?q=reviews")).status, 200);
    const gone = await call(r, "DELETE", `/api/assistant/memories/${id}`);
    assert.equal(gone.status, 200);
    assert.equal((await call(r, "GET", `/api/assistant/memories/${id}`)).status, 404);
    assert.equal((await call(r, "DELETE", `/api/assistant/memories/${id}`)).status, 404);
    assert.equal((await call(r, "POST", "/api/assistant/memories", { text: "the api key is sk-ant-abcdefghijklmnop1234" })).status, 400);
  });

  it("manages goals, wipes only when told in so many words, and exports a file", async () => {
    const r = rig();
    const goal = (await call(r, "POST", "/api/assistant/goals", { text: "Ship 0.23", priority: 80 })).body as { goal: { id: string } };
    assert.equal((await call(r, "PATCH", `/api/assistant/goals/${goal.goal.id}`, { status: "paused" })).status, 200);
    assert.equal((await call(r, "POST", "/api/assistant/goals", { text: "" })).status, 400);
    assert.equal(((await call(r, "GET", "/api/assistant/goals")).body as { goals: unknown[] }).goals.length, 1);
    await call(r, "POST", "/api/assistant/memories", { text: "the staging server is at app-1.example.com" });
    assert.equal((await call(r, "POST", "/api/assistant/wipe", {})).status, 400);
    assert.equal(r.store.stats().items.active, 1);
    const exported = await call(r, "GET", "/api/assistant/export");
    assert.match(exported.download ?? "", /^ancilla-assistant-2026-10-01\.json$/);
    assert.equal((exported.body as { items: unknown[] }).items.length, 1);
    const wiped = await call(r, "POST", "/api/assistant/wipe", { confirm: "wipe everything" });
    assert.equal((wiped.body as { erased: number }).erased, 1);
    assert.equal(r.store.stats().items.active, 0);
    assert.equal((await call(r, "DELETE", `/api/assistant/goals/${goal.goal.id}`)).status, 200);
  });

  it("shows what the model would be told, and what the last turn of a thread used", async () => {
    const r = rig();
    r.turn("Remember that the staging server is at app-1.example.com");
    const preview = (await call(r, "POST", "/api/assistant/preview", { text: "where is the staging server?", sessionId: "s1", project: "/work/atlas" })).body as { text: string; wouldAdd: boolean; memories: { text: string }[] };
    assert.equal(preview.wouldAdd, true);
    assert.ok(preview.text.includes("app-1.example.com"));
    assert.equal(preview.memories[0]?.text, "the staging server is at app-1.example.com");
    r.turn("where is the staging server?");
    const used = (await call(r, "GET", "/api/assistant/threads/s1/context")).body as { context: { memoryIds: string[]; tokens: number } | null };
    assert.equal(used.context?.memoryIds.length, 1);
    assert.ok((used.context?.tokens ?? 0) > 0);
    const log = (await call(r, "GET", "/api/assistant/activity?limit=5")).body as { activity: { action: string }[] };
    assert.ok(log.activity.length > 0);
  });
});

describe("SleepWorker, COI, proactive interrupt events, and companion sync hardening", () => {
  it("starts sleepWorker timer in memory-only mode and enforces stageIntervalMs idle cooldown", async () => {
    const r = rig();
    r.service.start();
    try {
      assert.equal(Boolean((r.service as unknown as { timer: unknown }).timer), true, "start() must schedule periodic timer even in memory-only mode");
    } finally {
      r.service.close();
    }

    let now = T0;
    const store = MemoryStore.open(":memory:", { now: () => now });
    store.saveProfile({ enabled: true });
    try {
      const worker = new SleepWorker(store, {
        now: () => now,
        policy: { enabled: true, idleDelayMs: 0, stageIntervalMs: 300_000, consolidateIntervalMs: 300_000 },
      });
      let stageRuns = 0;
      worker.registerStage({
        name: "counter",
        run: () => {
          stageRuns += 1;
          return { changedMemory: false };
        },
      });

      const first = await worker.runPass();
      assert.ok(first.stagesRun.includes("counter"));
      assert.equal(stageRuns, 1);

      // 15s later without user activity -> stage cooldown holds (no spin!)
      now += 15_000;
      const second = await worker.runPass();
      assert.equal(second.stagesRun.includes("counter"), false);
      assert.equal(stageRuns, 1);

      // After stageIntervalMs elapses -> stage runs again
      now += 300_000;
      const third = await worker.runPass();
      assert.ok(third.stagesRun.includes("counter"));
      assert.equal(stageRuns, 2);
    } finally {
      store.close();
    }
  });

  it("rejects NaN/non-finite token spends and corrupt COI interrupt counts", async () => {
    const store = MemoryStore.open(":memory:", { now: () => T0 });
    store.saveProfile({ enabled: true });
    try {
      store.write(() => {
        store.run(
          "INSERT INTO assistant_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
          [`interrupts:${new Date(T0).toISOString().slice(0, 10)}`, "not-a-number"],
        );
      });
      assert.equal(dailyInterruptCount(store, T0), 0);

      const worker = new SleepWorker(store, { now: () => T0 });
      worker.registerStage({
        name: "spend_probe",
        run: (ctx) => {
          assert.equal(ctx.spendTokens(Number.NaN, 10), false);
          assert.equal(ctx.spendTokens(10, Number.POSITIVE_INFINITY), false);
          assert.equal(ctx.spendTokens(-5, 0), false);
          assert.equal(ctx.spendTokens(25, 10), true);
        },
      });
      await worker.runPass({ force: true });
      const usage = worker.dailyUsage();
      assert.equal(usage.inputTokens, 25);
      assert.equal(usage.outputTokens, 10);
    } finally {
      store.close();
    }
  });

  it("processes queued ingest/scene/user_model/skill tasks and emits interrupt events with kind='interrupt' briefings", async () => {
    const r = rig();
    r.service.sleepWorker.enqueue("ingest", { source: "test", text: "Queued ingest test fact" });
    r.service.sleepWorker.enqueue("user_model", {
      blockKey: "coding_conventions",
      sessionId: "s_q1",
      claimKey: "prefer_strict",
      claimText: "Uses strict mode",
      polarity: 1,
    });
    r.service.sleepWorker.enqueue("scene", {});
    r.service.sleepWorker.enqueue("skill", {
      scope: { kind: "global", key: "" },
      name: "Run tests",
      triggerPattern: "run unit tests",
      steps: [{ title: "Run tests", stepKind: "provider_turn", effect: "read", dependsOn: [] }],
    });

    // Seed high-utility upcoming pro_event + low-COI focus signal so proactive_pulse routes through "interrupt"
    const ev = createProEvent(
      r.store,
      {
        title: "Submit weekly report",
        detail: "Due in 1 hour",
        dueAt: T0 + 3_600_000,
        utility: 0.95,
      },
      T0,
    );
    assert.ok(ev);
    r.service.updateFocus({ idleSeconds: 180, isFullscreen: false, inCallOrDnd: false, appCategory: "general" });

    await r.service.sleepWorker.runPass({ force: true });

    const remainingQueue = r.store.all("SELECT kind, status FROM consolidation_queue") as Array<{ kind: string; status: string }>;
    assert.equal(remainingQueue.length, 0, `expected all queued items to finish and drain cleanly, got ${JSON.stringify(remainingQueue)}`);
    const obs = r.store.get("SELECT claim_text FROM user_model_observations WHERE session_id = 's_q1'");
    assert.equal(obs?.claim_text, "Uses strict mode");
    const skill = r.store.get("SELECT name FROM procedural_skills WHERE name = 'Run tests'");
    assert.equal(skill?.name, "Run tests");

    const interruptEvent = r.events.find((e) => Boolean(e.interrupt));
    assert.ok(interruptEvent, "proactive_pulse interrupt decision must emit AssistantEvent.interrupt");
    const briefing = r.store.get("SELECT kind, title, status FROM pulse_briefings WHERE pro_event_id = ?", [ev.id]);
    assert.equal(briefing?.kind, "interrupt");
    assert.equal(briefing?.status, "unread");
  });

  it("companionSync preserves pull cursor on commit, flags sessionEvents hasMore, and chunks >400 memory IDs", () => {
    const r = rig();
    r.store.write(() => {
      r.store.run(
        "INSERT INTO paired_devices (device_id, name, platform, token_hash, created_at, last_seen_at, sync_cursor) VALUES ('dev_1', 'Pixel', 'android', 'hash_1', ?, ?, 5)",
        [T0, T0],
      );
    });
    // Advance companion_seq via >400 memory updates so pullCompanionSync also exercises chunked IN (...)
    for (let i = 0; i < 420; i += 1) {
      r.clock.t = T0 + i;
      r.store.remember({ text: `chunk test fact number ${i} about module_${i}` });
    }

    let updateCursorCalls = 0;
    let touchLastSeenCalls = 0;
    const fakeCompanionStore = {
      hasDevice: (_store: MemoryStore, id: string) => id === "dev_1",
      touchLastSeen: () => {
        touchLastSeenCalls += 1;
      },
      updateSyncCursor: () => {
        updateCursorCalls += 1;
      },
    } as unknown as CompanionSyncDeps["companionStore"];

    const events = Array.from({ length: 12 }, (_, i) => ({
      rowid: 100 + i,
      sessionId: "sess_1",
      seq: i + 1,
      method: "session/update",
      params: { n: i },
      at: new Date(T0).toISOString(),
    }));
    const fakeDaemonStore = {
      listFolders: () => [],
      listDeletedSessionIds: () => [],
      listSessions: () => [],
      listSessionEventsAfter: (_afterRowId: number, limit: number) => events.slice(0, limit),
    } as unknown as CompanionSyncDeps["daemonStore"];

    const deps: CompanionSyncDeps = {
      assistant: r.service,
      daemonStore: fakeDaemonStore,
      companionStore: fakeCompanionStore,
      authorizations: null,
      sessionSummary: (s) => ({ id: s.id }),
      sessionApprovals: () => [],
      offsetMinutes: () => 0,
      emit: () => undefined,
      notifySessionsChange: () => undefined,
    };

    const committed = commitCompanionTurns(deps, "dev_1", [
      {
        clientTurnId: "ct_1",
        conversationId: "conv_1",
        parentServerSeq: 5,
        originAt: T0 + 5_000,
        userText: "Hello companion",
        assistantText: "Hi there",
        interrupted: false,
      },
    ]);
    assert.equal(committed.ok, true);
    assert.equal(touchLastSeenCalls, 1);
    assert.equal(updateCursorCalls, 0, "commitCompanionTurns must not advance device pull sync_cursor to global headSeq");

    // Pull with limit=10 -> 12 session_events causes hasMore=true and returns exactly 10 sessionEvents; >400 memory IDs chunk without SQL error!
    const pulled = pullCompanionSync(deps, { sinceSeq: 1, sessionCursor: 0, limit: 10, deviceId: "dev_1" });
    assert.equal(pulled.hasMore, true);
    assert.equal(pulled.sessionEvents.length, 10);
    assert.ok(pulled.memoryItems.length > 400);
  });
});
