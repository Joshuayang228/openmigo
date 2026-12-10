# OpenMigo Agent 底层运行时与纵深安全架构

> **三大架构全景 · 第一篇** —— 从主进程 IPC 入口、流式 Agent Loop、上下文压缩、工具沙箱、模型统一签发到本地 SQLite WAL 持久化，一页看懂 OpenMigo 生产级桌面 Agent 底座的完整抽象与防退化门禁。
>
> 最近核对：2026-12-11 · 深入分章见 [M01–M20](./README.md)

---

## 一、为什么桌面 Agent 需要独立工程底座？

多数本地 AI 应用把「调大模型 + 拼工具 + 存聊天记录」混写在 UI 或几百行脚本里，一旦遇到长对话、并发工具调用、崩溃恢复、沙箱越权或模型限流，系统就会迅速失控。

OpenMigo 的底层设计遵循三条核心原则：

1. **基础设施层向工业级生产验证方案对齐**：Agent Loop、工具调度、上下文压缩、权限沙箱、崩溃恢复全部用确定性状态机与纯函数收口，不靠 Prompt 祈祷。
2. **工具 ≠ 内部服务**：AI 可见、可调用、会进入对话历史的能力才注册为 Tool；调度器、日志、自动备份、生命周期管理属于框架私有内部服务，绝不暴露为模型工具。
3. **不靠人脑记纪律，靠机械门禁守边界**：跨层 import、裸事务、漏登记 Prompt、沙箱逃逸与协议畸形，全部由自动化测试与 AST 规则在提交前硬拦截。

---

## 二、主进程全景分层与单向依赖铁律

OpenMigo 主进程（`electron/main/`）按职责划分为 19 个目录，核心依赖方向**严格单向**（由 `__tests__/unit/architecture-boundaries.test.ts` 与 `npm run arch:check` 强制校验）：

```text
┌──────────────────────────────────────────────────────────────────────┐
│  ipc/（入口与安全边界）                                               │
│  · ipc-security.ts: 窗体登记 + 主框架身份 + 当前文档源校验              │
│  · 四处同步契约: shared/types.ts ↔ preload ↔ ipc/*.ts ↔ vite-env.d.ts │
└──────────────────────────────┬───────────────────────────────────────┘
                               ▼
┌──────────────────────────────────────────────────────────────────────┐
│  agent/ + agent-host/（编排与核心循环）                                │
│  · runtime.ts: 会话协调、记忆召回、Prompt 组装与工具域装配             │
│  · loop.ts: 流式 AsyncGenerator 主循环 + Turn Ledger 步级落盘         │
│  · context-manager.ts: 四级上下文压缩管道（裁剪→微压缩→摘要→折叠）     │
│  · subagent.ts: 隔离上下文子 Agent 委派（只降不升权限继承）            │
└──────┬───────────────────────┬───────────────────────┬───────────────┘
       ▼                       ▼                       ▼
┌────────────────┐   ┌────────────────────┐   ┌────────────────────────┐
│ llm/ + prompts/│   │ tools/ + sandbox/  │   │ storage/ + memory/     │
│ · provider-    │   │   + mcp/ + skills/ │   │   + rag/ + workspace/  │
│   router.ts    │   │ · builder.ts 工厂   │   │ · database.ts 原生     │
│ · aux-config.ts│   │ · middleware.ts    │   │   node:sqlite + WAL    │
│ · registered-  │   │ · effective-       │   │ · withDatabase         │
│   request.ts   │   │   sandbox.ts       │   │   Transaction 事务边界  │
│   唯一签发入口  │   │ · permission-      │   │ · 损坏保护 + 在线热备   │
│                │   │   engine.ts        │   │                        │
└────────────────┘   └────────────────────┘   └────────────────────────┘
```

**禁止反向依赖**：
- `agent/` 禁止 import `ipc/`；
- `llm/` 禁止 import `agent/` 或 `ipc/`；
- `storage/` 禁止 import `agent/`、`ipc/` 或 `llm/`；
- `tools/builtins/` 禁止 import `agent/` 或 `ipc/`（子 Agent 执行通过 `tools/subagent-executor.ts` 端口注入）。

---

## 三、核心循环、上下文压缩与崩溃恢复

### 1. 流式 `AsyncGenerator` Agent Loop（`agent/loop.ts`）

整个对话执行链路统一走单一流式管线 `streamChat`（即使是辅助小模型调用也复用同一管线并在外层 drain，不另起非流式旁路）：

- **显式终止原因（`TerminalReason`）**：区分正常完成、用户取消、步数上限、Token 预算耗尽、权限拒绝与不可恢复错误，前端与评测体系可精确归因；
- **工具轮静音策略**：当模型在发起工具调用前附带「我来看一下……」等过渡废话时，不将其污染进多轮对话历史，保持上下文干净；
- **并发与串行混合分批调度**：只读且声明 `isConcurrencySafe: true` 的工具在受控信号量下并发执行，可写或破坏性工具自动切分串行执行；
- **步级持久 Turn Ledger**：每完成一个工具回合即将进度落盘，应用意外崩溃或强杀重启后可基于账本恢复上下文而不丢半途成果。

### 2. 四级渐进式上下文压缩（`agent/context-manager.ts`）

为了在超长对话中既不爆窗口、又不破坏前缀 KV Cache 命中率，压缩按「成本从低到高、损失从小到大」分四级推进：

