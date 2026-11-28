import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Where the tokens are kept. A token goes into the connection's own Authorization header and nowhere else: not Ancilla's
 * environment, not a prompt, not a log, not a Muse thread, and not any answer of an API call (a connector's view says only
 * that it is connected). Today the one place is a file on this computer that only this user can read (mode 0600), which is
 * also where the voice keeps its keys, and the screen says so. The OS keychain is a better place and the seam for it is
 * here, but the desktop build is one bundled file and a keychain module is a native one, so it waits for that packaging.
 */

export interface OAuthCredentials {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  scope?: string;
  tokenType?: string;
}

export interface OAuthClientConfig {
  clientId: string;
  clientSecret?: string;
}

export interface SecretStore {
  /** Where the secrets live, in words for the person ("a file on this computer that only your user can read"). */
  readonly where: string;
  get(id: string): string | null;
  set(id: string, value: string): void;
  delete(id: string): boolean;
  has(id: string): boolean;
  getOAuth?(id: string): OAuthCredentials | null;
  setOAuth?(id: string, creds: OAuthCredentials): void;
  getOAuthClient?(id: string): OAuthClientConfig | null;
  setOAuthClient?(id: string, client: OAuthClientConfig | null): void;
  knownSecrets?(id: string): string[];
}

interface StoredSecret {
  value: string;
  at: number;
  oauth?: {
    refreshToken?: string;
    expiresAt?: number;
    scope?: string;
    tokenType?: string;
  };
}

interface Stored {
  version: 1;
  secrets: Record<string, StoredSecret>;
  oauthClients?: Record<string, { clientId: string; clientSecret?: string; at: number }>;
}

interface EncryptedEnvelope {
  version: 2;
  alg: "aes-256-gcm";
  iv: string;
  tag: string;
  ciphertext: string;
}

/** Normalizes any >=16-byte secret material into a 32-byte AES-256 key via SHA-256 (32-byte raw keys stay verbatim). */
export function normalizeMasterKey(raw: Buffer | Uint8Array | string | null | undefined): Buffer | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, "hex");
    const b64 = Buffer.from(trimmed, "base64");
    if (b64.length === 32) return b64;
    if (trimmed.length >= 16) return createHash("sha256").update(trimmed, "utf8").digest();
    return null;
  }
  const buf = Buffer.isBuffer(raw) ? Buffer.from(raw) : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (buf.length === 32) return buf;
  if (buf.length >= 16) return createHash("sha256").update(buf).digest();
  return null;
}

/** Reads a 256-bit master key from an inherited file descriptor (`--master-key-fd`) and closes the descriptor immediately. */
export function readMasterKeyFromFd(fd: number): Buffer {
  if (!Number.isInteger(fd) || fd < 3) {
    throw new Error("--master-key-fd must be an inherited file descriptor >= 3 (never stdin/stdout/stderr).");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    const scratch = Buffer.alloc(128);
    while (total < 4096) {
      const n = readSync(fd, scratch, 0, scratch.length, null);
      if (n <= 0) break;
      chunks.push(Buffer.from(scratch.subarray(0, n)));
      total += n;
    }
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* descriptor already closed */
    }
  }
  const raw = Buffer.concat(chunks);
  const text = raw.toString("utf8").trim();
  const key = /^[0-9a-fA-F]{64}$/.test(text) ? Buffer.from(text, "hex") : normalizeMasterKey(raw);
  if (!key) {
    throw new Error("--master-key-fd did not deliver at least 16 bytes of master key material.");
  }
  return key;
}

export function encryptSecretPayload(plaintext: string, masterKey: Buffer): string {
  const key = normalizeMasterKey(masterKey);
  if (!key) throw new Error("encryptSecretPayload requires a 32-byte AES-256 master key.");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const env: EncryptedEnvelope = {
    version: 2,
    alg: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: encrypted.toString("base64"),
  };
  return JSON.stringify(env);
}

export function decryptSecretPayload(rawText: string, masterKey: Buffer | null): { plaintext: string; migrated: boolean } {
  const parsed = JSON.parse(rawText) as Partial<EncryptedEnvelope> & Record<string, unknown>;
  if (parsed && parsed.version === 2 && parsed.alg === "aes-256-gcm") {
    const key = normalizeMasterKey(masterKey);
    if (!key) {
      throw new Error("Encrypted secret store requires the OS keychain master key (--master-key-fd).");
    }
    if (typeof parsed.iv !== "string" || typeof parsed.tag !== "string" || typeof parsed.ciphertext !== "string") {
      throw new Error("Encrypted secret envelope is malformed.");
    }
    const iv = Buffer.from(parsed.iv, "base64");
    const tag = Buffer.from(parsed.tag, "base64");
    const ciphertext = Buffer.from(parsed.ciphertext, "base64");
    if (iv.length !== 12 || tag.length !== 16) {
      throw new Error("Encrypted secret envelope has invalid IV or tag length.");
    }
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    return { plaintext: decrypted, migrated: false };
  }
  return { plaintext: rawText, migrated: normalizeMasterKey(masterKey) !== null };
}

let secretWriteSeq = 0;

export class FileSecretStore implements SecretStore {
  readonly where: string;
  private data: Stored | null = null;
  private readonly key: Buffer | null;

  /** A null path keeps the secrets in memory only (tests, and a data folder that is not on disk). */
  constructor(
    private readonly path: string | null,
    private readonly now: () => number = Date.now,
    private readonly log: (line: string) => void = () => undefined,
    masterKey?: Buffer | Uint8Array | null,
  ) {
    this.key = normalizeMasterKey(masterKey);
    this.where = !path
      ? "memory, until Ancilla closes"
      : this.key
        ? "an AES-256-GCM encrypted file protected by your system keychain (only your user account can read it)"
        : "a file on this computer that only your user account can read";
  }

