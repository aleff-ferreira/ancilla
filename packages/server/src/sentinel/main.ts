import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { StandaloneSentinel } from "./standalone.js";

/**
 * The entry of the bundled standalone Sentinel (`sentinel.cjs`): `node sentinel.cjs --dir <the Sentinel's folder>`. It keeps a
 * small log of its own in that folder, because nothing is watching its console, and exits with a failure code on an unexpected
 * error so that the scheduled task starts it again.
 */

const LOG_MAX = 1_000_000;

function folderFrom(argv: readonly string[]): string | null {
  const at = argv.indexOf("--dir");
  const value = at >= 0 ? argv[at + 1] : undefined;
  return value && value.trim() !== "" ? value : null;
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
