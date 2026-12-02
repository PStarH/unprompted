# Unprompted preview 2026-12-03 (unsigned macOS arm64)

This is an **unsigned, not notarized** macOS arm64 developer preview. It is **not** a formal signed or notarized release, and it is not a GA tag such as v0.6.0. Official `main` remains Unprompted v0.5.1 (`137949bf9e65d537bdd00494a76f1cd9a36fe053`, Latest on GitHub).

- Source tip: the commit tagged `v0.5.2-preview.20261203` (this prerelease target)
- Public Pages / preview branch: `preview/20261201-open-source`
- Named complete line: `preview/20261203-complete` (same history)
- Prerelease tag: `v0.5.2-preview.20261203`
- Site: https://unprompted.pstarh.tech/ and https://pstarh.github.io/unprompted/
- The earlier prerelease `v0.5.2-preview.20261201` is unchanged

## Attached unsigned zip

- File: `Unprompted-macos-arm64-unsigned-preview-20261203.zip`
- Size: 56,484,845 bytes
- SHA-256: `91f7273f89ba6aa3c2d0822f1f826e7e05f45a6ce42ff1b6be96d7b928e808d9`

macOS Gatekeeper will warn or block this on first open. Do not treat it as a notarized or signed distribution.

The bundled runtime is official Node.js **v22.23.4** darwin-arm64. These checksums come from the app's `Contents/Resources/runtime/verification.json`, which records: "The app bundle is unsigned and unpublished." `package.json` / Info.plist application version remains **0.5.1** (the official numeric version).

- Official Node archive SHA-256: `c9e1dbc748b33ed2d14f42445191ecaf14c56259c7a9a26d0042c49ec2b66428` (`node-v22.23.4-darwin-arm64.tar.gz`)
- Bundled Node binary SHA-256: `2cc28a1880d0774616959f2210ee739bffa6ac695c887e8988a496a21271f6c0`

## Tests actually run for this preview (8GB Mac, focused only)

A new full 2589-test suite was **not** run (memory). Official full-suite result remains the earlier 2589-run: **2584 pass / 4 fail / 1 cancelled**. Do not read this preview as a clean 2589/2589 score.

Focused checks on the preview line after porting later local work (`b21a3e9` and the packaging/site follow-up in this tag), with `TMPDIR=/tmp` and Node v22.22.0 (packaging used official Node v22.23.4 inside the app):

- `test/preexecution-ledger.test.js`, `test/preexecution-ledger-integration.test.js`, `test/model-setup.test.js`, `test/native-sources.test.js`, `test/local-session.test.js`, `test/ui-render.test.js`: **60 pass / 1 fail**. The failure is `the persistent source launcher starts unconfigured without playing the rule demo or removing state` — the 12s `Ready →` wait timed out under memory pressure (about 7 GB swap in use; `server.js` was often in uninterruptible I/O while loading `better-sqlite3` from an external volume). When the modules were warm, the same launcher did become ready in about 6 seconds in a manual run.
- `test/mcp-api.test.js`: **2 pass** (44s)
- `test/http-server-transport.test.js`: **1 pass**
- `test/demo.test.js`: **1 pass**
- `test/web-install.test.js`: **1 pass**
- `test/pi-runtime.test.js`: **cancelled / timed out after 60s** (file did not finish loading or starting under the same memory pressure; not treated as a product assertion failure)
- `scripts/smoke-macos-app.mjs` against the attached unsigned app: **passed** (v22.23.4, arm64). Confirmed launcher, automatic port, local bootstrap session, first-view start, and verified simulated delivery. No browser was opened and no user setup was used.

## What is not live

Shadow Mode is not enabled. Connectors and OAuth are not live in this preview.

## License

Apache-2.0.
