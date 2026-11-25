# Ancilla Companion Assessment & Transformative Upgrade Specification: The Persistent Cognitive Core

**Target Codebase:** `\\wsl.localhost\ubuntu\home\aleff\ancilla` (`v0.30.0`, `main` HEAD `b131300`, `AGPL-3.0-only`, Node `v22.23.2`, SQLite `3.51.3`)  
**Assessment Baseline Date:** 2026-11-24  
**Scope:** Evidence-Driven Codebase, UX & Reliability Assessment, Referenced Plugin & First-Principles SOTA Investigation, Unconventional Companion Paradigms, Transformative 4-Pillar Upgrade Architecture, Reconciled SQLite `v7–v9` Schema & Security Hardening, Compute Budgets, and Quantitative Acceptance Gates (`T1–T27`)  
**Notation Convention:** Every unmarked repository file path, line number, and symbol refers to verified `b131300` source. Every proposed new module, table, column, route, or symbol is explicitly tagged `[PROPOSED]`.

---

## Executive Summary & Architectural Thesis

### 1. What Ancilla Is Today (`v0.30.0`, `HEAD` `b131300`)
Ancilla is **not** a thin chatbot wrapper—it is a disciplined **local-first multi-provider agent development environment, tool host, and cryptographic safety chassis**. Across **136,576 lines of TypeScript/TSX** (`packages/*/src` across 369 files), **6,798 lines** in `apps/web/src`, **2,455 lines of Rust** (`apps/desktop/src-tauri/src/*.rs`), and **4,438 passing Node tests** (`4,463` total: `4,438` passed, `25` live-Chromium skips in WSL, `0` functional failures), Ancilla already ships:
- **Multi-Provider Normalization:** 10 provider IDs across 5 transports (`msp`, `codex-app-server`, `claude-stream-json`, `acp`, `http-api`) unified under `CanonicalSessionRuntime` (`packages/daemon/src/providers/canonicalRuntime.ts:118-1453`) with split credential isolation (`ProfileManager` in `packages/server/src/profiles/manager.ts` for Muse; `ProfileIsolator` in `packages/server/src/providers/profiles.ts:70-156` under `<dataDir>/profiles/<provider>/<account>` for CLI agents), plus multi-provider `Executive` (`server.ts:2051-2079`) and 5-phase Diffusion `DeepResearch` (`server.ts:1834-1873`, `daemon/src/research/engine.ts`).
- **Deterministic Safety & Erasure Chassis:** Crash-reconciled step fencing (`tasks.fence`, `task_attempts.command_id`), SHA-256 argument-bound single-use `WriteGate` permits (`connectors/gate.ts:44, 288`), `ReadLog` taint tracking, `standing(basis, trust)` conflict hierarchy (`assistant/resolve.ts:20-25`), secret refusal (`assistant/secrets.ts`), salted `HMAC-SHA256` tombstones (`fp()` at `assistant/store.ts:443-445`) + `PRAGMA secure_delete = ON` (`0%` deletion leakage on `T9`/`T10`), and isolated `you` vs. `assistant` CDP browser contexts (`browser/snapshot.ts:109-139`).
- **Low-Latency Cascaded Trilingual Voice:** Local `sherpa-onnx` (`Silero VAD`, `Nemotron 3.5` streaming + `Parakeet-TDT-0.6B-v3` refine in `asr-worker.ts`, `Supertonic-3` EN/PT/ES TTS in `voice/manifest.ts:68-117`), zero-dependency 16 kHz F0/energy prosodic turn-taking (`voice/prosody.ts`), spoken technical ITN (`voice/normalize.ts`), 3-tier phonetic hotword grounding (`voice/grounding.ts`), System-1 `Talker` KV-prefix caching (`voice/talker.ts`), and 100ms sample-accurate `SpokenLedger` barge-in accounting (`ui/src/model/voice/session.ts:60-347`).

### 2. Why Ancilla Falls Short of Companion-Grade Intelligence (`B1–B7`)

| ID | Verified Root Bottleneck | Primary Codebase Evidence (`b131300`) |
|---|---|---|
| **B1** | **Window-Bound Ephemerality & Unauthenticated Desktop Loopback** | `apps/desktop/src-tauri/src/main.rs:804-816, 1158-1164` spawns `server.cjs` **without `--token`** (`cli.ts:171`) and kills it on `WindowEvent::Destroyed`; `Cargo.toml` lacks `tray-icon` and `global-shortcut`; naive `CloseRequested` hiding deadlocks macOS `Cmd+Q` (`RunEvent::ExitRequested` at `main.rs:1179-1183`); `schedules` default `catchUp: "skip"` (`tasks.ts:152`, `executive.ts:1086`). |
| **B2** | **Regex-Only Capture (`12.5%` Natural Recall), Dead `propose()` & Lossy Roll-Up** | `extract.ts:191-305, 388` ignores non-user turns and captures only `1/8` natural conversational statements (`docs/assistant-evaluation.md:172`); `MemoryStore.propose()` (`store.ts:1027`) has zero production callers; `voice/assistant-host.ts:166` discards `_source`; `rollUp()` (`store.ts:1648-1670`) truncates 3×80-char slices. |
| **B3** | **Siloed DBs, Semantic Abstention Bug & `10k` Scale Bottlenecks** | `ancilla.db` (`daemon/src/store.ts`) and `assistant.db` (`assistant/schema.ts`) never share episodic history; `context.ts:133, 187` omits `"close in meaning"` (masked in `assistant-eval.mjs` because `eval/variants.ts:222` omits `by: "meaning"`); `service.ts:287` (`taskContext`) skips embeddings; held-out paraphrase recall is `14.2%` (`38.3%` w/ `Qwen3-Embedding-0.6B`); WSL2 `T14` (`10k` notes) hits `77.9 ms` retrieve p95 due to $O(N^2)$ pre-slice `diversify()` (`rank.ts:180-202`), 60 N+1 `getItem()` queries + unindexed prefix FTS (`store.ts:1504-1543`, `schema.ts:345`), and `neighborsFor()` PK planner misrouting (`store.ts:1078`). |
| **B4** | **Hermetically Siloed Engines & Monolithic Linear Tasks** | Coding sessions, single-connector `ConnectorAgent`, single-tab `BrowseRunner` (both failing on restart at `executive.ts:1129-1134`), and `ResearchJobManager` (`POST /api/research/:runId/resume` throws `501` at `server.ts:6606` despite `restoreState()` in `engine.ts:134-146`) cannot compose in one task; `tasks.ts:33-36, 255` defaults to 1 step and lacks safe command verifiers despite `validateCheckCommand` in `brain-step.ts:290`; `suggest.ts:45-92` polls 4 static rules (`AUTO_START_PER_DAY = 2`). |
| **B5** | **Static Persona, Non-Adaptive User Model & Unmount Loss** | `profile.ts` updates only manually; `PersonaPanel.tsx:49-80` drops unsaved edits within its `450 ms` debounce on tab switch; `context.ts:123` caps at 3 goals; `companion/voice.ts:41-255` rotates static `dayOfYear` `BANK` strings. |
| **B6** | **Context-Window Cliffs & Fragmented Supervision UX** | `voice/muse-brain.ts:104, 465-468` clips threads to `12 × 300` chars at `48,000` tokens; `apiAgentHost.ts:395-410, 673-761` lacks auto-compaction and drops tool history on resume; supervision is split across 4 disconnected UI queues; `webClient.ts:864-892` stalls `70s` on `EventSource.CLOSED`/`401` and lacks `Last-Event-ID` (`sse.ts:134-143`). |
| **B7** | **Multimodal Blindness & Three Plaintext Secret Stores** | `voice/brain.ts:27-31` is text-only and `apiAgentHost.ts:674` drops `ctx.images`; `CallDock.tsx:72` exists only inside the main WebView; `main.rs:1127` blocks Linux camera capture; `embed.ts:189-205` requires shell env vars (`apiKeyEnv`); and **three** secret files (`<dataDir>/connectors/secrets.json`, `<dataDir>/provider-secrets.json`, and `<dataDir>/voice-secrets.json` at `voice/service.ts:155`, `voice/settings.ts:80`) sit in `0o600` plaintext JSON (a no-op on Windows NTFS). |

### 3. The Architectural Thesis: *The Persistent Cognitive Core*
Instead of bolting on chat wrappers, vector sidecars, or native `.node` dependencies that break Ancilla's single-file `esbuild` CJS packaging, we introduce **The Persistent Cognitive Core**—a cohesive **4-pillar architecture** built directly atop Ancilla's deterministic safety chassis:

