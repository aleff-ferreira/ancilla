"use strict";

const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ASSET_NAME_RE = /^[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[key] = next;
      i += 1;
    } else {
      out[key] = "true";
    }
  }
  return out;
}

function sha256File(filePath) {
  const hash = createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function verifyFile(filePath, expectedDigest) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing frontend asset: ${filePath}`);
  }
  const actual = sha256File(filePath);
  if (actual.toLowerCase() !== expectedDigest.toLowerCase()) {
    throw new Error(`Asset integrity check failed for ${filePath}.`);
  }
}

function readManifest(manifestPath) {
  const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid frontend asset manifest.");
  }
  const entries = {};
  for (const [name, digest] of Object.entries(raw)) {
    if (!ASSET_NAME_RE.test(name) || typeof digest !== "string" || !SHA256_RE.test(digest)) {
      throw new Error("Invalid frontend asset manifest entry.");
    }
    entries[name] = digest;
  }
  if (Object.keys(entries).length === 0) {
    throw new Error("Empty frontend asset manifest.");
  }
  return entries;
}

function handleSaveOrRetain(resourcesDir, action, rollbackDir) {
  const resolvedResources = path.resolve(resourcesDir);
  const assetsDir = path.join(resolvedResources, "frontend", "assets");
  const manifestPath = path.join(resolvedResources, "frontend-assets.json");
  const previousManifestPath = path.join(rollbackDir, "frontend-assets.json");

  if (!fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) {
    return;
  }
  if (!fs.existsSync(assetsDir) || !fs.statSync(assetsDir).isDirectory()) {
    return;
  }

  const current = readManifest(manifestPath);
  for (const [name, digest] of Object.entries(current)) {
    verifyFile(path.join(assetsDir, name), digest);
  }

  if (action === "save") {
    fs.mkdirSync(rollbackDir, { recursive: true });
    for (const [name, digest] of Object.entries(current)) {
      const dest = path.join(rollbackDir, name);
      fs.copyFileSync(path.join(assetsDir, name), dest);
      verifyFile(dest, digest);
    }
    const tempPath = path.join(rollbackDir, `manifest-${process.pid}-${Date.now()}.tmp`);
    fs.copyFileSync(manifestPath, tempPath);
    fs.renameSync(tempPath, previousManifestPath);
    return;
  }

  if (action === "retain") {
    if (!fs.existsSync(previousManifestPath) || !fs.statSync(previousManifestPath).isFile()) {
      return;
    }
    const old = readManifest(previousManifestPath);
    for (const [name, digest] of Object.entries(old)) {
      const target = path.join(assetsDir, name);
      if (!fs.existsSync(target)) {
        const backupCopy = path.join(rollbackDir, name);
        verifyFile(backupCopy, digest);
        fs.copyFileSync(backupCopy, target);
      }
      verifyFile(target, digest);
    }

    const realAssetsDir = fs.realpathSync(assetsDir);
    for (const entry of fs.readdirSync(assetsDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      if (current[entry.name] || old[entry.name]) continue;
      if (!ASSET_NAME_RE.test(entry.name)) continue;
      const full = path.join(assetsDir, entry.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) continue;
      if (path.dirname(fs.realpathSync(full)) !== realAssetsDir) continue;
      fs.unlinkSync(full);
    }
  }
}

function handleRetireVoice(resourcesDir) {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const cfgPath = path.join(localAppData, "AncillaVoiceModels", "model-volume.json");
  if (!fs.existsSync(cfgPath)) return;

  const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  const distro = typeof raw.distro === "string" ? raw.distro.trim() : "";
  if (!distro || !/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(distro)) return;

  const desktopSessionPy = path.join(path.resolve(resourcesDir), "local-voice", "desktop-session.py");
  if (!fs.existsSync(desktopSessionPy)) return;

  const sysRoot = process.env.SystemRoot || "C:\\Windows";
  const wslExe = path.join(sysRoot, "System32", "wsl.exe");
  const linuxScript = execFileSync(wslExe, ["-d", distro, "--exec", "/usr/bin/wslpath", "-u", desktopSessionPy], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  }).trim();
  if (!linuxScript || /["\r\n]/.test(linuxScript)) return;

  execFileSync(wslExe, ["-d", distro, "--exec", "/usr/bin/python3", linuxScript, "retire"], {
    stdio: "ignore",
    windowsHide: true,
    timeout: 15_000,
  });
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const action = String(args.action || "").toLowerCase();
  const resources = args.resources || "";
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const rollbackDir = args.rollback || path.join(localAppData, "AncillaBackups", "frontend-previous");

  if (action === "retire-voice") {
    handleRetireVoice(resources);
    return;
  }
  if (action !== "save" && action !== "retain") {
    throw new Error(`Unsupported action "${action}". Expected save, retain, or retire-voice.`);
  }
  if (!resources) {
    throw new Error("--resources is required.");
  }
  handleSaveOrRetain(resources, action, path.resolve(rollbackDir));
}

main();