  private load(): Stored {
    if (this.data) return this.data;
    let loaded: Stored = { version: 1, secrets: {}, oauthClients: {} };
    let needsReencrypt = false;
    if (this.path && existsSync(this.path)) {
      try {
        const diskText = readFileSync(this.path, "utf8");
        const { plaintext, migrated } = decryptSecretPayload(diskText, this.key);
        const raw = JSON.parse(plaintext) as Partial<Stored>;
        if (raw && raw.version === 1 && typeof raw.secrets === "object" && raw.secrets !== null) {
          loaded = {
            version: 1,
            secrets: { ...raw.secrets },
            oauthClients: typeof raw.oauthClients === "object" && raw.oauthClients !== null ? { ...raw.oauthClients } : {},
          };
          needsReencrypt = migrated;
        }
      } catch {
        this.log("connectors: the secrets file could not be read, so no connector has a token");
      }
    }
    this.data = loaded;
    if (needsReencrypt) {
      try {
        this.save();
      } catch {
        /* best effort transparent migration */
      }
    }
    return loaded;
  }

  private save(): void {
    if (!this.path || !this.data) return;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const serialized = JSON.stringify(this.data);
    const body = this.key ? encryptSecretPayload(serialized, this.key) : serialized;
    secretWriteSeq += 1;
    const temp = `${this.path}.${process.pid}.${secretWriteSeq}.tmp`;
    writeFileSync(temp, body, { mode: 0o600 });
    renameSync(temp, this.path);
    try {
      chmodSync(this.path, 0o600);
    } catch {
      // a file system with no modes (Windows) keeps the rights of the folder it is in
    }
  }

  /** Drops the in-memory cache so external process updates (e.g. CLI scripts) are read on next access. */
  reload(): void {
    this.data = null;
  }

  get(id: string): string | null {
    return Object.hasOwn(this.load().secrets, id) ? (this.load().secrets[id]?.value ?? null) : null;
  }

  has(id: string): boolean {
    return this.get(id) !== null;
  }

  set(id: string, value: string): void {
    this.load().secrets[id] = { value, at: this.now() };
    this.save();
  }

  getOAuth(id: string): OAuthCredentials | null {
    const data = this.load();
    if (!Object.hasOwn(data.secrets, id)) return null;
    const entry = data.secrets[id];
    if (!entry?.oauth) return null;
    return {
      accessToken: entry.value,
      ...(entry.oauth.refreshToken !== undefined ? { refreshToken: entry.oauth.refreshToken } : {}),
      ...(entry.oauth.expiresAt !== undefined ? { expiresAt: entry.oauth.expiresAt } : {}),
      ...(entry.oauth.scope !== undefined ? { scope: entry.oauth.scope } : {}),
      ...(entry.oauth.tokenType !== undefined ? { tokenType: entry.oauth.tokenType } : {}),
    };
  }

  setOAuth(id: string, creds: OAuthCredentials): void {
    this.load().secrets[id] = {
      value: creds.accessToken,
      at: this.now(),
      oauth: {
        ...(creds.refreshToken !== undefined ? { refreshToken: creds.refreshToken } : {}),
        ...(creds.expiresAt !== undefined ? { expiresAt: creds.expiresAt } : {}),
        ...(creds.scope !== undefined ? { scope: creds.scope } : {}),
        ...(creds.tokenType !== undefined ? { tokenType: creds.tokenType } : {}),
      },
    };
    this.save();
  }

  getOAuthClient(id: string): OAuthClientConfig | null {
    const clients = this.load().oauthClients ?? {};
    if (!Object.hasOwn(clients, id)) return null;
    const entry = clients[id];
    if (!entry || typeof entry.clientId !== "string" || entry.clientId === "") return null;
    return {
      clientId: entry.clientId,
      ...(typeof entry.clientSecret === "string" && entry.clientSecret !== "" ? { clientSecret: entry.clientSecret } : {}),
    };
  }

  setOAuthClient(id: string, client: OAuthClientConfig | null): void {
    const data = this.load();
    data.oauthClients ??= {};
    if (client === null) {
      delete data.oauthClients[id];
    } else {
      data.oauthClients[id] = {
        clientId: client.clientId,
        ...(client.clientSecret ? { clientSecret: client.clientSecret } : {}),
        at: this.now(),
      };
    }
    this.save();
  }

  knownSecrets(id: string): string[] {
    const out: string[] = [];
    const data = this.load();
    if (Object.hasOwn(data.secrets, id)) {
      const entry = data.secrets[id];
      if (entry?.value) out.push(entry.value);
      if (entry?.oauth?.refreshToken) out.push(entry.oauth.refreshToken);
    }
    const clients = data.oauthClients ?? {};
    if (Object.hasOwn(clients, id) && clients[id]?.clientSecret) {
      out.push(clients[id]!.clientSecret!);
    }
    return out;
  }

  delete(id: string): boolean {
    const data = this.load();
    if (!Object.hasOwn(data.secrets, id)) return false;
    delete data.secrets[id];
    this.save();
    return true;
  }
}

/** Explicit AES-256-GCM secret store backed by the OS keychain master key. */
export class EncryptedSecretStore extends FileSecretStore {
  constructor(
    path: string | null,
    masterKey: Buffer | Uint8Array,
    now: () => number = Date.now,
    log: (line: string) => void = () => undefined,
  ) {
    const normalized = normalizeMasterKey(masterKey);
    if (!normalized) {
      throw new Error("EncryptedSecretStore requires at least 16 bytes of master key material.");
    }
    super(path, now, log, normalized);
  }
}
