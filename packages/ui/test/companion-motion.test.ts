import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

function findRepoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i += 1) {
    if (fs.existsSync(path.join(dir, "apps/web/src/theme.css"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("Could not locate Ancilla repository root");
}

const REPO_ROOT = findRepoRoot();

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

describe("M2 companion stage, optical surfaces, and motion language", () => {
  it("Avatar.tsx decouples pointer gaze from redrawKey and uses shared GPU stage blitter", () => {
    const src = readRepoFile("packages/ui/src/components/assistant/companion/Avatar.tsx");

    const redrawMatch = src.match(/redrawKey=\{`[^`]+`\}/);
    assert.ok(redrawMatch, "Avatar.tsx should declare a redrawKey dependency string");
    assert.equal(
      /gaze\.(x|y)/.test(redrawMatch[0]),
      false,
      "redrawKey must not include pointer gaze coordinates",
    );
    assert.match(
      redrawMatch[0],
      /wears\.companion\.id/,
      "redrawKey must include companion id so switching static/asleep companions with shared hue/mood redraws",
    );

    assert.match(src, /const gazeRef = useRef<PointerGazeState>/);
    assert.match(src, /gazeRef\.current = gaze/);
    assert.match(src, /useSharedGpuBlit/);
    assert.match(src, /prefer2D=\{true\}/);
    assert.match(src, /renderCompanionStage\(/);
    assert.match(src, /drawCompanionOptic2D\(/);
    assert.match(src, /fpsCap=\{resolvedFpsCap\}/);
    assert.equal(src.includes("requestAdapter"), false, "Avatar.tsx must not allocate per-canvas WebGPU devices");
    assert.equal(src.includes("configure("), false, "Avatar.tsx must not configure per-canvas WebGPU swapchains");
  });

  it("AvatarGallery.tsx throttles idle companion and sigil preview tiles to 20 fps", () => {
    const src = readRepoFile("packages/ui/src/components/assistant/companion/AvatarGallery.tsx");
    const matches = src.match(/fpsCap=\{20\}/g) ?? [];
    assert.ok(matches.length >= 8, `Expected >= 8 gallery Avatar tiles with fpsCap={20}, got ${matches.length}`);
  });

  it("theme.css defines optical surface classes, low-quality fallback, new motion tokens, and reduced-motion cancellations", () => {
    const css = readRepoFile("apps/web/src/theme.css");

    assert.match(css, /--dur-disclosure:\s*260ms;/);
    assert.match(css, /--dur-plan-step:\s*440ms;/);
    assert.match(css, /\.ancilla-surface-elevated\b/);
    assert.match(css, /\.ancilla-surface-sunken\b/);
    assert.match(css, /\.ancilla-surface-glass\b/);
    assert.match(
      css,
      /\[data-quality="low"\]\s+\.ancilla-surface-glass[\s\S]*?backdrop-filter:\s*none;/,
      "Low quality mode must disable expensive glass backdrop-filter",
    );
    assert.match(css, /\.voice-hud-frame\b/);
    assert.match(css, /\.voice-spectrum-bar\b/);
    assert.match(
      css,
      /@media \(max-width:\s*640px\)\s*\{[\s\S]*?aside\[aria-label="Sidebar"\][\s\S]*?position:\s*fixed;[\s\S]*?inset:\s*0 auto 0 0;[\s\S]*?z-index:\s*40;/,
      "theme.css must float the sidebar as a fixed overlay drawer below 640px so <main> keeps full viewport width",
    );

    const reducedIdx = css.lastIndexOf("@media (prefers-reduced-motion: reduce)");
    assert.ok(reducedIdx !== -1, "theme.css must include @media (prefers-reduced-motion: reduce)");
    const reducedSection = css.slice(reducedIdx);
    assert.match(reducedSection, /transition-duration:\s*120ms\s*!important;/);
    assert.match(reducedSection, /\.pop,[\s\S]*?\.toast-in,[\s\S]*?\.enter-up,[\s\S]*?animation:\s*none;/);
  });

  it("VoicePanel.tsx and CallDock.tsx render real 8-band spectrum bars coupled to voice telemetry", () => {
    for (const relPath of [
      "packages/ui/src/components/voice/VoicePanel.tsx",
      "packages/ui/src/components/voice/CallDock.tsx",
    ]) {
      const src = readRepoFile(relPath);
      assert.match(src, /VOICE_SPECTRUM_BANDS/);
      assert.match(src, /useVoiceTelemetry/);
      assert.match(src, /data-voice-spectrum="8"/);
      assert.match(src, /voice-spectrum-bar/);
      assert.match(src, /voice-hud-frame/);
      assert.match(src, /telemetry\.active\s*\?/);
    }
  });

  it("uses only valid CSS tokens and avoids banned surface class names across M2 UI files", () => {
    const css = readRepoFile("apps/web/src/theme.css");
    const declaredVars = new Set(Array.from(css.matchAll(/--([a-z0-9-]+)\s*:/gi), (m) => `--${m[1]}`));

    const filesToCheck = [
      "apps/web/src/Connect.tsx",
      "packages/ui/src/components/assistant/companion/Avatar.tsx",
      "packages/ui/src/components/assistant/companion/AvatarGallery.tsx",
      "packages/ui/src/components/assistant/companion/Companion.tsx",
      "packages/ui/src/components/assistant/companion/CompanionSprite.tsx",
      "packages/ui/src/components/assistant/companion/edit.tsx",
      "packages/ui/src/components/assistant/Onboarding.tsx",
      "packages/ui/src/components/assistant/CompanionHud.tsx",
      "packages/ui/src/components/assistant/AssistantPage.tsx",
      "packages/ui/src/components/assistant/AssistantChatPanel.tsx",
      "packages/ui/src/components/assistant/ConnectorsPanel.tsx",
      "packages/ui/src/components/assistant/OrderCard.tsx",
      "packages/ui/src/components/assistant/WriteCard.tsx",
      "packages/ui/src/components/composer/Composer.tsx",
      "packages/ui/src/components/composer/TelemetryPills.tsx",
      "packages/ui/src/components/composer/ContextPanel.tsx",
      "packages/ui/src/components/composer/CostPanel.tsx",
      "packages/ui/src/components/composer/SlashMenu.tsx",
      "packages/ui/src/components/home/Home.tsx",
      "packages/ui/src/components/machine/MachineStopControl.tsx",
      "packages/ui/src/components/settings/About.tsx",
      "packages/ui/src/components/settings/AndroidCompanion.tsx",
      "packages/ui/src/components/settings/LinuxSetup.tsx",
      "packages/ui/src/components/sidebar/Sidebar.tsx",
      "packages/ui/src/components/thread/GoalPanel.tsx",
      "packages/ui/src/components/thread/ResearchRunRow.tsx",
      "packages/ui/src/components/thread/ThreadView.tsx",
      "packages/ui/src/components/thread/Transcript.tsx",
      "packages/ui/src/components/thread/items.tsx",
      "packages/ui/src/components/ui/overlays.tsx",
      "packages/ui/src/components/ui/Toasts.tsx",
      "packages/ui/src/components/ui/sourced.tsx",
      "packages/ui/src/components/usage/PlanMeter.tsx",
      "packages/ui/src/components/usage/UsagePage.tsx",
      "packages/ui/src/components/voice/CallDock.tsx",
      "packages/ui/src/components/voice/VoicePanel.tsx",
    ];

    const allowedExternalVars = new Set(["--h", "--g", "--z-dropdown", "--z-modal", "--z-overlay", "--z-toast"]);
    for (const relPath of filesToCheck) {
      const src = readRepoFile(relPath);
      assert.equal(/\bbg-(canvas|surface|app)\b/.test(src), false, `${relPath} must not reference non-existent bg-canvas/bg-surface/bg-app`);
      for (const match of src.matchAll(/var\((--[a-z0-9-]+)\b/gi)) {
        const token = match[1];
        if (token.startsWith("--radix-") || token.startsWith("--tw-") || allowedExternalVars.has(token)) continue;
        assert.ok(declaredVars.has(token), `${relPath} references undeclared CSS variable ${token}`);
      }
    }
  });
});
