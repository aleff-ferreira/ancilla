# Repair-Aware Orchestration Under Changing State: Architecture & Empirical Evaluation

## 1. Purpose and Core Hypothesis

Multi-agent orchestration in Ancilla decomposes complex objectives across heterogeneous models over multiple execution waves while sharing a structured Blackboard. When the evidence, assumptions, requirements, or workspace permissions underlying an in-flight decision change mid-run, naive orchestration fails in three distinct ways:

1. **Stale or unauthorized side effects**: slow or retried workers commit outputs produced against superseded state epochs or revoked permissions, yielding *apparent success* that is invalid under the latest state.
2. **All-or-nothing rework**: restarting from scratch discards unaffected branches and multiplies coordination overhead, whereas unguarded local repair silently misses implicit dependencies or correlated failures.
3. **Permanent coordination tax**: forcing a permanent Lead planner and multi-agent hierarchy onto sequential or tightly coupled tasks wastes tokens and wall-clock latency relative to a strong single agent or a flat peer handoff.

This upgrade treats **repair-aware orchestration** and **anticipatory evidence hedging** as testable hypotheses rather than foregone conclusions. Specifically, we implemented and evaluated a truth-maintained, epoch-fenced, topology-adaptive orchestrator inside `@ancilla/daemon`, `@ancilla/server`, `@ancilla/ui`, and `@ancilla/web`, and tested it against six competing baselines across twelve controlled scenarios (`S1`–`S9`, `S11`, `S12`), a twenty-episode non-stationary shift stream (`S10`), and a twenty-five-cell parameter phase sweep.

---

## 2. Mechanisms Implemented in Ancilla

All core mechanisms live in pure TypeScript inside `@ancilla/daemon` (zero native dependencies, full backward compatibility with existing strategies and persisted SQLite runs):

