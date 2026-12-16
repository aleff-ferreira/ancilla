import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { MARKER, computeCheck } from "../src/worker.mjs";

const rootDir = fileURLToPath(new URL("..", import.meta.url));

describe("machine-control sample workspace worker", () => {
  test("computeCheck and MARKER are deterministic", () => {
    assert.equal(MARKER, "MC_E2E_WORKER_V1");
    assert.equal(computeCheck(4, 5), 17);
    assert.equal(computeCheck(10, -2), 28);
  });

  test("sample config contains expected marker", () => {
    const cfg = JSON.parse(readFileSync(join(rootDir, "config/sample.json"), "utf8"));
    assert.equal(cfg.marker, "MC_WORKSPACE_CONFIG_V1");
    assert.equal(cfg.safeMode, true);
  });

  test("worker CLI prints deterministic marker output", () => {
    const out = execFileSync(process.execPath, [join(rootDir, "src/worker.mjs"), "--a", "7", "--b", "1"], {
      encoding: "utf8",
    });
    assert.match(out, /MARKER=MC_E2E_WORKER_V1 VALUE=22 PID=\d+/);
  });
});
