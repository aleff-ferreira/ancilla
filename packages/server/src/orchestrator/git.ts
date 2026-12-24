import { execFile } from "node:child_process";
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

/** Runs git. With `paths`, they are given to it on its standard input, which takes any number of them. */
export async function execGit(
  cwd: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; maxBuffer?: number; signal?: AbortSignal; allowFailure?: boolean; paths?: readonly string[] } = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const fullArgs = [...GIT_TXN_FLAGS, ...args, ...(options.paths ? ["-z", "--stdin"] : [])];
  try {
    const running = execFileAsync("git", fullArgs, {
      cwd,
      env: options.env ?? process.env,
      // Lists of every file in a very large repository can be long. Patches, which can be longer, go through files.
      maxBuffer: options.maxBuffer ?? 256 * 1024 * 1024,
      windowsHide: true,
      signal: options.signal,
    });
    if (options.paths) {
      // Git may end before it has read them all, and says why itself.
      running.child.stdin?.on("error", () => undefined);
      running.child.stdin?.end(options.paths.map((path) => `${path}\0`).join(""));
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
