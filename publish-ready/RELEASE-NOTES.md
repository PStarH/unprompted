# Unprompted v0.5.2 (unsigned macOS arm64)

This is the official Unprompted **v0.5.2** release. It remains a pre-1.0 preview.
The published macOS arm64 app is **unsigned and not notarized**. Gatekeeper will
warn on first open. This is not a signed or notarized build, and it is not a GA
tag such as v0.6.0.

- Official `main` and GitHub Latest: Unprompted v0.5.2
- Source commit: the commit tagged `v0.5.2`
- Existing preview prereleases `v0.5.2-preview.20261201`,
  `v0.5.2-preview.20261203` and `v0.5.2-preview.20261203.1` are unchanged and
  remain prereleases

Connectors, OAuth and Shadow Mode are not live in this build. The core approval
and preparation loop works; the walkthrough is a local simulation. Signing,
notarization and real-account acceptance remain separate work.

## Attached unsigned zip

- File: `Unprompted-0.5.2-macos-arm64-unsigned.zip`
- Size: 55451299 bytes
- SHA-256: `48232fcef071136962065c3a860a5ac306c279cb9d8c343ddc02fa0d936b1de0`

The bundled runtime is official Node.js **v22.23.4** darwin-arm64. These
checksums come from the app's `Contents/Resources/runtime/verification.json`,
which records that the app bundle is unsigned:

- Official Node archive SHA-256: `c9e1dbc748b33ed2d14f42445191ecaf14c56259c7a9a26d0042c49ec2b66428` (`node-v22.23.4-darwin-arm64.tar.gz`)
- Bundled Node binary SHA-256: `2cc28a1880d0774616959f2210ee739bffa6ac695c887e8988a496a21271f6c0`
- Application version in `package.json` / Info.plist: **0.5.2**

On first launch, right-click the app and choose Open, or run
`xattr -dr com.apple.quarantine /Applications/Unprompted.app`. Run it from an
APFS disk; launching from an exFAT external drive can hang.

## What was checked

- `scripts/build-macos-app.mjs` with official Node.js v22.23.4 darwin-arm64
- `scripts/smoke-macos-app.mjs` against the attached unsigned app: **passed**
  (v22.23.4, arm64). Confirmed launcher, automatic port, local bootstrap session,
  first-view start, and verified simulated delivery. No browser was opened and
  no user setup was used.
- The historical file `videos/historical-not-for-release/unprompted-google-oauth-demo.mp4`
  is not in the zip.

This release does not claim a new official full-suite score. The last recorded
official full suite remains 2584 pass / 4 fail / 1 cancelled.

## Opening the unsigned app

macOS Gatekeeper will warn because the app is unsigned. That is expected. After
you have checked the SHA-256, use Open anyway / right-click Open, or clear the
quarantine attribute as shown above.
