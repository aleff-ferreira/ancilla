import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, stat, statfs } from "node:fs/promises";

/** Files are read in parts and as bytes: they may be larger than memory allows, and in any encoding. */
const PART = 1 << 20;
const LF = 10;
const CR = 13;
const NOTHING = Buffer.alloc(0);

/**
 * How many times the disk must have room for what a run copies: once for the run and once for each agent that works at
 * the same time, with enough left for what they build. Otherwise agents do better without it than on a full disk.
 */
const ROOM_FOR = 10;

export type LineEnding = "\n" | "\r\n";

const partsOf = (file: string): AsyncIterable<Buffer> => createReadStream(file, { highWaterMark: PART });

/** The same text with a line feed alone wherever a carriage return comes before it. */
async function* withoutReturns(parts: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  let held = false;
  for await (const part of parts) {
    let bytes: Buffer = held ? Buffer.concat([Buffer.from([CR]), part]) : part;
    held = bytes.at(-1) === CR;
    if (held) bytes = bytes.subarray(0, -1);
    if (bytes.indexOf(CR) < 0) {
      yield bytes;
      continue;
    }
    const out = Buffer.allocUnsafe(bytes.length);
    let to = 0;
    for (let from = 0; from < bytes.length; from += 1) if (bytes[from] !== CR || bytes[from + 1] !== LF) out[to++] = bytes[from]!;
    yield out.subarray(0, to);
  }
  if (held) yield Buffer.from([CR]);
}

async function sameBytes(a: AsyncIterable<Buffer>, b: AsyncIterable<Buffer>): Promise<boolean> {
  const [left, right] = [a[Symbol.asyncIterator](), b[Symbol.asyncIterator]()];
  const more = async (from: AsyncIterator<Buffer>): Promise<Buffer | null> => {
    for (;;) {
      const next = await from.next();
      if (next.done) return null;
      if (next.value.length > 0) return next.value;
    }
  };
  try {
    let [x, y]: [Buffer | null, Buffer | null] = [NOTHING, NOTHING];
    for (;;) {
      if (x?.length === 0) x = await more(left);
      if (y?.length === 0) y = await more(right);
      if (x === null || y === null) return x === y;
      const common = Math.min(x.length, y.length);
      if (!x.subarray(0, common).equals(y.subarray(0, common))) return false;
      x = x.subarray(common);
      y = y.subarray(common);
    }
  } finally {
    await Promise.all([left.return?.(), right.return?.()]);
  }
}

/** How many bytes a run may copy to the disk that a folder is on. */
export async function roomForCopies(folder: string): Promise<number> {
  const { bavail, bsize } = await statfs(folder);
  // Some file systems do not tell what they have room for, and say that it is nothing.
  return bavail > 0 ? (bavail * bsize) / ROOM_FOR : Infinity;
}

/** Windows has no such permission, so there nothing counts as executable. */
export function isExecutable(mode: number): boolean {
  return process.platform !== "win32" && (mode & 0o111) !== 0;
}

/** How two files compare: the same, the same but for their line endings, or different. */
export async function compareFiles(a: string, b: string): Promise<"same" | "line endings" | "different"> {
  const [x, y] = await Promise.all([stat(a), stat(b)]);
  if (x.size === y.size && (await sameBytes(partsOf(a), partsOf(b)))) return "same";
  return (await sameBytes(withoutReturns(partsOf(a)), withoutReturns(partsOf(b)))) ? "line endings" : "different";
}

/** The id that git has for the pointer that Git LFS keeps in place of a file with this content. */
export async function largeFilePointerId(file: string, algorithm: "sha1" | "sha256"): Promise<string> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const part of partsOf(file)) {
    hash.update(part);
    size += part.length;
  }
  const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${hash.digest("hex")}\nsize ${size}\n`;
  return createHash(algorithm).update(`blob ${pointer.length}\0${pointer}`).digest("hex");
}

/** The line ending of a file, or null if it has none or more than one kind. */
export async function lineEndingOf(file: string): Promise<LineEnding | null> {
  let found: LineEnding | null = null;
  let last = 0;
  for await (const part of partsOf(file)) {
    for (let at = part.indexOf(LF); at >= 0; at = part.indexOf(LF, at + 1)) {
      const kind: LineEnding = (at === 0 ? last : part[at - 1]) === CR ? "\r\n" : "\n";
      if (found !== null && found !== kind) return null;
      found = kind;
    }
    last = part.at(-1) ?? last;
  }
  return found;
}

/** Writes a file's text to another, which is there already, with the given line ending throughout. */
export async function copyWithLineEnding(from: string, to: string, ending: LineEnding): Promise<void> {
  const out = await open(to, "w");
  try {
    for await (const part of withoutReturns(partsOf(from))) {
      if (ending === "\n") {
        await out.write(part);
        continue;
      }
      let begin = 0;
      const pieces: Buffer[] = [];
      for (let at = part.indexOf(LF); at >= 0; at = part.indexOf(LF, begin)) {
        pieces.push(part.subarray(begin, at), RETURN_AND_FEED);
        begin = at + 1;
      }
      pieces.push(part.subarray(begin));
      await out.write(Buffer.concat(pieces));
    }
  } finally {
    await out.close();
  }
}
const RETURN_AND_FEED = Buffer.from("\r\n");
