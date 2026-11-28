import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { acquireGceWorkerToken } from "../src/cloud/gceAuth.js";
import { AuditLog } from "../src/connectors/audit.js";
import { GOOGLE_COMPUTE } from "../src/connectors/catalog.js";
import type { LiveConnection, Opener } from "../src/connectors/connection.js";
import { estimateGceInstanceCost, evaluateGceCall } from "../src/connectors/gcePolicy.js";
import type { ServerTool } from "../src/connectors/manifest.js";
import { ConnectorRegistry } from "../src/connectors/registry.js";
import { FileSecretStore } from "../src/connectors/secrets.js";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

const REAL_GCE_MCP_TOOLS: ServerTool[] = [
  { name: "list_instances", inputSchema: { type: "object", properties: { project: { type: "string" }, zone: { type: "string" } }, required: ["project", "zone"] } },
  { name: "get_instance_basic_info", inputSchema: { type: "object", properties: { project: { type: "string" }, zone: { type: "string" }, name: { type: "string" } }, required: ["project", "zone", "name"] } },
  { name: "list_instance_attached_disks", inputSchema: { type: "object", properties: { project: { type: "string" }, zone: { type: "string" }, name: { type: "string" } }, required: ["project", "zone", "name"] } },
  { name: "list_disks", inputSchema: { type: "object", properties: { project: { type: "string" }, zone: { type: "string" } }, required: ["project", "zone"] } },
  { name: "get_disk_basic_info", inputSchema: { type: "object", properties: { project: { type: "string" }, zone: { type: "string" }, name: { type: "string" } }, required: ["project", "zone", "name"] } },
  { name: "list_machine_types", inputSchema: { type: "object", properties: { project: { type: "string" }, zone: { type: "string" } }, required: ["project", "zone"] } },
  { name: "list_accelerator_types", inputSchema: { type: "object", properties: { project: { type: "string" }, zone: { type: "string" } }, required: ["project", "zone"] } },
  { name: "list_images", inputSchema: { type: "object", properties: { project: { type: "string" } }, required: ["project"] } },
  { name: "list_snapshots", inputSchema: { type: "object", properties: { project: { type: "string" } }, required: ["project"] } },
  { name: "list_instance_templates", inputSchema: { type: "object", properties: { project: { type: "string" } }, required: ["project"] } },
  { name: "get_instance_template_basic_info", inputSchema: { type: "object", properties: { project: { type: "string" }, name: { type: "string" } }, required: ["project", "name"] } },
  { name: "get_zone_operation", inputSchema: { type: "object", properties: { project: { type: "string" }, zone: { type: "string" }, name: { type: "string" } }, required: ["project", "zone", "name"] } },
  { name: "start_instance", inputSchema: { type: "object", properties: { project: { type: "string" }, zone: { type: "string" }, name: { type: "string" } }, required: ["project", "zone", "name"] } },
  { name: "stop_instance", inputSchema: { type: "object", properties: { project: { type: "string" }, zone: { type: "string" }, name: { type: "string" } }, required: ["project", "zone", "name"] } },
  { name: "reset_instance", inputSchema: { type: "object", properties: { project: { type: "string" }, zone: { type: "string" }, name: { type: "string" } }, required: ["project", "zone", "name"] } },
  { name: "set_instance_machine_type", inputSchema: { type: "object", properties: { project: { type: "string" }, zone: { type: "string" }, name: { type: "string" }, machineType: { type: "string" } }, required: ["project", "zone", "name", "machineType"] } },
  {
    name: "create_instance",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string" },
        zone: { type: "string" },
        name: { type: "string" },
        machineType: { type: "string" },
        imageFamily: { type: "string" },
        imageProject: { type: "string" },
        guestAccelerators: { type: "array", items: { type: "object" } },
      },
      required: ["project", "zone", "name"],
    },
  },
  { name: "delete_instance", inputSchema: { type: "object", properties: { project: { type: "string" }, zone: { type: "string" }, name: { type: "string" } }, required: ["project", "zone", "name"] } },
];

