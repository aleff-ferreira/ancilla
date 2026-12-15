# Ancilla Orchestration Pre-Fix Baseline Diagnosis & Formal R2 Design Specification

> **Epistemic Tagging:** Every claim below is labeled explicitly:
> - **`[Observed]`** — Directly measured from `~/.local/share/ancilla-server/ancilla.db`, `<repo-root>` git/source files, live `http://127.0.0.1:8787` HTTP probes, or executed runs of `scripts/orchestrator-baseline-trace.mjs` on 2026-12-14Z.
> - **`[Design Specification]`** — Normative architecture, TypeScript contracts, and module behavior specified for Milestone M2 (`@ancilla/daemon` + `@ancilla/ui`).
> - **`[Conditional Prediction]`** — Expected behavioral or empirical effect contingent on M2 implementation and M4 held-out evaluation.

---

## 1. Executive Summary (`[Observed]`)

Forensic inspection of all 7 runs in `~/.local/share/ancilla-server/ancilla.db`, git diff analysis between `HEAD` (`c651374`), `v0.48.5` (`5446dc8`), and the uncommitted working tree, live HTTP inspection of `ancilla-server.service` (`v0.48.5`), and deterministic probes via `scripts/orchestrator-baseline-trace.mjs` against `packages/daemon/dist/src/index.js` prove that Ancilla's fragmented multi-agent outputs stem from **five compounding architectural defects (H1–H5)**:

1. **H1 (Lossy Blackboard Middle-Truncation — Active):** `formatBlackboardForOrchestrator` (`packages/daemon/src/orchestrator/prompts.ts:42`) caps every artifact at `2600` / `1600` / `1000` chars (70% head / 30% tail via `truncateBlock` at `prompts.ts:16–21`). In real DB runs, **28.1%–80.4%** of Blackboard evidence was discarded before planning/synthesis (`01a25afc`: `48,455` → `10,400` chars, **78.5% dropped**). In `scripts/orchestrator-baseline-trace.mjs`, 4 artifacts totaling `42,084` chars lost `75.3%` (`31,684` chars) with **0% (0/4)** recall of middle-planted facts (`UNSHARED_FACT_A1..A4`).
2. **H2 (Fragile Header-Only Regex Extraction — Active):** `buildBlackboardArtifact` (`parse.ts:1049–1053`) extracts `keyFindings`, `claims`, and `uncertainties` strictly via exact Markdown heading regexes (`extractSectionLines` at `parse.ts:895–918`). In DB run `01a25ad0`, `cellgemma` (`A2`) and `medgemma` (`A3`) yielded `kf=0, claims=0, unc=0`, and **4 of 7 DB runs** (`01a25ac2`, `01a25ad0`, `01a25adb`, `01a25afc`) leaked `**Confidence:** high` into `uncertainties`. Deterministic probe `probe_h2_regex_extraction` reproduced `kf=0, conf=null` on `cellgemma` signed gene tokens + `` ### Confidence: `low` ``, `kf=0` on `medgemma` prose, and **3** confidence-into-uncertainty leaks.
3. **H3 (Default `adaptive` + `auto` Verification Bypass & Ignored `issues-found` — Active):** Defaults (`types.ts:1002–1004`, `packages/ui/src/model/orchestrator.ts:44–45`) are `strategy: "adaptive"`, `verificationPolicy: "auto"`. Because `orchestrator_calibration` contains **0 rows** (`coldStartLocked: true`) in both `ancilla.db` and live `/api/orchestrator/calibration`, `hasRiskSignal` (`engine.ts:2952–2959`) evaluates to `false` on non-write, non-`highStakes` dispatches from CLI/non-logprob executors (`certainty: null`), skipping verification completely (`verificationWavesFired: 0`). Even when verification executes and returns `Verdict: issues-found`, `buildAutoRefinementDecision` (`engine.ts:851, 3009`) ignores `issues-found` unless `emergent-convergence` or `strict` is set (`refinementWavesFired: 0`).
4. **H4 (Report-Concatenating Synthesis & Fallback — Active):** `buildSynthesisPrompt` (`prompts.ts:695–823`) passes sequential `### Artifact A1` truncated blocks and mandates `### Ensemble Synergy Summary` tied to per-executor participation (`prompts.ts:818`), while `buildFallbackSynthesisFromBlackboard` (`engine.ts:1265–1281`) literally concatenates raw `### A1 · CALLSIGN` reports (`fallbackUsesRawConcat: true`).
5. **H5 (Control-Turn & Wave-2 Planning Fragility — Partially Mitigated, Residual Gap Active):** Dec-9 DB runs (`01a25ac2`, `01a25adb`, `01a25ae7`) hit `qwen4` reasoning-budget exhaustion (`46.4s`–`107.2s`), `180s` Wave-2 planning timeouts, and non-JSON planning errors. While later commits (`85d4809`, `693119d`, `85abc70`) hardened `strict`/`emergent-convergence` Wave-2 fallback, current `HEAD` + uncommitted tree **still** exits unverified to synthesis (`verificationWavesFired: 0`, `proceededUnverifiedToSynthesis: true`) if Wave-2 Lead planning fails/times out under default `adaptive` + `auto`, and `enforceSelectedParticipation` (`engine.ts:3036–3140`) still injects omitted peers as late disconnected waves.

