# Real-time synchronization

Notifications wake the existing connector's incremental reader. Content still passes through normal checkpoints, the SQLite inbox, activation and task idempotency checks. Notifications are invalidations, not a replacement content/event archive. Low-frequency reconciliation stays enabled for every remote connector.

## A relay on your Mac, without a VPS

The relay's default port is **8787**, overridden by `RELAY_PORT`. It listens on `127.0.0.1` unless `RELAY_HOST` is set. Expose this relay alone, never the workspace/UI server.

Install the free `cloudflared` client, then start a Quick Tunnel:

```sh
cloudflared tunnel --url http://127.0.0.1:8787 --protocol http2
```

Copy its generated HTTPS origin. In another terminal, initialize a private relay directory on the Mac's internal disk and start the existing relay:

```sh
node scripts/realtime-relay.mjs init "$HOME/Library/Application Support/Unprompted/relay" https://YOUR-NAME.trycloudflare.com
node scripts/realtime-relay.mjs serve "$HOME/Library/Application Support/Unprompted/relay"
```

Import that directory's `client.json` under **Accounts → Realtime**. The file contains a reader key and a separate management key. They are saved privately, never echoed by setup/status/export responses. The management key allows the desktop to create/update/delete receiver routes; the reader key cannot do this. OAuth credentials stay on the desktop and are never sent to the relay.

A fresh relay can connect before routes exist. Enable the desired provider under its in-app setup instructions. Automatic subscriptions require the management key; legacy manually configured routes still work with a reader key alone.

Quick Tunnel URLs change when the tunnel restarts and are intended for temporary tests. API-managed subscriptions are reconfigured when a new relay origin is saved. Notion, Todoist and manually configured Slack/GitHub callbacks must be changed in their provider consoles. For a stable free hostname, use Tailscale Funnel after installing and signing into Tailscale, enabling Funnel and satisfying its account/network prerequisites:

```sh
tailscale funnel 8787
```

Use the HTTPS origin Funnel reports. Keep `tailscale`/`cloudflared`, the relay and the Mac running. A Mac-hosted relay cannot accept deliveries while the Mac is asleep or shut down. Providers may retry or retain notifications for limited periods, but this is not an offline-delivery guarantee. On restart, provider checkpoints and reconciliation recover the changes that the provider still exposes.

Cloudflare Tunnel needs outbound connectivity on TCP/UDP 7844. If a VPN/TUN or proxy prevents connection, fix that network path; do not expose the desktop UI or disable provider signature validation as a workaround. No Docker, Caddy, VPS or paid hosting is required.

## Provider setup and lifecycle

Detailed console steps are shown in the Realtime panel, including the generated callback for each configured resource. Each callback has the form `https://RELAY/hooks/OPAQUE_ROUTE_ID`.

| Source | Automatic operations | User prerequisites / limitations |
| --- | --- | --- |
| Gmail | Deterministic Pub/Sub topic/subscription, Gmail publisher IAM, authenticated push configuration, mailbox watch, daily renewal and cleanup of owned resources | Explicit opt-in. Google Cloud project matching the OAuth client, Pub/Sub scope, push service account and IAM permissions. **Google requires Cloud Billing for Pub/Sub even for its free tier.** Unprompted never enables billing; leave Gmail push off to use polling without this Cloud setup. No service is purchased automatically. |
| Drive / Docs / Sheets / Slides | `changes.watch`, expiry tracking, replacement channels with overlap, channel stop | Drive read scope. Notifications cover accessible Drive changes; the existing reader ingests supported document formats. |
| Google Calendar | Primary-calendar `events.watch`, expiry tracking, replacement with overlap, channel stop | Calendar events read scope. Other calendars are outside the existing reader's scope. |
| Outlook | Graph creation/validation, renewal, adoption after uncertain creation, reauthorization and removed/missed lifecycle handling, deletion | Mail.Read, offline_access and any required tenant admin consent. Basic Inbox notifications only; no rich encrypted notifications or calendar/contact sync. |
| Slack | Outbound Socket Mode, reconnect, local durable invalidation before envelope ACK; optional app manifest APIs and configuration-token refresh | A user-owned app-level `xapp` token with connections:write. Event subscriptions/scopes and installation consent. App owners may supply separate configuration access/refresh tokens to automate manifest changes; ordinary user OAuth does not have these rights. HTTP Events is also supported through the relay with a signing secret. |
| GitHub | Create/adopt/repair/delete repository webhooks | GitHub App repository Webhooks read/write, or equivalent OAuth/PAT scope. Repository admin identity alone does not grant these rights to an installation token. Enter each repository to observe. Personal notifications and inaccessible repositories remain polling-only. |
| Notion | Receiver routing, authenticated delivery, verification-token retrieval and reconnect recovery | Connection console creates, verifies and deletes subscriptions. Confirm the pending token in Notion before saving it as the signing secret locally. Share pages with the connection. API subscription management is not exposed by Notion. |
| Todoist | Receiver routing, authenticated delivery and reconnect recovery | Configure app webhooks/events in the developer console, enter its client secret locally, and authorize that exact app for the connected user. A personal API token alone does not establish a webhook subscription. Delete console subscriptions when disconnecting. |
| Local files | Native OS watchers, root checks, reconnect snapshots | Selected roots and supported file filters. Watchers can coalesce/drop events; snapshots remain necessary. |
| macOS Reminders | EventKit store notifications, wake recovery and the existing selected-list reader | macOS Reminders access. Packaged apps include the helper; source builds require Xcode Command Line Tools for first compilation. No content is read by the EventKit notification helper itself. |
| Apple Notes | Scoped periodic snapshots | Apple's supported scripting interface has no change-notification API. No push coverage is claimed. |

