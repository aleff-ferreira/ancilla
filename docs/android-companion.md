# Ancilla Android Companion

The Ancilla Android companion (`com.ancilla.companion`, `minSdk 26`, `targetSdk 36`, `arm64-v8a` and `x86_64`) brings voice-first assistant conversations to Samsung Galaxy A55 5G (`SM-A556E`) and the Android Emulator (`sentinel_check`). Once offline models are provisioned, English speech recognition, LLM inference, text-to-speech, mid-sentence barge-in, and local SQLite/FTS5 memory recall run completely on-device in airplane mode. When paired with a desktop Ancilla server over SPKI-pinned LAN TLS or a remote HTTPS tunnel, conversations, memories, deletions, and tool approvals stay synchronized across both devices.

## Data and connections

- **Offline mode:** Microphone capture (`AudioRecord` with `AcousticEchoCanceler`), `silero_vad.onnx`, streaming ASR (`sherpa-onnx`), on-device LLM (`litertlm-android`), and Supertonic 3 TTS run locally on the phone or emulator and make no network calls.
- **Connected mode:** Delta sync, turn commits, SSE updates, `/api/voice/ws` audio calls, and tool approval decisions connect only to your paired Ancilla server over SPKI-pinned LAN HTTPS or your configured remote HTTPS endpoint using a revocable per-device bearer token stored in Android Keystore (`AES-256-GCM`).

## Prerequisites and Build

### Toolchain

- **Node.js `v22.23.2` (WSL):** Required for building desktop/server workspaces and running verification scripts. In WSL, run commands inside a login shell (`bash -lc`) so `nvm` selects `v22.23.2` instead of `/usr/bin/node` (`v18.19.1`).
- **JDK 21:** `D:\android-dev\jdk\jdk-21.0.13.1+2`
- **Android SDK 36:** `D:\android-dev\sdk` (`compileSdk 36`, `targetSdk 36`, `minSdk 26`)
- **Gradle `9.9.2`:** `D:\android-dev\gradle\gradle-9.9.2\bin\gradle.bat`

### Building APKs and JVM unit tests

#### Linux / CI (`scripts/build-android.sh`)

```bash
# Run JVM unit tests, assemble release + debug APKs, verify APK signatures, and generate SHA-256 manifest
bash scripts/build-android.sh

# Include Android instrumentation test APK or override release version
bash scripts/build-android.sh --version 0.48.3 --assemble-android-test
```

`scripts/build-android.sh` resolves JDK 21+, Android SDK 36, Gradle `9.9.2`, and the SHA-256-verified `sherpa-onnx-static-link-onnxruntime-2.0.3.aar`, runs `:app:testDebugUnitTest`, builds `:app:assembleDebug` and `:app:assembleRelease`, verifies APK signatures via `apksigner`, and stages release files under `apps/android/app/build/release-artifacts/`:

- Release APK: `apps/android/app/build/release-artifacts/Ancilla_<version>_android.apk`
- Debug APK: `apps/android/app/build/release-artifacts/Ancilla_<version>_android-debug.apk`
- Checksums: `apps/android/app/build/release-artifacts/Ancilla_<version>_android.sha256`

To sign release builds with a custom production keystore, set `ANCILLA_ANDROID_KEYSTORE_PATH`, `ANCILLA_ANDROID_KEYSTORE_PASSWORD`, `ANCILLA_ANDROID_KEY_ALIAS`, and `ANCILLA_ANDROID_KEY_PASSWORD` (otherwise `assembleRelease` signs with the Android debug keystore for immediate sideloading).

#### Windows PowerShell (`scripts/build-android.ps1`)