---

## 2. Pre-Fix Forensic Evidence (`[Observed]`)

### 2.1 SQLite Database & Live Service State

Read-only audit via `scripts/orchestrator-baseline-trace.mjs --db ~/.local/share/ancilla-server/ancilla.db --json` (`node:sqlite` `{ readOnly: true }`):
- `orchestrator_runs`: **7 rows** (all created `2026-12-09T12:23:45Z`–`13:32:49Z`)
- `orchestrator_calibration`: **0 rows** (`coldStartLocked: true` for all providers/models/families)
- `orchestrator_harbor_runs`: **0 rows**
- `orchestrator_txn_leases`: **0 rows**
- `orchestrator_hedge_policies`: **0 rows**
- `orchestrator_events`: **0 rows**

Live HTTP check via `scripts/orchestrator-baseline-trace.mjs --live --json` against `http://127.0.0.1:8787` (`NO_PROXY=127.0.0.1,localhost,::1 no_proxy=127.0.0.1,localhost,::1`, without printing bearer token):
- `GET /api/health` → HTTP `200`, `version: "0.48.5"`, `ok: true`, `instanceId: "2eef90a3-c179-45b6-ab88-572fddb65e0f"`.
- `GET /api/orchestrator/models` → HTTP `200`, `modelsCount: 28`, `presetsCount: 5`, `hardwareSummary: { gpuCount: 1, totalGpuVramMiB: 24564 }` (confirming GPU 1 invisible in live NVML telemetry vs 48 GB physical 2× RTX 4090).
- `GET /api/orchestrator/calibration` → HTTP `200`, `recordCount: 0`.

### 2.2 All 7 `ancilla.db` Runs (Exact Measured Metrics)

