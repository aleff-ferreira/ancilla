# Code Signing Policy

Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

This document describes how Ancilla's official Windows binaries are built, reviewed, signed, and distributed so users and automated trust evaluators can verify their origin.

## Scope and Licensing

- **Repository:** [aleff-ferreira/ancilla](https://github.com/aleff-ferreira/ancilla)
- **License:** [GNU AGPL v3 (`AGPL-3.0-only`)](LICENSE) — OSI-approved open-source license with no proprietary components bundled in releases.
- **Software behavior:** Ancilla is strictly free of malware, adware, unwanted installers, telemetry, or hidden network activity. All release installers bundle only Ancilla's own workspace artifacts, open-source dependencies listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), and the official Node.js runtime fetched by checksum.

## Roles and Governance

- **Maintainer, Committer, and Release Approver:** Aleff Ferreira Francisco (`@aleff-ferreira`).
- **Account security:** Multi-factor authentication (MFA) is mandatory on GitHub and SignPath accounts with publish or signing privileges.
- **Branch and tag controls:** Releases are built strictly from immutable `v*` tags on `main` protected by GitHub tag rulesets, and publishing requires manual approval in the protected `release` deployment environment.

## Trusted Build and Signing Pipeline

Official Windows installers (`Ancilla_<version>_x64-setup.exe`) are never built or signed on local developer workstations:

1. Tagged commits are built exclusively inside pinned GitHub Actions runners (`windows-2025-vs2026`) by [the Release workflow](../.github/workflows/release.yml) into a private draft release.
2. When SignPath credentials are configured in repository secrets, the installer artifact produced by CI is uploaded to GitHub Actions artifacts and submitted via commit-pinned `signpath/github-action-submit-signing-request` to SignPath's Hardware Security Module (HSM). Private signing keys never leave SignPath's HSM.
3. After signing, CI verifies the Authenticode signature (`Get-AuthenticodeSignature`), re-signs the installer with Tauri's minisign updater key, verifies the signature against the public key trusted by installed copies, and checks every artifact size and SHA-256 digest in the keyless `publish` job before the draft becomes public.

## Privacy Policy

- **Application runtime:** Ancilla runs locally on the user's machine and sends zero telemetry, crash analytics, or usage tracking to AMAZONIA WORKS or SignPath. Prompts and workspace files are transmitted only to the AI CLI, local model server, or API endpoint explicitly selected by the user.
- **Signing service metadata:** Build artifacts and CI run metadata submitted during release signing are processed by SignPath GmbH strictly for certificate issuance, timestamping, and audit logging under [SignPath's Privacy Policy](https://about.signpath.io/terms/privacy).

## Verifying Official Downloads

Users on Windows can verify any official installer with PowerShell:

```powershell
Get-AuthenticodeSignature .\Ancilla_<version>_x64-setup.exe | Format-List Status, SignerCertificate, TimeStamperCertificate
```

A valid release signed through SignPath Foundation reports `Status : Valid` and matches the certificate subject issued to SignPath Foundation / AMAZONIA WORKS. If any policy violation, malware, or security compromise occurs, SignPath Foundation retains the right to suspend signing access or revoke the certificate immediately.
