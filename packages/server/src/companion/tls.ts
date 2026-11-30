import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, X509Certificate, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";

/**
 * Pure-Node ECDSA P-256 self-signed X.509 v3 certificate generator & keypair store.
 *
 * Persisting `tls-key.pem` keeps `certPinSha256` (`sha256/<base64(spki)>`) unchanged
 * whenever the host's LAN IPv4 addresses change and SANs are re-signed.
 */

// ------------------------------------------------------------------------------------------------
// Minimal ASN.1 DER primitives

function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSequence(items: readonly Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items: readonly Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derOid(oid: string): Buffer {
  const parts = oid.split(".").map((n) => Number.parseInt(n, 10));
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i]!;
    if (val === 0) {
      out.push(0);
      continue;
    }
    const enc: number[] = [];
    while (val > 0) {
      enc.unshift(val & 0x7f);
      val >>>= 7;
    }
    for (let j = 0; j < enc.length - 1; j += 1) {
      enc[j] = (enc[j] as number) | 0x80;
    }
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
}

function derInteger(bytes: Buffer): Buffer {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0 && ((bytes[start + 1] as number) & 0x80) === 0) {
    start += 1;
  }
  let sliced = bytes.subarray(start);
  if ((sliced[0]! & 0x80) !== 0) {
    sliced = Buffer.concat([Buffer.from([0]), sliced]);
  }
  return derTag(0x02, sliced);
}

function derSmallInt(n: number): Buffer {
  return derTag(0x02, Buffer.from([n]));
}

function derBitString(bytes: Buffer, unusedBits = 0): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]));
}

function derOctetString(bytes: Buffer): Buffer {
  return derTag(0x04, bytes);
}

function derUtf8String(text: string): Buffer {
  return derTag(0x0c, Buffer.from(text, "utf8"));
}

function derBoolean(val: boolean): Buffer {
  return derTag(0x01, Buffer.from([val ? 0xff : 0x00]));
}

function derUtcTime(date: Date): Buffer {
  const yy = String(date.getUTCFullYear() % 100).padStart(2, "0");
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mi = String(date.getUTCMinutes()).padStart(2, "0");
  const ss = String(date.getUTCSeconds()).padStart(2, "0");
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, "ascii"));
}

function parseIpv6ToBytes(ip: string): Buffer | null {
  const clean = ip.trim().toLowerCase().split("%")[0] ?? "";
  if (!clean.includes(":")) return null;
  const halves = clean.split("::");
  if (halves.length > 2) return null;
  const parseGroups = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = tok.split(".").map((n) => Number.parseInt(n, 10));
        if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        groups.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        groups.push(Number.parseInt(tok, 16));
      }
    }
    return groups;
  };
  const left = parseGroups(halves[0]!);
  if (!left) return null;
  if (halves.length === 1) {
    if (left.length !== 8) return null;
    const buf = Buffer.alloc(16);
    for (let i = 0; i < 8; i += 1) buf.writeUInt16BE(left[i]!, i * 2);
    return buf;
  }
  const right = parseGroups(halves[1]!);
  if (!right || left.length + right.length >= 8) return null;
  const zeros = 8 - left.length - right.length;
  const full = [...left, ...Array<number>(zeros).fill(0), ...right];
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i += 1) buf.writeUInt16BE(full[i]!, i * 2);
  return buf;
}

function encodeIpBytes(ip: string): Buffer | null {
  const clean = ip.trim();
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(clean)) {
    const parts = clean.split(".").map((n) => Number.parseInt(n, 10));
    if (parts.some((n) => n < 0 || n > 255)) return null;
    return Buffer.from(parts);
  }
  return parseIpv6ToBytes(clean);
}

function canonicalIpKey(ip: string): string {
  const bytes = encodeIpBytes(ip);
  return bytes ? bytes.toString("hex") : ip.trim().toLowerCase();
}

