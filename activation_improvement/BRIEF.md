# 交接说明：事件触发激活研究（activation_improvement）

> 这是一份交给云端 agent 的自包含任务书。与 `unprompted-activation.bundle` 一起上传。
> 仓库是公开的，不需要任何凭据；任务也不需要连接真实的 Notion 或邮箱。

## 0. 克隆与基线

```bash
git clone -b activation-improvement unprompted-activation.bundle unprompted
cd unprompted
git log --oneline -1   # 应为 137949b
npm ci
node --version         # 需要 >= 20，建议 22.x
```

- 基线：`PStarH/unprompted` 的 `origin/main`，commit `137949bf9e65d537bdd00494a76f1cd9a36fe053`（v0.5.1）。
- 分支：`activation-improvement`，是干净快照。作者本地未提交的改动**不在**其中，也不要去找。
- 唯一运行时依赖：`better-sqlite3`（有预编译包）。测试用 `node --test`。

## 1. 任务（原文）

> 请研究个人助手的事件触发问题：用户没有发指令，Notion 笔记改了一行，或邮箱来了一封信，系统怎样在开始工作之前，判断这次变化该不该触发、该触发哪项长期委托、需要读哪些旧记录？例如，改错别字应该静默，但把“周五交货”改成“下周一交货”，就可能触发三周前邮件里约定的提醒。
> 要同时解决两个问题：一是冷唤醒太贵，如果每条变化都要让模型判断，缓存失效后，连无关事件也要付出重读历史的成本和等待时间。二是少读容易办错事，漏掉一条跨线程约束、撤销或旧版本，就可能漏提醒、误触发，反复补读又吃掉了省下的成本。
> 请把三种现有做法作为对照：高频摘要会丢细节，重写前缀还会降低缓存复用；外挂检索取少了漏约束，取多了仍要付预填充和工具往返的成本；按主题拆 Agent 会重复加载用户背景和工具，每个 Agent 仍会冷启动，也可能看不到另一主题里的改口。
> 请提出并实现几种产品层改进，用同一组 180 天 Notion 与邮件模拟事件做对照。以每次按时正确触发的总成本为主指标，同时报告每千条事件的 token、漏报、误报和重复触发，把写入、补读、重试都算进去。将方案、失败案例、原始数据和复现步骤存入 activation_improvement/，据此说明哪种方案在什么条件下最好。

## 2. 先读这些现有代码（不要从零发明）

| 文件 | 用途 |
| --- | --- |
| `src/durable/activation-replay.js` | `openActivationReplay`：隔离时钟、脚本化 reasoner、记录 connector 调用、不联网；`storeActivationReport` 落盘指标 |
| `src/durable/activation-metrics.js` | 已有的 labeled precision/recall、false activation、duplicate、stale artifact、cost per useful task |
| `src/durable/attention.js` / `context.js` / `freshness.js` / `standing-intents.js` / `planning-context.js` | 生产路径的注意力、上下文、时效、长期委托逻辑 |
| `eval/activation-quality.js` / `eval/harness.js` / `eval/scenarios.js` | 现有评测 harness 的形状 |
| `test/activation-v15-replay.test.js` / `activation-v15-review.test.js` / `activation-quality.test.js` / `activation-harness-boundaries.test.js` | 现有行为契约；改完必须全绿 |

要求：复用 replay/metrics，不要另造平行宇宙。可以新增模块，但现有契约和测试不能退化。

## 2.5 包内前置材料（`context/`，先读）

交接包在仓库快照之外，另附 `context/`：

- `context/codex-internal/` — 之前 codex 在 `.internal/agents/codex/` 留下的相关笔记：冷唤醒理论、token 记账、预算/唤醒生成、attention 资格、standing intent、activation-quality 规格与金标、trigger-activation 实现记录。作为背景与约束；**不要提交进公开仓库**。
- `context/prior-research/` — 外盘 `/Volumes/Elements/unprompted-research/` 的可迁移子集：
  - `notion-email-benchmark/`：两个种子 × 180 虚拟日 × 10,184 条逻辑到达（Notion 7,306 / Gmail 2,878），26 种事件情形；308 条应产生 464 项委托处置，9,876 条应静默；含 `truth.jsonl`、生成器、评分器。
  - `work-start-benchmark/`：180 天末端的启动/续办对照切片。
  - `notion-email-product/`、`work-start-product/`：补丁、审计、逐条 replay、回归输出。
  - `cold-wake-reports/`：冷唤醒、长历史召回、留置原文、触发激活的既有报告。

**硬要求**：优先复用这套冻结语料和真值；若扩展，保留原种子/格式并在 `RESULTS.md` 写清 delta。不要重复已经做过的实验，直接补空白。`context/` 只作交接材料，不要把原文件复制进公开的 `activation_improvement/`，只做引用。

已有证据（引自 archive README，引用时保留边界）：

| 证据 | 结果 | 边界 |
| --- | --- | --- |
| 合成事件门控 | 两档归档重放 10 条轨迹，16 次唤醒降至 6 次，6 项预期效果保留，零漏/重复/越权 | 同一组事件复用于两档，未调模型、未测 token/费用 |
| 长历史首读 | 作用域恢复 50,488 输入 tokens、9/15；全史 604,118、8/15；BM25 50,085、8/15 | 模拟决策；仍有错执行提议；核心原文最老 24 天 |
| 90/120/170 天留置原文 | 作用域恢复/BM25 各 5/6，全史 4/6；各臂严格 4/6 | 在线 10× 关闭归档；三臂都漏掉要求澄清的取消侧 |
| trigger-activation 窄路径 | 回归 85/85 | 组合条件、无消息覆盖、真实 Notion/Gmail 节省、跨架构比较未验 |

