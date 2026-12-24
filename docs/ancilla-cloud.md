# Ancilla Cloud Architecture, Due Diligence, and Operations Guide

Ancilla Cloud evolves Ancilla from a laptop-bound application into a permanently available, private, self-maintaining personal AI infrastructure without rebuilding or duplicating existing desktop, web, or Android companion subsystems.

## 1. Authenticated Google Cloud Due Diligence (Verified 2026-11-27)

All findings below were verified directly through authenticated Google Cloud APIs using active Application Default Credentials (`%APPDATA%\gcloud\application_default_credentials.json`) and Google's official remote MCP servers. No subscription credits, permissions, or API states were assumed.

### Identity, Billing Account, and Projects

| Resource | Verified State | Notes |
| --- | --- | --- |
| Authenticated Identity | `you@example.com` (verified, ADC `cloud-platform` scope) | Windows `gcloud auth list` is empty (`[]`); ADC is active with `quota_project_id = example-project-b`. |
| Billing Account | `billingAccounts/XXXXXX-XXXXXX-XXXXXX` (`My Billing Account`) | `open: true`, `currencyCode: GBP`, IAM role: `roles/billing.admin`. |
| Project `example-project-a` (`Gemini`, `#000000000001`) | `ACTIVE`, `roles/owner`, **billing enabled** | Linked to `XXXXXX-XXXXXX-XXXXXX`. `compute.googleapis.com` is **DISABLED**; `serviceusage.googleapis.com` is **DISABLED**; 0 GCS buckets. |
| Project `example-project-b` (`personal-mode-app`, `#000000000002`) | `ACTIVE`, `roles/owner`, **billing disabled** | 44 APIs enabled (BigQuery, Drive/Gmail/Workspace MCPs, Colab, Developer Knowledge, Storage, Logging, Monitoring). `compute.googleapis.com` is **DISABLED**; 0 GCS buckets. |
| Project `example-project-c` (`Sentinel Backup`, `#000000000003`) | `ACTIVE`, `roles/owner`, **billing disabled** | 25 APIs enabled (Storage, Drive, BigQuery, Logging, Monitoring). `compute.googleapis.com` is **DISABLED**; 0 GCS buckets. |
| Billing Budgets API | `billingbudgets.googleapis.com` **DISABLED** | Existing budgets could not be queried without enabling the API. |
| Tailscale (Local Laptop) | Installed, `BackendState: NoState` | Daemon needs interactive sign-in (`tailscale up`) on laptop, phone, and cloud VM. |
| Local Terraform CLI | Not installed locally | Reproducible Terraform HCL is authored under `infra/gcp/terraform/` and ready once Terraform is installed or run from Cloud Shell. |

### Google AI Ultra Credits Verification Limit

Verified from official Google Developer Program documentation (`documents/developers.google.com/profile/help/benefits` via `https://developerknowledge.googleapis.com/mcp`):

- Google One AI plans provide monthly Google Cloud & GenAI credits:
  - **Google AI Pro:** `$10 USD / month`
  - **Google AI Ultra 5x:** `$40 USD / month`
  - **Google AI Ultra 20x:** `$100 USD / month`
- Monthly credits follow the **monthly anniversary of the date Google One developer benefits were first claimed** in the Google Developer Program (`https://me.developers.google.com/benefits`), not the calendar month. Credits are issued in USD and converted into the billing account's local currency (`GBP` on `XXXXXX-XXXXXX-XXXXXX`).
- **Unverifiable via API:** Google Cloud Billing v1 REST API does **not** expose promotional credit balances, active Google AI Ultra sub-tier (5x vs 20x), or credit expiration dates programmatically. Confirm your exact credit balance and anniversary date at `https://me.developers.google.com/benefits` and Google Cloud Console -> Billing -> Credits before provisioning billable resources.

### Verified Google Compute Engine MCP Capabilities (`https://compute.googleapis.com/mcp`)

Live JSON-RPC `initialize` and `tools/list` against `https://compute.googleapis.com/mcp` returned **29 tools** (requires `X-Goog-User-Project` header with ADC user credentials):

