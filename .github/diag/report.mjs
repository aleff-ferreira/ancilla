// Temporary CI diagnostics (removed before merge). Prints what the preload recorded, per test file.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir || !existsSync(dir)) process.exit(0);
const rows = readdirSync(dir).flatMap((f) =>
  readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)),
);
const totals = rows.filter((r) => r.event === "totals");
console.log("== per test file: synchronous SQLite time (the event loop is blocked for all of it)");
const sqlite = (r) => (r.summary["sqlite-write"]?.ms ?? 0) + (r.summary["sqlite-exec"]?.ms ?? 0);
for (const r of totals.sort((a, b) => sqlite(b) - sqlite(a)).slice(0, 25)) {
  const w = r.summary["sqlite-write"] ?? { n: 0, ms: 0, max: 0 };
  const e = r.summary["sqlite-exec"] ?? { n: 0, ms: 0, max: 0 };
  const spawn = r.summary["cp.spawn"] ?? { n: 0, ms: 0, max: 0 };
  const file = r.summary["cp.execFile"] ?? { n: 0, ms: 0, max: 0 };
  console.log(
    `${r.who.padEnd(48)} up=${r.uptimeMs}ms write n=${w.n} ms=${w.ms} max=${w.max} | exec n=${e.n} ms=${e.ms} max=${e.max} | spawn n=${spawn.n + file.n} blocking=${spawn.ms + file.ms} max=${Math.max(spawn.max, file.max)}`,
  );
}
for (const event of ["stall", "slow-sync", "slow-child", "slow-fetch", "fetch-failed"]) {
  const list = rows.filter((r) => r.event === event).sort((a, b) => b.ms - a.ms);
  console.log(`== ${event}: ${list.length}`);
  for (const r of list.slice(0, 40)) {
    const { event: _e, who, at, ...rest } = r;
    console.log(`${at} ${who} ${JSON.stringify(rest)}`);
  }
}
