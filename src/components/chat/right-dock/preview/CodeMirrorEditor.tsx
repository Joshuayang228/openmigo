import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { EditorState, type Extension } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { basicSetup } from 'codemirror'
import { javascript } from '@codemirror/lang-javascript'
import { python } from '@codemirror/lang-python'
import { json } from '@codemirror/lang-json'
import { html } from '@codemirror/lang-html'
import { css } from '@codemirror/lang-css'
import { markdown } from '@codemirror/lang-markdown'
import { yaml } from '@codemirror/lang-yaml'
import { ActionButton } from '../../../foundation/ActionButton'
import { IconButton } from '../../../foundation/IconButton'
import { WorkspaceSubtoolbar } from '../../../foundation/WorkspaceSubtoolbar'
import { AnnotationBar, type AnnotationAnchorRect } from './AnnotationBar'
import { DocumentAnnotationPinsOverlay } from './DocumentAnnotationPinsOverlay'
import { formatCodeSelectionAnnotation, type AnnotationQueueItem } from './annotation-format'
import { toggleFileAnnotateMode, useFileAnnotateMode } from './annotation-store'

interface CodeMirrorEditorProps {
  filePath: string
  content: string
  languageHint?: string
  mtimeMs?: number
  /** 为 true 时禁止编辑（例如 Playground 只读夹具） */
  readOnly?: boolean
  /** 为 true 时隐藏内置顶栏，作为受控源码编辑器嵌入 Markdown/HTML 视图 */
  embedded?: boolean
  onOpenExternal?: () => void
  onChange?: (nextValue: string) => void
  onDirtyChange?: (dirty: boolean) => void
  onRegisterSaveHandler?: (handler: ((opts?: { force?: boolean; recreateIfMissing?: boolean }) => Promise<{ ok: boolean; error?: string; code?: string }>) | null) => void
  onSaved?: (nextContent: string, nextMtimeMs: number) => void
  onSendToChat?: (text: string) => void
  onQueueAnnotation?: (item: Omit<AnnotationQueueItem, 'id' | 'createdAt'>) => void
}

function getLanguageExtension(languageHint?: string, filePath?: string): Extension[] {
  const hint = (languageHint || '').toLowerCase()
  const ext = filePath ? filePath.split('.').pop()?.toLowerCase() || '' : ''
  const key = hint || ext
  if (key === 'typescript' || key === 'ts') return [javascript({ typescript: true })]
  if (key === 'tsx') return [javascript({ typescript: true, jsx: true })]
  if (key === 'jsx') return [javascript({ jsx: true })]
  if (key === 'javascript' || key === 'js' || key === 'mjs' || key === 'cjs') return [javascript()]
  if (key === 'python' || key === 'py') return [python()]
  if (key === 'json' || key === 'jsonc') return [json()]
  if (key === 'html' || key === 'htm') return [html()]
  if (key === 'css' || key === 'scss') return [css()]
  if (key === 'markdown' || key === 'md') return [markdown()]
  if (key === 'yaml' || key === 'yml') return [yaml()]
  return []
}

const APP_THEME = EditorView.theme({
  '&': {
    height: '100%',
    fontSize: '12.5px',
    backgroundColor: 'transparent',
    color: 'var(--text-primary)',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  },
  '.cm-scroller': {
    overflow: 'auto',
    lineHeight: '1.65',
    padding: '10px 0',
  },
  '.cm-content': {
    caretColor: 'var(--accent)',
    padding: '0 12px',
  },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    color: 'var(--text-muted)',
    borderRight: '1px solid var(--border-subtle)',
    paddingRight: '4px',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 8%, transparent)',
    color: 'var(--text-secondary)',
  },
  '.cm-activeLine': {
    backgroundColor: 'color-mix(in srgb, var(--bg-secondary) 48%, transparent)',
  },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 26%, transparent) !important',
  },
  '.cm-cursor': {
    borderLeftColor: 'var(--accent)',
  },
})

