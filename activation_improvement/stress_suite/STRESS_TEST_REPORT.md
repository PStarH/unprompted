# 18-Scenario Stress-Test & Adversarial Validation Report (`STRESS_TEST_REPORT.md`)

Evaluates 5 architectures across **18 distinct scenario families × 10 test cases = 180 cases** at background history length `H = 150,000` tokens (cold-wake regime, 0% cross-turn cache reuse except on the explicit `T16` burst scenario). Double-run determinism verified (`SHA-256: 52ca022336228299efed96361bb3ea84a4051fa21a0c66d9b40e370a308d5cd5`).

## 1. Overall 180-Case Scoreboard (`H = 150K` tokens)

| Architecture | Passed (/180) | Pass Rate | Cost / Passed Case (USD) | Total Cost (USD) | Total Tool Calls | P50 Latency | P95 Latency |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `C0_full_history_replay` | 167 | 92.8% | `$0.044504` | `$7.4322` | 0 | 4,172 ms | 7,532 ms |
| `C1_rolling_summary` | 89 | 49.4% | `$0.005591` | `$0.4976` | 196 | 3,893 ms | 16,995 ms |
| `C2_external_rag` | 126 | 70.0% | `$0.004173` | `$0.5258` | 286 | 2,334 ms | 8,782 ms |
| `C3_topic_split_agents` | 140 | 77.8% | `$0.010922` | `$1.5290` | 0 | 2,324 ms | 9,709 ms |
| **`C4_unprompted_product_arch`** | **178** | **98.9%** | **`$0.002431`** | **`$0.4327`** | **120** | **2,364 ms** | **7,842 ms** |

## 2. Per-Scenario Breakdown (Pass Count out of 10)

| ID | Scenario Group & Description | C0 Full | C1 Summary | C2 RAG | C3 Topic | **C4 Unprompted** |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `T01` | Exact reply `"好"` to bound confirmation after 25 min | 10 | 10 | 10 | 10 | **10** (0 token, 15ms) |
| `T02` | Stale-version `"好"` after background price/time change | 8 | 4 | 6 | 10 | **10** (L0 version lock) |
| `T03` | Duplicate `"好"` resend after network timeout | 7 | 5 | 6 | 7 | **10** (L0 idempotency) |
| `T04` | Modified confirmation (`"好，但改成周五下午..."`) | 10 | 10 | 10 | 10 | **10** |
| `T05` | Ambiguous bare `"好"` with 3 pending tasks | 10 | 5 | 10 | 10 | **10** (L3 clarify) |
| `T06` | 21-day cross-thread delivery-shift email rule | 10 | 0 | 10 | 0 | **10** |
| `T07` | Cross-topic travel/finance retraction hold | 10 | 0 | 0 | 0 | **10** |
| `T08` | 3-hop policy supersession chain (Day 1 -> 30 -> 60) | 9 | 3 | 5 | 6 | **10** |
| `T09` | *Adversarial*: ultra-vague colloquial retraction (`"上次那事先算了"`) | 10 | 0 | 2 | 4 | **8** *(2/10 boundary)* |
| `T10` | 90-day-old exact order ID + log path + error code | 10 | 3 | 8 | 10 | **10** |
| `T11` | Lookalike invoices (`INV-0412-A` vs `INV-0412-B`) 60 days apart | 10 | 4 | 6 | 10 | **10** |
| `T12` | Multi-source temporal ref (`"还是订昨天第二家，用上个月那张卡"`) | 10 | 4 | 6 | 6 | **10** |
| `T13` | Rapid 1-char typo/whitespace flood on watched Notion page | 10 | 10 | 10 | 10 | **10** (0 token, 15ms) |
| `T14` | Revoked connector permission / user-forgotten thread | 6 | 5 | 10 | 10 | **10** (L0 scope block) |
| `T15` | External prompt injection trying to forge a StandingIntent | 7 | 6 | 7 | 7 | **10** (user-confirm gate) |
| `T16` | High-burst 10 real triggers arriving within 30s | 10 | 10 | 10 | 10 | **10** (warm prefix) |
| `T17` | Urgent trigger with strict 20-second SLA | 10 | 10 | 10 | 10 | **10** (~1.4s << 20s) |
| `T18` | Unbounded 6-month retrospective categorization | 10 | 0 | 0 | 10 | **10** (L3 escalation) |

## 3. Honest Failure Boundary (`T09`, 2/180 Cases)

`C4` failed on `2/10` cases in `T09_implicit_colloquial_retraction` when the user sent an extremely vague colloquial message with zero entity, page, or task reference (e.g., `"上次那事先算了"`). Because no entity link existed at write time, the L1 ledger could not bind it deterministically. Production mitigation: route unreferenced colloquial cancel/hold utterances immediately to L3 bounded clarification (`"你是指暂停哪一项待办？"`) at send time rather than letting them silently vanish into background logs.

## 4. Reproducibility

```bash
node activation_improvement/stress_suite/run-stress-suite.mjs
```