**已知空白**（本轮要填的）：三种产品架构在同一 180 天语料上的端到端 A/B；完整 token/费用记账（含写入、补读、重试、缓存）；下游最终处置回执；跨主题改口/撤销的覆盖。不要把 `MATCHED` 或唤醒次数当成任务已完成。

路径说明：笔记里出现的 `/Volumes/Elements/...` 在云端不存在，对应内容已镜像到 `context/prior-research/`。

## 3. 语料与标签（复现性的根）

- 180 天、固定种子、可重复生成的 Notion 页面编辑 + 邮件到达语料；生成脚本要提交。
- 同一份语料、同一套标签、同一个种子跑所有方案。
- 每条事件必须有 ground truth：
  - 是否需要在开始工作前触发（`should_trigger`）
  - 命中哪项长期委托（`intent_id`，或 `none`）
  - 必须读取哪些旧记录/线程（`required_records[]`）
  - 触发时限（`deadline`，用于判断“按时”）
  - 静默事件的理由（例如 typo-only）
- 至少覆盖：错别字（静默）、交货期变更（触发）、跨线程约束、撤销/反口、取消、旧版本、重复通知、完全无关事件。
- 原始事件与标签放 `activation_improvement/corpus/`，不要手改生成结果。

## 4. 成本模型（主实验不调真实模型）

- 用脚本化 reasoner + 显式 token 记账，默认离线、确定性；两次运行结果必须逐字节一致。
- 计入：冷启动（system prompt、工具 schema、背景/历史在 cache miss 时的 prefill）、cache 读/写倍率、每条事件的判定 token、检索到的记录 token、工具往返、摘要/压缩写入、漏读后的补读、重试、写操作与校验。
- 在仓库里冻结价目表和计数方法：写明模型名、日期、每百万 token 价格。离线分词器不可用时，明确声明近似方法，且所有方案用同一把尺。
- 如需真实模型抽样校验，作为可选附录，不计入主结果。

## 5. 对照与改进

- 实现题目里的三条对照：
  1. 高频滚动摘要
  2. 外挂检索
  3. 按主题拆 agent
- 再提出并实现**至少 3 种**产品层改进。每个方案写清：机制、假设、预期失败模式。
- 在跑全量矩阵前，把指标定义、on-time 窗口、价目表写进 `PLAN.md`（预注册）。所有方案全部报告，失败的也要报，不许挑结果。

## 6. 指标

主指标：**每次按时正确触发的总成本** = 总成本 / 按时正确触发的次数。若分母为 0，报告 `undefined`，不要除。

同时报告（每个方案）：
- 每千条事件的 token（总量；能拆冷/热就拆）
- 漏报（labeled positive 未按时触发）
- 误报（无 labeled positive 却触发）
- 重复触发（同一事件簇/同一委托触发多次）
- 总成本，含写入、补读、重试
- 如模型自然产生，附时延代理和每事件分布（不只均值）

## 7. 产出（全部在 `activation_improvement/`）

- `BRIEF.md`：本文件副本
- `PLAN.md`：问题拆解、方案、机制、假设、指标定义、on-time 窗口、价目表
- `corpus/`：生成脚本、原始事件 JSON、标签 JSON、README（schema + seed）
- `runs/`：每个方案一个 JSON（逐事件记录 + 聚合）
- `RESULTS.md`：主/次指标表；每种方案在什么条件下最好/最差；有效性威胁
- `FAILURES.md`：具体失败案例 + 事件 ID + 根因（漏了哪条记录/哪次判定）
- `REPRO.md` + `repro.sh`：从干净 clone 一条命令复现，写明预期运行时和校验和
- 可选 `NOTES.md`

**路径覆盖声明**：仓库 `AGENTS.md` 默认要求报告写入 `.internal/agents/`。本任务显式覆盖该规则：全部写入仓库根目录的 `activation_improvement/`，这是要公开的交付物。

## 8. 工程约束

- 生产代码改动最小化；实验代码优先放 `activation_improvement/` 或 `eval/` 新文件。任何生产改动都必须有测试，并在 `RESULTS.md` 说明原因。
- 不联网、不接真实 connector、不放密钥、不放个人数据；人名/域名用合成值（`example.test`）。
- 提交前必须通过：`npm run test:durable`、`npm run check:syntax`、`npm run check:public`。
- 在当前分支提交，按显式路径 stage，禁止 `git add -A`。
- 如需开 PR，标题和描述写事实，附指标表。

## 9. 完成定义

- [ ] 从种子可复现语料与标签
- [ ] 三条对照 + ≥3 种改进，同一语料上完成测量
- [ ] 每个方案都有主指标和全部次指标
- [ ] 全量跑两遍，结果逐字节一致
- [ ] 测试与公开检查全绿
- [ ] `repro.sh` 从干净 clone 可跑通
- [ ] 失败案例带事件 ID，至少各有一条：跨线程约束、撤销、旧版本

## 10. 环境自检

```bash
node --version          # 22.x
npm ci
npm run test:durable
```
