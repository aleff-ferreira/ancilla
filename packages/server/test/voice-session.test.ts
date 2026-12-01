import { directLiveAction } from "../src/voice/live-controls.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChatMessage } from "../src/voice/brain.js";
import { summarize } from "../src/voice/metrics.js";
import { makeRig, type Reply, type Rig } from "../src/voice/testing.js";

const SENTENCES: Record<number, string> = {
  1: "What time is it?",
  2: "No wait, I meant something else.",
  3: "mm-hm",
  4: "I want to book a flight and",
  5: "to Lisbon next week.",
  6: "Stop.",
  7: "Hello there.",
  8: "Remind me to call mom.",
  9: "Que horas são?",
  10: "I wanted to ask you about the deployment",
  11: "the one from last Tuesday",
  12: "and what the logs said",
};

const LONG =
  "Here is the whole story from the start. First there was a small town by the river with one road in and one road out. " +
  "Then a railway came and the town grew quickly into a city. After that the river was bridged in three places for carts. " +
  "Many years later the railway closed and the bridges were turned into parks. Today people walk across them every evening.";

const lastUser = (messages: ChatMessage[]): string => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as ChatMessage;
    // The person's own words: what comes before them in the message (notes, the time of day) is not what they said.
    if (m.role === "user") return m.rawUserText ?? m.content;
  }
  return "";
};

function simple(extra: Partial<Record<string, Reply>> = {}): (messages: ChatMessage[]) => Reply {
  return (messages) => {
    const text = lastUser(messages);
    for (const [key, reply] of Object.entries(extra)) if (text.endsWith(key) && reply) return reply;
    if (text.includes("time")) return { ttftMs: 300, text: "It is three o'clock. Anything else?" };
    if (text.includes("Que horas")) return { ttftMs: 300, text: "São três horas. Mais alguma coisa?" };
    return { ttftMs: 300, text: "Okay, got it." };
  };
}

async function finished(rig: Rig, count = 1, limit = 30_000): Promise<void> {
  assert.ok(await rig.client.until(() => rig.client.of("speak_end").length >= count && rig.session.snapshot().agent === "idle", limit), `speech ended (${rig.client.of("speak_end").length} of ${count})`);
}

const heardTypes = (rig: Rig): string[] => rig.client.messages.map((m) => m.msg.type);

describe("a call that answers", () => {
  it("opens, hears a question, answers it aloud in under a second and goes back to listening", async () => {
    const rig = await makeRig({ sentences: SENTENCES, script: simple() });
    assert.equal(rig.client.of("ready").length, 1);
    assert.equal(rig.client.of("state")[0]?.msg.state, "listening");
    await rig.client.quiet(300);
    await rig.client.speak(1, 1200);
    await rig.client.quiet(100);
    await finished(rig);
    const user = rig.client.of("user");
    assert.equal(user.length, 1);
    assert.equal(user[0]?.msg.text, "What time is it?");
    assert.equal(user[0]?.msg.source, "voice");
    const said = rig.tts.said.map((s) => s.text);
    assert.deepEqual(said, ["It is three o'clock.", "Anything else?"]);
    const metrics = rig.client.of("metrics")[0]?.msg.metrics;
    assert.ok(metrics, "metrics were reported");
    assert.ok(metrics.endpointMs !== null && metrics.endpointMs >= 450 && metrics.endpointMs <= 560, `endpoint ${metrics.endpointMs}`);
    assert.ok(metrics.firstAudioMs !== null && metrics.firstAudioMs >= 700 && metrics.firstAudioMs <= 1000, `first audio ${metrics.firstAudioMs} ms after the person stopped`);
    assert.deepEqual(rig.session.snapshot().history, [
      { role: "user", content: "What time is it?" },
      { role: "assistant", content: "It is three o'clock. Anything else?" },
    ]);
    assert.deepEqual(rig.host.records.map((r) => [r.role, r.source]), [["user", "voice"], ["assistant", "voice"]]);
    assert.equal(rig.client.of("state").at(-1)?.msg.state, "listening");
    assert.equal(rig.asr.openStreams, 0, "no recogniser stream is left open");
    assert.equal(rig.asr.streams[0]?.flushes, 1, "the recogniser was asked for its last words when the person went quiet, once");
  });

  it("puts the notes that bear on the question in front of it, and never in the history", async () => {
    const rig = await makeRig({ sentences: SENTENCES, script: simple() });
    rig.host.memory = "Notes: the user's deploy branch is main.";
    await rig.client.speak(1, 1000);
    await rig.client.quiet(100);
    await finished(rig);
    const request = rig.brain.requests[0];
    assert.ok(request);
    const content = (request.messages.at(-1) as { content: string }).content;
    assert.ok(content.startsWith("Notes: the user's deploy branch is main."));
    assert.ok(content.endsWith("What time is it?"));
    assert.equal((rig.session.snapshot().history[0] as { content: string }).content, "What time is it?");
    assert.deepEqual(rig.host.contexts, [{ text: "What time is it?", source: "voice" }]);
  });

  it("speaks Portuguese back to a person who speaks it", async () => {
    const rig = await makeRig({ sentences: SENTENCES, script: simple() });
    await rig.client.speak(9, 1200);
    await rig.client.quiet(100);
    await finished(rig);
    assert.ok(rig.tts.said.length >= 1);
    assert.ok(rig.tts.said.every((s) => s.voice === "pt-1"), JSON.stringify(rig.tts.said));
  });

  it("keeps its first-audio latency inside a budget over many turns", async () => {
    const rig = await makeRig({ sentences: SENTENCES, script: simple(), asrFinalMs: 60, ttsLatencyMs: 80 });
    const totals: number[] = [];
    for (let i = 0; i < 8; i++) {
      await rig.client.speak(1, 900 + i * 40);
      await rig.client.quiet(100);
      await finished(rig, i + 1);
      await rig.client.quiet(300);
    }
    for (const m of rig.client.of("metrics")) if (m.msg.metrics.totalMs !== null && m.msg.metrics.firstAnswerAudioMs !== undefined) totals.push(m.msg.metrics.firstAnswerAudioMs);
    const s = summarize(totals);
    assert.equal(s.n, 8);
    assert.ok((s.p50 as number) <= 1000 && (s.p95 as number) <= 1100, `p50 ${s.p50} p95 ${s.p95} ms`);
  });
});

