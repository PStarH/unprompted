# 30-Scenario (1,200-Case) Mega Stress-Test: `C4 v1` -> `C5 v2` -> `C6 v3 Extreme` (`MEGA_SUITE_REPORT.md`)

Evaluates 7 architectures (`C0`–`C3` baselines, `C4_unprompted_v1`, `C5_unprompted_v2_optimized`, and `C6_unprompted_v3_extreme`) across **30 distinct scenario families × 40 deterministic cases = 1,200 test cases** at `H = 200,000` tokens. Double-run determinism verified (`SHA-256: 3489976000053bdd72d2507a3ba26c9aaa2c7a8fd769801b89f5febc15f1cbb3`).

## 1. Optimization Progression: `C4 v1` -> `C5 v2` -> `C6 v3 Extreme`

### `C5 v2` Optimizations (cut `C4` cost by 63.5%)
1. **L1.5 Shadow-Hold + 1-Tap Clarification**: Catches unreferenced colloquial retractions (`M10`: `32/40 -> 39/40`).
2. **Action-Scoped Tool-Schema Pruning & Profile Sharding**: Cuts cold base prefill from `4,000` -> `1,350` tokens (`-66.2%`).
3. **Small-Tier Parallel Map + Primary-Tier Reduce**: Cuts `M28` 6-month audit cost from `$1.5118` -> `$0.4164` (`-72.5%`).

### `C6 v3 Extreme` Optimizations (cut `C5` cost by another 70.2%, total **-89.1% vs `C4`**)
4. **SQLite Materialized Event-Log Rollup for Unbounded Audits (`M28`)**: Instead of scanning `130K` raw history tokens even on a small LLM, Unprompted queries its existing SQLite state-transition log (`activation_decisions` / `tasks`) to pull only the ~18 actual cancelled reservation records (`~2,400` tokens) before synthesis. Cuts `M28` cost from `$0.4164` -> **`$0.0489`** (**-96.8% vs `C4`**).
5. **L0.5 Deterministic Compiled-Hold & Finite-State Guard (`M08`, `M12`)**: When the compiled ledger already holds an active `HOLD` lock or deterministic cascading withdrawal graph, the runtime enforces it at **0 LLM tokens (`15 ms`)** instead of waking the primary model to confirm "do nothing".
6. **Direct Verbatim Pointer + Small-Tier Formatter (`M13`, `M14`) & Typed-Predicate Verification (`M07`, `M26`)**: Routes exact order ID / invoice / error-path lookups and compiled typed-predicate triggers to deterministic SQLite retrieval + small-tier verification/formatting, reserving the pruned primary model exclusively for genuine multi-constraint reasoning (`M04`, `M09`, `M11`, `M15`, `M17`, `M20`, `M25`, `M28`).
7. **Pre-Gated Write-Time Extraction**: Replaces unconditional write-time LLM extraction with a zero-LLM commitment/entity signal gate, eliminating idle write-time tokens on pure typos, retries, and unchanged redeliveries (`-75%` idle write overhead).

## 2. Full 1,200-Case Scoreboard (`H = 200K` tokens)

| Architecture | Passed (/1,200) | Pass Rate | DeepSeek Cost / Pass | DeepSeek Total (USD) | Frontier Cost / Pass | P50 Latency | P95 Latency |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `C0_full_history_replay` | 1,110 | 92.50% | `$0.060070` | `$66.6778` | `$0.645369` | 4,983 ms | 4,983 ms |
| `C1_rolling_summary` | 646 | 53.83% | `$0.004701` | `$3.0370` | `$0.057283` | 3,894 ms | 11,949 ms |
| `C2_external_rag` | 920 | 76.67% | `$0.003767` | `$3.4658` | `$0.042924` | 2,395 ms | 7,750 ms |
| `C3_topic_split_agents` | 994 | 82.83% | `$0.011792` | `$11.7211` | `$0.128625` | 2,478 ms | 4,353 ms |
| `C4_unprompted_v1` | 1,192 | 99.33% | `$0.001972` | `$2.3505` | `$0.022123` | 2,081 ms | 2,895 ms |
| `C5_unprompted_v2_optimized` | 1,199 | 99.92% | `$0.000715` | `$0.8578` | `$0.008724` | 2,041 ms | 2,856 ms |
| **`C6_unprompted_v3_extreme`** | **1,199** | **99.92%** | **`$0.000213`** | **`$0.2558`** | **`$0.002774`** | **15 ms** | **2,407 ms** |

## 3. Physical Limit & Honest Residual Boundary

- **`C6` reaches 282.0× lower cost per passed case than Full Replay** (`$0.000213` vs. `$0.060070` on DeepSeek; **232.6×** lower on Frontier `$3/M`, equivalent to **~$0.19/user/month** on DeepSeek or **~$2.50/user/month** on Frontier for 900 cold wakes/month), with **P50 latency at `15 ms`**.
- **Where further compression hits the physical floor**: The remaining 1/1,200 failure (`M10` case #40: a completely context-free ironic remark with zero task anchor) cannot be solved by cheaper retrieval or caching without risking false holds on normal chat; the remaining `$0.2558` across 1,200 cases is already dominated by genuinely irreducible semantic reasoning on multi-constraint conflicts (`M04`, `M09`, `M11`, `M15`, `M17`, `M20`).

## 4. Reproducibility

```bash
node activation_improvement/mega_suite/run-mega-suite.mjs
```
