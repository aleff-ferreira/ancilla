# Ancilla Workspace Rules

Ancilla is Aleff Ferreira Francisco's project. These rules apply to every change, test run, and proposal in this repository.

## Commits, Attribution, and Prose

- Every commit carries a single author and committer: `Aleff Ferreira Francisco <146892275+aleff-ferreira@users.noreply.github.com>`. Never pass `--author` or `--no-verify`.
- Never add `Co-Authored-By`, `Signed-off-by`, "Generated with", or any line naming an AI model or coding tool in commit messages, pull requests, release notes, comments, or documentation (including naming tool-specific instruction files in commit messages). Run `npm run attribution:check` to verify.
- Write commit messages, documentation, and comments in clear, direct American technical prose: an imperative subject line and a concise body explaining why the change was made.

## Build and Test Workflow

- Build and test the Node/Web workspaces directly:
  `npm run build --workspace @ancilla/daemon --workspace @ancilla/ui --workspace @ancilla/server && npm run build --workspace @ancilla/web && npm test`
- Do not run root `npm run build` unless `cargo` and Tauri desktop prerequisites are installed (`tauri build` requires the Rust toolchain).
- `tsc` does not prune removed outputs: when deleting or renaming a test file, also delete its compiled `dist/test/*.test.js` artifact so stale tests do not keep running.

## Packaging and Architectural Invariants

- **Zero Node `.node` native addons:** `apps/desktop/scripts/bundle-server.mjs` compiles `server.cjs` and its workers (`asr-worker.cjs`, `compute-worker.cjs`) as single-file `esbuild` CommonJS bundles targeting pinned Node.js `v22.23.2`. Never add native `.node` addons to `@ancilla/daemon` or `@ancilla/server`; keep server/daemon logic in pure TypeScript + Node built-ins (`node:sqlite`, `node:crypto`, `node:worker_threads`), and place OS-native integrations in Tauri 2 Rust (`apps/desktop/src-tauri/src/`) or external checksum-verified sidecars.
- **Package dependency direction:** `@ancilla/server` depends on `@ancilla/daemon`, never the reverse.
- **Database isolation and reversible migrations:** Keep `ancilla.db` (`packages/daemon/src/store.ts`) and `assistant.db` (`packages/server/src/assistant/schema.ts`) separate. Every `assistant.db` migration must be strictly additive inside transactions and define an explicit `down` rollback verified via `scripts/assistant-rollback.mjs` (dropping dependent indexes/triggers before tables or columns).
- **Cryptographic erasure and soft-delete cascade:** `MemoryStore.erase()` (`packages/server/src/assistant/store.ts`) soft-deletes rows (`UPDATE memory_items SET status = 'deleted'`), so SQL `ON DELETE CASCADE` on `memory_items` only fires during hard `wipe()`. Any new derived memory, graph, summary, or skill table must implement explicit application-level erasure inside `MemoryStore.erase()` and enforce `wipe_before` plus `memory_tombstones` checks during ingestion and consolidation.