describe("being interrupted", () => {
  async function talking(): Promise<Rig> {
    const rig = await makeRig({
      sentences: SENTENCES,
      script: (messages) => (lastUser(messages).includes("Stop") || lastUser(messages).includes("Hello") ? { ttftMs: 200, text: "Okay." } : { ttftMs: 250, text: LONG }),
    });
    await rig.client.speak(1, 900);
    await rig.client.quiet(100);
    assert.ok(await rig.client.until(() => rig.client.playbackActive, 5000), "the assistant began to speak");
    await rig.client.quiet(2000);
    return rig;
  }

  it("stops within a third of a second of the person saying stop, and remembers only what was heard", async () => {
    const rig = await talking();
    const before = rig.client.sched.now();
    await rig.client.speak(6, 500);
    const duck = rig.client.of("duck").find((d) => d.at >= before && d.msg.on);
    const cut = rig.client.of("interrupted")[0];
    assert.ok(duck, "the voice was lowered first");
    assert.ok(cut, "and stopped");
    assert.ok(cut.at - before <= 420, `stopped ${cut.at - before} ms after the person began`);
    assert.ok(duck.at <= cut.at);
    const full = rig.tts.said.map((s) => s.text).join(" ");
    assert.ok(cut.msg.heard.length > 0 && cut.msg.heard.length < full.length, `heard "${cut.msg.heard}"`);
    assert.ok(full.startsWith(cut.msg.heard.slice(0, 20)));
    await rig.client.quiet(100);
    assert.equal(rig.client.playbackActive, false, "the speakers were emptied");
    await finished(rig, 1);
    const second = rig.brain.requests[1];
    assert.ok(second, "the interruption was answered");
    const assistant = second.messages.filter((m) => m.role === "assistant");
    assert.equal(assistant.length, 1);
    assert.ok((assistant[0] as { content: string }).content.endsWith("[the user interrupted here]"));
    assert.ok(!(assistant[0] as { content: string }).content.includes("walk across them every evening"), "what was never said is not remembered");
    const entry = rig.host.records.find((r) => r.interrupted);
    assert.ok(entry && entry.heard === cut.msg.heard);
  });

  it("is not interrupted by a sound of listening", async () => {
    const rig = await talking();
    await rig.client.speak(3, 300);
    await rig.client.quiet(600);
    assert.equal(rig.client.of("interrupted").length, 0);
    const ducks = rig.client.of("duck").map((d) => d.msg.on);
    assert.deepEqual(ducks, [true, false]);
    assert.equal(rig.client.playbackActive, true, "it is still talking");
    await finished(rig);
    assert.equal(rig.client.of("user").length, 1, "no turn was made of it");
  });

  it("is not interrupted by its own voice coming back through the microphone", async () => {
    const rig = await talking();
    rig.client.echoAmp = 0.04;
    await rig.client.quiet(5000);
    assert.equal(rig.client.of("interrupted").length, 0);
    assert.equal(rig.client.of("duck").length, 0);
    rig.client.echoAmp = 0;
    await finished(rig);
  });

  it("gives way to a longer interruption that is not a stop word, and answers it", async () => {
    const rig = await makeRig({ sentences: SENTENCES, script: (m) => (lastUser(m).includes("something else") ? { ttftMs: 200, text: "Sure, what else?" } : { ttftMs: 250, text: LONG }) });
    await rig.client.speak(1, 900);
    await rig.client.quiet(100);
    await rig.client.until(() => rig.client.playbackActive, 5000);
    await rig.client.quiet(1500);
    await rig.client.speak(2, 1800);
    assert.equal(rig.client.of("interrupted").length, 1);
    await rig.client.quiet(100);
    await finished(rig);
    assert.equal(rig.client.of("user").at(-1)?.msg.text, "No wait, I meant something else.");
    assert.equal(rig.tts.said.at(-1)?.text, "Sure, what else?");
  });

  it("is interrupted by typing", async () => {
    const rig = await talking();
    rig.client.send({ type: "text", text: "Hello there." });
    await rig.client.quiet(200);
    assert.equal(rig.client.of("interrupted").length, 1);
    assert.equal(rig.client.of("user").at(-1)?.msg.source, "text");
    await finished(rig);
    assert.equal(rig.tts.said.at(-1)?.text, "Okay.");
  });
});

