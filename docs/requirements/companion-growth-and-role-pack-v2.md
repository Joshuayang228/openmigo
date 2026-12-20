# 施工合同：人物成长闭环与资源包体系升级 v2

> 状态：进行中（已对齐第一性原理策略，等待工作区并发改动收尾后开工）
> 生命周期：进行中
> 日期：2026-12-20
> 统一称呼：施工合同

---

## 1. 需求背景与第一性原理（Why）

OpenMigo 的核心产品定位是**“有性格、有记忆、能成长的双栖数字伙伴”**——白天在工作区陪用户并肩干活，关掉窗口后 TA 自己也在过日子，且陪得越久越有专属感。

以这一第一性原理全面复盘当前「人物成长（`companion/growth/`）」与「资源包（`companion/identity/`）」的真实实现，发现 5 处结构性错位：

1. **成长因果链存在“左脚踩右脚”污染**：
   - `nightly-reflection.ts` 经 `companion-followups.ts`（`COMPANION_FOLLOWUP.nightlyMemory`）把角色自己写的抒情 `epiphany`（甚至 LLM 失败时的通用鸡汤兜底）写入了 `memories` 的 `feedback` 分类；
   - `reflection-service.ts` 又把 `feedback` 当作“用户对协作方式的真实反馈”喂给 `persona-reflection` 改写 `MUTABLE`，导致角色自产抒情反向污染行为默认值；
   - 现有反思 Prompt 倾向整段重写 800 字 `MUTABLE`，易洗掉早期磨合出的有效默契。
2. **成长黑盒化且缺少后悔权（违背 M22 契约）**：
   - 后端 `ipc/companion.ts` 已完整暴露 `get-mutable`、`set-mutable`、`list-mutable-versions`、`rollback-mutable`、`reflection-status`、`run-reflection`、`list-milestones` 7 个接口，但 Settings 2.0 改版后前端正式入口缺失，普通用户无法查看、微调、整理或回滚 `MUTABLE`；
   - 6 种关系里程碑仅在触发瞬间弹一次 Toast，之后在产品界面无沉淀痕迹。
3. **关系演进逻辑与“双栖伙伴”定位冲突**：
   - `familiarity-mix.ts` 仅凭两行关键词正则区分 `bond`（如 `好累|焦虑|失眠`）与 `task`（如 `npm|git|报错`），导致轻松开心的日常闲聊大量落入 `neutral`；
   - `relationship-stage.ts` 在 `task-leaning` 时强行把 `rapport` 压回 `familiar`，否定了“一起并肩干活、扛过项目”本身就能沉淀出战友级默契的产品定位。
4. **资源包粒度错位与主角/配角加载缺陷**：
   - `role-pack-archive.ts` 仅支持打包单个 `roles/<roleId>/`（丢失完整宇宙的配角、`relations.json`、`canon/`），且导入时强行塞入当前活跃 `universeId`（默认即海贼王 `default` 宇宙），导致独立原创角色与草帽团串戏；
   - `identity/loader.ts#loadUniverseManifest` 扫描 `userData/universes/<id>/roles/` 时未检查角色 `manifest.json#canBeProtagonist`，会把配角误升格为可切换主角。
5. **分享边界与多角色分发基建缺位**：
   - 分享导出尚未显式区分「纯净出厂包」与「附带用户自换头像/封面」，且缺少面向后续官方/社区第 2、3 个精品角色包的远程清单协议、SHA-256 校验下载安装链路与本地打包脚手架。

---

## 2. 功能目标（What）

按 5 个紧密咬合的批次一次性完整交付，不留半成品、不造假数据：