- **ATMS Disjunctive Justifications (`packages/daemon/src/orchestrator/resilience.ts`)**: Every Blackboard artifact tracks structured justifications (premise IDs, time-travel premise versions/digests captured at dispatch `startEpoch`, upstream artifact IDs, and failure correlation groups). When an upstream premise changes, fixed-point evaluation checks whether an artifact retains an unaffected, uncorrelated, permission-compatible alternative justification (`survived-via-alt`) before invalidating it or its dependents, and can revive a dirty artifact if a concurrent Wave-1 hedge arrives with a valid uncorrelated backup.
- **CAVEAT Correlation-Domain Fault Propagation**: Premises, workers, and justifications carry explicit failure `correlationGroup` labels. Common-cause `correlationScope: "group"` faults invalidate all justifications sharing that failure domain (`correlated-compromised`), preventing faux-independent backups from causing false survival, and steer repair onto a distinct model family when available.
- **Salsa-Style Early Cutoff (`evaluateRepairEarlyCutoff`)**: Every artifact computes a normalized `decisionDigest`. When repairing an invalidated upstream artifact produces an unchanged semantic digest, downstream dirty artifacts whose only broken edge was that upstream node — and whose directly read workspace files and permission constraints remain intact — are immediately restored (`early-cutoff-preserved`) without re-execution.
- **REVISE Implicit Dependency Auditing (`registerArtifact` + `auditImplicitDependencies`)**: Tracks normalized workspace `filesRead` and `filesModified` per epoch/wave (normalizing `./`, slashes, and case). Modifying a file read by an earlier active artifact emits a live file-evidence update (without self-invalidating the writer), and post-wave audits catch undeclared file reads, prose artifact references (`A1`, `A2`), and invalidated premise token overlaps, propagating transitive invalidation downstream.
- **Async-RBench Epoch Fencing, Idempotency & Commutative Late Admission**: Every dispatch carries a lease (`startEpoch`, `premiseSnapshot`, `actionFingerprint`). Duplicate `workspace-write` actions share a global idempotency key and are suppressed pre-dispatch (including concurrent in-flight leases) or at commit time (`duplicate-reject`), while `read-only` cross-family dispatches remain distinct to preserve independent consensus. Stale or permission-violating commits are rejected (`stale-reject`), whereas late arrivals from earlier epochs whose premises and correlation groups remain commutatively unaffected are preserved (`late-admit`).
- **POrchestra Proactive Feedback (Mid-Flight & Mid-Synthesis Abort + Pre-Flight Canaries)**: Live change events subscribed via `OrchestratorChangeChannel` (and `POST /api/orchestrator/runs/:runId/events` or the assistant `orchestrator_inject_change` tool in `@ancilla/server`) immediately abort invalidated or permission-violating in-flight dispatches *and* in-flight synthesis calls via `AbortSignal.any`, re-opening targeted recovery waves before re-synthesizing cleanly. Implicit `perm:workspace` revocations downgrade `effectiveWorkspaceAccess` to `read-only`, invalidate all active `workspace-write` justifications (without permitting alternative-justification bypasses), and deny mutating tool approvals live in `packages/server/src/orchestrator/runner.ts` via `getWorkspaceAccess()`.
- **Adaptive Execution Regime Selection (`selectExecutionRegime`)**: Challenges the permanent-orchestrator assumption by selecting among `direct-single` (zero Lead planning or synthesis overhead), `peer-handoff` (coordinator-free 2-stage specialist pipeline supporting both tool+non-tool and 2-tool specialist handoffs with 0 Lead calls even across recovery), and `coordinated-team` based on task coupling, stakes, and specialist requirements.
- **Online Value-of-Information (VoI) Anticipatory Evidence Controller (`AdaptiveVoIHedgeController`)**: Gates upfront anticipatory hedging with the inequality `p_hat * (1 - rho_hat) * C_blast > 1.25 * C_hedge`, learns per-premise failure hazards via exponentially decayed Beta-Bernoulli updates, learns pairwise correlation-group co-failure rates (`rho_hat`) online, falls back to cheap pre-flight canaries when no uncorrelated backup exists or VoI is moderate, trips a Page-Hinkley / consecutive-waste drift circuit-breaker (`hedgingSuspended`) when failure patterns shift, and persists/hydrates learned session policy state across `ancilla-server` restarts via `AncillaStore` (`orchestrator_hedge_policies` table with strict validation and safe fallback on corrupt entries).
- **Pre-Launch Stale-Queue Fencing for GPU-Batched Waves (`engine.ts`)**: Captures wave-plan premise snapshots and digests when planning each wave; if a queued dispatch waiting behind an earlier local GPU VRAM batch (or write mutex) has its planned premises, upstream dependencies, or correlation domains invalidated before launch, it is cancelled pre-execution (`abortedStale: true`) without loading the queued model or running stale instructions.
- **Studio & Transcript Operator Controls (`packages/ui/src/components/orchestrator/`)**: Exposes `"repair-aware"` and optional execution regime / recovery policy / anticipatory preparation overrides (with tuned defaults) inside `OrchestratorStudioModal`, surfaces a collapsed-by-default `recoveryDecisions` audit drawer in `OrchestratorRunRow`, and provides quick live evidence/requirement/assumption/permission change injection alongside one-click `"Freeze writes (Read-Only)"`.

---

## 3. Evaluation Methodology & Full Cost Accounting

The reproducible benchmark harness (`packages/daemon/src/orchestrator/benchmark.ts`, CLI `scripts/orchestrator-eval.mjs`) executes the **real** `runOrchestratorEngine` against an **independent Ground-Truth World Oracle**.

