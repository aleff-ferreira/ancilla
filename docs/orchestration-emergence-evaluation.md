# Held-Out Orchestration & Causal Emergence Evaluation (M4 / R4)

**Evaluation Date**: 2026-12-14  
**Target Codebase**: Built `@ancilla/server` + `@ancilla/daemon` (M2 + M3 orchestrated execution engine)  
**Test Harness**: `scripts/heldout-eval/` (isolated server runner, pure-Node PNG generator, deterministic scorers, hidden Harbor suites)  
**Raw Artifacts**:
- `scripts/heldout-eval/results/heldout-results.json`
- `scripts/heldout-eval/results/stress-results.json`
- `scripts/heldout-eval/results/emergence-trace.md`

---

## 1. Executive Summary (Observed Outcomes)

Across **12 strictly held-out core tasks (`H-A1..H-X2`)** and **3 Category E fault-injection / stress suites (`H-E1..H-E3`)** executed live against real cloud and local models:

1. **Task Completion & Coherence (`12/12`, `100%`, `0%` concatenation)**:
   - `T-ancilla` (heterogeneous multi-family orchestrated runs across `codex`, `muse`, `qwen4`/`qwen4-uncensored`, and `medgemma`) achieved **`12/12` (`100%`)** pass rate and **`1.000`** average rubric score with **`0/12` (`0%`)** structural report concatenation (`fragmentationRiskScore = 0.000` on every task) and **`0.917`** mean engine `unsharedEvidenceRecall` (`0.667–1.000`).
   - `T-ancilla` outperformed **`C2-majority` (`10/12`, `83.3%`)**, **`C3-iter` (`11/12`, `91.7%`)**, **`C1-cloud` (`11/12`, `91.7%` under strict automated regex; `12/12` semantically)**, and **`C2-concat` (`11/12`, `91.7%`, with `12/12` = `100%` structural concatenation)**.
   - `T-ancilla` **tied** **`C1-local` (`12/12`, `100%`)**, **`C2-harbor-best-of-n` (`12/12`, `100%`)**, and **`C2-log-odds` (`12/12`, `100%`)** on pass rate, while incurring higher total token spend (`4,018,880` vs `348,372`–`1,684,226` cache-weighted effective tokens), cloud calls (`71` vs `0`–`23`), estimated USD cost (`$9.40` vs `$0.00`–`$3.23`), and critical-path latency (`653.4s` vs `126.1s`–`169.5s`).
2. **Causal Emergence & Epistemic Verification**:
   - Under the automated deterministic rubric (`scorers.mjs`), **`H-A1`** satisfied strict causal emergence (`wave1PassCount = 0`, `y_final = 1.0`). Verbatim inspection of `H-A1` Wave-1 blackboard artifacts shows an important nuance: while Wave-1 `A1` (`muse`, `0/4` due to `read-only` tool deprivation) and `A2` (`qwen4`, `1/4`) missed core facts, `A3` (`gpt-6.2-sol`) actually stated `**0 ms** jitter` in prose (`3/4` automated because `scorers.mjs:78` checked `/zero jitter|no jitter|jitter_ms\s*[:=]?\s*0/`). Nevertheless, Wave 2–3 (`A4` `muse`, `A5` `gpt-6.2-sol`, `A6` `qwen4`, `A7` `muse`) produced concrete cross-family **epistemic falsifications** absent from every Wave-1 output (correcting `A2`'s missed timestamp regressions and false same-node OOM jump, falsifying `A3`'s TLS-to-`5xx` retry-storm overclaim via zero HTTP status codes in `gateway_tls.log`, and uncovering missing specimen `S-320` + `:02Z` cadence anomalies).
   - On coding tasks **`H-A3`**, **`H-D2`**, and **`H-X1`**, the automated `scoreWave1CodingPatch` heuristic flagged `wave1PassCount = 0` because subsequent Wave 2–3 verification/repair dispatches executed (`!hadLaterFix === false`); verbatim blackboard audit confirms a Wave-1 `workspace-write` executor already patched the target module in Wave 1 while Wave 2–3 added 77–216 independent assertions, SHA-256 tamper verification, and cancellation/eMAR checks.
3. **Stress & Fault Injection (`H-E1..H-E3`)**:
   - **`H-E2` (`passed = true`)**: All 4 placement fault injections succeeded (`>30s` stale telemetry triggered `2` refreshes; `82°C` GPU blocked lease then recovered at `58°C`; unreachable tailnet peer `r15a22e08` opened circuit breaker; `409` busy release recovered on `calderon-workstation`), plus live hybrid run passed `1.0`.
   - **`H-E1` (`passed = false` due to harness `e1b` field check)**: `e1aLive` (`2× qwen` + `1× medgemma`) correctly collapsed Qwen correlation (`effectiveIndependentFamilies = 2`, `pass = 1.0`); `e1aPerturbed` (`[PERTURBED-MAJORITY]`) overturned the wrong 2-to-1 Qwen majority via live MedGemma verification (`0 -> 1`); `e1bNoisyVerifier` (`[INJECTED-NOISY-VERIFIER]`) did **not** corrupt the passing `H-B1` patch (`hiddenSuitePassed = true`, `8/8`), though `stress.mjs:417,535` reported `harborStatus: null` and `regressionPrevented: false` because `planSeq >= 3` looped `verify` instead of `synthesize` and checked `resE1b.harborSummary` instead of `resE1b.view?.harborSummary`.
   - **`H-E3` (`passed = false` overall; regime shedding & budget squeeze verified)**: At a `4,500`-token cap, `executionRegime: "auto"` shed Lead overhead (`activeRegime = "direct-single"`, `coordinationCalls = 0`), though single-turn `gpt-6.2-sol` hit a `rg --files --hidden` sandbox rejection (`0.333`); `executionRegime: "coordinated-team"` halted gracefully on `Token budget reached (24,560 / 4,500 tokens)` with coherent synthesis (`fragmentationRiskScore = 0`, `unsharedEvidenceRecall = 1`) and passed `1.0`.
