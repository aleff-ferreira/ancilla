import { strict as assert } from "node:assert";
import { it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { ProviderAccountRecord } from "@ancilla/daemon";
import { FakeHost, flush } from "../src/assistant/eval/fakeHost.js";
import { AssistantService } from "../src/assistant/service.js";
import { migrate, rollbackTo } from "../src/assistant/schema.js";
import { MemoryStore } from "../src/assistant/store.js";
import { VoiceTools } from "../src/voice/tools.js";
import { assignmentIntent, resolveWorker, voiceWorkers } from "../src/voice/worker-routing.js";

function account(id: string, name: string, model: string, base: string): ProviderAccountRecord {
  return { id, providerId: "api", name, defaultModelId: model, apiBaseUrl: base, apiKind: "openai", customModels: [model],
    runtimeOverride: null, binaryPath: null, customArgs: [], secretKeyId: null, stripAmbientKeys: true, createdAt: "", lastUsedAt: null };
}
const ink = account("i", "Inkling", "ancilla-inkling", "http://127.0.0.1:8082/v1");
const nari = account("n", "NariQ", "ancilla-qwen38-nariq-25", "http://localhost:8083/v1");
const remote = account("h", "Hosted", "external-model", "https://worker.example/v1");
const workers = voiceWorkers([ink, nari, remote]);

it("interprets English assignments, corrections, dependencies and ambiguous names", () => {
  const routes = (s: string) => {
    const result = assignmentIntent(s, workers);
    assert.ok(result && "assignments" in result);
    return result.assignments.map((a) => [a.worker.accountId, a.goal, a.dependsOn]);
  };
  assert.deepEqual(routes("Please ask Inkling to count the pages, actually use Nari Q."), [["n", "count the pages", []]]);
  assert.deepEqual(routes("Have Nari summarize the notes, then ask Inkling to check the result."), [["n", "summarize the notes", []], ["i", "check the result", [0]]]);
  assert.deepEqual(routes("Ask Inkling and Nari to list two colors."), [["i", "list two colors", []], ["n", "list two colors", []]]);
  assert.deepEqual(routes("Ask Inkling-2-Mini to sort the list."), [["i", "sort the list", []]]);
  assert.deepEqual(routes("Assign this task to Qwen3.8-27B-NariQ-GGUF: sort the list."), [["n", "sort the list", []]]);
  const otherQwen = account("q", "Local baseline", "Qwen3.8-27B-UD-IQ4_XS", "http://localhost:8089/v1");
  assert.match(String(resolveWorker("Qwen", voiceWorkers([nari, otherQwen]))), /Which Qwen/);
  const ambiguous = assignmentIntent("Start a background task to sort words using Qwen.", voiceWorkers([ink, nari, otherQwen]));
  assert.ok(ambiguous && "problem" in ambiguous && /Which Qwen/.test(ambiguous.problem));
  assert.deepEqual(routes("Assign a summary of the minutes to Hosted."), [["h", "a summary of the minutes", []]]);
  assert.deepEqual(routes("Pleas NariQ to list three shapes."), [["n", "list three shapes", []]]);
  assert.deepEqual(routes("Start a background task to calculate 18 times 4."), [["i", "calculate 18 times 4", []]]);
  assert.deepEqual(routes("Please run a background job for NariQ to sort three words."), [["n", "sort three words", []]]);
  assert.deepEqual(routes("Queue a background task to sort three words using NariQ."), [["n", "sort three words", []]]);
  assert.deepEqual(assignmentIntent("Start a background task to ask Raven to sort the words.", workers), { problem: "I don't have a configured worker named Raven." });
  assert.equal(assignmentIntent("How do I start a background task to sort words?", workers), null);
  assert.equal(assignmentIntent("Start a background task to sort three words.", []), null);
  assert.equal(assignmentIntent("What does Nari do?", workers), null);
  assert.equal(assignmentIntent("Ask me to review the answer.", workers), null);
  assert.equal(assignmentIntent("Use the control_app tool with the end_call action to disconnect us.", workers), null);
  assert.equal(assignmentIntent("Use your call controls to mute me.", workers), null);
  assert.match(String(resolveWorker("Nari", [...workers, ...voiceWorkers([{ ...nari, id: "other" }])])), /Which/);
  assert.deepEqual(assignmentIntent("Ask Raven to sort the list", []), { problem: "I don't have a configured worker named Raven." });
});

it("recognizes the spoken NariQ name in a delegation and preserves exact worker and task names", () => {
  const request = "Ask Nariku to spell Nariku.";
  const spoken = assignmentIntent(request, workers, "voice");
  assert.ok(spoken && "assignments" in spoken);
  assert.equal(spoken.assignments[0]?.worker.accountId, nari.id);
  assert.equal(spoken.assignments[0]?.goal, "spell Nariku");
  assert.deepEqual(assignmentIntent(request, workers, "text"), { problem: "I don't have a configured worker named Nariku." });
  assert.equal(assignmentIntent("What does Nariku mean?", workers, "voice"), null);

  const exact = account("exact", "Nariku", "another-model", "http://localhost:8099/v1");
  const named = assignmentIntent(request, voiceWorkers([nari, exact]), "voice");
  assert.ok(named && "assignments" in named);
  assert.equal(named.assignments[0]?.worker.accountId, exact.id);
});

it("pins both steps to different sessions and replays the same spoken request only once", async () => {
  const db = MemoryStore.open(":memory:");
  db.saveProfile({ enabled: true });
  const host = new FakeHost({ t: Date.now() });
  const assistant = new AssistantService(db, { host, log() {}, emit() {}, now: () => Date.now() });
  const runner = new VoiceTools({ assistant, project: () => null, conversationId: "call1", lang: () => "en", workers: () => workers });
  try {
    const words = "Ask Nari to list two colors, then ask Inkling to put them in alphabetical order";
    const receipt = await runner.assignNamed(words, 1, "request1");
    assert.match(receipt?.text ?? "", /Assigned to NariQ and Inkling/);
    await runner.assignNamed(words, 2, "request1");
    assert.equal(assistant.tasks.list("active", 20).length, 1);
    const task = assistant.tasks.voiceRequest(JSON.stringify(["call1", "request1"]))!;
    await assistant.executive!.tick();
    await flush();
    const first = host.turns[0]!;
    assert.ok(first);
    assert.match(first.text, /Follow the user's response format exactly/);
    assert.doesNotMatch(first.text, /name any file you created/);
    host.fire(first.sessionId, "item/completed", { turnId: first.turnId, item: { kind: "agentMessage", id: "a", text: "green and blue" } });
    host.finish(first.turnId);
    await flush();
    const steps = assistant.tasks.steps(task.id);
    assert.deepEqual(steps.map((s) => s.worker?.modelId), [nari.defaultModelId, ink.defaultModelId]);
    assert.equal(steps[0]!.workerSessionId, first.sessionId);
    assert.notEqual(steps[0]!.workerSessionId, steps[1]!.workerSessionId);
    assert.equal(host.turns.length, 2);
    assert.match(host.turns[1]!.text, /green and blue/);
    host.finish(host.turns[1]!.turnId);
    await flush();
    assert.equal(assistant.tasks.require(task.id).status, "unverified");
    const implicitHosted = await runner.run({ id: "agent", name: "delegate_task", arguments: JSON.stringify({ worker: "Hosted", goal: "list colors" }) });
    assert.equal(implicitHosted.ok, false);
    assert.equal(host.turns.length, 2);
  } finally {
    assistant.close();
  }
});

it("queues an unavailable named worker without calling a different one", async () => {
  const db = MemoryStore.open(":memory:");
  db.saveProfile({ enabled: true });
  const host = new FakeHost({ t: Date.now() });
  host.reachable = { ok: false, reason: "offline" };
  let fallbackCalls = 0;
  const assistant = new AssistantService(db, { host, log() {}, emit() {}, fallbackRead: {
    available: () => ({ ok: true }), run: async () => { fallbackCalls++; return { ok: true, answer: "other provider" }; },
  } });
  const runner = new VoiceTools({ assistant, project: () => null, conversationId: "offline", lang: () => "en", workers: () => workers });
  try {
    await runner.assignNamed("Ask Nari to list a color.", 1);
    await assistant.executive!.tick();
    await flush();
    const task = assistant.tasks.list("active", 10)[0]!;
    assert.equal(task.status, "waiting");
    assert.match(task.reason, /NariQ.*offline/);
    assert.equal(assistant.tasks.steps(task.id)[0]?.worker?.modelId, nari.defaultModelId);
    assert.equal(fallbackCalls, 0);
    assert.equal(host.turns.length, 0);
  } finally {
    assistant.close();
  }
});

it("uses a qualified local specialist for its category and honors an explicit override", async () => {
  const db = MemoryStore.open(":memory:");
  db.saveProfile({ enabled: true });
  const host = new FakeHost({ t: Date.now() });
  const assistant = new AssistantService(db, { host, log() {}, emit() {} });
  const registry = voiceWorkers([ink, nari, remote], [], { documents: nari.defaultModelId!, code: remote.defaultModelId! });
  const runner = new VoiceTools({ assistant, project: () => null, conversationId: "choice", lang: () => "en", workers: () => registry });
  try {
    const auto = await runner.run({ id: "a", name: "delegate_task", arguments: JSON.stringify({ goal: "Summarize the document" }) });
    assert.ok(auto.ok);
    const autoTask = assistant.tasks.list("active", 10).find((t) => t.goal === "Summarize the document")!;
    assert.equal(assistant.tasks.steps(autoTask.id)[0]?.worker?.modelId, nari.defaultModelId);
    assert.match((await runner.assignNamed("Ask Inkling to summarize the document", 2))!.text, /Assigned to Inkling/);
    const manual = assistant.tasks.voiceRequest(JSON.stringify(["choice", 2]))!;
    assert.equal(assistant.tasks.steps(manual.id)[0]?.worker?.modelId, ink.defaultModelId);
    const code = await runner.run({ id: "c", name: "delegate_task", arguments: JSON.stringify({ goal: "Review the function" }) });
    assert.ok(code.ok);
    const codeTask = assistant.tasks.list("active", 10).find((t) => t.goal === "Review the function")!;
    assert.equal(assistant.tasks.steps(codeTask.id)[0]?.worker?.modelId, ink.defaultModelId);
    await assistant.executive!.tick();
    await flush();
  } finally {
    assistant.close();
  }
});

it("rolls worker assignments back to the previous schema and preserves legacy tasks", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA foreign_keys=ON");
    migrate(db, 10);
    const columns = (table: string) => db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
    migrate(db, 11);
    assert.ok(columns("task_steps").includes("worker_target"));
    assert.ok(columns("tasks").includes("voice_request_key"));
    rollbackTo(db, 10);
    assert.ok(!columns("task_steps").includes("worker_session_id"));
    assert.ok(!columns("tasks").includes("voice_request_key"));
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(migrate(db, 11), 11);
  } finally {
    db.close();
  }
});