describe("a person who pauses to think", () => {
  it("is not cut off in the middle of a sentence", async () => {
    const rig = await makeRig({ sentences: SENTENCES, script: simple() });
    await rig.client.speak(4, 1400);
    await rig.client.quiet(1000);
    await rig.client.speak(5, 1500);
    await rig.client.quiet(100);
    await finished(rig);
    const user = rig.client.of("user");
    assert.equal(user.length, 1, "one turn, not two");
    assert.equal(user[0]?.msg.text, "I want to book a flight and to Lisbon next week.");
    assert.equal(rig.brain.requests.length, 1);
  });

  it("is continued, not answered twice, when they go on a moment after the turn was thought to be over", async () => {
    const rig = await makeRig({ sentences: SENTENCES, script: (m) => ({ ttftMs: 1200, text: lastUser(m).includes("Lisbon") ? "Lisbon, noted." : "One answer." }) });
    await rig.client.speak(8, 1500);
    await rig.client.quiet(900);
    await rig.client.speak(5, 1500);
    await rig.client.quiet(100);
    await finished(rig);
    const user = rig.client.of("user");
    assert.equal(user.length, 2, "the first reading, then the turn carried on");
    assert.equal(user[0]?.msg.text, "Remind me to call mom.");
    assert.equal(user[1]?.msg.text, "Remind me to call mom. to Lisbon next week.");
    assert.equal(user[1]?.msg.turn, user[0]?.msg.turn, "under the same number");
    assert.equal(rig.brain.aborted, 1, "the first reply was dropped");
    assert.equal(rig.session.snapshot().turns, 1);
    assert.deepEqual(rig.tts.said.map((s) => s.text), ["Lisbon, noted."]);
    assert.equal(rig.session.snapshot().history.filter((m) => m.role === "user").length, 1);
  });
});