| 批次 | 主题 | 核心交付 |
|---|---|---|
| **Batch 1** | 成长单向因果链收口 | ① 切断 `nightly-reflection` 向 `memories(feedback)` 写入 `epiphany`/鸡汤（`nightlyMemory` 退役为幂等空消费，深夜感悟纯净留在日记表 `companion_inner_thoughts`）；② `reflection-service.ts` 注入近期 `episode` 共同经历作只读参考；③ `prompts/companion-behaviors.ts#buildReflectionPrompt` 升级为**增量式默契维护**（保留有效老默契、微增微改、淘汰过时条，同时覆盖日常相处与工作协作习惯）。 |
| **Batch 2** | 关系演进升级（深度 × 相处重心） | ① 升级 `familiarity-mix.ts`：识别工具/任务指令 vs 自然日常交流（消除仅靠负能量词才算生活互动的盲区），产出清晰重心 `work-partner` / `life-companion` / `balanced` / `sparse`（保留兼容导出）；② 升级 `relationship-stage.ts`：解除 `task-leaning` 对 `rapport` 的压制，按「关系深度（`stranger` / `familiar` / `rapport`）× 相处重心」输出差异化 Prompt 指导（拍档向 `rapport` 为战友式默契，绝不油腻套近乎）。 |
| **Batch 3** | 成长感知与可控性 UI 回流 | ① 遵循 Playground 先行规范，在「设置 → 伙伴与相处」（`CompanionSettingsContent.tsx` + `SettingsPanel.tsx`）新增克制的**「相处默契」**卡片：展示当前默契正文、当前关系体感、直接微调保存、历史版本列表与一键回滚/恢复出厂、以及「整理近期默契」手动反思入口；② 在人物世界礼物柜（`WorldKeepsakesPanel.tsx`）新增轻量只读**「相处节点」**区块/子签，静默沉淀已达成的里程碑节点（零数值条、不剧透未达成项）。 |
| **Batch 4** | 资源包粒度统一与 `loader` 修复 | ① 修复 `identity/loader.ts#loadUniverseManifest`：按角色 `manifest.json#canBeProtagonist` 严格分流 `protagonistIds` 与 `castIds`；② 升级 `identity/role-pack-archive.ts` 统一支持 **完整世界观包（Universe Pack，上限 50MB）** 与 **单角色包（Standalone Role Pack，上限 20MB）**；独立单角色包未声明 `targetUniverseId` 时自动创建独立小宇宙（`userData/universes/<roleId>-world/`），杜绝串戏；③ 分享导出严格剥离一切隐私（记忆/`MUTABLE`/日记/聊天记录），支持选择「导出角色包 / 导出完整世界观」及可选「包含我替换的头像与封面」。 |
| **Batch 5** | 资源包远程分发协议与一键安装 | ① 新增 `src/shared/role-pack-registry.ts` 与 `electron/main/companion/identity/role-pack-registry.ts`：定义标准远程清单 Schema（`RolePackRegistryIndex`），经 `restricted-fetch` 执行 HTTPS 拉取、SHA-256 完整校验并复用 Batch 4 安全解压安装器；② 四处同步 IPC（`companion:export-universe-pack`、`companion:list-remote-role-packs`、`companion:install-remote-role-pack`）；③ 在 `CharacterShelfPanel.tsx` 补齐「导出选项」与「从在线清单 / 链接安装」真实入口（无远程包时展示诚实空态，零假数据）；④ 新增 `scripts/pack-role-pack.mjs` 本地打包与清单哈希生成工具。 |

---

## 3. 明确不做（边界与防膨胀）

- **绝不做数值养成**：不引入好感度分数（0–100）、等级进度条、打卡任务或未达成里程碑剧透。
- **绝不触碰 `PROTECTED` 与内置只读资产**：成长反思永不修改 `protected.md`；任何导入/安装操作仅写入 `userData/universes/`，永不修改安装包内 `electron/main/companion/universes/`。
- **绝不泄露隐私数据**：分享导出的 `.zip` 绝不包含 SQLite 内容、长期记忆、`MUTABLE` 默契、聊天记录、日记或信物（整机搬家走既有备份恢复链）。
- **绝不造假商店数据**：远程清单源默认指向真实可配置清单地址；当清单尚未上架额外官方角色包或离线时，呈现诚实空态/可贴链接安装，禁止硬编码假角色卡片。
- **不破坏既有硬门闸**：保留 72h 成长冷启动、24h 反思冷却、近 7 日 ≥ 5 条消息、召唤会话不成长对方、换角不重置成长时钟与流式中禁换角约束。

---

## 4. 技术方案（How）

