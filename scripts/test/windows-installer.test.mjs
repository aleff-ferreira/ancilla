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

  test("CODE_SIGNING_POLICY.md publishes SignPath Foundation policy and required attribution", () => {
    const policy = readFileSync(join(root, "docs/CODE_SIGNING_POLICY.md"), "utf8");
    assert.match(policy, /SignPath\.io/);
    assert.match(policy, /SignPath Foundation/);
    assert.match(policy, /AGPL-3\.0/);
  });

  test("NSIS artwork and metadata are wired cleanly in tauri.conf.json with valid 24-bit BMPs", () => {
    const conf = JSON.parse(readFileSync(tauriConfPath, "utf8"));
    const nsis = conf.bundle?.windows?.nsis ?? {};
    assert.equal(nsis.headerImage, "./nsis/header.bmp");
    assert.equal(nsis.sidebarImage, "./nsis/sidebar.bmp");
    assert.equal(conf.bundle?.publisher, "AMAZONIA WORKS");
    assert.ok(conf.bundle?.resources?.includes("resources/retain-frontend-assets.cjs"));
    assert.ok(!conf.bundle?.resources?.includes("resources/retain-frontend-assets.ps1"));

    const header = readBmpInfo(join(root, "apps/desktop/src-tauri/nsis/header.bmp"));
    assert.deepEqual(header, { width: 150, height: 57, bpp: 24, compression: 0 });
    const sidebar = readBmpInfo(join(root, "apps/desktop/src-tauri/nsis/sidebar.bmp"));
    assert.deepEqual(sidebar, { width: 164, height: 314, bpp: 24, compression: 0 });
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
