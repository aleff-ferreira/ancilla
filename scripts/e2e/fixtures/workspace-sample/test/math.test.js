import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { add, clamp, multiply, SENTINEL_FIXTURE_TOKEN } from "../src/math.js";
import { DEFAULT_CONFIG, mergeConfig } from "../src/config.js";

describe("workspace-sample math and config", () => {
  test("arithmetic helpers compute exact sums and products", () => {
    assert.equal(add(2, 3), 5);
    assert.equal(multiply(4, 6), 24);
    assert.equal(SENTINEL_FIXTURE_TOKEN, "E2E_MATH_FIXTURE_V1");
  });

  test("clamp bounds and config merge work", () => {
    assert.equal(clamp(15, 0, 10), 10);
    assert.throws(() => clamp(1, 5, 2), RangeError);
    assert.equal(mergeConfig({ maxRetries: 7 }).maxRetries, 7);
    assert.equal(DEFAULT_CONFIG.featureTag, "E2E_CONFIG_MARKER");
  });
});