### 4.1 Batch 1：成长单向因果链
- `electron/main/companion/life/nightly-reflection.ts`：提交深夜日记事件 `nightly_reflection_created` 时不再挂入 `COMPANION_FOLLOWUP.nightlyMemory`。
- `electron/main/companion/application/companion-followups.ts`：保留 `COMPANION_FOLLOWUP.nightlyMemory` 消费分支但改为**幂等标记已消费不写库**（安全消化升级前已入队的历史 Outbox 遗留消息，防止旧队列反复重试报错）。
- `electron/main/companion/growth/reflection-service.ts`：读取近期按角色隔离的 `episode` 共同经历摘要（上限 8 条、单条 ≤ 120 字）作为只读参考传入 `compileReflectionRequest`。
- `electron/main/prompts/companion-behaviors.ts` + `electron/main/prompts/registered-request.ts` + `electron/main/prompts/registry.ts`：
  - `buildReflectionPrompt` 明确增加“增量演化原则”：优先保留当前 `MUTABLE` 中仍成立的默契条款，仅针对新出现的稳定相处或工作协作模式做小幅补充、修订或删除已过时条目；禁止推倒重写成空泛总结；继续硬禁写入具体事件流水账或修改 `PROTECTED`。
  - 同步更新 Prompt 注册表版本与单测断言。

### 4.2 Batch 2：关系演进（深度 × 相处重心）
- `electron/main/companion/growth/familiarity-mix.ts`：
  - 保留原有类型导出向后兼容；扩展分类规则：将明显工程/命令/文件操作识别为 `task`，将情绪表达、生活分享、兴趣闲聊、日常互动识别为 `bond`（不再仅匹配负面情绪词），仅极短无信息占位词（如 `好`/`嗯`/`继续`/`ok`）归为 `neutral`；
  - 输出结构化重心文案：
    - `task-leaning`（拍档向）：强调“并肩干活的战友默契——节奏利落、懂你工作偏好、关键处补位，但不油腻套近乎”；
    - `bond-leaning`（陪伴向）：强调“日常惦记与接得住情绪的亲近感，仍尊重边界”；
    - `mixed`（双栖）：工作利落、闲聊松弛。
- `electron/main/companion/growth/relationship-stage.ts`：
  - 移除 `if (stage === 'rapport' && input.mix?.lean === 'task-leaning') stage = 'familiar'` 的降级逻辑；
  - 新增 `formatRelationshipGuidance(stage, mix)` 纯函数，在 `rapport` 阶段按 `mix.lean` 组合输出精准口吻指引（例如 `rapport + task-leaning` = “战友级老搭档默契，干活高效直接、偶有熟人间的默契调侃，但绝不强行煽情或假装生活老友”）。

### 4.3 Batch 3：成长感知与可控性 UI
- **Playground 优先**：先在 `src/components/playground/` 对应设置候选与礼物柜候选同步补齐「相处默契」卡片与「相处节点」样张，全部复用 Foundation 原语（`ActionButton`、`Badge`、`TextField`、`EmptyState`、`ErrorState`、`ModalShell`），确保通过 `foundation-enforcement-gate.test.ts` 与 `ui-component-registry.test.ts`。
- **正式设置页**（`src/components/settings/CompanionSettingsContent.tsx` + `src/components/SettingsPanel.tsx`）：
  - 新增 `CompanionGrowthCard`（或在 `CompanionSettingsContent` 内置独立 `SettingCard`）：
    - 展示当前伙伴的关系体感标签（陌生 / 熟悉 / 默契 + 相处重心人话文案）与当前「相处默契」正文；
    - 支持「编辑微调」后调用 `companion.setMutable` 保存（经 `mutable-validate.ts` 校验，拦截时明确提示原因）；
    - 折叠展开「历史版本」，每条展示时间与变更摘要，支持一键「恢复此版本」（`companion.rollbackMutable`）；
    - 提供「整理近期默契」按钮（`companion.runReflection`，受控提示消耗一次辅助模型调用并在进行中禁用防连点）。
- **人物世界节点沉淀**（`src/components/world/WorldKeepsakesPanel.tsx`）：
  - 接入 `companion.listMilestones(roleId)`，将已达成的里程碑（去除工程 key，转为温暖人话短句）在礼物柜内以轻量「相处节点」区块只读展示；无达成项时不占视觉噪音、绝不展示未解锁灰锁或进度条。

### 4.4 Batch 4：资源包粒度统一与 `loader` 修复
- `electron/main/companion/identity/loader.ts`：
  - 修改 `listUserImportedRoleIds` / `loadUniverseManifest`：读取每个用户角色目录的 `manifest.json`，仅当 `canBeProtagonist !== false` 时加入 `protagonistIds`，否则加入 `castIds`；
  - 确保 `userData/universes/<universeId>/` 下的 `manifest.json`、`relations.json`、`canon/*` 在加载、切换宇宙与通讯录查询中完整生效。
