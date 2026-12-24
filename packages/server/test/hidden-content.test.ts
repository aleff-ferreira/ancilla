import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mergeLines, mergeNotebook } from "../src/orchestrator/hiddenContent.js";

// What a git filter keeps from the agents comes back to where it was, and never to where it only might have been.

type Cell = [code: string, output?: string, id?: string];
const notebook = (cells: Cell[], numbers = "null"): string =>
  JSON.stringify(
    {
      cells: cells.map(([code, output, id]) => ({
        cell_type: "code",
        execution_count: null,
        ...(id === undefined ? {} : { id }),
        metadata: {},
        outputs: output === undefined ? [] : [{ data: { "text/plain": [output], "application/json": "NUMBERS" }, output_type: "display_data" }],
        source: [code],
      })),
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5,
    },
    null,
    1,
  ).replaceAll('"NUMBERS"', numbers) + "\n";
/** Merges the agents' cells with a notebook, and tells the cells of the outcome. */
function merged(mine: Cell[], agents: Cell[], shownIds?: string[]): { cells: Cell[]; complete: boolean } {
  const shown = mine.map(([code, , id], i): Cell => [code, undefined, shownIds?.[i] ?? id]);
  const outcome = mergeNotebook(notebook(mine), notebook(shown), notebook(agents));
  assert.ok(outcome);
  const { cells } = JSON.parse(outcome.text) as { cells: Array<{ source: string[]; id?: string; outputs: Array<{ data: { "text/plain": string[] } }> }> };
  return {
    complete: outcome.complete,
    cells: cells.map(({ source, id, outputs }): Cell => {
      const output = outputs[0]?.data["text/plain"][0];
      return id === undefined ? [source[0]!, output] : [source[0]!, output, id];
    }),
  };
}

describe("putting back what a filter hides", () => {
  const sales: Cell[] = [["revenue()", "1,200,000"], ["costs()", "300,000"], ["profit()", "900,000"]];

  it("gives the cells of a notebook their own output, wherever they are now", () => {
    assert.deepEqual(merged(sales, [["import pandas"], ["costs()"], ["revenue()"], ["taxes()"], ["profit()"]]), {
      complete: true,
      cells: [["import pandas", undefined], ["costs()", "300,000"], ["revenue()", "1,200,000"], ["taxes()", undefined], ["profit()", "900,000"]],
    });
  });

  it("tells when output has no place any more, as its code has changed or is gone", () => {
    assert.deepEqual(merged(sales, [["revenue()"], ["costs(2025)"], ["profit()"]]), {
      complete: false,
      cells: [["revenue()", "1,200,000"], ["costs(2025)", undefined], ["profit()", "900,000"]],
    });
    assert.equal(merged(sales, [["revenue()"]]).complete, false);
  });

  it("tells cells with the same code apart by their ids or by the cells around them, and does not guess", () => {
    const plots: Cell[] = [["plot(a)"], ["show()", "figure a"], ["plot(b)"], ["show()", "figure b"]];
    assert.deepEqual(merged(plots, [["import x"], ...plots.map(([code]): Cell => [code])]).cells.map(([, output]) => output), [undefined, undefined, "figure a", undefined, "figure b"]);
    // The first plot is another one now, and a third has been added: its figure must not appear under any of them.
    const more = merged(plots, [["plot(a, big)"], ["show()"], ["plot(c)"], ["show()"], ["plot(b)"], ["show()"]]);
    assert.deepEqual([more.complete, more.cells.map(([, output]) => output)], [false, [undefined, undefined, undefined, undefined, undefined, "figure b"]]);
    const withIds = plots.map(([code, output], i): Cell => [code, output, `id-${i}`]);
    assert.deepEqual(merged(withIds, [["show()", undefined, "id-3"], ["show()", undefined, "id-1"]]).cells, [["show()", "figure b", "id-3"], ["show()", "figure a", "id-1"]]);
  });

  it("gives cells back the ids that a filter numbers anew, each only once", () => {
    const mine: Cell[] = [["a()", "1", "first"], ["b()", "2", "second"]];
    const { cells } = merged(mine, [["b()", undefined, "1"], ["new()", undefined, "second"], ["a()", undefined, "0"]], ["0", "1"]);
    assert.deepEqual([cells[0], cells[2]], [["b()", "2", "second"], ["a()", "1", "first"]]);
    assert.ok(cells[1]![2] && cells[1]![2] !== "second");
  });

  it("changes nothing else in a notebook, not even how a number is written", () => {
    const shown = notebook(sales.map(([code]) => [code]));
    // The last three are none in JSON, but Python writes them all the same.
    for (const number of ["1.0", "1e-7", "12345678901234567890", "NaN", "Infinity", "-Infinity"]) {
      const mine = notebook(sales, number);
      assert.match(mine, new RegExp(`": ${number}\n`));
      assert.deepEqual(mergeNotebook(mine, shown, shown), { text: mine, complete: true });
    }
    const said = notebook([["print('NaN', Infinity)", "NaN"]], "NaN");
    assert.deepEqual(mergeNotebook(said, notebook([["print('NaN', Infinity)"]]), notebook([["print('NaN', Infinity)"]])), { text: said, complete: true });
    const video = notebook([["show()", "A".repeat(20 * 1024 * 1024)]], "NaN");
    assert.ok(mergeNotebook(video, notebook([["show()"]]), notebook([["show()"]]))?.text === video, "however large it is");
    const mine = notebook(sales);
    assert.equal(mergeNotebook(mine, shown, "{"), null);
    assert.equal(mergeNotebook(mine, notebook([["other()"]]), shown), null, "these do not belong together");
  });

  it("puts hidden lines back only between the lines that they were between", () => {
    const shown = "[db]\nhost = one\npassword =\nport = 1\n\n[mail]\nhost = two\npassword =\nport = 1\n";
    const mine = "[db]\nhost = one\npassword = secret\nport = 1\n\n[mail]\nhost = two\npassword =\nport = 1\n# only here\n";
    assert.equal(mergeLines(mine, shown, `# settings\n${shown.replace("[mail]", "[smtp]")}`)?.text, `# settings\n${mine.replace("[mail]", "[smtp]")}`);
    assert.equal(mergeLines(mine, shown, shown.replace("port = 1", "port = 2")), null, "a line beside it has changed");
    assert.equal(mergeLines(mine, shown, `${shown}\n${shown}`), null, "there are two places like that");
    // One part would take away the line that tells where the other belongs.
    assert.equal(mergeLines("c\nc\na\nHIDDEN\n", "c\nb\na\nc\na\nc\nb\n", "b\nc\na\nc\na\nc\nb\na\nc\nb\n"), null);
    // Each part has its own place in the result, but both would take the same line there.
    assert.equal(mergeLines("p\nFIRST\nq\n1\nx\nSECOND\nr\n", "p\nx\ny\nq\n1\nx\ny\nq\nr\n", "p\nx\ny\nq\nr\n"), null);
  });
});