describe("a model that is slow, fails, or uses tools", () => {
  it("covers a long wait with a short phrase, once, and then answers", async () => {
    const rig = await makeRig({ sentences: SENTENCES, script: () => ({ ttftMs: 3600, text: "It is three o'clock." }) });
    await rig.client.speak(1, 900);
    await rig.client.quiet(100);
    await finished(rig);
    const said = rig.tts.said.map((s) => s.text);
    assert.equal(said.length, 2, JSON.stringify(said));
    assert.ok(["One moment.", "Let me think.", "Let me check.", "Give me a second."].includes(said[0] as string));
    assert.equal(said[1], "It is three o'clock.");
    const first = rig.client.of("speaking")[0];
    assert.ok(first && first.at - (rig.client.of("user")[0]?.at ?? 0) >= 1400 && first.at - (rig.client.of("user")[0]?.at ?? 0) <= 1700, "after about a second and a half");
    assert.ok((rig.session.snapshot().history[1] as { content: string }).content.endsWith("It is three o'clock."));
  });

  it("says nothing extra when the model is quick", async () => {
    const rig = await makeRig({ sentences: SENTENCES, script: () => ({ ttftMs: 200, text: "It is three o'clock." }) });
    await rig.client.speak(1, 900);
    await rig.client.quiet(100);
    await finished(rig);
    assert.deepEqual(rig.tts.said.map((s) => s.text), ["It is three o'clock."]);
  });

  it("apologises when the model fails and carries on with the next turn", async () => {
    let n = 0;
    const rig = await makeRig({ sentences: SENTENCES, script: () => (++n === 1 ? { ttftMs: 100, error: "The model answered 503" } : { ttftMs: 200, text: "Okay, got it." }) });
    await rig.client.speak(1, 900);
    await rig.client.quiet(100);
    await finished(rig);
    assert.match(rig.tts.said[0]?.text ?? "", /Sorry, I lost my train of thought/);
    assert.equal(rig.client.of("notice").length, 1);
    await rig.client.speak(7, 900);
    await rig.client.quiet(100);
    await finished(rig, 2);
    assert.equal(rig.tts.said.at(-1)?.text, "Okay, got it.");
  });

  it("shows what the model says about itself on the card, and goes on answering", async () => {
    const rig = await makeRig({ sentences: SENTENCES, script: () => ({ ttftMs: 100, notice: "Muse would not put this thread on muse-wonder-1.0: not offered. It answers on the model the thread already has.", text: "Okay, got it." }) });
    await rig.client.speak(1, 900);
    await rig.client.quiet(100);
    await finished(rig);
    assert.deepEqual(rig.tts.said.map((s) => s.text), ["Okay, got it."], "the answer is said, with no apology");
    const notices = rig.client.of("notice");
    assert.equal(notices.length, 1);
    assert.match((notices[0]?.msg as { text: string }).text, /It answers on the model the thread already has\.$/);
    assert.equal((notices[0]?.msg as { level: string }).level, "warn");
  });

  it("runs a tool, says what it is doing, and goes on with the result", async () => {
    let n = 0;
    const rig = await makeRig({
      sentences: SENTENCES,
      script: () => (++n === 1 ? { ttftMs: 200, tool: { name: "delegate_task", args: { goal: "call mom" } } } : { ttftMs: 150, text: "I will tell you when it is done." }),
    });
    rig.host.toolList = [{ name: "delegate_task", description: "Start work in the background.", parameters: { type: "object" } }];
    await rig.client.speak(8, 1200);
    await rig.client.quiet(100);
    await finished(rig);
    assert.equal(rig.host.toolCalls.length, 1);
    assert.equal(rig.host.toolCalls[0]?.name, "delegate_task");
    assert.deepEqual(rig.tts.said.map((s) => s.text), ["Starting that now.", "I will tell you when it is done."]);
    const second = rig.brain.requests[1];
    assert.ok(second && second.messages.some((m) => m.role === "tool" && m.content === "done"), "the model was given the result");
    assert.ok(rig.brain.requests[0]?.tools.some((t) => t.name === "delegate_task"));
  });
});

