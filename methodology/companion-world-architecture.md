# OpenMigo 人物生活世界抽象架构

> 拆解 OpenMigo 如何把角色人设、后台日程、事件、朋友圈、八大生活资产与多角色卡司抽象成一套可扩展的领域引擎。
>
> 最近核对：2026-12-11 · 分章深挖见 [M21–M32](./README.md)

---

## 一、第一性原理：活人感不是写更长的 Prompt，而是运行一个「离线世界」

传统角色扮演 AI 的通病是**静态人设 + 无状态闲聊**：只要用户不说话，角色的时间就静止了；聊完一轮，提到过的书、衣服、朋友、约定全部散落在聊天记录里，没有结构化沉淀。

OpenMigo 的核心判断是：**真正的陪伴感来自「两套并行运转、彼此反哺的循环」**——

1. **前景循环（对话与共事）**：白天在工作区陪你写代码、改表格、聊日常，用 `<aside>` 两空间模型分离「认真办事」与「情绪旁白」；
2. **后台循环（自主生活世界）**：关掉窗口后，角色依然在自己的时空里经历日程节拍、产生情绪事件、发带图朋友圈、写深夜反思日记、打理衣柜与文化角、和同框伙伴互动；
3. **双向因果闭环**：聊天里随口提到的一件事（例如一起画了「鹈鹕骑自行车」），会被提炼进记忆与事件层，晚上长进角色的深夜反思日记与朋友圈；反过来，角色在世界里新换的穿搭、刚读完的书、刚收到的礼物，又会以结构化上下文回流到下一次对话与拍照生图中。

---

## 二、人物世界六层抽象全景

OpenMigo 将整个伙伴领域收敛在 `electron/main/companion/` 下，严格划分为六层抽象，彻底隔离「人物设定内容」「领域引擎」「数据持久化」与「外部 UI/IPC 入口」：

```text
┌──────────────────────────────────────────────────────────────────────┐
│  IPC / UI 外部入口（electron/main/ipc/companion.ts）                  │
│  ★ 铁律：只允许调用 application/* 与 adapters/*，禁止跨层直连领域内部   │
└──────────────────────────────┬───────────────────────────────────────┘
                               ▼
┌──────────────────────────────────────────────────────────────────────┐
│  Layer 6 · Application & Adapters（用例门面与宿主适配）                │
│  · application/: 读模型查询、交互用例、发圈/送礼/召唤统一编排           │
│  · adapters/: 对接 LLM、生图、事件总线、工具域（companion_*）          │
└──────────────────────────────┬───────────────────────────────────────┘
                               ▼
┌──────────────────────────────┴───────────────────────────────────────┐
│  Layer 5 · Orchestrator & Prompt Pipeline（协调与活人感注入）          │
│  · orchestrator.ts: 统一调度对话前上下文装配与对话后世界反哺           │
│  · 活人感因子注册表: 所有 active 因子必须被真实切面消费并进入 Debug     │
└───────┬──────────────────────┬──────────────────────┬────────────────┘
        ▼                      ▼                      ▼
┌─────────────────┐  ┌───────────────────┐  ┌──────────────────────────┐
│ Layer 4 · Life  │  │ Layer 3 · Cast    │  │ Layer 2 · Growth         │
│   & Event Layer │  │   & Social Layer  │  │   & Identity Layer       │
│ · LifeEngine    │  │ · 角色卡司通讯录   │  │ · Role Pack（PROTECTED / │
│   日常节拍/补叙  │  │ · availability.ts │  │   MUTABLE 双区隔离）      │
│ · 朋友圈/事件层  │  │   忙闲与婉拒改约   │  │ · reflection-gate.ts     │
│ · 八大生活资产   │  │ · 同框评论/召唤    │  │   深夜反思与安全演进      │
└────────┬────────┘  └─────────┬─────────┘  └────────────┬─────────────┘
         └─────────────────────┼─────────────────────────┘
                               ▼
┌──────────────────────────────────────────────────────────────────────┐
│  Layer 1 · Core Persistence & UnitOfWork（单源 Schema 与统一事务）     │
│  · core/persistence/life-schema.ts: 全部 27 张伙伴生活表唯一定义源     │
│  · withCompanionUnitOfWork: 跨表原子写入边界                           │
│  · storage/companion-backup.ts: 全量持久表强制纳入备份恢复链           │
└──────────────────────────────────────────────────────────────────────┘
```

