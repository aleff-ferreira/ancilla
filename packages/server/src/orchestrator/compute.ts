import { existsSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { ProgramRunRequest, ProgramRunResult } from "@ancilla/daemon";
import type { ComputeJob } from "./compute-worker.js";

/** What agents are told a program may take; see PROGRAM_OPTION. */
const TIMEOUT_MS = 20_000;
/** Past its own limit a program is stopped from outside, with its whole thread. */
const GRACE_MS = 3_000;
const MAX_OUTPUT_CHARS = 60_000;

/** The worker's file: beside this one when compiled, beside the bundled server in the desktop app. */
function workerFile(): string {
  for (const name of ["compute-worker.js", "compute-worker.cjs"]) {
    const candidate = join(__dirname, name);
    if (existsSync(candidate)) return candidate;
  }
  return join(__dirname, "compute-worker.js");
}

/**
 * Runs a program that an agent wrote as its answer, in a thread of its own so that it cannot hold up the server. See
 * compute-worker.ts for what it may do: nothing but compute.
 */
export function runProgram(
  request: ProgramRunRequest,
  limits: { timeoutMs?: number; workerPath?: string } = {},
): Promise<ProgramRunResult> {
  const timeoutMs = limits.timeoutMs ?? TIMEOUT_MS;
  if (request.signal.aborted) return Promise.resolve({ ok: false, error: "The run was stopped." });
  return new Promise((resolve) => {
    const job: ComputeJob = { code: request.code, input: request.input, timeoutMs, maxOutputChars: MAX_OUTPUT_CHARS };
    const worker = new Worker(limits.workerPath ?? workerFile(), {
      workerData: job,
      env: {},
      stdout: true,
      stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    const finish = (result: ProgramRunResult): void => {
      clearTimeout(timer);
      request.signal.removeEventListener("abort", stop);
      worker.removeAllListeners();
      worker.on("error", () => undefined);
      void worker.terminate();
      resolve(result);
    };
    const stop = (): void => finish({ ok: false, error: "The run was stopped." });
    const timer = setTimeout(() => finish({ ok: false, error: `It did not finish within ${Math.round(timeoutMs / 1000)} seconds.` }), timeoutMs + GRACE_MS);
    request.signal.addEventListener("abort", stop, { once: true });
    worker.once("message", (result: ProgramRunResult) => finish(result));
    worker.once("error", (error) => finish({ ok: false, error: `It could not be run: ${error.message}` }));
    worker.once("exit", () => finish({ ok: false, error: "It ended without a result." }));
  });
}