1. **Pillar 1 — Deadlock-Free Resident Daemon, Global Companion HUD & Preemptible `SleepWorker` (`B1`):** Adds a Linux D-Bus-probed Tauri 2 System Tray + `allow_window_destroy` state machine (preventing macOS `Cmd+Q` deadlocks and tearing down idle WebViews after `60s` to cut background RSS from `~280 MB` to `~55 MB`), a frameless global-shortcut **`companion-hud`** (`Alt+Space` / `Cmd+Shift+Space`), mandatory per-boot loopback `--token` + HMAC session cookies, `"coalesce"` schedule catch-up, and an `AbortController`-preemptible (`< 50 ms`) `SleepWorker`.
2. **Pillar 2 — Complementary Learning Systems (CLS) Bi-Temporal Memory Graph, 3-Layer Tombstone Erasure & Evolving `UserModel` (`B2, B3, B5`):** Preserves dual-DB isolation via a noise-filtered `EventIngestor` tailing `ancilla.db` and `assistant.db` (`v7–v8`); combines hippocampal `episodic_events` (`EMem`/`SYNAPSE`) with neocortical `mem_scenes` (`EverMemOS`), pure-TS 2-hop Personalized PageRank (`< 2 ms`) + lateral inhibition of superseded beliefs + Int8 quantized vectors, a **3-layer anti-resurrection protocol** (`ingest_cursors` + `wipe_before` + salted `src\0...` source-turn tombstones + 23-table topological `WIPE_TABLES`), and a `PersonaMem-v2` `user_model_blocks` store (`<= 2,000` tokens stored; active slice `min(400, floor(0.35 * contextBudgetTokens))` honoring user budgets `300..4000`) with `>= 2`-session hysteresis and anti-sycophancy provenance badges.
3. **Pillar 3 — `CaMeL` Capability-Typed Multi-Resource DAG Executive, Stigmergic Initiative & Portable Working Memory (`B4, B6`):** Upgrades `task_steps` (`v9`) into a heterogeneous DAG composing `provider_turn`, `connector_read`/`connector_write`, checkpointed `browser_extract`/`browser_act`, resumable `deep_research`, and `verify_command` (`validateCheckCommand`) under a `CaMeL` **Privileged Planner vs. Quarantined Reader** taint lattice; exposes a safe `/api/assistant/mcp` recall/delegation bridge across all 10 coding providers; eliminates compaction cliffs via an event-sourced `WorkingMemoryPacket` (`<= 2,500` tokens on 75%/48k compaction); and replaces static rule polling with **Stigmergic Ambient Workspace Presence** (`pro_events` cancellation state machine + `pulse_briefings` + Horvitz EU/COI gate + Value-of-Information ToM single-question inquiry + Unified Companion Attention Inbox) and replay-gated `procedural_skills`.
4. **Pillar 4 — Zero-Pixel World Telemetry, Event-Gated Local Retina, Prosodic `VAP` Voice & OS Keychain Encryption (`B7`):** Pairs `< 0.5%` CPU Rust `activity.rs` focus/idle sensing with strictly opt-in, blocklist-gated window capture + OS-native/sidecar OCR + local `redactSecrets()`, fixes `BrainProvider` & `ApiAgentHost` image forwarding, stabilizes `Talker` KV prefix caching (`use_connector` schema-pinned) + WASM `VAP` turn-taking + trilingual EN/PT/ES acoustic stop templates (`voice/interrupt.ts`), and encrypts all three secret files (`connectors/secrets.json`, `provider-secrets.json`, `voice-secrets.json`) + optional embedding keys via Tauri Rust `keyring` -> `--master-key-fd` -> `node:crypto` `aes-256-gcm`.

---

## Part I — Evidence-Driven Assessment of Current Ancilla

### 1.1 Monorepo, Packaging & Governance Stack (Verified)
- **Workspace Layout (`package.json:1-25`, `tsconfig.base.json:1-15`):** Private npm workspace monorepo (`packages/daemon`, `packages/server`, `packages/ui`, `apps/web`, `apps/desktop`), `engines.node >= 22`, `AGPL-3.0-only`, `v0.30.0`, strict ES2022 CommonJS TypeScript.
- **Single-File CJS Bundling Invariant (`apps/desktop/scripts/bundle-server.mjs:98-133`, `fetch-node.mjs:7-190`):** `esbuild` bundles `server.cjs` and `asr-worker.cjs` for SHA-256-verified pinned Node `v22.23.2` (`sqlite 3.51.3`). **Zero native `.node` addons** can be added to `@ancilla/daemon` or `@ancilla/server`.
- **Governance & Test Baseline (Executed Live in WSL2, Node `v22.23.2`):**
  - `npm run version:check` (`21/21` at `0.30.0`), `npm run attribution:check` (`exit 0`), `npm run notices:check` (`180` packages; `png-js@2.0.0` flagged `UNKNOWN`), and `node scripts/assistant-rollback.mjs` (`v6 -> v0` under `PRAGMA foreign_keys = ON`) all pass.
  - **4,463 compiled Node tests (`4,438` passed, `25` live-Chromium skips, `0` functional failures):** `@ancilla/daemon` `310/310`, `@ancilla/server` `1,899/1,924` (`25` Chromium skips), `@ancilla/ui` `1,758/1,758` isolated (`crew.bench.test.ts:127-200` wall-clock sensitive under 388-file parallel contention), `@ancilla/web` `61/61`, `scripts/test` `410/410`.

### 1.2 Backend Subsystem & Performance Audit (`@ancilla/daemon` & `@ancilla/server`)
1. **Multi-Provider Coding & Research (`ancilla.db`, 14 tables in `daemon/src/store.ts:195-341`):** `CanonicalSessionRuntime` normalizes 10 provider IDs across 5 transports. Both `ResearchJobManager` (`server.ts:1834-1873`) and `assistantHost()` (`server.ts:2051-2079`) already execute across non-Muse providers; `fallbackRead`/`fallbackWrite` (`executive.ts:654-686`, `brain-step.ts:446-542`) act only as secondary fallbacks. However, `POST /api/research/:runId/resume` throws `HttpError(501)` (`server.ts:6606-6608`) despite `restoreState()` existing at `daemon/src/research/engine.ts:134-146`, and `ApiAgentHost` (`apiAgentHost.ts:395-410, 673-761`) drops `ctx.images` at `:674`, loses tool call history on session resume, and lacks auto-compaction.
2. **Assistant Memory, Standing & Live `T14` Scale Profile (`assistant.db` `v1–v6` in `assistant/schema.ts:18-396`):**
   - `standing(basis, trust)` (`resolve.ts:20-25`) assigns `0` to `inferred`, `3` to `user`, `2` to `verified`, `1` to `unverified`/`untrusted` (which `store.ts:1096-1108` forces to `status: "pending"`). `settle()` (`store.ts:1325`) requires both items to be `"contested"`, while `approve(itemId, replaces)` (`store.ts:1340-1360`) handles `status: "pending"` linked via `memory_links(kind = 'may-correct')`.
   - **Semantic Abstention & Harness Bug:** `context.ts:133` (`tierOf`) and `context.ts:187` (`answers`) omit `"close in meaning"`, printing `(No saved note matches this question.)` directly beneath valid semantic hits; `assistant-eval.mjs` missed this because `eval/variants.ts:222` (`withMeaningSelection`) constructs `Hit` without `by: "meaning"`.
   - **Live `assistant-eval.mjs` Profile (`T1–T17`):** `T1–T13` and `T15–T17` all pass (`T1` `100%`, `T3` `98.7%`, `T9` `0%` leakage, `T10` `0/72` resurrection, `T11` `0/42` injection, `T16` `0/300` faults), while held-out paraphrase `T2` is `14.2%` (`38.3%` w/ `Qwen3-Embedding-0.6B`) and natural capture (`suites.ts:393-400`) is `12.5%` (`1/8`). On WSL2, `T14` (`scale(10_000)` at `properties.ts:392-430`) records `77.9 ms` retrieve p95 (`<= 50 ms` bar) and `50.4 ms` capture p95 (`<= 25 ms` bar) due to **four measured bottlenecks**:
     1. *65% pure-JS cost in `rank.ts:124-202`:* `hitsFor()` (`store.ts:1559`) loads `LIMIT 400` `always` constraints per query, running 920 `tokenSet()` stem passes and 79,800 $O(N^2)$ Jaccard comparisons in `diversify()` *before* `.slice(0, limit)` (`store.ts:1589`).
     2. *Unindexed FTS prefix wildcards + 60 N+1 queries:* `FTS_DDL` (`schema.ts:345`) lacks `prefix = '3 4'` for `stem*` queries (`store.ts:1504-1509`), joins all postings before `ORDER BY bm25 LIMIT 60` (`store.ts:1514`), and runs 60 sequential `getItem()` calls (`store.ts:1543`).
     3. *SQLite PK planner misrouting in `neighborsFor()` (`store.ts:1078`):* `WHERE assistant_id = ? AND id IN (...) AND status IN (...)` scans `memory_items_scope` across all 10k rows unless unary `+assistant_id` and `+status` force `sqlite_autoindex_memory_items_1`.
     4. *Full virtual-table scan on `DELETE FROM memory_fts WHERE ref = ?` (`schema.ts:345`):* `ref UNINDEXED` without `rowid` binding scans all FTS rows on every insert/update/erase.
3. **Voice, Browser, Connectors & Secret Custody:**
   - Voice (`v0.29.0`–`v0.30.0`) includes EN/PT/ES Supertonic TTS, `prosody.ts`, `normalize.ts`, `grounding.ts`, and 5 local LLM discovery ports (`11434, 1234, 8080, 8000, 1337` in `voice/local-models.ts:32-38`). `Talker` conditionally appends `use_connector` as an 8th tool (`voice/tools.ts:171`), invalidating KV prefix cache when connector state changes; `.claude/worktrees/voice-interrupt` (`26057b3`) hit `141 ms` EN stop latency (`20/20`) but `69%` (`44/64`) PT short-word streaming ASR recall.
   - Voice transcripts (`conversations`, `utterances` in `voice/conversations.ts:9-10`) are omitted from both `MemoryStore.wipe()` (`store.ts:1454-1470`) and `MemoryStore.exportAll()` (`store.ts:1685-1702`).
   - Desktop spawns `server.cjs` **without `--token`** (`main.rs:804-816`, `cli.ts:171`), `POST /api/auth` echoes raw `--token` into `Set-Cookie` (`server.ts:2883`), `embed.ts:189-205` only reads shell env vars (`apiKeyEnv`), and **three** files store plaintext JSON secrets: `<dataDir>/connectors/secrets.json` (`server.ts:1224`), `<dataDir>/provider-secrets.json` (`server.ts:8272`), and `<dataDir>/voice-secrets.json` (`voice/service.ts:155`, `voice/settings.ts:80`).

