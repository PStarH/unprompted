# External Personal-Agent Benchmarks & Live-LLM Validation Guide (`LIVE_BENCHMARK_GUIDE.md`)

> **Transparency Note**: All experiments executed inside the offline sandbox VM used deterministic offline replay (zero outbound network calls, zero live API keys). Use this guide and `run-live-eval.mjs` on a networked machine with your own API key (DeepSeek, OpenAI, OpenRouter, or local vLLM/Ollama) to collect live provider `usage`, real KV-cache hit telemetry, and real model accuracy.

## 1. Recommended Public Personal-Agent & Long-Term Memory Benchmarks (2024–2026)

| Benchmark | Year / Venue | What It Measures | Why It Fits Unprompted | Canonical Links |
| --- | --- | --- | --- | --- |
| **π-Bench** | May 2026 | 100 multi-turn proactive personal assistant tasks across 5 personas, hidden intents, inter-task dependencies, and cross-session continuity in persistent workspaces | Closest external benchmark to Unprompted's proactive artifact preparation & cross-session continuity | [arXiv:2605.14678](https://arxiv.org/html/2605.14678v3) · [GitHub](https://github.com/Simplified-Reasoning/Pi-Bench) |
| **Pare-Bench** | Apr 2026 | 143 proactive tasks spanning communication, productivity, scheduling, and lifestyle apps with simulated active users | Directly evaluates proactive timing & interruption quality | [HF Papers 2604.00842](https://huggingface.co/papers/2604.00842) |
| **LongMemEval-V2** & **LongMemEval** | ICLR 2025 / May 2026 | 500 questions over scalable multi-session histories (extraction, knowledge updates, temporal reasoning, multi-session synthesis, abstention); V2 targets agentic memory | Directly stress-tests supersession chains, temporal reasoning, and 100K+ history scaling | [V2 arXiv:2605.12493](https://arxiv.org/html/2605.12493v1) · [V1 GitHub](https://github.com/xiaowu0162/longmemeval) |
| **MemoryAgentBench** | ICLR 2026 | Evaluates LLM agent memory via incremental multi-turn ingestion and independent diagnostic dimensions | Isolates write-time indexing vs. read-time retrieval bottlenecks | [arXiv:2507.05257](https://arxiv.org/abs/2507.05257) · [GitHub](https://github.com/HUST-AI-HYZ/MemoryAgentBench) |
| **PersonaMem-v2** & **PrefEval** | COLM 2025 / Dec 2025 | Evolving user profiles and implicit preference following across 1,000 multi-session scenarios | Tests cross-session preference updates and constraint adherence | [PersonaMem-v2 GitHub](https://github.com/bowen-upenn/PersonaMem-v2) · [PrefEval GitHub](https://github.com/amazon-science/PrefEval) |
| **LoCoMo** | ACL 2024 | ~300 turns across up to 35 sessions per conversation for very long-term conversational memory | Standard baseline for comparing memory systems (e.g., Mem0, hybrid BM25+vector) | [GitHub](https://github.com/snap-research/locomo) |
| **ProactiveAgent** | ICLR 2025 | Anticipating user requirements without explicit prompts | Early proactive-trigger baseline | [GitHub](https://github.com/thunlp/ProactiveAgent) |

## 2. Running Live-LLM Validation Locally

```bash
# 1. Offline dry-run check (verifies payload formatting & DeepSeek/OpenAI cache parsers):
node activation_improvement/live_llm/run-live-eval.mjs --dry-run

# 2. Live run with DeepSeek (or any OpenAI-compatible endpoint / local Ollama / vLLM):
LIVE_LLM_BASE_URL="https://api.deepseek.com/v1" \
LIVE_LLM_API_KEY="YOUR_KEY_HERE" \
LIVE_LLM_MODEL="deepseek-chat" \
node activation_improvement/live_llm/run-live-eval.mjs --limit 2
```

`run-live-eval.mjs` automatically parses both DeepSeek top-level (`prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`) and OpenAI nested (`prompt_tokens_details.cached_tokens`) cache telemetry fields, and compares `full_history_cold` vs. `unprompted_v3_assisted` (which skips live LLM calls completely on L0 deterministic fast-path worlds).