function parseSanEntries(sanText: string): { dnsNames: Set<string>; ipKeys: Set<string> } {
  const dnsNames = new Set<string>();
  const ipKeys = new Set<string>();
  for (const rawEntry of sanText.split(",")) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    if (entry.startsWith("DNS:")) {
      dnsNames.add(entry.slice("DNS:".length).trim().toLowerCase());
    } else if (entry.startsWith("IP Address:")) {
      ipKeys.add(canonicalIpKey(entry.slice("IP Address:".length).trim()));
    }
  }
  return { dnsNames, ipKeys };
}

function buildSanExtension(dnsNames: readonly string[], ipAddrs: readonly string[]): Buffer {
  const entries: Buffer[] = [];
  for (const name of dnsNames) {
    if (name.trim()) {
      entries.push(derTag(0x82, Buffer.from(name.trim(), "ascii")));
    }
  }
  for (const ip of ipAddrs) {
    const raw = encodeIpBytes(ip.trim());
    if (raw) entries.push(derTag(0x87, raw));
  }
  return derSequence([
    derOid("2.5.29.17"), // subjectAltName
    derOctetString(derSequence(entries)),
  ]);
}

function buildSelfSignedX509Der(
  privateKey: KeyObject,
  publicKey: KeyObject,
  dnsNames: readonly string[],
  ipAddrs: readonly string[],
): Buffer {
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const serialBytes = randomBytes(16);
  serialBytes[0] = (serialBytes[0] as number) & 0x7f;
  if (serialBytes.every((b) => b === 0)) serialBytes[15] = 1;

  const sigAlg = derSequence([derOid("1.2.840.10045.4.3.2")]); // ecdsa-with-SHA256
  const name = derSequence([
    derSet([derSequence([derOid("2.5.4.3"), derUtf8String("Ancilla Companion")])]),
  ]);

  const now = Date.now();
  const notBefore = new Date(now - 5 * 60_000);
  const notAfter = new Date(now + 10 * 365 * 86_400_000);

  const basicConstraints = derSequence([
    derOid("2.5.29.19"),
    derBoolean(true),
    derOctetString(derSequence([])),
  ]);
  const keyUsage = derSequence([
    derOid("2.5.29.15"),
    derBoolean(true),
    derOctetString(derBitString(Buffer.from([0x80]), 7)), // digitalSignature
  ]);
  const extKeyUsage = derSequence([
    derOid("2.5.29.37"),
    derOctetString(derSequence([derOid("1.3.6.1.5.5.7.3.1")])), // serverAuth
  ]);
  const sanExt = buildSanExtension(dnsNames, ipAddrs);

  const extensions = derTag(0xa3, derSequence([basicConstraints, keyUsage, extKeyUsage, sanExt]));
  const tbs = derSequence([
    derTag(0xa0, derSmallInt(2)), // v3
    derInteger(serialBytes),
    sigAlg,
    name,
    derSequence([derUtcTime(notBefore), derUtcTime(notAfter)]),
    name,
    spkiDer,
    extensions,
  ]);

  const signature = sign("sha256", tbs, privateKey);
  return derSequence([tbs, sigAlg, derBitString(signature, 0)]);
}

function derToPem(label: string, der: Buffer): string {
  const b64 = der.toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64));
  }
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

export function computeSpkiPin(publicKey: KeyObject): string {
  const spki = publicKey.export({ type: "spki", format: "der" });
  return `sha256/${createHash("sha256").update(spki).digest("base64")}`;
}

export interface CompanionTlsIdentity {
  keyPem: string;
  certPem: string;
  certPinSha256: string;
  sansSignature: string;
}

export class CompanionTlsStore {
  private identity: CompanionTlsIdentity | null = null;

  constructor(private readonly dataDir: string) {}

  private keyDir(): string | null {
    return this.dataDir === ":memory:" ? null : join(this.dataDir, "companion");
  }

  rememberedPort(): number | undefined {
    const dir = this.keyDir();
    if (!dir) return undefined;
    try {
      const port = Number(readFileSync(join(dir, "lan-port"), "utf8").trim());
      return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
    } catch {
      return undefined;
    }
  }

