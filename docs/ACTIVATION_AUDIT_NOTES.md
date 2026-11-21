# Activation + realtime integration candidate (not a release)

This isolated candidate combines activation-improvement bundle `3a4b60a` on
base `137949b` with the unique, same-base realtime changes from
`realtime-merge-20261118`. The original live worktrees were not modified.
Local review commits and a preserved-source branch merge record this integration;
it is not a published release.

## Opt-in production semantic admission (default off)

`ActivationGate`, `ConstraintLedger` and `ActivationPipeline` now run through
`DurableSemanticActivation` before **real standing-intent job enqueue**, during
worker/current-model fences, and when preparing/reviewing existing standing-goal
work. Enable in a disposable persistent workspace with the existing local
`POST /api/activation/flags` body `{"semanticGate":true}`; false rolls this extra
filter back. The default is false, preserving existing discovery behavior. Changing the mode
invalidates older queued/model/preparation generations; use a fresh source event
or explicit retry/preparation rather than accepting an old draft.
This is deliberately not a universal gate on legacy ingestion: source updates,
cancellations, reconciliation and privacy processing are never skipped.

- Typo/duplicate/stale changes can suppress a standing-goal model job. Admission
  still requires the confirmed intent's prefilter/predicate, current policies,
  budgets and existing executor. Source prose cannot create authority or grants.
- Blocking cancel/retract/hold observations are indexed synchronously; no coalesce
  delay, quiet-hour deferral or extra timer. A later constraint fences queued and
  in-flight work and prevents accepting a stale local draft.
- Journal = existing SQLite inbox + active source records. Restart rebuilds from
  arrival order, incrementally cached thereafter. No extra plaintext snapshot or
  new retention table. Privacy invalidation clears cached prose; forget/revocation
  and old queued jobs retain the existing privacy-epoch fences. Audit reasons use
  existing FK-linked activation decisions, not copied source text.
- Thread/resource IDs and optional structural project IDs are namespaced by
  connector and available account metadata. Free-text/model entity guesses and
  implicit cross-provider project aliases are not used. Production connectors do
  not all supply common project/account IDs: **automatic arbitrary Gmail↔Notion
  cross-thread matching is not claimed**. Missing required records fail closed.
- Holds are conservative, not authorization. No automatic natural-language
  "resume" override is inferred; review the source/policy or disable this optional
  gate deliberately. This path is not a complete multilingual intent interpreter.
- Unread deferred planning instructions or unresolved equal-authority conflicts
  cannot produce an approvable standing-goal brief, including the deterministic
  fallback. Acceptance rechecks persisted unread-context state.

Harness wake reductions, corpus slices and scripted latencies are not live
production quality, money savings or non-developer setup-time evidence.

## Integrated production paths

The existing realtime feature retains its monitoring/watcher lifecycle, bound
relay routes, subscription-management code, companion modules, guides and tests.
The UI retains both the realtime Settings panel and the delivered calm UI;
`calm-ui.js` is now served by the server, and changed entry assets have new cache
versions. Theme initialization still belongs to the existing appearance module;
module order remains app -> page-focus -> calm-ui. Isolated headless acceptance
covers the documented flows; no human visual or assistive-technology claim.

Realtime provider provisioning is opt-in and may modify provider subscriptions,
Slack app manifests, or Google Pub/Sub/IAM when deliberately configured in a real
workspace. No such configuration, credential, payment or live provider action was
performed for this integration. Mock/local tests are not real-account acceptance.

## Audited fixes and limits

- Explicit nested `cached_tokens`, including zero, wins over the cache-hit alias.
  The former fallback did not change total tokens, but could misattribute input
  as discounted cache reads and understate model fees. The alias still applies
  when nested attribution is absent. No provider-specific zero-stub inference.
- Mechanical experience promotion can snapshot a provenance-overflow revision,
  but cannot retrieve it (inspect/automatic/supervised), transfer a trial pass,
  or enable automatic retrieval even after repairing the overflow edge. Tests
  cover these negative paths. This is not new authorization.
- Artifact undo exists as a regex-routed endpoint, not a missing API. It removes
  eligible provider artifacts after readback; it is not generic local undo.
- The reverse API-doc guard verifies static/anchored-regex path existence, not
  HTTP methods, permissions, behavior, or all future routing conventions.

No release-ready claim: real-account recovery, non-developer setup timing,
human visual/assistive-technology review, selected scope and cross-platform CI
from one frozen commit remain release gates. See `REGRANT_NOTES.md`; this audit
never changes real grants or provider configuration.

## Gmail/PubSub ownership safety follow-up