describe("saying something nobody asked for", () => {
  it("waits for a lull, and then says it once", async () => {
    const rig = await makeRig({ sentences: SENTENCES, script: simple() });
    await rig.client.quiet(600);
    rig.host.emit({ id: "t1", kind: "task", title: "Weekly report", status: "done", say: "Your weekly report is ready.", needsUser: false });
    assert.equal(rig.client.of("task").length, 1, "the screen is told at once");
    await rig.client.quiet(1500);
    assert.equal(rig.tts.said.length, 0, "not yet");
    await rig.client.quiet(1400);
    assert.deepEqual(rig.tts.said.map((s) => s.text), ["Your weekly report is ready."]);
    await finished(rig);
    await rig.client.quiet(6000);
    assert.equal(rig.tts.said.length, 1, "and not again");
  });

  it("does not speak over the person or over itself", async () => {
    const rig = await makeRig({ sentences: SENTENCES, script: simple() });
    await rig.client.speak(1, 1000);
    rig.host.emit({ id: "t2", kind: "notice", title: "Backup", status: "done", say: "The backup finished.", needsUser: false });
    await rig.client.quiet(100);
    await rig.client.until(() => rig.client.of("speak_end").length >= 1, 30_000);
    assert.equal(rig.tts.said.some((s) => s.text === "The backup finished."), false, "the answer came first");
    await rig.client.quiet(3200);
    assert.equal(rig.tts.said.at(-1)?.text, "The backup finished.");
  });

  const hello = { type: "hello", v: 1, mode: "hands-free", lang: null, echoCancelled: true, resume: null, thread: null } as const;
  const NEWS = "While you were away: Weekly report is done.";

  it("opens with the news that was waiting, once, after a moment's quiet", async () => {
    const rig = await makeRig({ sentences: SENTENCES, script: simple(), open: false });
    rig.host.openingText = NEWS;
    await rig.session.start(hello);
    await rig.client.quiet(1500);
    assert.equal(rig.tts.said.length, 0, "not at once: the person may want to speak first");
    await rig.client.quiet(1500);
    assert.equal(rig.tts.said.map((s) => s.text).join(" "), NEWS);
    await finished(rig);
    assert.deepEqual(rig.host.records.map((r) => [r.role, r.source, r.text]), [["assistant", "event", NEWS]], "kept in the conversation, so that it is not said again");
    await rig.client.quiet(6000);
    assert.equal(rig.tts.said.map((s) => s.text).join(" "), NEWS, "and not again");
  });

  it("does not open with it when the person speaks first", async () => {
    const rig = await makeRig({ sentences: SENTENCES, script: simple(), open: false });
    rig.host.openingText = NEWS;
    await rig.session.start(hello);
    await rig.client.speak(1, 1000);
    await rig.client.quiet(100);
    await finished(rig);
    await rig.client.quiet(6000);
    assert.equal(rig.tts.said.some((s) => /While you were away/.test(s.text)), false, "they chose the topic; the news is not laid over it");
  });

  it("opens without news when the host cannot say what is waiting", async () => {
    const rig = await makeRig({ sentences: SENTENCES, script: simple(), open: false });
    rig.host.opening = () => {
      throw new Error("the tasks could not be read");
    };
    await rig.session.start(hello);
    assert.equal(rig.client.of("ready").length, 1, "the call opened");
    await rig.client.quiet(6000);
    assert.equal(rig.tts.said.length, 0);
    assert.ok(rig.logs.some((l) => /could not be read/.test(l)));
  });

  it("shows a task without saying it when there is nothing to say", async () => {
    const rig = await makeRig({ sentences: SENTENCES, script: simple() });
    rig.host.emit({ id: "t3", kind: "task", title: "Index", status: "running", say: null, needsUser: false });
    await rig.client.quiet(6000);
    assert.equal(rig.client.of("task").length, 1);
    assert.equal(rig.tts.said.length, 0);
  });
});

describe("controls, modes and the end", () => {
  it("hears nothing while muted and goes on when unmuted", async () => {
    const rig = await makeRig({ sentences: SENTENCES, script: simple() });
    rig.client.send({ type: "mute", on: true });
    await rig.client.speak(1, 1200);
    await rig.client.quiet(1000);
    assert.equal(rig.client.of("user").length, 0);
    rig.client.send({ type: "mute", on: false });
    await rig.client.quiet(100);
    await rig.client.speak(1, 1200);
    await rig.client.quiet(100);
    await finished(rig);
    assert.equal(rig.client.of("user").length, 1);
  });

  it("works by push to talk without listening for a pause", async () => {
    const rig = await makeRig({ sentences: SENTENCES, script: simple(), mode: "push-to-talk" });
    await rig.client.speak(1, 800);
    assert.equal(rig.client.of("user").length, 0, "nothing is heard while the button is up");
    rig.client.send({ type: "ptt", down: true });
    await rig.client.quiet(40);
    await rig.client.speak(1, 1000);
    rig.client.send({ type: "ptt", down: false });
    await rig.client.quiet(100);
    await finished(rig);
    assert.equal(rig.client.of("user")[0]?.msg.text, "What time is it?");
  });

  it("answers a ping and ends cleanly: nothing left running, nothing sent after", async () => {
    const rig = await makeRig({ sentences: SENTENCES, script: simple() });
    rig.client.send({ type: "ping", t: 7 });
    assert.deepEqual(rig.client.of("pong")[0]?.msg, { type: "pong", t: 7 });
    await rig.client.speak(1, 900);
    await rig.client.quiet(900);
    await rig.session.close("done");
    const count = rig.client.messages.length;
    await rig.client.quiet(3000);
    assert.equal(rig.client.messages.length, count, "silence after the end");
    assert.equal(rig.client.of("ended").length, 1);
    assert.equal(rig.sched.pending, 0, "no timer is left");
    assert.equal(rig.asr.openStreams, 0);
    assert.ok(heardTypes(rig).includes("ready"));
  });

  it("drops audio it cannot keep up with instead of falling further behind", async () => {
    const rig = await makeRig({ sentences: SENTENCES, script: simple(), config: { maxBacklogFrames: 4 } });
    const big = new Int16Array(16000 * 3);
    rig.session.onAudio(big);
    await rig.client.quiet(100);
    assert.ok(rig.logs.some((l) => l.includes("behind real time")));
  });
});