describe("Google Compute Engine curated connector, guardrails, cost estimates, and independent worker reaper", () => {
  it("computes verified SKU regional cost estimates and Always Free eligibility accurately", () => {
    const freeMicro = estimateGceInstanceCost({ machineType: "e2-micro", zone: "us-east1-b", diskGb: 20, diskType: "pd-standard", ttlMinutes: 60 });
    assert.equal(freeMicro.region, "us-east1");
    assert.equal(freeMicro.alwaysFreeEligible, true);

    const londonMicro = estimateGceInstanceCost({ machineType: "e2-micro", zone: "europe-west2-a", diskGb: 20, diskType: "pd-standard", ttlMinutes: 60 });
    assert.equal(londonMicro.alwaysFreeEligible, false);
    assert.ok(londonMicro.monthlyUsd > 8);

    const usSmall = estimateGceInstanceCost({ machineType: "e2-small", zone: "us-central1-a", diskGb: 10, diskType: "pd-balanced", ttlMinutes: 30 });
    assert.equal(usSmall.rateKnown, true);
    assert.ok(usSmall.monthlyUsd > 12 && usSmall.monthlyUsd < 14, `expected ~$13.23/mo, got ${usSmall.monthlyUsd}`);
    assert.ok(usSmall.leaseUsd > 0 && usSmall.leaseUsd < 0.02);
  });

  it("starts read-only, enforces protected hosts/prefixes/cost/GPU ceilings, injects cost cards, tracks leases, and reaps expired workers", async () => {
    let clock = 1_795_700_000_000;
    const dir = tempDir("ancilla-gce-connector-");
    const wireCalls: Array<{ name: string; args: Record<string, unknown>; headers?: Record<string, string> }> = [];
    const reapedTargets: Array<{ project: string; zone: string; name: string }> = [];

    const fakeOpener: Opener = async (manifest, _token, _signal, options) => {
      assert.equal(manifest.id, "google_compute");
      const conn: LiveConnection = {
        async tools() {
          return REAL_GCE_MCP_TOOLS;
        },
        async call(name, args) {
          wireCalls.push({ name, args, headers: options?.extraHeaders });
          if (name === "list_snapshots") return { text: JSON.stringify({ items: [] }), isError: false };
          if (name === "list_instances") return { text: JSON.stringify({ items: [{ name: "ancilla-cloud-primary", status: "RUNNING" }] }), isError: false };
          if (name === "create_instance") return { text: JSON.stringify({ name: "op-create-1", status: "DONE" }), isError: false };
          if (name === "delete_instance") return { text: JSON.stringify({ name: "op-del-1", status: "DONE" }), isError: false };
          return { text: JSON.stringify({ ok: true }), isError: false };
        },
        async close() {},
      };
      return conn;
    };

    const audit = new AuditLog(join(dir, "activity.jsonl"));
    const secrets = new FileSecretStore(join(dir, "secrets.json"), () => clock);
    const registry = new ConnectorRegistry({
      file: join(dir, "connectors.json"),
      secrets,
      audit,
      open: fakeOpener,
      manifests: [GOOGLE_COMPUTE],
      now: () => clock,
      gceDeleter: async (target) => {
        reapedTargets.push(target);
        return { ok: true, detail: "reaped by fake deleter" };
      },
    });

    // 1. Configure allowed project & quotaProject, then connect (read-only first)
    registry.gcePolicy.update({
      quotaProject: "ancilla-cloud-prod",
      allowedProjects: ["ancilla-cloud-prod"],
      allowedZones: ["us-east1-b"],
      allowedMachineTypes: ["e2-micro", "e2-small", "e2-medium"],
      maxConcurrentWorkers: 1,
      maxMonthlyCostUsd: 20,
      defaultTtlMinutes: 30,
      maxTtlMinutes: 120,
      protectedInstances: ["ancilla-cloud-primary", "my-prod-vm"],
    });

    const view = await registry.connect("google_compute", "ya29.fake-gce-access-token-1234567890");
    assert.equal(view.connected, true);
    assert.equal(view.mode, "read");
    assert.equal(wireCalls[0]?.headers?.["X-Goog-User-Project"], "ancilla-cloud-prod");
    assert.equal(wireCalls[0]?.name, "list_snapshots");

    // 2. Read-only discovery works on allowed project, refused on unapproved project, mutations switched off
    const readSess = await registry.open("google_compute", { task: "t_read", trigger: "person", goal: "List VMs in ancilla-cloud-prod" });
    assert.ok(readSess.offered.every((t) => t.class === "read"), "all mutation tools are hidden by default");
    const okList = await readSess.call("list_instances", { project: "ancilla-cloud-prod", zone: "us-east1-b" }, { task: "t_read", signal: AbortSignal.timeout(5000) });
    assert.match(okList, /ancilla-cloud-primary/);
    const deniedRead = await readSess.call("list_instances", { project: "other-project", zone: "us-east1-b" }, { task: "t_read", signal: AbortSignal.timeout(5000) });
    assert.match(deniedRead, /not in the allowed GCE projects/i);
    await readSess.close();

    // 3. Switch destructive/reversible policy to "ask" and verify deterministic guardrails
    registry.setPolicy("google_compute", { reversible: "ask", destructive: "ask" });
    const writeSess = await registry.open("google_compute", {
      task: "t_write",
      trigger: "person",
      goal: "Create ancilla-worker-eval1 in ancilla-cloud-prod us-east1-b",
    });

    // Protected primary host can NEVER be stopped, reset, resized, or deleted
    for (const [tool, extra] of [
      ["stop_instance", {}],
      ["reset_instance", {}],
      ["delete_instance", {}],
      ["set_instance_machine_type", { machineType: "e2-micro" }],
    ] as const) {
      const res = await writeSess.call(
        tool,
        { project: "ancilla-cloud-prod", zone: "us-east1-b", name: "ancilla-cloud-primary", ...extra },
        { task: "t_write", signal: AbortSignal.timeout(5000) },
      );
      assert.match(res, /protected infrastructure/i, `${tool} on primary host must be blocked`);
    }

    // Omitting machineType (preventing silent e2-medium default), GPUs, bad prefix, and over-budget machineType are blocked
    const noType = await writeSess.call(
      "create_instance",
      { project: "ancilla-cloud-prod", zone: "us-east1-b", name: "ancilla-worker-notype" },
      { task: "t_write", signal: AbortSignal.timeout(5000) },
    );
    assert.match(noType, /explicit machineType/i);

    const withGpu = await writeSess.call(
      "create_instance",
      {
        project: "ancilla-cloud-prod",
        zone: "us-east1-b",
        name: "ancilla-worker-gpu",
        machineType: "e2-small",
        guestAccelerators: [{ acceleratorType: "nvidia-tesla-t4", acceleratorCount: 1 }],
      },
      { task: "t_write", signal: AbortSignal.timeout(5000) },
    );
    assert.match(withGpu, /GPU\/accelerator attachment is disabled/i);

    const badPrefix = await writeSess.call(
      "create_instance",
      { project: "ancilla-cloud-prod", zone: "us-east1-b", name: "random-vm-1", machineType: "e2-small" },
      { task: "t_write", signal: AbortSignal.timeout(5000) },
    );
    assert.match(badPrefix, /managed worker prefix/i);

    const overBudget = await writeSess.call(
      "create_instance",
      { project: "ancilla-cloud-prod", zone: "us-east1-b", name: "ancilla-worker-big", machineType: "e2-medium" },
      { task: "t_write", signal: AbortSignal.timeout(5000) },
    );
    assert.match(overBudget, /exceeds GCE policy cap/i);

    // 4. Valid worker creation holds a WriteCard with verified cost estimate & TTL, strips ttlMinutes on wire, records lease
    const pendingCreate = writeSess.call(
      "create_instance",
      {
        project: "ancilla-cloud-prod",
        zone: "us-east1-b",
        name: "ancilla-worker-eval1",
        machineType: "e2-small",
        ttlMinutes: 30,
      },
      { task: "t_write", signal: AbortSignal.timeout(5000) },
    );
    await new Promise((r) => setTimeout(r, 10));
    const card = registry.gate.question("t_write");
    assert.ok(card, "create_instance must hold an approval card");
    assert.equal(card.offerAlways, false, "destructive GCE writes can never offer always");
    const costField = card.fields.find((f) => f.name === "estimated_cost");
    const ttlField = card.fields.find((f) => f.name === "expiration_policy");
    assert.equal(card.fields[0]?.name, "estimated_cost", "estimated_cost must be prioritized first on approval cards");
    assert.equal(card.fields[1]?.name, "expiration_policy", "expiration_policy must be prioritized second on approval cards");
    assert.ok(costField && /\$13\.23\/mo|\$12\./.test(costField.value), `card must display verified cost estimate, got ${costField?.value}`);
    assert.ok(ttlField && /30 minutes/.test(ttlField.value), "card must display TTL expiration policy");

    registry.gate.answer(card.id, "do");
    const createResult = await pendingCreate;
    assert.match(createResult, /op-create-1/);

    const lastWire = wireCalls[wireCalls.length - 1]!;
    assert.equal(lastWire.name, "create_instance");
    assert.equal("ttlMinutes" in lastWire.args, false, "Ancilla-only ttlMinutes must be stripped before Compute MCP wire call");
    assert.equal(lastWire.args["machineType"], "e2-small");

    // Lease recorded and concurrency cap (1) now blocks creating a second worker
    const activeLeases = registry.gceLeases.active();
    assert.equal(activeLeases.length, 1);
    assert.equal(activeLeases[0]?.name, "ancilla-worker-eval1");

    const capBlocked = await writeSess.call(
      "create_instance",
      { project: "ancilla-cloud-prod", zone: "us-east1-b", name: "ancilla-worker-eval2", machineType: "e2-micro" },
      { task: "t_write", signal: AbortSignal.timeout(5000) },
    );
    assert.match(capBlocked, /Concurrent worker limit reached/i);

    await writeSess.close();

    // 5. Independent reaper does NOT reap before expiry, dry-run reports after expiry, real sweep reaps and audits
    const earlySweep = await registry.gceReaper.sweep();
    assert.equal(earlySweep.checked, 0);
    assert.equal(reapedTargets.length, 0);

    // Advance clock past 30-minute TTL
    clock += 31 * 60_000;
    const drySweep = await registry.gceReaper.sweep({ dryRun: true });
    assert.equal(drySweep.checked, 1);
    assert.equal(drySweep.entries[0]?.action, "dry_run");
    assert.equal(reapedTargets.length, 0);

    const realSweep = await registry.gceReaper.sweep();
    assert.equal(realSweep.checked, 1);
    assert.equal(realSweep.reaped, 1);
    assert.deepEqual(reapedTargets, [{ project: "ancilla-cloud-prod", zone: "us-east1-b", name: "ancilla-worker-eval1" }]);
    assert.equal(registry.gceLeases.active().length, 0);

    // Verify policy cannot remove built-in primary host protection
    const evalPrimary = evaluateGceCall(
      "delete_instance",
      { project: "ancilla-cloud-prod", zone: "us-east1-b", name: "ancilla-cloud-primary" },
      registry.gcePolicy.update({ protectedInstances: [] }),
      [],
    );
    assert.equal(evalPrimary.allowed, false);

    // Non-worker VMs cannot be stopped, started, or reset either (all 6 mutation tools enforce workerNamePrefix)
    for (const lifecycleTool of ["start_instance", "stop_instance", "reset_instance"] as const) {
      const denied = evaluateGceCall(
        lifecycleTool,
        { project: "ancilla-cloud-prod", zone: "us-east1-b", name: "prod-database-vm" },
        registry.gcePolicy.get(),
        [],
      );
      assert.equal(denied.allowed, false, `${lifecycleTool} on non-worker VM must be denied`);
      if (!denied.allowed) assert.match(denied.reason, /managed worker prefix/i);
    }

    // Unknown/future tool names fail closed
    const unknownTool = evaluateGceCall(
      "attach_disk_unknown",
      { project: "ancilla-cloud-prod", zone: "us-east1-b", name: "ancilla-worker-x" },
      registry.gcePolicy.get(),
      [],
    );
    assert.equal(unknownTool.allowed, false);
    if (!unknownTool.allowed) assert.match(unknownTool.reason, /allowlist/i);

    // Cumulative monthly cost ceiling accounts for already-active workers (2 x e2-medium ~$50.92/mo > $30 cap)
    const cumPolicy = registry.gcePolicy.update({
      maxConcurrentWorkers: 2,
      maxMonthlyCostUsd: 30,
      allowedMachineTypes: ["e2-micro", "e2-small", "e2-medium"],
    });
    const firstMed = estimateGceInstanceCost({ machineType: "e2-medium", zone: "us-east1-b", ttlMinutes: 60 });
    const existingActiveLease = {
      id: "gcew_existing",
      project: "ancilla-cloud-prod",
      zone: "us-east1-b",
      name: "ancilla-worker-1",
      machineType: "e2-medium",
      createdAt: clock,
      expiresAt: clock + 3_600_000,
      ttlMinutes: 60,
      estimatedHourlyUsd: firstMed.hourlyUsd,
      estimatedLeaseUsd: firstMed.leaseUsd,
      status: "active" as const,
    };
    const secondMed = evaluateGceCall(
      "create_instance",
      { project: "ancilla-cloud-prod", zone: "us-east1-b", name: "ancilla-worker-2", machineType: "e2-medium" },
      cumPolicy,
      [existingActiveLease],
    );
    assert.equal(secondMed.allowed, false, "cumulative projected monthly cost of 2 e2-medium workers must exceed $30 cap");
    if (!secondMed.allowed) assert.match(secondMed.reason, /projected/i);

    // Snake_case accelerators and GPU machine families are blocked when allowAccelerators=false
    const snakeGpu = evaluateGceCall(
      "create_instance",
      {
        project: "ancilla-cloud-prod",
        zone: "us-east1-b",
        name: "ancilla-worker-gpu2",
        machineType: "e2-small",
        guest_accelerators: [{ acceleratorType: "nvidia-tesla-t4", acceleratorCount: 1 }],
      },
      cumPolicy,
      [],
    );
    assert.equal(snakeGpu.allowed, false);

    // Multi-process coherence: external systemd reaper updating gce-leases.json is seen immediately without clobbering
    const createdLease = registry.gceLeases.recordCreated({
      project: "ancilla-cloud-prod",
      zone: "us-east1-b",
      name: "ancilla-worker-ext",
      machineType: "e2-micro",
      ttlMinutes: 30,
      estimatedHourlyUsd: 0.01,
      estimatedLeaseUsd: 0.005,
    });
    assert.equal(registry.gceLeases.active().length, 1);
    const leasesFile = join(dir, "gce-leases.json");
    const onDisk = JSON.parse(readFileSync(leasesFile, "utf8")) as { version: number; leases: Array<Record<string, unknown>> };
    for (const l of onDisk.leases) {
      if (l.id === createdLease.id) {
        l.status = "reaped";
        l.reapedAt = clock + 1000;
      }
    }
    writeFileSync(leasesFile, JSON.stringify(onDisk, null, 2));
    assert.equal(registry.gceLeases.active().length, 0, "GceWorkerLeaseStore must detect out-of-process external reaper updates immediately");

    registry.close();
  });

  it("acquires short-lived ancilla-worker-ops tokens via IAM impersonation, auto-refreshes after 60m, reaps with impersonated token, and fails closed", async () => {
    const workerSa = "ancilla-worker-ops@ancilla-cloud-prod.iam.gserviceaccount.com";
    let clock = 1_795_800_000_000;
    let mintedSeq = 0;
    let impersonationStatus = 200;
    const iamCalls: Array<{ url: string; auth: string | null; quotaHeader: string | null; body: string }> = [];
    const deleteCalls: Array<{ url: string; auth: string | null; quotaHeader: string | null }> = [];
    const openedTokens: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);

      if (url === "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token") {
        assert.equal(headers.get("Metadata-Flavor"), "Google");
        return new Response(
          JSON.stringify({ access_token: "ya29.vm-default-zero-compute-token", expires_in: 3600, token_type: "Bearer" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "http://metadata.google.internal/computeMetadata/v1/instance/attributes/ancilla-worker-sa") {
        assert.equal(headers.get("Metadata-Flavor"), "Google");
        return new Response(workerSa, { status: 200 });
      }
      if (url.startsWith("https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/")) {
        const bodyText = typeof init?.body === "string" ? init.body : "";
        iamCalls.push({
          url,
          auth: headers.get("Authorization"),
          quotaHeader: headers.get("X-Goog-User-Project"),
          body: bodyText,
        });
        if (impersonationStatus !== 200) {
          return new Response(JSON.stringify({ error: { code: impersonationStatus, message: "PERMISSION_DENIED" } }), {
            status: impersonationStatus,
          });
        }
        mintedSeq += 1;
        const expireIso = new Date(clock + 3600_000).toISOString();
        return new Response(
          JSON.stringify({
            accessToken: `ya29.worker-ops-impersonated-tok-${mintedSeq}`,
            expireTime: expireIso,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.startsWith("https://compute.googleapis.com/compute/v1/projects/")) {
        deleteCalls.push({
          url,
          auth: headers.get("Authorization"),
          quotaHeader: headers.get("X-Goog-User-Project"),
        });
        return new Response(JSON.stringify({ name: "op-reap-1", status: "DONE" }), { status: 200 });
      }
      throw new Error(`Unexpected fetch URL in GCE impersonation test: ${url}`);
    };

    // 1. Metadata attribute discovery works even without ANCILLA_GCE_WORKER_SA env var, and never sends X-Goog-User-Project on VM metadata caller
    const directAcquired = await acquireGceWorkerToken({
      env: {},
      fetchImpl: mockFetch,
      now: () => clock,
      quotaProject: "ancilla-cloud-prod",
    });
    assert.ok(directAcquired);
    assert.equal(directAcquired.source, "iam_impersonation");
    assert.equal(directAcquired.serviceAccount, workerSa);
    assert.equal(directAcquired.accessToken, "ya29.worker-ops-impersonated-tok-1");
    assert.equal(iamCalls[0]?.auth, "Bearer ya29.vm-default-zero-compute-token");
    assert.equal(iamCalls[0]?.quotaHeader, null, "VM metadata impersonation must not send X-Goog-User-Project");
    assert.match(iamCalls[0]?.url ?? "", /ancilla-worker-ops%40ancilla-cloud-prod\.iam\.gserviceaccount\.com:generateAccessToken$/);
    assert.match(iamCalls[0]?.body ?? "", /https:\/\/www\.googleapis\.com\/auth\/compute/);

    // 2. Fail closed when IAM impersonation fails: NEVER fall back to ancilla-cloud-vm's zero-Compute metadata token
    impersonationStatus = 403;
    const deniedAcquired = await acquireGceWorkerToken({
      env: { ANCILLA_GCE_WORKER_SA: workerSa },
      fetchImpl: mockFetch,
      now: () => clock,
    });
    assert.equal(deniedAcquired, null, "impersonation failure must fail closed and never return ancilla-cloud-vm metadata token");
    impersonationStatus = 200;

    // 3. Invalid SA email (path injection attempt) is rejected cleanly
    const injectedSa = await acquireGceWorkerToken({
      env: { ANCILLA_GCE_WORKER_SA: "../evil@proj.iam.gserviceaccount.com" },
      fetchImpl: mockFetch,
      now: () => clock,
    });
    assert.equal(injectedSa, null);

    // 4. Local gcloud fallback + ANCILLA_GCE_WORKER_SA impersonation (when GCE metadata server is unreachable)
    const localFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("http://metadata.google.internal")) {
        throw new Error("ENOTFOUND metadata.google.internal");
      }
      return mockFetch(input, init);
    };
    const localImpersonated = await acquireGceWorkerToken({
      env: { ANCILLA_GCE_WORKER_SA: workerSa },
      fetchImpl: localFetch,
      cliExec: async (bin, args) => {
        if (bin === "gcloud" && args.includes("print-access-token")) {
          return { exitCode: 0, stdout: "ya29.local-user-adc-source-token-1234", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "" };
      },
      quotaProject: "ancilla-cloud-prod",
      now: () => clock,
    });
    assert.ok(localImpersonated);
    assert.equal(localImpersonated.source, "iam_impersonation");
    assert.equal(iamCalls[iamCalls.length - 1]?.auth, "Bearer ya29.local-user-adc-source-token-1234");
    assert.equal(iamCalls[iamCalls.length - 1]?.quotaHeader, "ancilla-cloud-prod");

    // 5. ConnectorRegistry autoConnect, 60-minute auto-refresh, and independent reaper with impersonated token
    const dir = tempDir("ancilla-gce-imp-");
    const audit = new AuditLog(join(dir, "activity.jsonl"));
    const secrets = new FileSecretStore(join(dir, "secrets.json"), () => clock);
    const fakeOpener: Opener = async (_manifest, token) => {
      openedTokens.push(token);
      const conn: LiveConnection = {
        async tools() {
          return REAL_GCE_MCP_TOOLS;
        },
        async call() {
          return { text: JSON.stringify({ items: [] }), isError: false };
        },
        async close() {},
      };
      return conn;
    };

    const registry = new ConnectorRegistry({
      file: join(dir, "connectors.json"),
      secrets,
      audit,
      open: fakeOpener,
      manifests: [GOOGLE_COMPUTE],
      fetchImpl: mockFetch,
      cliExec: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
      env: { ANCILLA_GCE_WORKER_SA: workerSa },
      now: () => clock,
    });
    registry.gcePolicy.update({
      quotaProject: "ancilla-cloud-prod",
      allowedProjects: ["ancilla-cloud-prod"],
      allowedZones: ["us-east1-b"],
    });

    const views = await registry.viewsWithQuickAuth();
    assert.equal(views[0]?.quickAuth?.source, "gce_impersonation");

    const connected = await registry.autoConnect("google_compute");
    assert.equal(connected.connected, true);
    const firstWorkerToken = openedTokens[openedTokens.length - 1];
    assert.match(firstWorkerToken ?? "", /^ya29\.worker-ops-impersonated-tok-/);
    assert.notEqual(firstWorkerToken, "ya29.vm-default-zero-compute-token");

    // Within lifetime (+30m): reuses cached worker token without minting another
    clock += 30 * 60_000;
    const countBeforeReuse = mintedSeq;
    const sessReuse = await registry.open("google_compute", { task: "t1", trigger: "person", goal: "List VMs" });
    await sessReuse.close();
    assert.equal(mintedSeq, countBeforeReuse, "token still valid at +30m should be reused");
    assert.equal(openedTokens[openedTokens.length - 1], firstWorkerToken);

    // Past 60 minutes (+31m -> total 61m): ensureFreshToken automatically refreshes via IAM impersonation
    clock += 31 * 60_000;
    const sessRefreshed = await registry.open("google_compute", { task: "t2", trigger: "person", goal: "List VMs after 60m" });
    await sessRefreshed.close();
    assert.equal(mintedSeq, countBeforeReuse + 1, "expired short-lived GCE token must auto-refresh via IAM impersonation");
    const refreshedWorkerToken = openedTokens[openedTokens.length - 1];
    assert.notEqual(refreshedWorkerToken, firstWorkerToken);
    assert.match(refreshedWorkerToken ?? "", /^ya29\.worker-ops-impersonated-tok-/);

    // Independent reaper still reaps expired worker VMs with ancilla-worker-ops impersonated token even after disconnect!
    registry.gceLeases.recordCreated({
      project: "ancilla-cloud-prod",
      zone: "us-east1-b",
      name: "ancilla-worker-reap-imp",
      machineType: "e2-micro",
      ttlMinutes: 15,
      estimatedHourlyUsd: 0.01,
      estimatedLeaseUsd: 0.0025,
    });
    registry.disconnect("google_compute");
    clock += 20 * 60_000;
    const reapRes = await registry.gceReaper.sweep();
    assert.equal(reapRes.reaped, 1);
    assert.equal(deleteCalls.length, 1);
    assert.match(deleteCalls[0]?.auth ?? "", /^Bearer ya29\.worker-ops-impersonated-tok-/);
    assert.equal(deleteCalls[0]?.quotaHeader, "ancilla-cloud-prod");
    assert.match(deleteCalls[0]?.url ?? "", /\/instances\/ancilla-worker-reap-imp$/);

    registry.close();
  });

  it("fails closed on GCE metadata 500, prevents zombie tokens on concurrent disconnect, and runs reap-expired-workers.mjs non-dry-run subprocess E2E", async () => {
    // 1. Metadata 500 when querying ancilla-worker-sa must fail closed (never return ancilla-cloud-vm's default token)
    const errMetaFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/default/token")) {
        return new Response(JSON.stringify({ access_token: "ya29.vm-default-zero-compute-token", expires_in: 3600 }), { status: 200 });
      }
      if (url.endsWith("/attributes/ancilla-worker-sa")) {
        return new Response("metadata unavailable", { status: 500 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };
    const metaErrRes = await acquireGceWorkerToken({ env: {}, fetchImpl: errMetaFetch });
    assert.equal(metaErrRes, null, "HTTP 500 on ancilla-worker-sa metadata attribute must fail closed");

    // 2. Concurrent ensureFreshToken("google_compute") vs disconnect() must never write a zombie secret back to disk
    let clock = 1_795_900_000_000;
    let pauseIam = false;
    let releaseIam: (() => void) | null = null;
    let onIamPaused: (() => void) | null = null;
    const raceDir = tempDir("ancilla-gce-race-");
    const secrets = new FileSecretStore(join(raceDir, "secrets.json"), () => clock);
    const audit = new AuditLog(join(raceDir, "activity.jsonl"));
    const raceRegistry = new ConnectorRegistry({
      file: join(raceDir, "connectors.json"),
      secrets,
      audit,
      manifests: [GOOGLE_COMPUTE],
      env: { ANCILLA_GCE_WORKER_SA: "ancilla-worker-ops@ancilla-cloud-prod.iam.gserviceaccount.com" },
      now: () => clock,
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/default/token")) {
          return new Response(JSON.stringify({ access_token: "ya29.vm-default-tok-1234567890", expires_in: 3600 }), { status: 200 });
        }
        if (url.includes(":generateAccessToken")) {
          if (pauseIam) {
            onIamPaused?.();
            await new Promise<void>((r) => {
              releaseIam = r;
            });
          }
          return new Response(
            JSON.stringify({ accessToken: "ya29.impersonated-tok-1234567890", expireTime: new Date(clock + 3600_000).toISOString() }),
            { status: 200 },
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
      open: async () => ({
        tools: async () => REAL_GCE_MCP_TOOLS,
        call: async () => ({ text: JSON.stringify({ items: [] }), isError: false }),
        close: async () => undefined,
      }),
    });
    raceRegistry.gcePolicy.update({ quotaProject: "ancilla-cloud-prod", allowedProjects: ["ancilla-cloud-prod"] });
    await raceRegistry.autoConnect("google_compute");

    pauseIam = true;
    clock += 61 * 60_000;
    const iamReached = new Promise<void>((r) => {
      onIamPaused = r;
    });
    const openAttempt = raceRegistry.open("google_compute");
    await iamReached;
    raceRegistry.disconnect("google_compute");
    assert.equal(secrets.has("google_compute"), false);
    releaseIam!();
    await assert.rejects(() => openAttempt, /not connected/i);
    assert.equal(secrets.has("google_compute"), false, "in-flight GCE refresh must not write a zombie token after disconnect()");
    raceRegistry.close();

    // 3. Standalone scripts/cloud/reap-expired-workers.mjs non-dry-run subprocess E2E
    const repoRoot = resolve(__dirname, "../../../..");
    const reaperScript = join(repoRoot, "scripts", "cloud", "reap-expired-workers.mjs");
    const subDir = tempDir("ancilla-reaper-subproc-");
    const connectorsDir = join(subDir, "connectors");
    mkdirSync(connectorsDir, { recursive: true });
    const policyFile = join(connectorsDir, "gce-policy.json");
    const leasesFile = join(connectorsDir, "gce-leases.json");
    writeFileSync(
      policyFile,
      JSON.stringify({ quotaProject: "ancilla-cloud-prod", allowedProjects: ["ancilla-cloud-prod"], workerNamePrefix: "ancilla-worker-" }),
    );
    const seedExpiredLease = () =>
      writeFileSync(
        leasesFile,
        JSON.stringify({
          version: 1,
          leases: [
            {
              id: "gcew_subproc_1",
              project: "ancilla-cloud-prod",
              zone: "us-east1-b",
              name: "ancilla-worker-subproc-1",
              machineType: "e2-micro",
              createdAt: 1000,
              expiresAt: 2000,
              ttlMinutes: 10,
              estimatedHourlyUsd: 0.01,
              estimatedLeaseUsd: 0.002,
              status: "active",
            },
          ],
        }),
      );

    // 3a. Non-dry-run with NO credentials exits 1 and marks lease reap_failed
    seedExpiredLease();
    const failPreload = join(subDir, "mock-no-creds.mjs");
    writeFileSync(
      failPreload,
      `globalThis.fetch = async () => { throw new Error("metadata unreachable"); };`,
    );
    const cleanEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: "",
      GOOGLE_OAUTH_ACCESS_TOKEN: "",
      ANCILLA_GCE_WORKER_SA: "ancilla-worker-ops@ancilla-cloud-prod.iam.gserviceaccount.com",
    };
    const failRun = spawnSync(
      process.execPath,
      ["--import", pathToFileURL(failPreload).href, reaperScript, "--data-dir", subDir],
      { encoding: "utf8", env: cleanEnv },
    );
    assert.equal(failRun.status, 1, `reaper without credentials must exit 1, stderr=${failRun.stderr}`);
    const failReport = JSON.parse(failRun.stdout) as { checked: number; failed: number; reaped: number };
    assert.equal(failReport.checked, 1);
    assert.equal(failReport.failed, 1);
    assert.equal(failReport.reaped, 0);
    const afterFailLeases = JSON.parse(readFileSync(leasesFile, "utf8")) as { leases: Array<{ status: string }> };
    assert.equal(afterFailLeases.leases[0]?.status, "reap_failed");

    // 3b. Non-dry-run with mocked metadata + IAM impersonation + Compute DELETE exits 0 and marks lease reaped
    seedExpiredLease();
    const okPreload = join(subDir, "mock-reap-ok.mjs");
    const logFile = join(subDir, "calls.json");
    writeFileSync(
      okPreload,
      `
import { writeFileSync } from "node:fs";
const calls = [];
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const headers = Object.fromEntries(new Headers(init?.headers).entries());
  calls.push({ url, method: init?.method ?? "GET", auth: headers["authorization"] ?? null, quota: headers["x-goog-user-project"] ?? null });
  writeFileSync(${JSON.stringify(logFile)}, JSON.stringify(calls));
  if (url.endsWith("/default/token")) {
    return new Response(JSON.stringify({ access_token: "ya29.vm-default-zero-compute-token", expires_in: 3600 }), { status: 200 });
  }
  if (url.includes(":generateAccessToken")) {
    return new Response(JSON.stringify({ accessToken: "ya29.subproc-worker-ops-impersonated", expireTime: new Date(Date.now() + 3600_000).toISOString() }), { status: 200 });
  }
  if (url.startsWith("https://compute.googleapis.com/compute/v1/projects/ancilla-cloud-prod/zones/us-east1-b/instances/ancilla-worker-subproc-1") && init?.method === "DELETE") {
    return new Response(JSON.stringify({ name: "op-subproc-del", status: "DONE" }), { status: 200 });
  }
  return new Response("unexpected: " + url, { status: 500 });
};
`,
    );
    const okRun = spawnSync(
      process.execPath,
      ["--import", pathToFileURL(okPreload).href, reaperScript, "--data-dir", subDir],
      { encoding: "utf8", env: cleanEnv },
    );
    assert.equal(okRun.status, 0, `reaper with mocked IAM impersonation must exit 0, stderr=${okRun.stderr}`);
    const okReport = JSON.parse(okRun.stdout) as { checked: number; reaped: number; failed: number };
    assert.equal(okReport.checked, 1);
    assert.equal(okReport.reaped, 1);
    assert.equal(okReport.failed, 0);
    const afterOkLeases = JSON.parse(readFileSync(leasesFile, "utf8")) as { leases: Array<{ status: string }> };
    assert.equal(afterOkLeases.leases[0]?.status, "reaped");
    const recordedCalls = JSON.parse(readFileSync(logFile, "utf8")) as Array<{ url: string; method: string; auth: string | null; quota: string | null }>;
    const delCall = recordedCalls.find((c) => c.method === "DELETE");
    assert.ok(delCall);
    assert.equal(delCall.auth, "Bearer ya29.subproc-worker-ops-impersonated");
    assert.equal(delCall.quota, "ancilla-cloud-prod");
  });
});