| Run ID (Prefix) | Status | Strategy / Verify / maxW | Lead (`modelId`) | Executors (`mode`) | Waves Executed | Total BB Chars | Kept @ Cap (`2600`) | Dropped % | Extracted (`kf`/`claims`/`unc`/`conf`/`verdict`, `uncLeak`) | Failure / Disposition | Synth Chars & Headings |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `01a25ac2` | `partial` | `adaptive` / `strict` / `2` | `muse-wonder-full-1.0` | `gpt-6.2-sol` (`pure`), `qwen4` (`read-only`), `cellgemma` (`pure`) | W1 (`verify`, 2 dispatches; `cellgemma` never ran) | `6,689` | `4,810` | **28.1%** | A1: `3/0/1/null/null` (`leak=false`); A2: `4/0/3/null/null` (`leak=true`) | Wave 2 planning `180s` timeout (`muse-wonder-full-1.0`); `cellgemma` omitted | `2,002`; only `### Ensemble Synergy Summary` |
| `01a25ad0` | `completed` | `adaptive` / `strict` / `2` | `qwen4-uncensored` | `medgemma` (`pure`), `cellgemma` (`pure`) | W1 (`dispatch`: A1, A2), W2 (`verify`: A3→A2) | `14,837` | `7,800` | **47.4%** | A1: `4/0/3/null/null` (`leak=true`); A2 (`cellgemma`): `0/0/0/low/null`; A3 (`medgemma`): `0/0/0/null/issues-found` | A2 certainty gated (`1.35 nats`, `33.9%` low-conf); A3 returned `issues-found` (`unc=0, kf=0`), **no W3 refine** (`maxWaves=2`) | `3,768`; 3 problem headings (`# ATF3 × HSPA1B...`) |
| `01a25adb` | `partial` | `adaptive` / `strict` / `2` | `muse-wonder-full-1.0` | `qwen4` (`pure`) | W1 (`dispatch`: 2 failed), W2 (`dispatch`: A1) | `5,766` | `2,600` | **54.9%** | A1: `5/0/5/null/null` (`leak=true`, `**Confidence**: high` in `unc[4]`) | W1 both dispatches failed (`qwen4` exhausted reasoning budget after `106.8s`, `107.2s`) | `7,051`; 7 headings (single-artifact expansion + `### Ensemble Synergy Summary`) |
| `01a25ae7` | `partial` | `adaptive` / `strict` / `2` | `muse-wonder-full-1.0` | `gpt-6.2-sol` (`pure`), `qwen4` (`pure`) | W1 (`dispatch`: A1 ok, `qwen4` failed) | `13,275` | `2,600` | **80.4%** | A1: `5/0/2/high/null` (`leak=false`) | `qwen4` exhausted reasoning budget (`46.4s`); W2 planning failed (`"Response did not contain a valid JSON object."`) | `5,357`; 8 headings (single-agent design + `### Ensemble Synergy Summary`) |
| `01a25aea` | `failed` | `pipeline-verify` / `off` / `2` | `muse-wonder-full-1.0` | `sensenova-u1.6` (`visual`), `kandinsky-imagesr` (`visual`) | W1 (`dispatch`: failed), W2 (`dispatch`: failed) | `0` | `0` | `0.0%` | — | Lead dispatched upscaler `kandinsky-imagesr` twice without upstream `dependsOnArtifacts` | `0` |
| `01a25afc` | `completed` | `adaptive` / `strict` / `2` | `muse-wonder-full-1.0` | `gpt-6.2-sol` (`pure`), `qwen4` (`pure`) | W1 (`dispatch`: A1, A2), W2 (`verify`: A3→A2, A4→A1) | `48,455` | `10,400` | **78.5%** | A1: `4/0/2/null/null` (`leak=true`); A2: `6/0/4/null/null`; A3: `5/0/3/null/issues-found` (`leak=true`); A4: `6/0/3/null/issues-found` | **Both** A3 and A4 flagged `issues-found`, **no W3 refine** (`maxWaves=2`); A3 explicitly wrote `"A2's omitted text could contain additional bounds..."` | `9,332`; 7 headings (including `### Ensemble Synergy Summary`) |
| `01a25b01` | `completed` | `pipeline-verify` / `off` / `2` | `muse-wonder-full-1.0` | `sensenova-u1.6` (`visual`), `kandinsky-imagesr` (`visual`) | W1 (A1), W2 (A2←A1) | `552` | `552` | `0.0%` | A1: `2/0/0/high/null`; A2: `2/0/0/high/null` | Clean visual handoff | `1,254`; `### Ensemble Synergy Summary` + both image links |

Key cross-run observations (`[Observed]`):
- **0 of 12** DB artifacts populated `claims` (`claimsCount: 0` across every artifact in all 7 runs).
- **5 of 12** DB artifacts (`01a25ac2:A2`, `01a25ad0:A1`, `01a25adb:A1`, `01a25afc:A1`, `01a25afc:A3`) suffered confidence-line leakage into `uncertainties`.
- **100%** of multi-artifact text runs lost **28.1%–80.4%** of Blackboard content before synthesis.

### 2.3 Git Chronology & Working-Tree Isolation (`[Observed]`)

- **Live release vs `HEAD`:** `git diff --stat HEAD..5446dc8 -- packages/daemon/src/orchestrator/ packages/server/src/orchestrator/` returned **empty** — `HEAD` (`c651374`) and live `v0.48.5` (`5446dc8`) execute identical orchestrator code.
- **Post-Dec-9 commits (`85d4809`, `693119d`, `85abc70`):** Added CALM-V, `enforceSelectedParticipation`, Wave-2 `strict`/`emergent-convergence` fallback, and `isPureVisualUpscaler` guard (`01a25aea` fix).
- **Uncommitted M3/UI working-tree changes (`66` modified/untracked files before M1):** Touch `engine.ts` (`+1120/-~180`), `runner.ts` (`+214`), `profile.ts` (`+181`), `types.ts` (`+102`), `parse.ts` (`+15` for `dependsOnDispatchIndices`), `placement.ts`, and `packages/ui/src/model/orchestrator.ts`. Meanwhile, `prompts.ts` (`formatBlackboardForOrchestrator`, `buildSynthesisPrompt`), `calibration.ts`, `resilience.ts`, `parse.ts:buildBlackboardArtifact`, `engine.ts:buildFallbackSynthesisFromBlackboard`, `engine.ts:priorityVerifyIds`, and `engine.ts:buildAutoRefinementDecision` remain **unchanged** vs `HEAD`/`v0.48.5`.

