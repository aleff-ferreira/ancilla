#!/usr/bin/env node
// Does Ancilla's Orchestrator answer better than its members' separate analyses pooled? Runs every arm on the
// same generated tasks and reports scores, exact rate, tokens and paired wins. See README.md.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { TEAMS, runEngine, runLead, runPooled, runSingle } from "./arms.mjs";
import { createBackend } from "./backend.mjs";
import { arcTask, auditTask, ledgerTask, puzzleTask } from "./tasks.mjs";

const { values: args } = parseArgs({
  options: {
    team: { type: "string", default: "weak" },
    tasks: { type: "string", default: "audit,ledger,puzzle" },
    seeds: { type: "string", default: "1-6" },
    arms: { type: "string", default: "single,pooled,engine" },
    engine: { type: "string", multiple: true, default: ["current=packages/daemon/dist"] },
    backend: { type: "string", default: "claude-cli" },
    "base-url": { type: "string" },
    "api-key-env": { type: "string" },
    "team-json": { type: "string" },
    cache: { type: "string", default: ".emergence-cache" },
    out: { type: "string" },
    "trace-dir": { type: "string" },
    "arc-dir": { type: "string" },
    strategy: { type: "string" },
    concurrency: { type: "string", default: "6" },
    "parallel-tasks": { type: "string", default: "3" },
  },
});

const [from, to] = args.seeds.split("-").map(Number);
const seeds = Array.from({ length: (to ?? from) - from + 1 }, (_, i) => from + i);
const FAMILIES = {
  audit: (seed) => auditTask(seed, { services: 60, depends: true, capacity: true }),
  ledger: (seed) => ledgerTask(seed, { items: 70 }),
  puzzle: (seed) => puzzleTask(seed, { size: 4 }),
  arc: (index) => arcTask(resolve(args["arc-dir"]), index),
};
const tasks = args.tasks.split(",").flatMap((family) => seeds.map((seed) => FAMILIES[family](seed)));
const team = args["team-json"] ? JSON.parse(args["team-json"]) : TEAMS[args.team];
const backend = createBackend({
  kind: args.backend,
  cacheDir: resolve(args.cache),
  concurrency: Number(args.concurrency),
  baseUrl: args["base-url"],
  apiKey: args["api-key-env"] ? process.env[args["api-key-env"]] : undefined,
});

const arms = args.arms.split(",").flatMap((arm) =>
  arm === "engine"
    ? args.engine.map((spec) => {
        const [name, dist] = spec.split("=");
        const run = async (task) => {
          const trace = [];
          try {
            return await runEngine({ backend, task, team, dist, trace, config: args.strategy ? { strategy: args.strategy } : {} });
          } finally {
            if (args["trace-dir"]) {
              mkdirSync(resolve(args["trace-dir"]), { recursive: true });
              writeFileSync(join(resolve(args["trace-dir"]), `${task.id}-${name}.json`), JSON.stringify(trace, null, 2));
            }
          }
        };
        return { name: `engine:${name}`, run };
      })
    : [{ name: arm, run: (task) => ({ single: runSingle, lead: runLead, pooled: runPooled })[arm]({ backend, task, team }) }],
);

const rows = [];
let next = 0;
const workers = Array.from({ length: Number(args["parallel-tasks"]) }, async () => {
  while (next < tasks.length) {
    const task = tasks[next++];
    await Promise.all(
      arms.map(async (arm) => {
        const started = Date.now();
        try {
          const result = await arm.run(task);
          const graded = task.score(result.answer);
          rows.push({ task: task.id, family: task.family, arm: arm.name, ...graded, calls: result.calls, tokens: result.usage.totalTokens,
            outputTokens: result.usage.outputTokens, ms: Date.now() - started, status: result.status, waves: result.waves });
          // Each member's own answer in that run, with the same tools: what the team is compared with.
          for (const { agent, model, answer } of result.alone ?? []) {
            rows.push({ task: task.id, family: task.family, arm: `${arm.name} ${agent} alone (${model})`, ...task.score(answer) });
          }
        } catch (error) {
          rows.push({ task: task.id, family: task.family, arm: arm.name, score: 0, exact: 0, error: String(error.message ?? error).slice(0, 300) });
        }
        const last = rows.at(-1);
        process.stderr.write(`${task.id} ${arm.name}: ${last.score?.toFixed(2)}${last.error ? ` ERROR ${last.error}` : ""}\n`);
      }),
    );
  }
});
await Promise.all(workers);

const mean = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0);
const report = [];
const armNames = [...new Set([...arms.map((arm) => arm.name), ...rows.map((r) => r.arm)])];
for (const family of [...args.tasks.split(","), "all"]) {
  for (const name of armNames) {
    const own = rows.filter((r) => r.arm === name && (family === "all" || r.family === family));
    if (own.length === 0) continue;
    report.push({
      family,
      arm: name,
      tasks: own.length,
      score: Number(mean(own.map((r) => r.score)).toFixed(3)),
      exact: `${own.filter((r) => r.exact).length}/${own.length}`,
      calls: Number(mean(own.map((r) => r.calls ?? 0)).toFixed(1)),
      tokens: Math.round(mean(own.map((r) => r.tokens ?? 0))),
      unparsed: own.filter((r) => r.parsed === false).length,
      errors: own.filter((r) => r.error).length,
    });
  }
}
console.table(report);
console.log(`paid calls ${backend.ledger.calls} (cached ${backend.ledger.cachedCalls}), list-price cost $${backend.ledger.costUsd.toFixed(3)}`);
if (args.out) {
  mkdirSync(resolve(args.out, ".."), { recursive: true });
  writeFileSync(args.out, JSON.stringify({ args, team, report, rows, ledger: backend.ledger }, null, 2));
}
