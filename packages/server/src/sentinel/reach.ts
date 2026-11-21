import { connect } from "node:net";

/**
 * Whether the internet can be reached, asked in the plainest way there is: open a TCP connection to a public address and close it
 * at once, sending nothing. It is the second proof the order needs before it will touch a Wi-Fi link whose gateway answers: the
 * connectivity hint of Windows can say "local network only" on a network that blocks Windows' own probe, so the hint alone is
 * never enough. The internet counts as down only when every address in the manifest fails; one that connects means it is up.
 *
 * The addresses are IPv4 literals, so that a broken DNS cannot be mistaken for a broken internet, and they must be public: an
 * address on the local network would answer when the internet does not, and prove nothing.
 */

export type ReachResult = "connected" | "failed" | "untried";

export interface Reach {
  /**
   * "connected" when any of the endpoints accepted a connection, "failed" when at least two valid ones were tried and every one
   * failed, "untried" when there was not enough to try (nothing is concluded from that).
   */
  check(endpoints: readonly string[]): Promise<ReachResult>;
}

/** Two independent public addresses (Cloudflare's and Google's resolvers) on the HTTPS port. */
export const DEFAULT_ENDPOINTS: readonly string[] = ["1.1.1.1:443", "8.8.8.8:443"];
export const MIN_ENDPOINTS = 2;
export const MAX_ENDPOINTS = 4;

/** Address ranges that are not the public internet: private, loopback, link-local, shared, documentation, benchmarking, multicast and reserved. */
const NOT_PUBLIC: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 8],
  [0x0a000000, 8],
  [0x64400000, 10],
  [0x7f000000, 8],
  [0xa9fe0000, 16],
  [0xac100000, 12],
  [0xc0000000, 24],
  [0xc0000200, 24],
  [0xc0a80000, 16],
  [0xc6120000, 15],
  [0xc6336400, 24],
  [0xcb007100, 24],
  [0xe0000000, 4],
  [0xf0000000, 4],
];

/** An IPv4 literal and a port as `host:port`, or null. The host must be public; numbers carry no leading zeros (so none is read as octal). */
export function parseEndpoint(text: unknown): { host: string; port: number } | null {
  if (typeof text !== "string" || text.length > 21) return null;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{1,5})$/.exec(text);
  if (!match) return null;
  const parts = match.slice(1, 6);
  if (parts.some((part) => part.length > 1 && part.startsWith("0"))) return null;
  const [a, b, c, d] = parts.slice(0, 4).map(Number) as [number, number, number, number];
  const port = Number(parts[4]);
  if ([a, b, c, d].some((octet) => octet > 255) || port < 1 || port > 65535) return null;
  const address = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
  for (const [base, bits] of NOT_PUBLIC) {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    if ((address & mask) >>> 0 === base) return null;
  }
  return { host: `${a}.${b}.${c}.${d}`, port };
}

export function validEndpoint(text: unknown): text is string {
  return parseEndpoint(text) !== null;
}

/** Opens a connection and closes it, sending nothing: true when it was accepted within the time. */
export type Connect = (host: string, port: number, timeoutMs: number) => Promise<boolean>;

export const tcpConnect: Connect = (host, port, timeoutMs) =>
  new Promise((resolve) => {
    const socket = connect({ host, port, family: 4 });
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });

export interface TcpReachOptions {
  connect?: Connect;
  timeoutMs?: number;
}

export class TcpReach implements Reach {
  private readonly connect: Connect;
  private readonly timeoutMs: number;

  constructor(options: TcpReachOptions = {}) {
    this.connect = options.connect ?? tcpConnect;
    this.timeoutMs = options.timeoutMs ?? 2500;
  }

  async check(endpoints: readonly string[]): Promise<ReachResult> {
    let tried = 0;
    for (const text of endpoints) {
      const endpoint = parseEndpoint(text);
      // An address that is not a public one is not tried at all, whoever put it in the list.
      if (endpoint === null) continue;
      tried++;
      let ok = false;
      try {
        ok = await this.connect(endpoint.host, endpoint.port, this.timeoutMs);
      } catch {
        ok = false;
      }
      if (ok) return "connected";
    }
    return tried >= MIN_ENDPOINTS ? "failed" : "untried";
  }
}