| 层级 | 策略 | 成本 | 典型触发场景 |
|---|---|---|---|
| **L0 · 历史裁剪** | 大工具输出超过 `maxResultSizeChars` 时落盘为引用，并冻结替换文本（`replacementCache`）保证字节级前缀一致 | 零 LLM 调用 | 单次大文件/长命令输出 |
| **L1 · 微压缩** | 清理已消费的旧工具冗余载荷，保留关键结论与路径 | 零 LLM 调用 | 中长多轮工具任务 |
| **L2 · 结构化摘要** | 调辅助模型压缩早期轮次为结构化事实摘要，保留未完成任务与最近原话 | 单次小模型调用 | 接近上下文警戒线 |
| **L3 · 紧急折叠 + 熔断** | L2 仍超限时执行硬折叠并带熔断计数器，防止无限重试死循环 | 确定性兜底 | 极端超长上下文 |

---

## 四、模型配置统一装配与 Prompt 注册签发

### 1. 唯一模型配置入口（`llm/aux-config.ts`）
Runtime、IPC、Playground、记忆提取、子 Agent、标题生成等所有调用点，**严禁**手拼 `apiKey + baseUrl + model`；一律通过 `loadMainLLMConfig` / `loadAuxLLMConfig` 统一装配（含 thinking 开关、重试策略与超时配置），并经 `llm/index.ts` 的 `streamChat` / `chatComplete` 发出。

### 2. 注册签发模型请求（`prompts/registered-request.ts`）
- 生产代码调用 `streamChat` / `chatComplete` 时，**不接受裸 `messages` 数组**，只接受由固定编译配方签发的 `RegisteredModelRequest`；
- 所有核心 Prompt key 收口于 `prompts/keys.ts` 的 `PROMPT_KEYS`，静态文本与动态组装器全部在 `prompts/registry.ts` 登记真实 `文件路径#符号`；
- System Prompt 严格按变化频率分 L1（受保护核心身份）→ L2（能力边界 / Skill）→ L3（记忆与世界上下文）→ L4（仅注入日期与尾锚点），把变化最慢的内容固定在前部以最大化 KV Cache 命中。

---

## 五、纵深安全边界与单源沙箱

桌面 Agent 拥有读写本地文件与执行命令的能力，安全不能只靠前端弹窗。OpenMigo 在主进程建立五道防线：

| 防线 | 落点 | 核心约束 |
|---|---|---|
| **1. 主框架 IPC 源校验** | `ipc/ipc-security.ts` | 特权 IPC 强校验发送窗体登记、主框架身份与规范化 `file://` 文档源，阻止 iframe 或非法来源调用 |
| **2. 单源 `ToolContext` 沙箱** | `sandbox/effective-sandbox.ts` | 唯一沙箱模式解析入口（`read-only` / `workspace-write` / `full-access`），由 AST 门禁禁止工具私自读全局配置 |
| **3. 动态元数据 + Fail-Closed 审批** | `tools/registry.ts` + `agent/loop.ts` | 工具声明 `isReadOnly` / `isDestructive` / `isConcurrencySafe`，支持 `resolveMetadata(args)` 运行时复验；需要确认但未注入审批器时**默认拒绝** |
| **4. 子 Agent 只降不升隔离** | `agent/subagent.ts` + `subagent-registry.ts` | 子 Agent 只能继承或收紧父会话权限，绝不能提权；继续任务时强校验 `sessionId` 归属 |
| **5. 网络与文件系统防护** | `utils/restricted-fetch.ts` + `workspace/workspace-root.ts` | 外部抓取做 DNS 固定 IP 连接防重绑定（TOCTOU）与 SSRF；文件操作强制 `realpath` 防路径穿越，永久禁止删除 `.git` |

---

## 六、100% 本地持久化与事务纪律

- **原生 SQLite WAL**：基于 Electron 42 内置 `node:sqlite`，默认启用 `WAL` 与 `synchronous=FULL`，零原生插件编译痛点；
- **统一事务边界**：全仓除底层数据库初始化与同步日志缓冲外，禁止手写裸 `BEGIN / COMMIT / ROLLBACK`，统一走 `withDatabaseTransaction`、`withCompanionUnitOfWork` 或嵌套安全的 `SAVEPOINT`；
- **损坏保护与在线热备**：数据库异常时保留损坏现场而不覆盖，支持在线一致性热备与全量导出恢复（`storage/companion-backup.ts`），所有新增用户持久表必须同步纳入备份恢复链。

---

## 七、四层自动化防退化门禁

任何架构规范如果只写在文档里，三个月后必腐化。OpenMigo 将上述约束全部编码为提交前与 CI 自动门禁（`npm run audit:all` + `npm run assets:check` + `npm run docs:validate`）：

1. **AST 结构化反模式扫描（`audit:ast`）**：基于 `ast-grep` 规则（`.ast-grep/rules/`）静态拦截全局沙箱直读、裸事务、越界原生标签与危险模式；
2. **属性模糊测试（`audit:fuzz`）**：使用 `fast-check` 对 SSE 任意分块重组、协议清洗、上下文压缩、文件补丁与真实 SQLite 备份往返不变量进行高强度随机压测；
3. **架构边界守卫（`arch:check`）**：机械校验主进程单向依赖、IPC 门面收敛、Schema 单一归口与 Domain 工具权限全纳管；
4. **生产资产注册覆盖（`assets:check`）**：校验全部 Prompt、工具、Skill、组件、图标与活人感因子注册覆盖率，防止游离资产脱离可观测与 Eval 体系。

---

## 延伸阅读

- **配套架构全景**：[人物生活世界抽象架构](./companion-world-architecture.md) · [桌面五合一工作区与前端架构](./desktop-workspace-and-frontend-architecture.md)
- **底层分章深挖**：[M01 Agent Loop](./m01-agent-loop.md) · [M04 工具系统](./m04-tool-system.md) · [M07 上下文压缩](./m07-context-compression.md) · [M10 权限与安全](./m10-permission-security.md) · [M16 并发与数据架构](./m16-concurrency-data-architecture.md)