- **23 Read-Only Tools:** `list_instances`, `get_instance_basic_info`, `list_instance_attached_disks`, `list_disks`, `get_disk_basic_info`, `get_disk_performance_config`, `list_machine_types`, `list_accelerator_types`, `list_images`, `list_snapshots`, `list_instance_templates`, `get_instance_template_basic_info`, `get_instance_template_properties`, `get_zone_operation`, `list_instance_group_managers`, `get_instance_group_manager_basic_info`, `list_managed_instances`, `list_reservations`, `get_reservation_basic_info`, `get_reservation_details`, `list_commitments`, `get_commitment_basic_info`, `list_commitment_reservations`.
- **6 Mutation Tools:** `create_instance`, `delete_instance`, `start_instance`, `stop_instance`, `reset_instance`, `set_instance_machine_type`.
- **Critical Schema Limitations Discovered:**
  1. `create_instance` only accepts `project`, `zone`, `name`, `machineType`, `imageFamily`, `imageProject`, `guestAccelerators`, and `maintenancePolicy`. It **cannot** configure custom VPCs, no-external-IP interfaces, dedicated least-privilege service accounts, Shielded VM, OS Login, startup scripts, custom disks, or labels.
  2. Omitting `machineType` in `create_instance` silently defaults to **`e2-medium`** (~$24.46/mo in US, ~$31.51/mo in London).
  3. Compute Engine MCP has **no** firewall, VPC, IAM, or snapshot-creation tools.
- **Architectural Consequence:**
  - **Primary Ancilla Cloud host, private VPC, default-deny firewall, persistent data disk, least-privilege IAM, GCS backup bucket, and monitoring** MUST be provisioned reproducibly via Terraform (`infra/gcp/terraform/`).
  - **Google Compute Engine MCP** is integrated cleanly as Ancilla's curated `google_compute` connector for read-only fleet inspection and strictly gated ephemeral worker VM lifecycle (`ancilla-worker-*` only).

### Verified Regional Pricing (Cloud Billing Catalog API `6F81-5844-456A` & `95FF-2EF5-5EA1`, USD, 730 h/mo)

| Configuration (730 h/mo) | `us-east1` / `us-central1` / `us-west1` | `europe-west2` (London) | `southamerica-east1` (Sao Paulo) |
| --- | ---: | ---: | ---: |
| `e2-micro` (0.25 vCPU billed / 1 GiB RAM) | **$0.00/mo** (Always Free; $6.11 list) | $7.88/mo | $9.71/mo |
| `e2-small` (0.5 vCPU billed / 2 GiB RAM) | **$12.23/mo** | $15.75/mo | $19.41/mo |
| `e2-medium` (1.0 vCPU billed / 4 GiB RAM) | **$24.46/mo** | $31.51/mo | $38.82/mo |
| `e2-standard-2` (2.0 vCPU / 8 GiB RAM) | $48.92/mo | $63.02/mo | $77.64/mo |
| `pd-standard` 30 GiB (10 GiB boot + 20 GiB data) | **$0.00/mo** (30 GiB Always Free, then $0.04/GiB-mo) | $1.44/mo ($0.048/GiB) | $1.80/mo ($0.06/GiB) |
| `pd-balanced` 30 GiB | $3.00/mo ($0.10/GiB) | $3.60/mo ($0.12/GiB) | $4.50/mo ($0.15/GiB) |
| Standard External IPv4 (ephemeral, 1 VM) | **$0.00–$0.12/mo** (first 721 h/mo free, then $0.005/h) | $0.00–$0.12/mo | $0.00–$0.12/mo |
| GCS Standard Storage (5 GiB backups) | **$0.00/mo** (5 GiB US Always Free, then $0.02/GiB-mo) | $0.12/mo ($0.023/GiB) | $0.18/mo ($0.035/GiB) |
| Disk Snapshots | $0.05/GiB-mo | $0.057/GiB-mo | $0.08/GiB-mo |

## 2. Measured Resource Consumption & Architecture Selection

Measured on Linux x64 Node.js `v22.23.2` (`node scripts/cloud/benchmark.mjs`) running `ancilla-server` in `--cloud-mode --require-master-key --workspace-root`:

