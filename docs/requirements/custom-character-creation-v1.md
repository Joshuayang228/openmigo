# 施工合同：用户自定义人物全量共创与冷启双入口 v1

> 状态：已完成施工快照（冻结）
> 生命周期：已完成施工快照（冻结）
> 日期：2026-12-13
> 统一称呼：施工合同

## 1. 需求背景（Why）

此前 OpenMigo 虽具备 `character-system-builder` 内置 Skill 与 `companion_character_draft` 工具，但存在四处直接阻碍普通用户「5 分钟捏出自己喜欢的专属伙伴并立刻开聊」的工程断点：
1. `draft-store.ts#publishCharacterDraft` 仅输出 6 个最小文本文件，缺失 `voice.md`、`profile.json`、`scenes/{interact,execute,display}.md`、`behaviors/{day-script,moment-polish,reflection,catchup}.md`、`world.default.json`、`life-presets.json`、配角与头像绑定，导致发布后的自定义角色人物世界 8 个 Tab 几乎空白；
2. `life-presets.ts` 仅读取内置打包目录，未读取 `userData/universes/`，导致用户态角色的 `life-presets.json` 无法生效；
3. 冷启快速开始卡尚无「直接开始定制我的专属伙伴」入口；
4. 缺少系统性的《人物设计方法论》沉淀，容易导致后续出新角色或修改 Skill 时遗漏平台既有能力槽位。

## 2. 功能目标（What）

1. 沉淀 [`methodology/character-design-methodology.md`](../../methodology/character-design-methodology.md) 并同步至官网方法论站；
2. 修复 `electron/main/companion/identity/life-presets.ts` 支持优先读取 `userData/universes/<universeId>/roles/<roleId>/life-presets.json`；
3. 升级 `draft-store.ts` 与 `companion-character-draft.ts`，支持按 L1 + L2 + 可选配角 + 已生成头像完整编译并原子发布到 `userData/universes/`；
4. 重写 `electron/skills-builtin/character-system-builder/SKILL.md` 为 3 轮导演式共创 SOP；
5. 在冷启快速开始卡 `ModelQuickStartCard.tsx` 底部提供双入口：**「测试并开始聊天（默认伙伴）」** 与 **「测试并定制我的专属伙伴」**。

## 3. 技术方案（How）

- **用户态预设加载（`life-presets.ts`）**：`readRawPresets` 在回退内置路径前先检查 `path.join(getUserUniversesRoot(), universeId, 'roles', roleId, 'life-presets.json')`，并提供 `invalidateRoleLifePresetsCache(roleId?, universeId?)` 供发布后清缓存。
- **全量草稿分区与编译（`draft-store.ts` + `companion-character-draft.ts`）**：
  - 扩展 `CharacterDraftSection` 支持 `voice`、`profileJson`、`worldDefaultsJson`、`lifePresetsJson`、`scenesJson`、`behaviorsJson`、`castJson`、`avatarImageId`、`themeColor`、`asideStyle`；
  - `publishCharacterDraft` 安全解析可选 JSON 分区（格式不合法时忽略或友好降级，绝不崩溃），原子写出完整目录结构，并将有效 `avatarImageId` 从受控 `companion-media/images` 复制为 `visual/avatar-v1.png`；若提供 `castJson` 则一并写出轻量配角目录与 `relations.json` 关系边。
- **冷启双入口（`ModelQuickStartCard.tsx` → `ModelRoutingSettings.tsx` → `SettingsPanel.tsx` → `App.tsx`）**：提交载荷增加 `nextIntent: 'chat' | 'create-character'`；选后者时测试通过并落盘后直接触发 `onCreateCharacter()` 拉起人物共创对话。

## 4. 边界与不碰范围

- 不修改内置只读角色包（`electron/main/companion/universes/default/`）；
- 不改变 SQLite 表结构，不引入新第三方依赖；
- 本轮不升版本号、不触发安装包打包。

## 5. 实施步骤

1. 撰写 `methodology/character-design-methodology.md` 并同步官网方法论站；
2. 修复 `life-presets.ts` 用户态目录读取与缓存清理；
3. 升级 `draft-store.ts`、`companion-character-draft.ts` 与 `character-system-builder/SKILL.md`；
4. 为 `ModelQuickStartCard.tsx` 增加「测试并定制我的专属伙伴」双入口；
5. 补齐 `draft-store` 全量发布与 `life-presets` 用户态读取单元测试，跑通全量验证门禁。

## 6. 验收标准

- [ ] `methodology/character-design-methodology.md` 已落盘、通过 `docs:check` 并同步至 `AIthoughts.cn`；
- [ ] `loadRoleLifePresets` 能正确读取 `userData/universes/<uId>/roles/<rId>/life-presets.json`；
- [ ] `publishCharacterDraft` 能完整写出 `voice.md`、`profile.json`、`world.default.json`、`life-presets.json`、`scenes/*`、`behaviors/*`、可选配角与 `relations.json`；
- [ ] 冷启快速开始卡底部提供「测试并开始聊天」与「测试并定制我的专属伙伴」双按钮；
- [ ] `npm run typecheck`、`npm run audit:all`、`npm run assets:check`、`npm run docs:check` 及新增单测全部通过。
