# 施工合同：人物世界活人感节奏对齐、离线降频与跨 Tab 因果联动 v2

> 状态：已完成施工快照（冻结）
> 生命周期：已完成施工快照（冻结）
> 日期：2026-12-13
> 统一称呼：施工合同

## 1. 需求背景（Why）

`v0.1.1` 落地了 `cadence-policy.ts` 8 维节奏策略与连载阅读，但从 30 天真实陪伴体验与「活人感」视角复盘，仍存在两类核心缺口：

1. **工程口径与运行态断层**：
   - **配置双轨漂移**：`cadence-policy.ts` 定义朋友圈为 `1 条/天、48h 自动配图冷却`，而实际生效的 `settings-store.ts` / `moments.ts` / `automatic-moment-media.ts` 仍在用 `2 条/天、6h 冷却、1 张/天（无 48h 冷却）`。
   - **静默切片展柜化**：足迹（72h）、家居（120h）、衣柜新增（120h）仅写了冷却常量，后台 `LifeEngine` 尚未接入主动推进。
   - **缺少离线降频**：用户连续 3 天未互动时，后台仍照常发帖/生图，既浪费 BYOK 额度又像单机自嗨。
2. **长期相处的活人感天花板**：
   - **整点定时味**：固定整点触发缺少自然时间抖动与角色生物钟差异。
   - **旧物无后续**：衣柜、家居摆件、用户礼物落库后很少在后续朋友圈/日记里被自然回调。
   - **过度精致打卡**：读书与日常总是完美推进，缺少「翻 5 页睡着 / 下雨赖床 / 烤焦一块」的真实毛边。
   - **配角被动工具化**：配角只在评论区被动出现，缺少「由配角先发起小事」的群像感。
   - **对话挂念断层**：用户前一天随口提到的挂念（如汇报紧张、熬夜），隔天在日记或问候里缺少克制的延迟回响。

## 2. 功能目标（What）

在**严格守住 BYOK 成本上限（每日辅助模型 `<= 5 次`、每日自动生图 `<= 1 张`）**的前提下，分 5 个批次完整收口：

| 批次 | 目标 | 核心规则 |
|---|---|---|
| **Batch 1 · 单一事实源口径对齐** | 消除策略表与设置/运行时的双轨漂移 | 朋友圈默认：**最多 1 条/天、最短间隔 12 小时（720 分钟，防跨午夜连发且不卡死首日体验）、夜间勿扰 23:00–08:00**（设置页保留 1/2/3 条可选）；自动配图正式接入 **48 小时冷却 + 1 张/天** 硬上限。 |
| **Batch 2 · 72h 离线静默降频 + 时间抖动** | 消灭定时闹钟味，离线零浪费 | ① 用户连续 **72 小时（3 天）无对话** 自动进入安静模式：**暂停全部自动生图（0 费用）**、朋友圈冷却拉长至 **72h**、暂停低频轮转；用户发消息后立即恢复。② 引入确定性**时间抖动（±45–90 分钟）与角色作息偏移**（早起/常规/夜猫子 + 周末微调），告别整点发帖。 |
| **Batch 3 · 静默维度唤醒、跨 Tab 因果联动与群像主动性** | 让 8 个 Tab 活成同一场连续生活 | 在 `LifeEngine` 按冷却轮转推进 **足迹（72h）/ 文化角读书（48h）/ 家居（120h）/ 衣柜新单品（120h）**；约 **30% 概率由配角先发起事件**（顺带刷新通讯录短签）；新资产与事件写入当日上下文供朋友圈/日记自然串联，**不额外增加总发帖条数**。 |
| **Batch 4 · 每日 1 张生图预算跨 Tab 共享** | 零增费前提下让全视觉 Tab 活起来 | 维持全局 `<= 1 张/天` + `48h` 冷却不变；活跃态且当日朋友圈未用配额时，新推进的重要足迹/新穿搭/新摆件可共享该配额顺手配图 1 张。 |
| **Batch 5 · 活人感细节三件套（旧物回调 / 犯懒毛边 / 延迟惦记）** | 拉开 30 天长程活人感代差 | ① **旧物回调**：发朋友圈/日记组装上下文时随机附带 1 件已有资产（用户礼物/摆件/在穿衣物）作为可选自然素材（0 额外调用）。② **犯懒与小插曲**：读书推进与日常事件支持 **15%–20%** 小概率「犯懒/小插曲」（如翻 5–8 页犯困睡着、下雨赖床）。③ **克制延迟惦记**：扩展 `chat-resonance` 提取 1 条低敏感「用户近期挂念小事」，在 48h 内日记或问候里**最多自然回响 1 次**（用完即消费，避免监控感）。 |

## 3. 明确不做（边界与防膨胀）

- 不新建独立调度器，全部复用现有 `LifeEngine` / `LifeTicker` 与 `withCompanionUnitOfWork` 事务边界。
- 不给配角单开独立后台 LLM 循环（群像主动性通过主角低频轮转的 30% 配角发起概率实现，零额外预算膨胀）。
- 当 `companionAutonomousLifeEnabled === 'false'` 或用户未配置模型/生图 Key 时，保持零后台调用。
- 不破坏既有 SQLite 表结构与备份恢复链，不覆盖用户已手动修改过的设置项。