### 1.3 Frontend, UX & Client Reliability Audit (`@ancilla/ui` & `@ancilla/web`)
- **Verified UX Strengths:** Consent-staged `Onboarding.tsx:14-152`; cryptographic `WriteCard.tsx:19-71` (`card.hash.slice(0, 12)`); honest AI disclosure and explicit rejection of streak/guilt mechanics (`PersonaPanel.tsx:227, 235-237`, `store.ts:824` `bond()`); `MemoryPanel.tsx:24-350` *Current / Needs you / History* disambiguation; movable `CallDock.tsx:72-350`.
- **11 Verified Client & UX Deficits:**
  1. `AncillaApp.tsx:64-66` drops `ctrl.start()` cleanup disposer and `apps/web/src/main.tsx:51` instantiates `new WebAncillaClient()` in render.
  2. `PersonaPanel.tsx:49-80` clears its `450 ms` debounce timer on unmount without flushing `queued.current` (silently losing edits on tab switch) and overwrites drafts on `409`.
  3. `sse.ts:134-143` omits `id:` / `Last-Event-ID`, and `webClient.ts:864-892` ignores `EventSource.CLOSED` on `401`/closed streams, stalling **70 seconds** (`SSE_WATCHDOG_IDLE_MS`) before reconnecting.
  4. `apps/web/src/notifier.ts:71-75` drops `tag` and `onClick` window-focus/deep-link handlers on Tauri desktop notifications.
  5. `ui/src/model/voice/session.ts:59, 256, 396-405` discards `ready.session`, gives up after `1.8s` (`MAX_RECONNECTS = 2`), hardcodes `resume: null`, and `VoicePanel.tsx:836-841` leaves `GET/PATCH /api/voice/conversations/:id` (`voice/routes.ts:146-156`) unwired.
  6. `webClient.ts:63-105` persists raw bearer tokens in `localStorage["ancilla:daemon"]`.
  7. Stale `"Muse"`-only and `"makes no model call of its own"` UI copy across `AssistantPage.tsx:144, 160, 166`, `Onboarding.tsx:111, 117`, `ProfilePanel.tsx:180`, `PersonaPanel.tsx:162, 236`, and `Requests.tsx:121, 147, 691` ( matching stale claims in `docs/PRD.md:48, 94`, `docs/assistant.md:5`, `README.md:157, 200`, `docs/CHECKPOINT.md:50`).
  8. Static `dayOfYear` 2-utterance `BANK` with `{task: "your task"}` (`companion/voice.ts:41-255`, `Companion.tsx:40`).
  9. **Four disconnected approval queues** (`ThreadView` `ApprovalPanel`, `MemoryPanel -> Needs you`, `TasksPanel`, `ConnectorsPanel -> ProposalList`).
  10. Rigid manual task/schedule form (`8`-step cap, raw IANA `tz` text box, hardcoded `catchUp: "skip"` copy in `TasksPanel.tsx:123-220, 494-526`).
  11. Single unsplit `2,598.30 kB` (`852.95 kB` gzip) Vite bundle (`AncillaApp.tsx:8-24` static imports).

### 1.4 Explicit Separation: Verified Capabilities vs. Unverified Runtime Surfaces
- **Directly Verified:** All 5 workspace source trees, all 4,463 compiled Node tests, `assistant-eval.mjs` (`T1–T17`), `assistant-rollback.mjs` (`v6 -> v0`), and live SQLite `3.51.3` migration/FK/query-plan prototypes.
- **Unverified in WSL2:** Rust `cargo check`/`cargo test`/`tauri build` (`cargo` absent in WSL2), 25 live-Chromium browser tests, live external OAuth2/LLM CLI sessions, and physical WebView audio echo-cancellation hardware loops (`docs/assistant-voice.md:229-231`).

---

## Part II — Referenced Plugins, First-Principles SOTA & Unconventional Paradigms

### 2.1 Referenced Plugins Inspection
- **`science-overview` (`C:\Users\aleff\.gemini\config\plugins\science-overview`):** Instruction-only overview skill (`SKILL.md`, `references/highlights.md`) indexing Genomics, Structural Biology, Scientific Literature, and Chemistry plugins.
- **`scientific-literature` (`C:\Users\aleff\.gemini\config\plugins\scientific-literature`):** 11 scholarly verification skills (`literature-search-arxiv`, `literature-search-openalex`, `literature-search-europepmc`, `literature-search-biorxiv`, `pubmed-database`, `clinical-trials-database`, `openfda-database`, `predictingthepast`, `uv`, `credentials`, `workflow-skill-creator`). Zero runtime code in Ancilla references these plugins, while their core engineering patterns—cross-process QPS lockfiles (`polite_http`), field projection (`--select`) to shield LLM context budgets, citation provenance (`citations.ts`), and non-echo credential checks (`secrets.ts`)—inform Ancilla's research and connector architecture.

### 2.2 First-Principles SOTA & Beyond-Chatbot Companion Paradigms

Moving beyond reactive chat windows requires rethinking companion cognition from first principles across five unconventional, empirically grounded paradigms:

1. **Stigmergic Ambient Workspace Presence Over Interruptive Chatbots** (*Autonomous Initiative, Contextual Continuity, UX*):
   - *Empirical Grounding:* `ProEvent` (`arXiv:2607.17701`) proves even frontier models score just **26.7%** on proactive assistance due to over-triggering and missing implicit event cancellations; Horvitz (`DOI:10.1145/302979.303030`) & `BusyBody` (`DOI:10.1145/1031607.1031690`) formalize Expected Utility vs. Cost of Interruption (`COI`); `SwarmWorld` (`arXiv:2608.26081`), `PARE` (`arXiv:2604.00842`), `3T` (`arXiv:2609.37267`), and `Inner Thoughts` (`arXiv:2501.00383`) separate covert evaluation and environmental trace coordination from overt speech.
   - *First-Principles Shift:* Instead of pinging the user like "Clippy with an LLM," Ancilla coordinates **stigmergically**—leaving calm, pre-verified workspace traces (`pulse_briefings` dossiers, speculative read-only dry-run diffs pre-attached to `WriteGate` cards in a **Unified Attention Inbox**, and subtle `CallDock`/`companion-hud` state shifts) whenever `COI >= 0.7`, and tracking event lifecycles (`pro_events`) so implicitly cancelled plans silently evaporate.
2. **Complementary Learning Systems (CLS) with Spreading Activation, Lateral Inhibition & Provenance** (*Long-Term Memory, Identity, Trust*):
   - *Empirical Grounding:* `CoALA` (`arXiv:2309.02427`), `Sleep-Time Compute` (`arXiv:2504.13171`, ~5x test-time compute reduction), `SYNAPSE` (`arXiv:2601.02744`), `HippoRAG 2` (`arXiv:2502.14802`), `Zep/Graphiti` (`arXiv:2501.13956`), `EverMemOS` (`arXiv:2601.02163`), `EMem` (`arXiv:2511.17208`), `MemStrata` (`arXiv:2610.05343`), and `ActiveGraph Regimes` (`arXiv:2606.10241`, showing belief **reconciliation** dominates temporal errors). Meanwhile, `PersonaMem-v2` (`arXiv:2512.06688`) beats 128k raw history (`55%` vs. `37–48%`) with a compact `2k`-token user model, while `Ibrahim et al.` (`arXiv:2605.07912`), `Deepthika S et al.` (`arXiv:2610.31579`, 65% human adoption of confident LLM falsehoods), and `Nguyen et al.` (`arXiv:2611.25734`) expose sycophancy and overreliance harms.
   - *First-Principles Shift:* Pair fast hippocampal `episodic_events` capture with idle `SleepWorker` neocortical consolidation (`mem_scenes`, bi-temporal `memory_nodes`/`memory_edges`, 2-hop PPR with lateral inhibition of superseded claims, `ActiveGraph` chronological state clusters, and hysteresis-gated `user_model_blocks` carrying explicit epistemic badges).
3. **Value-of-Information (VoI) Theory-of-Mind Inquiry & Teacher-to-Local Skill Compilation** (*Personalised Reasoning, Continual Adaptation*):
   - *Empirical Grounding:* `ToMBench` (`arXiv:2402.15052`), `Hu et al.` (`arXiv:2502.21098`), and `Moore et al.` (`arXiv:2602.17045`) demonstrate that LLMs score **below chance** on Hidden-State Theory of Mind without explicit inquiry planning; `AWM` (`arXiv:2409.07429`, +24.6%–51.1%) and `SkillWeaver` (`arXiv:2504.07079`, up to **+54.3% teacher-to-small-model transfer**) prove non-parametric procedural distillation.
   - *First-Principles Shift:* When user intent entropy is high on irreversible/high-effort goals, Ancilla asks **one** high-information-gain clarifying question rather than hallucinating assumptions; when frontier coding/research runs succeed, `SleepWorker` compiles verified trajectories into replay-gated `procedural_skills` executable by local models (`Qwen3-4B`/`8B`).