- `electron/main/companion/identity/role-pack-archive.ts`：
  - 新增包类型识别 `detectArchiveKind(entries)`：
    - `'universe'`：根目录含宇宙 `manifest.json`（含 `protagonistIds` 字段）且存在 `roles/<id>/manifest.json`；
    - `'role'`：根目录（或单一子目录）含角色 `manifest.json` + `protected.md`。
  - 导出能力升级：
    - `exportRolePackToZip(roleId, destZipPath, options?: { universeId?: string; includeVisualOverrides?: boolean })`：单角色分享包，可选把用户替换的头像/封面写入 `visual/`；明确不打包任何数据库状态；
    - `exportUniversePackToZip(universeId, destZipPath, options?: { includeVisualOverrides?: boolean })`：打包整个宇宙（`manifest.json`、`relations.json`、`canon/*`、`roles/*` 全部主角与配角）。
  - 导入能力升级：
    - `importRolePackFromZip(zipPath, options?: { fallbackUniverseId?: string })`：
      - 若为 `'universe'` 包：解压上限 50MB / 500 文件，强校验宇宙 `id` 与每个子角色 `id`、防覆盖内置 `default`（若 ID 为 `default` 或与已有内置冲突则自动派生安全 ID 或报错提示），落盘至 `userData/universes/<universeId>/`；
      - 若为 `'role'` 包：若角色 `manifest.json` 显式声明 `targetUniverseId`（且该宇宙存在），导入该宇宙 `roles/<roleId>/`；否则自动在 `userData/universes/<roleId>-world/` 创建独立单人小宇宙（自动生成最小 `manifest.json` 与空 `relations.json`），零串戏；
      - 返回 `{ kind: 'role' | 'universe'; universeId: string; roleId: string; roleName: string; fileCount: number; castCount: number }`，导入独立宇宙后支持用户直接切换过去体验。

### 4.5 Batch 5：远程分发协议与一键下载安装
- **共享协议**（`src/shared/role-pack-registry.ts`）：
  - 定义 `RemoteRolePackItem`（`id`、`kind: 'role' | 'universe'`、`name`、`summary`、`version`、`author`、`license`、`downloadUrl`、`sha256`、`sizeBytes`、`previewAvatarUrl?`、`tags?`、`minAppVersion?`）与 `RolePackRegistryIndex`（`schemaVersion: 1`、`updatedAt`、`packs: RemoteRolePackItem[]`）。
- **主进程安装引擎**（`electron/main/companion/identity/role-pack-registry.ts`，经 `companion-facade.ts` 暴露）：
  - `fetchRemoteRolePackIndex(registryUrl?)`：经 `restricted-fetch`（强制 `https:`、防 SSRF / 私有网段、15s 超时、JSON 体积上限 512KB）拉取并严格 Schema 校验清单；
  - `installRemoteRolePack(input: { downloadUrl: string; expectedSha256?: string })`：
    - 强制 `https:` 与安全下载上限（≤ 50MB），落盘临时文件；
    - 若提供 `expectedSha256` 则执行 `crypto.createHash('sha256')` 强比对，不一致立即删临时文件并中止；
    - 调用 Batch 4 的 `importRolePackFromZip` 执行 Zip-Slip / Zip-Bomb / Manifest 校验安装，并在 `finally` 清理临时文件。
- **IPC 四处同步**（`src/shared/types.ts`、`electron/preload/index.ts`、`electron/main/ipc/companion.ts`、`src/vite-env.d.ts`）：
  - 扩展 `companion:export-role-pack` 入参支持 `{ roleId?: string; scope?: 'role' | 'universe'; includeVisualOverrides?: boolean }`；
  - 新增 `companion:list-remote-role-packs` 与 `companion:install-remote-role-pack`（均过 `registerSecureIpcHandler` 来源校验）。
- **角色架前端**（`src/components/CharacterShelfPanel.tsx`）：
  - 导出按钮支持清晰弹窗选择「导出当前角色包 / 导出当前完整世界观」及勾选「包含我替换的头像与封面」，并明确提示“仅导出设定与外观，不含聊天记录、记忆与相处默契”；
  - 新增「发现 / 从链接安装」弹窗：拉取官方清单（暂无上架包时展示诚实空态 + 制作说明），同时支持粘贴 HTTPS `.zip` 资源包直链一键校验安装。