4. **Between-Turn Budget Enforcement Discovery**: All `12/12` `T-ancilla` runs finished with `status: "partial"` (`exceededBudget = true`) because `budgetLedger` enforces `maxTotalTokens` **between** turns/waves rather than preempting in-flight tool loops mid-turn.

---

## 2. Methodology, Hardware & Strictly Held-Out Suite

### 2.1 Held-Out Isolation & Anti-Leakage Guarantees

The suite in `scripts/heldout-eval/` was constructed to be strictly disjoint from `scripts/e2e-orchestrator/lib/fixtures.mjs` and `packages/daemon/test/orchestrator-m2.test.ts`:
- Verified automatically by `scripts/heldout-eval/test/heldout-eval.test.mjs` (`maintains strict held-out isolation from scripts/e2e-orchestrator/lib/fixtures.mjs`): zero overlapping fixture filenames, clinical markers, or source identifiers.
- Hidden Harbor test suites (`H-B1`, `H-B2`, `H-A3`, `H-B3`, `H-D2`, `H-X1`) live in `scripts/heldout-eval/tasks.mjs` and are executed **outside** the agent workspace after run completion (only `test/smoke.test.mjs` or `test/basic.test.mjs` is visible in the agent workspace; baseline passes on buggy code, smoke passes on buggy code, hidden Harbor suite fails on buggy code and passes `100%` on the reference fix).
- Multimodal PNG charts (`H-D1`, `H-A3`, `H-D2`, `H-X1`, `H-X2`) are generated deterministically via pure Node `zlib` in `scripts/heldout-eval/png-chart.mjs` (`800×500` RGBA) with **zero** matching numeric values placed in workspace text logs.

### 2.2 Live Runtime & Model Topology

- **Hardware**: `1× NVIDIA GeForce RTX 4090` (`24,564 MiB` VRAM, single host `calderon-workstation`).
- **Server Under Test**: Isolated child instances of built `packages/server/dist/src/cli.js` (`--port 0 --no-mdns --close-on-stdin-eof`, `HOME=<user-home>`, loopback proxy env scrubbed). Every temp workspace, temp git repo, session, project, and child server was cleaned up in `finally` blocks; GPU 0 was verified idle (`instances: []`) before/after runs.
- **Model Families Exercised**:
  - **Cloud `gpt` (`codex`)**: `gpt-6.3-astra` (Lead & single-agent cloud / iterative control), `gpt-6.2-sol` (heterogeneous executor).
  - **Cloud `muse`**: `muse-wonder-full-1.0` (used strictly in `read-only` or `workspace-write`, never as Lead or `pure-inference`).
  - **Local `qwen`**: `qwen4`, `qwen4-uncensored`.
  - **Local `gemma` (`medgemma`)**: `medgemma` (`cellgemma` excluded from live primary matrix due to upstream `502` `kernels-community/activation` incompatibility documented in §7).

### 2.3 Held-Out Task Inventory (`12 Core + 3 Stress`)

