#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  LIVE_MESH_ACCOUNT_ID,
  LOCAL_MODEL_CATALOG,
  SUITE_ROOT,
  loadLiveAuthToken,
  loadUnslothApiKey,
  parseBenchmarkArgs,
  scrubLoopbackProxyEnv,
} from "./lib/config.mjs";
import { assertZeroSessionLeak, validateCompactResult } from "./lib/contracts.mjs";
import { printBenchmarkSummary, writeBenchmarkReports } from "./lib/report.mjs";
import { createLiveClient, createWorkspaceCopy } from "./lib/server-harness.mjs";
import { launchCdp } from "./lib/ui-cdp.mjs";

scrubLoopbackProxyEnv(process.env);

const HELP_TEXT = `Usage: node scripts/e2e/benchmark.mjs [options]

Options:
  --target <url>          Live Ancilla server URL (default: http://127.0.0.1:8787)
  --unsloth-url <url>     Live Unsloth Studio URL (default: http://127.0.0.1:8888)
  --out <file.json>       Write benchmark JSON telemetry output
  --md <file.md>          Write benchmark Markdown report
  --compare <before.json> Include BEFORE vs AFTER comparison table in Markdown
  --models <m1,m2,...>    Comma-separated subset of model IDs to benchmark
  --with-ui               Run headless Chromium CDP UI probe per model family (default)
  --no-ui                 Skip headless Chromium CDP UI probe
  --skip-compaction       Skip P4 context compaction probe
  --timeout-ms <ms>       Per-turn timeout in ms (default: 120000)
  --help                  Show help
`;

export function orderModelsByResidentGroup(catalog, loadedIds = [], filterList = null) {
  const loadedSet = new Set(loadedIds);
  const filtered = filterList && filterList.length > 0
    ? catalog.filter((m) => filterList.includes(m.id))
    : [...catalog];

  const loadedGroups = new Set(
    filtered.filter((m) => loadedSet.has(m.id)).map((m) => m.ggufGroup),
  );

  const groupOrder = [];
  for (const m of filtered) {
    if (loadedGroups.has(m.ggufGroup) && !groupOrder.includes(m.ggufGroup)) {
      groupOrder.push(m.ggufGroup);
    }
  }
  for (const m of filtered) {
    if (!groupOrder.includes(m.ggufGroup)) {
      groupOrder.push(m.ggufGroup);
    }
  }

  return [...filtered].sort((a, b) => {
    const ga = groupOrder.indexOf(a.ggufGroup);
    const gb = groupOrder.indexOf(b.ggufGroup);
    if (ga !== gb) return ga - gb;
    const la = loadedSet.has(a.id) ? 0 : 1;
    const lb = loadedSet.has(b.id) ? 0 : 1;
    return la - lb;
  });
}

async function detectLoadedModels(unslothUrl, client) {
  const unslothKey = loadUnslothApiKey();
  try {
    const resp = await fetch(`${unslothUrl.replace(/\/+$/, "")}/v1/models`, {
      headers: unslothKey ? { authorization: `Bearer ${unslothKey}` } : {},
    });
    if (resp.ok) {
      const json = await resp.json();
      const loaded = (json?.data || [])
        .filter((m) => m?.loaded === true || m?.status?.value === "loaded")
        .map((m) => m.id)
        .filter(Boolean);
      if (loaded.length > 0) return loaded;
    }
  } catch {
    /* fallback to :8787 mesh info */
  }
  try {
    const mesh = await client.getMeshInfo();
    if (mesh.ok && Array.isArray(mesh.json?.models)) {
      return mesh.json.models.slice(0, 1);
    }
  } catch {
    /* ignore */
  }
  return [];
}

function isSwapTransientError(errOrMsg) {
  const msg = String(errOrMsg || "");
  return /\b(?:502|503|429)\b|loading|model.*swap|ECONNRESET|could not be reached/i.test(msg);
}

