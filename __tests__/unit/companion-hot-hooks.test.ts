import { describe, it, expect } from 'vitest'
import {
  buildCompanionHotHooks,
  HOT_HOOK_DEFAULT_WINDOW_MS,
  HOT_HOOK_EXTENDED_WINDOW_MS,
  HOT_HOOK_MAX_TOTAL_CHARS,
} from '../../electron/main/companion/life/hot-hooks'

describe('companion-hot-hooks (Ring 1 统一热钩子)', () => {
  const now = Date.UTC(2026, 11, 15, 14, 0, 0)

  it('统一纳入衣柜/朋友圈/日记/礼物/文化角/家居足迹，并严格控制在预算内', () => {
    const out = buildCompanionHotHooks({
      now,
      currentOutfit: '红色背心 + 蓝色短裤 + 草帽',
      candidates: [
        { slice: 'moment', label: '朋友圈', snippet: '甲板烤肉太香了（2条留言）', timestamp: now - 2 * 3600_000 },
        { slice: 'journal', label: '日记', snippet: '昨晚想起了出发那天', timestamp: now - 10 * 3600_000 },
        { slice: 'gift', label: '礼物', snippet: '收到红围巾', timestamp: now - 4 * 24 * 3600_000, extendedWindow: true },
        { slice: 'culture', label: '在读', snippet: '伟大航路航海志', timestamp: now - 5 * 24 * 3600_000, extendedWindow: true },
        { slice: 'asset', label: '新添物件', snippet: '船头木雕摆件', timestamp: now - 30 * 3600_000 },
      ],
    })
    expect(out).toBeDefined()
    expect(out!).toContain('当前穿着：红色背心 + 蓝色短裤 + 草帽')
    expect(out!).toContain('朋友圈（刚才）：甲板烤肉太香了')
    expect(out!).toContain('日记（今天）：昨晚想起了出发那天')
    expect(out!).toContain('礼物（4天前）：收到红围巾')
    expect(out!).toContain('在读（5天前）：伟大航路航海志')
    expect(out!).toContain('新添物件（昨天）：船头木雕摆件')
    expect(out!.length).toBeLessThanOrEqual(HOT_HOOK_MAX_TOTAL_CHARS)
  })

  it('超出时效窗口的旧记录自动沉降，不再进入热钩子', () => {
    const out = buildCompanionHotHooks({
      now,
      candidates: [
        { slice: 'moment', label: '朋友圈', snippet: '四天前的旧动态', timestamp: now - HOT_HOOK_DEFAULT_WINDOW_MS - 1000 },
        { slice: 'journal', label: '日记', snippet: '四天前的旧日记', timestamp: now - HOT_HOOK_DEFAULT_WINDOW_MS - 5000 },
        { slice: 'gift', label: '礼物', snippet: '十天前的旧礼物', timestamp: now - HOT_HOOK_EXTENDED_WINDOW_MS - 1000, extendedWindow: true },
      ],
    })
    expect(out).toBeUndefined()
  })

  it('同一切面有多条候选时仅保留最新 1 条，保证多维生活均衡', () => {
    const out = buildCompanionHotHooks({
      now,
      candidates: [
        { slice: 'journal', label: '日记', snippet: '旧日记标题', timestamp: now - 20 * 3600_000 },
        { slice: 'journal', label: '日记', snippet: '最新日记标题', timestamp: now - 1 * 3600_000 },
      ],
    })
    expect(out).toContain('最新日记标题')
    expect(out).not.toContain('旧日记标题')
  })
})
