#!/usr/bin/env bash
set -euo pipefail

# Cross-platform Linux/CI build script for the Ancilla Android companion.
# Resolves JDK 21, Android SDK 36, Gradle 9.9.2, and SHA-256-verified Sherpa-ONNX AAR,
# runs JVM unit tests, builds release & debug APKs, verifies APK signatures, and
# stages release artifacts + SHA-256 manifest under apps/android/app/build/release-artifacts/.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
ANDROID_DIR="${REPO_ROOT}/apps/android"

SHERPA_VERSION="2.0.3"
SHERPA_FILENAME="sherpa-onnx-static-link-onnxruntime-${SHERPA_VERSION}.aar"
SHERPA_URL="https://github.com/k2-fsa/sherpa-onnx/releases/download/v${SHERPA_VERSION}/${SHERPA_FILENAME}"
SHERPA_SHA256="7744a3a8f08f017d59c2d8ed8d9b700345561f5abe9f4e06dc6eaef3a0b977b4"

GRADLE_VERSION="9.9.2"
GRADLE_ZIP_URL="https://services.gradle.org/distributions/gradle-${GRADLE_VERSION}-bin.zip"
GRADLE_ZIP_SHA256="971fcd7150ca4ba04852c0b2ca0d2d0ab9468e14b03473eab19528809914c76b"

SKIP_TESTS=0
BUILD_ANDROID_TEST=0
OFFLINE_MODE=0
VERSION_OVERRIDE=""
EXTRA_TASKS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      VERSION_OVERRIDE="${2:-}"
      shift 2
      ;;
    --skip-tests)
      SKIP_TESTS=1
      shift
      ;;
    --assemble-android-test)
      BUILD_ANDROID_TEST=1
      shift
      ;;
    --offline)
      OFFLINE_MODE=1
      shift
      ;;
    -h|--help)
      cat <<'USAGE'
Usage: bash scripts/build-android.sh [options] [gradle-tasks...]
  --version X.Y.Z          Override Android versionName (and derived versionCode)
  --skip-tests             Skip :app:testDebugUnitTest
  --assemble-android-test  Also build :app:assembleDebugAndroidTest
  --offline                Pass --offline to Gradle
USAGE
      exit 0
      ;;
    *)
      EXTRA_TASKS+=("$1")
      shift
      ;;
  esac
done

