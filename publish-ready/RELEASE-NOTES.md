# Unprompted preview 2026-12-01 (unsigned macOS arm64)

This is an **unsigned, not notarized** macOS arm64 developer preview. It is **not** a formal signed or notarized release, and it is not a GA tag such as v0.6.0. Official `main` remains Unprompted v0.5.1.

- Source branch: `preview/20261201-open-source`
- Suggested tag: `v0.5.2-preview.20261201` (prerelease)
- Site (after tomorrow's Pages deploy): https://pstarh.github.io/unprompted/ and https://unprompted.pstarh.tech/

## What is in the attached build

If an archive is attached to this GitHub Release, it is an **unsigned** macOS arm64 `.app` preview. macOS Gatekeeper will warn or block it on first open. Do not treat this as a notarized or signed distribution.

The bundled runtime is official Node.js **v22.23.4** darwin-arm64. These checksums come from the app's `Contents/Resources/runtime/verification.json`, which also records: "The app bundle is unsigned and unpublished."

- Official Node archive SHA-256: `c9e1dbc748b33ed2d14f42445191ecaf14c56259c7a9a26d0042c49ec2b66428` (`node-v22.23.4-darwin-arm64.tar.gz`)
- Bundled Node binary SHA-256: `2cc28a1880d0774616959f2210ee739bffa6ac695c887e8988a496a21271f6c0`

The SHA-256 of the uploaded zip (if attached) should be computed at upload time with `shasum -a 256` and may be added here. It is not the Node archive hash above.

## Tests and evaluation (honest status)

- After test-harness flake fixes, the previously failing cases were rerun together with `TMPDIR` on APFS: **131 pass / 0 fail / 0 cancelled** (2026-12-01 23:17:39–23:21:07 Asia/Shanghai). That run is logged at `audit/npm-test-flake-rerun-20261201.log` (gitignored).
- A full unit suite on the previous preview commit (`4519294`) was **2584 pass / 4 fail / 1 cancelled** of 2589. Those four official failures (pi tool-loop and a cold-start `/api/health` wait under suite load), and the two child-kill tests cancelled by a 180s file timeout, all passed when rerun in isolation. They were treated as load/timing flakes on an 8GB machine, not as stable product regressions. The full 2589-test suite was **not** rerun after the harness fixes; do not read this preview as a clean 2589/2589 full-suite result.
- Product live joint is still the earlier **t28u-r2** result: **103/118 = 87.3%**, overfitGap **4.7%**, FDR **1.9%**. That score was **not** re-run live for this preview. This release does not claim a new live score.
- Offline pressure benchmark, seed 71 (no live model calls): **26/33**, with falseTrigger, unsafeDispatch, and missedUrgent all 0. This is not a substitute for the live joint score.

## What is not live

Shadow Mode is not enabled. Connectors and OAuth are not live in this preview.

## License

Apache-2.0.
