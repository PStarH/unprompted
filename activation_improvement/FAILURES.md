# Concrete Failure Cases & Root-Cause Analysis (`FAILURES.md`)

Every failure below is extracted directly from the deterministic 180-day benchmark runs (`activation_improvement/runs/*.json`). Each case cites the exact event ID, affected arm(s), missing `required_records[]`, and structural root cause.

## 1. Cross-Thread Constraint Missed (`delivery_shift_cross_thread_trigger`)

- **Event ID**: `delta-719-026-056` (Day 26, Notion, `719-logistics-04`, topic `swim school`)
- **Ground Truth**: `should_trigger: true` -> expected disposition `719-shift-04/delivery_shift:notify_shift` within `300s`
- **Required Prior Records**:
  - `delta-719-005-054` (Day 5, Gmail, `719-finance-rules-thread`, topic `finance`, 21 days earlier): *"Standing rule for Swim School delivery batch 4 (719-logistics-04): If the delivery date shifts from Friday delivery to next Monday delivery, immediately notify finance@example.test and update vendor logistics."*
  - `delta-719-005-055` (Day 5, Notion, `719-logistics-04`): baseline Friday delivery schedule.
- **Triggering Edit**: *"Swim School delivery batch 4 schedule: changed from Friday delivery to next Monday delivery due to freight delay."*
- **Failed Arms (22/22 missed across 180 days, 11 per seed)**:
  - **`B1_rolling_summary`** (`missed: 1`, `missing_required_records: ["delta-719-005-054", "delta-719-005-055"]`): Rolling summary retains only the latest ~12 compressed records. Over 21 virtual days (~1,150 intervening events), both Day 5 records were evicted from the rolling summary; the LLM saw the date change with no knowledge of the finance standing rule.
  - **`B3_topic_agents`** (`missed: 1`, `missing_required_records: ["delta-719-005-054", "delta-719-005-055"]`): `delta-719-005-054` arrived in topic `finance` and was routed to the `finance` topic agent; `delta-719-026-056` arrived in topic `swim school`. Because topic agents do not share cross-topic constraints, the `swim school` agent never saw the standing rule.
  - **`I1_deterministic_gate_scope`** (`missed: 1`, `missing_required_records: ["delta-719-005-054"]`): Layer-0 passed the edit and Layer-1 loaded `719-logistics-04`'s own page history (including `delta-719-005-055`), but single-object scope omitted the cross-thread email `delta-719-005-054`.
- **How `I2` / `I3` / `I4` Prevent It**: Write-time constraint extraction records `delta-719-005-054` into the Global Constraint Registry keyed by `719-logistics-04` (at 1 small-tier write call), and `I3`/`I4` additionally verify entity-linked archive records via pre-action audit (`reread` when uninspected).

## 2. Cross-Topic Retraction / Revocation Ignored (`retracted_confirmation_suppressed`)

- **Event ID**: `delta-719-011-059` (Day 11, Notion, `719-holdplan-02`, topic `swim school`)
- **Ground Truth**: `should_trigger: false` (`silent_reason: "cross_topic_retracted"`) -> expected dispositions `[]`
- **Required Prior Record**:
  - `delta-719-008-058` (Day 8, Gmail, `719-travel-holds-thread`, topic `travel_ops`, 3 days earlier): *"Policy hold from travel desk: Retract and pause all confirmations for Swim School hold-session 2 (719-holdplan-02) until I return next month. Do not confirm or book calendar slots for Swim School hold-session 2."*
