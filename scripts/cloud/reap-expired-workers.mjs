// Independent expiration reaper for managed Google Compute Engine worker VMs.
// Runs outside Ancilla's LLM loop (e.g. via systemd timer ancilla-worker-reaper.timer)
// so expired ancilla-worker-* VMs are deleted even if the assistant process is wedged or offline.
//
// Usage:
//   node scripts/cloud/reap-expired-workers.mjs --data-dir <dir> [--dry-run]
import { join, resolve } from "node:path";

const gcePolicyUrl = new URL("../../packages/server/dist/src/connectors/gcePolicy.js", import.meta.url);
const reaperUrl = new URL("../../packages/server/dist/src/cloud/workerReaper.js", import.meta.url);
const gceAuthUrl = new URL("../../packages/server/dist/src/cloud/gceAuth.js", import.meta.url);
const auditUrl = new URL("../../packages/server/dist/src/connectors/audit.js", import.meta.url);

let gcePolicyMod;
let reaperMod;
let gceAuthMod;
let auditMod;
try {
  gcePolicyMod = await import(gcePolicyUrl.href);
  reaperMod = await import(reaperUrl.href);
  gceAuthMod = await import(gceAuthUrl.href);
  auditMod = await import(auditUrl.href);
} catch (error) {
  console.error(`reap-expired-workers: @ancilla/server is not built (${error.code ?? error.message}). Run: npm run build --workspace @ancilla/server`);
  process.exit(2);
}

const args = process.argv.slice(2);
const idx = args.indexOf("--data-dir");
const dataDir = idx !== -1 && idx + 1 < args.length ? args[idx + 1] : null;
const dryRun = args.includes("--dry-run");

if (!dataDir) {
  console.error("usage: node scripts/cloud/reap-expired-workers.mjs --data-dir <dir> [--dry-run]");
  process.exit(2);
}

const connectorsDir = join(resolve(dataDir), "connectors");
const policyStore = new gcePolicyMod.GcePolicyStore(join(connectorsDir, "gce-policy.json"));
const leaseStore = new gcePolicyMod.GceWorkerLeaseStore(join(connectorsDir, "gce-leases.json"));
const audit = new auditMod.AuditLog(join(connectorsDir, "activity.jsonl"), (line) => console.error(line));

const deleter = reaperMod.makeGceRestDeleter(
  async () => {
    const quotaProject = policyStore.get().quotaProject ?? policyStore.get().allowedProjects[0] ?? null;
    const acquired = await gceAuthMod.acquireGceWorkerToken({
      allowEnvToken: true,
      quotaProject,
      log: (line) => console.error(line),
    });
    return acquired?.accessToken ?? null;
  },
  {
    quotaProject: () => policyStore.get().quotaProject ?? policyStore.get().allowedProjects[0] ?? null,
  },
);

const reaper = new reaperMod.GceWorkerReaper({
  policyStore,
  leaseStore,
  deleter,
  audit,
  log: (line) => console.error(line),
});

const report = await reaper.sweep({ dryRun });
console.log(JSON.stringify(report, null, 2));
process.exit(report.failed > 0 ? 1 : 0);