- **Cold boot:** `365.2 ms`
- **Idle memory (`VmRSS`):** `117.0 MiB`
- **Loaded memory (after 100-turn batch commit + 200-utterance/10-memory delta pull):** `134.7 MiB` RSS (`39.8 MiB` V8 heap)
- **100-turn offline batch commit (with episodic memory extraction):** `1194.0 ms` (~11.9 ms/turn including SQLite WAL transaction, FTS5, and episodic ingest)
- **100-turn duplicate replay deduplication:** `4.6 ms`
- **Full delta pull (200 utterances + 10 extracted memories):** `9.0 ms`
- **Live hot encrypted `VACUUM INTO` backup (both SQLite DBs + AES-256-GCM):** `54.8 ms`
- **Encrypted backup verification (`PRAGMA integrity_check` + SHA-256 + GCM):** `13.2 ms`
- **Full disaster-recovery restore:** `14.8 ms`

### Candidate Evaluation

1. **Selected Production Default: Single Always-On `e2-small` in `us-east1-b` + Separate 20 GiB `pd-standard` Data Disk (`~$12.35/mo` / `~£9.80/mo`)**
   - Preserves Ancilla's transactional local SQLite (`assistant.db` + `ancilla.db`), FTS5 search, persistent SSE/WebSocket voice streams, resident `SleepWorker`, and task scheduler with zero architecture rewrite.
   - Fits comfortably inside both Google AI Ultra 5x (`$40/mo`) and Ultra 20x (`$100/mo`) monthly credits while leaving `$27–$87/mo` headroom for Gemini API calls and occasional ephemeral worker VMs.
   - Leaves ~1.4 GiB RAM headroom above Debian 12 + Tailscale + Ancilla Cloud (`~134 MiB` RSS).
2. **Ultra-Low-Cost / Always-Free Profile: `e2-micro` in `us-east1-b` + 20 GiB `pd-standard` (`~$0.05–$0.12/mo`)**
   - Viable for single-user memory/continuity/sync/schedules using cloud LLM APIs (`~450–550 MiB` total OS + Tailscale + Ancilla), provided Ops Agent is disabled and 1 GiB zram swap is enabled. Tight if spawning headless browser or local model workloads.
3. **Rejected as Primary Host: Cloud Run**
   - Stateless scale-to-zero containers cannot hold persistent local SQLite WAL files (`assistant.db` + `ancilla.db`) across restarts without migrating to Cloud SQL (`$10–$50+/mo`) and rewriting local SQLite/FTS5 semantics, while adding cold-start jitter to real-time interruptible voice WebSockets.

## 3. Multi-Device Continuity Topology (Cloud + Desktop + Browser + Galaxy A55 5G)

- **Authoritative Home:** Ancilla Cloud (`ancilla-cloud-primary`, running with `--cloud-mode --require-master-key --host 127.0.0.1 --port 3127 --tunnel external --remote-url https://ancilla-cloud-primary.<tailnet>.ts.net --workspace-root /var/lib/ancilla/workspaces`).
- **Private Authenticated Networking:** Zero public inbound firewall ports (`ancilla-cloud-deny-all-ingress`). Tailscale Serve terminates valid HTTPS over your private WireGuard tailnet and forwards to `127.0.0.1:3127`. Emergency SSH is restricted to Google IAP (`35.235.240.0/20`) + OS Login.
- **Galaxy A55 5G Android Companion:** Pairs directly with Ancilla Cloud over private Tailscale HTTPS (`lanUrls: []`, zero 3-second LAN probe stall), uses revocable Keystore-backed `anc_dev_...` tokens, receives `serverRole: "cloud"` from `/api/companion/connectivity`, syncs conversations/memories/tombstones/erasures idempotently via `/api/companion/sync` and `/api/companion/sync/turns`, operates completely offline in airplane mode with on-device VAD/ASR/LLM/TTS + barge-in, and surfaces connector/GCE approval cards (including cost estimates and TTLs) directly in the approvals UI.
- **Laptop Desktop & Browser:**
  - Online: Browser or Tauri UI connects directly to Ancilla Cloud over Tailscale HTTPS (`POST /api/auth` with `Secure; HttpOnly` HMAC session cookie).
  - Offline / Hybrid Local Desktop: `CloudSyncManager` (`packages/server/src/cloud/syncManager.ts`) + `CloudSyncClient` (`packages/server/src/cloud/syncClient.ts`) expose both admin-only Desktop HTTP routes (`/api/cloud/sync/{status,pair,now,queue,config}` and `DELETE /api/cloud/sync`, backed by AES-256-GCM encrypted `cloud-sync-secrets.json` and an optional background auto-sync loop) and the standalone CLI (`scripts/cloud/sync-desktop.mjs`). Both pair the local desktop instance as a revocable `desktop` companion device and synchronize bidirectionally using the exact same v10 application-level delta/turn protocol (`clientTurnId` deduplication, `(rev, updated_at)` conflict resolution, `wipeBefore` and `memoryTombstones` anti-resurrection, FTS5 re-indexing) — never copying live SQLite files.

