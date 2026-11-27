import dgram from "node:dgram";
import os from "node:os";

/**
 * Pure-Node LAN IPv4 discovery and best-effort mDNS (`_ancilla._tcp.local`) responder.
 * Zero `.node` native addons; uses only `node:os` and `node:dgram`.
 */

const VIRTUAL_IFACE_PATTERN = /vethernet|wsl|docker|vbox|vmware|virbr|br-|tailscale|utun|tun\d|tap\d|hamachi|loopback/i;

function isPrivateRfc1918Primary(ip: string): number {
  if (ip.startsWith("192.168.")) return 0;
  if (ip.startsWith("10.")) return 1;
  const match = /^172\.(\d+)\./.exec(ip);
  if (match) {
    const second = Number(match[1]);
    if (second >= 16 && second <= 31) return 2;
  }
  return 3;
}

function isUsableLanIpv4(ip: string): boolean {
  if (ip.startsWith("127.") || ip.startsWith("169.254.") || ip === "0.0.0.0") return false;
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip);
}

/**
 * Enumerates non-internal IPv4 addresses sorted so physical Wi-Fi / Ethernet RFC1918
 * addresses (`192.168.*`, `10.*`) precede virtual/tunnel adapters (WSL, Docker, Hyper-V).
 */
export function discoverLanIpv4(): string[] {
  const ifaces = os.networkInterfaces();
  const candidates: Array<{ ip: string; virtual: boolean; subnetRank: number; name: string }> = [];
  const seen = new Set<string>();

  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    const isVirtual = VIRTUAL_IFACE_PATTERN.test(name);
    for (const entry of entries) {
      if (entry.internal) continue;
      if (String(entry.family) !== "IPv4") continue;
      if (!isUsableLanIpv4(entry.address) || seen.has(entry.address)) continue;
      seen.add(entry.address);
      candidates.push({
        ip: entry.address,
        virtual: isVirtual,
        subnetRank: isPrivateRfc1918Primary(entry.address),
        name,
      });
    }
  }

  candidates.sort((a, b) => {
    if (a.virtual !== b.virtual) return a.virtual ? 1 : -1;
    if (a.subnetRank !== b.subnetRank) return a.subnetRank - b.subnetRank;
    return a.ip.localeCompare(b.ip);
  });

  return candidates.map((c) => c.ip);
}

// ------------------------------------------------------------------------------------------------
// Pure-Node minimal mDNS responder for `_ancilla._tcp.local`

const MDNS_ADDR = "224.0.0.251";
const MDNS_PORT = 5353;
const SERVICE_TYPE = "_ancilla._tcp.local";

function encodeDnsName(name: string): Buffer {
  const clean = name.replace(/\.$/, "");
  if (!clean) return Buffer.from([0]);
  const labels = clean.split(".").map((label) => {
    const raw = Buffer.from(label, "utf8");
    return Buffer.concat([Buffer.from([raw.length]), raw]);
  });
  return Buffer.concat([...labels, Buffer.from([0])]);
}

function decodeDnsName(buf: Buffer, offset: number): { name: string; nextOffset: number } | null {
  const parts: string[] = [];
  let pos = offset;
  let jumped = false;
  let endOffset = offset;
  let hops = 0;

  while (pos < buf.length && hops < 32) {
    hops += 1;
    const len = buf[pos] as number;
    if (len === 0) {
      if (!jumped) endOffset = pos + 1;
      return { name: parts.join("."), nextOffset: endOffset };
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) return null;
      const ptr = ((len & 0x3f) << 8) | (buf[pos + 1] as number);
      if (!jumped) endOffset = pos + 2;
      jumped = true;
      pos = ptr;
      continue;
    }
    if (len > 63 || pos + 1 + len > buf.length) return null;
    parts.push(buf.subarray(pos + 1, pos + 1 + len).toString("utf8"));
    pos += 1 + len;
  }
  return null;
}

function dnsRecord(name: string, type: number, klass: number, ttl: number, rdata: Buffer): Buffer {
  const nameBuf = encodeDnsName(name);
  const head = Buffer.allocUnsafe(10);
  head.writeUInt16BE(type, 0);
  head.writeUInt16BE(klass, 2);
  head.writeUInt32BE(ttl, 4);
  head.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([nameBuf, head, rdata]);
}

function encodeTxtRdata(entries: readonly string[]): Buffer {
  if (entries.length === 0) return Buffer.from([0]);
  return Buffer.concat(
    entries.map((entry) => {
      const b = Buffer.from(entry, "utf8").subarray(0, 255);
      return Buffer.concat([Buffer.from([b.length]), b]);
    }),
  );
}

