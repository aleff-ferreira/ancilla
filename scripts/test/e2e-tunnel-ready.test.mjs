import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { waitForTunnelReady } from "../e2e-companion/drivers/tunnel.mjs";

const TEST_URL = "https://smoke-check.trycloudflare.com";

function makeStubs(overrides = {}) {
  return {
    resolve4: async () => ["198.51.100.1"],
    lookup: async () => ({ address: "198.51.100.1", family: 4 }),
    sleep: async () => undefined,
    initialDelayMs: 1,
    maxDelayMs: 2,
    ...overrides,
  };
}

describe("waitForTunnelReady", () => {
  test("retries Cloudflare 530 warm-up responses and resolves on 200", async () => {
    const statuses = [530, 530, 200];
    let probeCalls = 0;
    let sleepCalls = 0;
    await waitForTunnelReady(
      TEST_URL,
      5_000,
      makeStubs({
        probe: async () => statuses[probeCalls++],
        sleep: async () => {
          sleepCalls += 1;
        },
      }),
    );
    assert.equal(probeCalls, 3);
    assert.equal(sleepCalls, 2);
  });

  test("retries transient 502, 503, and 530 sequence and resolves on 200", async () => {
    const statuses = [502, 503, 530, 200];
    let probeCalls = 0;
    await waitForTunnelReady(
      TEST_URL,
      5_000,
      makeStubs({
        probe: async () => statuses[probeCalls++],
      }),
    );
    assert.equal(probeCalls, 4);
  });

  test("treats 403 and 401 after 530 as origin-reached and resolves", async () => {
    for (const terminalStatus of [403, 401]) {
      const statuses = [530, terminalStatus];
      let probeCalls = 0;
      await waitForTunnelReady(
        TEST_URL,
        5_000,
        makeStubs({
          probe: async () => statuses[probeCalls++],
        }),
      );
      assert.equal(probeCalls, 2);
    }
  });

  test("fails fast on non-transient HTTP statuses (404, 500, 400, 0) after 1 probe attempt", async () => {
    for (const status of [404, 500, 400, 0]) {
      let probeCalls = 0;
      await assert.rejects(
        () =>
          waitForTunnelReady(
            TEST_URL,
            5_000,
            makeStubs({
              probe: async () => {
                probeCalls += 1;
                return status;
              },
            }),
          ),
        (err) => {
          assert.equal(err?.nonRetryable, true);
          assert.equal(err?.status, status);
          assert.match(err.message, new RegExp(`HTTP ${status}\\b`));
          return true;
        },
      );
      assert.equal(probeCalls, 1);
    }
  });

  test("retries transient DNS/socket errors and fails fast on non-retryable error codes", async () => {
    let resolve4Calls = 0;
    let probeCalls = 0;
    await waitForTunnelReady(
      TEST_URL,
      5_000,
      makeStubs({
        resolve4: async () => {
          resolve4Calls += 1;
          if (resolve4Calls === 1) {
            throw Object.assign(new Error("dns not found"), { code: "ENOTFOUND" });
          }
          return ["198.51.100.1"];
        },
        probe: async () => {
          probeCalls += 1;
          if (probeCalls === 1) {
            throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
          }
          if (probeCalls === 2) return 530;
          return 200;
        },
      }),
    );
    assert.equal(resolve4Calls, 2);
    assert.equal(probeCalls, 3);

    let failedCalls = 0;
    await assert.rejects(
      () =>
        waitForTunnelReady(
          TEST_URL,
          5_000,
          makeStubs({
            probe: async () => {
              failedCalls += 1;
              throw Object.assign(new Error("permission denied"), { code: "EACCES" });
            },
          }),
        ),
      (err) => err?.code === "EACCES",
    );
    assert.equal(failedCalls, 1);
  });

  test("fails fast on generic Error lacking .code or .cause.code", async () => {
    let probeCalls = 0;
    let sleepCalls = 0;
    await assert.rejects(
      () =>
        waitForTunnelReady(
          TEST_URL,
          5_000,
          makeStubs({
            probe: async () => {
              probeCalls += 1;
              throw new Error("generic error without code");
            },
            sleep: async () => {
              sleepCalls += 1;
            },
          }),
        ),
      /generic error without code/,
    );
    assert.equal(probeCalls, 1);
    assert.equal(sleepCalls, 0);
  });

  test("rejects with Tunnel edge returned HTTP 530 when 530 persists past maxWaitMs", async () => {
    let probeCalls = 0;
    await assert.rejects(
      () =>
        waitForTunnelReady(
          TEST_URL,
          25,
          makeStubs({
            probe: async () => {
              probeCalls += 1;
              return 530;
            },
            sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
          }),
        ),
      /Tunnel edge returned HTTP 530/,
    );
    assert.ok(probeCalls >= 1);
  });
});