async function runTurnWithSwapRetry(client, sessionId, turnOpts, maxAttempts = 6) {
  const tStart = Date.now();
  let lastResult = null;
  let swapRetries = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await client.runTurnAndWait(sessionId, turnOpts);
      lastResult = res;
      if (res.status === "failed" && isSwapTransientError(res.error?.message || res.error)) {
        if (attempt < maxAttempts) {
          swapRetries += 1;
          await new Promise((r) => setTimeout(r, Math.min(10_000, 2_000 * attempt)));
          continue;
        }
      }
      return { ...res, swapRetries, elapsedMs: Date.now() - tStart };
    } catch (err) {
      if (attempt < maxAttempts && isSwapTransientError(err?.message)) {
        swapRetries += 1;
        await new Promise((r) => setTimeout(r, Math.min(10_000, 2_000 * attempt)));
        continue;
      }
      throw err;
    }
  }
  return { ...(lastResult || {}), swapRetries, elapsedMs: Date.now() - tStart };
}

function computeTokensPerSec(outputTokens, totalMs, ttftMs) {
  if (!outputTokens || !totalMs || totalMs <= 0) return null;
  const decodeMs = ttftMs !== null && totalMs > ttftMs ? totalMs - ttftMs : totalMs;
  if (decodeMs <= 0) return null;
  return Number(((outputTokens * 1000) / decodeMs).toFixed(2));
}