/** What a Muse thread is to a call: seconds to start an answer, and a whole agent turn for every question asked. */
const SLOW = { slow: true, speculative: false, local: false };
const NOT_A_SENTENCE = 30;

describe("a slow brain, such as a Muse thread", () => {
  it("is asked once, and answers once, for a thought the person says in three pieces a second and a half apart", async () => {
    const rig = await makeRig({ sentences: SENTENCES, brain: SLOW, script: () => ({ ttftMs: 400, text: "The deploy went fine." }) });
    await rig.client.speak(10, 1400);
    await rig.client.quiet(1500);
    await rig.client.speak(11, 1200);
    await rig.client.quiet(1500);
    await rig.client.speak(12, 1200);
    await rig.client.quiet(100);
    await finished(rig);
    const whole = "I wanted to ask you about the deployment the one from last Tuesday and what the logs said";
    assert.equal(rig.brain.requests.length, 1, "one request to the brain for the whole thought");
    assert.equal(rig.brain.aborted, 0, "none dropped half way");
    assert.deepEqual(rig.client.of("user").map((u) => u.msg.text), [whole], "one turn, in the person's order");
    assert.match(lastUser(rig.brain.requests[0]?.messages ?? []), /the deployment the one from last Tuesday and what the logs said$/);
    assert.deepEqual(rig.tts.said.map((s) => s.text), ["The deploy went fine."], "one answer, with no filler");
    assert.deepEqual(rig.session.snapshot().history, [
      { role: "user", content: whole },
      { role: "assistant", content: "The deploy went fine." },
    ]);
    assert.deepEqual(rig.host.records.map((r) => r.role), ["user", "assistant"], "one stored turn, no half-asked question left behind");
    assert.equal(rig.session.snapshot().turns, 1);
  });

  it("answers a finished sentence after a short extra quiet and a command at once, where a doubtful one waits the longest", async () => {
    const asked = async (code: number, speakMs: number): Promise<number> => {
      const rig = await makeRig({ sentences: SENTENCES, brain: SLOW, script: () => ({ ttftMs: 100, text: "Okay." }) });
      await rig.client.speak(code, speakMs);
      const stopped = rig.client.sched.now();
      await rig.client.quiet(100);
      await finished(rig);
      const user = rig.client.of("user")[0];
      assert.ok(user, "it was asked");
      return user.at - stopped;
    };
    const command = await asked(6, 500);
    const sentence = await asked(1, 1000);
    const doubtful = await asked(11, 1000);
    assert.ok(command <= 460, `a command after ${command} ms of quiet`);
    assert.ok(sentence >= 800 && sentence <= 940, `a finished sentence after ${sentence} ms`);
    assert.ok(doubtful >= 1600 && doubtful <= 1800, `a doubtful turn after ${doubtful} ms`);
  });

  it("keeps a fast brain as it was: asked as soon as the turn is over, again for each piece", async () => {
    const rig = await makeRig({ sentences: SENTENCES, script: () => ({ ttftMs: 300, text: "Okay, got it." }) });
    await rig.client.speak(10, 1400);
    const stopped = rig.client.sched.now();
    await rig.client.quiet(1500);
    await rig.client.speak(11, 1200);
    await rig.client.quiet(1500);
    assert.ok(rig.brain.requests.length > 1, `${rig.brain.requests.length} requests: no extra quiet was added`);
    const first = rig.client.of("user")[0];
    assert.equal(first?.msg.text, "I wanted to ask you about the deployment");
    assert.ok((first?.at ?? 0) - stopped <= 840, `asked after ${(first?.at ?? 0) - stopped} ms of quiet, the turn-taker's own`);
  });

  it("joins what the person adds before the first sound of the answer to the same turn, however long after they stopped", async () => {
    const rig = await makeRig({ sentences: SENTENCES, brain: SLOW, script: (m) => ({ ttftMs: 4000, text: lastUser(m).includes("Lisbon") ? "Lisbon, noted." : "One answer." }) });
    await rig.client.speak(8, 1500);
    await rig.client.quiet(1900);
    await rig.client.speak(5, 1500);
    await rig.client.quiet(100);
    await finished(rig);
    const user = rig.client.of("user");
    assert.equal(user.length, 2, "the first reading, then the turn carried on");
    assert.equal(user[1]?.msg.text, "Remind me to call mom. to Lisbon next week.");
    assert.equal(user[1]?.msg.turn, user[0]?.msg.turn, "under the same number");
    assert.equal(rig.brain.aborted, 1, "the first request was dropped, because the words had changed");
    assert.equal(rig.session.snapshot().history.filter((m) => m.role === "user").length, 1, "and no half-asked question stays in the history");
    assert.deepEqual(rig.tts.said.slice(-1).map((s) => s.text), ["Lisbon, noted."]);
  });

  for (const [what, sound] of [["a click", 100], ["a cough", 260]] as const) {
    it(`asks again for the question that was dropped when the sound that followed it was ${what}, and does not apologise`, async () => {
      const rig = await makeRig({ sentences: SENTENCES, brain: SLOW, script: () => ({ ttftMs: 2500, text: "It is three o'clock." }) });
      await rig.client.speak(1, 1000);
      await rig.client.quiet(1900);
      await rig.client.speak(NOT_A_SENTENCE, sound);
      await rig.client.quiet(100);
      await finished(rig);
      assert.equal(rig.brain.requests.length, 2, "asked, dropped for the sound, asked again");
      assert.equal(rig.brain.aborted, 1);
      assert.deepEqual(rig.tts.said.map((s) => s.text).filter((t) => !/^(One moment|Let me|Give me)/.test(t)), ["It is three o'clock."], "answered, and no \"didn't catch that\"");
      assert.deepEqual(rig.host.records.map((r) => [r.turn, r.role]), [[1, "user"], [1, "assistant"]], "one stored question, not two");
      assert.equal(rig.session.snapshot().history.filter((m) => m.role === "user").length, 1);
    });
  }

  it("still answers the words it was holding when what followed them came to nothing", async () => {
    const rig = await makeRig({ sentences: SENTENCES, brain: SLOW, script: () => ({ ttftMs: 300, text: "The deploy went fine." }) });
    await rig.client.speak(10, 1400);
    await rig.client.quiet(1200);
    await rig.client.speak(NOT_A_SENTENCE, 260);
    await rig.client.quiet(100);
    await finished(rig);
    assert.equal(rig.brain.requests.length, 1);
    assert.equal(rig.client.of("user")[0]?.msg.text, "I wanted to ask you about the deployment");
    assert.deepEqual(rig.tts.said.map((s) => s.text), ["The deploy went fine."]);
  });

  it("takes back words it was holding when the person says stop over them", async () => {
    const rig = await makeRig({ sentences: SENTENCES, brain: SLOW, script: () => ({ ttftMs: 100, text: "Okay." }) });
    await rig.client.speak(10, 1400);
    await rig.client.quiet(1000);
    await rig.client.speak(6, 500);
    await rig.client.quiet(100);
    await finished(rig);
    assert.deepEqual(rig.client.of("user").map((u) => u.msg.text), ["Stop."], "the held words are not sent with it");
    assert.equal(rig.brain.requests.length, 1);
  });

  it("asks as soon as the turn-taker is sure when the extra quiet is turned off", async () => {
    const rig = await makeRig({ sentences: SENTENCES, brain: SLOW, config: { slowHoldMs: 0 }, script: () => ({ ttftMs: 100, text: "Okay." }) });
    await rig.client.speak(11, 1000);
    const stopped = rig.client.sched.now();
    await rig.client.quiet(100);
    await finished(rig);
    const at = (rig.client.of("user")[0]?.at ?? 0) - stopped;
    assert.ok(at <= 840, `asked after ${at} ms`);
  });
});

