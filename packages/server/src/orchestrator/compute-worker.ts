/**
 * Runs one program that a model wrote. It executes inside QuickJS, a JavaScript engine compiled to WebAssembly, which is
 * given nothing of this process: no files, network, modules, timers or environment. All it has is the text of the
 * request, and all that leaves it is the text it returns.
 */
import { parentPort, workerData } from "node:worker_threads";
import variant from "@jitl/quickjs-singlefile-cjs-release-sync";
import { newQuickJSWASMModuleFromVariant, newVariant, shouldInterruptAfterDeadline } from "quickjs-emscripten-core";
import type { ProgramRunResult } from "@ancilla/daemon";

/** Part of Node, but not of the type definitions in use here. */
declare const WebAssembly: { Memory: new (pages: { initial: number; maximum: number }) => object };

export interface ComputeJob {
  code: string;
  input: string;
  timeoutMs: number;
  maxOutputChars: number;
}

const MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;
const WASM_PAGE_BYTES = 64 * 1024;
const STACK_LIMIT_BYTES = 1024 * 1024;

const ENTRY = `
;(() => {
  if (typeof solve !== "function") throw new Error("The program does not define the function solve(INPUT).");
  const result = solve(INPUT);
  if (result === undefined || result === null) throw new Error("solve(INPUT) returned nothing.");
  if (typeof result.then === "function") throw new Error("solve(INPUT) returned a promise. It must be synchronous and return the answer itself.");
  return JSON.stringify([typeof result === "string" ? result : JSON.stringify(result), globalThis.__notes]);
})()`;
/**
 * What the program finds around it: as properties, which its own variables may shadow, and on its own first line, so
 * that errors keep their line numbers.
 */
const AROUND =
  `globalThis.console = { log() {}, info() {}, warn() {}, error() {}, debug() {} }; globalThis.__notes = []; ` +
  `globalThis.note = (text) => { if (globalThis.__notes.length < 20) globalThis.__notes.push(String(text).slice(0, 300)); }; `;

async function run(job: ComputeJob): Promise<ProgramRunResult> {
  // The limit is on the memory that the engine itself lives in. Its own count of what a program uses falls far short.
  const wasmMemory = new WebAssembly.Memory({ initial: 256, maximum: MEMORY_LIMIT_BYTES / WASM_PAGE_BYTES });
  const quickjs = await newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmMemory }));
  const runtime = quickjs.newRuntime();
  runtime.setMaxStackSize(STACK_LIMIT_BYTES);
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + job.timeoutMs));
  const vm = runtime.newContext();
  vm.newString(job.input).consume((text) => vm.setProp(vm.global, "INPUT", text));
  const result = vm.evalCode(`${AROUND}${job.code}\n${ENTRY}`, "program.js");
  if (result.error) {
    // Out of memory, there may be none left to describe the error with.
    const thrown = (vm.dump(result.error) ?? { message: "out of memory" }) as { name?: string; message?: string; stack?: string } | string;
    if (typeof thrown === "string") return { ok: false, error: thrown };
    if (/out of memory/.test(thrown.message ?? "")) return { ok: false, error: `It needed more than ${MEMORY_LIMIT_BYTES / 1024 / 1024} MB of memory.` };
    if (thrown.message === "interrupted") return { ok: false, error: `It did not finish within ${Math.round(job.timeoutMs / 1000)} seconds.` };
    const where = /program\.js:\d+/.exec(thrown.stack ?? "")?.[0];
    return { ok: false, error: `${thrown.name ?? "Error"}: ${thrown.message ?? "unknown"}${where ? ` (${where})` : ""}`.slice(0, 1_000) };
  }
  const [output, notes] = JSON.parse(String(vm.dump(result.value))) as [string, string[]];
  if (output.trim() === "") return { ok: false, error: "solve(INPUT) returned an empty text." };
  if (output.length > job.maxOutputChars) {
    return { ok: false, error: `solve(INPUT) returned ${output.length} characters; at most ${job.maxOutputChars} are allowed.` };
  }
  return { ok: true, output, notes };
}

run(workerData as ComputeJob).then(
  (result) => parentPort!.postMessage(result),
  (error: unknown) => parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) }),
);
