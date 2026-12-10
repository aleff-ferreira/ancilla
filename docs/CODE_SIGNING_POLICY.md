# Code Signing Policy

Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

This document describes how Ancilla's official Windows binaries are built, reviewed, signed, and distributed so users and automated trust evaluators can verify their origin.

## Scope and Licensing

- **Repository:** [aleff-ferreira/ancilla](https://github.com/aleff-ferreira/ancilla)
- **License:** [GNU AGPL v3 (`AGPL-3.0-only`)](../LICENSE) — OSI-approved open-source license with no proprietary components bundled in releases.
- **Software behavior:** Ancilla is strictly free of malware, adware, unwanted installers, telemetry, or hidden network activity. All release installers bundle only Ancilla's own workspace artifacts, open-source dependencies listed in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md), and the official Node.js runtime fetched by checksum.

## Roles and Governance

- **Maintainer, Committer, and Release Approver:** Aleff Ferreira Francisco (`@aleff-ferreira`).
- **Account security:** Multi-factor authentication (MFA) is mandatory on GitHub and SignPath accounts with publish or signing privileges.
- **Branch and tag controls:** Releases are built strictly from immutable `v*` tags on `main` protected by GitHub tag rulesets, and publishing requires manual approval in the protected `release` deployment environment.

## Trusted Build and Signing Pipeline

Official Windows binaries (`Ancilla.exe`, bundled helper scripts, uninstaller, and `Ancilla_<version>_x64-setup.exe`) are never built or signed on local developer workstations:

1. Tagged commits are built exclusively inside pinned GitHub Actions runners (`windows-2025-vs2026`) by [the Release workflow](../.github/workflows/release.yml) into a private draft release.
2. Depending on configured repository secrets, CI authenticates to one of the supported HSM / certificate signing providers:
   - **Azure Artifact Signing (Microsoft Trusted Signing):** Signs `Ancilla.exe`, bundled PowerShell sidecar scripts, the NSIS uninstaller, and `Ancilla_<version>_x64-setup.exe` inline during Tauri bundling via `scripts/sign-windows.ps1` with SHA-256 and RFC 3161 timestamping (`http://timestamp.acs.microsoft.com`). Private signing keys remain inside Microsoft Azure HSMs.
   - **SignPath Foundation (free OSS signing):** Runs a two-stage signing flow via commit-pinned `signpath/github-action-submit-signing-request` — first signing the compiled `Ancilla.exe` binary before NSIS packaging, then signing the outer `Ancilla_<version>_x64-setup.exe` installer. Private signing keys never leave SignPath's HSM.
   - **EV/OV Code Signing Certificate (PFX):** Signs all binaries and scripts inline via `scripts/sign-windows.ps1` with SHA-256 and RFC 3161 timestamping.
3. After signing, CI verifies `Get-AuthenticodeSignature` is `Valid` on **both** the installed `Ancilla.exe` and `Ancilla_<version>_x64-setup.exe`, re-signs the installer with Tauri's minisign updater key, verifies the signature against the public key trusted by installed copies, and checks every artifact size and SHA-256 digest in the keyless `publish` job before the draft becomes public.

## Privacy Policy

- **Application runtime:** This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it. Ancilla runs locally on the user's machine and sends zero telemetry, crash analytics, or usage tracking to AMAZONIA WORKS, Microsoft, or SignPath. Prompts and workspace files are transmitted only to the AI CLI, local model server, or API endpoint explicitly selected by the user, and automatic GitHub Releases update checks can be paused at any time in **Settings**.
- **Signing service metadata:** Build artifacts and CI run metadata submitted during release signing are processed strictly for certificate issuance, timestamping, and audit logging under [SignPath's Privacy Policy](https://about.signpath.io/terms/privacy) or Microsoft Azure's privacy statement when Azure Artifact Signing is configured.

## Verifying Official Downloads

Users on Windows can verify both the downloaded installer and the installed desktop binary with PowerShell:

```powershell
Get-AuthenticodeSignature .\Ancilla_<version>_x64-setup.exe | Format-List Status, SignerCertificate, TimeStamperCertificate
Get-AuthenticodeSignature "$env:LOCALAPPDATA\Ancilla\Ancilla.exe" | Format-List Status, SignerCertificate, TimeStamperCertificate
```

A valid signed release reports `Status : Valid` with a timestamped SHA-256 certificate issued to AMAZONIA WORKS / SignPath Foundation. If any policy violation, malware, or security compromise occurs, SignPath Foundation retains the right to suspend signing access or revoke the certificate immediately.

## Handling Antivirus False Positives

Ancilla uses native Win32 DPAPI (`CryptProtectData` / `CryptUnprotectData`), avoids hidden PowerShell credential/download-cradle patterns, and signs both inner executables and outer installers when signing credentials are configured. If Microsoft Defender ever flags a signed release as a false positive, submit the signed `Ancilla_<version>_x64-setup.exe` (and `Ancilla.exe` if flagged) as a software developer through [Microsoft Security Intelligence](https://www.microsoft.com/en-us/wdsi/filesubmission) rather than asking users to disable Defender or add antivirus exclusions.
