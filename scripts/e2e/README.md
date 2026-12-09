# Ancilla 4-Tier E2E Test Suite & 7-Model Benchmark

Self-contained Node.js (`>= 22`) ESM opaque-box test suite and 7-model benchmark harness covering Ancilla's runtime, mesh proxy, local model optimization, compaction, toolset, security boundaries, and web UI.

## Directory Layout

- `matrix.manifest.json` — Authoritative manifest of 243 tests (`105` Tier 1, `105` Tier 2, `24` Tier 3, `9` Tier 4) across features `F01`–`F20`.
- `run.mjs` — Unified test orchestrator (`--mode mock|live|ui|all`, `--tier 1|2|3|4|all`, `--feature F01..F20`, `--id <id>`, `--list`, `--json`, `--md`).
- `benchmark.mjs` — Grouped 7-model live benchmark (`--out`, `--md`, `--compare`, `--models`, `--with-ui`, `--no-ui`, `--skip-compaction`).
- `lib/config.mjs` — CLI parsing, loopback proxy env scrubbing (`NO_PROXY=127.0.0.1,localhost`), live auth token loaders, and local model catalog metadata.
- `lib/contracts.mjs` — Manifest validation, registry parity verification, incremental SSE stream parser, usage extractor, and compaction/session-leak assertions.
- `lib/report.mjs` — JSON and Markdown summary writers for both E2E runs and BEFORE/AFTER benchmark comparisons.
- `lib/mock-upstream.mjs` — Programmable `node:http` server supporting OpenAI (`/v1/chat/completions`, `/v1/responses`, `/v1/chat/count_tokens`, `/v1/embeddings`), Anthropic (`/v1/messages`, `/v1/messages/count_tokens`), and Google Gemini (`generateContent`/`streamGenerateContent`), including 1-char chunk splitting, `<tool_call>` / `<function=...>` tags, `400`/`429`/`502`/`503`, stalls, and request payload capture.
- `lib/server-harness.mjs` — Isolated `AncillaServer` and `cli.js` launchers, live `:8787` API/SSE client with strict session/project cleanup, and compiled `dist/` loaders.
- `lib/fake-cli.mjs` — Temporary executable stdio fakes for ACP, Claude CLI, and Codex CLI protocols.
- `lib/ui-cdp.mjs` — Zero-dependency headless Chromium CDP driver via Node 22 global `WebSocket`, tracking console errors, uncaught exceptions, and HTTP >= 500 responses.
- `fixtures/` — Synthetic `workspace-sample` project and `html-ssrf-pages.json` security/HTML-to-Markdown test payloads.
- `tiers/` — Tier 1–4 test implementations (`tier1-features.test.mjs`, `tier2-boundaries.test.mjs`, `tier3-pairwise.test.mjs`, `tier4-scenarios.test.mjs`).

## Usage

```bash
# List all manifested tests
node scripts/e2e/run.mjs --list

# Run deterministic mock suite (isolated servers, mock upstreams, fake CLIs, isolated CDP UI)
node scripts/e2e/run.mjs --mode mock --tier all --json /tmp/e2e-mock.json --md /tmp/e2e-mock.md

# Run live tests against http://127.0.0.1:8787 and http://127.0.0.1:8888
node scripts/e2e/run.mjs --mode live --tier all --require-live

# Run UI CDP tests
node scripts/e2e/run.mjs --mode ui

# Run grouped 7-model benchmark (starts with currently resident GGUF group to avoid swap thrashing)
node scripts/e2e/benchmark.mjs --out /tmp/bench-before.json --md /tmp/bench-before.md
node scripts/e2e/benchmark.mjs --out /tmp/bench-after.json --md /tmp/bench-after.md --compare /tmp/bench-before.json
```

## Isolation & Safety Guarantees

- Loopback requests always scrub `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` and pin `NO_PROXY=127.0.0.1,localhost,::1`.
- Auth tokens are read from `/home/calderon/.local/share/ancilla-server/auth.token` and never printed to stdout or reports.
- Live runs and benchmarks delete every created temporary session (`DELETE /api/sessions/:id`) and temporary project (`DELETE /api/projects`) in `finally` hooks and assert zero session count drift.
- Test scripts never restart `ancilla-server.service` or `unsloth-studio.service` and never modify `studio.db`.
