import { describe, expect, it } from 'vitest'
import { composeFeaturePrompt, LIVING_VOICE_BASELINE_PROMPT } from '../../electron/main/prompts/composition'
import { buildMomentCommentPrompt, MOMENT_COMMENT_POLICY } from '../../electron/main/prompts/moment-comment'
import { compileMainChatPrompt } from '../../electron/main/prompts/compiler'
import { loadRolePack } from '../../electron/main/companion/identity/loader'

describe('living voice anti-AI-slop baseline & cast voices', () => {
  it('injects LIVING_VOICE_BASELINE_PROMPT into main chat and voice-bearing features, but skips non-voice extraction', () => {
    const main = compileMainChatPrompt({
      character: { id: 'zoro', name: '索隆', description: '剑士', protected: '你是索隆', growth: '' },
      platform: { toolNames: ['file_read'] },
      behavior: { key: 'main-chat', purpose: '回应用户' },
      currentDate: '2026-12-13',
    }).text
    expect(main).toContain(LIVING_VOICE_BASELINE_PROMPT)

    const comment = buildMomentCommentPrompt({
      posterName: '路飞',
      postText: '今晚甲板烤肉太香了',
      commenterName: '索隆',
      commenterBrief: '剑士',
      commenterVoice: '极简、硬气',
    })
    expect(comment).toContain(LIVING_VOICE_BASELINE_PROMPT)
    expect(comment).toContain('极简、硬气')
    expect(MOMENT_COMMENT_POLICY.maxCharacters).toBe(45)

    const extraction = composeFeaturePrompt('profileExtraction', {
      platformRules: '只提炼事实',
      featureRules: '输出 JSON',
      characterAdapter: '默认',
      runtimeData: { turns: [] },
      outputRules: 'JSON',
    })
    expect(extraction).not.toContain(LIVING_VOICE_BASELINE_PROMPT)
  })

  it('loads authentic voice.md for all 9 Straw Hat cast roles', () => {
    for (const roleId of ['zoro', 'nami', 'sanji', 'usopp', 'chopper', 'robin', 'franky', 'brook', 'jinbe']) {
      const pack = loadRolePack(roleId, 'default')
      expect(pack.voice?.trim().length ?? 0).toBeGreaterThan(20)
    }
  })
})