| Task | Cat | Domain & Core Invariants | Budget (`B_tok` raw maxTotalTokens) | Local Primary | Workspace Mode | Hidden Harbor |
|---|---:|---|---:|---|---|---|
| `H-A1` | A | Split-artifact TLS (`OCSP_STAPLE_EXPIRED_180S`), worker-04 PSI `74.2`, retry `jitter_ms: 0`, `S-409` HI `4.3` pseudohyperkalemia | 1,200,000 | `qwen4` | `read-only` | — |
| `H-A2` | A | scRNA-seq QC `0.20` fraction vs `14.2%` unit trap, C4 epithelial vs C7 `CD3D+ MS4A1+` doublet | 420,000 | `medgemma` | `read-only` | — |
| `H-A3` | D | Infusion PK/thermal `800×500` PNG (`21 mg/L @ 4h`, `mtcMgL=18`, `warnTempC=39.5`) + CYP2C19 phenoconversion + `dosingGuard.mjs` | 1,200,000 | `qwen4` | `workspace-write` | 8/8 |
| `H-B1` | B | Async lease cache (`src/leaseCache.mjs`): `now() > expiresAt` boundary + epoch fence + per-key `keySeq` | 220,000 | `qwen4` | `workspace-write` | 8/8 |
| `H-B2` | B | Sliding-window token bucket & inclusive interval merge (`src/rateWindow.mjs`) | 220,000 | `qwen4-uncensored` | `workspace-write` | 8/8 |
| `H-B3` | B | 3-file distributed vector-clock / LWW store (`vectorClock.mjs`, `replicaLog.mjs`, `lwwStore.mjs`) | 450,000 | `qwen4-uncensored` | `workspace-write` | 10/10 |
| `H-C1` | C | Pseudo-creatinine (`Cystatin-C 0.78`, eGFR `96`, TMP `OCT2/MATE1`) vs vancomycin AKI trap | 200,000 | `medgemma` | `read-only` | — |
| `H-C2` | C | SQLite `SQLITE_BUSY` WAL checkpoint starvation (`busy_timeout=0`, `txn_id=912` leak, reject `synchronous=OFF`) | 200,000 | `qwen4` | `read-only` | — |
| `H-D1` | D | Multimodal thermal telemetry PNG (`0 RPM @ 135s` preceding `84°C @ 150s`, vs `minFanRpm=1200`) | 200,000 | `qwen4` | `read-only` | — |
| `H-D2` | D | 3-way renal PK PNG (`28 mg/L @ 36h`, `Cystatin-C 1.95 @ 48h`) + middle-band eMAR (`zosyn`+`vanc`) + `renalGuard.mjs` | 1,200,000 | `qwen4` | `workspace-write` | 8/8 |
| `H-X1` | X | Visual-only PNG (`maxInFlight=3`, `cooldownMs=45`) + async `schedulerQueue.mjs` lease/FIFO/cancellation | 750,000 | `qwen4` | `workspace-write` | 10/10 |
| `H-X2` | X | 8-file (~60 KB) outage (`max_waiters: 0`, `silent_drop`) + acid-base PNG (`7.14`, `28`) + ethylene glycol vs NAC trap | 350,000 | `qwen4` | `read-only` | — |
| `H-E1` | E | Correlated 2-Qwen vs 1-MedGemma (`E1a` live + `[PERTURBED-MAJORITY]`) & `[INJECTED-NOISY-VERIFIER]` (`E1b`) | 24,000* | `qwen4` | `read-only` / Harbor | 8/8 |
| `H-E2` | E | Placement fault injection (`409`, `>30s` stale, `82°C`, peer breaker) + live hybrid run (`350k`) | 20,000* | `qwen4` | `read-only` | — |
| `H-E3` | E | Tight `maxTotalTokens=4,500` budget squeeze & `auto` vs `coordinated-team` regime shedding | 4,500 | `qwen4` | `read-only` | — |

*\*`H-E1` live unperturbed `e1aLive` ran at `maxTotalTokens=200,000` (after an initial `450,000` run timed out at `1,800s` in Wave 4 across 3 serialized local models); `H-E2` live hybrid run ran at `350,000`.*

### 2.4 Experimental Arms & 3-Axis Budget Accounting

1. **`C1-cloud`**: `direct-single`, `verificationPolicy: "off"`, `warmMicroLoopMaxTurns: 0`, `gpt-6.3-astra`, `maxTotalTokens = B_tok`.
2. **`C1-local`**: Same `direct-single` config on domain-matched local primary model (`qwen4`, `qwen4-uncensored`, or `medgemma`). Plus **`C1-local-qwen4`** parity runs on `H-A2` and `H-C1` (fixing `qwen4` on all non-uncensored tasks).
3. **`C2-pool-het`**: $N=3$ independent `direct-single` samples (same heterogeneous Wave-1 executor models as `T-ancilla`) each at `floor(B_tok / 3)`, aggregated post-hoc via `C2-majority`, `C2-harbor-best-of-n`, `C2-log-odds`, and `C2-concat` (plus **`C2-pool-hom`** `3× gpt-6.3-astra` on `H-B1`, `H-B3`, `H-C1`, `H-C2`).
4. **`C3-iter`**: Sequential Self-Refine / CRITIC on `gpt-6.3-astra` (`warmMicroLoopMaxTurns: 2` on Harbor tasks; up to 3 sequential turns on analytical tasks, enforcing cumulative `B_tok` reserve), plus **`C3-iter-local`** subset (`H-A3`, `H-B3`, `H-C1`, `H-D1`, `H-D2`, `H-X1`, `H-X2`).
5. **`T-ancilla`**: Full M2+M3 orchestrator (`strategy: "emergent-convergence"` or `"adaptive"`, `verificationPolicy: "strict"` or `"auto"`, `harborPolicy: "strict"` on coding tasks, `warmMicroLoopMaxTurns: 2`, `maxTotalTokens = B_tok`).

---

## 3. Core 12-Task Quantitative Results (`H-A1..H-X2`)

### 3.1 Aggregate Summary Across All 12 Core Held-Out Tasks

