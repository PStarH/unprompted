# Outreach drafts — 2026-12-01 unsigned preview

Public go-live was deferred to the morning of 2026-12-02 (Asia/Shanghai). These drafts stay unpublished until an explicit send instruction.

Status: drafts only. Do not post, email, tweet, or open GitHub Discussions until there is an explicit instruction to send a named message to a named audience.

These notes replace earlier t32u draft language with facts from the 2026-12-01 Asia/Shanghai preview work. Historical `outreach/drafts.md` was not present in this preview worktree, so this file is newly written rather than a line-by-line refresh of a prior copy.

Do not invent a GitHub star count. The public repository currently has 0 stars; omit a count rather than advertising ★ 0.

## Facts to keep in every channel

- This is an **unsigned, not notarized** macOS arm64 preview. It is **not** a formal signed or notarized release.
- Source is on branch `preview/20261201-open-source` of https://github.com/PStarH/unprompted. Official `main` remains Unprompted v0.5.1.
- Product live joint score is still the earlier t28u-r2 result: **103/118 = 87.3%**, overfitGap **4.7%**, FDR **1.9%**. That score was not re-run live for this preview. Do not announce a new live score.
- Offline pressure benchmark (seed 71, no live model calls): 26/33, with falseTrigger, unsafeDispatch, and missedUrgent all 0. This is not a substitute for the live joint score.
- Shadow Mode is not enabled. Connectors and OAuth are not live in this preview.
- Unit tests: after test-harness flake fixes, the previously failing cases were rerun together (131 tests, all passed). A prior full-suite run on the previous HEAD was 2584 pass / 4 fail / 1 cancelled of 2589, and those remaining fails passed in isolation (load/timing on an 8GB machine). Do not claim a clean 2589/2589 full-suite result unless a new full run is recorded.
- macOS Gatekeeper will warn about an unsigned app. Testers should treat it as a developer preview, not a packaged App Store or notarized build.

## Short post (English)

Unprompted is a local-first, open-source assistant that keeps your attention and skips the setup theatre. We published an **unsigned macOS arm64 preview** (not signed, not notarized — not a formal release):

https://github.com/PStarH/unprompted

Site: https://pstarh.github.io/unprompted/ (also https://unprompted.pstarh.tech/)

This preview is for people willing to look at the source and try a developer build. Shadow Mode and connectors are not live. The last recorded product live joint remains 103/118 (87.3%), overfit gap 4.7%, FDR 1.9% — we did not run a new live joint for this preview. If you try the unsigned macOS build, expect Gatekeeper to warn; please read the release notes first.

If you want to test, review the architecture, or help with a future signed build, open an issue on the repo or get in touch.

## Short post (中文)

Unprompted 是本地优先的开源助手，想把注意力留在你这边，而不是留在配置流程里。我们发布了一份 **未签名、未公证的 macOS arm64 预览**（不是正式的签名/公证版本）：

https://github.com/PStarH/unprompted

站点：https://pstarh.github.io/unprompted/（以及 https://unprompted.pstarh.tech/）

这次预览面向愿意看源码、愿意试开发者构建的人。Shadow Mode 和 connectors 都还没有上线。产品 live joint 仍沿用此前 t28u-r2 的 103/118（87.3%），overfit gap 4.7%，FDR 1.9%；这次预览没有重跑 live joint。如果试用未签名的 macOS 构建，Gatekeeper 会警告，请先读 Release 说明。

如果想试用、一起看架构，或帮忙准备以后的签名版本，请在仓库开 issue，或直接联系。

## Longer note for invited testers

Thank you for being willing to try an early Unprompted preview.

What you are getting is an unsigned macOS arm64 build plus the source on `preview/20261201-open-source`. It is not notarized, and it is not a formal v0.6.0 (or other GA) release. Official `main` is still v0.5.1. macOS will likely block or warn on first open because the app is unsigned.

Please do not expect Shadow Mode, live connectors, or OAuth to be turned on. The last recorded product live evaluation is still t28u-r2 (103/118 = 87.3%, overfit gap 4.7%, FDR 1.9%). We are not claiming a new live score for this preview.

If something breaks, a log excerpt, the macOS version, and the release tag are the most useful things to send back. Issues on the GitHub repo are welcome; we have not enabled a new Discussions forum as part of this preview.

## What not to say

- Do not call this a signed, notarized, or App Store release.
- Do not say Shadow Mode or connectors are available.
- Do not quote a new live joint score, and do not present the offline seed-71 26/33 run as the product score.
- Do not invent GitHub stars or show a decorative ★ 0 as if it were social proof.
- Do not promise a ship date for a signed build.
