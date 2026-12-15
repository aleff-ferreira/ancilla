import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { add, clamp, mean, mul, sub } from "../src/math.mjs";

describe("workspace-sample math utilities", () => {
  it("computes basic arithmetic", () => {
    assert.equal(add(2, 3), 5);
    assert.equal(sub(10, 4), 6);
    assert.equal(mul(3, 7), 21);
  });

  it("clamps within inclusive bounds and validates range", () => {
    assert.equal(clamp(-5, 0, 10), 0);
    assert.equal(clamp(5, 0, 10), 5);
    assert.equal(clamp(25, 0, 10), 10);
    assert.throws(() => clamp(1, 5, 2), RangeError);
  });

  it("computes arithmetic mean and rejects empty arrays", () => {
    assert.equal(mean([2, 4, 6]), 4);
    assert.throws(() => mean([]), RangeError);
  });
});