describe("direct live app controls", () => {
  for (const mode of ["hands-free", "push-to-talk"] as const) {
    it("schedules, replaces and cancels only its own timer in " + mode, async () => {
      const options = { sentences: {}, mode, script: () => ({ ttftMs: 0, text: "Unexpected model turn." }) };
      const call = await makeRig(options);
      const other = await makeRig(options);
      const say = async (text: string) => {
        call.session.onMessage({ type: "text", text });
        await call.client.sched.advance(0);
      };
      assert.equal(call.session.requestedControl("And the call.", "text"), null);
      const ambiguous = call.session.requestedControl("And the call.", "voice");
      assert.equal(ambiguous, "confirm_hangup");
      await call.session.applyLiveAction(ambiguous!);
      assert.equal(call.session.requestedControl("No, thanks.", "voice"), "keep_call");
      await call.session.applyLiveAction(ambiguous!);
      assert.equal(call.session.requestedControl("Yes, please.", "voice"), "end_call");
      assert.equal(call.session.requestedControl("Yes, please.", "voice"), null);
      assert.equal(call.client.of("ended").length, 0);
      await say("Please end this call in ten minutes.");
      assert.match(call.client.of("assistant").at(-1)!.msg.text, /end this call at/);
      await say("End this call after three seconds.");
      await say("Cancel the hang-up timer.");
      await call.client.sched.advance(3100);
      assert.equal(call.client.of("ended").length, 0);
      await say("End this call tomorrow.");
      assert.match(call.client.of("assistant").at(-1)!.msg.text, /How long/);
      await say("In two seconds.");
      await call.client.sched.advance(1999);
      assert.equal(call.client.of("ended").length, 0);
      await call.client.sched.advance(1);
      await call.client.sched.advance(600000);
      assert.equal(call.client.of("ended").length, 1);
      assert.equal(call.brain.requests.length, 0);
      assert.equal(other.client.of("ended").length, 0);
      await other.session.close("test finished");
    });
  }
  it("recognizes a request on this call, including the captured transcription", () => {
    for (const text of ["Well like to end this call.", "GLaDOS, I'd like to end this call.", "Can you please hang up now?", "Stop the voice call.", "Don't restart it. Just end this call.", "Please disconnect me.", "Would you mind hanging up?", "Press the End call button.", "Let's wrap up our call.", "I'd like to get off the line. Please use your call control to disconnect us.", "Encerre a chamada.", "Cuelga la llamada."]) {
      assert.equal(directLiveAction(text, "GLaDOS"), "end_call", text);
    }
    assert.deepEqual(directLiveAction("End the call when I'm done.", "GLaDOS"), { kind: "clarify_end_time" });
    assert.deepEqual(directLiveAction("Press the New task button, please.", "GLaDOS"), { kind: "press_control", label: "New task" });
    assert.deepEqual(directLiveAction('Press "Yes, please".', "GLaDOS"), { kind: "press_control", label: "Yes, please" });
    assert.equal(directLiveAction("End call.", "GLaDOS"), "end_call");
    assert.equal(directLiveAction("Please open the tasks tab.", "GLaDOS"), "open_tasks");
    assert.equal(directLiveAction("Mute my microphone.", "GLaDOS"), "mute_microphone");
    assert.equal(directLiveAction("Stop talking.", "GLaDOS"), "stop_speaking");
    assert.deepEqual(directLiveAction("Please press the New task button.", "GLaDOS"), { kind: "press_control", label: "New task" });
    assert.deepEqual(directLiveAction('Set the Task goal field to "Keep Case, please!".', "GLaDOS"), { kind: "set_field", label: "Task goal", value: "Keep Case, please!" });
    assert.equal(directLiveAction("Set a reminder to call Ana tomorrow.", "GLaDOS"), null);
  });

  it("leaves a call open for questions, quotations, negations, future actions and unrelated tasks", () => {
    for (const text of ["Please don't hang up.", "How do I end the call?", "Don't just end the call.", "Repeat: 'end the call'.", "She said, hang up.", "She told me yesterday, hang up.", "Don't ever, hang up.", "If I say goodbye, hang up.", "End the call, actually don't.", "Ask Inkling to explain how to end a call.", "Hang up the picture.", "Are you there?", "Goodbye, everyone on the other call."]) {
      assert.equal(directLiveAction(text, "GLaDOS"), null, text);
    }
  });
});