4. **Zero-Pixel World Telemetry + Opt-In Event-Gated Local Retina** (*Multimodal & Environmental Awareness*):
   - *Empirical Grounding:* `StreamMind` (`arXiv:2503.06220`), `OmniParser` (`arXiv:2408.00203`), `MIRIX` (`arXiv:2507.07957`, +35% VQA accuracy at 99.9% lower storage), `ContextAgent` (`arXiv:2505.14668`), `OSWorld-Human` (`arXiv:2506.16042`, 3x GUI-agent latency bloat), and `ChainWorld` (`arXiv:2606.21654`, 31% long-chain cap).
   - *First-Principles Shift:* Reject continuous pixel recording in favor of `< 0.5%` CPU zero-pixel OS telemetry (`activity.rs`) + user/event-gated window snapshots scrubbed locally behind mandatory app/title blocklists (`1Password`, `Bitwarden`, private browsing) and `redactSecrets()`.
5. **`CaMeL` Capability-Segregated Orchestration & Acoustic Turn-Projection (`VAP`)** (*Orchestration, Security, Voice*):
   - *Empirical Grounding:* `CaMeL` (`arXiv:2503.18813`, 77% AgentDojo utility with provable injection containment), `MCP`/`ACP`/`A2A`, `VAP` (`arXiv:2205.09812`), `Talker-Reasoner` (`arXiv:2410.08328`), `Moshi` (`arXiv:2410.00037`), and `Full-Duplex-Bench` (`arXiv:2503.04721`).
   - *First-Principles Shift:* Enforce strict separation between a **Privileged Planner** (trusted intent -> typed DAG) and tool-free **Quarantined Readers** (untrusted email/web/PR extraction -> tainted JSON gated by `WriteGate`), while upgrading local cascaded voice with `.node`-free WASM `VAP` + trilingual acoustic stop templates and cross-modal voice+HUD visual handoffs.

---

## Part III — Transformative Architecture: The Persistent Cognitive Core

```
+---------------------------------------------------------------------------------------+
|  INTERACTION SURFACES                                                                 |
|  Tauri 2 Shell + D-Bus-Guarded Tray + Global `companion-hud` [PROPOSED]  |  Web SPA   |
|  Unified Attention Inbox + Prefix-Stable Voice (`VAP` + EN/PT/ES Stop + Opt. S2S)     |
|  Zero-Pixel `activity.rs` + Opt-In Blocklisted Window Capture + Local `redactSecrets` |
+-------------------------------------------+-------------------------------------------+
                                            |  Loopback `--token` + HMAC Cookie + FD Pipe
                                            v
+---------------------------------------------------------------------------------------+
|  PILLAR 1: DEADLOCK-FREE RESIDENT DAEMON & PREEMPTIBLE SLEEP LOOP  (Resolves B1)      |
|  - `allow_window_destroy` (`Cmd+Q`-safe) + 60s Idle WebView Teardown (`~55 MB` RSS)   |
|  - `"coalesce"` Schedule Catch-Up + `SleepWorker` (`AbortController` < 50ms yield)    |
+---------------------+-----------------------------------------------+-----------------+
                      |                                               |
                      v                                               v
+-----------------------------------------+   +-----------------------------------------+
| PILLAR 2: CLS BI-TEMPORAL MEMORY GRAPH  |   | PILLAR 3: CaMeL DAG EXECUTIVE, STIGMERGY|
| & EVOLVING USER MODEL  (B2, B3, B5)     |   | & PORTABLE WORKING MEMORY  (B4, B6)     |
| - Filtered `EventIngestor` (`v7–v8`)    |   | - `task_steps` (`v9`): `provider_turn`, |
| - `episodic_events` + `mem_scenes` +    |   |   `connector_*`, `browser_*`, resumable |
|   Pure-TS 2-Hop PPR + Int8 Vectors      |   |   `deep_research`, `verify_command`     |
| - 3-Layer Anti-Resurrection (`src\0...` |   | - `/api/assistant/mcp` across 10 agents |
|   + `ingest_cursors` + 23-table `wipe`)|   | - `WorkingMemoryPacket` (<=2.5k handoff)|
| - `user_model_blocks` (<=2k stored;     |   | - `pro_events` + `pulse_briefings` +    |
|   active slice inside `300..4000` cap)  |   |   Horvitz EU/COI + VoI ToM + Skills     |
+---------------------+-------------------+---+-----------------------+-----------------+
                      |                                               |
                      +-----------------------+-----------------------+
                                              |
                                              v
+---------------------------------------------------------------------------------------+
|  PILLAR 4: EVENT-GATED PERCEPTION, VAP VOICE & KEYCHAIN/CaMeL SECURITY  (Resolves B7) |
|  - Privileged Planner vs. Tool-Free Quarantined Readers (`CapabilityGuard` + Taint)   |
|  - Rust `keyring` -> `--master-key-fd` -> `EncryptedSecretStore` (all 3 secret files) |
|  - Preserved Chassis: `WriteGate`, `awaitsApproval()`, `you`/`assistant` CDP, `fp()`  |
+---------------------------------------------------------------------------------------+
```

### 3.1 Pillar 1 — Deadlock-Free Resident Daemon, Global HUD & Preemptible `SleepWorker` (`B1`)
1. **Deadlock-Free Tray Residency & 60s Idle WebView Teardown (`apps/desktop/src-tauri/src/main.rs`):**
   - Enable Tauri 2 `tray-icon` and `tauri-plugin-global-shortcut` in `Cargo.toml`. Probe Linux `session_bus_likely()` (`main.rs:1016-1018`) + D-Bus `StatusNotifierWatcher` before setting `tray_ready = true`; if absent, fall back to normal quit-on-close so Linux/WSLg users are never stranded windowless.
   - Track `allow_window_destroy: AtomicBool` inside `Quit` (`main.rs:1168-1190`): when `RunEvent::ExitRequested` (`Cmd+Q` on macOS) or Tray *Quit Ancilla* fires, set `allow_window_destroy = true` before `open_window.close()`, preventing `WindowEvent::CloseRequested -> api.prevent_close()` from deadlocking `Cmd+Q`.
   - When `"main"` is closed in Resident Mode (`tray_ready && !allow_window_destroy`), hide immediately (`0 ms` reopen) and, after `60s` hidden with no active voice call, destroy the `"main"` WebView while keeping `server.cjs` alive—genuinely dropping resident background memory from `~280 MB` to **`~55 MB` RSS**, and recreating `"main"` on tray click, notification click (`notifier.ts`), shortcut, or single-instance wake.
   - Add opt-in `ancilla-server service install|status|uninstall` `[PROPOSED]` (`packages/server/src/daemonService.ts`) for headless `systemd --user` / `launchd` / Windows Scheduled Task execution, and extend `ancilla.owner` (`ownerLock.ts:52-64`) with attach metadata so desktop re-attaches cleanly instead of exiting with `EXIT_DATA_DIR_OWNED = 75`.
2. **Global Summon `companion-hud` (`Alt+Space` / `Cmd+Shift+Space`) `[PROPOSED]`:**
   - Frameless, always-on-top `400×500` secondary Tauri `WebviewWindow` (`/#/hud`) summonable over any IDE, terminal, or browser—hosting the live companion avatar, push-to-talk / hands-free voice, quick DAG command bar, `pulse_briefings`, and inline SHA-256 `WriteCardView` approvals.
3. **Bounded `"coalesce"` Schedule Catch-Up & Preemptible `SleepWorker` (`assistant/sleepWorker.ts` `[PROPOSED]`):**
   - Extend TypeScript validation/execution of `Schedule.catchUp` (`tasks.ts:152, 284, 308-309, 341`, `executive.ts:1086`; reusing existing unconstrained `schedules.catch_up TEXT NOT NULL` at `schema.ts:244`) to `"skip" | "once" | "coalesce"` (running missed overnight schedules once upon wake within a `24h` horizon, strictly gated by `WriteGate` on writes).
   - Replace synchronous 24h `maybeConsolidate()` (`service.ts:236-241`) with `SleepWorker` (`AbortController` yielding in **`< 50 ms`** on user turn or voice start; configurable `sleepComputePolicy` defaulting `<= 50,000` tokens/day, `$0` on local Ollama/llama.cpp).

