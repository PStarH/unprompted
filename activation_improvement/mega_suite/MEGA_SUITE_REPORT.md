# 30-Scenario (1,200-Case) Mega Stress-Test & `C5 v2` Optimization Report (`MEGA_SUITE_REPORT.md`)

Evaluates 6 architectures (`C0`–`C3` baselines, `C4_unprompted_v1`, and `C5_unprompted_v2_optimized`) across **30 distinct scenario families × 40 deterministic cases = 1,200 test cases** at `H = 200,000` tokens. Double-run determinism verified (`SHA-256: 4f12f6782bdf5bdca760813bc9b6ee8a1b284c91a296bb39aa8aacc6f0f63249`).

## 1. Three Concrete Optimizations Introduced in `C5_unprompted_v2_optimized`

Diagnosing `C4_unprompted_v1` exposed three concrete bottlenecks that `C5` directly resolves:

1. **Opt 1 — L1.5 Shadow-Hold + 1-Tap Clarification (fixes `M10` colloquial retraction blind spot)**:
   - When the small triage tier detects a cancel/hold sentiment without an explicit entity or page ID (e.g., `"上次那事先算了"`), `C5` no longer drops it silently. Instead, it checks active intents from the past 72h, applies a short-TTL **Shadow Hold** to prevent premature execution, and sends a 1-tap clarification (`"你是说暂停「Print Room 预订」吗？"`).
   - *Measured impact*: `M10_implicit_colloquial_retraction` rises from **`32/40 (80.0%)` -> `39/40 (97.5%)`** (leaving only 1/40 extreme context-free sarcastic remark as an honest residual boundary).
2. **Opt 2 — Action-Scoped Tool-Schema Pruning & Profile Sharding (cuts cold base prefill by 66.2%)**:
   - Even after Layer-0 drops 96% of noise, every cold primary wake in `C4` still paid `BASE_4000` (`1,250` system + `1,850` all 25 tool schemas + `900` full user profile). `C5` loads only the action-class tool subset (`450` tokens), relevant profile shard (`250` tokens), and compact system prompt (`650` tokens) -> **`1,350` cold base tokens** while keeping a cache-pinned static prefix per action class.
3. **Opt 3 — Two-Stage Small-Tier Parallel Map + Primary-Tier Reduce (cuts unbounded audit cost by 72.5%)**:
   - In `C4`, `M28_unbounded_6month_audit` (`40/1200` cases) accounted for **64.3%** of total cost (`$1.5118` out of `$2.3505`) because it fed `130K` tokens directly into the primary model. `C5` runs parallel 8-chunk **Map** on the 4× cheaper small tier (`$0.07/M`) to extract matching structured rows, then feeds only the compact `1,850`-token extracted table into the primary model for **Reduce**.
   - *Measured impact*: `M28` cost drops from **`$1.5118` -> `$0.4164` (-72.5%)**.

## 2. 1,200-Case Scoreboard (`H = 200K` tokens)

| Architecture | Passed (/1,200) | Pass Rate | DeepSeek Cost / Pass | DeepSeek Total (USD) | Frontier Cost / Pass | P50 Latency | P95 Latency |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `C0_full_history_replay` | 1,110 | 92.50% | `$0.060070` | `$66.6778` | `$0.645369` | 4,983 ms | 4,983 ms |
| `C1_rolling_summary` | 646 | 53.83% | `$0.004701` | `$3.0370` | `$0.057283` | 3,894 ms | 11,949 ms |
| `C2_external_rag` | 920 | 76.67% | `$0.003767` | `$3.4658` | `$0.042924` | 2,395 ms | 7,750 ms |
| `C3_topic_split_agents` | 994 | 82.83% | `$0.011792` | `$11.7211` | `$0.128625` | 2,478 ms | 4,353 ms |
| `C4_unprompted_v1` | 1,192 | 99.33% | `$0.001972` | `$2.3505` | `$0.022123` | 2,081 ms | 2,895 ms |
| **`C5_unprompted_v2_optimized`** | **1,199** | **99.92%** | **`$0.000715`** | **`$0.8578`** | **`$0.008724`** | **2,041 ms** | **2,856 ms** |

## 3. Summary of `C4 v1` -> `C5 v2` Improvements

- **Accuracy**: `1,192/1,200` (`99.33%`) -> **`1,199/1,200` (`99.92%`)** (`+7` cases recovered on `M10`).
- **Total Cost (DeepSeek)**: `$2.3505` -> **`$0.8578` (-63.5%)** — **84.0× cheaper** per passed case than Full Replay (`$0.06007`), **16.5×** cheaper than Topic-Split, **6.6×** cheaper than Rolling Summary, and **5.3×** cheaper than RAG.
- **Total Cost (Frontier `$3/M`)**: `$0.022123` -> **`$0.008724` (-60.3%)** — **74.0× cheaper** than Full Replay (`$0.645369`).
- **Residual Boundary**: 1/1,200 failure (`M10` case #40: completely context-free ironic/sarcastic remark with zero task reference).

## 4. Reproducibility

```bash
node activation_improvement/mega_suite/run-mega-suite.mjs
```