Before provisioning/renewal mutates existing Pub/Sub IAM or push settings, both
existing topic and subscription must carry this workspace's expected owner label;
the subscription must also reference the expected topic. Local ownership flags
are cleared/revalidated and cannot bypass the check. A create-409 triggers a
fresh ownership read, not adoption by name. Unrelated/missing-label resources
are left unchanged, with repair advice in the realtime panel; no automatic
relabeling or takeover. A successful creation uses explicit owner labels.
Mock tests cover foreign/missing labels, stale flags, both kinds of 409 races,
wrong-topic refusal, owned-resource creation/renewal and visible escaped feedback.
This safety test does not constitute live Google/IAM/billing acceptance.

### Arbitrary standing-rule conditions are not an executable policy language
The archive classifier labels `notify_on_shift` from free-form rule prose. Merely loading its original source does **not** prove any thresholds, approval conditions, or exceptions were satisfied. In opt-in `semanticGate` mode every such non-blocking rule therefore holds the affected standing-intent path with durable reason `constraint_requires_explicit_review`, including rules arriving after a draft was prepared. A new grounded, reviewed interpreter is a remaining product/engineering gate; this delivery does not silently turn conditional rules into unconditional notifications. Ordinary material changes without these rules still use the real scheduling path. Mode-off remains the explicit legacy contract; changing modes invalidates in-flight semantic work. Do not market this conservative admission layer as generic autonomous natural-language rule execution.

## Follow-up deterministic hardening and synthetic pressure evidence

See [ACTIVATION_PRESSURE_REVIEW.md](ACTIVATION_PRESSURE_REVIEW.md) for trusted
authority/snapshot contracts, bounded-state fail-closed limits and the public
seeded benchmark. These do not imply general semantic-model routing or real
provider acceptance.


## Optional accounted semantic routing / 可选语义路由

`semanticRouting` is a separate **default-off** known boolean flag. Explicitly
opt in through the existing local `POST /api/activation/flags` with
`{"semanticGate":true,"semanticRouting":true}`; set `semanticRouting:false` to
return to deterministic-only admission. No flag change was made to real user
configuration by the audit. Either transition fences queued/in-flight work by
bumping the existing semantic generation, including off→on cycles.

For confirmed standing intents on email/document evidence, this mode uses the
existing native `assessStandingIntent` private session, context, token/accounting,
intent/workspace budget and SQL-commit infrastructure. It is not a new provider
or an unmetered parallel NLP call. Unknown fresh text can be evaluated; duplicate,
stale, restrictive, missing-original and ambiguous deterministic decisions do not
become effect authority. An absent model/accounting context remains UNKNOWN.
Fresh complete inputs must fit 200 subject/600 body characters; oversized or
ambiguous input is not silently truncated into an affirmative classification.

The strict result is `{matched,quote,confidence,disposition}` with CHANGE,
IRRELEVANT, RESTRICT or REVIEW. Only grounded CHANGE with confidence >=0.8 may
continue the **already confirmed** intent. REVIEW/RESTRICT stay restrictive;
malformed/invented authority keys are rejected. A classification never releases
holds, grants access, enables external writes or substitutes for preparation/
acceptance policy. Conditional natural-language rules above still require
explicit review. This is not generic autonomous rule execution.

SQL receipts contain metadata only, are tied to source payload, intent/version,
model version, privacy epoch and flag generation, and commit atomically with the
existing private ACK and situation/task mutation. Late substantive evidence in the
same trusted structural scope immediately fences old preparation/effects until a
current receipt exists. Revocation, Forget, changed intent/context and restart
must revalidate through existing production fences. Budget waits reuse the native
session on retry; they do not create a second paid evaluation.

See [release acceptance runbook](RELEASE_ACCEPTANCE_RUNBOOK.md). Scripted native
RPC fixtures prove invocation, accounting and failure boundaries, **not live model
semantic accuracy or actual provider recovery**.

Unresolved native REVIEW/RESTRICT is an intent-version/mode-generation scoped
**durable review barrier** for that trusted resource/project. It survives DB
restart and a model-version change; a later optimistic CHANGE cannot clear it.
The decision reason is `semantic_review_requires_owner`. Review the original
source and explicitly reconfirm/revise the intent or change the optional mode
before new evidence is admitted. Do not cycle modes automatically as a repair.
Different trusted accounts/resources are not globally blocked by this review.

Native assessment also receives **all available related originals** within the
same trusted account/resource or explicit project scope, including earlier
unclassified evidence superseded before its worker ran. Each original is a
privacy/currentness source of the private session. The retrieval cap is64 prior
records and800 aggregate canonical subject/body characters (current included);
any overflow or ambiguous/incomplete original causes UNKNOWN, no paid call and
no admission. This is an intentionally narrow complete-context mode, not silent
history truncation or a full-mailbox semantic engine. Quotes must still ground
in the current fresh source, not merely an old favorable message. Forget during
the RPC invalidates the original-dependent result.