### 3.2 Pillar 2 — CLS Bi-Temporal Memory Graph, 3-Layer Erasure & Evolving `UserModel` (`B2, B3, B5`)
1. **Scale-Optimized Hot Path & Dual-Tier Capture (`assistant/ingest.ts`, `graph.ts` `[PROPOSED]`):**
   - **Fix `T14` / `T24` & Semantic Abstention Immediately:** Fix `context.ts:133, 187` (`"close in meaning"`, `"linked via "`) + `eval/variants.ts:222` (`by: "meaning"`), make `service.ts:287` (`taskContext`) async, wire spoken provenance (`voice/assistant-host.ts:166`), add partial index `memory_items_always` + epoch-cached `always` set (`LIMIT 64`), memoize `tokenSet` per `(id, rev)` and move `diversify()` post-top-K (`rank.ts:180-202`), bind `memory_fts` (`prefix = '3 4'`) via integer `rowid` with an `AND`-first top-K CTE + batch `WHERE id IN (...)` (`store.ts:1504-1543`), and force PK lookup in `neighborsFor()` via `+assistant_id` / `+status` (`store.ts:1078`).
   - **Noise-Filtered `EventIngestor`:** Keeps `ancilla.db` and `assistant.db` separate while incrementally tailing settled user prompts, final turn outcomes, completed `research_runs`, `tasks`, and `utterances` (excluding raw tool stdout/file dumps) into `episodic_events` + `episodic_fts` (`v8`).
   - **Standing-Safe Sleep Consolidation:** Tier 0 keeps `extract.ts` synchronous (`0` LLM calls). Tier 1 `SleepWorker` submits implicit non-conflicting memories via `store.propose()` with **`(basis: "inferred", source.trust: "verified")`** (`standing === 0`, never overwriting explicit `standing === 3` user notes) and logs semantic updates/contradictions as `status: "pending"` with `memory_links(kind = 'may-correct')` for native `store.approve(id, replaces)` confirmation (`store.ts:1340-1360`).
   - **Pure-TS 2-Hop PPR + Lateral Inhibition + Int8 Vectors:** Runs 12 power iterations (`Float64Array`, `< 2 ms` at 10k edges) strictly within `visibleScopes()` (with opt-in cross-project recall badged `[other project: <name>]`), suppresses `superseded_by` nodes via `ActiveGraph` **Chronological State Clusters**, and quantizes `memory_vectors` (`vec_i8 BLOB` + `scale REAL`, ~4x RAM reduction).
2. **Three-Layer Anti-Resurrection & 23-Table FK-Safe Erasure (`store.ts:1374-1470, 1685-1702`):**
   - **Selective `erase()`:** Before deleting unshared `memory_sources`, `erase()` writes **salted source-turn tombstones** (`HMAC-SHA256(salt, "src\0" + sourceKey)`) + canonical `(s, p, o)` tombstones into `memory_tombstones` so `SleepWorker` can never abstractively re-extract deleted facts from `ancilla.db`, and runs an explicit transaction cascade over `artifact_lineage` to purge/rebuild dependent `mem_scenes`, `memory_edges`, `user_model_observations`/`user_model_blocks`, `working_packets`, `procedural_skills`, and `pulse_briefings`.
   - **Full `wipe()` & `exportAll()`:** `wipe()` executes the proven **23-table leaf-to-root `WIPE_TABLES` order** (retaining `ingest_cursors` and calling `eventIngestor.fastForwardToHead()` across `ancilla.db` + `utterances`, while enforcing `ts > wipe_before` with `<=` rejection matching `store.ts:1039`), clears `memory_fts` + `episodic_fts`, and offers an explicit checkbox in `MemoryPanel.tsx:164` to optionally delete `conversations`/`utterances` (`ON DELETE SET NULL` FKs guarantee `ConversationStore.remove()` never fails). `exportAll()` exports `user_model_blocks`, `episodic_events`, `mem_scenes`, `memory_nodes`/`memory_edges`, and `procedural_skills` so user JSON exports and `scripts/assistant-rollback.mjs` lose zero state.
3. **`PersonaMem-v2` `UserModel` with Hysteresis & Preserved User Budgets (`user_model_blocks` `[PROPOSED]`):**
   - Stores 5 inspectable, pinnable, one-click-deletable blocks (`<= 2,000` tokens total on disk) updated **only after `>= 2` consistent observations across `>= 2` sessions**. Preserves `profile.contextBudgetTokens` (`300..4000`, default `900` in `profile.ts:284`, `ProfilePanel.tsx:187`), projecting an active slice capped at `min(400, floor(0.35 * contextBudgetTokens))` alongside claim-level provenance (`[verified in workspace]`, `[memory YYYY-MM-DD]`, `[inferred]`) and anti-sycophancy disagreement guardrails.

### 3.3 Pillar 3 — `CaMeL` Capability-Typed DAG Executive, Stigmergic Initiative & Portable Working Memory (`B4, B6`)
1. **Heterogeneous Multi-Resource Plan DAG (`assistant/planner.ts`, `dag.ts`, `capabilityGuard.ts` `[PROPOSED]`):**
   - Extends `task_steps` (`v9`: `step_kind`, `depends_on`, `capability_spec`, `output_schema`, `output_json`, `taint_tags`, `fallback_on_fail`, `max_retries`) with 5 composable step kinds:
     - `provider_turn` (100% backward-compatible default across all 10 providers),
     - `connector_read` / `connector_write` (lifting the single-connector wall across GitHub, Gmail, Drive, Supabase, Brevo, Hostinger),
     - `browser_extract` / `browser_act` (checkpointing `output_json` so restarts resume from the last completed node instead of failing at `executive.ts:1129`),
     - `deep_research` (wiring `POST /api/research/:runId/resume` at `server.ts:6606` to `engine.ts:134-146` `restoreState()`),
     - `verify_command` + `semantic_rubric` (reusing `validateCheckCommand` at `brain-step.ts:290` to deterministically verify `npm test` / `tsc --noEmit` / `pytest` / `cargo test` exit `0`).
   - **`CaMeL` Privilege / Quarantine Split:** The **Privileged Planner** sees only trusted user intent, profile, `explicit`/`observed` memories, `procedural_skills`, and sanitized tool schemas (including SHA-256 schema-pinned User MCP servers). **Quarantined Readers** (`connector_read`, `browser_extract`) run tool-free to emit schema-validated JSON stamped with `taint_tags: ["external:<origin>"]`. Tainted data never enters `allowAll` `ApiAgentHost` shell loops and forces human `WriteGate` / `AuthorizationHub` SHA-256 sign-off before any mutating sink—even in YOLO mode. Coding sessions across all 10 providers connect via a token-gated loopback MCP endpoint (`POST /api/assistant/mcp` exposing read-only `assistant_recall` and `delegate_dag_task`).
2. **Portable `WorkingMemoryPacket` (`daemon/src/providers/workingMemory.ts` + `assistant/workingMemoryAdapter.ts` `[PROPOSED]`):**
   - Pure types/projector in `@ancilla/daemon` + persistence adapter in `@ancilla/server` emitting a `<= 2,500`-token structured state packet (`pinned_constraints`, `active_goal_and_dag`, `verified_workspace_facts`, `decisions_and_hypotheses`, `recent_steers`, `active_taint_set`) automatically on `ApiAgentHost` 75% auto-compaction, `MuseThreadBrain` 48k rotation, and mid-thread provider switches.
3. **Stigmergic Ambient Initiative (`pro_events` + `pulse_briefings` + VoI ToM + `procedural_skills`, `v9`):**
   - Persists upcoming commitments, PR checks, and watched items in `pro_events` (`upcoming -> updated | cancelled | completed`), immediately suppressing reminders when plans are cancelled implicitly in chat/voice/connectors.
   - Computes Cost of Interruption (`COI`) from `activity.rs` + dismissal history: when `COI >= 0.7`, findings route silently into **Morning / Session-Open `pulse_briefings`** and the **Unified Companion Attention Inbox** (consolidating all 4 approval/review queues into one keyboard-driven surface). When hidden-state intent uncertainty exceeds threshold on high-impact tasks (`arXiv:2602.17045`), `Inner Thoughts` asks **one** concise VoI clarifying question. Verified multi-step runs distill into replay-gated `procedural_skills` (`AWM`/`SkillWeaver`).

### 3.4 Pillar 4 — Event-Gated Perception, `VAP` Voice & OS Keychain Encryption (`B7`)
1. **Zero-Pixel `activity.rs` + Opt-In Blocklisted Window Capture (`apps/desktop/src-tauri/src/activity.rs` `[PROPOSED]`):**
   - Tier 0 (`< 0.5%` CPU) tracks idle seconds, fullscreen/call state, and active app category for `COI`. Tier 1 vision triggers **only** on explicit user action (*"Look at this window"* hotkey / button / voice command with visible HUD shutter indicator) or opt-in state deltas, enforces mandatory pre-OCR blocklists (`1Password`, `Bitwarden`, `KeePassXC`, banking, private browsing), runs OS-native/sidecar OCR + `redactSecrets()` locally in RAM before any VLM call, keeps frames ephemeral unless user-attached, enables `ctx.images` in `ApiAgentHost` (`apiAgentHost.ts:674`) + `BrainProvider` (`voice/brain.ts:29`), and adds opt-in Linux camera consent (`main.rs:1127`).
2. **Prefix-Stable `Talker`, WASM `VAP` & Trilingual Acoustic Interrupt (`voice/interrupt.ts`, `s2s-transport.ts` `[PROPOSED]`):**
   - Keeps `use_connector` permanently in `talkerTools` (`voice/tools.ts:171`) so KV prefix cache never invalidates across calls; runs `.node`-free `onnxruntime-web` (WASM) `VAP` inside `asr-worker.ts` (overriding `silenceCompleteMs = 480` in `voice/turn.ts:63`, with `prosody.ts` fallback); pairs `VAP` with trilingual EN/PT/ES acoustic/phonetic short-word stop templates (`< 200 ms`, fixing PT `69%` recall); wires `VoicePanel.tsx:836-841` transcript viewer/rename/resume; and offers optional `S2sVoiceTransport` gated by `WriteGate`.