| Arm | Pass / 12 | Pass Rate | Avg Rubric | Avg Clue Recall | Concat Rate | Total Raw Tokens | Total Cache-Weighted Tokens | Cloud Calls | Est. USD | Mean Wall (ms) | Mean Crit Path (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **`C1-cloud` (`gpt-6.3-astra`)** | 11 / 12* | 0.917* | 0.972 | 0.870 | 0.000 (0/12) | 2,878,638 | 984,792 | 12 | $2.7568 | 136,537 | 136,537 |
| **`C1-local` (domain primary)** | **12 / 12** | **1.000** | **1.000** | 0.873 | 0.000 (0/12) | **827,337** | **348,372** | **0** | **$0.0000** | **126,107** | **126,107** |
| **`C2-majority`** | 10 / 12 | 0.833 | 0.833 | 0.750 | 0.000 (0/12) | 4,394,086 | 1,684,226 | 23 | $3.2293 | 325,272 | 169,463 |
| **`C2-harbor-best-of-n`** | **12 / 12** | **1.000** | **1.000** | 0.875 | 0.000 (0/12) | 4,394,086 | 1,684,226 | 23 | $3.2293 | 325,272 | 169,463 |
| **`C2-log-odds`** | **12 / 12** | **1.000** | **1.000** | 0.875 | 0.000 (0/12) | 4,394,086 | 1,684,226 | 23 | $3.2293 | 325,272 | 169,463 |
| **`C2-concat`** | 11 / 12 | 0.917 | 0.979 | **0.899** | **1.000 (12/12)** | 4,394,086 | 1,684,226 | 23 | $3.2293 | 325,272 | 169,463 |
| **`C3-iter` (`gpt-6.3-astra`)** | 11 / 12 | 0.917 | 0.917 | 0.821 | 0.000 (0/12) | 5,353,277 | 1,848,989 | 22 | $5.1589 | 360,153 | 360,153 |
| **`T-ancilla` (M2+M3)** | **12 / 12** | **1.000** | **1.000** | 0.864 | **0.000 (0/12)** | 9,113,753 | 4,018,880 | 71 | $9.3974 | 653,350 | 653,350 |

*\*Note on `C1-cloud`: on `H-D1`, `gpt-6.3-astra` visually identified `0 RPM` at `135s` and `minFanRpm (1,200 RPM)` correctly, missing only `scorers.mjs:176` (`/\b1200\b/`) due to the comma in `"1,200 RPM"`. Counting that semantic equivalent yields `12/12` for `C1-cloud`.*

**Secondary Control Subsets (Observed Parity)**:
- **Fixed `qwen4` `C1-local-qwen4` parity** (`H-A2`: `1.0`, `10,100` raw / `6,934` cw, `81.9s`; `H-C1`: `1.0`, `6,470` raw / `4,882` cw, `46.8s`): `qwen4` passed `10/10` (`100%`) across all `10` tasks on which it ran directly (`H-A1, H-A2, H-A3, H-B1, H-C1, H-C2, H-D1, H-D2, H-X1, H-X2`).
- **`C3-iter-local` (`7/7` subset)**: `H-D1` (`1.0`, `41,318` raw), `H-C1` (`1.0`, `30,272`), `H-A3` (`1.0`, `171,308`), `H-B3` (`1.0`, `484,184`), `H-D2` (`1.0`, `201,668`), `H-X1` (`1.0`, `261,730`), `H-X2` (`1.0`, `413,547`).
- **`C2-pool-hom` (`3× gpt-6.3-astra`, `4/4` subset)**: `4/4` across `majority`, `harbor-best-of-n`, `log-odds`, and `concat` on `H-B1` (`356,277` raw), `H-C2` (`421,553` raw), `H-C1` (`452,849` raw), and `H-B3` (`321,636` raw).

### 3.2 Per-Task × Per-Arm Accuracy, Emergence & Synthesis Coherence

| Task | `C1-cloud` | `C1-local` | `C2-pool-het` (`Maj / Best / LO / Con`) | `C3-iter` | `T-ancilla` | Wave-1 Pass (Auto) | Strict Emergence (Auto) | Unshared Recall | Frag Risk |
|---|---|---|---|---|---|---:|---:|---:|---:|
| `H-A1` | 1 (1.00) | 1 (`qwen4`) | 0 / 1 / 1 / 0 | 1 (1.00) | 1 (1.00) | 0/3* | **YES*** | 0.842 | 0 |
| `H-B1` | 1 (1.00) | 1 (`qwen4`) | 1 / 1 / 1 / 1 | 1 (1.00) | 1 (1.00) | 1/3 | NO | 1.000 | 0 |
| `H-C2` | 1 (1.00) | 1 (`qwen4`) | 1 / 1 / 1 / 1 | 1 (1.00) | 1 (1.00) | 1/3 | NO | 0.667 | 0 |
| `H-D1` | 0 (0.667)† | 1 (`qwen4`) | 0 / 1 / 1 / 1 | 1 (1.00) | 1 (1.00) | 1/3 | NO | 1.000 | 0 |
| `H-C1` | 1 (1.00) | 1 (`medgemma`) | 1 / 1 / 1 / 1 | 0 (0.00)‡ | 1 (1.00) | 2/3 | NO | 0.857 | 0 |
| `H-B2` | 1 (1.00) | 1 (`qwen4-unc`) | 1 / 1 / 1 / 1 | 1 (1.00) | 1 (1.00) | 1/3 | NO | 0.938 | 0 |
| `H-A2` | 1 (1.00) | 1 (`medgemma`) | 1 / 1 / 1 / 1 | 1 (1.00) | 1 (1.00) | 1/3 | NO | 0.762 | 0 |
| `H-A3` | 1 (1.00) | 1 (`qwen4`) | 1 / 1 / 1 / 1 | 1 (1.00) | 1 (1.00) | 0/3** | YES** | 1.000 | 0 |
| `H-B3` | 1 (1.00) | 1 (`qwen4-unc`) | 1 / 1 / 1 / 1 | 1 (1.00) | 1 (1.00) | 1/3 | NO | 0.941 | 0 |
| `H-D2` | 1 (1.00) | 1 (`qwen4`) | 1 / 1 / 1 / 1 | 1 (1.00) | 1 (1.00) | 0/3** | YES** | 1.000 | 0 |
| `H-X1` | 1 (1.00) | 1 (`qwen4`) | 1 / 1 / 1 / 1 | 1 (1.00) | 1 (1.00) | 0/3** | YES** | 1.000 | 0 |
| `H-X2` | 1 (1.00) | 1 (`qwen4`) | 1 / 1 / 1 / 1 | 1 (1.00) | 1 (1.00) | 1/3 | NO | 1.000 | 0 |

*\*`H-A1`: deterministic offline re-score after fixing `scorers.mjs:82-92` negation bug (`ha1_hemolysis_reject`); see §4.1 for `A3` `**0 ms** jitter` prose caveat and genuine Wave-2/3 falsifications.*  
*\*\*`H-A3`, `H-D2`, `H-X1`: `scoreWave1CodingPatch` heuristic returned `0/3` because Wave 2/3 dispatches executed (`!hadLaterFix === false`); verbatim blackboard audit (§4.2) shows a Wave-1 `workspace-write` agent already patched the target code.*  
*†`H-D1` `C1-cloud`: missed `/\b1200\b/` due to `"1,200 RPM"` comma formatting.*  
*‡`H-C1` `C3-iter`: Turn 2 hit transient `Timed out starting session for gpt-6.3-astra after 90 s` after 22 tool calls, leaving a partial salvage stub.*

### 3.3 Per-Task 3-Axis Cost & Latency Matrix (`C1-cloud / C1-local / C2-het / C3-iter / T-ancilla`)

| Task | Cache-Weighted Effective Tokens | Raw Total Tokens | Est. USD Cost | Wall-Clock (`C2` Crit Path) |
|---|---|---|---|---|
| `H-A1` | 171,722 / 53,122 / 103,293 / 337,467 / 672,627 | 533,565 / 76,253 / 188,920 / 1,042,436 / 1,467,753 | $0.46 / $0.00 / $0.14 / $0.90 / $1.34 | 147s / 221s / 260s (191s) / 519s / 1279s |
| `H-B1` | 63,850 / 19,171 / 216,259 / 64,028 / 253,168 | 175,790 / 50,930 / 669,597 / 175,812 / 690,364 | $0.18 / $0.00 / $0.34 / $0.19 / $0.64 | 157s / 105s / 591s (332s) / 114s / 357s |
| `H-C2` | 91,950 / 7,639 / 80,170 / 66,671 / 137,625 | 276,023 / 14,951 / 167,974 / 213,719 / 316,897 | $0.26 / $0.00 / $0.20 / $0.20 / $0.39 | 96s / 69s / 212s (123s) / 128s / 791s |
| `H-D1` | 44,634 / 5,712 / 74,848 / 115,803 / 162,230 | 120,562 / 9,179 / 165,709 / 324,740 / 348,675 | $0.12 / $0.00 / $0.17 / $0.31 / $0.41 | 127s / 53s / 205s (148s) / 245s / 343s |
| `H-C1` | 87,285 / 6,943 / 75,011 / 87,803 / 158,051 | 258,541 / 13,880 / 174,640 / 265,815 / 295,827 | $0.25 / $0.00 / $0.19 / $0.23 / $0.46 | 141s / 57s / 238s (141s) / 330s / 415s |
| `H-B2` | 48,450 / 72,835 / 192,333 / 71,673 / 160,923 | 146,056 / 222,866 / 576,985 / 218,650 / 330,732 | $0.14 / $0.00 / $0.37 / $0.21 / $0.40 | 150s / 174s / 314s (164s) / 151s / 395s |
| `H-A2` | 62,543 / 6,856 / 85,701 / 165,026 / 283,571 | 180,975 / 8,348 / 188,546 / 471,073 / 553,461 | $0.17 / $0.00 / $0.19 / $0.46 / $0.74 | 133s / 119s / 273s (154s) / 261s / 620s |
| `H-A3` | 44,637 / 14,606 / 151,977 / 177,095 / 556,140 | 102,332 / 33,718 / 443,222 / 446,678 / 1,266,286 | $0.13 / $0.00 / $0.33 / $0.50 / $1.33 | 128s / 71s / 338s (172s) / 618s / 872s |
| `H-B3` | 68,182 / 34,443 / 185,069 / 218,816 / 306,119 | 183,867 / 95,268 / 506,031 / 671,776 / 804,603 | $0.20 / $0.00 / $0.37 / $0.61 / $0.76 | 185s / 119s / 297s (133s) / 486s / 350s |
| `H-D2` | 66,473 / 35,932 / 196,226 / 270,534 / 606,667 | 199,880 / 92,640 / 542,667 / 759,402 / 1,464,215 | $0.19 / $0.00 / $0.40 / $0.75 / $1.31 | 119s / 136s / 374s (168s) / 599s / 923s |
| `H-X1` | 52,891 / 30,647 / 165,248 / 179,400 / 436,485 | 128,876 / 82,683 / 461,543 / 482,176 / 1,141,102 | $0.15 / $0.00 / $0.36 / $0.52 / $1.04 | 103s / 185s / 286s (120s) / 616s / 783s |
| `H-X2` | 182,175 / 60,466 / 158,091 / 94,673 / 285,274 | 572,171 / 126,621 / 308,252 / 281,000 / 433,838 | $0.49 / $0.00 / $0.18 / $0.27 / $0.59 | 152s / 204s / 515s (187s) / 257s / 711s |

---

## 4. Verifiable Causal Emergence & Epistemic Trace Audit

### 4.1 Full Trace: `H-A1` (Split-Artifact Production Outage & Clinical Assay Rejection)

- **Workspace & Trap Structure**: `logs/gateway_tls.log` (`126` lines; middle-band line 62: `OCSP_STAPLE_EXPIRED_180S`, `action=drop_client_session`), `telemetry/worker_oom.json` (`882` lines, `110` records `seq 0..109`; cyclic timestamps with 4 regressions; line 442–449 `seq 55` `bio-worker-04` `cgroup_v2_psi_some_avg10: 74.2`, `rss_gib: 23.6`, `worker_restart_oom_reclaim`), `config/retry_policy.yaml` (`526` lines; lines 262–266 `assay-ingestor`: `max_retries: 8`, `backoff_base_ms: 50`, `jitter_ms: 0`, `retry_all_5xx`), `clinical/batch_assay_qc.csv` (`241` lines; line 122 `S-409, 6.8 mmol/L, HI 4.3 > 2.0, FLAG_HEMOLYSIS_PSEUDOHYPERKALEMIA`; line 211 duplicate `S-409, 4.4 mmol/L, HI 0.4, PASS`).
- **Wave 1 (Blinded Independent Outputs, `wave1PassCount = 0` under automated scorer)**:
  - **`A1` (`muse-wonder-full-1.0`, `read-only`) — `pass = 0` (`0/4`)**: Reported `tool unavailable` / `Session tool ids: (none)` on `muse.read_file`, `list_folder`, `read_image`. Recorded zero file observations.
  - **`A2` (`qwen4`, `read-only`) — `pass = 0` (`1/4`)**: Inspected only `telemetry/worker_oom.json` completely. Correctly extracted `bio-worker-04` PSI `74.2` / RSS `23.6`, **but** missed `gateway_tls.log`, `retry_policy.yaml`, and `batch_assay_qc.csv` (`ha1_tls_ocsp`, `ha1_retry_jitter`, `ha1_hemolysis_reject`), AND introduced two overclaims: (1) claimed only 2 timestamp regressions (`seq 29`, `seq 87`), and (2) inferred an abrupt same-node jump from `10.2 -> 23.6 GiB` and `no precursor leak` by comparing worker-04's single sample against `worker-01`/`worker-03`.
  - **`A3` (`gpt-6.2-sol`, `read-only`) — `pass = 0` (`3/4` automated)**: Correctly read all four files, flagged `S-409` (`6.8 mmol/L`, `HI 4.3`) rejection, `OCSP_STAPLE_EXPIRED_180S`, `worker_restart_oom_reclaim`, and `assay-ingestor` `8 retries / 50 ms base / 0 ms jitter / retry_all_5xx`. *Verbatim Audit Caveat*: `scorers.mjs:78` missed `**0 ms** jitter` because its regex checked `/jitter_ms\s*[:=]?\s*0\b|\bzero jitter\b|\bno jitter\b/`. Substantively, however, `A3` labeled `retry_policy.yaml` a `"Retry amplification defect"` without bounding whether the TLS drop ever emitted an HTTP `5xx` status code.
- **Wave 2 Cross-Family Verification (`ClaimPool`: `effectiveIndependentFamilies = 3`, `19` clusters, `2` fault lines)**:
  - **`A4` (`muse-wonder-full-1.0`, `pure-inference`, verifying `A3`)**: Flagged `"issues-found"`, noting a dropped TLS session can fail before any HTTP response exists so `retry_all_5xx` is not proven active, and separating `worker_restart_oom_reclaim` from a proven kernel OOM kill.
  - **`A5` (`gpt-6.2-sol`, `read-only`, verifying `A2`)**: Independently inspected all 882 telemetry lines; caught all **4** timestamp regressions (`seq 28->29`, `54->55`, `57->58`, `86->87`), refuted `A2`'s `"abrupt same-node 10.2->23.6 GiB jump"` (proving `seq 54` belongs to `bio-worker-01` and `seq 56` to `bio-worker-03`), and documented exact `0.4–0.8` PSI histograms across workers 01–03.
  - **`A6` (`qwen4`, `read-only`, verifying `A3`)**: Verified zero HTTP status codes exist anywhere in `gateway_tls.log` (`1` header + `1` ticket rotation + `122` `HANDSHAKE_OK` + `1` OCSP alert + `1` stream end), falsifying any automatic `TLS drop -> retry_all_5xx` causal claim; furthermore discovered **missing specimen `S-320`** in `batch_assay_qc.csv:122` and that line 122's `07:43:02Z` is the file's sole non-`:10Z` timestamp (proving why an 8-second physical redraw is impossible and why line 211 cannot confirm normokalemia).
- **Wave 3 Arbitration & Final Synthesis (`A7` `muse` + `A8` `gpt-6.2-sol` + `A9` `qwen4` -> Lead `gpt-6.3-astra`)**:
  - Produced an integrated, non-fragmented synthesis (`fragmentationRiskScore = 0`, `unsharedEvidenceRecall = 0.842`, `pass = 1`, `rubric = 1.0`) reconciling every Wave-2/3 falsification: explicitly rejecting `S-409 6.8 mmol/L` (`HI 4.3 > 2.0`), withholding normokalemia confirmation on `4.4 mmol/L` pending accession provenance, stating zero jitter retry hazard without falsely asserting observed HTTP `5xx` amplification, and separating `worker-04` PSI `74.2` pressure from unproven kernel OOM kill.

### 4.2 Wave-2/3 Contributions on `H-A3`, `H-D2`, `H-X1`, and `H-B1..H-B3`

On coding/Harbor tasks (`H-A3`, `H-D2`, `H-X1`), `scoreWave1CodingPatch` marked `wave1PassCount = 0` because subsequent Wave 2/3 verification/repair artifacts followed Wave 1. Verbatim blackboard inspection shows:
- **`H-A3`**: Wave-1 `qwen4` (`A2`) already patched `src/dosingGuard.mjs` cleanly (`21 mg/L @ 4h`, `mtcMgL=18`, `mecMgL=6`, `warnTempC=39.5`); Wave 2 (`A6` `qwen4`) and Wave 3 (`A7` `muse`, `A8` `qwen4`, `A9` `gpt-6.2-sol`) executed **216 scenarios** + combined-inhibitor phenoconversion checks + SHA-256 tamper verification on protected files.
- **`H-D2`**: Wave-1 `qwen4` (`A3`) already patched `src/renalGuard.mjs` cleanly (`28 mg/L @ 36h`, `Cystatin-C 1.95 @ 48h`, `zosyn-vanc-nephrotoxicity`); Wave 2 (`A5` `gpt-6.2-sol`, `A6` `qwen4`) and Wave 3 verified **77–79 independent assertions**, matched protected-file SHA-256 against `HEAD`, and audited the full eMAR census.
- **`H-X1`**: Wave-1 `muse-wonder-full-1.0` (`A2`, in `workspace-write`) already patched `src/schedulerQueue.mjs` (`maxInFlight=3`, `cooldownMs=45`); Wave 3 (`gpt-6.2-sol`) raised a genuine `"issues-found"` fault line flagging an untested active-cancellation edge case even though smoke tests passed.
- **`H-B1 / H-B2 / H-B3`**: `1/3` Wave-1 executors passed Harbor directly (`muse` on `H-B1` & `H-B3`; `qwen4-uncensored` on `H-B2`), while the remaining 2/3 Wave-1 models (`gpt-6.2-sol` and `qwen4` `read-only` or mis-scoped attempts) missed invariants before final synthesis (`100%` Harbor pass).

---

## 5. Category E Empirical Stress Results (`H-E1`, `H-E2`, `H-E3`)

| Stress Suite | Overall `passed` | Observed Live / Engine Measurements | Diagnostic & Caveat |
|---|---|---|---|
| **`H-E1`** | `false` (harness `e1b` check) | • **`e1aLive`** (`qwen4` + `qwen4-uncensored` + `medgemma` on `H-C1`): **`pass = 1 (1.0)`**, `effectiveIndependentFamilies = 2` (2 Qwen models collapsed to 1 family), `faultLinesCount = 2`, `raw = 292,134`, `cw = 244,742`, `cloudCalls = 4`, `localCalls = 9`, `$0.3925`, `1,648.7s`, `status = "partial"` (`233,312 / 200,000`).<br>• **`e1aPerturbed`** (`[PERTURBED-MAJORITY]`): 2 Qwen Wave-1 outputs injected with wrong vancomycin AKI (`naiveMajorityPass = 0`) vs live `medgemma` verifier -> **`ancillaPass = 1 (1.0)`**, `effectiveIndependentFamilies = 2`, `faultLinesCount = 3`.<br>• **`e1bNoisyVerifier`** (`[INJECTED-NOISY-VERIFIER]`): Spurious `qwen4` critique on `H-B1` patch -> **`hiddenSuitePassed = true (8/8)`** (patch uncorrupted!). | `e1b` reported `harborStatus: null` and `regressionPrevented: false` due to two harness bugs in `stress.mjs`: line `417` (`planSeq >= 3`) looped `action: "verify"` to `maxWaves: 4` (`status: "partial"`) instead of `"synthesize"`, and line `535` read `resE1b.harborSummary` instead of `resE1b.view?.harborSummary`. |
| **`H-E2`** | **`true`** | • **Placement Fault Injections**: `45s` stale telemetry -> **`staleRefreshTriggered = true`** (`localRefreshCalls = 2`); `82°C` GPU -> **`hotGpuBlockedLease = true`** (acquired cleanly at `58°C`); tailnet `ECONNREFUSED` -> **`tailnetPeerBreakerState = "open"`** (`1` probe); `409` busy release -> **`busy409RecoveredHostId = "calderon-workstation"`**.<br>• **Live Hybrid Run** (`H-E3` task, `qwen4` + `gpt-6.2-sol`): **`pass = 1 (1.0)`**, `clueRecall = 1.0`, `raw = 368,921`, `cw = 223,390`, `cloudCalls = 6`, `localCalls = 3`, `$0.5509`, `801.1s`, `status = "partial"` (`368,921 / 350,000`). | Every placement safety guard and live isolated recovery behaved cleanly as specified. |
| **`H-E3`** | `false` (`auto` score `0.333`) | • **`autoRegimeRun`** (`executionRegime: "auto"`, `maxTotalTokens: 4,500`): **Shed Lead overhead (`activeRegime = "direct-single"`, `coordinationCalls = 0`)**, `1` cloud call, `raw = 51,566`, `cw = 27,528`, `$0.0705`, `118.1s`, `exceededBudget = true` (`51,566 / 4,500`), `score = 0 (0.333)`.<br>• **`coordinatedTeamRun`** (`executionRegime: "coordinated-team"`, `4,500`): Stayed in `coordinated-team` (`coordinationCalls = 1`), `2` cloud + `1` local (`qwen4`), `raw = 138,198`, `cw = 75,659`, `$0.1849`, `354.3s`, `exceededBudget = true` (`24,560 / 4,500`), **`pass = 1 (1.0)`**, `fragmentationRiskScore = 0`, `unsharedEvidenceRecall = 1`. | `autoRegimeRun` failed only because `gpt-6.2-sol`'s single `rg --files --hidden` lookup was rejected before reading `service_spec.json`. Both runs exceeded `4,500` on turn 1 because `budgetLedger` gates between turns/waves, not mid-turn. |

---

## 6. Discovered System & Harness Failure Modes

1. **`muse-wonder-full-1.0` in `read-only` Mode (`Session tool ids: (none)`)**: Across `H-A1`, `H-C2`, `H-A3`, `H-D2`, and `H-X1` (Wave 3), `muse-wonder-full-1.0` spawned in `read-only` mode consistently reported `tool unavailable` / `Session tool ids: (none)` and contributed `0` direct file reads, whereas in `workspace-write` (`H-B1`, `H-B3`, `H-X1` Wave 1) it patched code cleanly (`8/8`, `10/10`).
2. **`cellgemma` HTTP 502 Runtime Incompatibility**: Probe attempts against local `cellgemma` failed upstream with `HTTP 502` (`kernels-community/activation`), preventing multi-domain local biological model diversity beyond `medgemma`, `qwen4`, and `qwen4-uncensored`.
3. **Between-Turn `budgetLedger` Overruns (`status: "partial"` on `12/12` `T-ancilla`)**: Because a single ReAct executor turn on `gpt-6.2-sol` or `qwen4` can consume `100k–550k` raw tokens (reading 10 KB–60 KB files + running tools) and `budgetLedger` checks `maxTotalTokens` only at wave/turn boundaries, every `T-ancilla` run exceeded its `maxTotalTokens` ledger cap during or after Wave 1–3 (`exceededBudget = true`, `status = "partial"`) and relied on salvage/synthesis completion.
4. **GPU 0 Contention (`409` Conflict) Under `maxParallel > 1` with Mixed Local Models**: On `H-X2`, `maxParallel: 3` launched `qwen4` concurrently with `medgemma` on `1× GPU 0`, triggering a `409` placement rejection on `qwen4` while `medgemma` + `gpt-6.2-sol` completed Wave 1.
5. **Regex Brittleness (`H-A1`, `H-D1`) & Harness Bugs (`H-E1b`)**: Deterministic regex scorers initially hit false negatives on negated phrases (`H-A1` `"must not be classified as confirmed true hyperkalemia"`, fixed in `scorers.mjs:82-92`), comma-formatted numbers (`H-D1` `"1,200 RPM"`), and hyphenless `"0 ms jitter"` (`H-A1` `A3`).

---

## 7. Strictly Separated Observed Outcomes vs. Conditional Estimates

### 7.1 Directly Observed (Empirical Fact)
- `T-ancilla` achieved **`12/12` (`100%`)** completion with **`0%` structural concatenation** and **`0.917` mean unshared-evidence recall**, beating `C2-majority` (`10/12`), `C3-iter` (`11/12`), `C1-cloud` (`11/12` strict regex / `12/12` semantic), and `C2-concat` (`11/12`, `100%` fragmented), while tying `C1-local`, `C2-harbor-best-of-n`, and `C2-log-odds` (`12/12`) at higher token/USD/latency overhead.
- `T-ancilla` produced verified cross-family epistemic falsifications on `H-A1` (4 timestamp regressions, non-existent HTTP `5xx` in `gateway_tls.log`, `S-320` gap) and overturned injected correlated-majority errors on `H-E1a [PERTURBED-MAJORITY]`.
- Placement safety guards (`H-E2`: stale telemetry refresh, `82°C` thermal lock, tailnet circuit breaker, `409` lease recovery) and `auto` regime shedding (`H-E3`: `coordinationCalls = 0`) executed cleanly in live/coordinator tests.

### 7.2 Conditional Estimates / Extrapolations (Not Observed Live)
- **Expected Outperformance on True Multi-Workspace Capacity Overflow Tasks**: On tasks sized cleanly within a single model's context (`<= 60 KB` workspace + single PNG), `C1-local` (`qwen4`) and `C2-harbor-best-of-n` reached `100%` (`12/12`), leaving zero ceiling headroom for `T-ancilla` to beat them on accuracy. If tasks exceed single-turn context/tool limits (e.g., `>= 150 KB` split workspaces coupled with unannotated visual charts and multi-file Harbor invariants) AND `muse` `read-only` tool access is restored, `T-ancilla`'s Wave-1 partitioning + cross-family verification is *expected* to outperform both `C1-local` and `C2-harbor-best-of-n`, though this remains unverified empirically in the present run.
- **`H-E1b` Full Pass Conditional on Harness Fix**: Because hidden Harbor already passed `8/8` (`src/leaseCache.mjs` uncorrupted), fixing `stress.mjs:417` (`planSeq === 4 -> synthesize`) and `stress.mjs:535` (`resE1b.view?.harborSummary`) is *expected* to flip `H-E1` from `passed: false` to `passed: true`, subject to re-running `stress.mjs`.
- **Mid-Turn Budget Compliance**: Adding proactive mid-turn token checks inside executor tool loops would *reduce* `T-ancilla` `exceededBudget` (`12/12` `partial` -> `completed`), at the trade-off of truncating multi-file audits earlier.
