/**
 * 伙伴行为的唯一 Prompt 正文来源。
 * 背景：服务内追加正文会绕开语义模块，也让 Debug 只能展示手写摘要。
 * 设计意图：领域服务只采集事实和校验结果，这里负责正文编译，注册表调用同一纯函数生成模板。
 * 关键约束：不得 import LLM 或持久化服务；输出协议最后注入，角色增量不能覆盖它。
 */
import { characterDefinitionFromRolePack, compileCompanionBehaviorPrompt } from './compiler'
import { PROMPT_BEHAVIOR_IDS } from './keys'
import { MOMENT_TEXT_MAX, SUMMARY_MAX_CHARS, SLOT_COUNT_MIN, SLOT_COUNT_MAX, TEXT_MAX } from './behavior-limits'
import { MUTABLE_MAX_CHARS } from '../companion/growth/mutable-validate'
import { composeFeaturePrompt } from './composition'

const BEHAVIOR_FEATURE_RULES: Record<'momentPolish' | 'dayScript' | 'catchup' | 'reflection', string> = {
  momentPolish: '基于下面给出的真实活动事实，写一句角色随手发的朋友圈动态。',
  dayScript: '基于角色生活世界与近期自循环线索，围绕 1 条核心主线编排今日 3–4 个自然阶段并按需投影生活沉淀。',
  catchup: '把暂停期间到最近几天的生活衔接成一段简短概况。',
  reflection: '结合近期对话和反馈，判断是否需要小幅微调默认表达习惯。',
}

function layeredBehaviorFacts(key: 'momentPolish' | 'dayScript' | 'catchup' | 'reflection', facts: string, characterAdapter: string, outputRules: string): string {
  return composeFeaturePrompt(key, {
    platformRules: '只使用已确认事实，不编造额外行程或身份，严格按输出格式返回。',
    featureRules: BEHAVIOR_FEATURE_RULES[key],
    characterAdapter,
    runtimeData: { facts },
    outputRules,
  })
}

const templateCharacter = {
  id: '{{roleId}}', name: '{{roleName}}', description: '{{description}}',
  protected: '{{protected}}', growth: '{{growth}}', voice: '{{voice}}',
  profile: '{{profile}}', worldDefault: '{{worldDefaults}}',
}

export function buildPolishPrompt(input: {
  roleName: string
  activity: string
  mood: string
  location: string
  outfit?: string
  book?: string
  ruleText: string
  voiceHint: string
  lifeContext?: string
  character?: ReturnType<typeof characterDefinitionFromRolePack>
  behaviorPrompt?: string
}): string {
  return compileCompanionBehaviorPrompt({
    character: input.character ?? { id: 'behavior-role', name: input.roleName, description: '', protected: '', growth: '', voice: input.voiceHint },
    behavior: { key: PROMPT_BEHAVIOR_IDS.momentPolish, purpose: '一句短动态', characterSupplement: input.behaviorPrompt },
    facts: layeredBehaviorFacts('momentPolish', `角色：${input.roleName}
事实（不得增删行程）：
- 活动：${input.activity}
- 心情：${input.mood || '（无）'}
- 地点：${input.location || '（无）'}
- 着装：${input.outfit || '（无）'}
- 在读：${input.book || '（无）'}
规则底稿：${input.ruleText}${input.lifeContext?.trim() ? `\n\n近期生活与关系上下文（只作语气与避重参考，不得编造新行程）：\n${input.lifeContext.trim()}` : ''}`,
      `人物语气（勿写成对白）：${input.voiceHint || '（无）'}\n功能适配：${input.behaviorPrompt || '（无）'}`,
      `只输出一句中文动态，不要 JSON；总长不超过 ${MOMENT_TEXT_MAX} 字。`,
    ),
    output: { format: `硬性要求：
1. 只输出一句中文动态，不要 JSON、不要引号包裹、不要话题标签堆砌
2. 总长不超过 ${MOMENT_TEXT_MAX} 字；必须能看出上述活动或地点
3. 禁止发明新地点、新约会、新人物；禁止「正在打字」类元叙述
4. 像真人随手发的朋友圈，大白话、有细节；禁止鸡汤、播音腔、AI 总结味或连串感叹号` },
  })
}