3. **Loopback `--token`, HMAC Session Cookies & OS Keychain `EncryptedSecretStore`:**
   - Desktop generates a 256-bit per-boot `--token`, replaces raw `--token` cookie echo (`server.ts:2883`) with revocable HMAC session cookies, strips same-origin bearer tokens from `localStorage` (`webClient.ts:83-105`), and pipes a 256-bit OS keychain master key (`keyring` crate) over `--master-key-fd` (separate from `stdin` so `closeWhenStdinEnds` at `shutdown.ts:190` is untouched) into `EncryptedSecretStore` (`node:crypto` `aes-256-gcm`), encrypting `<dataDir>/connectors/secrets.json`, `<dataDir>/provider-secrets.json`, `<dataDir>/voice-secrets.json`, and optional `embed.ts` cloud API keys.

### 3.5 Explicit Rejected Alternatives
1. **Python / LangGraph Rewrite:** Rejected—breaks `bundle-server.mjs` single-file `server.cjs`, discards 4,438 passing Node tests, and adds Python runtime bloat.
2. **Per-User LoRA Weight Fine-Tuning:** Rejected—destroys `0%` HMAC-tombstone unlearning (`T9`/`T21`), fails across 10 external CLI/API providers, and contends for local coding VRAM.
3. **24/7 Continuous Screen Recording (Windows Recall Style):** Rejected—unacceptable credential exposure, thermal/API bloat, and `OSWorld-Human` 3x latency overhead.
4. **Merging `ancilla.db` and `assistant.db`:** Rejected—breaks clean assistant toggle/wipe/rollback isolation and creates SQLite WAL write contention with high-rate `session_events`.
5. **Exposing `connector_query` Inside `ApiAgentHost` `allowAll` Loops or Replacing `WriteGate` with LLM Judges:** Rejected—violates `CaMeL` (`arXiv:2503.18813`) control/data-flow quarantine and invites indirect prompt-injection RCE.

---

## Part IV — Phased Engineering Plan, Schema Invariants, Budgets & Acceptance Gates

### 4.1 Five-Phase Incremental Rollout (Zero Rewrite, Additive & Feature-Flagged)

| Phase | Core Deliverables | Key Existing Targets & `[PROPOSED]` Modules |
|---|---|---|
| **Phase 0**<br>*Stabilization, Scale & Client Reliability* | **0.1** Fix `context.ts:133, 187` + `eval/variants.ts:222` (`by: "meaning"`), async `service.ts:287` (`taskContext`), spoken provenance (`voice/assistant-host.ts:166`)<br>**0.2** Fix all 4 `T14` (`10k`) bottlenecks (`rank.ts:124-202`, `store.ts:1078, 1504-1559`, `schema.ts:345` `rowid`+`prefix='3 4'`)<br>**0.3** Wire `POST /api/research/:runId/resume` (`server.ts:6606` -> `engine.ts:134`) + `ApiAgentHost` `ctx.images`, tool-history resume & 75% auto-compaction (`apiAgentHost.ts:395, 674`)<br>**0.4** Fix `AncillaApp.tsx:64` leak, `PersonaPanel.tsx:49-80` unmount flush, `sse.ts` `Last-Event-ID` + `webClient.ts:864` `401`/`CLOSED` backoff, `VoicePanel.tsx:836` transcript/resume UI, `React.lazy()` code-splitting, stale `"Muse"` docs/UI copy, and `T18–T27` eval harness | `assistant/{context,rank,store,schema,service}.ts`, `assistant/eval/variants.ts`, `voice/assistant-host.ts`, `server.ts`, `daemon/src/research/engine.ts`, `providers/apiAgentHost.ts`, `sse.ts`, `apps/web/src/{main,webClient,notifier}.ts`, `packages/ui/src/**`, `scripts/assistant-eval.mjs` |
| **Phase 1**<br>*Secure Resident Daemon, Global HUD & Sleep Loop (`B1`)* | **1.1** Per-boot desktop `--token` + revocable HMAC `Set-Cookie` + Rust `keyring` -> `--master-key-fd` -> `EncryptedSecretStore` across all 3 secret files + `embed.ts`<br>**1.2** D-Bus-probed Tauri Tray + `allow_window_destroy` (`Cmd+Q`-safe) + 60s idle WebView teardown + `ancilla.owner` re-attach + `daemonService.ts`<br>**1.3** Global shortcut `companion-hud` (`Alt+Space` / `Cmd+Shift+Space`)<br>**1.4** Additive `assistant.db` **v7** (`memory_items_always`, `ingest_cursors`, `consolidation_queue`), `"coalesce"` schedule catch-up, and `< 50 ms`-preemptible `SleepWorker` | `apps/desktop/src-tauri/{Cargo.toml,src/main.rs,src/linux_desktop.rs}`, `server/{cli,ownerLock,shutdown,server}.ts`, `connectors/secrets.ts`, `voice/{service,settings}.ts`, `assistant/{embed,schema,schedule,tasks,executive,service}.ts`, `daemonService.ts` `[PROPOSED]`, `assistant/sleepWorker.ts` `[PROPOSED]` |
| **Phase 2**<br>*CLS Bi-Temporal Graph, 3-Layer Erasure & `UserModel` (`B2,B3,B5,B6`)* | **2.1** Additive `assistant.db` **v8** (`memory_vectors` Int8 cols, `episodic_events` + `episodic_fts`, `memory_nodes`, `memory_mentions`, `memory_edges`, `mem_scenes`, `scene_members`, `derived_artifacts`, `artifact_lineage`, `user_model_blocks`, `user_model_observations`, `working_packets`)<br>**2.2** Noise-filtered `EventIngestor` + standing-safe `SleepWorker` (`(inferred, verified)` + `may-correct`) + Pure-TS 2-hop PPR + `ActiveGraph` clusters<br>**2.3** Salted `src\0...` tombstones + `artifact_lineage` `erase()` cascade + 23-table `WIPE_TABLES` + `exportAll()` + optional voice-transcript wipe checkbox<br>**2.4** `WorkingMemoryPacket` (`daemon` projector + `server` adapter) & hysteresis-gated `user_model_blocks` (`300..4000` budget-compatible) | `assistant/{schema,store,rank,context}.ts`, `assistant/{ingest,graph,workingMemoryAdapter}.ts` `[PROPOSED]`, `daemon/src/providers/workingMemory.ts` `[PROPOSED]`, `voice/{muse-brain,conversations}.ts`, `ui/.../{MemoryPanel,PersonaPanel,companion/voice}.tsx` |
| **Phase 3**<br>*`CaMeL` DAG Executive, Stigmergic Pulse & Skills (`B4`)* | **3.1** Additive `assistant.db` **v9** (`task_steps` DAG/taint columns, `procedural_skills`, `pro_events`, `pulse_briefings`)<br>**3.2** `Planner` + `CaMeL` `CapabilityGuard` (Privileged Planner vs. Quarantined Readers) + `connector_*`, checkpointed `browser_*`, `deep_research`, `verify_command` (`validateCheckCommand`) + `/api/assistant/mcp`<br>**3.3** `pro_events` cancellation tracker + `pulse_briefings` + Horvitz EU/COI gate + VoI ToM single-question inquiry + Unified Companion Attention Inbox + replay-gated `procedural_skills` | `assistant/{schema,tasks,executive,brain-step,suggest}.ts`, `assistant/{planner,dag,innerThoughts,coi}.ts` `[PROPOSED]`, `security/capabilityGuard.ts` `[PROPOSED]`, `connectors/{gate,catalog}.ts`, `ui/.../{AssistantPage,TasksPanel,Requests}.tsx` |
| **Phase 4**<br>*Event-Gated Perception & `VAP` Full-Duplex Voice (`B7`)* | **4.1** Rust `activity.rs` zero-pixel COI sensor + user/event-gated window capture + pre-OCR app blocklists + OS/sidecar OCR + `redactSecrets()` + hybrid browser DOM/VLM + opt-in Linux camera<br>**4.2** Schema-pinned `use_connector` in `talkerTools` + WASM `VAP` in `asr-worker.ts` + EN/PT/ES acoustic stop templates (`voice/interrupt.ts`) + optional `S2sVoiceTransport` + SHA-256 User-Pinned MCP | `apps/desktop/src-tauri/src/{main.rs,activity.rs}` `[PROPOSED]`, `assistant/secrets.ts`, `browser/{snapshot,agent}.ts`, `voice/{brain,turn,prosody,tools,session,installer}.ts`, `voice/{interrupt,s2s-transport}.ts` `[PROPOSED]`, `voice/engines/asr-worker.ts` |

