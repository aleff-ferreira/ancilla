// Temporary CI diagnostics (removed before merge). Runs the once-flaky tests repeatedly, several at a time, and
// prints every failure in full.
import { spawn } from "node:child_process";

const [rounds = "8", concurrency = "4", only = ""] = process.argv.slice(2);
const targets = [
  ["packages/server/dist/test/orchestrator.test.js", "persists AdaptiveHedgeControllerState"],
  ["packages/server/dist/test/calm-v-txn-harbor.test.js", "non-overlapping Wave 1 writers"],
  ["packages/server/dist/test/localHarness.test.js", "resolves context limits for every model"],
];
const queue = [];
for (let round = 0; round < Number(rounds); round += 1) {
  for (const t of targets.filter((t) => t[1].includes(only))) queue.push({ round, file: t[0], name: t[1] });
}

const runOne = ({ round, file, name }) =>
  new Promise((resolve) => {
    const started = Date.now();
    let out = "";
    const child = spawn(process.execPath, ["--test", "--test-name-pattern", name, file], { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.on("close", (code) => {
      if (code !== 0 || !only) console.log(`round ${round} ${code === 0 ? "ok  " : "FAIL"} ${((Date.now() - started) / 1000).toFixed(1)}s ${name}`);
      if (code !== 0) console.log(out.split("\n").filter((l) => !/^\s*ok |duration_ms|type: |^\s*\.\.\.|^\s*---/.test(l)).join("\n").slice(-6000));
      resolve(code === 0);
    });
  });

let failures = 0;
await Promise.all(
  Array.from({ length: Number(concurrency) }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) if (!(await runOne(job))) failures += 1;
  }),
);
console.log(`failures: ${failures} of ${Number(rounds) * targets.filter((t) => t[1].includes(only)).length}`);