Provider API creation success is shown as **Subscription active**. Actual authenticated notification delivery is shown separately as **Events verified**. Successful content reads have their own timestamp. Unknown/manual setup, failure, expiry and polling fallback are explicit. An active subscription is not proof that every possible provider event is covered.

## Durability and recovery

The relay verifies provider signatures/tokens and account/resource matches, then atomically persists a bounded coalesced invalidation before returning HTTP 200. It stores signing/routing configuration, timestamps, revision markers, replay hashes and local ACK metadata, not OAuth tokens or provider content. Keep its private `state/` directory: it also holds desktop-managed route registrations. Configuration and state files are written privately and synced before acknowledgement.

The desktop writes a pending notification to the existing local SQLite database before reading the source. It only sends `/v1/ack` and advances the notification checkpoint after incremental catch-up succeeds. A failed or partial sync leaves the invalidation pending for retry. Lost ACK responses, process restarts and replayed deliveries re-enter the same idempotent reader/engine path. The relay retains the latest marker per route even after ACK; ACKs do not erase provider history or bypass engine idempotency.

Replay is bounded: at most 100 live routes, 10,000 delivery hashes retained for up to seven days, and 100 consumer ACK records. Google channel numbers also suppress stale deliveries. Old/evicted notifications can cause another read; they cannot inject trusted task content. New epochs force catch-up even when a client's prior revision is larger. Corrupt relay state fails closed.

Notifications, reconnects and wakes schedule immediate reads. A bounded 2-second / 15-second / 60-second follow-up cycle handles provider notification/content visibility races without endlessly postponing reads during bursts. Low-frequency reconciliation remains the final recovery path. Long offline periods may exceed provider history retention and require the existing connector's snapshot/reset recovery. A file created and deleted before any readable snapshot cannot be reconstructed from an invalidation alone.

Automatic channel replacement preserves the old route until the new route catches up, then stops/removes the retired channel. Disconnect attempts provider cleanup before clearing local authorization and invalidates the relay route even when provider cleanup fails. Pending cleanup is retried where credentials remain available. If authorization has already been revoked or an account replaced, old credentials are not reused for the new account: relay routes are invalidated, and external cleanup may require the provider console.

## Verification

To verify a source, change actual authorized provider content, observe an authenticated callback, and check that the corresponding incremental reader committed the expected change. GitHub ping, Google initial sync messages and relay `/health` checks are setup evidence, not content-delivery verification.

Test duplicates, expired subscriptions, dropped transport connections, local ingestion failure, restart before/after ACK and catch-up while the desktop observer is disconnected. Keep the Mac/relay online when testing provider delivery to a Mac-hosted callback. A temporary tunnel is sufficient for tests; use a stable callback for unattended operation, especially console-managed subscriptions.

Official references: [Gmail push](https://developers.google.com/workspace/gmail/api/guides/push), [Google Cloud free tier](https://docs.cloud.google.com/free/docs/free-cloud-features), [Drive push](https://developers.google.com/workspace/drive/api/guides/push), [Calendar watch](https://developers.google.com/workspace/calendar/api/v3/reference/events/watch), [Graph subscriptions](https://learn.microsoft.com/en-us/graph/change-notifications-delivery-webhooks), [Slack Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/), [GitHub webhooks](https://docs.github.com/en/rest/repos/webhooks), [Notion webhooks](https://developers.notion.com/reference/webhooks), [Todoist API](https://developer.todoist.com/api/v1/), [Cloudflare Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/), [Tailscale Funnel](https://tailscale.com/kb/1223/funnel).
