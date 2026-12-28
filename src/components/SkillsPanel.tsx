import { useCallback, useEffect, useRef, useState, type ChangeEvent, type MutableRefObject } from 'react'
import { Pencil, RefreshCw, Trash2, Wrench } from 'lucide-react'
import type { SkillInfo, SkillValidationIssue } from '../shared/types'
import { ActionButton } from './foundation/ActionButton'
import { ConfirmPanel } from './foundation/ConfirmPanel'
import { EmptyState } from './foundation/EmptyState'
import { IconButton } from './foundation/IconButton'
import { TextField } from './foundation/TextField'
import { SettingsPageHeader } from './settings/SettingsFields'
import { SkillDetail, SkillFilePreview, SkillListCard } from './settings/SkillViews'
import { LAYOUT_CLASSES } from '../shared/content-layout'

export interface SkillsPanelPreviewData {
  skills: SkillInfo[]
  contents: Record<string, string>
  loading?: boolean
  error?: string
  selectedName?: string | null
  onSelectChange?: (name: string | null) => void
  onRefresh?: () => void
  onToggle?: (name: string, enabled: boolean) => void
  onSave?: (name: string, content: string) => { ok: boolean; issues?: SkillValidationIssue[]; error?: string }
  onDelete?: (name: string) => void
}

/**
 * 背景：正式 Skills 曾保留旧双栏和不可见的历史逻辑，与候选脱节。
 * 设计意图：共享列表 / 详情展示，正式模式由控制器管理真实 IPC、草稿和失败恢复，
 *           预览模式通过 previewData 注入隔离内存状态，绝不触达 window.electronAPI。
 * 关键约束：单次操作同步加锁；页面生命周期令牌屏蔽迟到结果，保存失败不清草稿。
 */
