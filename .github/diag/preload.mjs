// Temporary CI diagnostics (removed before merge). Loaded with NODE_OPTIONS=--import into each test-file process:
// records slow synchronous SQLite and fs calls, event-loop stalls, slow process spawns and failed fetches.
import { appendFileSync, mkdirSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";

const dir = process.env["DIAG_DIR"];
const entry = process.argv[1] ?? "";
if (dir && /\.test\.js$/.test(entry)) {
  const require = createRequire(import.meta.url);
  const fs = require("node:fs");
  const cp = require("node:child_process");
  const { DatabaseSync, StatementSync } = require("node:sqlite");

  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${process.pid}.jsonl`);
  const who = basename(entry);
  const write = (o) => {
    try {
      appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), who, ...o })}\n`);
    } catch {
      /* diagnostics never fail a test */
    }
  };

  const totals = new Map();
  let lastSync = "";
  const timed = (kind, label, fn) => {
    const start = performance.now();
    try {
      return fn();
    } finally {
      const ms = performance.now() - start;
      const sum = totals.get(kind) ?? { n: 0, ms: 0, max: 0 };
      sum.n += 1;
      sum.ms += ms;
      sum.max = Math.max(sum.max, ms);
      totals.set(kind, sum);
      if (ms > 100) {
        lastSync = `${kind} ${label} ${ms.toFixed(0)}ms`;
        write({ event: "slow-sync", kind, label, ms: Math.round(ms) });
      }
    }
  };

  const sqlOf = new WeakMap();
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql, ...rest) {
    const statement = prepare.call(this, sql, ...rest);
    sqlOf.set(statement, String(sql).replace(/\s+/g, " ").slice(0, 80));
    return statement;
  };
  const run = StatementSync.prototype.run;
  StatementSync.prototype.run = function (...args) {
    return timed("sqlite-write", sqlOf.get(this) ?? "?", () => run.apply(this, args));
  };
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    const label = String(sql).replace(/\s+/g, " ").slice(0, 80);
    return timed("sqlite-exec", label, () => exec.call(this, sql));
  };
  for (const name of ["writeFileSync", "renameSync", "rmSync", "unlinkSync", "mkdirSync", "readFileSync", "copyFileSync", "openSync"]) {
    const real = fs[name];
    fs[name] = function (...args) {
      return timed(`fs.${name}`, String(args[0]).slice(-80), () => real.apply(this, args));
    };
  }

  for (const name of ["spawn", "execFile", "execFileSync", "spawnSync"]) {
    const real = cp[name];
    cp[name] = function (command, ...rest) {
      const label = `${basename(String(command))} ${Array.isArray(rest[0]) ? rest[0].join(" ").slice(-70) : ""}`;
      const started = performance.now();
      const child = timed(`cp.${name}`, label, () => real.call(this, command, ...rest));
      child?.once?.("close", (code) => {
        const ms = performance.now() - started;
        if (ms > 2000) write({ event: "slow-child", label, ms: Math.round(ms), code });
      });
      return child;
    };
    // promisify(execFile) goes through a custom symbol that bypasses the wrapper above, so it is timed as well.
    for (const sym of Object.getOwnPropertySymbols(real)) {
      const custom = real[sym];
      cp[name][sym] = function (command, ...rest) {
        const label = `${basename(String(command))} ${Array.isArray(rest[0]) ? rest[0].join(" ").slice(-70) : ""}`;
        return timed(`cp.${name}`, label, () => custom.call(this, command, ...rest));
      };
    }
  }
  syncBuiltinESMExports();

  const realFetch = globalThis.fetch;
  globalThis.fetch = async function diagFetch(input, init) {
    const url = String(input?.url ?? input).slice(0, 90);
    const started = performance.now();
    try {
      return await realFetch.call(this, input, init);
    } catch (error) {
      write({ event: "fetch-failed", url, method: init?.method ?? "GET", ms: Math.round(performance.now() - started), message: error?.message, code: error?.cause?.code, cause: error?.cause?.message });
      throw error;
    } finally {
      const ms = performance.now() - started;
      if (ms > 2000) write({ event: "slow-fetch", url, ms: Math.round(ms) });
    }
  };

  let last = performance.now();
  setInterval(() => {
    const now = performance.now();
    const lag = now - last - 100;
    if (lag > 500) write({ event: "stall", ms: Math.round(lag), lastSlowSync: lastSync });
    last = now;
  }, 100).unref();

  process.on("exit", () => {
    const summary = {};
    for (const [kind, sum] of totals) summary[kind] = { n: sum.n, ms: Math.round(sum.ms), max: Math.round(sum.max) };
    write({ event: "totals", uptimeMs: Math.round(process.uptime() * 1000), summary });
  });
}