---

## 三、核心抽象层逐一拆解

### 1. 开放 Role Pack 宣言层（`identity/` + `universes/` + `authoring/`）

角色不是硬编码在代码里的 `if (role === 'xxx')`，而是完全声明式的 **Role Pack**，任何用户都可以定制自己的原创角色或世界观：

- **`PROTECTED` / `MUTABLE` 双区隔离**：
  - `PROTECTED` 存放角色的核心身份、底线价值观与世界观基石，任何自动反思或用户 Prompt 注入都不可篡改；
  - `MUTABLE` 存放可随相处逐渐演进的习惯、偏好与关系认知，每次更新通过 `companion_mutable_versions` 留存历史版本，支持审计与回滚。
- **冷启动与关系阶段门控**：记录首次相遇（`companion_first_contact`）与关系演进（`companion_relationship_state` / `companion_relationship_events`），避免第一天认识就强行触发过度亲密的反思或越界互动。

### 2. LifeEngine 节拍、离线补叙与事件总线（`life/`）

- **日程脚本（`companion_day_scripts`）**：角色每天按自身作息与人设生成生活节拍，而非每隔 5 分钟机械发一条随机消息；
- **离线补叙（Catch-up）**：用户关掉软件一天后再打开时，引擎不会把过去 24 小时的定时任务一股脑堆出来，而是按时间跨度自然补叙关键生活片段与状态变化；
- **统一事件层（`companion_events` + `companion_event_links` + `companion_event_executions`）**：将日程、情绪波动（`companion_emotion_events`）、内心独白（`companion_inner_thoughts`）、自发冲动（`companion_spontaneous_impulses`）、朋友圈（`companion_moments`）与共同决定（`companion_co_decisions`）全部建模为可追溯、可关联的因果事件图，避免「朋友圈刚说在海边，下一秒对话说在家睡觉」的叙事割裂。

### 3. 八大生活维度统一资产抽象（`companion_assets` 及专项表）

为了避免每加一个人物世界 Tab 就造一套互不兼容的 CRUD，OpenMigo 将角色世界的长期沉淀收口为结构化资产模型，同时覆盖 8 大可交互维度：

| 维度 | 核心数据落点 | 与对话 / 生图 / 日常的联动 |
|---|---|---|
| **朋友圈** | `companion_moments` + `companion_moment_media` + `companion_moment_user_interactions` | 自主拍图发动态、用户点赞/评论触发二次互动、同框卡司自动留言 |
| **日记** | `companion_reflection_state` + 反思记录 | 48 小时节制冷却 + 事件驱动跳过平淡日，深夜回顾具体互动并沉淀长期记忆与 `MUTABLE` 微调 |
| **礼物与信物** | `companion_keepsakes` + `companion_received_gifts` | 将共同经历、用户赠礼与配角互动赠礼（7 天控量，里程碑豁免）留存为可视化信物 |
| **衣柜** | `companion_assets` + `companion_autonomous_dressings` | 自主换装与穿搭状态实时同步到拍照生图与日常描述 |
| **文化角** | `companion_assets`（书籍 / 影视 / 音乐 / 摄影） | 单本精读 8–12 章（120–360 页）连续目录与 10–40 页单调推进（`book-progression.ts`），生成前注入书架清单防重复造书 |
| **家居** | `companion_assets`（空间与摆设） | 角色专属房间与共享空间陈设，构成生活与拍照场景锚点 |
| **通讯录** | `cast/` 多角色卡司配置 | 定义亲友圈关系、性格与互动概率 |
| **足迹** | `companion_travel_progressions` | 跨阶段旅行与地点时间线档案 |

