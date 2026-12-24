import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runProgram } from "../src/orchestrator/compute.js";

// Programs that models write run inside a sandbox that offers nothing but computing.

const run = (code: string, input = "3 4 5", timeoutMs?: number, signal = new AbortController().signal) =>
  runProgram({ code, input, signal }, timeoutMs === undefined ? {} : { timeoutMs });

describe("running a program an agent wrote", () => {
  it("returns what solve makes of the request", async () => {
    const answer = (output: string, notes: string[] = []) => ({ ok: true, output, notes });
    assert.deepEqual(await run("function solve(INPUT) { return INPUT.split(' ').reduce((a, n) => a + Number(n), 0) }"), answer("12"));
    assert.deepEqual(await run("const solve = (INPUT) => `“${INPUT}” é 日本`"), answer("“3 4 5” é 日本"));
    assert.deepEqual(await run("console.log('x'); function solve() { return { a: [1, 2] } }"), answer('{"a":[1,2]}'));
    assert.deepEqual(await run("function solve() { note('example 2: 3 cells differ'); return 'best guess' }"), answer("best guess", ["example 2: 3 cells differ"]));
    assert.deepEqual(await run("const note = 'mine', console = null; function solve(INPUT) { return note }"), answer("mine"));
  });

  it("gives the program nothing but the request", async () => {
    const names = ["process", "require", "module", "fetch", "setTimeout", "Worker", "Buffer", "WebAssembly", "Deno", "XMLHttpRequest"];
    const seen = await run(`function solve() { return [${names.map((n) => `typeof ${n}`)}, Function("return typeof process")()].join(" ") }`);
    assert.deepEqual(seen, { ok: true, output: Array.from({ length: names.length + 1 }, () => "undefined").join(" "), notes: [] });
  });

  it("says what went wrong, and where", async () => {
    const errors: Array<[code: string, expected: RegExp]> = [
      ["function solve(INPUT) {\n  return INPUT.missing.x;\n}", /TypeError: .*\(program\.js:2\)/],
      ["function solve() { throw new Error('example 2 is not reproduced'); }", /Error: example 2 is not reproduced/],
      ["function solve() { retur 1 }", /SyntaxError/],
      ["function other() {}", /does not define the function solve/],
      ["async function solve() { return 5 }", /returned a promise/],
      ["function solve() {}", /returned nothing/],
      ["function solve() { return ' ' }", /empty text/],
      ["function solve() { return 'x'.repeat(100000) }", /returned 100000 characters/],
      ["function solve() { const f = () => f() + 1; return f(); }", /stack overflow/],
      ["function solve() { let s = 'x'; for (;;) s += s; }", /too long|memory/],
      ["function solve() { const kept = []; for (;;) kept.push('x'.repeat(1000) + kept.length); }", /more than 256 MB of memory/],
    ];
    for (const [code, expected] of errors) {
      const result = await run(code);
      assert.equal(result.ok, false, code);
      assert.match(result.ok ? "" : result.error, expected, code);
    }
  });

  it("keeps a program within its memory, however it uses it", async () => {
    // A table of this size takes about 1.5 GB; three agents may well have the same idea at once.
    const table = "function solve() { const rows = []; for (let i = 0; i < 14000; i += 1) rows.push(new Array(14000).fill(i)); return String(rows.length); }";
    const before = process.memoryUsage().rss;
    let most = 0;
    const watch = setInterval(() => (most = Math.max(most, process.memoryUsage().rss - before)), 20);
    const results = await Promise.all([run(table), run(table), run(table)]);
    clearInterval(watch);
    for (const result of results) assert.match(result.ok ? result.output : result.error, /more than 256 MB of memory/);
    assert.ok(most < 1_200 * 1024 * 1024, `the server grew by ${Math.round(most / 1024 / 1024)} MB`);
  });

  it("stops a program that does not end, without holding up the server", async () => {
    let ticks = 0;
    const clock = setInterval(() => (ticks += 1), 20);
    const endless = await Promise.all([
      run("function solve() { for (;;); }", "", 600),
      run("function solve() { return /^(a+)+$/.test('a'.repeat(40) + 'b') }", "", 600),
    ]);
    clearInterval(clock);
    for (const result of endless) assert.match(result.ok ? "" : result.error, /did not finish within/);
    assert.ok(ticks > 10, `the server's own thread kept going (${ticks} ticks)`);

    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    assert.deepEqual(await run("function solve() { for (;;); }", "", 20_000, stop.signal), { ok: false, error: "The run was stopped." });
  });
});
