# Release acceptance / 发布验收（not a release approval）

This is v0.5.1 candidate scope. No new provider scopes, real grants or external
write permissions are conferred by semantic routing. Read [regrant notes](REGRANT_NOTES.md)
and [activation safety](ACTIVATION_AUDIT_NOTES.md) before enabling optional modes.

## Reproducible local checks, serial and isolated

Use a clean source export, pinned lockfile and Node22. Do not import user state,
connector clients, OAuth files, shell secrets or account sessions. Use a fresh
HOME/config/TMPDIR; inspect `scripts/start.mjs` and the package/smoke scripts
before running installation. Run `npm ci --include=optional --ignore-scripts
--no-audit --no-fund`, then `npm rebuild better-sqlite3`. The native rebuild is an
explicit required install script, not an instruction to run arbitrary scripts.

Run `node --test --test-concurrency=1 test/web-install.test.js
test/durable-schema-upgrade.test.js test/semantic-routing-production.test.js
test/artifact-recovery-matrix.test.js test/full-chain-recovery.test.js`, then
`node scripts/test-runner.mjs --test-concurrency=1`, syntax/public/slop and strict
base-to-HEAD diff checks. The clean upgrade test must preserve local synthetic
SQLite data; a new empty workspace alone is not upgrade evidence.

`artifact-recovery-matrix.test.js` closes/reopens the real fixture DB for Gmail,
Outlook, Notion, Notes and Reminders after an accepted write/readback outage. Each
adapter covers successful recovery, continued outage and revoked grant. Provider
state is a mock and accepted writes must remain exactly one. The existing crash
harness additionally covers process death and ambiguous receipts. These tests do
not replace live OAuth/OS permissions or true remote acceptance/readback evidence.

## Controlled real-account acceptance (NOT performed by this audit)

For each supported adapter, a human must explicitly approve a disposable account,
least-privilege scope and disposable target. Record client/distribution approval,
consent/regrant, restart/token expiry, denied/revoked permission, network loss
before dispatch, timeout after accepted dispatch, independent receipt/readback,
no blind resend and manual repair messaging. Never infer success from HTTP200 or
reuse an unknown receipt as proof of completion. Gmail existing Pub/Sub resources
require trusted owner labels on both resources, the expected topic and safe409
race handling; foreign/missing ownership must stop without IAM/resource mutation.
Notion distribution approval and Apple OS permission prompts need real evidence.
No real account/provider/config/grant actions are authorized by this runbook.

For optional semantic routing, obtain separate data/spend approval. Evaluate an
unseen private corpus, uncertainty, dangerous false positives, context limits,
cost and latency. A model answer never grants authority or clears a hold. Default
off is intentional; scripted fixtures and the public benchmark are not a claim
that the optional mode has passed live semantic acceptance.

## Browser and human acceptance

Existing browser harnesses use isolated profiles and mocked APIs. Re-run calm,
appearance, page-focus, durable-workspace, realtime-setup and interaction-contract
serially. They exercise keyboard/theme/bilingual/narrow viewports but do not prove
manual visual quality or screen-reader usability. Human checks:320/390/768/1440,
light/dark/system reload, reduced motion/zoom, Tab/Shift+Tab/Cmd+K/Escape and focus
return across overlapping dialogs; English/Chinese strings; real screen-reader.
Measure actual human first-use recovery separately; never label fixture elapsed
time as human<5min. Do not connect real accounts during visual inspection.

## Platform/package evidence and external gates

CI declares Node20/22 Linux behavioral checks, three-OS persistent-install,
upgrade/routing/recovery checks and separate unsigned macOS arm64/Intel package
smoke jobs. A workflow definition is not a successful remote run. Do not dispatch,
publish or upload artifacts just to fill this checklist. Windows/Linux web
runtime evidence is distinct from a native Mac app. Cross-platform assumptions,
unsupported native integrations and skipped OS tests must be called out.

On macOS, build to a **new** output with `node scripts/build-macos-app.mjs --out
/absolute/unique/Unprompted.app`, without client flags, then `node
scripts/smoke-macos-app.mjs /absolute/unique/Unprompted.app`. Verify the Node archive
checksum, packaged source/guide bytes, isolated simulation, upgrade/receipt state
and leaf manifest. This is unsigned local evidence only. Signing identity,
notarization, Gatekeeper/download launch, Intel/Windows/OS-version validation,
protected release approval and actual distribution remain external gates. Never
invent a signing identity, notarization receipt or remote CI result.
