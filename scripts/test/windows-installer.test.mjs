import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";

const root = fileURLToPath(new URL("../..", import.meta.url));
const retainScript = join(root, "apps/desktop/scripts/retain-frontend-assets.cjs");
const hooksPath = join(root, "apps/desktop/src-tauri/nsis/hooks.nsh");
const tauriConfPath = join(root, "apps/desktop/src-tauri/tauri.conf.json");

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

function readBmpInfo(bmpPath) {
  const buf = readFileSync(bmpPath);
  assert.equal(buf.toString("ascii", 0, 2), "BM", `${bmpPath} must start with BM`);
  const width = buf.readInt32LE(18);
  const height = Math.abs(buf.readInt32LE(22));
  const bpp = buf.readUInt16LE(28);
  const compression = buf.readUInt32LE(30);
  return { width, height, bpp, compression };
}

describe("Windows NSIS installer hygiene and visual assets", () => {
  test("hooks.nsh uses LogicLib cleanly without relative jumps or PowerShell Defender triggers", () => {
    const hooks = readFileSync(hooksPath, "utf8");
    assert.match(hooks, /^!include LogicLib\.nsh/m);
    assert.match(hooks, /\$\{If\}/);
    assert.match(hooks, /\$\{EndIf\}/);
    assert.doesNotMatch(hooks, /\s\+[0-9]+/);
    assert.doesNotMatch(hooks, /powershell\.exe/i);
    assert.doesNotMatch(hooks, /ExecutionPolicy\s+Bypass/i);
    assert.doesNotMatch(hooks, /Get-CimInstance|Stop-Process/i);
    assert.match(hooks, /TaskCache\\Tree\\\$\{NAME\}/);
    assert.match(hooks, /retain-frontend-assets\.cjs/);
  });

  test("hooks.nsh seeds the AMAZONIA WORKS publisher key from legacy installs before PageReinstall", () => {
    const hooks = readFileSync(hooksPath, "utf8");
    assert.match(hooks, /!define MUI_CUSTOMFUNCTION_GUIINIT AncillaOnGuiInit/);
    assert.match(hooks, /Function AncillaOnGuiInit/);
    assert.match(hooks, /ReadRegStr \$0 HKCU "Software\\AMAZONIA WORKS\\Ancilla" ""/);
    assert.match(hooks, /ReadRegStr \$0 HKCU "Software\\ancilla\\Ancilla" ""/);
    assert.match(hooks, /Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Ancilla" "UninstallString"/);
    assert.match(hooks, /\$\{GetParent\}/);
    assert.match(hooks, /Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Ancilla" "InstallLocation"/);
    assert.match(hooks, /WriteRegStr HKCU "Software\\AMAZONIA WORKS\\Ancilla" "" "\$0"/);
  });

  test("CODE_SIGNING_POLICY.md and README.md publish SignPath Foundation policy and required attribution", () => {
    const policy = readFileSync(join(root, "docs/CODE_SIGNING_POLICY.md"), "utf8");
    assert.match(policy, /SignPath\.io/);
    assert.match(policy, /SignPath Foundation/);
    assert.match(policy, /AGPL-3\.0/);
    assert.match(policy, /\(\.\.\/LICENSE\)/);
    assert.match(policy, /\(\.\.\/THIRD_PARTY_NOTICES\.md\)/);
    assert.match(policy, /will not transfer any information to other networked systems/i);

    const readme = readFileSync(join(root, "README.md"), "utf8");
    assert.match(readme, /^### Code signing policy$/m);
    assert.match(readme, /Free code signing provided by \[SignPath\.io\]/);
    assert.match(readme, /certificate by \[SignPath Foundation\]/);
    assert.match(readme, /docs\/CODE_SIGNING_POLICY\.md/);
  });

  test("NSIS artwork and metadata are wired cleanly in tauri.conf.json with valid 24-bit BMPs", () => {
    const conf = JSON.parse(readFileSync(tauriConfPath, "utf8"));
    const nsis = conf.bundle?.windows?.nsis ?? {};
    assert.equal(nsis.headerImage, "./nsis/header.bmp");
    assert.equal(nsis.sidebarImage, "./nsis/sidebar.bmp");
    assert.equal(conf.bundle?.windows?.digestAlgorithm, "sha256");
    assert.equal(conf.bundle?.windows?.timestampUrl, "http://timestamp.acs.microsoft.com");
    assert.equal(conf.bundle?.windows?.tsp, true);
    assert.equal(conf.bundle?.publisher, "AMAZONIA WORKS");
    assert.ok(conf.bundle?.resources?.includes("resources/retain-frontend-assets.cjs"));
    assert.ok(!conf.bundle?.resources?.includes("resources/retain-frontend-assets.ps1"));

    const header = readBmpInfo(join(root, "apps/desktop/src-tauri/nsis/header.bmp"));
    assert.deepEqual(header, { width: 150, height: 57, bpp: 24, compression: 0 });
    const sidebar = readBmpInfo(join(root, "apps/desktop/src-tauri/nsis/sidebar.bmp"));
    assert.deepEqual(sidebar, { width: 164, height: 314, bpp: 24, compression: 0 });
  });

  test("desktop shell and server avoid Windows Defender behavioral & static heuristics", () => {
    const activityRs = readFileSync(join(root, "apps/desktop/src-tauri/src/activity.rs"), "utf8");
    assert.match(activityRs, /CryptProtectData/);
    assert.match(activityRs, /CryptUnprotectData/);
    assert.match(activityRs, /pub fn probe_os_idle_seconds/);
    assert.match(activityRs, /pub fn probe_os_foreground_window/);
    assert.doesNotMatch(activityRs, /fn probe_os_activity\b/);
    const snapshotFnBody = activityRs.slice(
      activityRs.indexOf("pub fn desktop_activity_snapshot"),
      activityRs.indexOf("pub fn capture_active_window_context"),
    );
    assert.match(snapshotFnBody, /probe_os_idle_seconds/);
    assert.doesNotMatch(snapshotFnBody, /probe_os_activity|probe_os_foreground_window|GetForegroundWindow|GetWindowTextW/);
    assert.doesNotMatch(activityRs, /powershell\.exe/i);
    assert.doesNotMatch(activityRs, /Security\.Cryptography\.ProtectedData/);
    assert.doesNotMatch(activityRs, /Add-Type/);

    const mainRs = readFileSync(join(root, "apps/desktop/src-tauri/src/main.rs"), "utf8");
    assert.doesNotMatch(mainRs, /ExecutionPolicy["',\s]+Bypass/i);

    const nativeTs = readFileSync(join(root, "packages/daemon/src/native.ts"), "utf8");
    assert.doesNotMatch(nativeTs, /ExecutionPolicy["',\s]+Bypass/i);

    const computerToolsTs = readFileSync(join(root, "packages/server/src/voice/computer-tools.ts"), "utf8");
    assert.doesNotMatch(computerToolsTs, /-EncodedCommand/i);
    assert.doesNotMatch(computerToolsTs, /encodePowerShellCommand/);
    assert.match(computerToolsTs, /planWindowsPowerShellExec/);
    assert.match(computerToolsTs, /canPassWindowsPowerShellInline/);

    const serverTs = readFileSync(join(root, "packages/server/src/server.ts"), "utf8");
    assert.doesNotMatch(serverTs, /"-WindowStyle",\s*"Hidden"/);
    assert.doesNotMatch(serverTs, /irm https:\/\/dev\.meta\.ai\/install\.ps1 \| iex/);

    const sentinelCollector = readFileSync(join(root, "packages/server/src/sentinel/collector.ts"), "utf8");
    const sentinelCollectorScript = readFileSync(join(root, "packages/server/src/sentinel/collector-script.ts"), "utf8");
    const sentinelHealth = readFileSync(join(root, "packages/server/src/sentinel/health.ts"), "utf8");
    assert.doesNotMatch(sentinelCollector, /ExecutionPolicy["',\s]+Bypass/i);
    assert.doesNotMatch(sentinelHealth, /ExecutionPolicy["',\s]+Bypass/i);
    assert.doesNotMatch(sentinelCollectorScript, /DllImport/i);
    assert.doesNotMatch(sentinelCollectorScript, /Add-Type\s+-Namespace|Add-Type\s+-MemberDefinition|Add-Type\s+-TypeDefinition/i);
    assert.doesNotMatch(sentinelCollectorScript, /GetLastInputInfo/i);
    assert.doesNotMatch(sentinelCollectorScript, /ExecutionPolicy\s+Bypass/i);

    const homeTsx = readFileSync(join(root, "packages/ui/src/components/home/Home.tsx"), "utf8");
    assert.doesNotMatch(homeTsx, /irm https:\/\/dev\.meta\.ai\/install\.ps1 \| iex/);

    const privateWifiTs = readFileSync(join(root, "packages/server/src/companion/privateWifi.ts"), "utf8");
    assert.match(privateWifiTs, /stripAuthenticodeSignatureBlock/);
    assert.match(privateWifiTs, /ExecutionPolicy",\s*"RemoteSigned"/);

    // Verify shipped desktop server/worker/sidecar bundles contain zero high-weight Defender static strings.
    const shippedArtifacts = [
      "apps/desktop/src-tauri/resources/server.cjs",
      "apps/desktop/src-tauri/resources/asr-worker.cjs",
      "apps/desktop/src-tauri/resources/compute-worker.cjs",
      "apps/desktop/src-tauri/resources/retain-frontend-assets.cjs",
      "apps/desktop/src-tauri/resources/windows-private-wifi.ps1",
      "apps/desktop/src-tauri/resources/local-voice/start-local-voice-models.ps1",
    ];
    const forbiddenArtifactPatterns = [
      /DllImport/i,
      /Add-Type.{0,120}(MemberDefinition|TypeDefinition|Language\s+CSharp)/i,
      /ExecutionPolicy.{0,20}Bypass/i,
      /-EncodedCommand\b/i,
      /"-WindowStyle",\s*"Hidden"/i,
      /-WindowStyle\s+Hidden\b/i,
      /irm\b.{0,120}\|\s*iex\b/i,
      /Invoke-Expression/i,
      /DownloadString/i,
      /Net\.WebClient/i,
      /Security\.Cryptography\.ProtectedData/i,
      /\b(?:VirtualAlloc|VirtualAllocEx|WriteProcessMemory|CreateRemoteThread|SetWindowsHookEx|GetAsyncKeyState)\b/,
    ];
    for (const relPath of shippedArtifacts) {
      const fullPath = join(root, relPath);
      if (!existsSync(fullPath)) continue;
      const content = readFileSync(fullPath, "utf8");
      for (const pattern of forbiddenArtifactPatterns) {
        assert.doesNotMatch(content, pattern, `${relPath} must not contain Defender trigger ${pattern}`);
      }
    }
  });

  test("scripts/sign-windows.ps1 and release.yml support full Windows Authenticode signing", () => {
    const signScript = readFileSync(join(root, "scripts/sign-windows.ps1"), "utf8");
    assert.match(signScript, /AZURE_SIGNING_ENDPOINT/);
    assert.match(signScript, /AZURE_SIGNING_DLIB_PATH/);
    assert.match(signScript, /WINDOWS_CERTIFICATE_BASE64/);
    assert.match(signScript, /SHA256/);
    assert.match(signScript, /Get-AuthenticodeSignature/);
    assert.match(signScript, /\$sig\.Status -ne ['"]Valid['"]/);
    assert.match(signScript, /Should-PreserveThirdPartySignature/);
    assert.match(signScript, /OpenJS Foundation/);
    assert.match(signScript, /\[string\[\]\]\$FilePaths/);

    const workflowYml = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
    assert.match(workflowYml, /Azure\.CodeSigning\.Dlib\.dll/);
    assert.match(workflowYml, /sign-windows\.ps1/);
    assert.match(workflowYml, /signCommand/);
    assert.match(workflowYml, /cygpath -m/);
    assert.doesNotMatch(workflowYml, /cygpath -w/);
    assert.match(workflowYml, /Verify Authenticode signature and re-sign updater artifact/);
    assert.match(workflowYml, /Authenticode signature check failed for ancilla\.exe/);
    assert.match(workflowYml, /skip-decompress:\s*true/);
    assert.match(workflowYml, /Expand-Archive/);
  });

  test("retain-frontend-assets.cjs saves verified assets across upgrade and prunes stale unreferenced bundles", () => {
    const work = mkdtempSync(join(tmpdir(), "ancilla-retain-cjs-"));
    tempDirs.push(work);
    const resources = join(work, "resources");
    const assets = join(resources, "frontend", "assets");
    const rollback = join(work, "rollback");
    mkdirSync(assets, { recursive: true });

    const oldAsset = "index-aaaaaaaa.js";
    const oldBytes = Buffer.from("console.log('old');\n");
    writeFileSync(join(assets, oldAsset), oldBytes);
    writeFileSync(join(resources, "frontend-assets.json"), JSON.stringify({ [oldAsset]: sha256(oldBytes) }));

    const saveRes = spawnSync(
      process.execPath,
      [retainScript, "--resources", resources, "--action", "save", "--rollback", rollback],
      { encoding: "utf8" },
    );
    assert.equal(saveRes.status, 0, saveRes.stderr);
    assert.ok(existsSync(join(rollback, oldAsset)));
    assert.ok(existsSync(join(rollback, "frontend-assets.json")));

    // Simulate upgrade removing oldAsset and adding newAsset plus an unknown orphan
    rmSync(join(assets, oldAsset));
    const newAsset = "index-bbbbbbbb.js";
    const newBytes = Buffer.from("console.log('new');\n");
    const orphanAsset = "stale-cccccccc.js";
    writeFileSync(join(assets, newAsset), newBytes);
    writeFileSync(join(assets, orphanAsset), "orphan");
    writeFileSync(join(resources, "frontend-assets.json"), JSON.stringify({ [newAsset]: sha256(newBytes) }));

    const retainRes = spawnSync(
      process.execPath,
      [retainScript, "--resources", resources, "--action", "retain", "--rollback", rollback],
      { encoding: "utf8" },
    );
    assert.equal(retainRes.status, 0, retainRes.stderr);
    assert.ok(existsSync(join(assets, oldAsset)), "retained previous asset for active tabs");
    assert.ok(existsSync(join(assets, newAsset)), "kept current asset");
    assert.ok(!existsSync(join(assets, orphanAsset)), "pruned unknown stale asset");
  });
});