export function SkillsPanel({
  visible,
  showHeader = true,
  hideRefreshButton = false,
  refreshRef,
  onRefreshStateChange,
  previewData,
  testIdPrefix = '',
}: {
  visible: boolean
  showHeader?: boolean
  hideRefreshButton?: boolean
  refreshRef?: MutableRefObject<(() => void) | null>
  onRefreshStateChange?: (state: { busy: boolean; visible: boolean }) => void
  previewData?: SkillsPanelPreviewData
  testIdPrefix?: string
}) {
  const isPreview = previewData !== undefined
  const [skills, setSkills] = useState<SkillInfo[]>(previewData?.skills ?? [])
  const [selected, setSelected] = useState<SkillInfo | null>(() => {
    if (!previewData?.selectedName) return null
    return previewData.skills.find((item) => item.name === previewData.selectedName) ?? null
  })
  const [content, setContent] = useState<string | null>(() => {
    if (!previewData?.selectedName) return null
    return previewData.contents[previewData.selectedName] ?? null
  })
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState(false)
  const [pendingDelete, setPendingDelete] = useState(false)
  const [issues, setIssues] = useState<SkillValidationIssue[]>([])
  const [error, setError] = useState(previewData?.error ?? '')
  const [busy, setBusy] = useState(Boolean(previewData?.loading))
  const [loaded, setLoaded] = useState(Boolean(previewData && !previewData.loading))
  const lock = useRef(false)
  const generation = useRef(0)

  useEffect(() => {
    if (!previewData) return
    setSkills(previewData.skills)
    setError(previewData.error ?? '')
    setBusy(Boolean(previewData.loading))
    setLoaded(!previewData.loading && !previewData.error)
    if (previewData.selectedName !== undefined) {
      const nextSelected = previewData.selectedName
        ? (previewData.skills.find((item) => item.name === previewData.selectedName) ?? null)
        : null
      setSelected(nextSelected)
      const nextContent = nextSelected ? (previewData.contents[nextSelected.name] ?? null) : null
      setContent(nextContent)
      setDraft(nextContent ?? '')
      setEditing(false)
      setPendingDelete(false)
      setIssues([])
    } else {
      setSelected((current) => {
        if (!current) return null
        const matched = previewData.skills.find((item) => item.name === current.name) ?? null
        if (!matched) {
          setContent(null)
          setEditing(false)
          setPendingDelete(false)
        }
        return matched
      })
    }
  }, [previewData])

  const run = useCallback(async (action: (current: () => boolean) => Promise<void>, failure: string) => {
    if (isPreview) return
    if (lock.current) return
    lock.current = true
    const token = generation.current
    const current = () => generation.current === token
    setBusy(true)
    setError('')
    try {
      if (!window.electronAPI?.skills) throw new Error('unavailable')
      await action(current)
    } catch {
      if (current()) setError(failure)
    } finally {
      if (current()) { lock.current = false; setBusy(false) }
    }
  }, [isPreview])

  const load = useCallback((reload = false) => {
    if (isPreview) {
      previewData?.onRefresh?.()
      return
    }
    return run(async (current) => {
      if (reload && !(await window.electronAPI.skills.reload()).success) throw new Error('reload')
      const list = await window.electronAPI.skills.list()
      if (current()) { setSkills(list); setLoaded(true) }
    }, '未能读取 Skills，请重试。')
  }, [isPreview, previewData, run])

  useEffect(() => {
    if (isPreview) return
    generation.current += 1
    lock.current = false
    setBusy(false)
    if (visible) void load()
    return () => { generation.current += 1; lock.current = false }
  }, [isPreview, visible, load])

  const open = (skill: SkillInfo) => {
    if (isPreview) {
      const nextContent = previewData?.contents[skill.name] ?? null
      setSelected(skill)
      setContent(nextContent)
      setDraft(nextContent ?? '')
      setEditing(false)
      setPendingDelete(false)
      setIssues([])
      setError(nextContent === null ? '未能读取 Skill 正文，请重试。' : '')
      previewData?.onSelectChange?.(skill.name)
      return
    }
    if (lock.current) return
    setSelected(skill)
    setContent(null)
    setEditing(false)
    setPendingDelete(false)
    setIssues([])
    void run(async (current) => {
      const text = await window.electronAPI.skills.get(skill.name)
      if (text === null) throw new Error('missing')
      if (current()) { setContent(text); setDraft(text) }
    }, '未能读取 Skill 正文，请重试。')
  }

  const back = () => {
    if (!isPreview && lock.current) return
    setSelected(null)
    setPendingDelete(false)
    setEditing(false)
    setIssues([])
    setError('')
    if (isPreview) previewData?.onSelectChange?.(null)
  }

  const toggle = (skill: SkillInfo, enabled: boolean) => {
    if (isPreview) {
      setSkills((list) => list.map((item) => item.name === skill.name ? { ...item, enabled } : item))
      setSelected((item) => item?.name === skill.name ? { ...item, enabled } : item)
      previewData?.onToggle?.(skill.name, enabled)
      return
    }
    void run(async (current) => {
      const result = await window.electronAPI.skills.setEnabled(skill.name, enabled)
      if (!result.success) throw new Error('toggle')
      if (current()) {
        setSkills((list) => list.map((item) => item.name === skill.name ? { ...item, enabled: result.enabled } : item))
        setSelected((item) => item?.name === skill.name ? { ...item, enabled: result.enabled } : item)
      }
    }, '未能更新 Skill 状态，请重试。')
  }

  const save = () => {
    if (!selected || selected.source !== 'user') return
    if (isPreview) {
      const result = previewData?.onSave?.(selected.name, draft) ?? { ok: true }
      setIssues(result.issues ?? [])
      if (!result.ok) {
        setError(result.error ?? '未能保存 Skill，草稿已保留，请重试。')
        return
      }
      setContent(draft)
      setEditing(false)
      setError('')
      return
    }
    const target = selected
    const text = draft
    void run(async (current) => {
      const validation = await window.electronAPI.skills.validate(text)
      if (!current()) return
      setIssues(validation.issues)
      if (!validation.valid) return
      if (validation.name !== target.name) {
        setIssues([{ severity: 'error', code: 'name.mismatch', message: '编辑时不能更改 Skill 名称。' }])
        return
      }
      const result = await window.electronAPI.skills.save(target.name, text)
      if (!current()) return
      setIssues(result.issues)
      if (!result.success) { setError('未能保存 Skill，草稿已保留，请重试。'); return }
      const updated: SkillInfo = { ...validation.meta, name: target.name, description: validation.meta?.description ?? target.description, source: target.source, enabled: target.enabled }
      setSkills((list) => list.map((item) => item.name === target.name ? updated : item))
      setSelected(updated)
      setContent(text)
      setEditing(false)
    }, '未能保存 Skill，草稿已保留，请重试。')
  }

  const remove = () => {
    if (!selected || !pendingDelete || selected.source !== 'user') return
    if (isPreview) {
      const name = selected.name
      setSelected(null)
      setPendingDelete(false)
      setSkills((list) => list.filter((item) => item.name !== name))
      previewData?.onDelete?.(name)
      previewData?.onSelectChange?.(null)
      return
    }
    const name = selected.name
    void run(async (current) => {
      if (!(await window.electronAPI.skills.delete(name)).success) throw new Error('delete')
      if (current()) {
        setSelected(null)
        setPendingDelete(false)
        setSkills((list) => list.filter((item) => item.name !== name))
        setLoaded(false)
      }
      // 删除可能露出同名内置 Skill；只重读列表，不重复删除。
      const list = await window.electronAPI.skills.list()
      if (current()) { setSkills(list); setLoaded(true) }
    }, '操作未能完成，请重试；若已返回列表，请刷新列表。')
  }

  useEffect(() => {
    if (!refreshRef) return
    refreshRef.current = () => { void load(true) }
    return () => { refreshRef.current = null }
  }, [refreshRef, load])

  useEffect(() => {
    onRefreshStateChange?.({ busy, visible: !selected })
  }, [onRefreshStateChange, busy, selected])

  if (!visible) return null
  const refreshButton = (
    <IconButton label="刷新 Skills" disabled={busy} onClick={() => void load(true)} className="border" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}>
      <RefreshCw size={14} className={busy ? 'animate-spin' : ''} />
    </IconButton>
  )
  return <div className={`min-w-0 ${LAYOUT_CLASSES.section}`} data-testid={`${testIdPrefix}skills-panel`} aria-busy={busy}>
    {showHeader && <SettingsPageHeader title="Skills" description="管理伙伴可以按需使用的工作方法。" action={!selected && !hideRefreshButton ? refreshButton : undefined} />}
    {!showHeader && !hideRefreshButton && !selected && (
      <div className="flex items-center justify-end gap-3 px-0.5">{refreshButton}</div>
    )}
    {error && <div role="alert" className="flex flex-wrap items-center gap-3 text-[12px]" style={{ color: 'var(--danger)' }}>
      <span>{error}</span>
      {!selected && <ActionButton disabled={busy} onClick={() => void load()}>重试读取</ActionButton>}
      {selected && content === null && <ActionButton disabled={busy} onClick={() => open(selected)}>重试读取</ActionButton>}
    </div>}
    {!selected && <>
      {busy && !loaded && <p role="status" className="text-[12px]" style={{ color: 'var(--text-muted)' }}>正在读取 Skills…</p>}
      {loaded && skills.length === 0 && <EmptyState as="div" variant="card" icon={<Wrench size={18} />} title="尚未安装 Skill" description="将技能目录放入内置或用户 Skills 目录后，点击右上角刷新即可加载。" />}
      {skills.length > 0 && <div className="grid gap-3 sm:grid-cols-2">{skills.map((skill, index) => <SkillListCard key={skill.name} skill={skill} disabled={busy} testId={`${testIdPrefix}skill-card-${skill.name}`} toggleTestId={isPreview && index === 0 ? `${testIdPrefix}skills-enabled` : isPreview ? `${testIdPrefix}skill-toggle-${skill.name}` : undefined} onOpen={() => open(skill)} onEnabledChange={(enabled) => toggle(skill, enabled)} />)}</div>}
    </>}
    {selected && <SkillDetail skill={selected} disabled={busy || editing || pendingDelete} onBack={back} onEnabledChange={(enabled) => toggle(selected, enabled)} testId={`${testIdPrefix}skill-detail`} toggleTestId={isPreview ? `${testIdPrefix}skills-enabled` : undefined}
      actions={selected.source === 'user' && content !== null && !pendingDelete ? editing ? <>
        <ActionButton disabled={busy || !draft.trim()} tone="accent" onClick={save}>校验并保存</ActionButton>
        <ActionButton disabled={busy} onClick={() => { setDraft(content); setEditing(false); setIssues([]); setError('') }}>取消编辑</ActionButton>
        <span role="status" className="text-[11px]">{busy ? '正在保存…' : ''}</span>
      </> : <>
        <IconButton label="编辑 Skill" disabled={busy} onClick={() => { setDraft(content); setEditing(true); setError('') }}><Pencil size={14} /></IconButton>
        <IconButton label="删除 Skill" disabled={busy} onClick={() => { setPendingDelete(true); setError(''); setIssues([]) }}><Trash2 size={14} /></IconButton>
      </> : undefined}
      notice={<>
        {pendingDelete && <div className="mb-3"><ConfirmPanel title={`删除 Skill「${selected.name}」？`} description="将删除当前 Skill 文件，已保存的对话和 Debug 记录不受影响。" confirmLabel="删除 Skill" busy={busy} onConfirm={remove} onCancel={() => { setPendingDelete(false); setError('') }} /></div>}
        {issues.length > 0 && <ul role="status" className="mb-3 space-y-1 text-[11px]" style={{ color: 'var(--danger)' }}>{issues.map((issue, index) => <li key={`${issue.code}-${index}`}>{issue.message}</li>)}</ul>}
      </>}
      content={content === null ? <p role="status" className="text-[12px]">{busy ? '正在读取正文…' : '正文不可用'}</p> : editing ? <TextField multiline aria-label="编辑 SKILL.md" value={draft} disabled={busy} onChange={(event: ChangeEvent<HTMLTextAreaElement>) => setDraft(event.target.value)} className="h-[48vh] min-h-40 w-full resize-none overflow-auto rounded border p-3 font-mono text-[11px] leading-5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-secondary)' }} spellCheck={false} /> : <SkillFilePreview content={content} testId={`${testIdPrefix}skill-file-preview`} />} />}
  </div>
}