async function probeModel(client, modelSpec, opts, uiSeenFamilies) {
  const fixtureSrc = join(SUITE_ROOT, "fixtures/workspace-sample");
  const workspaceDir = await createWorkspaceCopy(fixtureSrc, "ancilla-bench-ws-");
  const entry = {
    modelId: modelSpec.id,
    ggufGroup: modelSpec.ggufGroup,
    family: modelSpec.family,
    probes: {
      p1_metadata: {},
      p2_effortNull: {},
      p2_effortNone: {},
      p3_tools: {},
      p4_compaction: {},
      p5_ui: { status: opts.withUi ? "PENDING" : "SKIPPED" },
    },
  };

  let sessionId = null;
  let compactSessionId = null;

  try {
    // Probe P1: Catalog metadata + warmup ping
    const modelsRes = await client.getModels({
      providerId: "api",
      accountId: LIVE_MESH_ACCOUNT_ID,
      refresh: true,
    });
    const list = modelsRes?.models?.models || modelsRes?.models || [];
    const meta = Array.isArray(list) ? list.find((m) => (m.modelId || m.id) === modelSpec.id) : null;
    const advertisedCtx = meta?.contextWindowTokens ?? meta?.contextLimit ?? null;
    entry.probes.p1_metadata = {
      foundInCatalog: Boolean(meta),
      advertisedContextTokens: advertisedCtx,
      expectedContextTokens: modelSpec.expectedContextTokens,
      contextMatch: advertisedCtx === modelSpec.expectedContextTokens,
      supportsTools: meta?.supportsTools ?? null,
      isConversational: meta?.isConversational ?? null,
      supportedReasoningEfforts: meta?.supportedReasoningEfforts ?? null,
      modelLoadMs: null,
      swapRetries: 0,
      status: "PENDING",
    };

    const created = await client.createTempSession({
      cwd: workspaceDir,
      scope: "project",
      providerId: "api",
      accountId: LIVE_MESH_ACCOUNT_ID,
      modelId: modelSpec.id,
      approvalMode: "allowAll",
    });
    sessionId = created.sessionId;

    const loadStart = Date.now();
    const warm = await runTurnWithSwapRetry(client, sessionId, {
      text: "Reply with exactly OK.",
      timeoutMs: opts.timeoutMs,
    });
    entry.probes.p1_metadata.modelLoadMs = Date.now() - loadStart;
    entry.probes.p1_metadata.swapRetries = warm.swapRetries;
    entry.probes.p1_metadata.status = warm.status === "completed" ? "PASS" : "FAIL";
    if (warm.error) entry.probes.p1_metadata.error = warm.error;

    // Probe P2a: effort = null (Auto)
    try {
      const p2Auto = await runTurnWithSwapRetry(client, sessionId, {
        text: "Explain in two short sentences what binary search does.",
        reasoningEffort: null,
        timeoutMs: opts.timeoutMs,
      });
      entry.probes.p2_effortNull = {
        status: p2Auto.status === "completed" ? "PASS" : "FAIL",
        ttftMs: p2Auto.ttftMs,
        totalMs: p2Auto.totalMs,
        promptTokens: p2Auto.usage.inputTokens,
        outputTokens: p2Auto.usage.outputTokens,
        reasoningTokens: p2Auto.usage.reasoningTokens,
        cachedTokens: p2Auto.usage.cachedTokens,
        tokensPerSec: computeTokensPerSec(p2Auto.usage.outputTokens, p2Auto.totalMs, p2Auto.ttftMs),
        hasReasoningOutput: Boolean(p2Auto.reasoningText && p2Auto.reasoningText.length > 0),
        error: p2Auto.error || null,
      };
    } catch (err) {
      entry.probes.p2_effortNull = { status: "FAIL", error: err.message };
    }

    // Probe P2b: effort = "none" (explicit disable)
    try {
      const effortResp = await client.setEffort(sessionId, "none");
      if (!effortResp.ok) {
        entry.probes.p2_effortNone = {
          status: "FAIL",
          httpStatus: effortResp.status,
          error: effortResp.json?.error || effortResp.text,
        };
      } else {
        const p2Off = await runTurnWithSwapRetry(client, sessionId, {
          text: "Reply with the number 42 and nothing else.",
          reasoningEffort: "none",
          timeoutMs: opts.timeoutMs,
        });
        entry.probes.p2_effortNone = {
          status: p2Off.status === "completed" ? "PASS" : "FAIL",
          ttftMs: p2Off.ttftMs,
          totalMs: p2Off.totalMs,
          promptTokens: p2Off.usage.inputTokens,
          outputTokens: p2Off.usage.outputTokens,
          reasoningTokens: p2Off.usage.reasoningTokens,
          cachedTokens: p2Off.usage.cachedTokens,
          tokensPerSec: computeTokensPerSec(p2Off.usage.outputTokens, p2Off.totalMs, p2Off.ttftMs),
          hasReasoningOutput: Boolean(p2Off.reasoningText && p2Off.reasoningText.length > 0),
          error: p2Off.error || null,
        };
      }
    } catch (err) {
      entry.probes.p2_effortNone = { status: "FAIL", error: err.message };
    }

    // Probe P3: Tool calling (or no-tools verification for cellgemma)
    try {
      const prompt = modelSpec.supportsTools
        ? "Use read_file on src/math.js and grep_content for E2E_CONFIG_MARKER, then quote both marker strings."
        : "Summarize in one sentence why small 16K models benefit from concise prompts.";
      const p3 = await runTurnWithSwapRetry(client, sessionId, {
        text: prompt,
        timeoutMs: opts.timeoutMs,
      });
      const toolItems = (p3.items || []).filter(
        (it) => it?.kind === "commandExecution" || it?.kind === "fileChange" || it?.kind === "toolCall" || it?.toolName,
      );
      entry.probes.p3_tools = {
        status: p3.status === "completed" ? "PASS" : "FAIL",
        supportsToolsExpected: modelSpec.supportsTools,
        toolItemsObserved: toolItems.length,
        totalMs: p3.totalMs,
        textPreview: (p3.text || "").slice(0, 140),
        error: p3.error || null,
      };
    } catch (err) {
      entry.probes.p3_tools = { status: "FAIL", error: err.message };
    }

    // Probe P4: Compaction probe
    if (opts.skipCompaction) {
      entry.probes.p4_compaction = { status: "SKIPPED" };
    } else {
      try {
        const compCreated = await client.createTempSession({
          cwd: workspaceDir,
          scope: "project",
          providerId: "api",
          accountId: LIVE_MESH_ACCOUNT_ID,
          modelId: modelSpec.id,
          approvalMode: "allowAll",
        });
        compactSessionId = compCreated.sessionId;

        const fillerBlock = Array.from({ length: 40 }, (_, i) => `log_line_${i}: calibration metric token_alpha_${i}`).join("\n");
        await runTurnWithSwapRetry(client, compactSessionId, {
          text: `Remember KEY_ALPHA=778899 and read this log:\n${fillerBlock}`,
          timeoutMs: opts.timeoutMs,
        });
        await runTurnWithSwapRetry(client, compactSessionId, {
          text: `Remember KEY_BETA=445566 and read this second log:\n${fillerBlock}`,
          timeoutMs: opts.timeoutMs,
        });

        const compactRes = await client.compactSession(compactSessionId, { timeoutMs: opts.timeoutMs });
        const result = compactRes.json?.result || null;
        const contractCheck = validateCompactResult(compactRes.json, { strictPatchedContract: false });
        const strictCheck = validateCompactResult(compactRes.json, { strictPatchedContract: true });

        let postRecallStatus = "SKIPPED";
        if (compactRes.ok) {
          const recall = await runTurnWithSwapRetry(client, compactSessionId, {
            text: "Reply with OK if this session is ready.",
            timeoutMs: opts.timeoutMs,
          });
          postRecallStatus = recall.status === "completed" ? "PASS" : "FAIL";
        }

        const tokensBefore = result?.tokensBefore ?? null;
        const tokensAfter = result?.tokensAfter ?? null;
        const shrinkageRatio =
          typeof tokensBefore === "number" && typeof tokensAfter === "number" && tokensBefore > 0
            ? Number(((tokensBefore - tokensAfter) / tokensBefore).toFixed(4))
            : null;

        entry.probes.p4_compaction = {
          status: compactRes.ok && contractCheck.ok ? "PASS" : "FAIL",
          strictContractOk: strictCheck.ok,
          strictContractErrors: strictCheck.errors,
          compactionOutcome: result?.outcome ?? null,
          compactionStatus: result?.status ?? null,
          reason: result?.reason ?? null,
          tokensBefore,
          tokensAfter,
          shrinkageRatio,
          postRecallStatus,
          httpStatus: compactRes.status,
          error: !compactRes.ok ? compactRes.text : null,
        };
      } catch (err) {
        entry.probes.p4_compaction = { status: "FAIL", error: err.message };
      }
    }

    // Probe P5: Live UI CDP smoke (once per model family)
    if (opts.withUi && !uiSeenFamilies.has(modelSpec.family)) {
      uiSeenFamilies.add(modelSpec.family);
      const token = loadLiveAuthToken();
      let cdp = null;
      try {
        cdp = await launchCdp();
        await cdp.gotoAuthed(opts.target, token, 1_200);
        const uiState = await cdp.eval(`(() => {
          const textarea = document.querySelector("textarea");
          const buttons = [...document.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") || b.textContent?.trim() || "").filter(Boolean);
          return {
            hasTextarea: Boolean(textarea),
            buttonCount: buttons.length,
            hasModelOrAccountPicker: buttons.some((b) => /Model:|Account:|General|Muse/i.test(b)),
          };
        })()`);
        cdp.assertNoErrors(`UI smoke (${modelSpec.id})`);
        entry.probes.p5_ui = {
          status: uiState.hasTextarea ? "PASS" : "FAIL",
          ...uiState,
          consoleErrors: cdp.consoleErrors.length,
          pageExceptions: cdp.pageExceptions.length,
          http5xx: cdp.http5xxErrors.length,
        };
      } catch (err) {
        entry.probes.p5_ui = { status: "FAIL", error: err.message };
      } finally {
        if (cdp) await cdp.close().catch(() => undefined);
      }
    } else if (opts.withUi) {
      entry.probes.p5_ui = { status: "COVERED_BY_FAMILY" };
    }
  } finally {
    if (sessionId) await client.deleteSession(sessionId).catch(() => undefined);
    if (compactSessionId) await client.deleteSession(compactSessionId).catch(() => undefined);
    await client.deleteProject(workspaceDir).catch(() => undefined);
    await rm(workspaceDir, { recursive: true, force: true }).catch(() => undefined);
  }

  return entry;
}

