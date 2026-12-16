import { redactSecrets as baselineRedactSecrets } from "../assistant/secrets.js";

const BENIGN_CREDENTIAL_VALUES = new Set([
  "required",
  "stored",
  "set",
  "enabled",
  "disabled",
  "empty",
  "hashed",
  "salted",
  "encrypted",
  "rotated",
  "managed",
  "optional",
  "none",
  "unset",
  "missing",
  "expired",
  "valid",
  "invalid",
  "the",
  "a",
  "an",
  "in",
  "on",
  "not",
  "never",
  "always",
  "must",
  "should",
  "will",
  "is",
  "are",
  "to",
  "for",
  "of",
  "and",
  "or",
  "kept",
  "saved",
  "shared",
  "safe",
  "secret",
  "private",
  "long",
  "short",
  "strong",
  "weak",
  "ok",
  "good",
  "fine",
  "bad",
  "wrong",
  "correct",
  "unknown",
  "forgotten",
  "changed",
  "reset",
  "blank",
  "null",
  "nil",
  "true",
  "false",
  "public",
  "local",
  "ignored",
  "checked",
  "revoked",
  "needed",
  "used",
  "passed",
  "sent",
  "out",
  "at",
  "from",
  "by",
  "with",
  "into",
  "under",
  "undefined",
  "placeholder",
  "example",
  "safe_suffix_ok",
  "stdout_ok_marker",
]);

const BENIGN_LITERAL_MARKERS = new Set(["SAFE_SUFFIX_OK", "STDOUT_OK_MARKER"]);

