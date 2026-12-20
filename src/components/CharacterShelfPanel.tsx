import { invalidateRequests } from '../shared/request-generation'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Download, Plus, Upload } from 'lucide-react'
import { useToast } from './Toast'
import { CharacterShelfContent, type ShelfCharacter } from './companion/CharacterShelfContent'
import { ActionButton } from './foundation/ActionButton'
import { SelectField } from './foundation/SelectField'

export interface ShelfUniverseOption {
  id: string
  title: string
  version: number
  defaultProtagonistId: string
  active: boolean
}

export interface CharacterShelfLoadOutcome {
  universes?: ShelfUniverseOption[]
  list?: ShelfCharacter[]
  activeId?: string
  error: string
  needsUniverseSelection: boolean
}

/**
 * 聚合角色架并发读取结果，区分跨世界冲突恢复与普通刷新失败。
 *
 * 背景：跨世界同名角色冲突时 `getActive` 会抛出 `UniverseConflictError`，若整体走 `Promise.all`
 * 会丢失 `listUniverses` 结果导致下拉框隐藏、用户无法通过显式选择世界观恢复；但普通刷新失败时
 * 不能清空已加载的角色列表与激活态，否则会破坏角色架失败保持原状的契约。
 * 设计意图：独立聚合三路 `Promise.allSettled` 结果，仅在所有世界均为 `active: false` 时进入冲突恢复态，
 * 其他读取失败仅回报错误文本并保留调用方既有 `list` / `activeId`。
 * 关键约束：返回的 `list` / `activeId` / `universes` 为 `undefined` 表示调用方必须保留现有状态不得覆盖。
 */
export function resolveCharacterShelfLoadState(input: {
  prosResult: PromiseSettledResult<ShelfCharacter[]>
  activeResult: PromiseSettledResult<{ id: string; avatarDataUrl?: string | null; themeColor?: string | null } | null | undefined>
  universesResult: PromiseSettledResult<ShelfUniverseOption[]>
}): CharacterShelfLoadOutcome {
  const availableUniverses = input.universesResult.status === 'fulfilled' ? input.universesResult.value : []
  const universes = input.universesResult.status === 'fulfilled' ? availableUniverses : undefined
  if (input.prosResult.status === 'fulfilled' && input.activeResult.status === 'fulfilled' && input.activeResult.value) {
    const active = input.activeResult.value
    const list = input.prosResult.value.map((item) => item.id === active.id
      ? { ...item, avatarDataUrl: item.avatarDataUrl ?? active.avatarDataUrl, themeColor: item.themeColor ?? active.themeColor }
      : item)
    return { universes, list, activeId: active.id, error: '', needsUniverseSelection: false }
  }
  const needsUniverseSelection = availableUniverses.length > 0 && !availableUniverses.some((item) => item.active)
  if (needsUniverseSelection) {
    return {
      universes,
      list: input.prosResult.status === 'fulfilled' ? input.prosResult.value : [],
      activeId: '',
      error: '当前人物在多个世界观中存在冲突，请先在上方选择一个世界观恢复。',
      needsUniverseSelection: true,
    }
  }
  return {
    universes,
    error: '角色读取失败，请刷新重试。',
    needsUniverseSelection: false,
  }
}

interface CharacterShelfPanelProps {
  onClose: () => void
  onSwitched?: (role: ShelfCharacter) => void
  onCreateCharacter?: () => void
}

/**
 * 背景：正式角色架需要真实角色和切角门控，候选展示不能替代后端执行。
 * 设计意图：容器管理读取和切角，共享展示只接收数据；失败保留当前角色而不乐观切换。
 * 关键约束：requestSwitch 仍由主进程拒绝流式切角；同步锁限制单次请求，卸载或新读取后不接收迟到结果。
 */