export function buildCatchupLlmPrompt(input: {
  roleName: string
  roleId: string
  from: string
  gapEnd: string
  until: string
  gapDays: number | string
  home: string
  voiceHint: string
  lifeContext?: string
  character?: ReturnType<typeof characterDefinitionFromRolePack>
  behaviorPrompt?: string
}): string {
  return compileCompanionBehaviorPrompt({
    character: input.character ?? { id: input.roleId, name: input.roleName, description: '', protected: '', growth: '', voice: input.voiceHint },
    behavior: { key: PROMPT_BEHAVIOR_IDS.catchup, purpose: '期间生活概况', characterSupplement: input.behaviorPrompt },
    facts: layeredBehaviorFacts('catchup', `事实锚点（不得编造具体行程细节）：
- 暂停起：${input.from}
- 概况带过：${input.from}～${input.gapEnd}（约 ${input.gapDays} 个日历日，未逐日生成）
- 近窗已细补：${input.gapEnd}～${input.until}
- 居所参考：${input.home || '未设定'}`,
      `人物语气（勿写成对白）：${input.voiceHint || '（无）'}\n功能适配：${input.behaviorPrompt || '（无）'}`,
      `只输出一段中文概况；总长不超过 ${SUMMARY_MAX_CHARS} 字。`,
    ),
    output: { format: `硬性要求：
1. 只输出一段中文概况，不要 JSON、不要列表、不要标题
2. 总长不超过 ${SUMMARY_MAX_CHARS} 字；前一段用一两句粗略带过，重点落回最近几天接上的日常
3. 禁止伪造「此刻正在发生」的具体约会/对话；不要写精确钟点行程
4. 不要把人物设定照搬成自我介绍，也不要发明新身份
5. 像熟人久违碰面随口聊近况，用大白话；禁止“充实而平静”“收获满满”类播音总结腔与抒情鸡汤` },
  })
}

export function buildLlmPrompt(input: {
  roleName: string
  roleId: string
  date: string
  voiceHint: string
  characterHint: string
  lifeContext?: string
  character?: ReturnType<typeof characterDefinitionFromRolePack>
  behaviorPrompt?: string
}): string {
  return compileCompanionBehaviorPrompt({
    character: input.character ?? { id: input.roleId, name: input.roleName, description: '', protected: '', growth: '', voice: input.voiceHint },
    behavior: { key: PROMPT_BEHAVIOR_IDS.dayScript, purpose: '一日生活剧本', characterSupplement: input.behaviorPrompt },
    facts: layeredBehaviorFacts('dayScript', `日期：${input.date}
人物与默认世界参考（只用于保持生活连续性，不要逐条复述）：
${input.characterHint || '（无）'}${input.lifeContext?.trim() ? `\n\n近期生活与自循环沉淀线索（自然衔接前几天的事与各切面更新间隔，勿机械复述）：\n${input.lifeContext.trim()}` : ''}`,
      `人物语气（只影响活动气质，勿写成对白）：${input.voiceHint || '（无）'}\n功能适配：${input.behaviorPrompt || '（无）'}`,
      `只输出符合 schema 的 JSON 日程；slots ${SLOT_COUNT_MIN}～${SLOT_COUNT_MAX} 条（推荐 3～4 条主线阶段）。`,
    ),
    output: { format: `要求：
1. 【单主线聚焦】整天只围绕 1 条核心主线展开（theme 写简短主题，可选 storyline 写一句话起因/目标），用 3～4 个自然演进的阶段（起 → 承 → 收）把这件事讲出细节与画面感；不要写成“起床→早饭→午饭→睡午觉→晚饭”的零散流水账。允许偶尔是犯懒或平淡主题（如雨天窝屋里翻旧书）。
2. 【尊重角色作息】slots ${SLOT_COUNT_MIN}～${SLOT_COUNT_MAX} 条，按时间升序；hour 0-23，minute 0 或 30。时段完全跟随角色自己的作息（早起型可集中在清晨到午后；夜猫子型可以白天睡大觉、傍晚到深夜/凌晨干活，不必硬凑早 8 点到晚 9 点）。
3. 【朋友圈与配图意愿】type 只能是 "moment"（适合分享到朋友圈）或 "activity"（推进主线）；整天安排 1～2 条 moment。moment 可附带 "wantPhoto": true|false——有画面感、场景感或新发现时设为 true（尽量带图），随口吐槽/纯心情可设为 false。
4. 【主线驱动世界投影】参考上下文里“各切面距上次更新天数”，若今天主线自然产生了生活沉淀，可在对应阶段附带 "projections": [{"kind":"footprint"|"home"|"wardrobe"|"culture"|"gift","name":"短名","summary":"一句话来历","subKind":"可选分类","fromCast":"赠礼配角名"}]：
   - 节奏参考：footprint（新足迹，约隔 2～3 天）；home（家居小物，约隔 4～6 天）；wardrobe（新衣物单品，约隔 4～6 天，subKind 可填 outerwear/top/bottom/shoes/accessory）；culture（书影音乐，约隔 1～2 天，subKind 可填 book/film/music/photo）；gift（同世界观伙伴顺手送礼，约隔 5～7 天，需填 fromCast）。
   - 整天所有 slot 的 projections 合计克制在 0～2 个，必须从今天主线自然长出来，严禁与最近已有名称重复，不要为了填满切面硬塞。
5. 【去 AI 味与长度】theme / storyline / activity / mood / location 各不超过 ${TEXT_MAX} 字。一律用大白话、具体动作和实景细节来写，严禁文艺散文腔、打卡口号与抒情套话（如“治愈”“邂逅”“慢下来”“小确幸”“微光”“一场关于…的旅程”）。
6. 只输出 JSON：{"theme":"...","storyline":"...","slots":[{"hour":10,"minute":0,"activity":"...","mood":"...","location":"...","type":"activity"},{"hour":15,"minute":30,"activity":"...","mood":"...","location":"...","type":"moment","wantPhoto":true,"projections":[{"kind":"footprint","name":"...","summary":"..."}]}]}` },
  })
}