## 4. Security Architecture & Guardrails

1. **No Public Exposure of Terminal-Equivalent APIs:** `--cloud-mode` refuses startup without a >=16-char token, refuses non-loopback binds (`0.0.0.0`, `::`) without explicit `--allow-non-loopback-cloud`, disables mDNS and `trycloudflare` quick tunnels, disables local OS file openers (`/api/open`, `/api/fs/reveal`, `/api/files/open`) and Windows Sentinel, and enforces canonical symlink-safe (including dangling-symlink-safe) `--workspace-root` containment.
2. **Least-Privilege Device Authorization (`isDeviceTokenPathAllowed`):** Paired companion tokens (`anc_dev_...`) are restricted to minimal `/api/health` (no admin diagnostics/host paths), `/api/events`, `/api/voice/ws`, `/api/companion/*` (excluding admin-only pairing/device/tunnel controls), `/api/approvals/decide`, `/api/assistant/tasks/:id/{approve,cancel}`, and connector approval endpoints. Terminal-equivalent `/api/sessions`, `/api/fs/*`, `/api/files/*`, `/api/projects/*`, `/api/providers/*`, `/api/assistant/connectors/*/connect`, `/api/assistant/wipe`, `/api/auth/revoke`, and `/api/cloud/*` strictly return HTTP `403 device_scope_forbidden`.
3. **Credential Isolation & Append-Only Backup IAM:** Master key (`/etc/ancilla/master.key`, `root:root 0400`) is staged into `/run/ancilla/master.key` (`0600 ancilla:ancilla` inside `0700 /run/ancilla`) via systemd `ExecStartPre=+` and immediately zero-wiped and unlinked by `ancilla-server` on boot, encrypting `connectors/secrets.json`, `provider-secrets.json`, `voice-secrets.json`, `embedding-secrets.json`, and `cloud-sync-secrets.json` with AES-256-GCM. The VM's attached service account (`ancilla-cloud-vm`) has zero Compute Engine permissions, only `roles/storage.objectCreator` + `roles/storage.objectViewer` on the GCS backup bucket (no object delete permission), and `roles/iam.serviceAccountTokenCreator` scoped **strictly** to `ancilla-worker-ops` so short-lived Compute tokens are minted on demand via `iamcredentials.googleapis.com:generateAccessToken` (`ANCILLA_GCE_WORKER_SA` / instance metadata `ancilla-worker-sa`, auto-refreshed before 60-minute expiry, zero static JSON keys on disk). Never copy personal third-party desktop OAuth refresh tokens to the cloud host; re-authorize dedicated least-privilege credentials directly or keep personal desktop OAuth isolated to your laptop.
4. **Google Compute Engine Connector Guardrails (`google_compute`):**
   - Starts read-only (`DEFAULT_POLICY`: all writes `off`). Unknown tools fail closed.
   - Protected primary hosts (`ancilla-cloud-primary`, `ancilla-cloud`, `ancilla-primary`, current hostname, and `ANCILLA_PROTECTED_INSTANCES`) are **hard-denied in code** AND **blocked at Google Cloud IAM via CEL condition** covering both `compute.googleapis.com/Instance` and `compute.googleapis.com/Disk` (`ancilla-worker-*` only, never `ancilla-cloud-primary` or `ancilla-cloud-primary-data`).
   - All 6 mutations (`create_instance`, `delete_instance`, `start_instance`, `stop_instance`, `reset_instance`, `set_instance_machine_type`) require explicit `allowedProjects`, `allowedZones`, `workerNamePrefix` (`ancilla-worker-`), explicit `machineType` (preventing MCP's silent `e2-medium` default), `allowAccelerators: false` by default, `maxConcurrentWorkers`, cumulative `maxMonthlyCostUsd` across all active workers, and bounded `ttlMinutes`.
   - Every mutation card displays verified hourly, monthly, and lease-duration cost estimates + expiration policy first in the card fields and is bound by `WriteGate`'s one-time SHA-256 argument hash. Policy is re-evaluated at execution time (`sendApproved`) to prevent TOCTOU bypasses.
   - **Independent Worker Reaper:** Both an eagerly started in-process timer and an OS-level systemd timer (`ancilla-worker-reaper.timer` -> `scripts/cloud/reap-expired-workers.mjs`) acquire short-lived impersonated `ancilla-worker-ops` tokens via `packages/server/src/cloud/gceAuth.ts` (never falling back to `ancilla-cloud-vm`'s zero-Compute identity when impersonation is configured) and automatically delete expired `ancilla-worker-*` VMs independently of the LLM loop.

## 5. Independent Encrypted Backups & Disaster Recovery Runbook

Backups use SQLite `VACUUM INTO` (safe while `ancilla-server` is live under WAL mode) on `assistant.db` and `ancilla.db` separately, run `PRAGMA integrity_check`, refuse plaintext secrets, and seal all files + SHA-256 manifest into an AES-256-GCM archive using a dedicated `/etc/ancilla/backup.key`.

The archive format, `ancilla.cloud.backup.v2`, is written and read 1 MiB at a time, each piece with its own authentication tag, so large databases are not held in memory. `verify` and `restore` also read `ancilla.cloud.backup.v1` archives. Versions before 1.2.0 cannot read v2 archives, so restore one with the version that wrote it or a newer one.

```bash
# Manual backup + verify + upload to GCS
node scripts/cloud/backup-restore.mjs backup \
  --data-dir /var/lib/ancilla/data \
  --out-dir /var/lib/ancilla/backups \
  --key-file /etc/ancilla/backup.key \
  --include-encrypted-secrets \
  --keep 14 \
  --gcs-bucket <project>-ancilla-backups

# Non-destructive DR drill (verifies AES-GCM tags, file SHA-256s, and SQLite integrity_check)
node scripts/cloud/backup-restore.mjs verify \
  --archive /var/lib/ancilla/backups/<backup-id>.ancilla-backup.enc \
  --key-file /etc/ancilla/backup.key

# Full disaster recovery restore (stops server, keeps pre-restore rollback copy, clears stale WAL/SHM)
sudo systemctl stop ancilla-cloud.service
node scripts/cloud/backup-restore.mjs restore \
  --archive /var/lib/ancilla/backups/<backup-id>.ancilla-backup.enc \
  --target-dir /var/lib/ancilla/data \
  --key-file /etc/ancilla/backup.key
sudo systemctl start ancilla-cloud.service
```

## 6. Activation Checklist (Requires Explicit User Authorization Before Incurring GCP Charges)

Live GCP deployment is intentionally paused pending your explicit authorization because `compute.googleapis.com` is disabled across all three existing projects, billing is not yet linked to a dedicated Ancilla Cloud project, and Google AI Ultra credit balances are only visible in the web Console:

1. Verify your active Google AI Ultra credit tier (`$40/mo` vs `$100/mo`), balance, and monthly claim anniversary date at `https://me.developers.google.com/benefits` and Cloud Console Billing -> Credits.
2. Choose either a new dedicated project (recommended: `ancilla-cloud-prod`) or an existing project, link billing account `XXXXXX-XXXXXX-XXXXXX`, and enable `compute.googleapis.com`, `iam.googleapis.com`, `iamcredentials.googleapis.com`, `cloudresourcemanager.googleapis.com`, `monitoring.googleapis.com`, `logging.googleapis.com`, `storage.googleapis.com`, and `billingbudgets.googleapis.com`.
3. Copy `infra/gcp/terraform/terraform.tfvars.example` to `infra/gcp/terraform/terraform.tfvars`, choose `machine_type = "e2-small"` (~$12.35/mo) or `"e2-micro"` (~$0.05–$0.12/mo Always Free), and run `terraform init && terraform plan && terraform apply` (remembering billing budgets are notifications only, not spending caps).
4. SSH via IAP (`gcloud compute ssh ancilla-cloud-primary --zone=us-east1-b --project=<project_id> --tunnel-through-iap`), run `sudo tailscale up --ssh && sudo tailscale serve --bg http://127.0.0.1:3127`, record your Tailscale HTTPS URL in `/etc/ancilla/ancilla-cloud.env`, and run `infra/gcp/scripts/deploy.sh --target ancilla-cloud-primary --project <project_id> --zone us-east1-b`.
5. Pair your Galaxy A55 5G Android Companion and Laptop using `POST /api/companion/pair/start` over Tailscale HTTPS.