export function CharacterShelfPanel({ onClose, onSwitched, onCreateCharacter }: CharacterShelfPanelProps) {
  const { toast } = useToast()
  const [list, setList] = useState<ShelfCharacter[]>([])
  const [activeId, setActiveId] = useState('')
  const [universes, setUniverses] = useState<ShelfUniverseOption[]>([])
  const [universeError, setUniverseError] = useState('')
  const [switchingUniverse, setSwitchingUniverse] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [switchingId, setSwitchingId] = useState<string | null>(null)
  const [archiveBusy, setArchiveBusy] = useState(false)
  const generation = useRef(0)
  const mounted = useRef(false)
  const busy = useRef(false)

  const load = useCallback(async () => {
    const current = ++generation.current
    setLoading(true)
    setError('')
    try {
      if (!window.electronAPI?.companion) throw new Error('Companion unavailable')
      const [prosResult, activeResult, universesResult] = await Promise.allSettled([
        window.electronAPI.companion.listProtagonists(),
        window.electronAPI.companion.getActive(),
        window.electronAPI.companion.listUniverses?.() ?? Promise.resolve([]),
      ])
      if (!mounted.current || current !== generation.current) return
      const next = resolveCharacterShelfLoadState({ prosResult, activeResult, universesResult })
      if (next.universes !== undefined) setUniverses(next.universes)
      if (next.list !== undefined) setList(next.list)
      if (next.activeId !== undefined) setActiveId(next.activeId)
      if (next.error) setError(next.error)
    } catch {
      if (mounted.current && current === generation.current) setError('角色读取失败，请刷新重试。')
    } finally {
      if (mounted.current && current === generation.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    void load()
    const unsubscribe = window.electronAPI?.companion?.onRoleChanged?.(() => { void load() })
    return () => { mounted.current = false; invalidateRequests(generation); unsubscribe?.() }
  }, [load])

  const handleSwitch = async (id: string) => {
    const role = list.find(character => character.id === id)
    if (!role || id === activeId || busy.current || loading) return
    busy.current = true
    setSwitchingId(id)
    setError('')
    try {
      const result = await window.electronAPI?.companion.requestSwitch(id)
      if (!mounted.current) return
      if (result?.ok) {
        setActiveId(id)
        onSwitched?.(role)
        toast(result.reacquaint?.toast || '已切换到' + role.name, 'success')
      } else if (result?.code === 'ALREADY_ACTIVE') {
        setActiveId(id)
      } else {
        setError(result?.code === 'SESSION_ACTIVE' ? '对话进行中，请先结束或中断当前回复后再切换主角。' : '切换未完成，请重试。')
      }
    } catch {
      if (mounted.current) setError('切换未完成，请重试。')
    } finally {
      busy.current = false
      if (mounted.current) setSwitchingId(null)
    }
  }

  const handleUniverseSwitch = async (id: string) => {
    if (!id || switchingUniverse || loading) return
    setSwitchingUniverse(true); setUniverseError('')
    try {
      const result = await window.electronAPI?.companion.switchUniverse(id)
      if (result?.ok) {
        onSwitched?.({ id: result.roleId, name: result.name, description: '' })
        toast(`已切换到${universes.find(item => item.id === id)?.title || id}`, 'success')
        await load()
      } else {
        setUniverseError(result?.code === 'SESSION_ACTIVE' ? '对话进行中，请先结束当前回复后再切换世界观。' : '世界观切换未完成，请重试。')
      }
    } catch { setUniverseError('世界观切换未完成，请重试。') }
    finally { if (mounted.current) setSwitchingUniverse(false) }
  }

  const handleImportRolePack = async () => {
    if (archiveBusy || loading || !window.electronAPI?.companion?.importRolePack) return
    setArchiveBusy(true)
    try {
      const result = await window.electronAPI.companion.importRolePack()
      if (!mounted.current || (!result.ok && result.cancelled)) return
      if (result.ok) {
        toast(`已导入角色包「${result.roleName}」（${result.fileCount} 个文件）`, 'success')
        await load()
      } else {
        toast(result.error || '导入角色包失败', 'error')
      }
    } catch {
      if (mounted.current) toast('导入角色包失败，请确认压缩包包含 manifest.json 与 protected.md', 'error')
    } finally {
      if (mounted.current) setArchiveBusy(false)
    }
  }

  const handleExportRolePack = async () => {
    if (archiveBusy || loading || !activeId || !window.electronAPI?.companion?.exportRolePack) return
    setArchiveBusy(true)
    try {
      const result = await window.electronAPI.companion.exportRolePack(activeId)
      if (!mounted.current || (!result.ok && result.cancelled)) return
      if (result.ok) {
        toast(`已导出「${result.roleName}」角色包（${result.fileCount} 个文件）`, 'success')
      } else {
        toast(result.error || '导出角色包失败', 'error')
      }
    } catch {
      if (mounted.current) toast('导出角色包失败，请重试', 'error')
    } finally {
      if (mounted.current) setArchiveBusy(false)
    }
  }

  const activeUniverseId = universes.find(item => item.active)?.id || ''

  const universeToolbar = (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-lg)] border px-4 py-2.5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--card-bg)' }}>
        <div className="flex flex-wrap items-center gap-3">
          {universes.length > 0 && (
            <>
              <span className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>当前世界观</span>
              <SelectField className="w-full text-[12.5px] sm:w-52" aria-label="当前世界观" value={activeUniverseId} disabled={loading || switchingUniverse || !!switchingId || archiveBusy} onChange={event => { void handleUniverseSwitch(event.target.value) }}>
                {/* 无活跃世界时必须保留空值占位项，避免原生 select 回落到首项并吞掉用户点击首项的 change 事件 */}
                {!activeUniverseId && <option value="" disabled>请选择世界观</option>}
                {universes.map(item => {
                  const duplicateTitle = universes.filter(entry => entry.title === item.title).length > 1
                  return <option key={item.id} value={item.id}>{duplicateTitle ? `${item.title}（${item.id}）` : item.title}</option>
                })}
              </SelectField>
            </>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onCreateCharacter && (
            <ActionButton size="sm" variant="solid" tone="accent" disabled={loading || archiveBusy} onClick={onCreateCharacter} data-testid="role-pack-create-btn">
              <Plus size={12} aria-hidden="true" />
              创造我的伙伴
            </ActionButton>
          )}
          <ActionButton size="sm" disabled={loading || archiveBusy || !activeId} onClick={() => { void handleExportRolePack() }} data-testid="role-pack-export-btn">
            <Download size={12} aria-hidden="true" />
            导出当前角色包
          </ActionButton>
          <ActionButton size="sm" tone="accent" disabled={loading || archiveBusy} onClick={() => { void handleImportRolePack() }} data-testid="role-pack-import-btn">
            <Upload size={12} aria-hidden="true" />
            导入角色包 (.zip)
          </ActionButton>
        </div>
      </div>
      {universeError && <p className="px-0.5 text-[12px]" role="alert" style={{ color: 'var(--danger)' }}>{universeError}</p>}
    </div>
  )

  return <div className="h-full min-h-0 overflow-y-auto scrollbar-hover" data-testid="character-shelf-panel">
    <CharacterShelfContent characters={list} activeId={activeId} switchingId={switchingId} loading={loading || switchingUniverse} error={error}
      toolbar={universeToolbar} onSelect={id => { void handleSwitch(id) }} onRefresh={() => { void load() }} onClose={onClose} />
  </div>
}
