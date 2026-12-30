# 施工合同：对话显示与模型自定义

> 状态：已完成（P0 候选与 P1 正式回流全部验收收口）
> 生命周期：已完成施工快照（冻结）

## 背景与目标

聊天计时和思考预览重复，普通用户不需要每轮都看到调用细节。让用户在沉浸、标准、专业之间切换，也能单独组合七个显示选项。默认标准。思考强度和生成参数独立选择是否自定义。

## 技术方案与范围

P0 在 Playground 设置的外观页同屏对照「对话显示」「模型高级」和消息样张。使用组件局部状态、模拟模型能力和模拟用量，复用 Foundation 控件及现有参数校验。不读写真实设置，不发送请求，不更改正式页或数据库。

P1 经用户查看候选并明确授权后，正式回流落地：
- 共享契约：`src/shared/chat-display.ts`（三预设七开关、双向预设推导、严格 JSON 校验、耗时与实际用量/费用纯函数）与 `src/shared/model-thinking.ts`（按厂商官方文档保守白名单限定已核实具体型号与协议端点，杜绝全系列通配、重复档位映射与用 `MINIMAL` 冒充关闭：DeepSeek 官方四档 `off/low/high/max` 且 `medium -> high`；OpenAI 按 `o1/o3/o4-mini`、`gpt-5`、`gpt-5.1`、`gpt-5.2` 代际区分档位并独立强制 `max_completion_tokens` 与采样参数约束；Anthropic 仅对手动 `budget_tokens` 型号生效；Gemini 按 `2.5-flash`、`2.5-pro`、`3-pro`（仅 `LOW`/`HIGH`）、`3.1-pro` 与 `3-flash` 严格区分；Qwen/Kimi/中转站与未知型号回退模型默认）。
- 正式设置与持久化：`AppearanceSettingsContent` 挂载「对话显示」卡片、`ModelAdvancedSettings` 挂载独立「自定义思考强度」与「自定义生成参数」开关（同步 `SettingsPanel` 与 Playground `SettingsExperienceCandidate` 同源）；`settings-store.ts` / `ipc/settings.ts` / `data-export.ts` 接入 4 个设置键及严格校验；`session-store.ts` 幂等补列 `messages.display_meta` 保存本轮模型、耗时、实际用量与思考正文。
- 正式 Chat 与真实请求：移除右上 `WorkingTimerBadge` 胶囊与底部 `StreamingTailStatus` 重复进度，收口为单一左对齐默认折叠 `ChatProcessRow` 与 `ChatAssistantTurnContent`；执行完成后才显示消息操作栏；角色独立回复、审批弹窗、失败工具错误（含默认折叠态）与文件/图片产物始终可见；`ChatThinkingEffortControl` 经 `chat:send` → `runtime.ts` → `aux-config.ts#loadMainLLMConfig` 传递会话级覆盖并优先于模型默认，辅助路径 `loadAuxLLMConfig` 完全独立不受污染；实际用量缺失时不推算，缺少可靠单价时隐藏费用估算。

## 实施与验收

1. 切换三个预设和独立开关，验证组合回到预设时自动匹配。过程默认折叠，角色回复独立，审批、错误和文件可见。
2. 切换模拟与真实配置能力、自定义强度（含 DeepSeek 四档及 `medium -> high` 映射）、会话覆盖和生成参数，检查不支持时回退、非法值提示与关闭后恢复默认。
3. 用深浅主题、宽窄布局和执行状态测试正式回流与设置同源，补齐真实请求构造、模型切换、历史消息、SQLite 持久化回归及模块卡/架构/质量/进度收口。

## 风险与权衡

展示不改变执行。隐藏入口时保留会话选择，模型不支持时不发送对应字段。折叠长过程保留进度，避免重复播报计时。预设不覆盖模型参数。费用估算因不内置可能过时的静态厂商价目表，在缺少可靠单价时保持隐藏。
