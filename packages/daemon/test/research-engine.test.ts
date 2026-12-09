import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ResearchFailure, runResearch, type ResearchEventType, type ResearchRunState } from "../src/research/index.js";
import {
  FakeClock,
  FakeModel,
  FakeWorker,
  INPUT,
  briefText,
  completedResult,
  decision,
  failedResult,
  fetchCall,
  makeHarness,
  researchingState,
  saved,
  searchCall,
  testConfig,
  verifiedWorkerScript,
} from "./research-fakes.js";

const REPORT = "# Report\n\nA claim [A1-S1]. Another [A2-S1].";

/** A model that scopes, delegates once per round for `rounds` rounds, then concludes and writes `report`. */
function scriptedModel(clock: FakeClock, rounds: number, report = REPORT, minutesPerCall = 2): FakeModel {
  const supervisor = Array.from({ length: rounds }, (_, i) => decision("CONTINUE_RESEARCH", [`Topic ${i + 1}`]));
  supervisor.push(decision("RESEARCH_COMPLETE", [], "Final denoise. VERDICT: READY_TO_CONCLUDE"));
  const model = new FakeModel({ brief: [briefText()], draft: ["# Draft\n\nOutline."], supervisor, writer: [report] });
  model.onCall = () => clock.advanceMinutes(minutesPerCall);
  return model;
}

