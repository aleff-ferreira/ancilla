// Temporary CI diagnostics (removed before merge). How long a small write plus flush takes on this disk: what a
// SQLite commit with synchronous=FULL waits for.
import { closeSync, fsyncSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const path = join(tmpdir(), `diag-fsync-${process.pid}.bin`);
const fd = openSync(path, "w");
const samples = [];
const block = Buffer.alloc(4096, 1);
for (let i = 0; i < 200; i += 1) {
  const start = performance.now();
  writeSync(fd, block, 0, block.length, (i % 16) * block.length);
  fsyncSync(fd);
  samples.push(performance.now() - start);
}
closeSync(fd);
rmSync(path, { force: true });
samples.sort((a, b) => a - b);
const at = (q) => samples[Math.min(samples.length - 1, Math.floor(q * samples.length))].toFixed(1);
console.log(`fsync x200 in ${tmpdir()}: p50=${at(0.5)}ms p90=${at(0.9)}ms p99=${at(0.99)}ms max=${at(1)}ms`);
