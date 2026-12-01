# Go-live commands (do not run tonight)

These are for the morning of 2026-12-02 (Asia/Shanghai), after a final look at the materials. Regular git push only. Never force-push. Never rewrite history. Do not merge official `main` unless Pages cannot be updated any other way.

Run from the preview worktree only:

`/Volumes/WorkDisk/tmp/unprompted-preview-20261201`

## 1. Confirm the local tree

```
git status -sb
git rev-parse HEAD
# Expect branch preview/20261201-open-source, a clean worktree, and the HEAD recorded in MORNING-READY.md
```

## 2. Push the preview branch

```
git push -u origin preview/20261201-open-source
```

Do not push `main`. Do not `--force`.

## 3. Zip the unsigned app and record the zip hash

```
ditto -c -k --keepParent \
  /Volumes/WorkDisk/tmp/unprompted-preview-20261201-macos-arm64-unsigned.app \
  /tmp/Unprompted-macos-arm64-unsigned-preview-20261201.zip
shasum -a 256 /tmp/Unprompted-macos-arm64-unsigned-preview-20261201.zip
```

Optionally paste the zip SHA-256 into `publish-ready/RELEASE-NOTES.md` before creating the Release. A previous partial zip in `/tmp` was deleted on 2026-12-01 because the ditto run was interrupted; do not reuse a short leftover file.

## 4. Create the prerelease tag and GitHub Release

Suggested tag: `v0.5.2-preview.20261201` (not `v0.6.0`). Mark it as a prerelease.

```
gh release create v0.5.2-preview.20261201 \
  --repo PStarH/unprompted \
  --prerelease \
  --target preview/20261201-open-source \
  --title "Unprompted preview 2026-12-01 (unsigned macOS arm64)" \
  --notes-file publish-ready/RELEASE-NOTES.md \
  /tmp/Unprompted-macos-arm64-unsigned-preview-20261201.zip
```

Do not attach `videos/historical-not-for-release/unprompted-google-oauth-demo.mp4`. Do not upload secrets.

## 5. Update GitHub Pages without replacing official v0.5.1 main

`.github/workflows/pages.yml` deploys on push to `main` (paths `website/**`, `docs-site/**`) and also supports `workflow_dispatch`. Official `origin/main` is still v0.5.1 (`137949bf`). Prefer dispatch from the preview branch:

```
gh workflow run pages.yml --ref preview/20261201-open-source --repo PStarH/unprompted
```

Then watch the run and confirm the live site actually updated:

- https://pstarh.github.io/unprompted/
- https://unprompted.pstarh.tech/ (custom domain already on the Pages site)

The landing hides a decorative star count when stars are 0. Do not invent a count.

If `workflow_dispatch` from the preview ref is refused, stop and reconsider. Only a regular (non-force) merge/push to `main` would be the fallback, and only if that is the only honest way to update the live site.

## 6. Outreach

Drafts are in `outreach/drafts.md`. Still do not post, email, tweet, or open Discussions until there is an explicit instruction to send a named message to a named audience.