export function collectBenchmarkFailures(models) {
  const failures = [];
  if (!Array.isArray(models) || models.length === 0) {
    failures.push({ modelId: "*", probe: "models", reason: "No models benchmarked" });
    return failures;
  }
  for (const m of models) {
    const probes = m?.probes || {};
    for (const [probeKey, probe] of Object.entries(probes)) {
      if (!probe || typeof probe !== "object") continue;
      if (probe.status === "FAIL") {
        failures.push({
          modelId: m.modelId,
          probe: probeKey,
          reason: probe.error || probe.reason || `${probeKey} status=FAIL`,
        });
      }
      if (probeKey === "p1_metadata" && probe.contextMatch === false) {
        failures.push({
          modelId: m.modelId,
          probe: probeKey,
          reason: `contextMatch=false (advertised=${probe.advertisedContextTokens})`,
        });
      }
      if (probeKey === "p4_compaction" && probe.postRecallStatus === "FAIL") {
        failures.push({
          modelId: m.modelId,
          probe: probeKey,
          reason: probe.postRecallError || "postRecallStatus=FAIL",
        });
      }
      if (probeKey === "p4_compaction" && probe.strictContractOk === false) {
        failures.push({
          modelId: m.modelId,
          probe: probeKey,
          reason: probe.error || probe.reason || "strictContractOk=false",
        });
      }
    }
  }
  return failures;
}

