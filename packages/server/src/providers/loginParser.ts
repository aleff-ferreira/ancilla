const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const CURSOR_FORWARD_RE = new RegExp(`${ESC}\\[(\\d*)C`, "g");
const OSC_RE = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, "g");
const CSI_RE = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g");

export interface ParsedProviderLoginOutput {
  url: string | null;
  code: string | null;
  needsCodeInput: boolean;
  /** True when whitespace or a newline follows the matched URL, proving the URL chunk was not split mid-stream. */
  urlComplete: boolean;
}

export function stripTerminalAnsi(raw: string): string {
  return raw
    .replace(CURSOR_FORWARD_RE, " ")
    .replace(OSC_RE, "")
    .replace(CSI_RE, "");
}

function isValidDeviceCode(candidate: string | null | undefined): candidate is string {
  if (!candidate) return false;
  const trimmed = candidate.trim();
  if (!trimmed || /^(?:true|false|null|undefined|code)$/i.test(trimmed)) {
    return false;
  }
  return /^[A-Z0-9]{3,12}(?:-[A-Z0-9]{3,12})+$/i.test(trimmed) || /^[A-Z0-9]{6,12}$/i.test(trimmed);
}

const AUTH_URL_HINT_RE =
  /(?:oauth|authorize|\/login\b|\/auth\b|\/device\b|accounts\.google\.com|codeassist\.google\.com|claude\.com|auth\.openai\.com|github\.com\/login)/i;

/**
 * Parses stdout/stderr from CLI sign-in commands (`claude auth login`, `codex login`, `copilot login`, `agy acp --login`, etc.).
 * Preserves full OAuth query strings (`&client_id=...&state=...`), ignores `?code=true` / `response_type=code`,
 * extracts genuine device codes (`ABCD-1234`), prefers the newest OAuth URL on retries, and detects interactive paste-code prompts.
 */
export function parseProviderLoginOutput(raw: string): ParsedProviderLoginOutput {
  const cleaned = stripTerminalAnsi(raw);
  const urlRegex = /https:\/\/[^\s"'<>)\]`]+/gi;
  const matches: { raw: string; index: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = urlRegex.exec(cleaned)) !== null) {
    if (m[0]) {
      matches.push({ raw: m[0], index: m.index });
    }
  }

  const chosen =
    [...matches].reverse().find((entry) => AUTH_URL_HINT_RE.test(entry.raw)) ??
    matches[0] ??
    null;

  let url: string | null = null;
  let urlComplete = false;
  if (chosen) {
    const afterIdx = chosen.index + chosen.raw.length;
    urlComplete = afterIdx < cleaned.length && /\s/.test(cleaned[afterIdx] ?? "");
    url = chosen.raw.replace(/[.,;:!?]+$/, "");
  }

  let code: string | null = null;
  if (url) {
    try {
      const parsedUrl = new URL(url);
      const userCode = parsedUrl.searchParams.get("user_code");
      if (isValidDeviceCode(userCode)) {
        code = userCode.trim();
      }
    } catch {
      /* ignore malformed partial URL */
    }
  }

  const withoutUrls = cleaned.replace(/https?:\/\/\S+/gi, " ");
  if (!code) {
    const deviceCodePatterns = [
      /(?:one-time|device|verification|user)\s+code(?:\s+is)?(?:\s*\([^)\n]{1,60}\))?\s*[:\-]?\s*([A-Z0-9]{3,8}-[A-Z0-9]{3,8})\b/i,
      /(?:enter|copy|use)\s+(?:this\s+|the\s+|your\s+)?(?:one-time\s+)?code(?:\s*\([^)\n]{1,60}\))?\s*[:\-]?\s*([A-Z0-9]{3,8}-[A-Z0-9]{3,8})\b/i,
    ];
    for (const pattern of deviceCodePatterns) {
      const found = pattern.exec(withoutUrls);
      if (found?.[1] && isValidDeviceCode(found[1])) {
        code = found[1];
        break;
      }
    }
  }

  let callbackNeedsCode = false;
  if (url) {
    const lowerUrl = decodeURIComponentSafe(url).toLowerCase();
    callbackNeedsCode =
      lowerUrl.includes("platform.claude.com/oauth/code/callback") ||
      lowerUrl.includes("console.anthropic.com/oauth/code/callback") ||
      lowerUrl.includes("codeassist.google.com/authcode") ||
      lowerUrl.includes("antigravity.google/oauth-callback");
  }

  const promptNeedsCode =
    /paste\s+(?:the\s+)?code\s+here|enter\s+(?:the\s+)?(?:authorization|auth|login)\s+code|paste\s+(?:the\s+)?(?:authorization|auth)\s+code|authorization\s+code\s*[:>]/i.test(
      withoutUrls,
    );

  return {
    url,
    code,
    needsCodeInput: callbackNeedsCode || promptNeedsCode,
    urlComplete,
  };
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const IGNORED_LOGIN_STDERR_RE =
  /^(?:at\s+|paste\s+code\s+here|if\s+(?:the\s+|your\s+)?browser|open\s+this\s+(?:link|url)\s+in\s+(?:a\s+)?browser|then\s+paste\s+the\s+authorization\s+code|paste\s+the\s+authorization\s+code|w\d{4}\s+.*keyring\s+loadstoredtoken\s+timed\s+out|error\s+accessing\s+installation\s+id\s+file|ripgrep\s+is\s+not\s+available|skipping\s+project\s+agents|project\s+hooks\s+disabled)/i;

export function extractLoginFailureMessage(raw: string): string | null {
  const cleaned = stripTerminalAnsi(raw).replace(/\r/g, "");
  const lines = cleaned
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !IGNORED_LOGIN_STDERR_RE.test(line));
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (/(?:error|failed|invalid|expired|denied|unauthorized|unable\s+to|cancelled|canceled|no\s+authorization\s+code|eligibility)/i.test(line)) {
      return line.slice(0, 240);
    }
  }
  return null;
}
