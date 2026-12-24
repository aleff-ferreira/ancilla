import assert from "node:assert/strict";
import { drawAcousticRibbon2D } from "../src/rendering/index.js";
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

  it("shows the voice only from telemetry: bands as rods and a string that is flat and asleep in silence", () => {
    const visuals = readRepoFile("packages/ui/src/components/voice/VoiceVisuals.tsx");
    for (const wanted of [/VOICE_SPECTRUM_BANDS/, /useVoiceTelemetry/, /data-voice-spectrum="8"/, /voice-spectrum-bar/, /telemetry\.active\s*\?/, /subscribeVoiceTelemetry/, /return drawAcousticRibbon2D\(/]) assert.match(visuals, wanted);
    for (const relPath of ["packages/ui/src/components/voice/VoicePanel.tsx", "packages/ui/src/components/voice/CallDock.tsx"]) {
      const src = readRepoFile(relPath);
      assert.match(src, /<VoiceSpectrumBars/);
      assert.match(src, /<AcousticString/);
      assert.match(src, /voice-hud-frame/);
    }

    const drawn: [string, number, number][] = [];
    const ctx = new Proxy({}, { get: (_, name) => (name === "lineTo" || name === "moveTo" ? (x: number, y: number) => drawn.push([String(name), x, y]) : () => {}), set: () => true }) as unknown as CanvasRenderingContext2D;
    const frame = { width: 120, height: 20, phaseSec: 2.4 };
    assert.equal(drawAcousticRibbon2D(ctx, new Float32Array(8), 0, 0, frame), false, "silence asks for no more frames");
    assert.deepEqual(drawn, [["moveTo", 0, 10], ["lineTo", 120, 10]], "and is a straight line whatever the clock says");
    drawn.length = 0;
    assert.equal(drawAcousticRibbon2D(ctx, [0.6, 0.4, 0.2, 0.1, 0, 0, 0, 0], 0, 0.5, frame), true);
    assert.ok(drawn.every(([, , y]) => y >= 0 && y <= 20), "a loud voice stays inside its frame");
    assert.ok(drawn.some(([, , y]) => Math.abs(y - 10) > 2), "and is seen to move the string");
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