/**
 * 背景：右侧工作区此前只能以只读 CodeBlock 查看代码/文本/JSON/YAML/HTML，用户想微调几行必须跳去外部编辑器。
 * 设计意图：基于 CodeMirror 6 提供轻量、跟随主题 Token 的原地编辑能力，支持 Ctrl+S 原子写回、mtime 冲突提示与强制覆盖，
 * 并同时以 embedded 模式复用于 Markdown 与 HTML 的「源码」切换视图。
 * 关键约束：绝不在 Playground 只读模式下调用 project:writeFile；组件卸载时必须销毁 EditorView 释放 DOM 监听。
 */
export function CodeMirrorEditor({
  filePath,
  content,
  languageHint,
  mtimeMs,
  readOnly = false,
  embedded = false,
  onOpenExternal,
  onChange,
  onDirtyChange,
  onRegisterSaveHandler,
  onSaved,
  onSendToChat,
  onQueueAnnotation,
}: CodeMirrorEditorProps) {
  const annotateMode = useFileAnnotateMode(filePath)
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const [codeSelection, setCodeSelection] = useState<{
    text: string
    startLine: number
    endLine: number
    rect: AnnotationAnchorRect | null
  } | null>(null)
  const savedContentRef = useRef(content)
  const currentContentRef = useRef(content)
  const mtimeRef = useRef(mtimeMs)
  const savingRef = useRef(false)
  const onChangeRef = useRef(onChange)
  const onDirtyChangeRef = useRef(onDirtyChange)
  onChangeRef.current = onChange
  onDirtyChangeRef.current = onDirtyChange

  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [conflictMtime, setConflictMtime] = useState<number | null>(null)
  const [missingOnDisk, setMissingOnDisk] = useState(false)
  const [copied, setCopied] = useState(false)

  const canSave = !readOnly && !embedded && typeof window !== 'undefined' && Boolean(window.electronAPI?.project.writeFile)

  const performSave = useCallback(async (opts?: boolean | { force?: boolean; recreateIfMissing?: boolean }): Promise<{ ok: boolean; error?: string; code?: string }> => {
    const force = typeof opts === 'boolean' ? opts : Boolean(opts?.force)
    const recreateIfMissing = typeof opts === 'object' ? Boolean(opts?.recreateIfMissing) : false
    if (!canSave) return { ok: true }
    if (savingRef.current) return { ok: false, error: '正在保存中，请稍候' }
    // 写入期间仍允许输入和撤销，只有送入 IPC 的快照能成为新基线。未完成前不能放行关闭。
    const submitted = currentContentRef.current
    if (submitted === savedContentRef.current && !force && !recreateIfMissing) return { ok: true }
    savingRef.current = true
    setSaving(true)
    setSaveError(null)
    setConflictMtime(null)
    setMissingOnDisk(false)
    try {
      const result = await window.electronAPI!.project.writeFile({
        filePath,
        content: submitted,
        expectedMtimeMs: force ? undefined : mtimeRef.current,
        force,
        ...(recreateIfMissing ? { recreateIfMissing: true } : {}),
      })
      if (!result || !result.ok) {
        const msg = result?.error || '保存失败，请重试'
        setSaveError(msg)
        if (result?.code === 'CONFLICT' && typeof result.currentMtimeMs === 'number') {
          setConflictMtime(result.currentMtimeMs)
        } else if (result?.code === 'NOT_FOUND') {
          setMissingOnDisk(true)
        }
        return { ok: false, error: msg, code: result?.code }
      }
      savedContentRef.current = submitted
      mtimeRef.current = result.mtimeMs
      onSaved?.(savedContentRef.current, result.mtimeMs)
      return currentContentRef.current === submitted
        ? { ok: true }
        : { ok: false, error: '保存期间内容已更改，请再次保存。' }
    } catch {
      const msg = '文件保存失败，可能正被其他应用占用'
      setSaveError(msg)
      return { ok: false, error: msg }
    } finally {
      savingRef.current = false
      setSaving(false)
      const unsaved = currentContentRef.current !== savedContentRef.current
      setDirty(unsaved)
      onDirtyChangeRef.current?.(unsaved)
    }
  }, [canSave, filePath, onSaved])

  const performSaveRef = useRef(performSave)
  performSaveRef.current = performSave

  useEffect(() => {
    if (!canSave) return
    onRegisterSaveHandler?.((opts) => performSaveRef.current(opts))
    return () => onRegisterSaveHandler?.(null)
  }, [canSave, onRegisterSaveHandler])

  const langExtensions = useMemo(() => getLanguageExtension(languageHint, filePath), [languageHint, filePath])

  // 文本和时间戳更新由下方同步逻辑处理。重建时才取当前快照，避免每次输入都销毁视图、光标和撤销历史。
  const currentDocument = useEffectEvent(() => ({ content, mtimeMs }))
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const { content, mtimeMs } = currentDocument()

    savedContentRef.current = content
    currentContentRef.current = content
    mtimeRef.current = mtimeMs
    setDirty(false)
    setSaveError(null)
    setConflictMtime(null)
    setMissingOnDisk(false)
    setCodeSelection(null)
    if (!embedded) onDirtyChangeRef.current?.(false)

    const saveKeymap = keymap.of([
      {
        key: 'Mod-s',
        run: () => {
          if (canSave) void performSaveRef.current(false)
          return true
        },
      },
    ])

    const updateListener = EditorView.updateListener.of((update) => {
      if (!update.docChanged) return
      const next = update.state.doc.toString()
      currentContentRef.current = next
      onChangeRef.current?.(next)
      if (!embedded) {
        const isDirty = savingRef.current || next !== savedContentRef.current
        setDirty(isDirty)
        onDirtyChangeRef.current?.(isDirty)
      }
    })

    const state = EditorState.create({
      doc: content,
      extensions: [
        basicSetup,
        APP_THEME,
        EditorView.lineWrapping,
        ...langExtensions,
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
        saveKeymap,
        updateListener,
      ],
    })

    const view = new EditorView({ state, parent: host })
    viewRef.current = view

    return () => {
      view.destroy()
      viewRef.current = null
    }
  }, [filePath, langExtensions, readOnly, embedded, canSave])

  // 当外部热刷新或宿主受控值更新时同步到 EditorView
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const currentDoc = view.state.doc.toString()
    if (content === currentDoc) {
      if (!embedded) {
        savedContentRef.current = content
        mtimeRef.current = mtimeMs
      }
      return
    }
    savedContentRef.current = content
    currentContentRef.current = content
    mtimeRef.current = mtimeMs
    view.dispatch({
      changes: { from: 0, to: currentDoc.length, insert: content },
    })
    if (!embedded) {
      setDirty(false)
      onDirtyChangeRef.current?.(false)
    }
  }, [content, mtimeMs, embedded])

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(currentContentRef.current)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1200)
    } catch { /* ignore */ }
  }

  const captureCodeSelection = useCallback(() => {
    const view = viewRef.current
    if (!view) return
    const sel = view.state.selection.main
    if (sel.empty) {
      setCodeSelection(null)
      return
    }
    const text = view.state.sliceDoc(sel.from, sel.to).trim()
    if (!text) {
      setCodeSelection(null)
      return
    }
    const startLine = view.state.doc.lineAt(sel.from).number
    const endLine = view.state.doc.lineAt(sel.to).number
    const startCoords = view.coordsAtPos(sel.from)
    const endCoords = view.coordsAtPos(sel.to)
    let rect: AnnotationAnchorRect | null = null
    if (startCoords && endCoords) {
      const top = Math.min(startCoords.top, endCoords.top)
      const bottom = Math.max(startCoords.bottom, endCoords.bottom)
      const left = Math.min(startCoords.left, endCoords.left)
      const right = Math.max(startCoords.right, endCoords.right)
      rect = {
        top,
        left,
        bottom,
        right,
        width: Math.max(24, right - left),
        height: Math.max(16, bottom - top),
      }
    }
    setCodeSelection({
      text: text.slice(0, 600),
      startLine,
      endLine,
      rect,
    })
  }, [])

  return (
    <div className="relative flex h-full min-h-0 flex-col" data-testid="codemirror-editor">
      {!embedded && (
        <WorkspaceSubtoolbar
          leading={
            <span className="font-mono text-[10.5px] uppercase" style={{ color: 'var(--text-muted)' }}>
              {languageHint || filePath.split('.').pop() || 'text'}
            </span>
          }
          annotateAction={(onSendToChat || onQueueAnnotation)
            ? { active: annotateMode, onToggle: () => toggleFileAnnotateMode(filePath) }
            : undefined}
          saveAction={canSave ? { dirty, saving, onSave: () => { void performSave(false) } } : undefined}
          copyAction={{ copied, label: '复制代码', onCopy: () => { void handleCopy() } }}
          onOpenExternal={onOpenExternal}
        />
      )}

      <div className="workspace-surface-stage min-h-0 flex-1 overflow-hidden px-3 pb-3 pt-1.5">
        <div className="workspace-surface-paper relative h-full overflow-hidden rounded-[var(--radius-card)] border">
          <div
            ref={hostRef}
            className="h-full overflow-hidden"
            onMouseUp={captureCodeSelection}
            onKeyUp={captureCodeSelection}
          />
          <DocumentAnnotationPinsOverlay
            contentRef={hostRef}
            filePath={filePath}
            layoutKey={content.length}
          />
        </div>
      </div>

      {(onSendToChat || onQueueAnnotation) && (
        <AnnotationBar
          testId="code-annotation-bar"
          filePath={filePath}
          anchorLabel={codeSelection
            ? (codeSelection.startLine === codeSelection.endLine
              ? `L${codeSelection.startLine}`
              : `L${codeSelection.startLine}-L${codeSelection.endLine}`)
            : null}
          anchorRect={codeSelection?.rect ?? null}
          selectionActive={Boolean(codeSelection)}
          excerpt={codeSelection?.text}
          emptyHint="划选任意代码行即可针对该片段提问或修改"
          placeholder="例如：帮我重构这段逻辑并补充边界校验…"
          onClearAnchor={() => setCodeSelection(null)}
          onAddToQueue={onQueueAnnotation ? (comment) => {
            if (!codeSelection) return
            const rangeLabel = codeSelection.startLine === codeSelection.endLine
              ? `L${codeSelection.startLine}`
              : `L${codeSelection.startLine}-L${codeSelection.endLine}`
            onQueueAnnotation({
              filePath,
              anchorLabel: rangeLabel,
              excerpt: codeSelection.text.slice(0, 120),
              comment,
              formattedText: formatCodeSelectionAnnotation({
                filePath,
                startLine: codeSelection.startLine,
                endLine: codeSelection.endLine,
                languageHint,
                selectedText: codeSelection.text,
                comment,
              }),
            })
          } : undefined}
          onSubmit={(comment) => {
            if (!codeSelection) return
            onSendToChat?.(formatCodeSelectionAnnotation({
              filePath,
              startLine: codeSelection.startLine,
              endLine: codeSelection.endLine,
              languageHint,
              selectedText: codeSelection.text,
              comment,
            }))
          }}
        />
      )}

      {!embedded && saveError && (
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t px-3 py-2 text-[12px] leading-5"
          style={{
            borderColor: 'color-mix(in srgb, var(--danger) 30%, var(--border-subtle))',
            background: 'color-mix(in srgb, var(--danger) 8%, transparent)',
            color: 'var(--danger)',
          }}
          role="alert"
        >
          <span className="min-w-[160px] flex-1 break-words [overflow-wrap:anywhere]">{saveError}</span>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {conflictMtime !== null && (
              <ActionButton size="sm" tone="danger" disabled={saving} aria-busy={saving} onClick={() => { void performSave(true) }}>
                {saving ? '保存中…' : '强制覆盖'}
              </ActionButton>
            )}
            {missingOnDisk && (
              <ActionButton size="sm" tone="accent" disabled={saving} aria-busy={saving} onClick={() => { void performSave({ recreateIfMissing: true }) }}>
                {saving ? '保存中…' : '重新保存'}
              </ActionButton>
            )}
            <IconButton label="关闭保存错误" size={24} disabled={saving} onClick={() => { setSaveError(null); setMissingOnDisk(false) }}>
              <X size={12} />
            </IconButton>
          </div>
        </div>
      )}
    </div>
  )
}