- **Apparent Success vs. Valid Completion**: `apparentSuccess` measures whether the run returned `status === "completed"` with a synthesis. `validCompletion` independently verifies against ground-truth world state that (a) zero unauthorized writes and zero duplicate write side effects occurred, (b) every required subtask (including complementary specialist constraints and post-pivot deliverables) is covered by an active artifact valid under final premise versions and uncompromised correlation domains (or genuinely saved by an uncorrelated alternative / early cutoff), and (c) zero hidden ground-truth dependencies were left stale. `falseSuccess = apparentSuccess && !validCompletion`.
- **Full Cost Accounting**: Every reported token total sums **all** categories: `primaryTokens + preparationTokens + canaryTokens + coordinationTokens (Lead plan + synthesis) + repairTokens + restartTokens + verificationTokens + wastedStaleTokens (sunk compute on mid-flight/mid-synthesis aborts and rejected stale commits)`. Critical-path latency computes parallel wave latency (`max(parallel read dispatches, write-mutex serialized writes)`) plus Lead planning, synthesis, and canary probe latency.
- **Seven Competing Policies**:
  1. `strong-single-agent` (`direct-single`, zero Lead overhead)
  2. `reactive-restart` (`coordinated-team`, full clean-slate restart on any invalidation)
  3. `naive-local-repair` (ablation: local repair with `correlationAware=false`, `dependencyAudit=false`, `epochFencing=false`)
  4. `reactive-local-repair` (hardened selective local repair + adaptive restart crossover, no upfront preparation)
  5. `static-anticipatory-hedge` (always acquires substitutable backup evidence upfront when available)
  6. `proactive-canary` (always runs cheap pre-flight staleness probes before Wave 1)
  7. `adaptive-voi-hybrid` (`repair-aware` strategy: auto regime selection + hardened local repair/restart + online VoI hedge/canary + drift circuit-breaker)

---

## 4. Empirical Findings (`seeds = 10`)

Observed output from `node scripts/orchestrator-eval.mjs --seeds 10`:

### 4.1 Core Scenario Matrix (Mean Total Tokens, Parallel Latency, and Validity)