  rememberPort(port: number): void {
    const dir = this.keyDir();
    if (!dir || this.rememberedPort() === port) return;
    const path = join(dir, "lan-port");
    writeFileSync(path + ".tmp", String(port), { mode: 0o600 });
    renameSync(path + ".tmp", path);
  }

  private buildDnsNames(): string[] {
    const rawHost = os.hostname().trim().toLowerCase().replace(/[^a-z0-9.-]/g, "");
    const names = new Set<string>(["localhost", "ancilla.local"]);
    if (rawHost && /^[a-z0-9]/.test(rawHost)) names.add(rawHost);
    return [...names];
  }

  private buildIpAddrs(lanIps: readonly string[]): string[] {
    const ips = new Set<string>(["127.0.0.1", "::1", ...lanIps]);
    return [...ips];
  }

  ensureIdentity(lanIps: readonly string[]): { identity: CompanionTlsIdentity; rotatedCert: boolean } {
    const dnsNames = this.buildDnsNames();
    const ipAddrs = this.buildIpAddrs(lanIps);
    const sansSignature = `${dnsNames.join(",")}|${ipAddrs.join(",")}`;

    if (this.identity && this.identity.sansSignature === sansSignature) {
      return { identity: this.identity, rotatedCert: false };
    }

    const dir = this.keyDir();
    const keyPath = dir ? join(dir, "tls-key.pem") : null;
    const certPath = dir ? join(dir, "tls-cert.pem") : null;

    let privateKey: KeyObject | null = null;
    let publicKey: KeyObject | null = null;

    if (this.identity) {
      privateKey = createPrivateKey(this.identity.keyPem);
      publicKey = createPublicKey(privateKey);
    } else if (keyPath && existsSync(keyPath)) {
      try {
        const pem = readFileSync(keyPath, "utf8");
        privateKey = createPrivateKey(pem);
        publicKey = createPublicKey(privateKey);
      } catch {
        privateKey = null;
        publicKey = null;
      }
    }

    let keyPem: string;
    if (!privateKey || !publicKey) {
      const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      privateKey = pair.privateKey;
      publicKey = pair.publicKey;
      keyPem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
      if (dir && keyPath) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(keyPath, keyPem, { encoding: "utf8", mode: 0o600 });
        try {
          chmodSync(keyPath, 0o600);
        } catch {
          /* best-effort on Windows/WSL */
        }
      }
    } else {
      keyPem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    }

    const certPinSha256 = computeSpkiPin(publicKey);

    // Reuse saved cert if its SANs already include every current LAN IP and it isn't expiring soon.
    if (!this.identity && certPath && existsSync(certPath)) {
      try {
        const savedCertPem = readFileSync(certPath, "utf8");
        const parsed = new X509Certificate(savedCertPem);
        const validToMs = Date.parse(parsed.validTo);
        const san = parseSanEntries(parsed.subjectAltName ?? "");
        const hasAllIps = ipAddrs.every((ip) => san.ipKeys.has(canonicalIpKey(ip)));
        const hasAllDns = dnsNames.every((d) => san.dnsNames.has(d.trim().toLowerCase()));
        if (parsed.verify(publicKey) && Number.isFinite(validToMs) && validToMs - Date.now() > 30 * 86_400_000 && hasAllIps && hasAllDns) {
          this.identity = { keyPem, certPem: savedCertPem, certPinSha256, sansSignature };
          return { identity: this.identity, rotatedCert: false };
        }
      } catch {
        /* regenerate certificate */
      }
    }

    const certDer = buildSelfSignedX509Der(privateKey, publicKey, dnsNames, ipAddrs);
    const certPem = derToPem("CERTIFICATE", certDer);
    if (dir && certPath) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(certPath, certPem, { encoding: "utf8", mode: 0o644 });
    }
    const hadPrevious = this.identity !== null;
    this.identity = { keyPem, certPem, certPinSha256, sansSignature };
    return { identity: this.identity, rotatedCert: hadPrevious };
  }
}