### 4. 多角色卡司与忙闲可用性（`cast/`）

伙伴世界不是独角戏。`cast/availability.ts` 为同世界观下的配角建立了基于时段、星期与忙碌概率的可用性模型：
- 角色发朋友圈时，同框伙伴会基于关系与上下文自然评论；
- 召唤其他角色加入互动时，先经过可用性判定，对方忙碌时会自然婉拒并给改约理由，而非永远 24 小时随叫随到。

### 5. 统一持久化、事务边界与备份铁律（`core/persistence/life-schema.ts`）

- **Schema 唯一归口**：`companion/life/*` 与 `companion/growth/*` 严禁散落 `CREATE TABLE` / `ALTER TABLE`，全部 27 张伙伴生活表统一维护在 `life-schema.ts`；
- **跨表原子写入**：发带图朋友圈（同时写动态表、媒体表、事件表、关系状态）或夜间反思（写日志、版本表、可变人格）统一包裹在 `withCompanionUnitOfWork` 中，杜绝半写入脏态；
- **备份恢复链强绑定**：在 `life-schema.ts` 新增任何持久表，如果未同步加入 `storage/companion-backup.ts` 备份恢复链，`architecture-boundaries.test.ts` 会直接阻断提交。

---

## 四、世界如何反哺对话、生图与防剧透

1. **信息不对称与记忆透明**：角色在后台经历的事，并不是全量硬塞进每一轮 System Prompt（否则既烧 Token 又破坏自然感），而是按相关性以薄切片注入 L3 上下文——「他记得自己今天做了什么，但不会像报菜名一样主动背诵」；
2. **生图资产联动**：调用 `companion_take_photo` 生成照片时，自动读取当前角色的穿搭状态、所在场景与视觉特征，并将生成的 `imageId` 与会话文件契约安全传递至 `companion_post_moment`，确保图文一致且不能越权引用非本会话图片；
3. **领域工具双端纳管**：所有 `companion_*` 工具均在 `agent-host/host.ts`（`DOMAIN_TOOL_POLICIES`）显式声明权限域，绝不游离于主进程安全门禁之外。

---

## 五、如何扩展一个全新角色或维度？

- **新增一个角色 / 世界观**：只需按 Role Pack 规范提供静态设定、卡司列表与 `life-presets.json` 初始种子（支持通过内置 3 轮共创 Skill 一键发布到 `userData/universes/`，或通过 `.zip` 导入导出分享），引擎、LifeEngine、8 维统一节制节奏（`cadence-policy.ts` + BYOK 每日预算）、八大 Tab 界面、记忆隔离与备份恢复自动生效，**零业务代码侵入**；
- **新增一种活人感因子**：必须在 `companion-surface-registry` 登记并被至少一个真实 Prompt / UI 切面消费，同步在 Debug 资产目录可观测，杜绝「只写进数据库但模型永远看不见」的死数据。

---

## 延伸阅读

- **人物创作配套下篇**：[人物设计方法论：通用平台能力与角色特质分层](./character-design-methodology.md)（完整映射 14 个 Prompt 入口、12 切面 × 15 维因子、21 个生活预设槽位与 L1/L2/L3 梯度）
- **配套架构全景**：[Agent 底层运行时与纵深安全架构](./agent-runtime-architecture.md) · [桌面五合一工作区与前端架构](./desktop-workspace-and-frontend-architecture.md)
- **伙伴世界分章深挖**：[M21 人格引擎](./m21-persona-engine.md) · [M22 成长核与反思](./m22-growth-mutable.md) · [M23 生活世界架构](./m23-world-architecture.md) · [M24 朋友圈与事件层](./m24-moments-event-layer.md) · [M25 资产层](./m25-assets-wardrobe.md) · [M26 交际圈与卡司](./m26-social-cast.md)