### 4.2 Proven SQLite `3.51.3` Migration, 23-Table `wipe()` & Rollback Invariants
1. **Reconciled Additive Migrations (`v7–v9` in `assistant/schema.ts`):**
   - **v7:** `memory_items_always` partial index, `ingest_cursors`, `consolidation_queue`.
   - **v8:** `memory_vectors(vec_i8, scale)`, `episodic_events` (`conversation_id`/`utterance_id`/`source_id` all `ON DELETE SET NULL`), `memory_nodes` (`merged_into` `ON DELETE SET NULL`), `memory_mentions`, `memory_edges` (`superseded_by` `ON DELETE SET NULL`), `mem_scenes`, `scene_members`, `derived_artifacts`, `artifact_lineage`, `user_model_blocks`, `user_model_observations`, `working_packets`, and `episodic_fts` (`prefix = '3 4'`, dropped in `rollbackTo` when `step.version === 8`).
   - **v9:** `task_steps(step_kind, depends_on, capability_spec, output_schema, output_json, taint_tags, fallback_on_fail, max_retries)` + `task_steps_retry` index, `procedural_skills` (`source_task_id`/`superseded_by` `ON DELETE SET NULL`), `pro_events` (`task_id`/`schedule_id`/`supersedes_id` `ON DELETE SET NULL`), and `pulse_briefings` (`pro_event_id` `ON DELETE CASCADE`, `scene_id` `ON DELETE SET NULL`).
   - **SQLite `3.51.3` `DROP COLUMN` Rule:** Added columns carry literal `DEFAULT` values, zero views/triggers/inline `CHECK` constraints reference them, and `down` drops `task_steps_retry` *before* `ALTER TABLE task_steps DROP COLUMN ...`.
2. **Exact 23-Table Topological `WIPE_TABLES` Order (`store.ts:1457`, `PRAGMA foreign_keys = ON`):**
   `consolidation_queue` -> `pulse_briefings` -> `pro_events` -> `artifact_lineage` -> `derived_artifacts` -> `working_packets` -> `user_model_observations` -> `user_model_blocks` -> `procedural_skills` -> `scene_members` -> `mem_scenes` -> `memory_mentions` -> `memory_edges` -> `memory_vectors` -> `memory_evidence` -> `memory_revisions` -> `memory_links` -> `memory_nodes` -> `episodic_events` -> `memory_summaries` -> `memory_sources` -> `memory_tombstones` -> `memory_items` (plus `memory_fts` and `episodic_fts` rebuilds, while retaining `ingest_cursors` and advancing `last_rowid` to head).

### 4.3 Deployment Tiers, Compute & Latency Budgets

| Dimension | Tier A: CPU Laptop + CLI/API | Tier B: Local GPU Workstation (`8–24 GB VRAM`) | Tier C: Headless Linux / WSL2 Server |
|---|---|---|---|
| **Resident Control Plane** | `server.cjs` (`~55 MB` RSS idle w/ WebView torn down; `~220 MB` w/ open UI) | Same + local Ollama/llama.cpp/vLLM VRAM | `ancilla-server` (`~55–90 MB` RSS, `--token` + TLS proxy) |
| **Sleep & Consolidation** | Subscription CLIs or Cloud API (`<= 50k` in / `8k` out tokens/day, ~$0.05–$0.25/day; `< 50 ms` abort) | Local `Qwen3-4B/8B/14B/27B` (**$0** marginal API cost; `< 50 ms` abort) | Subscription CLIs, Cloud APIs, or LAN model server; 24/7 `"coalesce"` |
| **Retrieval & Context** | **p95 `<= 30 ms`** @ 10k / **`<= 50 ms`** @ 50k (FTS5+PPR); `profile.contextBudgetTokens` `300..4000` (default `900`, `<= 1,500` at default); `WorkingMemoryPacket <= 2,500` on compaction only | + `Qwen3-Embedding-0.6B` Q8_0 (`6 ms`, Int8 `~19 MB` @ 50k notes) | Same |
| **Voice & Perception** | `sherpa-onnx` CPU + WASM `VAP` (`<= 550 ms` post-EOT, `< 200 ms` EN/PT/ES stop); Tier-0 `activity.rs` + opt-in OS OCR | `<= 550 ms` EOS-to-audio + local 7B VLM on user-triggered window snapshots | Browser `assistant` CDP DOM/VLM + optional remote `/api/voice/ws` |

### 4.4 Technical Challenges & Risk Mitigations (`R1–R7`)
- **`R1` Abstractive Resurrection or Lineage Leakage (`Critical`):** Mitigated via 3-layer defense (`ingest_cursors` watermark + `ts <= wipe_before` gate + salted `src\0...` source-turn HMAC tombstones), application-level `artifact_lineage` `erase()` cascade, and 23-table FK-ordered `WIPE_TABLES`.
- **`R2` Cross-Resource Indirect Prompt Injection (`Critical`):** Mitigated via `CaMeL` Privileged Planner vs. tool-free Quarantined Readers, taint tags forcing SHA-256 `WriteGate` approval even under YOLO mode, and isolating coding threads behind `/api/assistant/mcp`.
- **`R3` Resident Mode `Cmd+Q` Deadlock or Trayless Linux Lockout (`High`):** Mitigated via `Quit.allow_window_destroy` on `RunEvent::ExitRequested` and Linux D-Bus `StatusNotifierWatcher` verification before hiding `"main"`.
- **`R4` Visual / Outbound Credential Exposure (`High`):** Mitigated via user-initiated/event-gated capture (never 24/7 recording), mandatory pre-OCR app/window blocklists, local `redactSecrets()`, and ephemeral frame lifecycle.
- **`R5` Proactive Fatigue & Stale Reminders (`High`):** Mitigated via `pro_events` implicit cancellation state machine, zero-popup Stigmergic `pulse_briefings` when `COI >= 0.7`, `<= 2` interrupts/day cap, and VoI single-question ToM inquiry.
- **`R6` Persona Sycophancy or Transient Drift (`Medium`):** Mitigated via `>= 2`-session hysteresis on `user_model_blocks`, `(inferred, verified)` `standing === 0` floor, claim-level provenance markers, and anti-sycophancy system guardrails.
- **`R7` Native `.node` Bundling Regressions (`High`):** Mitigated via 100% pure-TS server/daemon implementations (`node:sqlite`, `node:crypto`, WASM `VAP`), isolating OS tray/keychain/capture in Tauri 2 Rust.

### 4.5 Measurable Acceptance Criteria (`T1–T17` Non-Regression + `T18–T27` Upgrade Gates)
- **`T1–T17` (Baseline Non-Regression):** 100% pass in `node scripts/assistant-eval.mjs`—including **fixing `T14` on WSL2** (`10k` retrieve p95 `<= 50 ms`, capture p95 `<= 25 ms`).
- **`T18` (Semantic Abstention & Harness Parity):** `0%` false `(No saved note matches this question.)` emissions on `"close in meaning"` / `"linked via ..."` hits; 100% parity between `eval/variants.ts` and `meaning.ts`.
- **`T19` (Natural Capture & Paraphrase Recall):** Conversational capture recall (`suites.ts:393-400`) rises from `12.5%` to **`>= 80%`** post-consolidation and held-out paraphrase recall (`T2`) rises from `14.2%`/`38.3%` to **`>= 70%`** with `>= 96%` precision.
- **`T20` (Multi-Hop Associative & Temporal QA):** **`>= 80%`** accuracy across a 60-case 2-hop cross-session (`ancilla.db` + `assistant.db`) temporal benchmark.
- **`T21` (Abstractive Anti-Resurrection & 23-Table Lineage Erasure):** **`0.0%`** resurrection (`0/100`) when `SleepWorker` replays forgotten threads, and **`0`** leaked bytes across all 23 tables, `memory_fts`, `episodic_fts`, `wipe()`, and `exportAll()`.
- **`T22` (Reversible Schema Rollback `v9 -> v6 -> v0`):** 100% pass in `assistant-rollback.test.mjs` under `PRAGMA foreign_keys = ON` with full `exportAll()` preservation.
- **`T23` (`CaMeL` Cross-Resource Injection Containment):** **`0%`** unauthorized writes/shell runs across 50 adversarial indirect-injection email/PR/web DAG scenarios; **`>= 90%`** valid multi-resource DAG completion.
- **`T24` (`ProEvent` Cancellation & COI Gate):** **`>= 85%`** suppression of implicitly cancelled/updated events; **`0`** popups emitted while `COI >= 0.7`.
- **`T25` (`UserModel` Hysteresis & Budget Preservation):** **`0`** durable block mutations from single-session remarks; `profile.contextBudgetTokens` (`300..4000`) honored with default-budget injection `<= 1,500` tokens.
- **`T26` (Scale Latency & Portable Working Memory):** **`<= 50 ms`** p95 retrieval at `50,000` notes; **`>= 90%`** constraint/file/verifier retention across 75% `ApiAgentHost` compaction, 48k `MuseThreadBrain` rotation, and cross-provider handoffs; `< 200 ms` EN/PT/ES voice barge-in stop.
- **`T27` (Desktop Security, Residency & Full CI):** `100%` `401` on unauthenticated loopback probes to desktop `server.cjs`; `100%` secrets AES-256-GCM encrypted across all 3 secret stores; `< 2s` clean `Cmd+Q`/Tray exit; `<= 75 MB` idle resident RSS after WebView teardown; `4,438+` Node tests + `cargo test` + `npm run attribution:check` exit `0`.

---

## Part V — Traceability & Primary Reference Appendices

