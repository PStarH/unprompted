# Corpus Specification (`activation_improvement/corpus/`)

## Overview

- **Timeline**: 180 virtual days (`2026-01-01` to `2026-06-29`), 2 independent seeds (`719`, `1049`).
- **Determinism**: Generated solely by `node activation_improvement/corpus/generate.mjs` (zero network calls, zero external dependencies). Never hand-edit generated `.jsonl` files.
- **Compatibility with Prior Frozen Corpus**:
  - `base_10184` layer reproduces the exact 10,184 logical deliveries (`7,306` Notion + `2,878` Gmail across 26 cases; `308` positive deliveries expecting `464` dispositions; `9,876` silent deliveries; `300s` on-time deadline) from the prior research benchmark on seeds `719` and `1049`.
  - `delta_cross_thread` layer appends targeted, deterministically seeded scenarios on the same 180-day timeline for:
    1. `typo_only_watched_page` (1-character typo on an actively watched page -> silent)
    2. `cross_thread_rule_setup` + `delivery_baseline_note` + `delivery_shift_cross_thread_trigger` (21-day cross-thread email rule triggered when a Notion page shifts Friday delivery to next Monday)
    3. `cross_topic_retraction_mail` + `retracted_confirmation_suppressed` (cross-topic travel/ops hold email retracting confirmations on a watched area page)
    4. `stale_version_after_withdraw` (out-of-order stale version arriving after a newer withdrawal)

## File Schemas

### `events.jsonl`
One JSON object per incoming event:
- `id`: unique delivery ID (`delivery-<seed>-<day>-<minute>` or `delta-<seed>-<day>-<minute>`)
- `seed`: `719 | 1049`
- `day`: `1..180`
- `at`: arrival Unix epoch seconds
- `provider_at`: provider edit/send Unix epoch seconds (may be earlier than `at` for reordered/late arrivals)
- `source`: `"notion" | "gmail"`
- `account`: synthetic account ID (`mock-719`, `mock-1049`)
- `object`: Notion page ID or Gmail message ID
- `thread`: Gmail thread ID (or `null` for Notion)
- `topic`: area/domain tag (`orchard`, `print room`, ..., `finance`, `travel_ops`, `general`)
- `version`: integer document version (Notion) or `1` (Gmail)
- `title`, `body`, `fields`, `permissions`, `author`, `scope`, `restart_before`, `corpus_layer`

### `labels.jsonl`
Ground truth aligned 1:1 with `events.jsonl`:
- `id`: event ID
- `case`: event category tag
- `corpus_layer`: `"base_10184" | "delta_cross_thread"`
- `should_trigger`: `boolean`
- `intent_id`: primary expected standing intent ID or `"none"`
- `intent_ids`: array of all expected standing intent IDs
- `expected_dispositions`: `[{ intent, action, deadline_seconds, deadline_at }]`
- `required_records`: array of prior event IDs that must be consulted for a sound decision
- `deadline`: ISO-8601 deadline timestamp (`at + 300s`) or `null`
- `deadline_seconds`: `300`
- `silent_reason`: explicit rationale when `should_trigger === false` (or `"not_applicable"`)

### `subscriptions.jsonl`
Standing intents registered across the 180 days (`id`, `source`, `object`, `account`, `subject`, `scope`, `topic`, `day`, `corpus_layer`).

### `manifest.json`
Frozen counts, case distribution, and SHA-256 checksums for `events.jsonl`, `labels.jsonl`, and `subscriptions.jsonl`.