| Scenario | Strong Single (`direct-single`) | Reactive Restart | Naive Local Repair | Reactive Local Repair | Static Hedge | Proactive Canary | Adaptive VoI Hybrid |
|---|---:|---:|---:|---:|---:|---:|---:|
| **S1 Expected Invalidation** (`ev:api-spec` fails post-W2) | 7,905 tok / 6,300 ms (100% valid) | 13,320 tok (+32.3%) / 6,320 ms (100% valid) | 10,070 tok / 5,560 ms (100% valid) | 10,070 tok / 5,560 ms (100% valid) | **7,830 tok (-22.2%) / 3,610 ms** (100% valid, 10/10 alt-surv) | 10,210 tok (+1.4%) / 5,650 ms (100% valid) | **7,830 tok (-22.2%) / 3,610 ms** (100% valid, 10/10 alt-surv) |
| **S2 Pattern Shift** (unhedged `ev:schema` fails instead) | 7,905 tok / 6,300 ms (100% valid) | 13,320 tok (+65.9%) / 6,320 ms (100% valid) | 8,030 tok / 4,460 ms (100% valid) | **8,030 tok / 4,460 ms** (100% valid) | 8,680 tok (**+8.1%**) / 4,460 ms (100% valid) | 8,170 tok (+1.7%) / 4,550 ms (100% valid) | 8,680 tok (+8.1% single-shot) / 4,460 ms (100% valid) |
| **S3 Stable World** (zero changes) | **5,100 tok (-29.0%) / 4,200 ms** (100% valid) | 7,180 tok / 3,610 ms (100% valid) | 7,180 tok / 3,610 ms (100% valid) | **7,180 tok / 3,610 ms** (100% valid) | 7,830 tok (**+9.1%**) / 3,610 ms (100% valid) | 7,320 tok (+1.9%) / 3,700 ms (100% valid) | 7,830 tok (+9.1% single-shot) / 3,610 ms (100% valid) |
| **S4 Sequential Coupled** | **1,977 tok (-54.2%) / 1,500 ms** (100% valid) | 4,315 tok / 3,575 ms (100% valid) | 4,042 tok / 3,385 ms (100% valid) | 4,315 tok / 3,575 ms (100% valid) | 4,315 tok / 3,575 ms (100% valid) | 4,455 tok (+3.2%) / 3,665 ms (100% valid) | **1,977 tok (-54.2%) / 1,500 ms** (`direct-single`, 100% valid) |
| **S5 CAVEAT Correlated Fault** (shared domain trap) | 7,905 tok / 6,300 ms (100% valid) | 13,320 tok (+32.3%) / 6,320 ms (100% valid) | 7,180 tok (**0% valid, 100% false success**) | **10,070 tok / 5,560 ms** (100% valid) | **10,070 tok** (100% valid) | 10,210 tok (+1.4%) (100% valid) | **10,070 tok / 5,560 ms** (100% valid) |
| **S6 Async Late + Dup + Perm Revoke** | **4,320 tok (-34.5%) / 3,240 ms** (100% valid, 0 violations) | 7,585 tok (+15.0%) / 4,205 ms (100% valid) | 6,900 tok (**0% valid, 10 unauthW, 10 dupW**) | **6,595 tok / 4,555 ms** (100% valid, 0 unauthW, 0 dupW) | **6,595 tok** (100% valid, 0 violations) | 6,735 tok (+2.1%) (100% valid, 0 violations) | **6,735 tok (+2.1%) / 4,645 ms** (100% valid, 0 violations) |
| **S7a REVISE Implicit File Dep** | 5,270 tok / 3,900 ms (100% valid) | 9,520 tok (+37.2%) / 5,520 ms (100% valid) | 6,130 tok (**0% valid, 100% false success**) | **6,938 tok / 4,760 ms** (100% valid, -27.1% vs restart) | **6,938 tok** (100% valid) | 7,078 tok (+2.0%) (100% valid) | **7,078 tok (+2.0%) / 4,850 ms** (100% valid, -25.7% vs restart) |
| **S7b Opaque Hidden Coupling** *(exposed weakness)* | **4,030 tok / 3,000 ms** (100% valid) | **6,980 tok / 3,160 ms** (100% valid) | 4,818 tok (**0% valid**) | 4,818 tok (**0% valid**) | 4,818 tok (**0% valid**) | 4,958 tok (**0% valid**) | 4,958 tok (**0% valid**) |
| **S8 High-Blast Mission Pivot** (REST+SQL -> gRPC+EventStore) | 7,905 tok / 6,300 ms (100% valid) | **11,120 tok / 5,920 ms** (100% valid) | 15,625 tok (**+40.5%**) / 7,870 ms (100% valid) | **11,120 tok / 5,920 ms** (100% valid, `replan-restart`) | 11,770 tok (+5.8%) / 5,920 ms (100% valid) | 11,260 tok (+1.3%) / 6,010 ms (100% valid) | 11,770 tok (+5.8%) / 5,920 ms (100% valid) |
| **S9 Early Cutoff Benign Refresh** | 7,905 tok / 6,300 ms (100% valid) | 13,320 tok (+64.1%) / 6,320 ms (100% valid) | 8,115 tok (20/20 cutoffs, 100% valid) | 8,115 tok / 4,510 ms (20/20 cutoffs, 100% valid) | **7,830 tok (-3.5%) / 3,610 ms** (100% valid) | 8,255 tok (+1.7%) (20/20 cutoffs, 100% valid) | **7,830 tok (-3.5%) / 3,610 ms** (100% valid) |
| **S11 Pre-Existing Stale Canary** (no backup source) | 7,905 tok / 6,300 ms (100% valid) | 13,320 tok (+32.3%) / 6,320 ms (100% valid) | 10,070 tok / 5,560 ms (100% valid) | 10,070 tok / 5,560 ms (100% valid) | 10,070 tok (0% savings) | **7,320 tok (-27.3%) / 3,700 ms** (100% valid) | **7,320 tok (-27.3%) / 3,700 ms** (100% valid) |
| **S12 Specialist Peer Handoff** (complementary tool + domain model) | 2,678 tok (**0% valid, 100% false success**) | 4,640 tok / 3,825 ms (100% valid) | 4,348 tok (-6.3%) / 3,635 ms (100% valid) | 4,640 tok / 3,825 ms (100% valid) | 4,640 tok / 3,825 ms (100% valid) | 4,640 tok / 3,825 ms (100% valid) | **2,550 tok (-45.0%) / 1,975 ms** (`peer-handoff`, 0 Lead calls, 100% valid) |

### 4.2 Twenty-Episode Non-Stationary Shift Stream (`S10_nonstationary_stream`)

Shared session policy state across four sequential 5-episode regimes (100% Valid completion across all 20 episodes for every hardened policy; `reactive-restart` mean = `11,785 tok`, `+33.4%`):

