# Ancilla Android Companion (`apps/android`)

Kotlin and Jetpack Compose companion application (`com.ancilla.companion`) for Samsung Galaxy A55 5G (`SM-A556E`) and Android Emulator (`sentinel_check`).

See [docs/android-companion.md](../../docs/android-companion.md) for the full user and developer guide covering pairing, LAN TLS/tunnel setup, offline model provisioning, and troubleshooting.

## Target Configuration

- **Package / ID:** `com.ancilla.companion`
- **SDKs:** `minSdk 26`, `targetSdk 36`, `compileSdk 36` (`Java 17` / Kotlin `2.4.21`)
- **ABIs:** `arm64-v8a`, `x86_64`
- **UI & Persistence:** Jetpack Compose Material 3 (`2026.03.01`), `androidx.sqlite:sqlite-bundled:2.7.1` (`FTS5`), `AndroidKeyStore` (`AES-256-GCM`), OkHttp `5.3.2` (SPKI TLS pinning + SSE/WS), CameraX `1.6.2` + ZXing `3.5.4`
- **On-Device Voice & LLM:** `sherpa-onnx` AAR `2.0.3` (`silero_vad.onnx`, streaming Zipformer/Nemotron ASR, Supertonic 3 TTS) + `litertlm-android:0.20.0` (`Qwen3-0.6B.litertlm` / `gemma-4-E2B-it.litertlm`)

## Common Commands

### Linux / CI

```bash
# Run JVM unit tests, build release + debug APKs, verify APK signatures, and write SHA-256 manifest
bash ../../scripts/build-android.sh --assemble-android-test
```

Release artifacts are staged under `app/build/release-artifacts/` (`Ancilla_<version>_android.apk`, `Ancilla_<version>_android-debug.apk`, and `Ancilla_<version>_android.sha256`).

### Windows PowerShell

```powershell
# Run JVM unit tests and build debug + release + instrumentation APKs (UNC-safe NTFS staging)
powershell -ExecutionPolicy Bypass -File "..\..\scripts\build-android.ps1" -Tasks "testDebugUnitTest,assembleDebug,assembleRelease,assembleDebugAndroidTest"

# Install and launch on an attached device or emulator
powershell -ExecutionPolicy Bypass -File "..\..\scripts\build-android.ps1" -Install -Launch -Serial emulator-5554

# Stage sherpa-onnx AAR and push offline voice/LLM models over ADB
powershell -ExecutionPolicy Bypass -File "..\..\scripts\provision-android-models.ps1" -Serial emulator-5554
```

Outputs are copied back to `app/build/outputs/apk/release/app-release.apk`, `app/build/outputs/apk/debug/app-debug.apk`, and `app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk`.

## Module Layout

- `app/src/main/java/com/ancilla/companion/core/assistant/` — Deterministic Kotlin mirror of Ancilla profile defaults, secret filtering, memory ranking, prompt assembly, and voice prompt construction.
- `app/src/main/java/com/ancilla/companion/core/data/` — Bundled SQLite + FTS5 continuity database (`ContinuityStore`, including cached Orchestrator runs) and bidirectional `SyncManager`.
- `app/src/main/java/com/ancilla/companion/core/model/` — Wire DTOs (Continuity, Orchestrator Run Monitor, Desktop Providers, Tailnet Fleet), voice protocol frames, and SSE reducer.
- `app/src/main/java/com/ancilla/companion/core/models/` — Offline `ModelManifest`, `.part`/SHA-256 `ModelDownloader`, and `ModelStorage`.
- `app/src/main/java/com/ancilla/companion/core/network/` — `CompanionApiClient`, `_ancilla._tcp` `NsdDiscovery`, `NetworkConnectivityObserver`, `ConnectionManager`, `VoiceWebSocketClient`, and `EventStreamClient`.
- `app/src/main/java/com/ancilla/companion/core/security/` — Android Keystore `CredentialStore` and SPKI-pinned `PinningTlsFactory`.
- `app/src/main/java/com/ancilla/companion/core/voice/` — `AudioRecord` AEC capture, pre-speech ring buffer, `SherpaVoiceEngine`, `LiteRtLocalInferenceEngine`, `TurnTaker`, `PcmAudioPlayer`, `SpokenLedger`, and `AncillaVoiceMetrics`.
- `app/src/main/java/com/ancilla/companion/ui/` — Compose screens (`call/`, `pairing/`, `threads/`, `runs/`, `settings/`, `components/`, `theme/`) and `CompanionViewModel`.
- `app/src/test/` and `app/src/androidTest/` — JVM unit tests and on-device instrumentation E2E suites.
