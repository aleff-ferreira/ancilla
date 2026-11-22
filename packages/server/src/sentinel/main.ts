import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { processExists } from "./lock.js";
import { StandaloneSentinel } from "./standalone.js";

/**
 * The entry of the bundled standalone Sentinel (`sentinel.cjs`): `node sentinel.cjs --dir <the Sentinel's folder>`. It keeps a
 * small log of its own in that folder, because nothing is watching its console, and exits with a failure code on an unexpected
 * error so that the scheduled task starts it again. With `--parent-pid <n>` (the launch script passes its own) it also ends, cleanly,
 * when that process is gone: Task Scheduler ends the script and not always what the script started, and a Sentinel left running
 * after its task was stopped or removed would go on acting with nothing to supervise it.
 */

const LOG_MAX = 1_000_000;
const PARENT_CHECK_MS = 2_000;

function folderFrom(argv: readonly string[]): string | null {
  const at = argv.indexOf("--dir");
  const value = at >= 0 ? argv[at + 1] : undefined;
  return value && value.trim() !== "" ? value : null;
}

function parentFrom(argv: readonly string[]): number | null {
  const at = argv.indexOf("--parent-pid");
  const value = at >= 0 ? Number(argv[at + 1]) : Number.NaN;
  return Number.isInteger(value) && value > 0 ? value : null;
}

function main(): void {
  const dir = folderFrom(process.argv.slice(2));
  if (!dir) {
    process.stderr.write("usage: sentinel.cjs --dir <folder>\n");
    process.exit(2);
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const logFile = join(dir, "standalone.log");
  try {
    if (statSync(logFile).size > LOG_MAX) renameSync(logFile, `${logFile}.1`);
  } catch {
    /* no log yet */
  }
  const log = (line: string): void => {
    try {
      appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
    } catch {
      /* a log that cannot be written is not worth stopping for */
    }
  };
  const sentinel = new StandaloneSentinel({ dir, log });
  let stopping = false;
  const stop = (why: string, code: number): void => {
    if (stopping) return;
    stopping = true;
    log(`sentinel: stopping (${why})`);
    void sentinel.stop().finally(() => process.exit(code));
  };
  sentinel.onStopRequested = () => stop("asked by the app", 0);
  const parent = parentFrom(process.argv.slice(2));
  if (parent !== null) {
    // The process that started this one waits for it; if that process is gone, nothing supervises this one any more.
    setInterval(() => {
      if (!processExists(parent)) stop("the process that started it is gone", 0);
    }, PARENT_CHECK_MS).unref();
  }
  for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) process.on(signal, () => stop(signal, 0));
  process.on("uncaughtException", (error) => {
    log(`sentinel: uncaught error: ${error.stack ?? error.message}`);
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    log(`sentinel: unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`);
    process.exit(1);
  });
  log("sentinel: started");
  void sentinel.start();
}

main();