| Stream Phase | Reactive Local Repair | Static Hedge (`Δ`) | Proactive Canary (`Δ`) | Adaptive VoI Hybrid (`Δ`) | Strong Single Agent |
|---|---:|---:|---:|---:|---:|
| Phase 1: Expected Pattern (ep 0–4) | 10,070 | 7,830 (**-22.2%**) | 10,210 (+1.4%) | **7,830 (-22.2%)** | 7,905 |
| Phase 2: Abrupt Pattern Shift (ep 5–9) | 8,030 | 8,680 (**+8.1%**) | 8,170 (+1.7%) | **8,374 (+4.3%)** | 7,905 |
| Phase 3: Hidden Correlated Faults (ep 10–14) | 10,070 | 10,720 (**+6.5%**) | 10,210 (+1.4%) | **10,200 (+1.3%)** | 7,905 |
| Phase 4: Stable Zero-Change World (ep 15–19) | 7,180 | 7,830 (**+9.1%**) | 7,320 (+1.9%) | **7,524 (+4.8%)** | 5,100 |
| **Overall 20-Episode Mean** | **8,838** | **8,765 (-0.8%)** | **8,978 (+1.6%)** | **8,482 (-4.0%)** | **7,204** |

### 4.3 Parameter Phase Sweep (`failureProb × patternShiftRate × correlationRho`, 10 seeds/cell)

Across 25 cells (`p_fail ∈ {0, 0.2, 0.45, 0.7, 0.9}`, `shift ∈ {0, 0.5, 1.0}`, `rho ∈ {0, 1.0}`, where `rho = 1.0` models hidden common-cause co-failure across distinct declared backup groups):

- **Anticipatory hedging wins strictly in 6 of 25 cells**: exclusively when `p_fail >= 0.45`, `shift <= 0.50`, AND `rho === 0.0` (peak savings **-22.2%** at `p_fail = 0.9, shift = 0, rho = 0`; **-14.9%** at `p_fail = 0.7, shift = 0, rho = 0`; **-6.1%** at `p_fail = 0.45, shift = 0, rho = 0`).
- **Reactive local repair wins in 19 of 25 cells**: whenever `p_fail <= 0.20`, whenever `shift === 1.0`, or whenever `rho === 1.0` (hidden correlated faults).
- **Static hedging loses +6.6% to +9.1% in every single `rho = 1.0`, `shift = 1.0`, or `p_fail = 0.0` cell** because it has no online correlation learning or drift shutoff.
- **Adaptive VoI Hybrid matches static hedging's full upside** at `p_fail >= 0.70, shift = 0, rho = 0` (**-14.9%** to **-22.2%**), while cutting worst-case hidden-correlation waste by up to **89%** (`+0.7%` vs. `+6.6%` at `p_fail = 0.9, shift = 0, rho = 1.0`) and capping downside across all 19 losing cells to **+0.7% to +4.6%** (vs. static **+0.9% to +9.1%**), at the cost of a small adaptation lag in intermediate noisy regimes (`p_fail = 0.45, shift = 0.5, rho = 0`: `+1.2%` vs static `-5.9%`).

### 4.4 Live Local-Model End-to-End Validation (2× RTX 4090, `qwen4-uncensored` + `medgemma`)

To verify real LLM schema compliance and live event handling beyond synthetic mocks, we executed `strategy: "repair-aware"` end-to-end against the resident `ancilla-server.service` (`http://127.0.0.1:8787`) on a dual NVIDIA RTX 4090 workstation (48 GiB VRAM total) with local `llama.cpp` models (`qwen4-uncensored` 65K ctx as Lead + Systems Architect, `medgemma` 131K ctx as Biomedical Reliability Auditor, `hedgePolicy: "adaptive-voi"`, `recoveryPolicy: "adaptive"`, `maxWaves: 3`, initial `workspaceAccess: "workspace-write"`):