### 2.4 Captured Output from `scripts/orchestrator-baseline-trace.mjs` (`[Observed]`)

Executed `NO_PROXY=127.0.0.1,localhost,::1 no_proxy=127.0.0.1,localhost,::1 node scripts/orchestrator-baseline-trace.mjs --json --assert-pre-fix`:

```json
{
  "mode": "deterministic-probes",
  "generatedAt": "2026-12-14T01:36:25.190Z",
  "probes": {
    "h1": {
      "id": "probe_h1_blackboard_truncation",
      "artifactCount": 4,
      "totalContentChars": 42084,
      "expectedCapKeptChars": 10400,
      "droppedChars": 31684,
      "dropPct": 75.3,
      "promptBlackboardChars": 12176,
      "synthPromptChars": 14414,
      "middleFactsPlanted": 4,
      "middleFactsRetainedInSynth": 0,
      "middleEvidenceRecallPct": 0,
      "cellPeerPromptChars": 4293,
      "cellPeerMiddleRecallCount": 0,
      "qwenPeerPromptChars": 7355,
      "qwenPeerMiddleRecallCount": 0
    },
    "h2": {
      "id": "probe_h2_regex_extraction",
      "cellgemmaCase": {
        "keyFindingsCount": 0,
        "claimsCount": 0,
        "uncertaintiesCount": 0,
        "confidence": null
      },
      "medgemmaCase": {
        "keyFindingsCount": 0,
        "claimsCount": 0,
        "uncertainties": [
          "Sample size is limited to n=12.",
          "**Confidence:** high",
          "**Confidence**: high"
        ],
        "confidence": "high"
      },
      "colonBoldOutsideBackticks": {
        "uncertainties": [
          "Missing longitudinal follow-up.",
          "**Confidence**: high"
        ],
        "confidence": "high"
      },
      "uncertaintyLeakCount": 3
    },
    "h3": {
      "id": "probe_h3_auto_verify_bypass",
      "coldStartBypass": {
        "strategy": "adaptive",
        "verificationPolicy": "auto",
        "status": "completed",
        "waveKinds": ["dispatch"],
        "verificationWavesFired": 0
      },
      "issuesFoundIgnored": {
        "status": "completed",
        "waveKinds": ["dispatch", "verify"],
        "verifyVerdicts": ["issues-found"],
        "refinementWavesFired": 0
      }
    },
    "h4": {
      "id": "probe_h4_concat_fallback",
      "status": "partial",
      "fallbackUsesRawConcat": true,
      "synthesisLength": 465
    },
    "h5": {
      "id": "probe_h5_wave2_plan_timeout",
      "status": "partial",
      "waveKinds": ["dispatch"],
      "verificationWavesFired": 0,
      "proceededUnverifiedToSynthesis": true
    }
  },
  "assertions": {
    "h1MiddleEvidenceDropped": true,
    "h2RegexDroppedProseAndTokens": true,
    "h3AutoVerifyBypassedAndIssuesFoundIgnored": true,
    "h4FallbackConcatenatesRawArtifacts": true,
    "h5Wave2PlanTimeoutProceedsUnverified": true
  },
  "allAssertionsPassed": true
}
```

---

## 3. Competing Hypotheses Matrix (H1–H5) (`[Observed]`)