Gradle and the Android Gradle Plugin can fail on `\\wsl.localhost` UNC paths, so `scripts/build-android.ps1` mirrors `apps/android/` to an NTFS staging directory (`D:\android-dev\build-staging\ancilla-android`), writes `local.properties`, auto-stages `sherpa-onnx-static-link-onnxruntime-2.0.3.aar` into `apps/android/app/libs/` (from `D:\android-dev\downloads\ancilla-models\` or via `scripts/provision-android-models.ps1 -NoPush -AarOnly`), runs Gradle with `arm64-v8a` and `x86_64` ABIs, and copies APKs and JUnit reports back to `apps/android/app/build/`.

From Windows PowerShell:

```powershell
# Default: run JVM unit tests and assemble the debug APK
powershell -ExecutionPolicy Bypass -File "\\wsl.localhost\ubuntu\home\aleff\ancilla\scripts\build-android.ps1"

# Full build: JVM unit tests + debug APK + release APK + instrumentation test APK
powershell -ExecutionPolicy Bypass -File "\\wsl.localhost\ubuntu\home\aleff\ancilla\scripts\build-android.ps1" -Tasks "testDebugUnitTest,assembleDebug,assembleRelease,assembleDebugAndroidTest"
```

Pass `-Offline` to add Gradle's `--offline` flag once dependencies are cached.

Verified output paths:

- Release APK: `apps/android/app/build/outputs/apk/release/app-release.apk` (staged as `Ancilla_<version>_android.apk` by `scripts/build-android.sh`)
- Debug APK: `apps/android/app/build/outputs/apk/debug/app-debug.apk`
- Instrumentation test APK: `apps/android/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk`

### Android GitHub Releases

Android releases use the dedicated `android-v<x.y.z>` tag namespace and `.github/workflows/android-release.yml` with `--latest=false` so GitHub's `releases/latest` endpoint remains reserved for Desktop Tauri auto-updater (`latest.json`).

## Sideload and Install

### Samsung Galaxy A55 5G (`SM-A556E`)

1. Enable **Developer options** and turn on **USB debugging** (or **Wireless debugging**).
2. Connect the phone and confirm ADB sees it:
   ```powershell
   adb devices -l
   ```
3. Install the debug APK directly or build, install, and launch in one step:
   ```powershell
   adb install -r "\\wsl.localhost\ubuntu\home\aleff\ancilla\apps\android\app\build\outputs\apk\debug\app-debug.apk"
   # Or build + install + launch:
   powershell -ExecutionPolicy Bypass -File "\\wsl.localhost\ubuntu\home\aleff\ancilla\scripts\build-android.ps1" -Install -Launch
   ```
   When more than one target is attached, pass `-Serial <device-serial>` to `scripts/build-android.ps1` (or `-s <device-serial>` to `adb`).

### Android Emulator (`sentinel_check`)

Launch the `sentinel_check` AVD with `ANDROID_AVD_HOME=D:\android-dev\android-user\avd`, then install and launch targeting `emulator-5554`:

```powershell
$env:ANDROID_AVD_HOME = "D:\android-dev\android-user\avd"
D:\android-dev\sdk\emulator\emulator.exe -avd sentinel_check
powershell -ExecutionPolicy Bypass -File "\\wsl.localhost\ubuntu\home\aleff\ancilla\scripts\build-android.ps1" -Install -Launch -Serial emulator-5554
```

### Permissions and manifest security

- `RECORD_AUDIO`: Voice capture, Silero VAD endpointing, and mid-sentence barge-in.
- `CAMERA`: Optional QR code scanning during pairing.
- `INTERNET`, `ACCESS_NETWORK_STATE`, `ACCESS_WIFI_STATE`, `CHANGE_WIFI_MULTICAST_STATE`: LAN `_ancilla._tcp` mDNS discovery and server sync.
- `android:allowBackup="false"` disables cloud/ADB backup of app state, and `network_security_config.xml` restricts cleartext HTTP/WebSocket traffic strictly to `10.0.2.2`, `127.0.0.1`, and `localhost`.

## One-Time Offline Model Provisioning

On-device voice requires a VAD model, streaming English ASR, TTS, and a LiteRT-LM model. The four default artifacts total `815,795,218` bytes (~`778 MiB` / `815.8 MB`).

| Model ID (`installDirName`) | Role | Pack | Download Size | Min RAM | License |
| --- | --- | --- | ---: | ---: | --- |
| `silero-vad` | Silero VAD (`silero_vad.onnx`) | Required (default) | 643,854 B | 128 MB | MIT |
| `zipformer-en-2023-06-26` | Zipformer EN 2023-06 streaming ASR | Required (default) | 72,654,782 B | 768 MB | Apache-2.0 |
| `supertonic-3-tts` | Supertonic 3 offline EN TTS | Required (default) | 128,774,318 B | 512 MB | OpenRAIL-M |
| `qwen3-0.6b-litertlm` | Qwen3 0.6B (`Qwen3-0.6B.litertlm`) | Required (default) | 613,722,264 B | 2,048 MB | Apache-2.0 |
| `zipformer-en-20m` | Compact streaming EN ASR | Optional | 43,649,301 B | 512 MB | Apache-2.0 |
| `nemotron-3.5-asr-streaming` | Nemotron 3.5 streaming ASR | Optional | 475,273,363 B | 2,048 MB | NVIDIA Open Model License |
| `gemma-4-e2b-it-litertlm` | Gemma 4 E2B IT (`gemma-4-E2B-it.litertlm`) | Optional (Galaxy A55 5G 8 GB RAM) | 2,588,147,712 B | 4,096 MB | Apache-2.0 |

### Option A: In-app Model Manager

1. Open **Settings -> Offline Voice & LLM Models**.
2. Tap **Download Default Offline Pack (~787 MB)** (or download, pause/resume, cancel, or delete individual artifacts below it).
3. Downloads stream to `.part` files with HTTP `Range` resume, verify SHA-256 checksums, unpack archives safely, and write `.complete` markers before activating the pipeline.

### Option B: Pre-stage over ADB

Use `scripts/provision-android-models.ps1` to download, verify SHA-256 checksums, unpack archives, stage the `sherpa-onnx` AAR, and push models to `/sdcard/Android/data/com.ancilla.companion/files/models` with `.complete` markers:

```powershell
# Push default offline pack to the attached device or emulator
powershell -ExecutionPolicy Bypass -File "\\wsl.localhost\ubuntu\home\aleff\ancilla\scripts\provision-android-models.ps1"

# Target a specific serial and include Gemma 4 E2B (Galaxy A55 5G) and Nemotron ASR
powershell -ExecutionPolicy Bypass -File "\\wsl.localhost\ubuntu\home\aleff\ancilla\scripts\provision-android-models.ps1" -Serial <device-serial> -IncludeGemma4 -IncludeNemotron
```

Supported flags: `-Serial <id>`, `-DownloadDir <dir>` (default `D:\android-dev\downloads\ancilla-models`), `-IncludeGemma4`, `-IncludeNemotron`, `-IncludeZipformer20m`, `-NoPush` (stage locally without `adb push`), and `-AarOnly` (stage only `sherpa-onnx-static-link-onnxruntime-2.0.3.aar`).

### Offline voice and mid-sentence barge-in

After provisioning, turn on **Airplane mode**, open the **Voice** tab, and tap the call button (or type in the message box). Speaking while the assistant is replying triggers Silero VAD + `AcousticEchoCanceler` barge-in: `AudioTrack` pauses and flushes immediately, in-flight LLM/TTS generation cancels, and the pre-speech ring buffer preserves your next words without clipping while recording the heard character offset (`heard`).

## Desktop Pairing and Remote Connectivity

### 1. Start the Ancilla server with Companion transport

The server CLI requires **space-separated flags** (`--flag value`); using `=` (`--port=3127`) throws a startup error. Desktop WebView binding on `127.0.0.1` and the `ancilla.owner` lock remain unchanged.

```bash
# LAN TLS (SPKI-pinned HTTPS/WSS) + local loopback UI
node packages/server/dist/src/cli.js --port 3127 --token "<admin-token>" --companion-tls --companion-tls-port 3443

# Add remote internet reachability (cloudflared, tailscale, or external HTTPS reverse proxy)
node packages/server/dist/src/cli.js --port 3127 --token "<admin-token>" --companion-tls --companion-tls-port 3443 --tunnel cloudflared
node packages/server/dist/src/cli.js --port 3127 --token "<admin-token>" --companion-tls --companion-tls-port 3443 --tunnel external --remote-url https://ancilla.example.com
```

Relevant CLI flags:

- `--companion-tls`: Enable the secondary `node:https` / WSS listener for LAN companion devices (also enabled implicitly by `--companion-tls-port <n>`).
- `--companion-tls-port <n>`: Fixed LAN TLS port (`0` picks an ephemeral port).
- `--no-mdns`: Disable `_ancilla._tcp.local` UDP port `5353` advertisement.
- `--tunnel <mode>`: `off`, `cloudflared`, `tailscale`, or `external`.
- `--remote-url <u>`: Explicit `https://` URL for `external` tunnel mode (or set `ANCILLA_REMOTE_URL`).

Equivalent `runtime.json` keys are `companionTls`, `companionTlsPort`, `mdns`, `tunnel`, `remoteUrl`, and `allowHosts`.

### 2. Generate a one-time pairing payload

Open **Settings → Android phone** on the notebook. If both devices can reach each other on the current network, select **Pair phone** and scan the pairing QR inside the Android app.

On Windows, you can also share your existing internet connection over a private Wi-Fi network. Select **Start private Wi-Fi**, then **Show Wi-Fi QR**. Scan it with the phone’s Camera and join the network. A phone that already trusts this notebook can use **Settings → Connect to notebook hotspot** in Ancilla. A new phone should scan the separate **Pair phone** QR inside Ancilla. You can unplug USB once connected. **Stop hotspot for all devices** turns off the Windows hotspot.

Enable **Start hotspot when I open Ancilla** on the notebook. Opening the Windows app or bringing it back from the tray starts its saved hotspot and shares the notebook’s internet connection. On the paired phone, enable **Automatically reconnect to notebook** in Ancilla Settings and keep auto-reconnect enabled for the saved Wi-Fi network.

The Android companion keeps a background connection to the paired notebook. When the notebook announces its hotspot, Android can scan for the saved network. Allow precise location for nearby Wi-Fi scanning and keep Android Location enabled. Ancilla works over the existing local Wi-Fi whenever it can reach the paired notebook there. Android controls network selection and can defer a scan. **Technical Details** shows the active address. The phone can also join the saved hotspot through **Choose Wi-Fi network**.

The desktop remembers the TLS port it picked during pairing. An explicitly configured port takes precedence. To generate a pairing payload through the local server API, use the following command.

```bash
curl -s -X POST http://127.0.0.1:3127/api/companion/pair/start \
  -H "Authorization: Bearer <admin-token>" \
  -H "Content-Type: application/json" -d '{}'
```

This returns `{ pairCode, expiresAt, qrPayload }` with a 5-minute TTL, single-use guarantee, and a 5-attempt limit. `pairCode` has the form `XXXX-XXXX`.

### 3. Complete pairing on Android

Open the app's pairing screen and choose one of three options:

1. **Scan QR Code:** Scan a QR code encoding the `qrPayload` JSON.
2. **Pair Using JSON Payload:** Paste the `qrPayload` JSON string directly.
3. **Manual Pairing:** Enter the Server URL (`https://<lan-ip>:3443` on LAN, `https://<tunnel-host>` remotely, or `http://10.0.2.2:3127` from the Android Emulator), enter `pairCode` (`XXXX-XXXX`), and optionally paste `certPinSha256` (`sha256/<base64>`).

On completion (`POST /api/companion/pair/complete`), the app stores the device ID, 256-bit bearer token, LAN/remote URLs, and SPKI pin in Android Keystore.

### 4. Continuity sync, handoff, approvals, and revocation

- **LAN-first with remote fallback & auto-reconnect:** The app discovers `_ancilla._tcp.local` via Android NSD, observes OS network transitions (`NetworkConnectivityObserver`) to automatically reconnect across LAN, Private Wi-Fi hotspot, and Tailscale/Remote URLs, probes pinned LAN TLS URLs first (`tls-key.pem` keeps `certPinSha256` stable across DHCP IP changes), and falls back to `remoteUrl` automatically. The top bar displays **LAN**, **Remote**, **Connecting**, or **Offline**.
- **Thread, memory, and erasure sync:** `/api/companion/sync` and `/api/companion/sync/turns` sync `AssistantProfile`, memories, goals, threads, `wipeBefore`, and `memoryTombstones` idempotently by `(deviceId, clientTurnId)`.
- **Run Monitor & Orchestrator telemetry:** The **Runs** tab streams live multi-model Orchestrator runs (`GET /api/companion/orchestrator/runs` + `orchestrator-run` SSE events), displaying the bilateral Lead-to-Specialist synaptic flow, wave progress, specialist verdicts, convergence score, Harbor `E_strict` checks, resilience epoch, and budget ledger, and projects active Orchestrator status onto matching Desktop Sessions in **Threads**.
- **Desktop Providers & Tailnet Fleet:** **Settings** surfaces sanitized read-only Desktop provider status (`GET /api/companion/providers`, including zero-friction auto-provisionable CLIs and Google AI Pro/Ultra OAuth sign-in state) and your Tailnet machine fleet (`GET /api/companion/fleet`, including GPU VRAM/utilization/temperature telemetry and reachable Vision / multi-slot local model servers).
- **Voice handoff and tool approvals:** On the **Voice** tab, switch between **Coexist** (keep desktop voice sessions intact) and **Transfer** (take over active call). Desktop tool requests and `AuthorizationHub` / CaMeL `approvalHash` prompts appear as approval cards on Android when connected.
- **Revoking a device:** List devices via `GET /api/companion/devices` and revoke via `POST /api/companion/devices/<deviceId>/revoke`, or tap **Unpair & Clear Local Continuity** in Android **Settings**.

## Verification and Troubleshooting

Run workspace, desktop bundle, rollback, attribution, and E2E verification commands in a WSL login shell (`Node v22.23.2`):

```bash
wsl -e bash -lc "cd /home/aleff/ancilla && npm run attribution:check && npm run version:check"
wsl -e bash -lc "cd /home/aleff/ancilla && node scripts/assistant-rollback.mjs ~/.ancilla 9"
wsl -e bash -lc "cd /home/aleff/ancilla && node scripts/e2e-companion/run.mjs --mode live-server"
wsl -e bash -lc "cd /home/aleff/ancilla && node scripts/e2e-companion/run.mjs --mode device --serial <device-serial>"
```

Common issues:

- **WSL reports Node v18:** Invoke commands through `wsl -e bash -lc "..."` so `nvm` activates `v22.23.2`.
- **`--flag=value` startup failure:** `ancilla-server` rejects `=` syntax; always use space-separated flags (`--port 3127`).
- **Emulator pairing address:** The manual pairing field defaults to `http://10.0.2.2:3127` on Android Emulators; adjust the port if you started the server with a custom `--port`.
- **APK install fails with `INSTALL_FAILED_UPDATE_INCOMPATIBLE`:** Run `adb uninstall com.ancilla.companion` before `adb install -r` if the signing keystore changed.
- **Direct Gradle invocation fails on `\\wsl.localhost`:** Always build via `scripts/build-android.ps1`, which stages to `D:\android-dev\build-staging\ancilla-android`.