function encodeSrvRdata(priority: number, weight: number, port: number, target: string): Buffer {
  const head = Buffer.allocUnsafe(6);
  head.writeUInt16BE(priority, 0);
  head.writeUInt16BE(weight, 2);
  head.writeUInt16BE(port, 4);
  return Buffer.concat([head, encodeDnsName(target)]);
}

function encodeARdata(ip: string): Buffer | null {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return Buffer.from(parts);
}

export interface MdnsAdvertiserOptions {
  instanceName: string;
  hostLabel: string;
  port: number;
  txt: readonly string[];
  ips: () => string[];
  log?: (line: string) => void;
}

export class MdnsAdvertiser {
  private socket: dgram.Socket | null = null;
  private closed = false;
  private announceTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly opts: MdnsAdvertiserOptions) {}

  start(): boolean {
    if (this.socket || this.closed) return Boolean(this.socket);
    try {
      const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
      sock.on("error", (err) => {
        this.opts.log?.(`companion mdns: ${err.message}`);
      });
      sock.on("message", (msg) => {
        this.handlePacket(msg);
      });
      sock.bind(MDNS_PORT, () => {
        if (this.closed) {
          try {
            sock.close();
          } catch {
            /* ignore */
          }
          return;
        }
        try {
          sock.addMembership(MDNS_ADDR);
          sock.setMulticastTTL(255);
          sock.setMulticastLoopback(true);
        } catch (err) {
          this.opts.log?.(`companion mdns multicast setup skipped: ${err instanceof Error ? err.message : String(err)}`);
        }
        this.sendAnnouncement(120);
      });
      this.socket = sock;
      this.announceTimer = setInterval(() => this.sendAnnouncement(120), 60_000);
      this.announceTimer.unref?.();
      return true;
    } catch (err) {
      this.opts.log?.(`companion mdns disabled: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  private handlePacket(buf: Buffer): void {
    if (buf.length < 12) return;
    const flags = buf.readUInt16BE(2);
    if ((flags & 0x8000) !== 0) return; // ignore responses
    const qdCount = buf.readUInt16BE(4);
    let pos = 12;
    for (let i = 0; i < qdCount && pos < buf.length; i += 1) {
      const decoded = decodeDnsName(buf, pos);
      if (!decoded || decoded.nextOffset + 4 > buf.length) return;
      const qname = decoded.name.toLowerCase();
      const qtype = buf.readUInt16BE(decoded.nextOffset);
      pos = decoded.nextOffset + 4;
      const hostFqdn = `${this.opts.hostLabel.toLowerCase()}.local`;
      const svcFqdn = `${this.opts.instanceName.toLowerCase()}.${SERVICE_TYPE}`;
      if (
        (qname === SERVICE_TYPE && (qtype === 12 || qtype === 255)) ||
        (qname === svcFqdn && (qtype === 33 || qtype === 16 || qtype === 255)) ||
        (qname === hostFqdn && (qtype === 1 || qtype === 255))
      ) {
        this.sendAnnouncement(120);
        return;
      }
    }
  }

  private sendAnnouncement(ttl: number): void {
    if (!this.socket || this.closed) return;
    const ips = this.opts.ips();
    if (ips.length === 0) return;
    const serviceInstance = `${this.opts.instanceName}.${SERVICE_TYPE}`;
    const hostTarget = `${this.opts.hostLabel}.local`;
    const answers: Buffer[] = [
      dnsRecord(SERVICE_TYPE, 12, 0x0001, ttl, encodeDnsName(serviceInstance)), // PTR
      dnsRecord(serviceInstance, 33, 0x8001, ttl, encodeSrvRdata(0, 0, this.opts.port, hostTarget)), // SRV
      dnsRecord(serviceInstance, 16, 0x8001, ttl, encodeTxtRdata(this.opts.txt)), // TXT
    ];
    for (const ip of ips) {
      const rdata = encodeARdata(ip);
      if (rdata) answers.push(dnsRecord(hostTarget, 1, 0x8001, ttl, rdata)); // A
    }
    const header = Buffer.allocUnsafe(12);
    header.writeUInt16BE(0, 0);
    header.writeUInt16BE(0x8400, 2); // authoritative response
    header.writeUInt16BE(0, 4);
    header.writeUInt16BE(answers.length, 6);
    header.writeUInt16BE(0, 8);
    header.writeUInt16BE(0, 10);
    const packet = Buffer.concat([header, ...answers]);
    try {
      this.socket.send(packet, MDNS_PORT, MDNS_ADDR);
    } catch {
      /* ignore transient multicast send errors */
    }
  }

  close(): void {
    if (this.closed) return;
    if (this.announceTimer) {
      clearInterval(this.announceTimer);
      this.announceTimer = null;
    }
    if (this.socket) {
      this.sendAnnouncement(0);
      try {
        this.socket.close();
      } catch {
        /* ignore */
      }
      this.socket = null;
    }
    this.closed = true;
  }
}
