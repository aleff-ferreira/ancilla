import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createReportCollector, formatMarkdownReport } from "../e2e-companion/lib/report.mjs";

describe("e2e-companion report caveats", () => {
  test("surfaces caveatItems in summary and markdown without breaking pass status", () => {
    const collector = createReportCollector({ mode: "all", tier: "1" });
    collector.record({
      id: "F13-T1-1",
      feature: "F13",
      tier: 1,
      mode: "device",
      status: "PASS",
      targetDevice: "sentinel_check",
      details: {
        caveat: "Emulator HAL lacks AcousticEchoCanceler (aecAvailable=false)",
      },
    });
    collector.record({
      id: "F01-T1-1",
      feature: "F01",
      tier: 1,
      mode: "contract",
      status: "PASS",
      targetDevice: "server/contract",
      details: null,
    });

    const summary = collector.summarize({});
    assert.equal(summary.ok, true);
    assert.equal(summary.counts.PASS, 2);
    assert.equal(summary.byDevice["sentinel_check"].PASS, 1);
    assert.equal(summary.byDevice["server/contract"].PASS, 1);
    assert.equal(summary.caveatItems.length, 1);
    assert.equal(summary.caveatItems[0].id, "F13-T1-1");
    assert.match(summary.caveatItems[0].caveat, /AcousticEchoCanceler/);

    const md = formatMarkdownReport(summary);
    assert.match(md, /## Caveats/);
    assert.match(md, /F13-T1-1.*Emulator HAL lacks AcousticEchoCanceler/);
  });

  test("omits Caveats section when no details.caveat is recorded", () => {
    const collector = createReportCollector({ mode: "contract", tier: "1" });
    collector.record({
      id: "F01-T1-1",
      feature: "F01",
      tier: 1,
      mode: "contract",
      status: "PASS",
    });
    const summary = collector.summarize({});
    assert.equal(summary.caveatItems.length, 0);
    const md = formatMarkdownReport(summary);
    assert.doesNotMatch(md, /## Caveats/);
  });

  test("renders per-target latency breakdown (byTarget) and distinct device attribution in Markdown", () => {
    const collector = createReportCollector({ mode: "all", tier: "4" });
    collector.record({ id: "T4-01", feature: "F16", tier: 4, mode: "live-server", status: "PASS", targetDevice: "sentinel_check" });
    collector.record({ id: "T4-02", feature: "F14", tier: 4, mode: "device", status: "PASS", targetDevice: "SM-A556E" });
    collector.record({ id: "T4-03", feature: "F05", tier: 4, mode: "tunnel", status: "PASS", targetDevice: "server/contract" });
    collector.recordLatency({ mode: "offline", target: "sentinel_check", endOfSpeechMs: 1000, firstAudioMs: 9500, endOfSpeechToFirstAudioMs: 8500 });
    collector.recordLatency({ mode: "connected", target: "sentinel_check", endOfSpeechMs: 2000, firstAudioMs: 2210, endOfSpeechToFirstAudioMs: 210 });
    collector.recordLatency({ mode: "connected", target: "SM-A556E", endOfSpeechMs: 3000, firstAudioMs: 3180, endOfSpeechToFirstAudioMs: 180 });
    collector.recordLatency({ mode: "connected", target: "server", endOfSpeechMs: 4000, firstAudioMs: 4050, endOfSpeechToFirstAudioMs: 50 });

    const summary = collector.summarize({});
    assert.equal(summary.byDevice["sentinel_check"].PASS, 1);
    assert.equal(summary.byDevice["SM-A556E"].PASS, 1);
    assert.equal(summary.byDevice["server/contract"].PASS, 1);
    assert.equal(summary.latencySummary.offline.byTarget["sentinel_check"].avgMs, 8500);
    assert.equal(summary.latencySummary.connected.byTarget["sentinel_check"].avgMs, 210);
    assert.equal(summary.latencySummary.connected.byTarget["SM-A556E"].avgMs, 180);
    assert.equal(summary.latencySummary.connected.byTarget["server"].avgMs, 50);

    const md = formatMarkdownReport(summary);
    assert.match(md, /\*\*sentinel_check\*\*: count=1, avg=8500 ms/);
    assert.match(md, /\*\*sentinel_check\*\*: count=1, avg=210 ms/);
    assert.match(md, /\*\*SM-A556E\*\*: count=1, avg=180 ms/);
    assert.match(md, /\*\*server\*\*: count=1, avg=50 ms/);
  });
});