const SENSITIVE_OBJECT_KEY_RE =
  /^(?:[A-Za-z0-9_-]*(?:[_-](?:password|passwd|pwd|passphrase|token|secret|key|authkey|credential|credentials|auth)|(?:secret|token|password|passwd|passphrase|credential|credentials|api[_-]?key|private[_-]?key)[_-][A-Za-z0-9_-]+)|password|passwd|pwd|passphrase|senha|secret|secrets|token|tokens|credential|credentials|auth|apikey|authkey|api[_-]?key|private[_-]?key|secret[_-]?(?:access[_-]?)?key|access[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|bearer[_-]?token|client[_-]?secret|authorization|proxy-authorization|x-api-key|x-auth-token)$/i;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectExtraSecrets(sources: readonly (string | undefined | null)[]): string[] {
  const unique = new Set<string>();
  for (const s of sources) {
    if (typeof s !== "string") continue;
    const trimmed = s.trim();
    if (trimmed.length >= 6 && !BENIGN_LITERAL_MARKERS.has(trimmed)) {
      unique.add(trimmed);
    }
  }
  return [...unique].sort((a, b) => b.length - a.length);
}

export interface RedactionResult {
  text: string;
  redacted: string[];
}

export function redactMachineSecrets(
  input: string,
  extraSecrets: readonly string[] = [],
): RedactionResult {
  if (typeof input !== "string" || input.length === 0) {
    return { text: typeof input === "string" ? input : "", redacted: [] };
  }

  const redacted: string[] = [];
  let text = input;

  const replaceAndNote = (pattern: RegExp, kind: string, replacement: string): void => {
    pattern.lastIndex = 0;
    if (pattern.test(text)) {
      redacted.push(kind);
      pattern.lastIndex = 0;
      text = text.replace(pattern, replacement);
    }
  };

  // 1. Explicit configured runtime secrets (longest-first >= 6 chars)
  for (const secret of collectExtraSecrets(extraSecrets)) {
    if (text.includes(secret)) {
      redacted.push("configured secret");
      text = text.replace(new RegExp(escapeRegExp(secret), "g"), "[REDACTED SECRET]");
    }
  }

  // 2. PEM private key blocks and unclosed headers
  replaceAndNote(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g,
    "private key",
    "[REDACTED PRIVATE KEY]",
  );
  replaceAndNote(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g,
    "private key",
    "[REDACTED PRIVATE KEY]",
  );

  // 3. Well-known provider tokens & JWTs
  replaceAndNote(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "cloud access key", "[REDACTED ACCESS KEY]");
  replaceAndNote(
    /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    "access token",
    "[REDACTED TOKEN]",
  );
  replaceAndNote(
    /\bsk-(?:(?:ant|proj|svcacct|live|test)-[A-Za-z0-9_-]{6,}|[A-Za-z0-9_-]{12,})\b/g,
    "api key",
    "[REDACTED API KEY]",
  );
  replaceAndNote(/\bvck_[A-Za-z0-9_-]{10,}\b/g, "api token", "[REDACTED TOKEN]");
  replaceAndNote(/\bAIza[0-9A-Za-z_-]{25,}\b/g, "api key", "[REDACTED API KEY]");
  replaceAndNote(/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, "chat token", "[REDACTED TOKEN]");
  replaceAndNote(/\b[sr]k_(?:live|test)_[A-Za-z0-9]{12,}\b/g, "payment key", "[REDACTED KEY]");
  replaceAndNote(
    /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g,
    "signed token",
    "[REDACTED JWT]",
  );

  // 4. HTTP auth headers & Bearer tokens
  text = text.replace(
    /\b(Authorization|Proxy-Authorization|X-API-Key|X-Auth-Token)\s*:\s*((?:Bearer|Basic|Token)\s+)?([^\s\r\n]{4,})/gi,
    (whole, header: string, scheme: string | undefined, value: string) => {
      if (value.startsWith("[REDACTED")) {
        redacted.push("http header secret");
        return whole;
      }
      if (BENIGN_CREDENTIAL_VALUES.has(value.toLowerCase())) return whole;
      redacted.push("http header secret");
      return `${header}: ${scheme ? `${scheme.trim()} ` : ""}[REDACTED]`;
    },
  );
  replaceAndNote(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "bearer token", "Bearer [REDACTED]");

  // 5. URL and proxy credentials (http_proxy / https_proxy / userinfo URLs)
  text = text.replace(
    /\b([a-z][a-z0-9+.-]*:\/\/[^:\s/@"'`]+):([^\s@/"'`]{1,})@([^\s/"'`]+)/gi,
    (whole, prefix: string, pass: string, host: string) => {
      if (pass === "[REDACTED]") return whole;
      redacted.push("connection string");
      return `${prefix}:[REDACTED]@${host}`;
    },
  );
  text = text.replace(
    /\b((?:https?|all|ftp|no)_proxy)\s*(=|:)\s*["']?([^:\s/"']+:[^@\s"']+@[^\s"']+)["']?/gi,
    (whole, varName: string, sep: string, proxyVal: string) => {
      if (proxyVal.includes("[REDACTED]")) return whole;
      redacted.push("proxy credential");
      const atIdx = proxyVal.lastIndexOf("@");
      const colonIdx = proxyVal.indexOf(":");
      if (colonIdx >= 0 && atIdx > colonIdx) {
        return `${varName}${sep}${proxyVal.slice(0, colonIdx)}:[REDACTED]${proxyVal.slice(atIdx)}`;
      }
      return `${varName}${sep}[REDACTED]`;
    },
  );

  // 6. Generic *_KEY / *_TOKEN / *_SECRET / *_PASSWORD / apiKey / KEY=... patterns
  text = text.replace(
    /(^|[^A-Za-z0-9_])([A-Za-z0-9_]*(?:_password|_passwd|_pwd|_passphrase|_token|_secret|_key|_authkey)|password|passwd|pwd|passphrase|senha|api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|key)(?![A-Za-z0-9_])(\s*(?:is|was|are|=|:|->)\s*["'`]?)([^\s"'`,;\r\n]{3,})/gi,
    (whole, pre: string, kw: string, sep: string, val: string) => {
      const cleanVal = val.replace(/[.!?]+$/, "");
      if (cleanVal.startsWith("[REDACTED") || val.startsWith("[REDACTED")) {
        return whole;
      }
      if (BENIGN_LITERAL_MARKERS.has(cleanVal) || BENIGN_CREDENTIAL_VALUES.has(cleanVal.toLowerCase())) {
        return whole;
      }
      redacted.push("credential");
      return `${pre}${kw}${sep}[REDACTED]`;
    },
  );

  // 7. Baseline assistant/secrets.ts pass (Luhn card numbers, IBAN, national IDs, etc.)
  const baseline = baselineRedactSecrets(text);
  text = baseline.text;
  for (const kind of baseline.redacted) {
    redacted.push(kind);
  }

  return { text, redacted: [...new Set(redacted)] };
}

export function redactSecrets(
  input: string,
  extraSecrets: readonly string[] = [],
): RedactionResult {
  return redactMachineSecrets(input, extraSecrets);
}

export function redactMachineObject<T>(
  value: T,
  extraSecrets: readonly string[] = [],
): { value: T; redacted: string[] } {
  const seen = new WeakSet<object>();
  const redacted = new Set<string>();
  const sortedExtra = collectExtraSecrets(extraSecrets);

  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      const res = redactMachineSecrets(node, sortedExtra);
      for (const r of res.redacted) redacted.add(r);
      return res.text;
    }
    if (node === null || typeof node !== "object") {
      return node;
    }
    if (node instanceof Uint8Array || Buffer.isBuffer(node)) {
      return node;
    }
    if (node instanceof Date || node instanceof RegExp) {
      return node;
    }
    if (seen.has(node)) {
      return "[Circular]";
    }
    seen.add(node);

    if (Array.isArray(node)) {
      return node.map((item) => walk(item));
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      if (
        typeof v === "string" &&
        v.length >= 3 &&
        SENSITIVE_OBJECT_KEY_RE.test(k) &&
        !BENIGN_LITERAL_MARKERS.has(v.trim()) &&
        !BENIGN_CREDENTIAL_VALUES.has(v.trim().toLowerCase()) &&
        !v.startsWith("[REDACTED")
      ) {
        const sub = redactMachineSecrets(v, sortedExtra);
        redacted.add(sub.redacted[0] ?? "credential");
        out[k] = sub.redacted.length > 0 && sub.text !== v ? sub.text : "[REDACTED]";
      } else {
        out[k] = walk(v);
      }
    }
    return out;
  };

  return { value: walk(value) as T, redacted: [...redacted] };
}

export class MachineRedactor {
  private readonly secrets = new Set<string>();

  constructor(initialSecrets: readonly string[] = []) {
    this.addSecrets(initialSecrets);
  }

  addSecrets(secrets: readonly string[]): void {
    for (const s of secrets) {
      if (typeof s !== "string") continue;
      const trimmed = s.trim();
      if (trimmed.length >= 6 && !BENIGN_LITERAL_MARKERS.has(trimmed)) {
        this.secrets.add(trimmed);
      }
    }
  }

  clearSecrets(): void {
    this.secrets.clear();
  }

  getSecrets(): string[] {
    return [...this.secrets].sort((a, b) => b.length - a.length);
  }

  redactText(input: string, extraSecrets: readonly string[] = []): RedactionResult {
    return redactMachineSecrets(input, [...this.secrets, ...extraSecrets]);
  }

  redactObject<T>(value: T, extraSecrets: readonly string[] = []): { value: T; redacted: string[] } {
    return redactMachineObject(value, [...this.secrets, ...extraSecrets]);
  }
}
