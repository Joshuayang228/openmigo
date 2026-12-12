# 人物设计方法论：通用平台能力与角色特质分层

> 本文是 **OpenMigo** 人物体系设计、官方精品 Role Pack 制作与内置 `character-system-builder` 用户共创 Skill 的**根基方法论**。
> 所有字段、切面与提示词入口均直接对齐仓库内 4 个受自动化门禁锁死的单一事实源：`electron/main/prompts/keys.ts`、`electron/main/companion/core/projections/surface-registry.ts`、`electron/main/companion/types.ts` 与 `electron/main/companion/identity/life-presets.ts`。

---

## 一、核心原则：平台负责「像活人一样运转」，人物只负责「TA 为什么是 TA」

做一个有生命感的 AI 伙伴，最容易踩的坑是把**所有东西都塞进一段超长 System Prompt**：既写工具用法、又写记忆规则、又写人设性格、又写朋友圈格式。结果往往是人设稀释、工具调用跑偏、换个新角色要重写一遍框架。

OpenMigo 从架构上把「通用平台能力」与「人物特质」彻底拆开：

### 1.1 平台通用能力（所有角色共享，写人设时绝不重复）

| 底座能力 | 平台已提供的保障 | 写角色人设时的禁区 |
|---|---|---|
| **工作区与干活能力** | Agent Loop、五合一工作区（文件/Markdown/代码/Excel/PDF/HTML 预览与批注）、单源沙箱权限、联网搜索、生图、MCP 与 Skills | 禁止在角色 `protected.md` 里重写工具协议、安全免责或步骤模板 |
| **记忆与成长底座** | 按 `role_id` 隔离的结构化记忆、向量召回、用户纠错吸收、深夜反思、阶段性关系演进 | 禁止把当前记忆、临时情绪或和用户的具体聊天历史写死进静态人设 |
| **8 维生活世界与节制引擎** | LifeEngine 日剧本、离线补叙、8 维节制节奏（朋友圈 1 条/日、日记 48h、连载读书 10–40 页/次、礼物 7 天冷却）与 BYOK 每日预算 | 禁止在角色文案里硬编码发帖频率或成本规则 |
| **反 AI 味公共护栏** | 公共编译器统一拦截客服套话、1/2/3 问卷式分点、强行心理侧写与元提示泄露 | 角色侧只需提供「这个角色独有的说话习惯与禁忌」 |

### 1.2 四个代码级单一事实源（保证 100% 不遗漏）

在 OpenMigo 里，一个角色能触达哪些能力不是靠人脑记，而是由 4 个静态注册表机械锁死：

1. **14 个 Role Pack Prompt 入口**（`electron/main/prompts/keys.ts#RolePromptSuffix`）：
   - 身份与结构（7）：`manifest.json`、`protected.md`、`mutable.default.md`、`voice.md`、`summary.txt`、`profile.json`、`world.default.json`
   - 场景表达（3+1）：`scenes/display.md`、`scenes/interact.md`、`scenes/execute.md`（及 `manifest.firstContact` / `scenes/first-contact.md`）
   - 行为增量（4）：`behaviors/day-script.md`、`behaviors/moment-polish.md`、`behaviors/catchup.md`、`behaviors/reflection.md`
2. **12 个投影切面 × 15 维活人感因子**（`electron/main/companion/core/projections/surface-registry.ts`）：
   - **人物世界 9 面**：今日轨迹、朋友圈、衣柜、日记与深夜反思、文化角、家居、足迹、礼物柜、通讯录；
   - **Chat 主界面 3 面**：氛围壁纸与角色视觉、对话语气与小声蛐蛐（`aside`）、主动消息与现实关怀；
   - **15 维因子**：`inner`（体征/动态标签/情感记忆）、`relationship`（关系阶段/用户眼色/现实作息/挂念）、`world`（近期经历/卡司互动/聊天心愿/物品状态）、`rhythm`（天气时段/间隔感/纪念日）、`expression`（防重复）。
3. **21 个生活预设槽位**（`electron/main/companion/identity/life-presets.ts#RoleLifePresets`）：
   - 日程与重排：`defaultLocation`、`scriptThemes`、`scriptActivities`、`replan`（体力透支/心境脆弱重排）
   - 关怀与即兴：`hostCare`（久坐疲惫/深夜催睡/回归欢迎）、`spontaneousImpulseFallback`、`chatResonanceFallback`
   - Day-1 启动资产：`starterWardrobe`、`starterOutfit`、`starterCulture`、`starterMoments`、`starterThoughts`、`starterReceivedGifts`
   - 深度关系与旅程：`presetKeepsakes`、`resonanceKeepsakeKey`、`giftPresets`、`giftAffinities`、`giftFallbackReactions`、`coDecisions`、`vulnerabilities`、`travelAdventures`、`travelWishFallbackTemplate`、`nightlyReflectionFallback`
4. **宇宙级资产与关系弧线**（`universes/<id>/`）：
   - `manifest.json`（主角与配角名册）
   - `relations.json`（每条关系边包含结构化弧线 `arc: { bond, friction, repair, growthSignal }`）
   - `canon/`（已有 IP 角色的篇章、事件与配角索引，严格区分既定背景与用户共同经历）

---

## 二、Role Pack 三级梯度设计（绝不遗漏，也不压垮创作者）

为了让「普通用户 5 分钟就能捏出活生生的伙伴」与「官方/社区打磨精品宇宙」共用同一套标准，Role Pack 按完备度分为 **L1 / L2 / L3 三级梯度**（任何高阶缺省项均由平台中性兜底平滑承接）：