async function main() {
  let opts;
  try {
    opts = parseBenchmarkArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    console.error(HELP_TEXT);
    process.exit(1);
  }

  if (opts.help) {
    console.log(HELP_TEXT);
    process.exit(0);
  }

  const token = loadLiveAuthToken();
  if (!token) {
    console.error("Missing live auth token at /home/calderon/.local/share/ancilla-server/auth.token");
    process.exit(1);
  }

  const client = createLiveClient({ baseUrl: opts.target, token });
  const health = await client.request("/api/health", { timeoutMs: 5_000 }).catch(() => null);
  if (!health?.ok) {
    console.error(`Live Ancilla server unreachable at ${opts.target}`);
    process.exit(1);
  }

  const beforeSessions = await client.getSessions();
  const loaded = await detectLoadedModels(opts.unslothUrl, client);
  const orderedModels = orderModelsByResidentGroup(LOCAL_MODEL_CATALOG, loaded, opts.models);
  const uiSeenFamilies = new Set();
  const results = [];

  try {
    for (const modelSpec of orderedModels) {
      console.log(`[benchmark] Probing ${modelSpec.id} (group=${modelSpec.ggufGroup})...`);
      const res = await probeModel(client, modelSpec, opts, uiSeenFamilies);
      results.push(res);
    }
  } finally {
    await client.cleanupAll().catch(() => undefined);
  }

  const afterSessions = await client.getSessions();
  let sessionCleanupOk = true;
  try {
    assertZeroSessionLeak(beforeSessions, afterSessions, client.trackedSessionIds);
  } catch (err) {
    sessionCleanupOk = false;
    console.error(err.message);
  }

  const failedProbes = collectBenchmarkFailures(results);
  const allProbesPassed = failedProbes.length === 0;
  const compareBefore = opts.comparePath ? JSON.parse(readFileSync(opts.comparePath, "utf8")) : null;
  const report = {
    generatedAt: new Date().toISOString(),
    targetUrl: opts.target,
    unslothUrl: opts.unslothUrl,
    initialLoadedModel: loaded[0] || null,
    sessionCleanupOk,
    allProbesPassed,
    failedProbes,
    models: results,
  };

  await writeBenchmarkReports(report, {
    outPath: opts.outPath,
    mdPath: opts.mdPath,
    compareBefore,
  });
  printBenchmarkSummary(report);

  if (!sessionCleanupOk || !allProbesPassed) process.exit(1);
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isCli) {
  await main();
}
