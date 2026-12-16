/**
 * 2026-12-17 Companion 伙伴引擎与备份完整性全面审计回归测试。
 */
import os from 'node:os'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (v: string) => Buffer.from(v),
    decryptString: (v: Buffer) => v.toString(),
  },
}))

import { didDeliverUserFacingAction } from '../../electron/main/companion/application/proactive-budget'
import { isValidCompanionBackupSnapshot } from '../../electron/main/storage/companion-backup'
import { readManagedCompanionImageDataUrl, saveManagedCompanionImageBytes } from '../../electron/main/companion/adapters/starter-visual-media'

describe('Companion engine & backup audit regressions (2026-12-17)', () => {
  it('didDeliverUserFacingAction recognizes pending CompanionCoDecisionRecord', () => {
    expect(didDeliverUserFacingAction({
      id: 'dec-1',
      roleId: 'luffy',
      title: '今天去哪',
      dilemma: '两个地方都想去',
      options: [{ id: 'a', label: 'A', desc: 'desc' }],
      status: 'pending',
      createdAt: Date.now(),
    })).toBe(true)

    expect(didDeliverUserFacingAction(null)).toBe(false)
    expect(didDeliverUserFacingAction({ status: 'resolved', dilemma: 'x', options: [] })).toBe(false)
  })

  it('isValidCompanionBackupSnapshot accepts legacy data:image keepsake URLs and coDecisions records', () => {
    const bigDataUrl = `data:image/png;base64,${'A'.repeat(4000)}`
    expect(isValidCompanionBackupSnapshot({
      keepsakes: [{
        id: 'ks-1',
        roleId: 'luffy',
        name: '草帽徽章',
        description: '纪念品',
        lore: '故事',
        giftMessage: '送给你',
        giftReason: '羁绊',
        iconName: 'gift',
        imageUrl: bigDataUrl,
        acquiredAt: 1700000000000,
      }],
      coDecisions: [{
        id: 'dec-1',
        roleId: 'luffy',
        title: '路线选择',
        dilemma: '左还是右',
        optionsJson: '[{"id":"a","label":"左","desc":"d"}]',
        status: 'pending',
        selectedOptionId: null,
        selectedOptionLabel: null,
        companionReaction: null,
        createdAt: 1700000000000,
        resolvedAt: null,
        absorbedInScript: 0,
      }],
    })).toBe(true)

    expect(isValidCompanionBackupSnapshot({
      coDecisions: [{ id: '', roleId: 'luffy' } as never],
    })).toBe(false)
  })

  it('saveManagedCompanionImageBytes and readManagedCompanionImageDataUrl round-trip PNG safely', () => {
    const fakePng = Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      Buffer.alloc(24, 1),
    ])
    const ref = saveManagedCompanionImageBytes(fakePng, 64, 64)
    expect(ref.id).toMatch(/^[a-f0-9]{64}$/)
    const dataUrl = readManagedCompanionImageDataUrl(ref.id)
    expect(dataUrl).toBe(`data:image/png;base64,${fakePng.toString('base64')}`)
    expect(readManagedCompanionImageDataUrl('../etc/passwd')).toBeNull()
  })
})
