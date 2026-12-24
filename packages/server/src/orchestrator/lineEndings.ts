/** Works on bytes, so that no other byte changes whatever the encoding and files may be longer than a string can be. */
const LF = 10;
const CR = 13;

export type LineEnding = "\n" | "\r\n";

/** Whether two texts are the same but for their line endings. */
export function sameLines(a: Buffer, b: Buffer): boolean {
  let i = 0;
  let j = 0;
  for (;;) {
    if (a[i] === CR && a[i + 1] === LF) i += 1;
    if (b[j] === CR && b[j + 1] === LF) j += 1;
    if (i >= a.length || j >= b.length) return i >= a.length && j >= b.length;
    if (a[i] !== b[j]) return false;
    i += 1;
    j += 1;
  }
}

/** The line ending of a text, or null if it has none or more than one kind. */
export function lineEndingOf(text: Buffer): LineEnding | null {
  let found: LineEnding | null = null;
  for (let at = text.indexOf(LF); at >= 0; at = text.indexOf(LF, at + 1)) {
    const kind: LineEnding = text[at - 1] === CR ? "\r\n" : "\n";
    if (found !== null && found !== kind) return null;
    found = kind;
  }
  return found;
}

export function withLineEnding(text: Buffer, ending: LineEnding): Buffer {
  let breaks = 0;
  for (let at = text.indexOf(LF); at >= 0; at = text.indexOf(LF, at + 1)) breaks += 1;
  const out = Buffer.allocUnsafe(text.length + breaks);
  let from = 0;
  let to = 0;
  for (let at = text.indexOf(LF); at >= 0; at = text.indexOf(LF, from)) {
    to += text.copy(out, to, from, text[at - 1] === CR ? at - 1 : at);
    to += out.write(ending, to, "latin1");
    from = at + 1;
  }
  to += text.copy(out, to, from);
  return out.subarray(0, to);
}
