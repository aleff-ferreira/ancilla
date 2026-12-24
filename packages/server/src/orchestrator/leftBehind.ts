import { execFile } from "node:child_process";
import { readFile, readdir, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { promisify } from "node:util";
import type { EndedServer } from "@ancilla/daemon";

/**
 * To try something out, agents start servers in their copies of a project, and may forget to end them. Once the copies
 * are gone, such a server would only hold on to its port, or go on showing one agent's version. Other programs are left
 * alone, even if they have to do with a copy: the user may have opened a file there, or work in a terminal that an agent
 * was the first to start.
 */

const execFileAsync = promisify(execFile);

/** Longest that a server may take to end by itself. */
const GRACE_MS = 1_000;

interface Program {
  id: number;
  parent: number;
  command: string;
  /** Whether it works in the folder, or was started with a path in there, and is not one of the user's. */
  ofFolder: boolean;
  /** The ports on which it takes connections. */
  ports: number[];
}

const names = (folders: readonly string[]): RegExp => {
  const escaped = folders.map((folder) => folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`(?:${escaped.join("|")})(?![\\w.-])`, process.platform === "win32" ? "i" : "");
};

/**
 * Whether a program is of a folder, by its command, by where it works and by whether it has a terminal. An editor or a
 * browser in which the user has opened a file of the folder has none, but works where the desktop has started it.
 */
const isOf = (folder: RegExp, command: string, place: string, terminal: boolean): boolean =>
  !terminal && (folder.test(place) || (folder.test(command) && place !== "/" && place !== homedir()));

async function onLinux(folder: RegExp): Promise<Program[]> {
  const text = (path: string): Promise<string> => readFile(path, "utf8").catch(() => "");
  const ids = (await readdir("/proc")).filter((name) => /^\d+$/.test(name));
  const programs = ids.map(async (id): Promise<Program[]> => {
    const [status, command, place] = await Promise.all([text(`/proc/${id}/stat`), text(`/proc/${id}/cmdline`), readlink(`/proc/${id}/cwd`).catch(() => "")]);
    // After the name in brackets: state, parent, group, session, terminal.
    const [, parent, , , terminal] = status.slice(status.lastIndexOf(")") + 2).split(" ");
    if (parent === undefined) return [];
    const ofFolder = isOf(folder, command, place, terminal !== "0");
    const ports = new Set<number>();
    if (ofFolder) {
      const open = await readdir(`/proc/${id}/fd`).catch(() => []);
      const links = await Promise.all(open.map((fd) => readlink(`/proc/${id}/fd/${fd}`).catch(() => "")));
      const sockets = new Set(links.map((link) => /^socket:\[(\d+)\]$/.exec(link)?.[1]));
      for (const table of [await text(`/proc/${id}/net/tcp`), await text(`/proc/${id}/net/tcp6`)]) {
        for (const line of table.split("\n").slice(1)) {
          // The number, "address:port", the other side, and the state, of which 0A is listening. The tenth is the socket.
          const [, local, , state, , , , , , socket] = line.trim().split(/\s+/);
          if (state === "0A" && sockets.has(socket)) ports.add(Number.parseInt(local!.split(":")[1]!, 16));
        }
      }
    }
    return [{ id: Number(id), parent: Number(parent), command: command.replaceAll("\0", " ").trim(), ofFolder, ports: [...ports] }];
  });
  return (await Promise.all(programs)).flat();
}

async function onMac(folder: RegExp): Promise<Program[]> {
  const run = (command: string, args: string[]): Promise<string> =>
    // It ends with 1 if it may not look at some programs.
    execFileAsync(command, args, { maxBuffer: 64 * 1024 * 1024 }).then((res) => res.stdout, (error: { stdout?: string }) => error.stdout ?? "");
  const [listed, listening, places] = await Promise.all([
    run("ps", ["-axww", "-o", "pid=,ppid=,tty=,command="]),
    run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"]),
    run("lsof", ["-a", "-d", "cwd", "-Fpn"]),
  ]);
  /** From lines of "p<id>" and "n<name>". */
  const byId = (output: string): Map<number, string[]> => {
    const found = new Map<number, string[]>();
    let id = 0;
    for (const line of output.split("\n")) {
      if (line.startsWith("p")) id = Number(line.slice(1));
      else if (line.startsWith("n")) found.set(id, [...(found.get(id) ?? []), line.slice(1)]);
    }
    return found;
  };
  const [ports, place] = [byId(listening), byId(places)];
  return listed.split("\n").flatMap((line) => {
    const [, id, parent, terminal, command] = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line) ?? [];
    if (id === undefined) return [];
    const ofFolder = isOf(folder, command!, place.get(Number(id))?.[0] ?? "", !/^\?+$/.test(terminal!));
    const own = (ports.get(Number(id)) ?? []).map((name) => Number(/:(\d+)$/.exec(name)?.[1]));
    return [{ id: Number(id), parent: Number(parent), command: command!, ofFolder, ports: [...new Set(own)] }];
  });
}

