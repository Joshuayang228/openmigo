import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { resolveCharacterShelfLoadState, type ShelfUniverseOption } from '../../src/components/CharacterShelfPanel'
import { SelectField } from '../../src/components/foundation/SelectField'

describe('CharacterShelfPanel 冲突恢复与刷新失败状态保持', () => {
  it('跨世界冲突导致 getActive 拒绝时，保留世界观列表并要求用户显式选择恢复', () => {
    const universes: ShelfUniverseOption[] = [
      { id: 'default', title: '默认世界', version: 1, defaultProtagonistId: 'luffy', active: false },
      { id: 'other', title: '异界世界', version: 1, defaultProtagonistId: 'luffy', active: false },
    ]
    const outcome = resolveCharacterShelfLoadState({
      prosResult: { status: 'fulfilled', value: [] },
      activeResult: { status: 'rejected', reason: new Error('人物标识存在世界观冲突，请明确指定世界观。') },
      universesResult: { status: 'fulfilled', value: universes },
    })

    expect(outcome.needsUniverseSelection).toBe(true)
    expect(outcome.universes).toEqual(universes)
    expect(outcome.list).toEqual([])
    expect(outcome.activeId).toBe('')
    expect(outcome.error).toContain('世界观')

    // 确认无活跃世界时渲染空值占位项，避免原生 <select> 回落首项并吞掉选择首项的 change 事件
    const activeUniverseId = universes.find((item) => item.active)?.id || ''
    const html = renderToStaticMarkup(
      createElement(
        SelectField,
        { 'aria-label': '当前世界观', value: activeUniverseId, onChange: () => {} },
        !activeUniverseId ? createElement('option', { value: '', disabled: true }, '请选择世界观') : null,
        ...universes.map((item) => createElement('option', { key: item.id, value: item.id }, item.title)),
      ),
    )
    expect(html).toContain('<option value="" disabled="" selected="">请选择世界观</option>')
    expect(html).toContain('<option value="default">默认世界</option>')
    expect(html).toContain('<option value="other">异界世界</option>')
  })

  it('普通刷新失败（如 listProtagonists 抛错）时不清空已有角色列表与当前激活态', () => {
    const outcome = resolveCharacterShelfLoadState({
      prosResult: { status: 'rejected', reason: new Error('private-path') },
      activeResult: { status: 'fulfilled', value: { id: 'other' } },
      universesResult: { status: 'fulfilled', value: [] },
    })

    expect(outcome.needsUniverseSelection).toBe(false)
    expect(outcome.error).toBe('角色读取失败，请刷新重试。')
    // undefined 表示调用方必须保留已渲染的角色卡片与 aria-pressed 激活态
    expect(outcome.list).toBeUndefined()
    expect(outcome.activeId).toBeUndefined()
  })

  it('已存在活跃世界但单次读取失败时，同样不误判为世界冲突也不清空角色列表', () => {
    const universes: ShelfUniverseOption[] = [
      { id: 'default', title: '默认世界', version: 1, defaultProtagonistId: 'luffy', active: true },
    ]
    const outcome = resolveCharacterShelfLoadState({
      prosResult: { status: 'rejected', reason: new Error('temporary-io') },
      activeResult: { status: 'fulfilled', value: { id: 'luffy' } },
      universesResult: { status: 'fulfilled', value: universes },
    })

    expect(outcome.needsUniverseSelection).toBe(false)
    expect(outcome.universes).toEqual(universes)
    expect(outcome.list).toBeUndefined()
    expect(outcome.activeId).toBeUndefined()
    expect(outcome.error).toBe('角色读取失败，请刷新重试。')
  })

  it('显式切换恢复成功后返回完整角色列表、激活角色并清空错误', () => {
    const universes: ShelfUniverseOption[] = [
      { id: 'default', title: '默认世界', version: 1, defaultProtagonistId: 'luffy', active: true },
      { id: 'other', title: '异界世界', version: 1, defaultProtagonistId: 'luffy', active: false },
    ]
    const outcome = resolveCharacterShelfLoadState({
      prosResult: { status: 'fulfilled', value: [{ id: 'luffy', name: '路飞', description: '冒险伙伴' }] },
      activeResult: { status: 'fulfilled', value: { id: 'luffy', themeColor: '#e11d48' } },
      universesResult: { status: 'fulfilled', value: universes },
    })

    expect(outcome.needsUniverseSelection).toBe(false)
    expect(outcome.error).toBe('')
    expect(outcome.activeId).toBe('luffy')
    expect(outcome.list).toEqual([{ id: 'luffy', name: '路飞', description: '冒险伙伴', avatarDataUrl: undefined, themeColor: '#e11d48' }])
  })
})
