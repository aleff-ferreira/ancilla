// Guardrail against re-introducing legacy Muse-centric copy or assumptions into
// provider-agnostic UI, server, desktop, and package surfaces. Legitimate Muse-only
// integration modules (driver, installer, Meta sign-in, quota reader, Muse catalog)
// are explicitly exempted below.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";

const root = fileURLToPath(new URL("../..", import.meta.url));

/** Legitimate Muse-specific integration files exempted from generic prose bans. */
const MUSE_SPECIFIC_ALLOWLIST = new Set([
  "packages/ui/src/components/settings/MuseSignIn.tsx",
  "packages/ui/src/components/settings/LinuxSetup.tsx",
  "packages/ui/src/components/usage/PlanMeter.tsx",
  "packages/ui/src/components/crew/cardCopy.ts", // keeps exported legacy constants for existing unit tests
  "packages/ui/src/components/crew/ActivityItem.tsx", // keeps QUESTION_PROMPT_COPY legacy matcher alongside dynamic actor
  "packages/ui/src/model/changelog.generated.ts", // historical release notes generated from CHANGELOG.md
  "packages/ui/src/model/pricing.ts",
  "packages/ui/src/model/models.ts",
  "packages/server/src/providers/museCatalog.ts",
  "packages/server/src/museStorage.ts",
  "packages/server/src/linuxMuseInstaller.ts",
  "packages/server/src/wslLogin.ts",
  "packages/server/src/subscriptionQuota.ts",
  "packages/server/src/browser/muse-brain.ts",
  "packages/server/src/research/execModelClient.ts",
  "packages/server/src/profiles/manager.ts",
  "packages/server/src/assistant/eval/fakeHost.ts",
]);

/** Patterns that represent legacy Muse-centric assumptions on provider-agnostic surfaces. */
const BANNED_LEGACY_PATTERNS = [
  { name: "Approvals copy blaming Muse", regex: /Muse asks whenever it cannot resolve/ },
  { name: "YOLO copy citing muse --yolo", regex: /Like muse --yolo/i },
  { name: "Sandbox modal title naming Muse", regex: /Disable Muse's sandbox/ },
  { name: "Restart Muse hosts copy", regex: /restart(?:s|ing)? (?:the running )?Muse hosts/i },
  { name: "Sidebar/palette refresh from Muse", regex: /Refresh threads from Muse/ },
  { name: "Sidebar searching Muse threads", regex: /Looking for Muse threads/ },
  { name: "Hardcoded Muse needs attention", regex: /"Muse needs attention"/ },
  { name: "Onboarding Muse-only headline", regex: /Connect Ancilla to Muse Code/ },
  { name: "Welcome Muse terminal footer", regex: /Threads you start from the Muse terminal|Checking Muse for threads/ },
  { name: "Controller Muse thread discovery warning", regex: /Muse could not list its threads yet/ },
  { name: "Hardcoded Muse notification titles", regex: /"Muse is waiting on you"|"Muse finished"/ },
  { name: "Slash commands naming Muse", regex: /Choose what Muse can do|Set a goal Muse keeps|parallel Muse workers|Muse Code loaded the full instructions/ },
  { name: "PersonaPanel blaming Muse approvals", regex: /in Muse(?:&apos;|')s approvals/ },
  { name: "Assistant/Connector route requiring Muse host", regex: /Tasks need a Muse host/ },
  { name: "Executive hardcoded Muse unreachable/refusal", regex: /`Muse is not reachable|`Muse refused the step|"Ancilla restarted before Muse answered/ },
  { name: "VoiceThreadBrain hardcoded Muse errors", regex: /"There was nothing to say to Muse\."|`Muse could not be reached:|`Muse did not take that:|"Muse ended its turn without an answer\."|"Muse took too long to answer\."/ },
  { name: "VoiceThreadBrain bypassing providerLabel helper", regex: /this\.options\.providerLabel\s*\?\?\s*"Muse"/ },
  { name: "Research start slot timeout blaming Muse", regex: /`Muse is still waiting on \$\{outstanding\}/ },
  { name: "Controller restart toast hardcoding Muse", regex: /"Restart Muse once it has finished\."|"Could not restart Muse"/ },
  { name: "Research session timeout blaming Muse", regex: /Muse did not open it within/ },
  { name: "Package or desktop metadata framing Ancilla as Muse-only", regex: /ADE for Meta's Muse Code CLI|Ancilla runs Muse Code in the project folders|agent monitoring with Muse Code|between the shared UI and Muse MSP hosts/ },
];

function collectSourceFiles(dir, extensions) {
  const results = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const rel = join(dir, entry.name).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "target" || entry.name === "resources") continue;
      results.push(...collectSourceFiles(rel, extensions));
    } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
      results.push(rel);
    }
  }
  return results;
}

describe("provider-agnostic source hygiene guardrail", () => {
  test("provider-agnostic UI, server, desktop, and package metadata contain no legacy Muse-centric copy", () => {
    const targets = [
      ...collectSourceFiles("packages/ui/src", [".ts", ".tsx"]),
      ...collectSourceFiles("packages/server/src", [".ts"]),
      "package.json",
      "packages/server/package.json",
      "apps/desktop/src-tauri/Info.plist",
      "apps/desktop/src-tauri/tauri.linux.conf.json",
      "apps/desktop/src-tauri/src/linux_desktop.rs",
    ].filter((rel) => !MUSE_SPECIFIC_ALLOWLIST.has(rel));

    assert.ok(targets.length > 100, `expected >100 scanned files, got ${targets.length}`);

    const violations = [];
    for (const rel of targets) {
      const content = readFileSync(join(root, rel), "utf8");
      for (const rule of BANNED_LEGACY_PATTERNS) {
        if (rule.regex.test(content)) {
          violations.push(`${relative(root, join(root, rel))}: ${rule.name}`);
        }
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Legacy Muse-centric prose found in provider-agnostic source files:\n${violations.join("\n")}`,
    );
  });

  test("server API-endpoint locality checks use isLocalOrPrivateNetworkUrl rather than Tailscale-only isLocalOrTailscaleUrl", () => {
    const tailscaleOnlyAllowlist = new Set([
      "packages/server/src/companion/fleet.ts",
      "packages/server/src/companion/mesh.ts",
      "packages/server/src/orchestrator/catalog.ts",
    ]);
    const serverFiles = collectSourceFiles("packages/server/src", [".ts"]).filter(
      (rel) => !tailscaleOnlyAllowlist.has(rel),
    );
    const violations = [];
    for (const rel of serverFiles) {
      const content = readFileSync(join(root, rel), "utf8");
      if (/\bisLocalOrTailscaleUrl\b/.test(content)) {
        violations.push(`${rel}: use isLocalOrPrivateNetworkUrl (or isLocalApiAccount) for private LAN parity`);
      }
    }
    assert.deepEqual(
      violations,
      [],
      `Found Tailscale-only locality checks in non-mesh server modules:\n${violations.join("\n")}`,
    );
  });
});