| Hypothesis | Exact Code Location(s) | Failure Mechanism | Discriminating Proof Result (`[Observed]`) | Active Status Today |
|---|---|---|---|---|
| **H1: Lossy Middle-Truncation** | `prompts.ts:16–21` (`truncateBlock`), `prompts.ts:42` (`perArtifactCap`), `prompts.ts:542–545, 664` (`perRef`) | Hard character caps (`2600`/`1600`/`1000` in Blackboard; `max(800, floor(maxArtifactChars / N))` in peer refs) keep 70% head / 30% tail, discarding middle evidence. | DB `01a25afc` lost **78.5%** (`48,455 → 10,400`), triggering A3's `"A2's omitted text..."` uncertainty; `probe_h1` dropped **75.3%** with **0% (0/4)** middle-fact recall in both synthesis and peer prompts. | **100% Active** |
| **H2: Fragile Header-Only Regex Extraction** | `parse.ts:895–918` (`extractSectionLines`), `parse.ts:920–932` (`extractConfidence`), `parse.ts:1049–1053` | Captures findings/claims/uncertainties only under exact `#` headings; stops only at `#` or `**ALL CAPS:**`; misses backticked confidence headings. | DB `01a25ad0` A2/A3 had `kf=0, claims=0, unc=0`; 5 DB artifacts leaked confidence lines into `uncertainties`. `probe_h2` reproduced `kf=0, conf=null` (`cellgemma`), `kf=0` (`medgemma`), and `3` uncertainty leaks. | **100% Active** |
| **H3: `adaptive`+`auto` Verify Bypass & Ignored `issues-found`** | `types.ts:1002–1004`, `engine.ts:2941–2975`, `engine.ts:851, 3008–3016` | With `0` calibration rows (`coldStartLocked: true`) and CLI/non-logprob models (`certainty === null`), `hasRiskSignal` is `false` on analytical/read-only tasks; `includeIssuesFound` omits `adaptive`+`auto`. | `probe_h3`: `coldStartBypass` ran `[dispatch]` with `verificationWavesFired: 0`; `issuesFoundIgnored` ran `[dispatch, verify]` (`issues-found`) with `refinementWavesFired: 0`. | **100% Active** |
| **H4: Report-Concatenating Synthesis & Fallback** | `prompts.ts:695–823` (`818`), `engine.ts:1265–1281`, `engine.ts:5279–5282` | Sequential `### Artifact A1` dump + mandatory `### Ensemble Synergy Summary` invites agent-by-agent recaps; fallback verbatim concatenates `### A1 · CALLSIGN`; `canBypassLeadSynthesis` returns `stage2` without unshared recall check. | `probe_h4`: synthesis timeout yielded `status: "partial"` with `### A1 · GPT-5.4` + `### A2 · QWEN4` raw concatenation (`fallbackUsesRawConcat: true`). | **100% Active** |
| **H5: Control-Turn & Wave-2 Timeout Fragility** | `runner.ts:987–1026` (`995`), `engine.ts:2719–2824` (`2730`), `engine.ts:3036–3140` | Reasoning retry caps `4096` tokens; Wave-2 planning failure under `adaptive`+`auto` skips `buildAutoVerificationDecision` (`2730`) and exits unverified; late participation appends unverified waves at `maxWaves`. | DB `01a25ac2`/`01a25adb`/`01a25ae7` failed on 180s/reasoning/JSON errors; `probe_h5` proved current tree still exits unverified on Wave-2 plan timeout (`proceededUnverifiedToSynthesis: true`). | **Residual Gap Active** |

---

## 4. Formal R2 Mechanism Design Specification (for Milestone M2) (`[Design Specification]`)

This specification governs Milestone M2 (`packages/daemon/src/orchestrator/*` and `packages/ui/src/{types.ts, model/orchestrator.ts, components/orchestrator/*}`). Every addition is designed for 100% compatibility with M3 (`MultiProviderOrchestratorRunner`, `ServerPlacementCoordinator`, `BoundedFleetPoller`) and existing persisted SQLite runs in `ancilla.db`.

### 4.1 Additive TypeScript DTO Contracts (`packages/daemon/src/orchestrator/types.ts` & `packages/ui/src/types.ts`)

All new fields MUST be optional (`?`) on persisted artifacts and run views so legacy rows deserialize without migration failures:

