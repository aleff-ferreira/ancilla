import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Common git config flags passed on every transactional git command to guarantee cross-platform safety. */
export const GIT_TXN_FLAGS: readonly string[] = [
  "-c",
  "user.name=Ancilla",
  "-c",
  "user.email=ancilla@local",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  // An index in two parts could not be copied as one file.
  "-c",
  "core.splitIndex=false",
  "-c",
  "core.safecrlf=false",
  "-c",
  "core.longpaths=true",
  // Hooks are for what the user does, not for making copies: a failing post-checkout hook would stop every agent.
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "gc.auto=0",
];

/**
 * Runs git. `paths`, or `records` in the form that the command takes, are given to it on its standard input, which
 * takes any number of them.
 */
export async function execGit(
  cwd: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; maxBuffer?: number; signal?: AbortSignal; timeout?: number; allowFailure?: boolean; paths?: readonly string[]; records?: readonly string[] } = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const fullArgs = [...GIT_TXN_FLAGS, ...args, ...(options.paths ? ["-z", "--stdin"] : [])];
  if (options.records) fullArgs.splice(fullArgs.length - 1, 0, "-z");
  try {
    const running = execFileAsync("git", fullArgs, {
      cwd,
      env: options.env ?? process.env,
      // Lists of every file in a very large repository can be long. Patches, which can be longer, go through files.
      maxBuffer: options.maxBuffer ?? 256 * 1024 * 1024,
      windowsHide: true,
      signal: options.signal,
      ...(options.timeout ? { timeout: options.timeout, killSignal: "SIGKILL" } : {}),
    });
    const input = options.records ?? options.paths;
    if (input) {
      // Git may end before it has read them all, and says why itself.
      running.child.stdin?.on("error", () => undefined);
      running.child.stdin?.end(input.map((entry) => `${entry}\0`).join(""));
    }
    const res = await running;
    return {
      stdout: String(res.stdout ?? ""),
      stderr: String(res.stderr ?? ""),
      exitCode: 0,
    };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
    const exitCode = typeof e.code === "number" ? e.code : 1;
    if (options.allowFailure) {
      return {
        stdout: String(e.stdout ?? ""),
        stderr: String(e.stderr ?? e.message ?? ""),
        exitCode,
      };
    }
    throw new Error(`git ${args.join(" ")} failed (exit ${exitCode}): ${String(e.stderr ?? e.message ?? "").trim()}`);
  }
}

/**
 * Stores a file's content as the user's filters and settings hand it to git for `path`, and returns its id. Git runs
 * in the project, not where the file is, so that a filter does not find anything of an agent's there. Only a plain
 * file is read, never what a link leads to.
 */
export async function storeForPath(
  repoRoot: string,
  path: string,
  file: string,
  options: { env: NodeJS.ProcessEnv; signal: AbortSignal; timeout: number },
): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`${path} is not a file`);
    const git = spawn("git", [...GIT_TXN_FLAGS, "hash-object", "-w", "--stdin", `--path=${path}`], {
      ...options,
      cwd: repoRoot,
      windowsHide: true,
      killSignal: "SIGKILL",
    });
    let [out, errors] = ["", ""];
    git.stdout.on("data", (part: Buffer) => (out += part.toString("latin1")));
    git.stderr.on("data", (part: Buffer) => (errors += part.toString("utf8")));
    const ended = new Promise<number | null>((resolve, reject) => {
      git.on("error", reject);
      git.on("close", resolve);
      // If it is ended from outside, a filter that hangs goes on holding the pipes.
      git.on("exit", (_code, signal) => signal && resolve(null));
    });
    const sent = pipeline(handle.createReadStream({ autoClose: false }), git.stdin).then(() => null, (error: unknown) => error);
    const [code, cutOff] = await Promise.all([ended, sent]);
    if (code !== 0 || cutOff) throw new Error(`git could not take in ${path}: ${errors.trim() || (cutOff instanceof Error ? cutOff.message : `exit ${code}`)}`);
    return out.trim();
  } finally {
    await handle.close();
  }
}
