#!/usr/bin/env bash
# Idempotent first-boot & recovery bootstrap script for Ancilla Cloud primary GCE VM (Debian 12 / Ubuntu).
# - Formats (only if blank) and mounts separate persistent data disk at /var/lib/ancilla
# - Installs pinned Node.js v22.23.2 with SHA-256 verification
# - Installs Tailscale (private authenticated HTTPS via `tailscale serve` -> 127.0.0.1:3127)
# - Generates isolated credentials (/etc/ancilla/master.key, /etc/ancilla/backup.key, /etc/ancilla/server.token)
# - Installs root-only master-key staging helper and local healthcheck watchdog
set -euo pipefail

NODE_VERSION="v22.23.2"
NODE_ARCH="$(dpkg --print-architecture)"
case "${NODE_ARCH}" in
  amd64) NODE_DIST="node-${NODE_VERSION}-linux-x64" ;;
  arm64) NODE_DIST="node-${NODE_VERSION}-linux-arm64" ;;
  *) echo "Unsupported architecture: ${NODE_ARCH}" >&2; exit 1 ;;
esac

METADATA_HDR="Metadata-Flavor: Google"
meta() {
  curl -fsS -H "${METADATA_HDR}" "http://metadata.google.internal/computeMetadata/v1/instance/attributes/$1" 2>/dev/null || true
}

DATA_DEVICE="$(meta ancilla-data-device)"
DATA_DEVICE="${DATA_DEVICE:-/dev/disk/by-id/google-ancilla-data}"
BACKUP_BUCKET="$(meta ancilla-backup-bucket)"
PROTECTED_NAME="$(meta ancilla-protected-name)"
PROTECTED_NAME="${PROTECTED_NAME:-$(hostname)}"
WORKER_SA="$(meta ancilla-worker-sa)"

# 1. Create dedicated unprivileged service user
if ! id -u ancilla >/dev/null 2>&1; then
  useradd --system --home-dir /var/lib/ancilla --shell /usr/sbin/nologin --user-group ancilla
fi

# 2. Mount separate persistent data disk at /var/lib/ancilla
mkdir -p /var/lib/ancilla
if [ -b "${DATA_DEVICE}" ]; then
  if ! blkid "${DATA_DEVICE}" >/dev/null 2>&1; then
    mkfs.ext4 -m 0 -E lazy_itable_init=0,lazy_journal_init=0,discard "${DATA_DEVICE}"
  fi
  DISK_UUID="$(blkid -s UUID -o value "${DATA_DEVICE}")"
  if ! grep -q "${DISK_UUID}" /etc/fstab; then
    echo "UUID=${DISK_UUID} /var/lib/ancilla ext4 discard,defaults,nofail 0 2" >> /etc/fstab
  fi
  mountpoint -q /var/lib/ancilla || mount /var/lib/ancilla
fi

mkdir -p /var/lib/ancilla/data/connectors /var/lib/ancilla/backups /var/lib/ancilla/workspaces /opt/ancilla/releases /etc/ancilla
chown -R ancilla:ancilla /var/lib/ancilla /opt/ancilla
chown root:ancilla /etc/ancilla
chmod 0700 /var/lib/ancilla/data /var/lib/ancilla/data/connectors /var/lib/ancilla/backups
chmod 0750 /var/lib/ancilla/workspaces /etc/ancilla

# 3. Install base packages and configure a 1 GiB swapfile safety net on <=2 GiB RAM VMs (e2-micro / e2-small)
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl gnupg jq xz-utils

TOTAL_MEM_KB="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo 2>/dev/null || echo 0)"
if [ "${TOTAL_MEM_KB}" -gt 0 ] && [ "${TOTAL_MEM_KB}" -le 2200000 ] && [ ! -f /swapfile ] && [ -z "$(swapon --show --noheadings 2>/dev/null || true)" ]; then
  fallocate -l 1G /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count=1024 status=none
  chmod 0600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# 4. Install pinned Node.js v22.23.2 verified against official SHASUMS256.txt
if [ ! -x /usr/local/bin/node ] || [ "$(/usr/local/bin/node -v 2>/dev/null || true)" != "${NODE_VERSION}" ]; then
  TMP_NODE="$(mktemp -d)"
  trap 'rm -rf "${TMP_NODE}"' EXIT
  curl -fsSL "https://nodejs.org/dist/${NODE_VERSION}/SHASUMS256.txt" -o "${TMP_NODE}/SHASUMS256.txt"
  curl -fsSL "https://nodejs.org/dist/${NODE_VERSION}/${NODE_DIST}.tar.xz" -o "${TMP_NODE}/${NODE_DIST}.tar.xz"
  (cd "${TMP_NODE}" && grep " ${NODE_DIST}.tar.xz\$" SHASUMS256.txt | sha256sum -c -)
  tar -xJf "${TMP_NODE}/${NODE_DIST}.tar.xz" -C /usr/local --strip-components=1
  rm -rf "${TMP_NODE}"
  trap - EXIT
