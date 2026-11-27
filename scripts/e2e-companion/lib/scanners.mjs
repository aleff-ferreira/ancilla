import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const NATIVE_ADDON_RE = /require\(["'][^"']*\.node["']\)/g;
const SERVER_IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s+[^\n]*from\s+["']@ancilla\/server(?:\/[^"']*)?["']|require\(["']@ancilla\/server(?:\/[^"']*)?["']\)/;

const INVISIBLE_RANGES = [
  [0x00ad, 0x00ad],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x2069],
  [0xfeff, 0xfeff],
];
const hexEsc = (code) => `\\u{${code.toString(16)}}`;
const INVISIBLE_CHAR_RE = new RegExp(
  `[${INVISIBLE_RANGES.map(([from, to]) => (from === to ? hexEsc(from) : `${hexEsc(from)}-${hexEsc(to)}`)).join("")}]`,
  "u",
);

function collectFiles(dir, predicate) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(p, predicate));
    else if (predicate(entry.name)) out.push(p);
  }
  return out;
}

export function scanBundleForNativeAddons(filePaths) {
  const list = Array.isArray(filePaths) ? filePaths : [filePaths];
  const violations = [];
  for (const filePath of list) {
    if (!existsSync(filePath)) {
      violations.push({ file: filePath, reason: "bundle file missing" });
      continue;
    }
    const src = readFileSync(filePath, "utf8");
    const matches = src.match(NATIVE_ADDON_RE);
    if (matches && matches.length > 0) {
      violations.push({ file: filePath, reason: `native .node require found: ${matches[0]}` });
    }
  }
  return { ok: violations.length === 0, violations };
}

export function scanDaemonForServerImports(daemonPackageDir) {
  const violations = [];
  const pkgPath = join(daemonPackageDir, "package.json");
  if (!existsSync(pkgPath)) {
    return { ok: false, filesScanned: 0, violations: [{ file: pkgPath, reason: "package.json missing" }] };
  }
  const daemonPkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const allDeps = {
    ...(daemonPkg.dependencies || {}),
    ...(daemonPkg.devDependencies || {}),
    ...(daemonPkg.peerDependencies || {}),
  };
  if ("@ancilla/server" in allDeps) {
    violations.push({ file: pkgPath, reason: "@ancilla/daemon package.json depends on @ancilla/server" });
  }
  const srcDir = join(daemonPackageDir, "src");
  const files = collectFiles(srcDir, (name) => name.endsWith(".ts"));
  if (files.length === 0) {
    violations.push({ file: srcDir, reason: "no .ts files found in daemon src" });
  }
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    if (SERVER_IMPORT_RE.test(text)) {
      violations.push({ file, reason: "imports @ancilla/server" });
    }
  }
  return { ok: violations.length === 0, filesScanned: files.length, violations };
}

export function scanDirForInvisibleChars(rootDir, predicate = (name) => /\.(mjs|json|sh)$/.test(name)) {
  const files = collectFiles(rootDir, predicate);
  const violations = [];
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    if (INVISIBLE_CHAR_RE.test(content)) {
      violations.push(file);
    }
  }
  return { ok: violations.length === 0, filesScanned: files.length, violations };
}