```ts
export interface EvidenceSourceRef {
  sourceId: string;           // e.g. "src:A1:1"
  kind: "file" | "tool" | "harbor" | "citation" | "data-token" | "reasoning";
  locator: string;            // e.g. "packages/daemon/src/orchestrator/prompts.ts:42"
  snippet: string;            // <= 280 chars grounded excerpt
  verifiedByTool: boolean;
}

export interface AtomicClaim {
  claimId: string;            // e.g. "A1:C1"
  artifactId: string;
  agentKey: string;
  correlationGroup: string;   // e.g. "family:qwen"
  statement: string;          // <= 360 chars falsifiable proposition
  polarity: "assert" | "caveat" | "refute";
  confidence: "high" | "medium" | "low" | null;
  evidenceSourceIds: string[];
  isUnshared: boolean;        // Stasser-Titus Hidden-Profile marker (unique to 1 primary artifact)
  weight?: number;            // correlation- & calibration-adjusted reliability score
}

export interface UnsharedEvidenceItem {
  evidenceId: string;
  artifactId: string;
  agentKey: string;
  callsign: string;
  summary: string;
  sourceLocators: string[];
  corroborationStatus: "unverified" | "verified" | "contested" | "falsified";
}

export interface FaultLineRecord {
  faultLineId: string;
  topic: string;
  claimIds: string[];
  opposingArtifactIds: string[];
  opposingFamilies: string[];
  severity: "high" | "medium" | "low";
  status: "open" | "arbitrating" | "resolved";
  resolutionSummary?: string | null;
}

export interface ClaimClusterSummary {
  clusterId: string;
  canonicalStatement: string;
  supportingArtifactIds: string[];
  challengingArtifactIds: string[];
  supportingFamilies: string[];
  effectiveSupport: number;   // CAVEAT / Page correlation-discounted effective vote count
  pooledConfidence: number;   // 0..1 correlation-discounted log-odds posterior
  status: "corroborated" | "unshared-grounded" | "contested" | "falsified";
}

export interface ClaimPoolSummary {
  clusters: ClaimClusterSummary[];
  unsharedEvidence: UnsharedEvidenceItem[];
  faultLines: FaultLineRecord[];
  effectiveIndependentFamilies: number;
}

export interface SynthesisCoherenceReport {
  passed: boolean;
  fragmentationRiskScore: number;   // 0..1 (>= 0.45 triggers anti-fragmentation repair)
  unsharedEvidenceRecall: number;   // 0..1 fraction of non-falsified unshared items integrated
  unresolvedFaultLinesCount: number;
  detectedIssues: string[];
  repaired: boolean;
}
```

- **`OrchestratorArtifact` / `OrchestratorArtifactView` extensions:** `atomicClaims?: AtomicClaim[]`, `unsharedEvidence?: string[]`, `evidenceSources?: EvidenceSourceRef[]`, `extractionMethod?: "json-block" | "headings" | "prose-fallback"`.
- **`OrchestratorRunView` extensions:** `claimPool?: ClaimPoolSummary | null`, `synthesisCoherence?: SynthesisCoherenceReport | null`.

### 4.2 Mechanism Implementations by File

#### M2-1. Blinded Wave-1 Preservation & Anti-Anchoring (`prompts.ts`, `engine.ts`)
- **Blinded Wave-1 Invariant:** Wave-1 primary dispatches MUST keep `dependsOnArtifacts: []` (`Lorenz et al. 2011`; `Becker et al. 2017`).
- **Anti-Anchoring Framing (`buildExecutorTaskPrompt`):** For `waveKind === "dispatch"` with `referencedArtifacts.length === 0`, append an **Independent Evidence & Anti-Anchoring Protocol** instructing executors to emit falsifiable `Atomic Claims`, grounded `Evidence Sources` (`file:line`, tool outputs, or domain tokens), and explicit `Uncertainties` rather than padded prose.
- **Cross-Wave Blinding:** Keep `verifyArtifact` author-blinded (`prompts.ts:644`), and render multi-artifact references in `verify` and `debate` waves under blinded aliases (`Candidate 1`, `Candidate 2`) instead of `callsign`/`modelId`.