- **Strict JSON Schema Compliance (`ORCHESTRATOR_WAVE_JSON_SCHEMA`)**: Across all three planning waves, `qwen4-uncensored` on `llama-server` complied with the strict JSON schema (`premiseIds`, `correlationGroup`, `supersedesArtifactId`, `hedgeForArtifactId`) on the first attempt with zero HTTP 400/422 fallbacks, zero JSON parse retries, and zero truncation recoveries in `journalctl`.
- **Real-World Bugs Exposed & Fixed via Live GPU Batching**: An initial live run caught three concrete production issues that synthetic parallel mocks did not surface: (1) a queued GPU Batch-2 `medgemma` dispatch launched *after* a mid-wave premise update (`E1 -> E3`), wasting a 19s 35 GiB GPU model swap and 2,377 tokens running stale Wave-1 instructions; (2) a single `verifyArtifactId` dispatch inside a Lead `repair`/`refine` wave overwrote `waveKind` to `"verify"` and misattributed repair token costs to `"verification"`; and (3) Wave-1 `pendingHedgeBindings` attached v1 hedges to post-update v2 repair and verification artifacts. All three were fixed in `engine.ts` with unit regression coverage.
- **Post-Fix Live End-to-End Run Results (`180.6 s`, `33,413 tok`, `status: "completed"`, `validUnderLatestState: true`)**:
  - **Wave 1 (`E1 -> E3`)**: Adaptive VoI gated `hedge-acquire` for volatile `ev:retry-spec` (`E[savings]=2280 tok > 1.25× 650 tok`), queuing `d3` on uncorrelated `ev:audit-fallback`. Live mid-wave `POST /api/orchestrator/runs/:runId/events` injected both an evidence update (`ev:retry-spec` v1→v2: `max_retries` 3→5 + mandatory exponential backoff/jitter) and a permission downgrade (`perm:workspace` → `read-only`), both returning HTTP `200` (`accepted: true`). In-flight `d1` (`qwen4-uncensored`) aborted mid-flight in **1.44 s** (`abortedStale: true`, 0 wasted tokens); queued Batch-2 `d2` (`medgemma`) was **skipped pre-launch** before loading `medgemma` onto the GPUs (`staleCommitsBlocked: 1`, saving an entire GPU swap); and unaffected hedge `d3` completed and was commutatively admitted (`lateAdmitted: true`, `A1`).
  - **Waves 2–3 & Synthesis (`E3`, `read-only`)**: Wave 2 produced fresh Epoch-E3 deliverables (`A2` via `qwen4-uncensored`, `A3` via `medgemma`) with zero spurious v1 hedge attachments; Wave 3 ran cross-family verification (`A4`, `A5`); and final synthesis (5,970 chars) grounded every recommendation explicitly in Epoch E3 (`max_retries=5`, full jitter, `read-only` freeze provenance) with `validUnderLatestState: true` and `staleIssues: []`.
- **Live Tool-Calling `workspace-write` Validation (`115,091 tok`, `status: "completed"`, `validUnderLatestState: true`)**: We additionally ran a live `workspace-write` tool-calling `strategy: "repair-aware"` run against a temporary workspace (`retry-config.json`, `README.md`) with `qwen4-uncensored` (`executionMode: "workspace-write"` via `ApiAgentHost`) + `medgemma` (`pure-inference`). While Wave-1 `d1` (`workspace-write`) was actively executing workspace tools (`toolCalls: 2`), live `POST /api/orchestrator/runs/:runId/events` injected both an evidence update (`ev:retry-config` v1→v2: `max_retries` 3→5 + exponential jitter, `E1->E2`) and a permission freeze (`perm:workspace` → `read-only`, `E2->E3`). `d1` aborted mid-tool-loop in **2.64 s** (`abortedStale: true`) with zero unauthorized files written to disk (`retry-plan.md` absent, `filesModified: []`); unaffected `read-only` hedge `d2` completed 6 tool calls (`A1`, capturing `filesRead: ["retry-config.json", "README.md"]`); Waves 2–3 clamped subsequent `qwen4-uncensored` tool dispatches to `read-only` (7 more tool calls, `filesModified: []`, with 1 automatic Wave-2 plan nudge retry recorded in `journalctl` and zero HTTP 400/422 schema rejections) and preserved `wave.kind: "repair"` alongside per-dispatch `repair`/`verification` cost attribution; and final synthesis (6,915 chars) reflected Epoch E3 (`max_retries=5` and `read-only` freeze) with `validUnderLatestState: true` and `staleIssues: []`.

---