/** On Windows it cannot be seen where a program works, only how it was started and whether it has a window. */
async function onWindows(folder: RegExp): Promise<Program[]> {
  const query = [
    "$ports = @{}",
    "Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ForEach-Object { $ports[[int]$_.OwningProcess] += @($_.LocalPort) }",
    "$windows = @{}",
    "Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { $windows[[int]$_.Id] = $true }",
    "Get-CimInstance Win32_Process | Where-Object { -not $windows[[int]$_.ProcessId] } | ForEach-Object { '{0} {1} {2} {3}' -f $_.ProcessId, $_.ParentProcessId, (@($ports[[int]$_.ProcessId]) -join ','), $_.CommandLine }",
  ].join("\n");
  const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", query], {
    windowsHide: true,
    timeout: 20_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout.split(/\r?\n/).flatMap((line) => {
    const [, id, parent, ports, command] = /^(\d+) (\d+) ([\d,]*) (.*)$/.exec(line) ?? [];
    if (id === undefined) return [];
    const started = command!.replaceAll("/", "\\");
    return [{ id: Number(id), parent: Number(parent), command: command!, ofFolder: folder.test(started), ports: [...new Set(ports!.split(",").filter(Boolean).map(Number))] }];
  });
}

/** The servers of a folder, and the programs that hold them, such as `npm run dev` or one that starts them again. */
async function serversOf(folders: readonly string[]): Promise<{ servers: Program[]; all: Program[] }> {
  const folder = names(folders);
  const programs = await (process.platform === "linux" ? onLinux : process.platform === "win32" ? onWindows : onMac)(folder);
  const byId = new Map(programs.map((program) => [program.id, program]));
  const servers = programs.filter(({ id, ofFolder, ports }) => ofFolder && ports.length > 0 && id !== process.pid);
  const all = new Set(servers);
  for (const server of servers) {
    for (let above = byId.get(server.parent); above?.ofFolder && above.id !== process.pid && !all.has(above); above = byId.get(above.parent)) all.add(above);
  }
  return { servers, all: [...all] };
}

/** Ends the servers that agents have left running in a folder, and tells which there were. */
export async function endServersIn(folder: string): Promise<EndedServer[]> {
  const folders = [...new Set([folder, await realpath(folder).catch(() => folder)])];
  const look = (): ReturnType<typeof serversOf> => serversOf(folders).catch(() => ({ servers: [], all: [] }));
  const send = (programs: readonly Program[], signal: NodeJS.Signals): void => {
    for (const { id } of programs) {
      try {
        process.kill(id, signal);
      } catch {
        // It has ended by itself, or belongs to somebody else.
      }
    }
  };
  const { servers, all } = await look();
  send(all, "SIGTERM");
  // On Windows that does not leave them a choice.
  if (process.platform !== "win32") {
    const known = new Set(all.map(({ id }) => id));
    let left = all;
    for (const until = Date.now() + GRACE_MS; left.length > 0 && Date.now() < until; ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      left = (await look()).all.filter(({ id }) => known.has(id));
    }
    send(left, "SIGKILL");
  }
  return servers.map(({ command, ports }) => ({ command, ports }));
}
