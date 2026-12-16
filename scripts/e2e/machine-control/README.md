# Ancilla Machine-Control E2E Suite

Self-contained Node.js (`>= 22`) ESM opaque-box 4-tier end-to-end verification suite covering Ancilla's Machine-Control capabilities (`F01`–`F10`) across Assistant, Thread (`ApiAgentHost`), MCP (`/api/assistant/mcp`), OS control, Safety/Emergency Stop, and isolated Xvfb GTK 3 GUI automation.

## Directory Layout

```
scripts/e2e/machine-control/
├── README.md
├── run.mjs                        # CLI test runner & parity enforcer
├── matrix.manifest.json           # Declarative 134-test matrix (F01–F10)
├── fixtures/
│   ├── gtk3_target_app.py         # Real GTK 3 / AT-SPI2 / X11 fixture window
│   └── workspace-sample/          # Synthetic ESM workspace for OS/FS/Thread tests
├── lib/
│   ├── config.mjs                 # CLI arg parser, proxy scrubber, cleanup scope
│   ├── contracts.mjs              # Manifest, parity, SSE, HTTP/MCP/Receipt contracts
│   ├── mock-openai.mjs            # Local 127.0.0.1:0 OpenAI SSE & JSON mock server
│   ├── report.mjs                 # JSON & Markdown report writers + summary printer
│   ├── server-harness.mjs         # Isolated AncillaServer(:0) + Assistant/Thread/MCP client
│   └── xvfb-fixture.mjs           # Ephemeral xvfb-run + dbus-run-session + xfwm4 launcher
└── tiers/
    ├── tier1-features.test.mjs    # 54 tests (F01–F10 core features)
    ├── tier2-boundaries.test.mjs  # 54 tests (F01–F10 boundaries & negative paths)
    ├── tier3-pairwise.test.mjs    # 16 pairwise cross-feature interaction tests
    └── tier4-scenarios.test.mjs   # 10 multi-step real-world scenarios
```

## Prerequisites

- **Node.js `>= 22`**
- **Built server artifacts**:
  ```bash
  npm run build --workspace @ancilla/daemon --workspace @ancilla/ui --workspace @ancilla/server
  ```
- **Linux GUI prerequisites** (for `--mode gui` and `--mode all`):
  - `xvfb-run`, `Xvfb`, `dbus-run-session`, `xfwm4`
  - `python3` with PyGObject (`gi`: `Gtk 3.0`, `Gdk 3.0`, `Atspi 2.0`, `Wnck 3.0`)

## Usage

Always prefix local runs with loopback `NO_PROXY` bypass:

```bash
# List all 134 tests in the manifest
NO_PROXY=127.0.0.1,localhost,::1 no_proxy=127.0.0.1,localhost,::1 \
  node scripts/e2e/machine-control/run.mjs --list

# Enforce strict 1:1 parity across all 4 tier files
NO_PROXY=127.0.0.1,localhost,::1 no_proxy=127.0.0.1,localhost,::1 \
  node scripts/e2e/machine-control/run.mjs --list --strict-parity

# Run non-GUI mock suite
NO_PROXY=127.0.0.1,localhost,::1 no_proxy=127.0.0.1,localhost,::1 \
  node scripts/e2e/machine-control/run.mjs --mode mock

# Run isolated Xvfb + GTK3 GUI tests
NO_PROXY=127.0.0.1,localhost,::1 no_proxy=127.0.0.1,localhost,::1 \
  node scripts/e2e/machine-control/run.mjs --mode gui

# Run full suite (mock + gui + live) with JSON & Markdown reports
NO_PROXY=127.0.0.1,localhost,::1 no_proxy=127.0.0.1,localhost,::1 \
  node scripts/e2e/machine-control/run.mjs --mode all --tier all \
    --json artifacts/mc-e2e-report.json --md artifacts/mc-e2e-report.md
```

### CLI Options

| Flag | Description | Default |
|---|---|---|
| `--mode <mock\|live\|gui\|all>` | Execution mode filter | `mock` |
| `--tier <1\|2\|3\|4\|all>` | Tier filter | `all` |
| `--feature <F01..F10>` | Filter tests covering a feature | none |
| `--id <test-id>` | Run a single test ID | none |
| `--target <url>` | Live Ancilla server URL | `http://127.0.0.1:8787` |
| `--token <token>` | Bearer token override for live mode | `~/.local/share/ancilla-server/auth.token` |
| `--require-live` | Fail if any test reports `SKIP` or `GATED_UNVERIFIED` | `false` |
| `--list` | Validate manifest and list matching tests | `false` |
| `--strict-parity` | Require all 4 tier modules present with 1:1 parity | `false` |
| `--json <path>` | Write JSON report | none |
| `--md <path>` | Write Markdown report | none |
| `--help`, `-h` | Print CLI help | `false` |

## Feature Coverage Matrix (134 Tests)

| Feature | Scope | Tier 1 | Tier 2 | Tier 3 | Tier 4 |
|---|---|---:|---:|---:|---:|
| `F01` | Screen & Multi-Display Perception | 5 | 5 | ✓ | ✓ |
| `F02` | AX Perception & Semantic Actions | 5 | 5 | ✓ | ✓ |
| `F03` | Mouse & Pointer Automation | 6 | 5 | ✓ | ✓ |
| `F04` | Keyboard & Bulk Input | 5 | 5 | ✓ | ✓ |
| `F05` | Window & Application Control | 5 | 5 | ✓ | ✓ |
| `F06` | Clipboard Read/Write (Text & Image) | 5 | 5 | ✓ | ✓ |
| `F07` | OS-Level Shell, FS, Process & System Control | 6 | 6 | ✓ | ✓ |
| `F08` | `wait_for`, `batch` Macros & Receipts | 5 | 5 | ✓ | ✓ |
| `F09` | Safety Gate, Emergency Stop & Lease Arbitration | 6 | 7 | ✓ | ✓ |
| `F10` | Built-in Assistant, Thread & MCP Integration | 6 | 6 | ✓ | ✓ |
| **Total** | | **54** | **54** | **16** | **10** |

## Isolation & Proxy Hygiene

- **Server isolation**: Each test boots an ephemeral `AncillaServer` bound to `127.0.0.1:0` with temporary `dataDir` and `home`, `dataDirLock: false`, `localRuntime: null`, `mdns: false`, and `companionTls: false`.
- **Display isolation**: GUI tests launch an ephemeral `xvfb-run -a -s "-screen 0 1280x800x24" dbus-run-session` environment with `xfwm4` and `gtk3_target_app.py`, leaving host display `:1` untouched and reaping entire process groups on teardown.
- **Proxy scrubbing**: `lib/config.mjs` removes `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` variants and pins `127.0.0.1,127.0.0.2,localhost,::1` in `NO_PROXY`/`no_proxy`.
- **Live service safety**: System `ancilla-server.service` (`:8787`) is never touched unless `--mode live` or `--mode all` is explicitly run, and auth/MCP tokens are never printed to logs or reports.