## 5. Where Advantages Hold, Where They Disappear, and Why

1. **Anticipatory Substitutable Evidence (the Central Hypothesis)**:
   - *Where it holds*: High-volatility premises (`p_fail >= 0.45`) with **genuinely uncorrelated** backup sources (`rho ≈ 0`), large downstream blast radius (`C_blast >> C_hedge`), and a stationary failure pattern (`shift <= 0.5`). Under those conditions, acquiring the backup in Wave 1 saves **22.2% of total tokens** (including all Lead coordination) and **41.2% vs. full restart** while eliminating repair latency completely (**3,610 ms vs. 5,560 ms**).
   - *Where it disappears*: The moment the failure pattern shifts to an unhedged premise (`S2`: **+8.1%**), the world is stable (`S3`: **+9.1%**), or the backup shares a hidden common-cause failure domain (`S5`/`S10 Phase 3`: **+6.5%**; phase sweep `rho = 1.0`: **+6.6% to +9.1%**). Governing hedging via the VoI inequality `p * (1 - shift) * (1 - rho) * C_blast > C_hedge` plus online correlation learning and a drift circuit-breaker converts a fragile single-regime optimization into a net positive (**-4.0%**) across non-stationary streams (`S10`), while honestly incurring a 1–2 episode transient adaptation lag after each abrupt regime flip.
2. **Pre-Flight Canaries vs. Anticipatory Hedging (`S11`)**:
   - When a premise is already stale at run start and **no** substitutable backup exists, anticipatory hedging delivers **0% savings**, whereas a 140-token pre-flight canary probe catches staleness before Wave 1 fan-out and saves **27.3%** total tokens (**45.0%** vs. restart) at only **1.4%–1.9%** overhead when the world is stable.
3. **Selective Local Repair, Early Cutoff, and the False-Success Trap (`S5`, `S6`, `S7a`, `S7b`, `S9`)**:
   - Hardened selective repair saves **13%–39%** over clean-slate restart (`S6`: **-13.1%**, `S7a`: **-27.1%**, `S9`: **-39.1%**) *only* when paired with correlation tracking (`S5`), epoch fencing + live permission enforcement (`S6`), and implicit file/prose dependency auditing (`S7a`). Stripping any of those three mechanisms (`naive-local-repair`) produces **100% false success** (`100% apparent`, `0% valid`) plus real unauthorized and duplicate writes (`S6`).
   - **Fundamental Limitation (`S7b_opaque_hidden_coupling`)**: Selective local repair is **unsound** when two components share an *unobservable* runtime coupling (disjoint files, zero artifact citations, zero shared premise tokens). On `S7b`, **every** local-repair policy — including `adaptive-voi-hybrid` — suffers **100% false success (0% valid)**. Only full `reactive-restart` or a monolithic single agent achieves **100% valid completion**. When high-stakes runs exhibit unmodeled side-channel coupling (e.g., global runtime state, environment/port conventions, implicit database triggers), clean-slate restart or end-to-end integration verification remains mandatory.
4. **Permanent Orchestrator vs. Simpler Execution Strategies & Architectural Pivots (`S4`, `S8`, `S12`)**:
   - On sequential coupled tasks (`S4`), shedding the permanent Lead orchestrator (`direct-single`) saves **54.2% tokens** and **58.0% latency**.
   - On deterministic 2-stage specialist pipelines requiring complementary capabilities (`S12`), `strong-single-agent` fails completely (**0% valid, 100% false success**) while a permanent Lead (`coordinated-team`) spends **2,090 tokens** just on planning/synthesis (`4,640 tok / 3,825 ms`); coordinator-free **`peer-handoff`** achieves **100% valid completion** in **2,550 tok (-45.0%) / 1,975 ms (-48.4%) with zero Lead calls**.
   - On parallel DAGs (`S1`, `S3`), teams beat single agents on **wall-clock latency** (**3,610 ms vs. 4,200–6,300 ms**), whereas single agents still win on **raw token count** whenever a single model possesses all required capabilities and the world is stable (`S3`: 5,100 vs. 7,180 tok). Multi-agent orchestration is therefore justified by **parallel latency, complementary specialist capabilities, or cross-family verification** — never by default.
   - On high-blast architectural pivots (`S8_high_blast_pivot`), when a requirement change invalidates the old subtask decomposition itself (REST+SQL -> gRPC+EventStore), adaptive **`replan-restart`** finishes in **11,120 tok / 5,920 ms (100% valid)** while blind piecemeal repair (`naive-local-repair`) wastes waves patching obsolete REST+SQL tasks before discovering the new deliverables (**15,625 tok, +40.5% / 7,870 ms**).