- **打包脚手架**（`scripts/pack-role-pack.mjs`）：
  - 支持 `node scripts/pack-role-pack.mjs --universe <dir>` 或 `--role <dir>` 输出标准 `.zip` 并打印 `sha256`、`sizeBytes` 与可直接粘入远程清单的 JSON 片段。

---

## 5. 影响范围与文件归属

- **主进程（核心与门面）**：
  - `electron/main/companion/life/nightly-reflection.ts`
  - `electron/main/companion/application/companion-followups.ts`
  - `electron/main/companion/application/companion-facade.ts`
  - `electron/main/companion/growth/reflection-service.ts`
  - `electron/main/companion/growth/familiarity-mix.ts`
  - `electron/main/companion/growth/relationship-stage.ts`
  - `electron/main/companion/identity/loader.ts`
  - `electron/main/companion/identity/role-pack-archive.ts`
  - `electron/main/companion/identity/role-pack-registry.ts`（新增）
  - `electron/main/prompts/companion-behaviors.ts`、`registered-request.ts`、`registry.ts`
  - `electron/main/ipc/companion.ts`
- **共享与 Preload**：
  - `src/shared/types.ts`、`src/shared/role-pack-registry.ts`（新增）
  - `electron/preload/index.ts`、`src/vite-env.d.ts`
- **前端与 Playground**：
  - `src/components/settings/CompanionSettingsContent.tsx`、`src/components/SettingsPanel.tsx`
  - `src/components/world/WorldKeepsakesPanel.tsx`
  - `src/components/CharacterShelfPanel.tsx`
  - `src/components/playground/` 对应设置与礼物柜样张
- **脚本与文档**：
  - `scripts/pack-role-pack.mjs`（新增）
  - `docs/requirements/README.md`、`docs/modules/companion.md`、`docs/architecture.md`、`docs/progress.md`、`docs/changelog.md`、`docs/quality.md`
- **测试**：
  - 扩展/新增：`__tests__/unit/nightly-reflection.test.ts`、`__tests__/unit/reflection-service.test.ts`、`__tests__/unit/relationship-stage.test.ts`、`__tests__/unit/familiarity-mix.test.ts`、`__tests__/unit/role-pack-archive.test.ts`、`__tests__/unit/role-pack-registry.test.ts`（新增）

---

## 6. 验收标准

1. **单向因果链无污染**：深夜反思落库日记后不再向 `memories(feedback)` 写入任何记录（含 LLM 失败兜底路径）；历史遗留 `nightlyMemory` Outbox 消息可幂等静默消化不报错；`persona-reflection` 接收近期 `episode` 并在提示词中锁定增量维护原则。
2. **双栖关系演进准确**：高密度并肩干活场景达到门闸后可正常进入 `rapport` 且 Prompt 指导明确呈现战友拍档口吻不油腻；轻松日常聊天不再大面积漏入 `neutral`；召唤会话仍强制 `stranger`。
3. **成长可见且可后悔**：正式「设置 → 伙伴与相处」可查看当前默契正文、微调保存、查看版本列表一键回滚、手动触发整理；人物世界礼物柜静默展示已达成「相处节点」，无任何数值条或未达成剧透。
4. **资源包零串戏与主配角分流**：用户宇宙内 `canBeProtagonist: false` 配角绝不出现在主角切换列表；导出完整世界观 `.zip` 再导入后完整还原主角、配角、`relations.json` 与视觉资产；独立单角色 `.zip` 导入自动生成独立小宇宙，不混入 `default` 宇宙；分享包中 0 隐私泄漏。
5. **远程安装安全闭环**：`fetchRemoteRolePackIndex` 与 `installRemoteRolePack` 拦截非 HTTPS / 私网 SSRF / SHA-256 不匹配 / Zip-Slip / Zip-Bomb 攻击；`scripts/pack-role-pack.mjs` 可一键打包并产出准确 SHA-256 清单片段。
6. **全量门禁全绿**：`npm run typecheck`、关联及全量 `npm test`、`npm run arch:check`、`npm run assets:check`、`npm run audit:fuzz`、`npm run docs:validate`、`npm run build` 全部通过。