## 4. 技术方案（How）

1. **策略与活人感纯函数层**（`electron/main/companion/life/cadence-policy.ts`、`electron/main/companion/life/book-progression.ts`）：
   - `COMPANION_CADENCE_DEFAULTS.moments` 统一为 `{ maxPerDay: 1, minCooldownHours: 12, autoPhotoCooldownHours: 48 }`；
   - 新增纯函数：`evaluateUserIdleThrottle`（72h 离线降频）、`computeNaturalJitterMinutes`（确定性 ±45–90m 抖动 + 作息窗口偏移）、`shouldTriggerImperfectDay`（15%–20% 犯懒/小插曲判定）、`canSpendSharedAutoImageBudget`（48h 冷却 + 1 张/天 + 非离线）；
   - `book-progression.ts` 扩展支持「犯懒/犯困短推进」（5–8 页 + 轻吐槽笔记，仍严格单调递增）。
2. **设置与朋友圈门控对齐**（`electron/main/storage/settings-store.ts`、`electron/main/companion/life/moments.ts`、`electron/main/companion/life/automatic-moment-media.ts`、`src/components/SettingsPanel.tsx`、`src/components/settings/CompanionSettingsContent.tsx`）：
   - `companionMomentMaxPerDay` 默认 `'1'`，`companionMomentCooldownMinutes` 默认 `'720'`（12h），设置页下拉补齐「12 小时」选项并说明 48h 配图冷却；
   - `automatic-moment-media.ts` 接入 `canSpendSharedAutoImageBudget`（48h 冷却 + 1 张/天 + 离线拦截）。
3. **跨 Tab 因果推进器与旧物回调**（`electron/main/companion/life/world-evolution.ts` + `electron/main/companion/life/engine.ts` + `electron/main/companion/life/nightly-reflection.ts`）：
   - 新增 `world-evolution.ts` 统一协调低频轮转（`足迹 72h → 文化角 48h → 家居 120h → 衣柜新单品 120h`），30% 概率绑定同世界观配角发起，共享 `dailyAuxBudget <= 5` 与 `dailyAutoImageBudget <= 1`；
   - 新增 `pickAssetContinuityAnchor(roleId)` 从已有礼物/摆件/衣物中挑选 1 条可选旧物锚点，注入朋友圈与深夜日记提示词上下文；
   - 扩展 `chat-resonance.ts` 写入有时效（48h）且一次性消费的 `userCareEcho` 挂念锚点，供日记或问候自然回响最多 1 次。

## 5. 影响范围评估

- **主进程**：
  - `electron/main/companion/life/cadence-policy.ts`
  - `electron/main/companion/life/book-progression.ts`
  - `electron/main/companion/life/world-evolution.ts`（新增）
  - `electron/main/companion/life/automatic-moment-media.ts`
  - `electron/main/companion/life/moments.ts`
  - `electron/main/companion/life/nightly-reflection.ts`
  - `electron/main/companion/life/chat-resonance.ts`
  - `electron/main/companion/life/engine.ts`
  - `electron/main/storage/settings-store.ts`
- **前端**：
  - `src/components/SettingsPanel.tsx`
  - `src/components/settings/CompanionSettingsContent.tsx`
- **测试**：
  - `__tests__/unit/cadence-policy.test.ts`（离线降频、时间抖动、48h 共享配图预算、犯懒判定）
  - `__tests__/unit/book-progression.test.ts`（常规推进 + 犯懒短推进单调性）
  - `__tests__/unit/automatic-moment-media.test.ts`（48h 冷却与离线拦截）
  - `__tests__/unit/world-evolution.test.ts`（新增：14 天全维度仿真测试，验证 8 维推进、配角发起、因果联动、旧物回调、延迟惦记一次性消费、离线静默与每日预算红线）

## 6. 验收标准

1. **口径唯一**：`cadence-policy.ts`、`settings-store.ts`、`moments.ts`、`automatic-moment-media.ts` 与设置页默认值 100% 一致（朋友圈 1 条/天、12h 冷却、23:00–08:00 勿扰、自动配图 48h 冷却且 `<= 1 张/天`）。
2. **离线零浪费**：模拟用户 72h 无对话时，自动生图 0 次、低频轮转暂停、朋友圈冷却拉长至 72h；收到用户新消息后立即恢复。
3. **14 天仿真闭环**：连续 14 天仿真中，足迹 / 家居 / 衣柜 / 文化角 / 日记 / 朋友圈 / 通讯录均有克制且真实的新增内容；包含配角发起事件、旧物回调、小概率犯懒短推进与延迟惦记（每条挂念最多回响 1 次）；任意单日辅助模型调用 `<= 5` 次、自动生图 `<= 1` 张。
4. **全量门禁**：`npm run typecheck`、`npm test`、`npm run arch:check`、`npm run assets:check`、`npm run audit:fuzz`、`npm run docs:validate` 全绿。
