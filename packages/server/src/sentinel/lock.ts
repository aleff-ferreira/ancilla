import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * One Sentinel at a time. The Sentinel acts on the network, so two of them (the one inside the app window and the standalone one
 * that outlives it) must never both be running. The lock is a file in the Sentinel's folder that only one process can create
 * (an exclusive create is atomic on every OS), holding who owns it and when it last said so. The owner rewrites it every few
 * seconds; a lock whose owner has not done so for `staleMs`, or whose process is gone, is taken over, and of several processes
 * that try at once only one wins (the rename that sets the old file aside succeeds for one of them).
 */

export type LockMode = "server" | "standalone";

export interface LockInfo {
  pid: number;
  mode: LockMode;
  /** Tells one owner from another even when a process id is reused. */
  nonce: string;
  startedAt: number;
  beatAt: number;
  /** Where the standalone Sentinel listens on this machine's loopback address, or null. */
  port: number | null;
}

export interface LockOptions {
  dir: string;
  mode: LockMode;
  now?: () => number;
  pid?: number;
  /** An owner that has been silent this long is gone. */
  staleMs?: number;
  /** Whether a process exists; the default asks the OS. */
  alive?: (pid: number) => boolean;
}

export type Acquired = { ok: true } | { ok: false; holder: LockInfo | null };

export const LOCK_FILE = "instance.lock";
export const STALE_MS = 20_000;
export const BEAT_MS = 5_000;

/** Whether a process with this id exists (one this account may not signal still counts). */
export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists and is somebody else's.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function parse(text: string): LockInfo | null {
  try {
    const value = JSON.parse(text) as Partial<LockInfo>;
    if (typeof value.pid !== "number" || typeof value.nonce !== "string" || typeof value.startedAt !== "number" || typeof value.beatAt !== "number") return null;
    if (value.mode !== "server" && value.mode !== "standalone") return null;
    return { pid: value.pid, mode: value.mode, nonce: value.nonce, startedAt: value.startedAt, beatAt: value.beatAt, port: typeof value.port === "number" ? value.port : null };
  } catch {
    return null;
  }
}

export class InstanceLock {
  private readonly file: string;
  private readonly now: () => number;
  private readonly pid: number;
  private readonly staleMs: number;
  private readonly alive: (pid: number) => boolean;
  private mine: LockInfo | null = null;

  constructor(private readonly options: LockOptions) {
    this.file = join(options.dir, LOCK_FILE);
    this.now = options.now ?? Date.now;
    this.pid = options.pid ?? process.pid;
    this.staleMs = options.staleMs ?? STALE_MS;
    this.alive = options.alive ?? processExists;
  }

  holds(): boolean {
    return this.mine !== null;
  }

  /** What the file says right now: the info, `absent`, or `unreadable` (empty or half written, or not ours at all). */
  private read(): LockInfo | "absent" | "unreadable" {
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable";
    }
    return parse(text) ?? "unreadable";
  }

  private staleInfo(info: LockInfo): boolean {
    if (this.mine && info.nonce === this.mine.nonce) return false;
    return this.now() - info.beatAt > this.staleMs || !this.alive(info.pid);
  }

  /** A file that cannot be read is a lock being written, unless it has sat there unchanged for a long time. */
  private staleUnreadable(): boolean {
    try {
      return this.now() - statSync(this.file).mtimeMs > this.staleMs;
    } catch {
      return true;
    }
  }

  /** The owner right now, or null when nobody is running it (free, or the owner is gone). Never changes anything. */
  holder(): LockInfo | null {
    const info = this.read();
    if (info === "absent" || info === "unreadable") return null;
    return this.staleInfo(info) ? null : info;
  }

  tryAcquire(): Acquired {
    if (this.mine) return { ok: true };
    mkdirSync(this.options.dir, { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 4; attempt++) {
      const info: LockInfo = { pid: this.pid, mode: this.options.mode, nonce: randomBytes(8).toString("hex"), startedAt: this.now(), beatAt: this.now(), port: null };
      try {
        writeFileSync(this.file, JSON.stringify(info), { flag: "wx", mode: 0o600 });
        this.mine = info;
        return { ok: true };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const held = this.read();
      if (held === "absent") continue;
      if (held === "unreadable" ? !this.staleUnreadable() : !this.staleInfo(held)) return { ok: false, holder: held === "unreadable" ? null : held };
      // Its owner is gone. Of everyone who got here, only one rename succeeds; the others look again.
      const aside = `${this.file}.stale-${randomBytes(4).toString("hex")}`;
      try {
        renameSync(this.file, aside);
      } catch {
        continue;
      }
      rmSync(aside, { force: true });
    }
    return { ok: false, holder: this.holder() };
  }

  /** Says that the owner is still here. False when the lock is no longer ours: another process took it over while this one was suspended or starved. */
  beat(): boolean {
    const mine = this.mine;
    if (!mine) return false;
    const info = this.read();
    if (info === "absent" || info === "unreadable" || info.nonce !== mine.nonce) {
      this.mine = null;
      return false;
    }
    this.write({ ...mine, beatAt: this.now() });
    return true;
  }

  setPort(port: number | null): void {
    if (this.mine) this.write({ ...this.mine, port });
  }

  private write(info: LockInfo): void {
    this.mine = info;
    const temporary = `${this.file}.${this.pid}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(info), { mode: 0o600 });
      renameSync(temporary, this.file);
    } catch {
      // A busy file is tried again at the next beat; the owner has until `staleMs` to get through.
      rmSync(temporary, { force: true });
    }
  }

  /** Beats every `beatMs` until stopped; `lost` runs once if the lock turns out not to be ours any more. Returns the stop function. */
  keep(lost: () => void, beatMs: number = BEAT_MS): () => void {
    const timer = setInterval(() => {
      if (!this.beat()) {
        clearInterval(timer);
        lost();
      }
    }, beatMs);
    timer.unref();
    return () => clearInterval(timer);
  }

  release(): void {
    const mine = this.mine;
    this.mine = null;
    if (!mine) return;
    // Only a lock that is still ours is removed.
    const info = this.read();
    if (info !== "absent" && info !== "unreadable" && info.nonce === mine.nonce) rmSync(this.file, { force: true });
  }
}