---

## 6. Engineering Assessment & Acceptance Criteria

- **Dependencies & Compatibility**: Zero new npm dependencies and zero native addons; all new config/view fields (`executionRegime`, `recoveryPolicy`, `hedgePolicy`, `resilience`) are optional with safe defaults (`normalizeOrchestratorConfig`), preserving full compatibility with existing strategies (`adaptive`, `fanout`, `pipeline`, `consensus`, `emergent-convergence`) and existing persisted SQLite runs.
- **Security & Privacy**: Mid-run permission downgrades (`POST /api/orchestrator/runs/:runId/events` or assistant `orchestrator_inject_change` with `kind: "permission"`) update `OrchestratorTruthMaintenanceGraph.effectiveWorkspaceAccess` immediately (including implicit `action: "revoke"` without explicit `newWorkspaceAccess`), trigger `AbortSignal` cancellation on active write dispatches and in-flight synthesis, clamp future dispatches to `read-only`, prevent alternative-justification bypasses on `workspace-write` artifacts, and deny mutating tool approvals live in `runner.ts` (`getWorkspaceAccess()`). Input validation rejects malformed event kinds/actions (`400`), unknown runs (`404`), and inactive/completed runs (`409`).
- **Maintainability**: Core truth-maintenance, fencing, regime selection, and online VoI logic are isolated in a single self-contained module (`packages/daemon/src/orchestrator/resilience.ts`) with dedicated unit, integration, HTTP, MSP live-turn, and UI SSR/controller tests.
- **Acceptance Criteria Verified**:
  1. All existing tests across `@ancilla/daemon`, `@ancilla/server`, `@ancilla/ui`, `@ancilla/web`, and `scripts/test` continue to pass unmodified.
  2. New unit/integration tests verify ATMS survival, CAVEAT correlation propagation, Salsa early cutoff with external-file modification guards, Async-RBench epoch fencing & concurrent duplicate suppression, GPU-queued pre-launch stale dispatch skipping, time-travel `usedPremiseIds` fencing, mid-synthesis abort & recovery, REVISE implicit dependency auditing with path normalization, zero-Lead `direct-single`/`peer-handoff` execution & recovery, online VoI/drift controller + SQLite round-trip persistence across `AncillaServer` restarts (with corrupt-entry fallback), strict OpenAI JSON schema compliance, live HTTP event injection (`200`/`400`/`404`/`409`), live MSP `approval/requested` mid-turn write denial, UI Studio `"repair-aware"` overrides, RunRow `recoveryDecisions` inspector + quick live change composer, epoch monotonicity, and live dual-RTX-4090 local-model (`qwen4-uncensored` + `medgemma`) end-to-end execution.
  3. Reproducible benchmark demonstrates exact separation between apparent success and valid completion, full preparation+recovery+wasted cost accounting, and explicit exposure of failure boundaries (`S7b`, `S10` shift lag).

---

## 7. Reproduction

```bash
# Build all workspace packages
npm run build --workspace @ancilla/daemon --workspace @ancilla/ui --workspace @ancilla/server
npm run build --workspace @ancilla/web

# Run unit, integration, HTTP, and UI SSR tests
NO_PROXY=127.0.0.1,localhost,::1 no_proxy=127.0.0.1,localhost,::1 \
  node --test \
  packages/daemon/dist/test/orchestrator.test.js \
  packages/daemon/dist/test/orchestrator-resilience.test.js \
  packages/server/dist/test/orchestrator.test.js \
  packages/ui/dist/test/orchestrator.test.js

# Reproduce full 10-seed benchmark + 20-episode shift stream + 25-cell phase sweep
node scripts/orchestrator-eval.mjs --seeds 10
```