#### M2-2. Multi-Format Claim, Unshared-Evidence & Uncertainty Extraction (`parse.ts`)
Implement `extractStructuredArtifact(content, opts)` inside `buildBlackboardArtifact`:
1. **Confidence & Boundary Fixes:** Update `extractConfidence` to strip backticks and emphasis around both key and value (matching `` ### Confidence: `low` `` and `**Confidence**: high`). Update `extractSectionLines` to terminate capture before inline metadata (`^\s*(?:\*{1,2})?(?:confidence|verdict|files?\s+modified)\b(?:\*{1,2})?\s*[:=-]/i`).
2. **3-Tier Extraction Cascade:**
   - **Tier 1 (`json-block`):** Parse trailing fenced JSON block for `claims`, `keyFindings`, `uncertainties`, `evidenceSources`, `verdict`.
   - **Tier 2 (`headings`):** Expanded heading & bold-label matchers (`key findings`, `findings`, `claims`, `assertions`, `evidence`, `analysis`, `diagnosis`, `recommendations`, `uncertainties`, `caveats`, `limitations`, `risks`, `open questions`).
   - **Tier 3 (`prose-fallback`):** When Tiers 1–2 yield `keyFindings.length === 0`, detect dense signed domain tokens (`[+-][A-Za-z0-9_-]{2,}`, e.g., `cellgemma` gene vectors) and summarize directional clusters into structured `AtomicClaim[]`; otherwise extract salient quantitative/causal/file-referencing sentences (`max 12`) and epistemic-hedge sentences into `uncertainties`.
3. Populate `EvidenceSourceRef[]` from `extraFilesRead`, `extraFilesModified`, `harbor`, tool traces, and inline `path/file.ext:line` spans.

#### M2-3. Information-Bottleneck Lossless Blackboard (`prompts.ts`, `parse.ts`)
Replace `formatBlackboardForOrchestrator` (`prompts.ts:38–100`) and `buildExecutorTaskPrompt` truncation (`prompts.ts:542–545, 664`) with `formatInformationBottleneckBlackboard(params)` (`Tishby et al. 1999`):
- **Context-Aware Budget:** `>= 100K` ctx → `48,000` chars; `>= 32K` ctx → `20,000` chars; `<= 20K` ctx (`cellgemma`) → `6,500` chars; unknown → `24,000` chars.
- **Zero-Truncation Core:** Always render 100% of `claimPool.clusters`, `claimPool.unsharedEvidence` (Hidden-Profile preservation), `claimPool.faultLines`, `evidenceSources`, `uncertainties`, `filesModified`/`filesRead`, `harbor`, and `verdict`.
- **Salient-Span Compression:** Include active artifact bodies verbatim whenever total length fits `remainingBudgetChars`; otherwise allocate proportionally by epistemic weight and retain paragraphs containing `evidenceSources`, `unsharedEvidence`, or `faultLines` before compressing redundant filler (`extractSalientExcerpts` — never blind 70/30 head/tail slicing).
- **Verifier Budget:** Give `verifyArtifact` at least `Math.min(content.length, Math.floor(totalBudgetChars * 0.65))` chars (up to `16,000` chars on `>= 64K` models) + full `atomicClaims` and `evidenceSources`.

#### M2-4. Correlation-Discounted Log-Odds Pooling & Hidden-Profile Registry (`calibration.ts`, `engine.ts`)
Add `poolBlackboardClaims(params)` exported via `orchestrator/index.ts`:
- **Claim Clustering & Hidden-Profile Detection:** Cluster normalized `atomicClaims` + `keyFindings` (Jaccard / entity-locator overlap `>= 0.42`) into `ClaimClusterSummary[]`. Mark propositions or `EvidenceSourceRef`s present in only 1 active primary artifact as `UnsharedEvidenceItem[]` (`Stasser & Titus 1985`; `Lu et al. 2012`).
- **Correlation-Discounted Log-Odds Weighting (`Ladha 1992`; `Satopää et al. 2016`; `Dawid & Skene 1979`):** Compute base log-odds reliability from `computeCompetencePosterior` + Harbor/tool grounding. For $m \ge 1$ endorsements sharing a `correlationGroup` without disjoint `evidenceSources`, discount the $m$-th endorsement by $(1 - \rho_g)^{m-1}$ ($\rho_{\text{same-model}} = 0.80$, $\rho_{\text{same-family}} = 0.55$, $\rho_{\text{disjoint}} = 0.0$). Preserve full reliability (`unshared-grounded`) for tool/Harbor-backed unshared findings (`Prelec et al. 2017` bounded by `Witkowski & Parkes 2012`).
- **Fault-Line Detection:** Emit `FaultLineRecord` when active artifacts conflict on the same topic/entity, when verification returns `issues-found` or `contradicted`, or when competing hypotheses differ by `< 0.15` pooled confidence.

#### M2-5. Selective Cross-Family Verification, `issues-found` Actionability & Cross-Inhibitory Stopping (`engine.ts`, `calibration.ts`)
1. **Close `adaptive` + `auto` Cold-Start Bypass (`engine.ts:2941–2975`, `calibration.ts:152–237`):** Under `verificationPolicy === "auto"` with `blueprint.capabilities.hasCrossFamilyVerification === true`, compute `claimPool = poolBlackboardClaims(...)` and invoke `evaluateVerificationVoC` for primary artifacts unless `posterior.effectiveSamples >= MIN_CALIBRATED_EPISODES && posterior.conservativePassBound >= 0.88 && claimPool.faultLines.length === 0 && claimPool.unsharedEvidence.length === 0`. Pass `unobservedCertainty` (`a.certainty == null`) and `hasOpenFaultLines` into `evaluateVerificationVoC`, capping uncalibrated `pValid <= 0.65` so `netVoC > 0` triggers cross-family audit.
2. **Fix Wave-2 Planning Fallback (`engine.ts:2730`):** When Wave-2 Lead planning fails/times out under `adaptive` + `auto` with unverified primary artifacts and cross-family verification capability, invoke `buildAutoVerificationDecision` before falling back to partial synthesis.
3. **Act on `issues-found` (`engine.ts:842–974, 3008–3016`):** Set `includeIssuesFound: config.verificationPolicy !== "off"` whenever unresolved verification cites concrete counterexamples/issues or `claimPool.faultLines` has open items; schedule repairs/arbitrations across distinct unresolved targets up to `maxDispatches`.
4. **Targeted Fault-Line Arbitration & Cross-Inhibitory Stopping:** Trigger `debate` strictly on open high-severity `faultLines` or `contradicted` verdicts with blinded `Candidate A` vs `Candidate B` packets. Add `CrossInhibitoryStoppingGuard` extending `LyapunovProgressGuard` to halt waves early (`ready-to-synthesize`) once open fault lines reach `0` and marginal novelty drops below `0.12` (or two consecutive waves add zero new `evidenceSources` / polarity flips).
5. **Wave-1 Full Participation:** Prefer scheduling all selected non-upscaler executors in Wave 1 (`buildFallbackWave1Dispatches` + `buildOrchestratorWavePrompt`) rather than late disconnected `enforceSelectedParticipation` appends.

#### M2-6. Problem-Space Synthesis, Extractive Fallback & Coherence Gate (`prompts.ts`, `engine.ts`)
1. **Problem-Space Synthesis (`buildSynthesisPrompt`):** Organize synthesis inputs into `CANONICAL CLAIM & EVIDENCE LEDGER`, `PRIVATELY HELD / UNSHARED EVIDENCE TO INTEGRATE`, `RESOLVED & OPEN FAULT LINES`, and `ADAPTIVE LOSSLESS BLACKBOARD CONTEXT`. Prohibit per-agent/per-wave recap sections and demote `Ensemble Synergy Summary` to an optional compact provenance footer.
2. **Unshared-Recall Guard on `canBypassLeadSynthesis` (`engine.ts:5279–5282`):** In `peer-handoff`, do not bypass Lead synthesis if `stage1` contains non-falsified `unsharedEvidence` absent from `stage2`.
3. **Non-Concatenating Extractive Fallback (`engine.ts:1265–1281`):** Replace `### A1 · CALLSIGN` concatenation with `buildExtractiveProblemSpaceFallback` built from `claimPool.clusters`, `claimPool.unsharedEvidence`, `claimPool.faultLines`, `evidenceSources`, `filesModified`, and `mediaMarkdown`.
4. **Post-Synthesis Coherence Gate (`evaluateSynthesisCoherence`):** Check `finalSynthesis` for (a) callsign-section concatenation (`fragmentationRiskScore >= 0.45`), (b) unshared-evidence recall (`unsharedEvidenceRecall`), and (c) high-severity fault-line coverage. Run at most 1 bounded repair pass if `!passed && !budgetLedger.exceeded && !signal.aborted`, persisting `view.claimPool` and `view.synthesisCoherence`.

### 4.3 M3, UI, Hygiene & M2 Verification Criteria (`[Design Specification]` & `[Conditional Prediction]`)

- **Compatibility:** Optional DTO additions on `OrchestratorArtifact` / `OrchestratorRunView` and `packages/ui/src/types.ts` preserve compatibility with `MultiProviderOrchestratorRunner`, `ServerPlacementCoordinator`, `BoundedFleetPoller`, and all 7 historical DB rows.
- **Hygiene:** All M2 edits MUST pass `source-hygiene.test.mjs`, `provider-agnostic-hygiene.test.mjs`, and `npm run attribution:check`.
- **M2 Verification Acceptance Criteria (`[Conditional Prediction]`):** Running `scripts/orchestrator-baseline-trace.mjs --json` post-M2 is expected to flip all 5 baseline probes: `h1.middleEvidenceRecallPct === 100` (from `0%`), `h2.cellgemmaCase.atomicClaimsCount > 0` & `uncertaintyLeakCount === 0`, `h3.coldStartBypass.verificationWavesFired >= 1` & `issuesFoundIgnored.refinementWavesFired >= 1`, `h4.fallbackUsesRawConcat === false`, and `h5.verificationWavesFired >= 1`.
