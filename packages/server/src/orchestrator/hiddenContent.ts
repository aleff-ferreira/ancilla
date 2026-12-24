import { randomBytes } from "node:crypto";

/**
 * A git filter may keep a part of a file out of git: the output of notebooks, a password, the user's own formatting.
 * Agents get to see and change the file without it. When their version goes to the user, that part has to go back to
 * where it belongs, and only there.
 */

/** Largest part of a file, in lines times lines, in which differences are looked for. */
const MAX_COMPARED = 4_000_000;

/** What has to become of `a` to get `b`: which lines, from one to before another, give way to which. Null if that is too much. */
function replacements(a: readonly string[], b: readonly string[]): Array<{ from: number; to: number; lines: string[] }> | null {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let [endA, endB] = [a.length, b.length];
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) [endA, endB] = [endA - 1, endB - 1];
  const [n, width] = [endA - start, endB - start + 1];
  if ((n + 1) * width > MAX_COMPARED) return null;
  /** How many lines the rests of both have in common, by where the rests begin. */
  const common = new Uint32Array((n + 1) * width);
  const equal = (i: number, j: number): boolean => i < n && j < width - 1 && a[start + i] === b[start + j];
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = width - 2; j >= 0; j -= 1) {
      common[i * width + j] = equal(i, j) ? common[(i + 1) * width + j + 1]! + 1 : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
    }
  }
  const found: Array<{ from: number; to: number; lines: string[] }> = [];
  for (let i = 0, j = 0; i < n || j < width - 1; ) {
    if (equal(i, j)) {
      [i, j] = [i + 1, j + 1];
      continue;
    }
    const [fromA, fromB] = [i, j];
    while ((i < n || j < width - 1) && !equal(i, j)) {
      if (j === width - 1 || (i < n && common[(i + 1) * width + j]! >= common[i * width + j + 1]!)) i += 1;
      else j += 1;
    }
    found.push({ from: start + fromA, to: start + i, lines: b.slice(start + fromB, start + j) });
  }
  return found;
}

/**
 * The agents' text with what the user's has otherwise than the agents were shown. Each such part goes where the same
 * lines are around it. Null if they are gone, or are there more than once, so that nobody can tell where it belongs.
 */
export function mergeLines(mine: string, shown: string, result: string): { text: string; complete: true } | null {
  const linesOf = (text: string): string[] => (text === "" ? [] : text.split(/(?<=\n)/));
  const [own, base, now] = [linesOf(mine), linesOf(shown), linesOf(result)];
  const parts = replacements(base, own);
  if (!parts) return null;
  /** The one place where a text has these lines. Before its first and after its last there is a line that is undefined. */
  const onlyPlace = (text: readonly string[], lines: ReadonlyArray<string | undefined>): number | null => {
    let place: number | null = null;
    for (let at = -1; at + lines.length <= text.length + 1; at += 1) {
      if (!lines.every((line, i) => text[at + i] === line)) continue;
      if (place !== null) return null;
      place = at;
    }
    return place;
  };
  const changes: Array<{ at: number; count: number; lines: string[] }> = [];
  // Lines have odd numbers here, and the gaps before them even ones.
  const [taken, anchors] = [new Set<number>(), new Set<number>()];
  for (const { from, to, lines } of parts) {
    const around = Array.from({ length: to - from + 2 }, (_, i) => base[from - 1 + i]);
    const place = onlyPlace(base, around) === null ? null : onlyPlace(now, around);
    if (place === null) return null;
    const at = place + 1;
    // Two parts cannot go to the same place.
    for (let i = to > from ? 2 * at + 1 : 2 * at; i <= Math.max(2 * at, 2 * (at + to - from) - 1); i += 1) {
      if (taken.has(i)) return null;
      taken.add(i);
    }
    for (const line of [at - 1, at + to - from]) anchors.add(2 * line + 1);
    changes.push({ at, count: to - from, lines });
  }
  // Nor may one take away the line that tells where another belongs.
  for (const line of anchors) if (taken.has(line)) return null;
  // From the end on, so that the places hold. Where lines give way right after a gap, they go first.
  for (const { at, count, lines } of changes.sort((a, b) => b.at - a.at || b.count - a.count)) now.splice(at, count, ...lines);
  return { text: now.join(""), complete: true };
}

interface Cell {
  id?: unknown;
  cell_type?: unknown;
  source?: unknown;
  [key: string]: unknown;
}
interface Notebook {
  cells: Cell[];
  [key: string]: unknown;
}

/*
 * In notebooks the lines around an output are the same in every cell. There it is the code of a cell that tells where
 * its output belongs.
 */

/** Python also writes numbers into notebooks that JSON does not have. They pass as texts that nothing else can be. */
function readable(text: string): string {
  const parts: string[] = [];
  // Not one expression for all of it: a text in quotes may be a whole video.
  for (let at = 0; at < text.length; ) {
    const quote = text.indexOf('"', at);
    parts.push(text.slice(at, quote < 0 ? undefined : quote).replace(/-?\bInfinity\b|\bNaN\b/g, (found) => `"\\u0000${found}"`));
    if (quote < 0) break;
    for (at = quote + 1; ; at += 1) {
      at = text.indexOf('"', at);
      if (at < 0) at = text.length;
      let escapes = 0;
      while (text[at - 1 - escapes] === "\\") escapes += 1;
      if (at === text.length || escapes % 2 === 0) break;
    }
    at += 1;
    parts.push(text.slice(quote, at));
  }
  return parts.join("");
}
const asWritten = (text: string): string => text.replace(/"\\u0000(NaN|-?Infinity)"/g, "$1");