# 1. Discover JDK 21+
find_java_home() {
  local candidates=(
    "${JAVA_HOME:-}"
    "${JAVA_HOME_21_X64:-}"
    "${HOME}/.local/android-dev/jdk"
    "/usr/lib/jvm/java-21-openjdk-amd64"
    "/usr/lib/jvm/temurin-21-jdk-amd64"
  )
  for cand in "${candidates[@]}"; do
    if [[ -n "${cand}" && -x "${cand}/bin/java" ]]; then
      local ver_line
      ver_line="$("${cand}/bin/java" -version 2>&1 | head -n 1 || true)"
      if [[ "${ver_line}" =~ \"(21|22|23|24|25)\. ]]; then
        printf '%s' "${cand}"
        return 0
      fi
    fi
  done
  return 1
}

RESOLVED_JAVA_HOME="$(find_java_home || true)"
if [[ -z "${RESOLVED_JAVA_HOME}" ]]; then
  echo "ERROR: JDK 21+ not found. Set JAVA_HOME to a JDK 21 installation." >&2
  exit 1
fi
export JAVA_HOME="${RESOLVED_JAVA_HOME}"
export PATH="${JAVA_HOME}/bin:${PATH}"

# 2. Discover Android SDK
find_android_sdk() {
  local candidates=(
    "${ANDROID_HOME:-}"
    "${ANDROID_SDK_ROOT:-}"
    "${HOME}/.local/android-dev/sdk"
    "/usr/local/lib/android/sdk"
    "${HOME}/Android/Sdk"
  )
  for cand in "${candidates[@]}"; do
    if [[ -n "${cand}" && -d "${cand}" ]]; then
      printf '%s' "${cand}"
      return 0
    fi
  done
  return 1
}

RESOLVED_SDK="$(find_android_sdk || true)"
if [[ -z "${RESOLVED_SDK}" ]]; then
  echo "ERROR: Android SDK not found. Set ANDROID_HOME or install Android SDK 36." >&2
  exit 1
fi
export ANDROID_HOME="${RESOLVED_SDK}"
export ANDROID_SDK_ROOT="${RESOLVED_SDK}"
export PATH="${ANDROID_HOME}/platform-tools:${ANDROID_HOME}/cmdline-tools/latest/bin:${PATH}"

if [[ ! -d "${ANDROID_HOME}/platforms/android-36" || ! -d "${ANDROID_HOME}/build-tools/36.0.0" ]]; then
  if command -v sdkmanager >/dev/null 2>&1; then
    echo "Installing Android SDK platform 36 and build-tools 36.0.0..."
    yes | sdkmanager --licenses >/dev/null 2>&1 || true
    sdkmanager "platforms;android-36" "build-tools;36.0.0" "platform-tools"
  else
    echo "ERROR: Android SDK platform-36 or build-tools 36.0.0 is missing under ${ANDROID_HOME} and sdkmanager is unavailable." >&2
    exit 1
  fi
fi

# 3. Resolve Gradle User Home & Gradle 9.9.2 binary
if [[ -z "${GRADLE_USER_HOME:-}" ]]; then
  if [[ -d "${HOME}/.local/android-dev/gradle-home" ]]; then
    export GRADLE_USER_HOME="${HOME}/.local/android-dev/gradle-home"
  else
    export GRADLE_USER_HOME="${HOME}/.gradle"
  fi
fi
mkdir -p "${GRADLE_USER_HOME}"

resolve_gradle_bin() {
  local candidates=(
    "${GRADLE_BIN:-}"
    "${HOME}/.local/android-dev/gradle-${GRADLE_VERSION}/bin/gradle"
    "${GRADLE_USER_HOME}/dists/gradle-${GRADLE_VERSION}/bin/gradle"
  )
  for cand in "${candidates[@]}"; do
    if [[ -n "${cand}" && -x "${cand}" ]]; then
      printf '%s' "${cand}"
      return 0
    fi
  done
  if [[ -x "${ANDROID_DIR}/gradlew" ]]; then
    printf '%s' "${ANDROID_DIR}/gradlew"
    return 0
  fi
  if command -v gradle >/dev/null 2>&1; then
    local gver
    gver="$(gradle --version 2>/dev/null | grep -E '^Gradle ' | awk '{print $2}' || true)"
    if [[ "${gver}" == 9.* ]]; then
      command -v gradle
      return 0
    fi
  fi

  local cache_dir="${GRADLE_USER_HOME}/dists"
  mkdir -p "${cache_dir}"
  local zip_path="${cache_dir}/gradle-${GRADLE_VERSION}-bin.zip"
  if [[ ! -f "${zip_path}" ]]; then
    echo "Downloading Gradle ${GRADLE_VERSION}..." >&2
    curl -fsSL --retry 3 -o "${zip_path}.tmp" "${GRADLE_ZIP_URL}"
    mv "${zip_path}.tmp" "${zip_path}"
  fi
  printf '%s  %s\n' "${GRADLE_ZIP_SHA256}" "${zip_path}" | sha256sum --check --status
  rm -rf "${cache_dir}/gradle-${GRADLE_VERSION}"
  unzip -q "${zip_path}" -d "${cache_dir}"
  printf '%s' "${cache_dir}/gradle-${GRADLE_VERSION}/bin/gradle"
}

GRADLE_CMD="$(resolve_gradle_bin)"

# 4. Ensure Sherpa-ONNX AAR is staged and SHA-256 verified
LIBS_DIR="${ANDROID_DIR}/app/libs"
mkdir -p "${LIBS_DIR}"
AAR_TARGET="${LIBS_DIR}/${SHERPA_FILENAME}"
CACHED_AAR="${HOME}/.local/android-dev/downloads/${SHERPA_FILENAME}"

if [[ ! -f "${AAR_TARGET}" && -f "${CACHED_AAR}" ]]; then
  cp "${CACHED_AAR}" "${AAR_TARGET}"
fi

if [[ -f "${AAR_TARGET}" ]]; then
  if ! printf '%s  %s\n' "${SHERPA_SHA256}" "${AAR_TARGET}" | sha256sum --check --status; then
    echo "Existing ${SHERPA_FILENAME} failed SHA-256 check; re-downloading..."
    rm -f "${AAR_TARGET}"
  fi
fi

if [[ ! -f "${AAR_TARGET}" ]]; then
  echo "Downloading ${SHERPA_FILENAME}..."
  curl -fsSL --retry 3 -o "${AAR_TARGET}.tmp" "${SHERPA_URL}"
  printf '%s  %s\n' "${SHERPA_SHA256}" "${AAR_TARGET}.tmp" | sha256sum --check --status
  mv "${AAR_TARGET}.tmp" "${AAR_TARGET}"
fi

# 5. Bridge proxy & ephemeral CA into Gradle JVM args without mutating user gradle.properties
PROXY_GRADLE_FLAGS=()
PROXY_URL="${https_proxy:-${HTTPS_PROXY:-${http_proxy:-${HTTP_PROXY:-}}}}"
if [[ -n "${PROXY_URL}" ]]; then
  PROXY_SCHEME="http"
  if [[ "${PROXY_URL}" == https://* ]]; then
    PROXY_SCHEME="https"
  fi
  PROXY_AUTHORITY="${PROXY_URL#http://}"
  PROXY_AUTHORITY="${PROXY_AUTHORITY#https://}"
  PROXY_AUTHORITY="${PROXY_AUTHORITY%%/*}"
  PROXY_HOSTPORT="${PROXY_AUTHORITY##*@}"
  if [[ "${PROXY_HOSTPORT}" == *:* ]]; then
    PROXY_HOST="${PROXY_HOSTPORT%:*}"
    PROXY_PORT="${PROXY_HOSTPORT##*:}"
  else
    PROXY_HOST="${PROXY_HOSTPORT}"
    PROXY_PORT="$([[ "${PROXY_SCHEME}" == "https" ]] && echo "443" || echo "80")"
  fi
  if [[ -n "${PROXY_HOST}" && "${PROXY_PORT}" =~ ^[0-9]+$ ]]; then
    PROXY_GRADLE_FLAGS+=(
      "-Dhttp.proxyHost=${PROXY_HOST}"
      "-Dhttp.proxyPort=${PROXY_PORT}"
      "-Dhttps.proxyHost=${PROXY_HOST}"
      "-Dhttps.proxyPort=${PROXY_PORT}"
      "-Dhttp.nonProxyHosts=localhost|127.0.0.1|::1"
    )
    if [[ -n "${SSL_CERT_FILE:-}" && -f "${SSL_CERT_FILE}" ]]; then
      TRUSTSTORE="${GRADLE_USER_HOME}/ancilla-proxy-cacerts"
      cp "${JAVA_HOME}/lib/security/cacerts" "${TRUSTSTORE}"
      chmod 644 "${TRUSTSTORE}"
      "${JAVA_HOME}/bin/keytool" -importcert -noprompt -trustcacerts \
        -alias sandbox-proxy-ca \
        -file "${SSL_CERT_FILE}" \
        -keystore "${TRUSTSTORE}" \
        -storepass changeit >/dev/null 2>&1 || true
      PROXY_GRADLE_FLAGS+=(
        "-Djavax.net.ssl.trustStore=${TRUSTSTORE}"
        "-Djavax.net.ssl.trustStorePassword=changeit"
      )
    fi
  fi
fi

# 6. Resolve versionName & versionCode
if [[ -n "${VERSION_OVERRIDE}" ]]; then
  APP_VERSION="${VERSION_OVERRIDE#v}"
else
  APP_VERSION="$(grep -E '^\s*\?:\s*"[0-9]+\.[0-9]+\.[0-9]+"' "${ANDROID_DIR}/app/build.gradle.kts" | head -n 1 | sed -E 's/.*"([0-9]+\.[0-9]+\.[0-9]+)".*/\1/')"
  if [[ -z "${APP_VERSION}" ]]; then
    APP_VERSION="0.48.3"
  fi
fi

if ! [[ "${APP_VERSION}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "ERROR: Invalid Android version '${APP_VERSION}'. Expected strict semver X.Y.Z." >&2
  exit 1
fi

IFS='.' read -r VER_MAJOR VER_MINOR VER_PATCH <<< "${APP_VERSION}"
VER_CODE="$(( (10#${VER_MAJOR:-0}) * 10000 + (10#${VER_MINOR:-0}) * 100 + (10#${VER_PATCH:-0}) ))"
if [[ "${VER_CODE}" -lt 1 ]]; then
  VER_CODE=1
fi

GRADLE_FLAGS=(
  --no-daemon
  --console=plain
  "-PandroidVersionName=${APP_VERSION}"
  "-PandroidVersionCode=${VER_CODE}"
)
if [[ "${#PROXY_GRADLE_FLAGS[@]}" -gt 0 ]]; then
  GRADLE_FLAGS+=("${PROXY_GRADLE_FLAGS[@]}")
fi
if [[ "${OFFLINE_MODE}" -eq 1 ]]; then
  GRADLE_FLAGS+=(--offline)
fi

if [[ "${#EXTRA_TASKS[@]}" -gt 0 ]]; then
  TASKS=("${EXTRA_TASKS[@]}")
else
  TASKS=()
  if [[ "${SKIP_TESTS}" -eq 0 ]]; then
    TASKS+=(":app:testDebugUnitTest")
  fi
  TASKS+=(":app:assembleDebug" ":app:assembleRelease")
  if [[ "${BUILD_ANDROID_TEST}" -eq 1 ]]; then
    TASKS+=(":app:assembleDebugAndroidTest")
  fi
fi

echo "Building Ancilla Android v${APP_VERSION} (versionCode=${VER_CODE})"
echo "  JAVA_HOME:    ${JAVA_HOME}"
echo "  ANDROID_HOME: ${ANDROID_HOME}"
echo "  GRADLE:       ${GRADLE_CMD}"
echo "  TASKS:        ${TASKS[*]}"

(
  cd "${ANDROID_DIR}"
  "${GRADLE_CMD}" "${GRADLE_FLAGS[@]}" "${TASKS[@]}"
)

# 7. Stage release artifacts cleanly and verify signatures
OUT_DIR="${ANDROID_DIR}/app/build/release-artifacts"
rm -rf "${OUT_DIR}"
mkdir -p "${OUT_DIR}"
RELEASE_SRC="${ANDROID_DIR}/app/build/outputs/apk/release/app-release.apk"
DEBUG_SRC="${ANDROID_DIR}/app/build/outputs/apk/debug/app-debug.apk"
RELEASE_DST="${OUT_DIR}/Ancilla_${APP_VERSION}_android.apk"
DEBUG_DST="${OUT_DIR}/Ancilla_${APP_VERSION}_android-debug.apk"
SHA_DST="${OUT_DIR}/Ancilla_${APP_VERSION}_android.sha256"

APKSIGNER="$(find "${ANDROID_HOME}/build-tools" -maxdepth 2 -name apksigner 2>/dev/null | sort -V | tail -n 1 || true)"

STAGED_FILES=()
if [[ -f "${RELEASE_SRC}" ]]; then
  cp "${RELEASE_SRC}" "${RELEASE_DST}"
  STAGED_FILES+=("Ancilla_${APP_VERSION}_android.apk")
  if [[ -n "${APKSIGNER}" ]]; then
    echo "Verifying APK signature: ${RELEASE_DST}"
    "${APKSIGNER}" verify --print-certs "${RELEASE_DST}"
  fi
fi

if [[ -f "${DEBUG_SRC}" ]]; then
  cp "${DEBUG_SRC}" "${DEBUG_DST}"
  STAGED_FILES+=("Ancilla_${APP_VERSION}_android-debug.apk")
  if [[ -n "${APKSIGNER}" ]]; then
    echo "Verifying APK signature: ${DEBUG_DST}"
    "${APKSIGNER}" verify --print-certs "${DEBUG_DST}"
  fi
fi

if [[ "${#STAGED_FILES[@]}" -gt 0 ]]; then
  (
    cd "${OUT_DIR}"
    sha256sum "${STAGED_FILES[@]}" > "${SHA_DST}"
  )
  echo "Staged Android release artifacts in ${OUT_DIR}:"
  cat "${SHA_DST}"
fi
