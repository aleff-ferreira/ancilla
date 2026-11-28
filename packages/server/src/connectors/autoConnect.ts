import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  acquireGceWorkerToken,
  isValidServiceAccountEmail,
  type AcquiredGceToken,
} from "../cloud/gceAuth.js";
import type { ConnectorManifest } from "./manifest.js";
import type { SshHostStore } from "./ssh.js";

/**
 * Non-invasive local credential & CLI discovery so users can connect accounts in one click when already signed in on their
 * machine (for example via `gh`, `wrangler`, `gcloud`, or `~/.ssh/config`), plus structured setup instructions when the AI
 * Companion intermediates setup on the user's behalf.
 *
 * Security invariants:
 * - Probing (`detectQuickAuth`) checks only whether a local session exists and returns a friendly label — never the secret!
 * - Reading the actual token (`resolveAutoConnectToken`) happens only when the user explicitly clicks the quick-connect button.
 */

export interface QuickAuthHint {
  available: boolean;
  source: "gh_cli" | "wrangler_cli" | "gcloud_cli" | "ssh_config" | "google_shared" | "gce_impersonation";
  label: string;
  detail: string;
}

export interface CompanionAssistPlan {
  connectorId: string;
  connectorName: string;
  targetUrl: string;
  title: string;
  prompt: string;
}