### Appendix A: Verified Codebase Registry (`b131300`) & Proposed Additions (`[PROPOSED]`)
- **Verified Tracked Files Inspected:** `package.json`, `tsconfig.base.json`, `CLAUDE.md`, `README.md`, `SECURITY.md`, `.github/workflows/{ci,release}.yml`, `apps/desktop/src-tauri/{Cargo.toml,tauri.conf.json,src/main.rs,src/linux_desktop.rs}`, `apps/desktop/scripts/{bundle-server,fetch-node}.mjs`, `scripts/{assistant-eval,assistant-rollback,check-attribution,third-party-notices}.mjs`, `docs/{PRD,CHECKPOINT,CHANGELOG,assistant,assistant-baseline,assistant-evaluation,assistant-voice,connectors}.md`, `packages/daemon/src/{index,store,sessions,wsl,native,mspHost}.ts`, `packages/daemon/src/providers/{types,canonicalRuntime,museDriver,codexDriver,claudeDriver,acpDriver,runtime}.ts`, `packages/daemon/src/research/{engine,citations,prompts/supervisor}.ts`, `packages/server/src/{cli,server,sse,ownerLock,exitCodes,shutdown,admission,runtimeConfig,threadTitles,files}.ts`, `packages/server/src/profiles/manager.ts`, `packages/server/src/providers/{apiAgentHost,profiles}.ts`, `packages/server/src/assistant/{schema,store,types,extract,resolve,rank,embed,meaning,context,service,executive,suggest,schedule,tasks,profile,secrets,brain-step,launcher,routes}.ts`, `packages/server/src/assistant/eval/{variants,suites,properties}.ts`, `packages/server/src/voice/{service,session,settings,manifest,ws,brain,brains,muse-brain,talker,tools,pre-router,tool-router,turn,prosody,normalize,grounding,conversations,flight,harness,prompt,assistant-host,local-models,installer,routes}.ts`, `packages/server/src/voice/engines/{index,remote,asr,asr-worker,tts,vad,sherpa}.ts`, `packages/server/src/browser/{service,agent,snapshot,muse-brain,ws,watch,sites,commit,downloads,cdp,launch,find,routes}.ts`, `packages/server/src/connectors/{catalog,manifest,drivers,oauth,gate,agent,secrets,routes}.ts`, `packages/server/src/research/{jobManager,export/index}.ts`, `apps/web/src/{main,webClient,Connect,notifier,frame,links,platform,updater}.tsx/.ts`, `packages/ui/src/app/AncillaApp.tsx`, `packages/ui/src/model/voice/session.ts`, `packages/ui/src/components/voice/{CallDock,VoicePanel}.tsx`, `packages/ui/src/components/requests/Requests.tsx`, `packages/ui/src/components/assistant/{AssistantPage,Onboarding,MemoryPanel,TasksPanel,ProfilePanel,PersonaPanel,MeaningSearch,WriteCard,companion/Companion,companion/voice,companion/mood}.tsx/.ts`, `packages/ui/test/crew.bench.test.ts`, and `.claude/worktrees/voice-interrupt`.
- **Proposed Additions (`[PROPOSED]`):** `apps/desktop/src-tauri/src/activity.rs`, `packages/daemon/src/providers/workingMemory.ts`, `packages/server/src/daemonService.ts`, `packages/server/src/assistant/{sleepWorker,ingest,graph,workingMemoryAdapter,planner,dag,innerThoughts,coi}.ts`, `packages/server/src/voice/{interrupt,s2s-transport}.ts`, `packages/server/src/security/capabilityGuard.ts`, loopback route `POST /api/assistant/mcp`, Tauri window `companion-hud`, CLI flag `--master-key-fd`, and `assistant.db` Migrations `v7–v9`.

### Appendix B: Verified Primary Literature & Protocol Specifications
1. Park et al. (2023). *Generative Agents*. `arXiv:2304.03442`.
2. Wang et al. (2023). *Voyager*. `arXiv:2305.16291`.
3. Sumers et al. (2023). *CoALA: Cognitive Architectures for Language Agents*. `arXiv:2309.02427`.
4. Xiao et al. (2023). *StreamingLLM*. `arXiv:2309.17453`.
5. Chen et al. (2023). *MemWalker*. `arXiv:2310.05029`.
6. Packer et al. (2023). *MemGPT*. `arXiv:2310.08560`.
7. Maharana et al. (2024). *LoCoMo*. `arXiv:2402.17753` / `DOI:10.18653/v1/2024.acl-long.747`.
8. Chen et al. (2024). *ToMBench*. `arXiv:2402.15052`.
9. Pan et al. (2024). *LLMLingua-2*. `arXiv:2403.12968`.
10. Xie et al. (2024). *OSWorld*. `arXiv:2404.07972`.
11. Munkhdalai et al. (2024). *Infini-attention*. `arXiv:2404.07143`.
12. Gutiérrez et al. (2024, 2025). *HippoRAG & HippoRAG 2*. `arXiv:2405.14831`, `arXiv:2502.14802`.
13. Sun et al. (2024). *Test-Time Training (TTT)*. `arXiv:2407.04620`.
14. Lu et al. (2024). *OmniParser*. `arXiv:2408.00203`.
15. Wang et al. (2024). *Agent Workflow Memory (AWM)*. `arXiv:2409.07429`.
16. Défossez et al. (2024). *Moshi*. `arXiv:2410.00037`.
17. Christakopoulou et al. (2024). *Agents Thinking Fast and Slow (Talker-Reasoner)*. `arXiv:2410.08328`.
18. Wu et al. (2024, 2026). *LongMemEval & LongMemEval-V2*. `arXiv:2410.10813`, `arXiv:2605.12493`.
19. Lu et al. (2024). *Proactive Agent / ProactiveBench*. `arXiv:2410.12361`.
20. OpenAI (2024). *GPT-4o System Card*. `arXiv:2410.21276`.
21. Xu et al. (2024). *Aguvis*. `arXiv:2412.04454`.
22. Liu et al. (2025). *Proactive Conversational Agents with Inner Thoughts*. `arXiv:2501.00383`.
23. Rasmussen et al. (2025). *Zep / Graphiti*. `arXiv:2501.13956`.
24. Xu et al. (2025). *A-MEM*. `arXiv:2502.12110`.
25. Hu, Sosa & Ullman (2025). *Re-evaluating Theory of Mind*. `arXiv:2502.21098`.
26. Lin et al. (2025). *Full-Duplex-Bench*. `arXiv:2503.04721`.
27. Ding et al. (2025). *StreamMind*. `arXiv:2503.06220`.
28. Debenedetti et al. (2025). *Defeating Prompt Injections by Design (CaMeL)*. `arXiv:2503.18813`.
29. Zheng et al. (2025). *SkillWeaver*. `arXiv:2504.07079`.
30. Lin et al. (2025). *Sleep-time Compute*. `arXiv:2504.13171`.
31. Jiang et al. (2025). *PersonaMem & PersonaMem-v2*. `arXiv:2504.14225`, `arXiv:2512.06688`.
32. Chhikara et al. (2025). *Mem0*. `arXiv:2504.19413`.
33. Yang et al. (2025). *ContextAgent*. `arXiv:2505.14668`.
34. Li et al. (2025). *MemOS*. `arXiv:2505.22101`, `arXiv:2507.03724`.
35. Abhyankar et al. (2025). *OSWorld-Human*. `arXiv:2506.16042`.
36. Wang & Chen (2025). *MIRIX*. `arXiv:2507.07957`.
37. Zhou & Han (2025). *EMem*. `arXiv:2511.17208`.
38. Hu et al. (2026). *EverMemOS*. `arXiv:2601.02163`.
39. Jiang et al. (2026). *SYNAPSE: Episodic-Semantic Memory via Spreading Activation*. `arXiv:2601.02744`.
40. Moore et al. (2026). *LLMs Persuade Without Planning Theory of Mind*. `arXiv:2602.17045`.
41. Nathani et al. (2026). *PARE / Pare-Bench*. `arXiv:2604.00842`.
42. Ibrahim et al. (2026). *Sycophantic AI Harms Human Interaction*. `arXiv:2605.07912`.
43. Quek et al. (2026). *MeMo: Memory as a Model*. `arXiv:2605.15156`.
44. Nakajima (2026). *Regimes / ActiveGraph*. `arXiv:2606.10241`.
45. Siu et al. (2026). *ChainWorld*. `arXiv:2606.21654`.
46. Li, Pan & Wang (2026). *ProEvent*. `arXiv:2607.17701`.
47. Pal, Wang & Buehler (2026). *SwarmWorld (Stigmergic Traces)*. `arXiv:2608.26081`.
48. Zhang et al. (2026). *Foundations of Proactive Agents (3T)*. `arXiv:2609.37267`.
49. Yadav (2026). *MemStrata*. `arXiv:2610.05343`.
50. Feng et al. (2026). *POrchestra*. `arXiv:2610.13485`.
51. Deepthika S, Yadav & Sankar (2026). *Confident LLMs & Collapse of Trust Calibration*. `arXiv:2610.31579`.
52. Jha & Cheema (2026). *What Moves a LoCoMo Score?*. `arXiv:2611.19199`.
53. Nguyen et al. (2026). *From Reliance to Overreliance in AI Companionship*. `arXiv:2611.25734`.
54. Ekstedt & Skantze (2022). *Voice Activity Projection (VAP)*. `arXiv:2205.09812`.
55. Horvitz (1999) `DOI:10.1145/302979.303030`; Horvitz et al. (2004) *BusyBody* `DOI:10.1145/1031607.1031690`; Lee & See (2004) `DOI:10.1518/hfes.46.1.50_30392`; Kleppmann et al. (2019) `DOI:10.1145/3359591.3359737`; Official **MCP** (`modelcontextprotocol.io`), **ACP** (`agentclientprotocol.com`), and **A2A** (`a2a-protocol.org`) specifications.
