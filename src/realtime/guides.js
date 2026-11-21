/** Public in-app setup instructions; no credentials or runtime state. */
export const EVENT_GUIDES = {
  google: {
    title: 'Gmail, Drive / Docs / Sheets, Calendar', automation: 'Desktop creates and renews watches; Gmail also provisions Pub/Sub resources and publisher IAM.',
    steps: ['Use your own Google OAuth client and Google Cloud project. Enable Gmail, Drive, Calendar and Pub/Sub APIs.',
      'Gmail push is optional: Google requires a Cloud Billing account for Pub/Sub even within its free quota. Unprompted never enables billing. Leave Gmail push off to retain polling without Cloud setup. To opt in, authorize https://www.googleapis.com/auth/pubsub in addition to gmail.readonly. Enter the OAuth client’s Cloud project ID and a Pub/Sub push service-account email below.',
      'In Cloud IAM, give your desktop OAuth principal permission to manage Pub/Sub topics/subscriptions and act as that service account. Give the Pub/Sub service agent roles/iam.serviceAccountTokenCreator on it. Organization policies may require an administrator.',
      'Connect a relay with both reader and management keys, enable subscriptions below, then edit a Google document and a primary-calendar event; send yourself mail to verify all three paths.'],
    events: ['Gmail mailbox history', 'Drive changes for Docs, Sheets, Slides and accessible files', 'Primary calendar created / updated / cancelled events'],
    limitation: 'Gmail Pub/Sub requires a billing-enabled Cloud project and is opt-in; no paid service is required for the rest of Unprompted. Requires granted scopes. Only the primary calendar is currently read. Notifications can be coalesced or dropped; reconciliation stays enabled. Gmail has one watch per mailbox/app; other installations can replace it.',
    url: 'https://developers.google.com/workspace/gmail/api/guides/push'
  },
  microsoft: {
    title: 'Outlook / Microsoft Graph', automation: 'Desktop creates, renews and removes Graph subscriptions with local delegated credentials.',
    steps: ['Connect Microsoft with Mail.Read and offline_access. A tenant administrator may need to approve these scopes.',
      'Connect an HTTPS relay with its management key and enable subscriptions. The relay answers validationToken challenges automatically.',
      'Send yourself mail and modify or delete an inbox message. Look for Events verified and a successful content read.'],
    events: ['Inbox message created', 'Inbox message updated', 'Inbox message deleted', 'Subscription lifecycle recovery'],
    limitation: 'Current reader covers Inbox messages, not calendar/contact resources. Rich encrypted notification payloads are not requested. After permission revocation, cleanup may require the provider console.',
    url: 'https://learn.microsoft.com/en-us/graph/change-notifications-delivery-webhooks'
  },
  github: {
    title: 'GitHub repositories', automation: 'Desktop creates, repairs and deletes repository webhooks when the credential has Webhooks read/write permission.',
    steps: ['GitHub App owner: Settings → Developer settings → GitHub Apps → your app → Permissions & events → Repository permissions → Webhooks: Read and write. Save, then approve the installation permission update.',
      'For OAuth/PAT connections, grant admin:repo_hook or fine-grained repository Webhooks read/write. Repository administration alone is not enough for an installation token.',
      'Enter owner/repository names below and enable subscriptions. If the app owner cannot grant these rights, a repository administrator can create the hook manually in repository Settings → Webhooks using the callback and locally configured signing secret.',
      'Push a commit or change an issue/PR in the configured repository. GitHub ping proves the handshake only; it is not a content-change test.'],
    events: ['issues', 'pull_request', 'pull_request_review', 'push', 'workflow_run'],
    limitation: 'Repository hooks do not cover every personal notification, inaccessible repository or organization event. Polling remains enabled.',
    url: 'https://docs.github.com/en/rest/repos/webhooks'
  },
  slack: {
    title: 'Slack', automation: 'Socket reconnects automatically. Optional app configuration access/refresh tokens automate manifest export/update and token rotation.',
    steps: ['Open api.slack.com/apps → your app → Socket Mode → Enable Socket Mode.',
      'Basic Information → App-Level Tokens → Generate with connections:write; enter the xapp token in the local Slack connection form.',
      'Event Subscriptions → Subscribe to events on behalf of users → message.im, message.mpim; add message.channels / message.groups only if channel reading is authorized. Reinstall the app when scopes change.',
      'For HTTP delivery instead, disable Socket Mode and set the Request URL to the callback shown below; enter Basic Information → Signing Secret locally. The relay answers the signed URL-verification challenge.',
      'App owners may supply an App ID and configuration access/refresh tokens to automate manifest updates; ordinary Slack OAuth tokens cannot do this. Send a message or reply in an authorized conversation to verify.'],
    events: ['Authorized direct / group messages', 'Message edits / deletions', 'Authorized channel messages and replies'],
    limitation: 'App-level tokens and developer app ownership cannot be created with ordinary user OAuth credentials. Reinstall/consent is still required when scopes expand.',
    url: 'https://docs.slack.dev/apis/events-api/using-socket-mode/'
  },
  notion: {
    title: 'Notion Connection Webhooks', automation: 'Relay routing and recovery are automatic. Notion exposes subscription creation/verification in the connection console.',
    steps: ['Open app.notion.com → connection settings → your connection → Webhooks → Create a subscription.',
      'Enter the callback shown below; select page.created, page.content_updated, page.properties_updated, page.deleted, page.undeleted, page.moved and relevant database/data_source events.',
      'Retrieve the pending verification token locally, paste it into Notion → Verify subscription, then enter that same token as the local signing secret. Never trust an unsolicited token until Notion accepts it.',
      'Share the relevant pages with the connection, edit a shared page and check Events verified.'],
    events: ['Subscribed page and database/data-source changes'],
    limitation: 'Developer-console-only setup and workspace page sharing are required. Events may be aggregated or delayed. The reader covers supported accessible page content only.',
    url: 'https://developers.notion.com/reference/webhooks'
  },
  todoist: {
    title: 'Todoist', automation: 'Relay routing and reconnect recovery are automatic; app webhooks are configured in the developer console.',
    steps: ['Open developer.todoist.com/appconsole.html → your app → Webhooks. Enter the callback shown below.',
      'Select item:added, item:updated, item:deleted, item:completed, item:uncompleted and project changes used by your account.',
      'Enter the app client secret as the signing secret locally. Complete this app’s OAuth authorization even for your own account: open https://app.todoist.com/oauth/authorize with client_id, scope=data:read, an unguessable state and your registered redirect_uri; verify state, exchange the returned code locally at https://api.todoist.com/oauth/access_token using the app client ID/secret, then connect that OAuth access token under Accounts. A personal API token alone does not activate the app webhook.',
      'Create, complete, reopen or delete a test task and confirm Events verified plus a successful task read.'],
    events: ['Subscribed task additions / updates / deletions / completions / reopenings'],
    limitation: 'Requires developer app console setup and authorization. Newly-created apps use expiring OAuth tokens; the current token-only account connection does not persist/refresh their OAuth refresh tokens, so this is not yet unattended long-term integration. Webhooks are hints, not a durable source of task history.',
    url: 'https://developer.todoist.com/api/v1/'
  },
  local_files: { title: 'Local files', automation: 'Native OS watchers attach automatically to selected roots.',
    steps: ['Select folders under Accounts. Change a supported file inside a selected folder. Watchers are closed when the folder is disconnected.'],
    events: ['Selected-root create / edit / rename / delete'], limitation: 'OS notifications can be lost or coalesced; reconciliation snapshots remain enabled.', url: 'https://nodejs.org/api/fs.html#fswatchfilename-options-listener' },
  apple_reminders: { title: 'macOS Reminders', automation: 'A local EventKit helper observes changes and macOS wake notifications.',
    steps: ['Select Reminders lists under Accounts. Allow Reminders access when macOS prompts for Unprompted Reminders Notifications.',
      'If denied, open System Settings → Privacy & Security → Reminders and enable access. Source builds need Xcode Command Line Tools; the packaged app includes the helper.',
      'Edit a reminder in a selected list and confirm Events verified.'], events: ['EventKit store changes; selected lists are reread', 'Wake recovery'],
    limitation: 'Requires macOS and OS consent. EventKit signals the store, not individual records; the existing scoped reader filters selected lists.', url: 'https://developer.apple.com/documentation/eventkit/ekeventstorechangednotification' },
  apple_notes: { title: 'Apple Notes', automation: 'Periodic scoped snapshots only.',
    steps: ['Select Notes folders under Accounts. Keep periodic reconciliation enabled.'], events: [],
    limitation: 'Apple exposes no supported Notes change-notification API through the scripting interface used by this connector. Polling is explicitly required; no push coverage is claimed.', url: 'https://developer.apple.com/library/archive/documentation/LanguagesUtilities/Conceptual/MacAutomationScriptingGuide/' }
};