/** Numbers keep the spelling they have in the file: 1.0 must not become 1, and no digit may get lost. */
type Raw = (this: unknown, key: string, value: unknown, context?: { source?: string }) => unknown;
const { rawJSON } = JSON as unknown as { rawJSON: (text: string) => unknown };
const keepNumbers: Raw = (_key, value, context) => (typeof value === "number" ? rawJSON(context!.source!) : value);

function parse(text: string): Notebook | null {
  for (const form of [(it: string): string => it, readable]) {
    try {
      const book = JSON.parse(form(text), keepNumbers as Parameters<typeof JSON.parse>[1]) as Notebook | null;
      return book && Array.isArray(book.cells) && book.cells.every((cell) => cell !== null && typeof cell === "object") ? book : null;
    } catch {
      // Then perhaps in the other form.
    }
  }
  return null;
}

/** How a notebook is written; if it cannot be told to the letter, as Jupyter writes it. */
function writerLike(like: string, book: Notebook): (book: Notebook) => string {
  const ways = [1, 2, 4, "\t", 0].flatMap((indent) => ["\n", ""].map((end) => (it: Notebook): string => asWritten(JSON.stringify(it, null, indent)) + end));
  return ways.find((write) => write(book) === like) ?? ways[0]!;
}

const text = (value: unknown): string => JSON.stringify(value) ?? "";
const codeOf = (cell: Cell): string => text([cell.cell_type, Array.isArray(cell.source) ? cell.source.join("") : cell.source]);

/**
 * Gives `to` what `mine` has otherwise than `shown`, where `to` still is as it was shown. Tells whether all of it found
 * its place.
 */
function giveBack(mine: Record<string, unknown>, shown: Record<string, unknown>, to: Record<string, unknown>, except: string): boolean {
  let complete = true;
  for (const key of Object.keys(mine)) {
    if (key === except || text(mine[key]) === text(shown[key])) continue;
    if (text(to[key]) === text(shown[key])) to[key] = mine[key];
    else complete = false;
  }
  return complete;
}

/** Something that a cell can be recognised by. */
type Sign = (cells: readonly Cell[], i: number) => string;

/** The cells that a sign belongs to alone. */
function bySign(cells: readonly Cell[], signOf: Sign): Map<string, number> {
  const [found, twice] = [new Map<string, number>(), new Set<string>()];
  for (const i of cells.keys()) {
    const sign = signOf(cells, i);
    if (found.has(sign)) twice.add(sign);
    found.set(sign, i);
  }
  for (const sign of twice) found.delete(sign);
  return found;
}

/**
 * Where the cells of a notebook are in a changed version of it. A cell is recognised by its code. Where the same code
 * is in several cells, their ids tell which is which, or else the cells on both sides.
 */
function placesOf(cells: readonly Cell[], now: readonly Cell[]): Map<number, number> {
  const code: Sign = (all, i) => (all[i] ? codeOf(all[i]) : "");
  // Some filters number the cells anew instead of keeping their ids.
  const numbered = cells.every((cell, i) => cell.id === undefined || cell.id === String(i));
  const withId: Sign = (all, i) => `${text(all[i]!.id)} ${code(all, i)}`;
  const withNeighbours: Sign = (all, i) => `${code(all, i - 1)} ${code(all, i)} ${code(all, i + 1)}`;
  const places = new Map<number, number>();
  for (const signOf of numbered ? [code, withNeighbours] : [code, withId, withNeighbours]) {
    const taken = new Set(places.values());
    const there = bySign(now, signOf);
    for (const [sign, i] of bySign(cells, signOf)) {
      const place = there.get(sign);
      if (place !== undefined && !places.has(i) && !taken.has(place)) places.set(i, place);
    }
  }
  return places;
}

/**
 * The agents' notebook with what the user's has beyond what the agents were shown. `complete` is false if some of
 * that has no place in it, as with output of code that has changed. Null if the three do not belong together.
 */
export function mergeNotebook(mine: string, shown: string, result: string): { text: string; complete: boolean } | null {
  const [user, base, book] = [parse(mine), parse(shown), parse(result)];
  if (!user || !base || !book) return null;
  const write = writerLike(result, book);
  // The filter may take content out of cells, but no cells and no code.
  if (user.cells.length !== base.cells.length || user.cells.some((cell, i) => codeOf(cell) !== codeOf(base.cells[i]!))) return null;

  const places = placesOf(base.cells, book.cells);
  let complete = giveBack(user, base, book, "cells");
  const users = new Set<Cell>();
  for (const [i, cell] of user.cells.entries()) {
    const shownCell = base.cells[i]!;
    const place = places.has(i) ? book.cells[places.get(i)!] : undefined;
    if (place && cell.id !== undefined && cell.id !== shownCell.id) {
      place.id = cell.id;
      users.add(place);
    }
    if (place) giveBack(cell, shownCell, place, "id");
    // Other things that a filter takes out, such as when a cell was run, are no loss if the cell has changed.
    if (["outputs", "attachments"].some((key) => text(cell[key]) !== text(shownCell[key]) && text(place?.[key]) !== text(cell[key]))) complete = false;
  }
  // No two cells may have the same id.
  const taken = new Set([...users].map((cell) => cell.id));
  for (const cell of book.cells) {
    if (users.has(cell) || cell.id === undefined) continue;
    while (taken.has(cell.id)) cell.id = randomBytes(4).toString("hex");
    taken.add(cell.id);
  }
  return { text: write(book), complete };
}