export interface CliExec {
  (bin: string, args: string[], timeoutMs?: number): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

const DEFAULT_CLI_EXEC: CliExec = (bin, args, timeoutMs = 2_500) =>
  new Promise((resolveExec) => {
    execFile(
      bin,
      args,
      { timeout: timeoutMs, maxBuffer: 256 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          resolveExec({
            exitCode: typeof error.code === "number" ? error.code : 1,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
          });
          return;
        }
        resolveExec({ exitCode: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });

function wranglerConfigPaths(home = homedir(), env = process.env): string[] {
  const candidates = [
    join(home, ".wrangler", "config", "default.toml"),
    join(home, ".config", ".wrangler", "config", "default.toml"),
    join(home, "Library", "Preferences", ".wrangler", "config", "default.toml"),
  ];
  if (env["XDG_CONFIG_HOME"]) {
    candidates.unshift(join(env["XDG_CONFIG_HOME"], ".wrangler", "config", "default.toml"));
  }
  if (env["APPDATA"]) {
    candidates.unshift(join(env["APPDATA"], "xdg.config", ".wrangler", "config", "default.toml"));
  }
  return candidates;
}

export function readWranglerOAuthToken(home = homedir(), env = process.env): string | null {
  if (typeof env["CLOUDFLARE_API_TOKEN"] === "string" && env["CLOUDFLARE_API_TOKEN"].trim().length >= 20) {
    return env["CLOUDFLARE_API_TOKEN"].trim();
  }
  for (const file of wranglerConfigPaths(home, env)) {
    if (!existsSync(file)) continue;
    try {
      const raw = readFileSync(file, "utf8");
      const tokenMatch = raw.match(/^\s*oauth_token\s*=\s*"([^"]+)"/m);
      if (!tokenMatch?.[1]) continue;
      const expMatch = raw.match(/^\s*expiration_time\s*=\s*"([^"]+)"/m);
      if (expMatch?.[1]) {
        const expMs = Date.parse(expMatch[1]);
        if (Number.isFinite(expMs) && expMs < Date.now() - 30_000) continue;
      }
      if (tokenMatch[1].trim().length >= 16) return tokenMatch[1].trim();
    } catch {
      /* ignore unreadable wrangler config */
    }
  }
  return null;
}

export class LocalAuthDetector {
  private cache: { at: number; hints: Record<string, QuickAuthHint> } | null = null;

  constructor(
    private readonly sshStore: SshHostStore,
    private readonly cli: CliExec = DEFAULT_CLI_EXEC,
    private readonly home: string = homedir(),
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly now: () => number = Date.now,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly log?: (line: string) => void,
  ) {}

  invalidate(): void {
    this.cache = null;
  }

  async detectAll(sharedGoogleReady: boolean): Promise<Record<string, QuickAuthHint>> {
    const current = this.now();
    if (this.cache && current - this.cache.at < 15_000) {
      return this.withGoogleShared(this.cache.hints, sharedGoogleReady);
    }

    const hints: Record<string, QuickAuthHint> = {};

    const [ghCheck, gcloudCheck] = await Promise.all([
      this.detectGitHub(),
      this.detectGcloud(),
    ]);

    if (ghCheck) hints["github"] = ghCheck;

    const cfHint = this.detectCloudflare();
    if (cfHint) hints["cloudflare"] = cfHint;

    const sshHint = this.detectSsh();
    if (sshHint) hints["ssh"] = sshHint;

    if (gcloudCheck) {
      for (const id of ["gmail", "google_drive", "google_colab", "youtube", "google_compute"]) {
        hints[id] = gcloudCheck;
      }
    }

    const gceWorkerSa = this.env["ANCILLA_GCE_WORKER_SA"]?.trim() ?? "";
    if (gceWorkerSa && isValidServiceAccountEmail(gceWorkerSa)) {
      hints["google_compute"] = {
        available: true,
        source: "gce_impersonation",
        label: `Connect via worker service account (${gceWorkerSa})`,
        detail: "Uses short-lived IAM impersonation (zero static JSON keys on disk) scoped to ancilla-worker-* resources.",
      };
    }

    this.cache = { at: current, hints };
    return this.withGoogleShared(hints, sharedGoogleReady);
  }

  private withGoogleShared(base: Record<string, QuickAuthHint>, sharedGoogleReady: boolean): Record<string, QuickAuthHint> {
    const out: Record<string, QuickAuthHint> = { ...base };
    if (sharedGoogleReady) {
      for (const id of ["gmail", "google_drive", "google_colab", "youtube"]) {
        out[id] = {
          available: true,
          source: "google_shared",
          label: "Sign in with Google",
          detail: "Google OAuth is ready — click once to authorize in your browser.",
        };
      }
    }
    return out;
  }

  private async detectGitHub(): Promise<QuickAuthHint | null> {
    if (typeof this.env["GITHUB_TOKEN"] === "string" && this.env["GITHUB_TOKEN"].trim().length >= 16) {
      return {
        available: true,
        source: "gh_cli",
        label: "Connect from GITHUB_TOKEN",
        detail: "Detected GITHUB_TOKEN in your local environment.",
      };
    }
    const res = await this.cli("gh", ["auth", "status"], 2_000);
    if (res.exitCode === 0) {
      const acctMatch = (res.stdout + "\n" + res.stderr).match(/account\s+([A-Za-z0-9_-]+)/i);
      return {
        available: true,
        source: "gh_cli",
        label: acctMatch?.[1] ? `Connect GitHub CLI (@${acctMatch[1]})` : "Connect with GitHub CLI",
        detail: "GitHub CLI (gh) is already signed in on this computer.",
      };
    }
    return null;
  }

  private detectCloudflare(): QuickAuthHint | null {
    const tok = readWranglerOAuthToken(this.home, this.env);
    if (!tok) return null;
    const fromEnv = typeof this.env["CLOUDFLARE_API_TOKEN"] === "string" && this.env["CLOUDFLARE_API_TOKEN"].trim().length >= 20;
    return {
      available: true,
      source: "wrangler_cli",
      label: fromEnv ? "Connect from CLOUDFLARE_API_TOKEN" : "Connect from Wrangler CLI",
      detail: fromEnv
        ? "Detected CLOUDFLARE_API_TOKEN in your local environment."
        : "Wrangler is already signed into Cloudflare on this computer.",
    };
  }

  private async detectGcloud(): Promise<QuickAuthHint | null> {
    const res = await this.cli("gcloud", ["config", "get-value", "account"], 2_000);
    const acct = res.stdout.trim();
    if (res.exitCode === 0 && acct && acct !== "(unset)" && acct.includes("@")) {
      return {
        available: true,
        source: "gcloud_cli",
        label: `Import session from gcloud (${acct})`,
        detail: "Google Cloud CLI is signed in locally.",
      };
    }
    return null;
  }

  private detectSsh(): QuickAuthHint | null {
    const enabled = this.sshStore.enabledHosts();
    if (enabled.length > 0) {
      return {
        available: true,
        source: "ssh_config",
        label: `Activate ${enabled.length} configured SSH host${enabled.length === 1 ? "" : "s"}`,
        detail: `Ready to verify: ${enabled.slice(0, 3).map((h) => h.alias).join(", ")}.`,
      };
    }
    return null;
  }

  async resolveGceToken(quotaProject?: string | null): Promise<AcquiredGceToken | null> {
    return acquireGceWorkerToken({
      env: this.env,
      fetchImpl: this.fetchImpl,
      cliExec: this.cli,
      now: this.now,
      quotaProject: quotaProject ?? null,
      ...(this.log ? { log: this.log } : {}),
    });
  }

  async resolveToken(connectorId: string): Promise<string | null> {
    if (connectorId === "github") {
      if (typeof this.env["GITHUB_TOKEN"] === "string" && this.env["GITHUB_TOKEN"].trim().length >= 16) {
        return this.env["GITHUB_TOKEN"].trim();
      }
      const res = await this.cli("gh", ["auth", "token"], 4_000);
      if (res.exitCode === 0 && res.stdout.trim().length >= 12) return res.stdout.trim();
      return null;
    }

    if (connectorId === "cloudflare") {
      return readWranglerOAuthToken(this.home, this.env);
    }

    if (connectorId === "google_compute") {
      const acquired = await this.resolveGceToken();
      return acquired?.accessToken ?? null;
    }

    if (
      connectorId === "gmail" ||
      connectorId === "google_drive" ||
      connectorId === "google_colab" ||
      connectorId === "youtube"
    ) {
      const adc = await this.cli("gcloud", ["auth", "application-default", "print-access-token"], 4_000);
      if (adc.exitCode === 0 && adc.stdout.trim().length >= 16) return adc.stdout.trim();
      const userTok = await this.cli("gcloud", ["auth", "print-access-token"], 4_000);
      if (userTok.exitCode === 0 && userTok.stdout.trim().length >= 16) return userTok.stdout.trim();
      return null;
    }

    return null;
  }
}

export function buildCompanionAssistPlan(manifest: ConnectorManifest): CompanionAssistPlan {
  const targetUrl = manifest.oauth?.helpUrl ?? manifest.token.helpUrl;
  const customGuide = manifest.setupGuide ?? manifest.oauth?.recipe ?? manifest.token.recipe;

  let cliNotes = "";
  if (manifest.id === "github") {
    cliNotes =
      "- First check if `gh` (GitHub CLI) is installed (`gh --version`). If installed, offer to run `gh auth login --web` so the user only has to click Authorize in their browser, then connect GitHub automatically via `POST http://127.0.0.1:<port>/api/assistant/connectors/github/auto-connect` or guide them through the 1-click Connect with GitHub CLI button in Assistant -> Connectors.";
  } else if (manifest.id === "cloudflare") {
    cliNotes =
      "- First check if `wrangler` / `npx wrangler` is available. You can run `npx wrangler login` (which opens a single Cloudflare browser authorization link!) so Ancilla can 1-click import the Wrangler session in Assistant -> Connectors, OR walk the user through creating a scoped Read-Only API Token at https://dash.cloudflare.com/profile/api-tokens.";
  } else if (manifest.oauthGroup === "google") {
    cliNotes =
      "- All four Google connectors (Gmail, Google Drive, Google Colab, and YouTube) share a single Google Desktop OAuth Client ID in Ancilla! Once configured once, the user can authorize all of them in a single browser click.\n" +
      "- Check if `gcloud` is installed locally; if they have a GCP project, help enable `gmail.googleapis.com`, `drive.googleapis.com`, and `youtube.googleapis.com`.\n" +
      "- Walk them clearly through https://console.cloud.google.com/apis/credentials -> Create Credentials -> OAuth client ID -> Application type: Desktop app, then help them paste the Client ID once in Assistant -> Connectors -> Sign in with Google.";
  } else if (manifest.id === "ssh") {
    cliNotes =
      "- Help the user connect their remote SSH machine end-to-end:\n" +
      "  1. Ask for the remote machine's `user@hostname` (or IP and port) or check `~/.ssh/config` for existing aliases.\n" +
      "  2. Ensure `~/.ssh/ancilla_ed25519` (or their preferred SSH key) exists (`ssh-keygen -t ed25519 -N \"\" -f ~/.ssh/ancilla_ed25519` if needed) and help install the public key via `ssh-copy-id`.\n" +
      "  3. Verify passwordless `ssh -o BatchMode=yes` connectivity, then instruct them to click Connect in Assistant -> Connectors -> Remote Machines (SSH).";
  } else if (manifest.id === "google_compute") {
    cliNotes =
      "- Help the user connect Google Compute Engine safely (read-only first):\n" +
      "  1. Verify which GCP project has `compute.googleapis.com` and `iamcredentials.googleapis.com` enabled and configure `quotaProject` and `allowedProjects` via `PATCH /api/assistant/connectors/google_compute/policy`.\n" +
      "  2. Keep all write classes OFF until read-only discovery works, and keep `protectedInstances` covering Ancilla Cloud's primary VM.\n" +
      "  3. On an Ancilla Cloud VM, configure `ANCILLA_GCE_WORKER_SA` (`ancilla-worker-ops@...`) for short-lived IAM Service Account Impersonation (zero static JSON keys on disk, CEL-scoped strictly to `ancilla-worker-*`) rather than attaching Compute rights to the primary VM or copying personal desktop OAuth tokens.";
  }

  const prompt = [
    `Help me set up and connect the **${manifest.name}** connector in Ancilla with as little manual work from me as possible.`,
    "",
    `Connector summary: ${manifest.summary}`,
    targetUrl ? `Provider setup URL: ${targetUrl}` : "",
    `Provider guidance: ${customGuide}`,
    cliNotes,
    "",
    "Rules while helping me:",
    "- Do all local heavy lifting you can (checking local CLIs, generating SSH keys, preparing exact links or commands).",
    "- Never bypass login screens, 2FA, permissions, or CAPTCHAs — whenever a browser sign-in or approval click is needed, open or give me the exact link and pause for me to authorize it.",
    "- Keep any tokens or secrets out of plain chat logs whenever a CLI auto-connect or OAuth browser flow can be used instead.",
  ]
    .filter(Boolean)
    .join("\n");

  return {
    connectorId: manifest.id,
    connectorName: manifest.name,
    targetUrl,
    title: `Connect ${manifest.name}`,
    prompt,
  };
}