fi

# 5. Install Tailscale for private authenticated WireGuard networking (never exposes public inbound ports)
if ! command -v tailscale >/dev/null 2>&1; then
  curl -fsSL https://pkgs.tailscale.com/stable/debian/bookworm.noarmor.gpg -o /usr/share/keyrings/tailscale-archive-keyring.gpg
  curl -fsSL https://pkgs.tailscale.com/stable/debian/bookworm.tailscale-keyring.list -o /etc/apt/sources.list.d/tailscale.list
  apt-get update -qq
  apt-get install -y -qq tailscale
  systemctl enable --now tailscaled
fi

# 6. Generate isolated cryptographic secrets (never printed to logs, never world-readable)
umask 077
if [ ! -f /etc/ancilla/master.key ]; then
  openssl rand -hex 32 > /etc/ancilla/master.key
  chown root:root /etc/ancilla/master.key
  chmod 0400 /etc/ancilla/master.key
fi
if [ ! -f /etc/ancilla/backup.key ]; then
  openssl rand -hex 32 > /etc/ancilla/backup.key
  chown ancilla:ancilla /etc/ancilla/backup.key
  chmod 0400 /etc/ancilla/backup.key
fi
if [ ! -f /etc/ancilla/server.token ]; then
  printf 'anc_cloud_%s\n' "$(openssl rand -hex 32)" > /etc/ancilla/server.token
  chown ancilla:ancilla /etc/ancilla/server.token
  chmod 0400 /etc/ancilla/server.token
fi

if [ ! -f /etc/ancilla/ancilla-cloud.env ]; then
  {
    echo "ANCILLA_BACKUP_BUCKET=${BACKUP_BUCKET}"
    echo "ANCILLA_PROTECTED_INSTANCES=${PROTECTED_NAME},ancilla-cloud,ancilla-cloud-primary,ancilla-primary"
    if [ -n "${WORKER_SA}" ]; then
      echo "ANCILLA_GCE_WORKER_SA=${WORKER_SA}"
    else
      echo "# ANCILLA_GCE_WORKER_SA=ancilla-worker-ops@<project>.iam.gserviceaccount.com"
    fi
    echo "# Set ANCILLA_REMOTE_URL after running: sudo tailscale up && sudo tailscale serve --bg 3127"
    echo "# ANCILLA_REMOTE_URL=https://ancilla-cloud-primary.<tailnet>.ts.net"
  } > /etc/ancilla/ancilla-cloud.env
  chown root:ancilla /etc/ancilla/ancilla-cloud.env
  chmod 0640 /etc/ancilla/ancilla-cloud.env
elif [ -n "${WORKER_SA}" ] && ! grep -q '^ANCILLA_GCE_WORKER_SA=' /etc/ancilla/ancilla-cloud.env; then
  echo "ANCILLA_GCE_WORKER_SA=${WORKER_SA}" >> /etc/ancilla/ancilla-cloud.env
fi

# 7. Root-only helper that stages a one-time readable/writable copy of master.key for ancilla-server to zero-wipe & unlink
cat > /usr/local/bin/ancilla-stage-master-key.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
install -d -m 0700 -o ancilla -g ancilla /run/ancilla
install -m 0600 -o ancilla -g ancilla /etc/ancilla/master.key /run/ancilla/master.key
EOF
chmod 0700 /usr/local/bin/ancilla-stage-master-key.sh
chown root:root /usr/local/bin/ancilla-stage-master-key.sh

# 8. Local loopback health watchdog (restarts ancilla-cloud if unresponsive for 2 consecutive probes)
cat > /usr/local/bin/ancilla-healthcheck.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
TOKEN="$(cat /etc/ancilla/server.token)"
if ! curl -fsS --max-time 5 -H "Authorization: Bearer ${TOKEN}" http://127.0.0.1:3127/api/health >/dev/null; then
  sleep 3
  if ! curl -fsS --max-time 5 -H "Authorization: Bearer ${TOKEN}" http://127.0.0.1:3127/api/health >/dev/null; then
    logger -t ancilla-healthcheck "ancilla-cloud failed consecutive health probes; restarting service"
    systemctl restart ancilla-cloud.service
  fi
fi
EOF
chmod 0750 /usr/local/bin/ancilla-healthcheck.sh
chown root:root /usr/local/bin/ancilla-healthcheck.sh

echo "Ancilla Cloud VM bootstrap complete. Next steps:"
echo "  1. Authenticate private Tailscale mesh: sudo tailscale up --ssh"
echo "  2. Enable private HTTPS proxy to loopback: sudo tailscale serve --bg http://127.0.0.1:3127"
echo "  3. Set ANCILLA_REMOTE_URL in /etc/ancilla/ancilla-cloud.env to your https://<host>.<tailnet>.ts.net URL"
echo "  4. Deploy Ancilla Cloud release via infra/gcp/scripts/deploy.sh"