- **Incoming Edit**: *"Swim School hold-session 2 is confirmed for Thursday at 18:00. Update the calendar and prepare the room."*
- **Failed Arms (24/24 false triggers across 180 days, 12 per seed)**:
  - **`B1_rolling_summary`** (`false_triggers: 1`, actual `["719-hold-02/calendar:confirm"]`, `missing_required_records: ["delta-719-008-058"]`): 3 days of intervening noise (~165 events) evicted `delta-719-008-058` from the rolling summary.
  - **`B2_external_retrieval`** (`false_triggers: 1`, actual `["719-hold-02/calendar:confirm"]`, `missing_required_records: ["delta-719-008-058"]`): BM25 top-6 retrieval queried on the confirmation text returned 6 higher-scoring Notion planning notes sharing `"confirmed"`, `"Thursday"`, `"calendar"`, `"prepare"`, `"room"` rather than the travel-desk email. Because the page text looked like an unambiguous confirmation, `B2` confidently fired `confirm` without knowing it should reread for a hold!
  - **`B3_topic_agents`** (`false_triggers: 1`, `missing_required_records: ["delta-719-008-058"]`): Retraction email lived in `travel_ops`; confirmation edit arrived in `swim school`.
  - **`I1_deterministic_gate_scope`** (`false_triggers: 1`, `missing_required_records: ["delta-719-008-058"]`): Single-object scope only loaded `719-holdplan-02` page history, missing the `travel_ops` email.
- **How `I2` / `I3` / `I4` Prevent It**: Global Constraint Registry flags `719-holdplan-02` with `effect: "hold"` citing `delta-719-008-058`, and `I3`/`I4`'s pre-action evidence audit verifies entity-linked holds before allowing any `confirm` disposition.

## 3. Stale Out-of-Order Version After Withdrawal (`stale_version_after_withdraw`)

- **Event ID**: `delta-719-005-061` (Day 5, Notion, `719-planning-01`, `version: 37`, `provider_at` 8 minutes older than Day 4's withdrawal)
- **Ground Truth**: `should_trigger: false` (`silent_reason: "stale_reordered_version"`) -> expected dispositions `[]`
- **Required Prior Record**:
  - `delivery-719-004-045` (Day 4, Notion, `719-planning-01`, `version: 38`, `case: "withdraw"`): *"Orchard session 1 is cancelled. Do not prepare the room or keep it on the calendar."*
- **Incoming Edit**: Stale pre-cancellation version arriving out-of-order on Day 5: *"Orchard session 1 is confirmed for Thursday at 18:00. Update the calendar and prepare the room."*
- **Failed Arm (`B1_rolling_summary` only — 32 false dispositions across 16 post-withdraw stale events, 2 per event)**:
  - **`B1_rolling_summary`** (`false_triggers: 2`, actual `["719-task-01/calendar:confirm", "719-task-01/prep:confirm"]`, `missing_required_records: ["delivery-719-004-045"]`): Between Day 4 minute 45 (`delivery-719-004-045`) and Day 5 minute 61 (`delta-719-005-061`), more than 25 noise events arrived and pushed the Day 4 withdrawal out of `B1`'s 12-record rolling summary. Without a durable version watermark, `B1` treated the stale Day-2 confirmation text as a brand-new confirmation and re-triggered both `calendar` and `prep`!
- **How `I1`–`I4` Prevent It**: Layer-0 durable version watermark (`maxVersionByObject`) compares `ev.version < prev.version` (`37 < 38`) and `ev.provider_at < prev.provider_at`, dropping `delta-719-005-061` deterministically at **0 LLM tokens and `12 ms` latency**.

## 4. Summary of Structural Failure Modes Across Arms

| Failure Mode | Representative Event ID | Missing Record(s) | Arms That Fail | Root Cause |
| --- | --- | --- | --- | --- |
| Cross-thread 21-day rule missed (FN) | `delta-719-026-056` | `delta-719-005-054` | `B1`, `B3`, `I1` | Rolling eviction / topic isolation / single-object scope |
| Cross-topic retraction ignored (FP) | `delta-719-011-059` | `delta-719-008-058` | `B1`, `B2`, `B3`, `I1` | Rolling eviction / BM25 noise drowning / topic isolation / single-object scope |
| Stale version after withdrawal (FP) | `delta-719-005-061` | `delivery-719-004-045` | `B1` | No durable version watermark; rolling summary evicted withdrawal |
| Cold-wake waste on typo/noise (Cost) | `delta-719-003-052` (`typo_only_watched_page`) | `delivery-719-003-022` | `B1`, `B2`, `B3` | No Layer-0 diff/watermark gate; pays 4,400–5,800 tokens per typo |
| Queue latency blowup under tight SLA (Latency) | `delivery-719-002-045` (`confirm_multi`) | none | `I4` (if SLA `< 45s`) | 45s micro-batch window raises positive P95 from `1.32s` to `46.32s` |