export function buildReflectionPrompt(input: {
  roleName: string
  protectedSummary: string
  currentMutable: string
  recentUserMessages: string[]
  feedbackNotes: string[]
  /** M22-G4：Catch-up + 近 Moments 薄切片 */
  lifeSignals?: string
  character?: ReturnType<typeof characterDefinitionFromRolePack>
  behaviorPrompt?: string
}): string {
  const msgs = input.recentUserMessages.length
    ? input.recentUserMessages.map((m, i) => `${i + 1}. ${m}`).join('\n')
    : '（无）'
  const feedback = input.feedbackNotes.length
    ? input.feedbackNotes.map((f) => `- ${f}`).join('\n')
    : '（无）'
  const life = input.lifeSignals?.trim() || '（无）'

  return compileCompanionBehaviorPrompt({
    character: input.character ?? { id: 'behavior-role', name: input.roleName, description: '', protected: input.protectedSummary, growth: input.currentMutable },
    behavior: { key: PROMPT_BEHAVIOR_IDS.reflection, purpose: '审慎调整表达默认值', characterSupplement: input.behaviorPrompt },
    facts: layeredBehaviorFacts('reflection', `## PROTECTED（不可改写，仅作防漂移锚点）
${input.protectedSummary}

## 当前 MUTABLE（可微调的行为默认值）
${input.currentMutable || '（空，尚无个人化覆盖）'}

## 近 7 日用户消息摘要
${msgs}

## 用户对协作方式的反馈记忆
${feedback}

## 近况生活信号（薄切片；仅供推断相处节奏，勿把行程事实写入 MUTABLE）
${life}`,
      `稳定身份和当前成长边界：\n${input.protectedSummary}\n功能适配：${input.behaviorPrompt || '（无）'}`,
      `只输出 JSON：{"newMutable": string|null, "summary": "一句话说明"}。`,
    ),
    output: { format: `## 任务
判断是否需要微调 MUTABLE（语气、节奏、默认表达习惯等）。

硬性要求：
1. 不得违背 PROTECTED；不得发明新身份或改变核心价值观
2. 调整幅度要小；若当前已足够好，newMutable 必须为 null
3. 新 MUTABLE 上限 ${MUTABLE_MAX_CHARS} 字；写行为默认值，不要写具体事实流水账（事实属于记忆）
4. 生活信号里的地点/行程/穿着只作氛围参考，不得抄进 MUTABLE
5. 只输出 JSON：{"newMutable": string|null, "summary": "一句话说明"}` },
  })
}

/** 同一生产构造器展开参数占位符；不是另一份目录文案或一次真实请求快照。 */
export const COMPANION_BEHAVIOR_TEMPLATES = {
  [PROMPT_BEHAVIOR_IDS.momentPolish]: buildPolishPrompt({
    character: templateCharacter, behaviorPrompt: '{{behaviorSupplement}}', roleName: '{{roleName}}',
    activity: '{{activity}}', mood: '{{mood}}', location: '{{location}}',
    outfit: '{{outfit}}', book: '{{book}}', ruleText: '{{ruleText}}', voiceHint: '{{voiceHint}}',
  }),
  [PROMPT_BEHAVIOR_IDS.catchup]: buildCatchupLlmPrompt({
    character: templateCharacter, behaviorPrompt: '{{behaviorSupplement}}', roleName: '{{roleName}}', roleId: '{{roleId}}',
    from: '{{from}}', gapEnd: '{{gapEnd}}', until: '{{until}}', gapDays: '{{gapDays}}', home: '{{home}}', voiceHint: '{{voiceHint}}',
  }),
  [PROMPT_BEHAVIOR_IDS.dayScript]: buildLlmPrompt({
    character: templateCharacter, behaviorPrompt: '{{behaviorSupplement}}', roleName: '{{roleName}}', roleId: '{{roleId}}',
    date: '{{date}}', voiceHint: '{{voiceHint}}', characterHint: '{{characterHint}}',
  }),
  [PROMPT_BEHAVIOR_IDS.reflection]: buildReflectionPrompt({
    character: templateCharacter, behaviorPrompt: '{{behaviorSupplement}}', roleName: '{{roleName}}',
    protectedSummary: '{{protectedSummary}}', currentMutable: '{{currentMutable}}',
    recentUserMessages: ['{{recentUserMessages}}'], feedbackNotes: ['{{feedbackNotes}}'], lifeSignals: '{{lifeSignals}}',
  }),
} as const