describe("runResearch", () => {
  it("runs question to cited report and ends completed", async () => {
    const clock = new FakeClock();
    const model = scriptedModel(clock, 2);
    const worker = new FakeWorker(verifiedWorkerScript());
    const harness = makeHarness(model, worker, clock);
    const outcome = await runResearch(INPUT, testConfig(), harness.deps, new AbortController().signal);
    assert.equal(outcome.status, "completed");
    assert.equal(outcome.failure, null);
    assert.equal(outcome.report, "# Report\n\nA claim [^1]. Another [^2].\n\n## Sources\n\n[^1]: [Source A1](https://example.org/a1)\n[^2]: [Source A2](https://example.org/a2)");
    assert.equal(outcome.state.phase, "done");
    assert.equal(outcome.state.brief, "Research brief for the question.");
    assert.equal(outcome.state.draft, null);
    assert.equal(model.counts.draft, 0);
    assert.equal(worker.tasks.length, 2);
    assert.match(model.calls.find((c) => c.role === "writer")?.prompt ?? "", /\[A1-S1\] Source A1 \(https:\/\/example.org\/a1\)/);
    assert.match(model.calls.find((c) => c.role === "writer")?.prompt ?? "", /Final denoise\. VERDICT: READY_TO_CONCLUDE/);
  });

  it("excludes a source the worker claimed but never fetched or found", async () => {
    const clock = new FakeClock();
    const model = scriptedModel(clock, 1, "# R\n\nSeen [A1-S1]. Claimed [A1-S2].");
    const worker = new FakeWorker(() =>
      completedResult("text", [saved("https://seen.org/p", "Seen"), saved("https://claimed.org/p", "Claimed")], [fetchCall("https://seen.org/p/")]),
    );
    const harness = makeHarness(model, worker, clock);
    const outcome = await runResearch(INPUT, testConfig(), harness.deps, new AbortController().signal);
    assert.equal(outcome.status, "completed");
    assert.equal(outcome.report, "# R\n\nSeen [^1]. Claimed A1-S2.\n\n## Sources\n\n[^1]: [Seen](https://seen.org/p)");
    assert.deepEqual(
      outcome.state.registry.map((e) => [e.code, e.verified]),
      [
        ["A1-S1", true],
        ["A1-S2", false],
      ],
    );
    const writerPrompt = model.calls.find((c) => c.role === "writer")?.prompt ?? "";
    const registryBlock = /^<SOURCE REGISTRY>\n([\s\S]*?)^<\/SOURCE REGISTRY>/m.exec(writerPrompt)?.[1] ?? "";
    assert.match(registryBlock, /\[A1-S1\] Seen \(https:\/\/seen.org\/p\)/);
    assert.doesNotMatch(registryBlock, /Claimed/);
    // The worker's note still names the source, flagged so the writer knows it cannot be cited, and without a code to cite it by.
    assert.match(writerPrompt, /\[not citable\] Claimed \(https:\/\/claimed.org\/p\) - never seen by this worker/);
    assert.doesNotMatch(writerPrompt, /A1-S2/);
    const savedEvent = harness.events.find((e) => e.type === "source_saved");
    assert.deepEqual(savedEvent?.payload, { count: 2, verified: 1 });
  });

  it("writes the stop-and-write report early in the window, before an automatic salvage would", async () => {
    const clock = new FakeClock();
    const model = new FakeModel({
      brief: [briefText()],
      supervisor: [decision("CONTINUE_RESEARCH", ["Early"]), decision("CONTINUE_RESEARCH", ["Later"])],
      writer: ["# Early stop\n\nClaim [A1-S1]."],
    });
    // Only a few seconds pass per call: far below the 60% of the window an automatic salvage needs.
    model.onCall = () => clock.advanceMinutes(0.05);
    const controller = new AbortController();
    const worker = new FakeWorker(verifiedWorkerScript());
    worker.onStart = (task) => {
      if (task.agentId === 2) controller.abort();
    };
    const harness = makeHarness(model, worker, clock);
    const outcome = await runResearch({ ...INPUT, stopWritesReport: true }, testConfig({ windowMaxMinutes: 10, salvageFraction: 0.6 }), harness.deps, controller.signal);
    assert.equal(outcome.status, "partial");
    assert.equal(outcome.report, "# Early stop\n\nClaim [^1].\n\n## Sources\n\n[^1]: [Source A1](https://example.org/a1)");
    // Without findings there is nothing to write from, whatever the user asked.
    const bare = new FakeModel({ brief: [briefText()], supervisor: [decision("CONTINUE_RESEARCH", ["Only"])], writer: ["unused"] });
    const bareController = new AbortController();
    const bareWorker = new FakeWorker(verifiedWorkerScript());
    bareWorker.onStart = () => bareController.abort();
    const bareOutcome = await runResearch({ ...INPUT, stopWritesReport: true }, testConfig({}), makeHarness(bare, bareWorker, new FakeClock()).deps, bareController.signal);
    assert.equal(bareOutcome.status, "cancelled");
    assert.equal(bareOutcome.report, null);
  });

  it("writes a salvage report on abort when stopWritesReport is set, and starts no more workers", async () => {
    const clock = new FakeClock();
    // Four topics: the decision cap is maxParallel * 2, and maxParallel is 2 below.
    const topics = ["T1", "T2", "T3", "T4"];
    const model = new FakeModel({
      brief: [briefText()],
      supervisor: [decision("CONTINUE_RESEARCH", ["Early"]), decision("CONTINUE_RESEARCH", topics)],
      writer: ["# Salvage\n\nClaim [A1-S1]."],
    });
    model.onCall = () => clock.advanceMinutes(3.5);
    const controller = new AbortController();
    const worker = new FakeWorker(verifiedWorkerScript());
    worker.onStart = (task) => {
      if (task.agentId === 2) controller.abort();
    };
    const harness = makeHarness(model, worker, clock);
    const input = { ...INPUT, stopWritesReport: true };
    const outcome = await runResearch(input, testConfig({ maxParallel: 2, windowMaxMinutes: 10, salvageFraction: 0.6 }), harness.deps, controller.signal);
    assert.equal(outcome.status, "partial");
    assert.match(outcome.failure ?? "", /cancelled/);
    assert.equal(outcome.report, "# Salvage\n\nClaim [^1].\n\n## Sources\n\n[^1]: [Source A1](https://example.org/a1)");
    // Agents 1 and 2 held the two lanes when agent 2's start aborted the run; agents 3 to 5 were queued and never started.
    assert.deepEqual(
      worker.tasks.map((t) => t.agentId),
      [1, 2],
    );
    const round2 = outcome.state.rounds[1];
    assert.deepEqual(
      round2?.results.map((r) => r.status),
      ["cancelled", "cancelled", "cancelled", "cancelled"],
    );
    assert.equal(round2?.exit, "cancelled");
    const types = harness.events.map((e) => e.type);
    assert.ok(types.indexOf("run_cancelled") < types.indexOf("report_started"));
    assert.equal(types[types.length - 1], "run_completed");
    const writerCall = model.calls.find((c) => c.role === "writer");
    assert.equal(writerCall?.signal.aborted, false);
    assert.match(writerCall?.prompt ?? "", /Research was stopped before the supervisor concluded/);
  });

  it("returns cancelled with no report on abort without the flag", async () => {
    const clock = new FakeClock();
    const model = new FakeModel({ brief: [briefText()], supervisor: [decision("CONTINUE_RESEARCH", ["A", "B"])], writer: ["unused"] });
    // Past the salvage fraction (6 of 10 minutes) when the worker starts, but inside the window when the decision lands.
    model.onCall = () => clock.advanceMinutes(3.5);
    const controller = new AbortController();
    const worker = new FakeWorker(verifiedWorkerScript());
    worker.onStart = () => controller.abort();
    const harness = makeHarness(model, worker, clock);
    const outcome = await runResearch(INPUT, testConfig({ maxParallel: 1 }), harness.deps, controller.signal);
    assert.equal(outcome.status, "cancelled");
    assert.equal(outcome.report, null);
    assert.equal(model.counts.writer, 0);
    assert.equal(worker.tasks.length, 1);
    assert.equal(harness.events[harness.events.length - 1]?.type, "run_cancelled");
    assert.equal(outcome.state.phase, "done");
  });

  it("treats a dependency's cancelled failure like an aborted signal", async () => {
    const clock = new FakeClock();
    const model = new FakeModel({ brief: [new ResearchFailure("cancelled", "host shut down")] });
    const harness = makeHarness(model, new FakeWorker(), clock);
    const outcome = await runResearch(INPUT, testConfig(), harness.deps, new AbortController().signal);
    assert.equal(outcome.status, "cancelled");
    assert.equal(outcome.report, null);
  });

  it("ends partial with a failure when the writer returns the draft verbatim twice", async () => {
    const clock = new FakeClock();
    const draft = "# Draft\n\nOutline only.";
    const model = new FakeModel({
      brief: [briefText()],
      draft: [draft],
      supervisor: [decision("CONTINUE_RESEARCH", ["A"]), decision("RESEARCH_COMPLETE", [])],
      writer: [draft, `\n${draft}\n`],
    });
    model.onCall = () => clock.advanceMinutes(2);
    const worker = new FakeWorker(verifiedWorkerScript());
    const harness = makeHarness(model, worker, clock);
    const outcome = await runResearch(INPUT, testConfig({ draftFirst: true }), harness.deps, new AbortController().signal);
    assert.equal(outcome.status, "partial");
    assert.equal(outcome.report, null);
    assert.match(outcome.failure ?? "", /after two attempts: report is identical to the initial draft/);
    assert.match(outcome.failure ?? "", /Collected: a draft, 1 worker note\(s\), 1 citable source\(s\)/);
    assert.equal(model.counts.writer, 2);
    assert.equal(model.counts.draft, 1);
    assert.match(model.calls[model.calls.length - 1]?.prompt ?? "", /not a copy of the initial draft or outline/);
    assert.ok(harness.events.some((e) => e.type === "draft_started") && harness.events.some((e) => e.type === "draft_completed"));
    assert.equal(harness.events[harness.events.length - 1]?.type, "run_completed");
  });

  it("rejects a short refusal from the writer and fails outright when nothing was collected", async () => {
    const clock = new FakeClock();
    const model = new FakeModel({
      writer: ["I cannot help with that.", ""],
    });
    const harness = makeHarness(model, new FakeWorker(), clock);
    const resumeState = {
      ...researchingState(testConfig(), clock.now),
      phase: "writing" as const,
      loopExit: { salvage: false, reason: "test" },
    };
    const outcome = await runResearch(INPUT, testConfig(), harness.deps, new AbortController().signal, resumeState);
    assert.equal(outcome.status, "failed");
    assert.match(outcome.failure ?? "", /empty report/);
    assert.equal(harness.events[harness.events.length - 1]?.type, "run_failed");
  });

  it("fails the run on a fatal auth failure from the supervisor", async () => {
    const clock = new FakeClock();
    const model = new FakeModel({ brief: [briefText()], supervisor: [new ResearchFailure("auth", "login expired")] });
    const harness = makeHarness(model, new FakeWorker(), clock);
    const outcome = await runResearch(INPUT, testConfig(), harness.deps, new AbortController().signal);
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.failure, "auth: login expired");
    assert.equal(outcome.report, null);
    assert.equal(model.counts.supervisor, 1);
    const last = harness.events[harness.events.length - 1];
    assert.equal(last?.type, "run_failed");
    assert.equal(last?.payload.reason, "auth: login expired");
  });

  it("retries a transient supervisor failure once and goes on", async () => {
    const clock = new FakeClock();
    const model = new FakeModel({
      brief: [briefText()],
      supervisor: [new ResearchFailure("unavailable", "503"), decision("CONTINUE_RESEARCH", ["A"]), decision("RESEARCH_COMPLETE", [])],
      writer: [REPORT],
    });
    model.onCall = () => clock.advanceMinutes(2);
    const harness = makeHarness(model, new FakeWorker(verifiedWorkerScript()), clock);
    const outcome = await runResearch(INPUT, testConfig(), harness.deps, new AbortController().signal);
    assert.equal(outcome.status, "completed");
    assert.equal(outcome.state.rounds.length, 2);
  });

  it("falls back to the question as the brief after two unusable brief answers", async () => {
    const clock = new FakeClock();
    const model = new FakeModel({
      brief: ["no json", "{not json"],
      supervisor: [decision("CONTINUE_RESEARCH", ["Topic A"]), decision("RESEARCH_COMPLETE", []), decision("RESEARCH_COMPLETE", [])],
      writer: ["# Report\n\nNothing cited."],
    });
    const harness = makeHarness(model, new FakeWorker(() => completedResult("Uncited findings.", [])), clock);
    const outcome = await runResearch(INPUT, testConfig(), harness.deps, new AbortController().signal);
    assert.equal(outcome.state.brief, INPUT.question);
    assert.equal(outcome.state.targetLanguage, "English");
    assert.equal(model.counts.brief, 2);
    assert.match(model.calls[1]?.prompt ?? "", /did not contain a valid fenced JSON object/);
    const scoped = harness.events.find((e) => e.type === "scope_completed");
    assert.equal(scoped?.payload.fallback, true);
    // Nothing was cited, so the report stands, and the run says it ended without sources.
    assert.equal(outcome.status, "partial");
    assert.equal(outcome.state.noCitableSources, true);
    assert.equal(outcome.report, "# Report\n\nNothing cited.");
  });

  it("resumes from a checkpoint at the next round and emits run_resumed", async () => {
    const clock = new FakeClock();
    const model = scriptedModel(clock, 3);
    const controller = new AbortController();
    const worker = new FakeWorker(verifiedWorkerScript());
    worker.onStart = (task) => {
      if (task.agentId === 2) controller.abort();
    };
    const harness = makeHarness(model, worker, clock);
    const first = await runResearch(INPUT, testConfig(), harness.deps, controller.signal);
    assert.equal(first.status, "cancelled");
    // The last checkpoint before the abort holds one finished round and an unfinished second one.
    const checkpoint = harness.checkpoints.find((s) => s.rounds.length === 2 && s.rounds[1]?.endedAt === null) as ResearchRunState;
    assert.ok(checkpoint);
    const lastSeq = checkpoint.eventSeq;

    const model2 = new FakeModel({ supervisor: [decision("CONTINUE_RESEARCH", ["Resumed topic"]), decision("RESEARCH_COMPLETE", [])], writer: ["# R\n\n[A1-S1] and [A3-S1]."] });
    model2.onCall = () => clock.advanceMinutes(2);
    const worker2 = new FakeWorker(verifiedWorkerScript());
    const harness2 = makeHarness(model2, worker2, clock);
    const outcome = await runResearch(INPUT, testConfig({ maxRounds: 99 }), harness2.deps, new AbortController().signal, checkpoint);
    assert.equal(outcome.status, "completed");
    assert.equal(harness2.events[0]?.type, "run_resumed");
    assert.equal(harness2.events[0]?.seq, lastSeq + 1);
    assert.equal(harness2.events[0]?.payload.droppedRound, true);
    assert.equal(model2.counts.brief, 0);
    assert.deepEqual(
      outcome.state.rounds.map((r) => r.round),
      [1, 2, 3],
    );
    assert.equal(outcome.state.rounds[1]?.delegations[0]?.topic, "Resumed topic");
    assert.equal(outcome.state.rounds[1]?.delegations[0]?.agentId, 3);
    assert.equal(outcome.report, "# R\n\n[^1] and [^2].\n\n## Sources\n\n[^1]: [Source A1](https://example.org/a1)\n[^2]: [Source A3](https://example.org/a3)");
    assert.equal(outcome.state.config.maxRounds, testConfig().maxRounds);
  });

  it("emits every event with the run id and an increasing seq, in phase order", async () => {
    const clock = new FakeClock();
    const model = scriptedModel(clock, 1);
    const worker = new FakeWorker((task, _budgets, _signal, sink) => {
      sink.onToolCall(searchCall("q", [{ url: "https://example.org/a1", title: "A" }]));
      sink.onToolCall(fetchCall("https://example.org/a1"));
      sink.onProgress({ toolCalls: 2, searches: 1, reads: 1 });
      return completedResult(`(https://example.org/a${task.agentId})`, [saved("https://example.org/a1", "Source A1")], [searchCall("q", [{ url: "https://example.org/a1", title: "A" }])]);
    });
    const harness = makeHarness(model, worker, clock);
    const outcome = await runResearch(INPUT, testConfig({ draftFirst: true }), harness.deps, new AbortController().signal);
    assert.equal(outcome.status, "completed");
    harness.events.forEach((event, index) => {
      assert.equal(event.runId, "run-1");
      assert.equal(event.seq, index + 1);
    });
    const types = harness.events.map((e) => e.type);
    const expected: ResearchEventType[] = [
      "run_started",
      "scope_started",
      "scope_completed",
      "draft_started",
      "draft_completed",
      "supervisor_iteration",
      "delegation_started",
      "subagent_started",
      "worker_tool_call",
      "source_found",
      "worker_tool_call",
      "source_read",
      "source_saved",
      "subagent_completed",
      "supervisor_iteration",
      "report_started",
      "citations_validated",
      "run_completed",
    ];
    assert.deepEqual(types, expected);
    const toolCall = harness.events.find((e) => e.type === "worker_tool_call");
    assert.deepEqual(toolCall?.payload, { tool: "web_search", kind: "search" });
    assert.equal(toolCall?.agentId, 1);
    assert.equal(toolCall?.round, 1);
    assert.equal(harness.events.find((e) => e.type === "source_found")?.payload.count, 1);
    assert.equal(harness.events.find((e) => e.type === "scope_started")?.phase, "scoping");
    assert.equal(harness.events.find((e) => e.type === "report_started")?.phase, "writing");
    assert.equal(outcome.state.eventSeq, harness.events.length);
  });

  it("sums model and worker usage and never reads the host clock", async () => {
    const clock = new FakeClock();
    const model = scriptedModel(clock, 2);
    model.usagePerCall = 10;
    const harness = makeHarness(model, new FakeWorker(verifiedWorkerScript()), clock);
    const outcome = await runResearch(INPUT, testConfig(), harness.deps, new AbortController().signal);
    // brief + 3 supervisor + writer = 5 model calls at 10, plus 2 workers at 50.
    assert.equal(outcome.state.usage.totalTokens, 150);
    assert.equal(outcome.state.startedAt, "2026-09-26T12:00:00.000Z");
    assert.equal(outcome.state.researchDeadlineAt, "2026-09-26T12:10:00.000Z");
    for (const event of harness.events) assert.ok(event.at >= "2026-09-26T12:00:00.000Z" && event.at < "2026-09-26T13:00:00.000Z");
  });

  it("ends a salvage write when the host's hardStop fires", async () => {
    const clock = new FakeClock();
    const controller = new AbortController();
    const hardStop = new AbortController();
    let writerSignal: AbortSignal | null = null;
    const model = new FakeModel({
      brief: [briefText()],
      supervisor: [decision("CONTINUE_RESEARCH", ["Early"]), decision("CONTINUE_RESEARCH", ["Later"])],
      writer: [
        (request) =>
          new Promise<string>((_resolve, reject) => {
            writerSignal = request.signal;
            request.signal.addEventListener("abort", () => reject(new ResearchFailure("cancelled", "stopped")), { once: true });
            // The second stop lands while the salvage writer is still working.
            queueMicrotask(() => hardStop.abort({ type: "stop", writeReport: false }));
          }),
      ],
    });
    const worker = new FakeWorker(verifiedWorkerScript());
    worker.onStart = (task) => {
      if (task.agentId === 2) controller.abort({ type: "stop", writeReport: true });
    };
    const harness = makeHarness(model, worker, clock);
    harness.deps.hardStop = hardStop.signal;
    const outcome = await runResearch({ ...INPUT, stopWritesReport: true }, testConfig(), harness.deps, controller.signal);
    assert.equal(outcome.status, "cancelled");
    assert.equal(outcome.report, null);
    assert.equal(model.counts.writer, 1);
    assert.equal((writerSignal as AbortSignal | null)?.aborted, true, "the writer's signal followed the hard stop");
    assert.ok(harness.events.some((e) => e.type === "run_cancelled" && /salvage/.test(String(e.payload.reason))));
    assert.equal(outcome.state.phase, "done");
  });

  it("keeps the salvage exit on resume: a run resumed at the writing phase after a salvage still ends partial", async () => {
    const clock = new FakeClock();
    const model = new FakeModel({
      brief: [briefText()],
      supervisor: [decision("CONTINUE_RESEARCH", ["Good"]), decision("CONTINUE_RESEARCH", ["Bad one", "Bad two"])],
      writer: ["# Salvaged\n\nClaim [A1-S1]."],
    });
    model.onCall = () => clock.advanceMinutes(3);
    const worker = new FakeWorker((task) =>
      task.agentId === 1
        ? completedResult("useful findings (https://a.org)", [saved("https://a.org", "A")], [fetchCall("https://a.org")])
        : failedResult("timeout: worker hung", "timed_out"),
    );
    const harness = makeHarness(model, worker, clock);
    const first = await runResearch(INPUT, testConfig({ windowMaxMinutes: 10, salvageFraction: 0.6 }), harness.deps, new AbortController().signal);
    assert.equal(first.status, "partial");
    assert.match(first.failure ?? "", /stalled after 2 consecutive failed rounds/);
    assert.deepEqual(first.state.loopExit, { salvage: true, reason: first.failure });
    const checkpoint = harness.checkpoints.find((s) => s.phase === "writing") as ResearchRunState;
    assert.equal(checkpoint?.loopExit?.salvage, true, "the loop exit is checkpointed before the writer runs");

    const model2 = new FakeModel({ writer: ["# Salvaged again\n\nClaim [A1-S1]."] });
    const harness2 = makeHarness(model2, new FakeWorker(), clock);
    const resumed = await runResearch(INPUT, testConfig(), harness2.deps, new AbortController().signal, checkpoint);
    assert.equal(resumed.status, "partial");
    assert.equal(resumed.failure, first.failure);
    assert.equal(resumed.report, "# Salvaged again\n\nClaim [^1].\n\n## Sources\n\n[^1]: [A](https://a.org)");
    assert.match(model2.calls[0]?.prompt ?? "", /Research was stopped before the supervisor concluded/);
    assert.equal(model2.counts.supervisor, 0);
  });

  it("retries the writer only on a retryable failure, never on invalid_output", async () => {
    const clock = new FakeClock();
    const invalid = new FakeModel({
      brief: [briefText()],
      supervisor: [decision("CONTINUE_RESEARCH", ["A"]), decision("RESEARCH_COMPLETE", [])],
      writer: [new ResearchFailure("invalid_output", "muse exec printed no answer."), REPORT],
    });
    invalid.onCall = () => clock.advanceMinutes(2);
    const harness = makeHarness(invalid, new FakeWorker(verifiedWorkerScript()), clock);
    const outcome = await runResearch(INPUT, testConfig(), harness.deps, new AbortController().signal);
    assert.equal(invalid.counts.writer, 1, "an invalid_output is not retried");
    assert.equal(outcome.status, "partial");
    assert.equal(outcome.report, null);
    assert.match(outcome.failure ?? "", /^Final report generation failed: invalid_output: muse exec printed no answer/);

    const clock2 = new FakeClock();
    const flaky = new FakeModel({
      brief: [briefText()],
      supervisor: [decision("CONTINUE_RESEARCH", ["A"]), decision("RESEARCH_COMPLETE", [])],
      writer: [new ResearchFailure("timeout", "slow"), REPORT],
    });
    flaky.onCall = () => clock2.advanceMinutes(2);
    const harness2 = makeHarness(flaky, new FakeWorker(verifiedWorkerScript()), clock2);
    const retried = await runResearch(INPUT, testConfig(), harness2.deps, new AbortController().signal);
    assert.equal(flaky.counts.writer, 2, "a timeout gets the second attempt");
    assert.equal(retried.status, "completed");
  });

  it("fails, instead of writing an uncited salvage report, when only failure notes exist and the supervisor goes silent", async () => {
    const clock = new FakeClock();
    const model = new FakeModel({
      brief: [briefText()],
      supervisor: [decision("CONTINUE_RESEARCH", ["Empty", "Broken"]), "no json", "still nothing"],
      writer: ["# Uncited\n\nMade up."],
    });
    model.onCall = () => clock.advanceMinutes(2);
    const worker = new FakeWorker((task) => (task.agentId === 1 ? completedResult("", []) : failedResult("other: boom")));
    const harness = makeHarness(model, worker, clock);
    const outcome = await runResearch(INPUT, testConfig({ windowMaxMinutes: 10, salvageFraction: 0.1 }), harness.deps, new AbortController().signal);
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.report, null);
    assert.equal(model.counts.writer, 0, "nothing worth writing from, so the writer is never called");
    assert.match(outcome.failure ?? "", /supervisor decision failed \(no JSON object found\) with no findings to write from/);
    assert.equal(harness.events[harness.events.length - 1]?.type, "run_failed");
  });

  it("marks the run failed when the loop trips the breaker", async () => {
    const clock = new FakeClock();
    const model = new FakeModel({ brief: [briefText()], supervisor: [decision("CONTINUE_RESEARCH", ["A"])] });
    const worker = new FakeWorker(() => ({ status: "failed", findings: "", saved: [], observed: [], usage: null, error: "rate_limited: 429" }));
    const harness = makeHarness(model, worker, clock);
    const outcome = await runResearch(INPUT, testConfig(), harness.deps, new AbortController().signal);
    assert.equal(outcome.status, "failed");
    assert.match(outcome.failure ?? "", /rate-limit/);
    assert.equal(model.counts.writer, 0);
    assert.equal(harness.events[harness.events.length - 1]?.type, "run_failed");
  });
});

