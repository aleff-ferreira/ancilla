#!/usr/bin/env bash
# Reproducible zero-native-addon deployment script for Ancilla Cloud.
# Builds single-file server.cjs + asr-worker.cjs + @ancilla/web static assets + backup/reaper scripts,
# takes a pre-deploy encrypted backup on the VM, atomically swaps /opt/ancilla/current, verifies /api/health,
# and automatically rolls back to the previous release if healthcheck fails.
#
# Usage:
#   infra/gcp/scripts/deploy.sh --target <ssh-host-or-iap> [--project <id>] [--zone <zone>] [--dry-run]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../.." && pwd)"

TARGET=""
PROJECT=""
ZONE=""
DRY_RUN=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --target) TARGET="$2"; shift 2 ;;
    --project) PROJECT="$2"; shift 2 ;;
    --zone) ZONE="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [ -z "${TARGET}" ]; then
  echo "usage: deploy.sh --target <tailscale-ssh-host-or-gce-vm-name> [--project <gcp-project> --zone <gcp-zone>] [--dry-run]" >&2
  exit 2
fi

RELEASE_ID="ancilla-$(date -u +%Y%m%dT%H%M%SZ)-$(git -C "${REPO_ROOT}" rev-parse --short HEAD 2>/dev/null || echo local)"
STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "${STAGE_DIR}"' EXIT

echo "[deploy] Building Node workspaces and web UI..."
(cd "${REPO_ROOT}" && npm run build --workspace @ancilla/daemon --workspace @ancilla/ui --workspace @ancilla/server && npm run build --workspace @ancilla/web)

echo "[deploy] Bundling single-file server.cjs, asr-worker.cjs and compute-worker.cjs..."
(cd "${REPO_ROOT}" && node apps/desktop/scripts/bundle-server.mjs)

echo "[deploy] Staging release archive ${RELEASE_ID}..."
REL_DIR="${STAGE_DIR}/${RELEASE_ID}"
mkdir -p "${REL_DIR}/scripts/cloud" "${REL_DIR}/packages/server/dist/src/cloud" "${REL_DIR}/packages/server/dist/src/connectors" "${REL_DIR}/systemd"
cp "${REPO_ROOT}/apps/desktop/src-tauri/resources/server.cjs" "${REL_DIR}/server.cjs"
cp "${REPO_ROOT}/apps/desktop/src-tauri/resources/asr-worker.cjs" "${REL_DIR}/asr-worker.cjs"
cp "${REPO_ROOT}/apps/desktop/src-tauri/resources/compute-worker.cjs" "${REL_DIR}/compute-worker.cjs"
cp -R "${REPO_ROOT}/apps/desktop/src-tauri/resources/frontend" "${REL_DIR}/frontend"
cp "${REPO_ROOT}/scripts/cloud/backup-restore.mjs" "${REL_DIR}/scripts/cloud/"
cp "${REPO_ROOT}/scripts/cloud/reap-expired-workers.mjs" "${REL_DIR}/scripts/cloud/"
cp "${REPO_ROOT}/packages/server/package.json" "${REL_DIR}/packages/server/package.json"
cp -R "${REPO_ROOT}/packages/server/dist/src/cloud/." "${REL_DIR}/packages/server/dist/src/cloud/"
cp -R "${REPO_ROOT}/packages/server/dist/src/connectors/." "${REL_DIR}/packages/server/dist/src/connectors/"
cp "${REPO_ROOT}/infra/gcp/systemd/"* "${REL_DIR}/systemd/"

echo "[deploy] Smoke-testing bundled server and standalone cloud scripts inside staged release..."
SMOKE_DIR="${STAGE_DIR}/smoke"
mkdir -p "${SMOKE_DIR}/data/connectors" "${SMOKE_DIR}/backups" "${SMOKE_DIR}/restored"
printf '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n' > "${SMOKE_DIR}/backup.key"
node --input-type=module -e '
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
const dataDir = process.argv[1];
const db = new DatabaseSync(join(dataDir, "assistant.db"));
db.exec("PRAGMA journal_mode = WAL; CREATE TABLE smoke (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO smoke (note) VALUES (\x27ok\x27);");
db.close();
writeFileSync(join(dataDir, "connectors", "secrets.json"), JSON.stringify({
  version: 2, alg: "aes-256-gcm", iv: "AAAAAAAAAAAAAAAA", tag: "AAAAAAAAAAAAAAAAAAAAAA==", ciphertext: "dGVzdA==",
}));
writeFileSync(join(dataDir, "connectors", "gce-leases.json"), JSON.stringify({
  version: 1,
  leases: [{
    id: "gcew_smoke1", project: "smoke-proj", zone: "us-east1-b", name: "ancilla-worker-smoke",
    machineType: "e2-micro", createdAt: 1000, expiresAt: 2000, ttlMinutes: 10,
    estimatedHourlyUsd: 0.01, estimatedLeaseUsd: 0.002, status: "active",
  }],
}));
' "${SMOKE_DIR}/data"
node "${REL_DIR}/server.cjs" --help >/dev/null
SMOKE_BAK_JSON="$(node "${REL_DIR}/scripts/cloud/backup-restore.mjs" backup \
  --data-dir "${SMOKE_DIR}/data" \
  --out-dir "${SMOKE_DIR}/backups" \
  --key-file "${SMOKE_DIR}/backup.key" \
  --include-encrypted-secrets \
  --keep 2)"
