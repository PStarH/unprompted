# Unprompted preview 2026-12-03.1 (unsigned macOS arm64)

This is an **unsigned, not notarized** macOS arm64 developer preview. It is **not** a formal signed or notarized release, and it is not a GA tag such as v0.6.0. Official `main` remains Unprompted v0.5.1 (`137949bf9e65d537bdd00494a76f1cd9a36fe053`, Latest on GitHub).

- Source tip: the commit tagged `v0.5.2-preview.20261203.1` (this prerelease target)
- Public Pages / preview branch: `preview/20261201-open-source`
- Named complete line: `preview/20261203-complete` (same history)
- Prerelease tag: `v0.5.2-preview.20261203.1`
- Site: https://unprompted.pstarh.tech/ and https://pstarh.github.io/unprompted/
- Earlier prereleases `v0.5.2-preview.20261201` and `v0.5.2-preview.20261203` are unchanged

## What landed in this increment

Unique leftover product-facing UI from a local dirty worktree (`attachment-ux`): the app can show MCP attachment descriptors (kind, MIME, size) without keeping file bytes or provider URLs. The unsigned-app launcher template was also fixed so the bootstrap URL line is valid JavaScript and the app can be rebuilt.

## Attached unsigned zip

- File: `Unprompted-macos-arm64-unsigned-preview-20261203.1.zip`
- Size: 56,540,566 bytes
- SHA-256: `f61659d5d488827f6885efe28a8313a9572c9ee004089b1adc36d8948b0fba16`

macOS Gatekeeper will warn or block this on first open. Do not treat it as a notarized or signed distribution.

The bundled runtime is official Node.js **v22.23.4** darwin-arm64. These checksums come from the app's `Contents/Resources/runtime/verification.json`, which records: "The app bundle is unsigned and unpublished." `package.json` / Info.plist application version remains **0.5.1** (the official numeric version).

- Official Node archive SHA-256: `c9e1dbc748b33ed2d14f42445191ecaf14c56259c7a9a26d0042c49ec2b66428` (`node-v22.23.4-darwin-arm64.tar.gz`)
- Bundled Node binary SHA-256: `2cc28a1880d0774616959f2210ee739bffa6ac695c887e8988a496a21271f6c0`

## Tests actually run for this increment (8GB Mac, focused only)

A new full 2589-test suite was **not** run (memory). Official full-suite result remains the earlier 2589-run: **2584 pass / 4 fail / 1 cancelled**. Do not read this preview as a clean 2589/2589 score.

Focused checks on the preview line after porting the attachment-descriptor UI (`fee7527`) and the launcher-template fix (`8f05dc7`), with `TMPDIR=/tmp` and Node v22.22.0 (packaging used official Node v22.23.4 inside the app):

- `test/tool-attachments.test.js`: **8 pass / 0 fail**
- `test/mcp-api.test.js`: **2 pass / 0 fail**
- `scripts/smoke-macos-app.mjs` against the attached unsigned app: **passed** (v22.23.4, arm64). Confirmed launcher, automatic port, local bootstrap session, first-view start, and verified simulated delivery. No browser was opened and no user setup was used.

Earlier focused checks from `v0.5.2-preview.20261203` are not re-asserted here.

## What is not live

Shadow Mode is not enabled. Connectors and OAuth are not live in this preview.

## License

Apache-2.0.