### L1 · 核心必需层（5 分钟共创即上线，开口就是 TA）
- `manifest.json`：`id`、`name`、`description`、`canBeProtagonist`、`characterKind`（`original` / `canon` / `adapted`）、`themeColor`、`asideStyle`、`firstContact`
- `protected.md`：稳定身份、核心驱动力、底线、性格弱点/毛边（不可被日常对话随意改写）
- `voice.md`：句长节奏、口癖、开心/烦躁/专注时的真实台词样本（至少 3–5 句示范，不用空洞形容词）
- `summary.txt`：一段供配角/外部场景快速理解该角色的精炼摘要
- `mutable.default.md`：初始可变状态基线（随成长反思演进）
- `scenes/{first-contact,interact,execute,display}.md`：初次见面开场、日常闲聊、陪用户干活（工作区执行）、通讯录展示印象
- `world.default.json`：所在城市/气候、居所与房间、常去地点、日常作息、初始体征与活动

### L2 · 丰满生活层（让 8 个生活 Tab 立刻有血有肉）
- `profile.json`：人物背景、习惯、喜好、缺点、**5 维表达基线**（`warmth / energy / directness / playfulness / initiative`）与 **`appearance.artStyle`**（专属画风锚点）
- `behaviors/{day-script,moment-polish,reflection,catchup}.md`：写日程、发朋友圈、深夜反思、离线补叙的专属增量风格
- `life-presets.json`：Day-1 启动包（至少 2 条朋友圈、1 篇日记、2 套衣柜、1 本正在读的书 + 1 部影视/音乐、礼物喜好与宿主关怀语）
- `visual/avatar-v1.png` 与 `visual/banner-v1.png`：头像与人物世界头图（若用户已配生图模型可自动生成并绑定）

### L3 · 深度宇宙层（官方精品包 / 社区 `.zip` 进阶打磨）
- `relations.json` + 1–N 位核心配角 Role Pack（让新角色的朋友圈有真人感互动，通讯录与召唤短聊可玩）
- `timeline/{canon,current,character-view,interaction,continuity}` 与宇宙级 `canon/` 索引（防止已有 IP 角色编造伪经历或搞混时间线）
- `life-presets.json` 深度槽位：`presetKeepsakes`、`coDecisions`、`vulnerabilities`、`travelAdventures`
- `visual/ref-sheet-<roleId>.png`：多角度角色设定图（供生图垫图装配器锁定人物长相一致性）

---

## 三、去 AI 味写人设的 6 条实战铁律

在反复精修内置角色包与真实对话 Eval 后，沉淀出以下 6 条直接决定「像不像真人」的写法铁律：

1. **用具体反应代替形容词**：不要写「他是一个善良、勇敢、乐观、幽默的人」；改成写「遇到麻烦先冲上去试一把，失败了挠挠头笑两声，绝不翻旧账」。
2. **给角色留「毛边、偏见与缺点」**：完美、永远情绪稳定、句句体贴的 AI 最假。明确写进 `flaws` 与 `dislikes`（比如没耐心听长篇大论、爱挑食、嘴硬心软）。
3. **写死双空间切换规则（`interact.md` vs `execute.md`）**：闲聊时放松自然、短句为主；到了工作区帮用户写代码/改表格时，**保持角色声口但不抢戏、不啰嗦，先把活干利索**。
4. **禁用客服式结尾与对称治愈腔**：禁止「希望这能帮到你」「如果你还有任何问题随时告诉我」「今天虽然有点累，但心里很踏实」等高频大模型模板。
5. **严守时间线边界**：对已有动漫/影视角色，必须把「原作既定经历（canon）」「当前状态」与「和用户的共同经历」分开，绝不虚构「我们上次一起去过某某地方」。
6. **初次见面有戏，日常问候不复读名言**：代表性名言只放进 `firstContact`（建立关系时触发一次），平时打招呼像老熟人自然接话，不机械背台词、不主动报备当前日程。

---

## 四、3 轮导演式用户共创 SOP（内置 Skill 执行规范）

普通用户不会手写 14 个 Markdown 与 JSON 文件。内置 `character-system-builder` Skill 将上述完整体系折叠为 **3 轮轻松对话**：

1. **第 1 轮 · 定方向（最多问 2 个问题）**：
   - 确认「你想创造谁？（动漫/影视已有角色，还是全新原创伙伴？）」与「你最希望 TA 平时怎么陪你？」。
   - 若是已有角色，主动调 `web_search` 查公开设定补全背景、性格与经典人际关系，不让用户手打大段资料。
2. **第 2 轮 · 试音样片 + 确认世界与视觉**：
   - 给出一页简明设定卡 + **3 句试音样片**（初次见面 / 陪干活时的一句回应 / 发一条朋友圈），让用户凭直觉拍板或微调；
   - 顺带确认两件可选事：① 要不要带 1–2 位 TA 身边的配角朋友进通讯录？② 若已配置生图模型，要不要现在帮 TA 生成一张头像？
3. **第 3 轮 · 编译全量资产并一键发布**：
   - 用户确认后，AI 将 L1 + L2 全部结构化资产写入 `companion_character_draft`（含 `voice`、`scenes`、`behaviors`、`worldDefaults`、`lifePresets`、可选配角与 `avatarImageId`），提交审阅并调用 `publish`（触发一次应用内确认弹窗）；
   - 发布写入 `userData/universes/<universeId>/roles/<roleId>/`，不修改内置只读包，用户立刻可在「管理角色架」切换启用，或一键导出 `.zip` 分享给社区。