SMOKE_ARCHIVE="$(printf '%s' "${SMOKE_BAK_JSON}" | node -e '
const fs = require("node:fs");
const parsed = JSON.parse(fs.readFileSync(0, "utf8"));
const names = parsed.backup.manifest.files.map((f) => f.name);
if (!parsed.ok || !parsed.verified?.ok || !names.includes("assistant.db") || !names.includes("connectors/secrets.json")) {
  process.exit(1);
}
process.stdout.write(parsed.backup.archivePath);
')"
node "${REL_DIR}/scripts/cloud/backup-restore.mjs" verify --archive "${SMOKE_ARCHIVE}" --key-file "${SMOKE_DIR}/backup.key" >/dev/null
node "${REL_DIR}/scripts/cloud/backup-restore.mjs" restore --archive "${SMOKE_ARCHIVE}" --target-dir "${SMOKE_DIR}/restored" --key-file "${SMOKE_DIR}/backup.key" --no-rollback-copy >/dev/null
test -f "${SMOKE_DIR}/restored/assistant.db"
test -f "${SMOKE_DIR}/restored/connectors/secrets.json"
node "${REL_DIR}/scripts/cloud/backup-restore.mjs" list --out-dir "${SMOKE_DIR}/backups" >/dev/null
SMOKE_REAP_JSON="$(node "${REL_DIR}/scripts/cloud/reap-expired-workers.mjs" --data-dir "${SMOKE_DIR}/data" --dry-run)"
printf '%s' "${SMOKE_REAP_JSON}" | node -e '
const fs = require("node:fs");
const parsed = JSON.parse(fs.readFileSync(0, "utf8"));
if (!parsed.dryRun || parsed.checked !== 1 || parsed.entries?.[0]?.action !== "dry_run") {
  process.exit(1);
}
'
rm -rf "${SMOKE_DIR}"

ARCHIVE="${STAGE_DIR}/${RELEASE_ID}.tar.gz"
tar -czf "${ARCHIVE}" -C "${STAGE_DIR}" "${RELEASE_ID}"
ARCHIVE_SHA="$(sha256sum "${ARCHIVE}" | awk '{print $1}')"
echo "[deploy] Built ${ARCHIVE} (sha256=${ARCHIVE_SHA})"

if [ "${DRY_RUN}" -eq 1 ]; then
  echo "[deploy] Dry-run complete. Release staged and verified locally without touching ${TARGET}."
  exit 0
fi

run_remote() {
  if [ -n "${PROJECT}" ] && [ -n "${ZONE}" ]; then
    gcloud compute ssh "${TARGET}" --project="${PROJECT}" --zone="${ZONE}" --tunnel-through-iap --quiet --command="$1"
  else
    ssh -o BatchMode=yes "${TARGET}" "$1"
  fi
}

upload_file() {
  if [ -n "${PROJECT}" ] && [ -n "${ZONE}" ]; then
    gcloud compute scp "$1" "${TARGET}:$2" --project="${PROJECT}" --zone="${ZONE}" --tunnel-through-iap --quiet
  else
    scp -o BatchMode=yes "$1" "${TARGET}:$2"
  fi
}

echo "[deploy] Uploading ${RELEASE_ID}.tar.gz to ${TARGET}..."
upload_file "${ARCHIVE}" "/tmp/${RELEASE_ID}.tar.gz"

echo "[deploy] Activating release with pre-deploy backup and automatic rollback on failed health check..."
run_remote "set -euo pipefail
echo '${ARCHIVE_SHA}  /tmp/${RELEASE_ID}.tar.gz' | sha256sum -c -
sudo mkdir -p /opt/ancilla/releases
sudo tar -xzf /tmp/${RELEASE_ID}.tar.gz -C /opt/ancilla/releases
sudo chown -R ancilla:ancilla /opt/ancilla/releases/${RELEASE_ID}
rm -f /tmp/${RELEASE_ID}.tar.gz

PREV_RELEASE=\"\$(readlink -f /opt/ancilla/current 2>/dev/null || true)\"
if [ -n \"\${PREV_RELEASE}\" ] && [ -f /etc/ancilla/backup.key ] && [ -d /var/lib/ancilla/data ]; then
  sudo -u ancilla /usr/local/bin/node /opt/ancilla/releases/${RELEASE_ID}/scripts/cloud/backup-restore.mjs backup \
    --data-dir /var/lib/ancilla/data --out-dir /var/lib/ancilla/backups --key-file /etc/ancilla/backup.key --include-encrypted-secrets --keep 14 >/dev/null \
    || echo '[deploy] WARNING: pre-deploy encrypted backup failed; continuing release activation' >&2
fi

sudo cp /opt/ancilla/releases/${RELEASE_ID}/systemd/* /etc/systemd/system/
sudo systemctl daemon-reload
sudo ln -sfn /opt/ancilla/releases/${RELEASE_ID} /opt/ancilla/current
sudo systemctl enable ancilla-cloud.service ancilla-backup.timer ancilla-worker-reaper.timer ancilla-healthcheck.timer
sudo systemctl restart ancilla-cloud.service
sudo systemctl start ancilla-backup.timer ancilla-worker-reaper.timer ancilla-healthcheck.timer

TOKEN=\"\$(sudo cat /etc/ancilla/server.token)\"
for attempt in 1 2 3 4 5; do
  if curl -fsS --max-time 4 -H \"Authorization: Bearer \${TOKEN}\" http://127.0.0.1:3127/api/health >/dev/null; then
    echo '[deploy] Health check PASSED for ${RELEASE_ID}'
    exit 0
  fi
  sleep 2
done

echo '[deploy] Health check FAILED; rolling back to previous release!' >&2
if [ -n \"\${PREV_RELEASE}\" ]; then
  if [ -d \"\${PREV_RELEASE}/systemd\" ]; then
    sudo cp \"\${PREV_RELEASE}\"/systemd/* /etc/systemd/system/
    sudo systemctl daemon-reload
  fi
  sudo ln -sfn \"\${PREV_RELEASE}\" /opt/ancilla/current
  sudo systemctl restart ancilla-cloud.service
fi
exit 1"