describe("supervisor decisions that do not parse", () => {
  it("researches the brief along default lines when the first decision is prose, and tells the supervisor next round", async () => {
    const clock = new FakeClock();
    const model = new FakeModel({
      brief: [briefText("Protein hydration thermodynamics")],
      supervisor: ["I would start by looking into hydration sites.", "Still just prose, sorry.", decision("RESEARCH_COMPLETE", [])],
      writer: ["# Report\n\nClaim [A1-S1]."],
    });
    model.onCall = () => clock.advanceMinutes(0.2);
    const worker = new FakeWorker(verifiedWorkerScript());
    const harness = makeHarness(model, worker, clock);
    const outcome = await runResearch(INPUT, testConfig({ maxParallel: 3, windowMinMinutes: 0.5 }), harness.deps, new AbortController().signal);
    assert.equal(outcome.status, "completed");
    assert.equal(worker.tasks.length, 3, "three default tasks ran in round 1");
    assert.match(worker.tasks[0]?.topic ?? "", /Map the landscape of: Protein hydration/);
    assert.equal(worker.tasks[0]?.discovery, true);
    assert.match(outcome.state.rounds[0]?.reflection ?? "", /no usable decision/);
    const third = model.calls.filter((c) => c.role === "supervisor")[2];
    assert.match(third?.prompt ?? "", /NOTE: your previous answer was not a valid decision/);
  });

  it("says why when a later decision fails with nothing found, and retries a transport failure once", async () => {
    const clock = new FakeClock();
    const failing = new ResearchFailure("invalid_output", "the control turn answered nothing");
    const model = new FakeModel({
      brief: [briefText()],
      supervisor: [failing, decision("CONTINUE_RESEARCH", ["T1"]), "prose", "prose again"],
      writer: ["unused"],
    });
    model.onCall = () => clock.advanceMinutes(0.2);
    // Round 1's worker fails outright; the retry round completes with nothing to show; then the decision fails.
    let calls = 0;
    const worker = new FakeWorker(() => (calls++ === 0 ? failedResult("other: boom") : completedResult("", [])));
    const outcome = await runResearch(INPUT, testConfig({ maxParallel: 1 }), makeHarness(model, worker, clock).deps, new AbortController().signal);
    assert.equal(outcome.status, "failed");
    assert.equal(model.counts.writer, 0);
    assert.match(outcome.failure ?? "", /supervisor decision failed \(no JSON object found\) with no findings to write from/);
    // The first supervisor call threw once and was tried again, which is where round 1's real decision came from.
    assert.equal(model.counts.supervisor, 4);
  });

  it("excludes offline pause downtime from elapsedMinutes on resume and validates finalized cited count", async () => {
    const clock = new FakeClock();
    const model1 = scriptedModel(clock, 3);
    const controller = new AbortController();
    const worker1 = new FakeWorker(verifiedWorkerScript());
    worker1.onStart = (task) => {
      if (task.agentId === 2) controller.abort();
    };
    const harness1 = makeHarness(model1, worker1, clock);
    const first = await runResearch(INPUT, testConfig({ windowMaxMinutes: 10 }), harness1.deps, controller.signal);
    assert.equal(first.status, "cancelled");
    const checkpoint = harness1.checkpoints.find((s) => s.rounds.length === 2 && s.rounds[1]?.endedAt === null)!;
    assert.ok(checkpoint);

    // Simulate 120 minutes of offline downtime before resume (far longer than windowMaxMinutes=10!)
    clock.advanceMinutes(120);
    const model2 = new FakeModel({
      supervisor: [decision("CONTINUE_RESEARCH", ["Post-resume topic"]), decision("RESEARCH_COMPLETE", [])],
      writer: ["# Report\n\nUses [A1-S1] only."],
    });
    const harness2 = makeHarness(model2, new FakeWorker(verifiedWorkerScript()), clock);
    const resumed = await runResearch(INPUT, testConfig({ windowMaxMinutes: 10 }), harness2.deps, new AbortController().signal, checkpoint);
    assert.equal(resumed.status, "completed");
    assert.ok((resumed.state.pausedMs ?? 0) >= 119 * 60_000, "offline downtime must be recorded in pausedMs");
    assert.equal(resumed.state.noCitableSources, undefined, "report cited a valid source");
    const validated = harness2.events.find((e) => e.type === "citations_validated");
    assert.equal(validated?.payload.cited, 1);
  });
});
