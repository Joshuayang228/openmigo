import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Check, Copy, ExternalLink, PanelLeftClose, PanelLeftOpen } from 'lucide-react'
import type { WorkspaceChatFocus } from '../../../shared/types'
import { FileBrowser, readFilePreview, type FileBrowserPreviewData, type FileBrowserPreviewFile } from '../../FileBrowser'
import { IconButton } from '../../foundation/IconButton'
import { ActionButton } from '../../foundation/ActionButton'
import { TabStrip } from '../../foundation/TabStrip'
import { AnnotationQueueDrawer } from './preview/AnnotationQueueDrawer'
import { UnsavedChangesModal } from './preview/UnsavedChangesModal'
import { formatAnnotationQueueForChat, type AnnotationQueueItem } from './preview/annotation-format'
import {
  addWorkspaceAnnotation,
  clearAllFileAnnotateModes,
  clearFileAnnotateMode,
  clearWorkspaceAnnotations,
  removeWorkspaceAnnotation,
  useWorkspaceAnnotations,
} from './preview/annotation-store'

export type WorkspaceFileSaveHandler = (opts?: { force?: boolean; recreateIfMissing?: boolean }) => Promise<{ ok: boolean; error?: string; code?: string }>

export interface ExternalFileNotice {
  path: string
  kind: 'changed' | 'deleted'
}

export function isSameWorkspacePath(a: string, b: string): boolean {
  if (a === b) return true
  const normA = a.replace(/\\/g, '/').replace(/\/+$/, '')
  const normB = b.replace(/\\/g, '/').replace(/\/+$/, '')
  if (normA === normB) return true
  // Windows 盘符路径（如 C:/... 或 D:/...）大小写不敏感
  if (/^[a-zA-Z]:\//.test(normA) && /^[a-zA-Z]:\//.test(normB)) {
    return normA.toLowerCase() === normB.toLowerCase()
  }
  return false
}

const DELETED_FILE_ERROR_MESSAGE = '该文件在磁盘上已不存在（可能已被删除或移走）。你可以关闭标签，或在恢复文件后重新读取。'

export interface PendingUnsavedGuard {
  paths: string[]
  actionLabel: string
  onProceed: () => void
  saving: boolean
  error: string | null
}

export interface WorkspaceFilesStateOptions {
  projectPath: string | null
  previewData?: FileBrowserPreviewData
  onContextChange?: (focus: WorkspaceChatFocus | undefined) => void
  onTakeToChat?: (opts: { text: string; directSend?: boolean }) => void
}

/**
 * 背景：融合版 1 把已打开的文档直接上浮到右坞顶栏并与文件浏览/批注状态解耦复用；旧版组件内部状态外部无法感知。
 * 设计意图：抽离 useWorkspaceFilesState 统一管理打开文档列表、最近访问顺序（recentOrder）、竞态安全异步读取与跨文件批注草稿篮。
 * 关键约束：同一路径后发先至读取不得被旧请求覆盖；关闭文档立即令在途请求失效；activeFile 派生焦点同步不可延迟到完成回调。
 */
export function useWorkspaceFilesState({
  projectPath,
  previewData,
  onContextChange,
  onTakeToChat,
}: WorkspaceFilesStateOptions) {
  const initial = previewData?.initialPath ? previewData.files[previewData.initialPath] : undefined
  const [files, setFiles] = useState<FileBrowserPreviewFile[]>(() => (initial ? [initial] : []))
  const [activePath, setActivePath] = useState<string | null>(() => initial?.path ?? null)
  const [recentOrder, setRecentOrder] = useState<string[]>(() => (initial ? [initial.path] : []))
  const annotationQueue = useWorkspaceAnnotations()
  const [copiedPath, setCopiedPath] = useState<string | null>(null)
  const [dirtyPaths, setDirtyPaths] = useState<string[]>([])
  const [externalNotices, setExternalNotices] = useState<Record<string, 'changed' | 'deleted'>>({})
  const [restoringDeleted, setRestoringDeleted] = useState(false)
  const [restoreError, setRestoreError] = useState<{ path: string; message: string } | null>(null)
  const [pendingGuard, setPendingGuard] = useState<PendingUnsavedGuard | null>(null)
  const filesRef = useRef(files)
  const activePathRef = useRef(activePath)
  const recentOrderRef = useRef(recentOrder)
  const dirtyPathsRef = useRef(dirtyPaths)
  const externalNoticesRef = useRef(externalNotices)
  const restoringDeletedRef = useRef(false)
  const saveHandlersRef = useRef(new Map<string, WorkspaceFileSaveHandler>())
  filesRef.current = files
  activePathRef.current = activePath
  recentOrderRef.current = recentOrder
  dirtyPathsRef.current = dirtyPaths
  externalNoticesRef.current = externalNotices

  const requests = useRef(new Map<string, number>())
  const sequence = useRef(0)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    requests.current.clear()
    clearTimeout(copyTimer.current)
    const nextInitial = previewData?.initialPath ? previewData.files[previewData.initialPath] : undefined
    const nextFiles = nextInitial ? [nextInitial] : []
    const nextPath = nextInitial?.path ?? null
    const nextOrder = nextInitial ? [nextInitial.path] : []
    filesRef.current = nextFiles
    activePathRef.current = nextPath
    recentOrderRef.current = nextOrder
    setFiles(nextFiles)
    setActivePath(nextPath)
    setRecentOrder(nextOrder)
    clearWorkspaceAnnotations()
    clearAllFileAnnotateModes()
    setCopiedPath(null)
    setDirtyPaths([])
    setExternalNotices({})
    restoringDeletedRef.current = false
    setRestoringDeleted(false)
    setRestoreError(null)
    setPendingGuard(null)
    saveHandlersRef.current.clear()
  }, [projectPath, previewData])

  // 存在未保存修改时阻断窗口直接退出/刷新，联动主进程 will-prevent-unload 钩子防止静默丢稿
  useEffect(() => {
    if (previewData || dirtyPaths.length === 0) return
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [previewData, dirtyPaths.length])

  useEffect(() => () => {
    requests.current.clear()
    clearTimeout(copyTimer.current)
  }, [])

  const selectPath = useCallback((path: string | null) => {
    activePathRef.current = path
    setActivePath(path)
    if (path) {
      const nextOrder = [path, ...recentOrderRef.current.filter((item) => item !== path)]
      recentOrderRef.current = nextOrder
      setRecentOrder(nextOrder)
    }
  }, [])

  const openFile = useCallback((path: string, retry = false, opts?: { focus?: boolean; forceDiscardDirty?: boolean }) => {
    if (opts?.focus !== false) selectPath(path)
    const existing = filesRef.current.find((file) => file.path === path)
    if (existing && existing.kind !== 'error' && !retry) {
      return
    }
    // 保护未保存脏草稿：来自聊天链接/外部监听的重载不得静默清空未保存编辑
    if (existing && dirtyPathsRef.current.includes(path) && !opts?.forceDiscardDirty) {
      setExternalNotices((current) => (current[path] === 'deleted' ? current : { ...current, [path]: 'changed' }))
      return
    }
    if (opts?.forceDiscardDirty) {
      setDirtyPaths((current) => current.filter((item) => item !== path))
      setExternalNotices((current) => {
        if (!(path in current)) return current
        const next = { ...current }
        delete next[path]
        return next
      })
    }
    const request = ++sequence.current
    requests.current.set(path, request)
    setFiles((current) => {
      const next = current.some((file) => file.path === path)
        ? current.map((file) => (file.path === path ? { path, kind: 'loading' as const } : file))
        : [...current, { path, kind: 'loading' as const }]
      filesRef.current = next
      return next
    })
    void readFilePreview(path, previewData).then((result) => {
      if (requests.current.get(path) !== request) return
      requests.current.delete(path)
      setFiles((latest) => {
        const next = latest.map((file) => (file.path === path ? result : file))
        filesRef.current = next
        return next
      })
    })
  }, [previewData, selectPath])

  const watchedPathsKey = files.map((file) => file.path).join('\0')

  useEffect(() => {
    if (previewData || !window.electronAPI?.project.onFileChanged) return
    const unsubscribe = window.electronAPI.project.onFileChanged((event) => {
      const matched = filesRef.current.find((file) => isSameWorkspacePath(file.path, event.filePath))
      if (!matched) return
      const targetPath = matched.path
      const isDirty = dirtyPathsRef.current.includes(targetPath)
      if (event.kind === 'deleted') {
        if (isDirty) {
          // 存在未保存草稿时保留编辑器与内存内容，仅提示文件已被删除/移走
          setExternalNotices((current) => ({ ...current, [targetPath]: 'deleted' }))
        } else {
          requests.current.delete(targetPath)
          setExternalNotices((current) => {
            if (!(targetPath in current)) return current
            const next = { ...current }
            delete next[targetPath]
            return next
          })
          setFiles((latest) => {
            const next = latest.map((file) => (
              file.path === targetPath
                ? { path: targetPath, kind: 'error' as const, errorCode: 'NOT_FOUND' as const, message: DELETED_FILE_ERROR_MESSAGE }
                : file
            ))
            filesRef.current = next
            return next
          })
        }
        return
      }
      if (isDirty) {
        setRestoreError((current) => (current?.path === targetPath ? null : current))
        setExternalNotices((current) => ({ ...current, [targetPath]: 'changed' }))
      } else {
        openFile(targetPath, true, { focus: false })
      }
    })
    const paths = watchedPathsKey ? watchedPathsKey.split('\0') : []
    void Promise.all(paths.map((path) => window.electronAPI?.project.watchFile(path)))
    return () => {
      unsubscribe()
      void Promise.all(paths.map((path) => window.electronAPI?.project.unwatchFile(path)))
    }
  }, [previewData, openFile, watchedPathsKey])

  const registerSaveHandler = useCallback((path: string, handler: WorkspaceFileSaveHandler | null) => {
    if (handler) saveHandlersRef.current.set(path, handler)
    else saveHandlersRef.current.delete(path)
  }, [])

  const forceCloseFile = useCallback((path: string) => {
    requests.current.delete(path)
    saveHandlersRef.current.delete(path)
    clearFileAnnotateMode(path)
    const remaining = filesRef.current.filter((file) => file.path !== path)
    const nextOrder = recentOrderRef.current.filter((item) => item !== path)
    const nextActive = activePathRef.current === path
      ? (nextOrder[0] ?? remaining.at(-1)?.path ?? null)
      : activePathRef.current
    filesRef.current = remaining
    recentOrderRef.current = nextOrder
    activePathRef.current = nextActive
    setFiles(remaining)
    setRecentOrder(nextOrder)
    setActivePath(nextActive)
    setDirtyPaths((current) => current.filter((item) => item !== path))
    setExternalNotices((current) => {
      if (!(path in current)) return current
      const next = { ...current }
      delete next[path]
      return next
    })
    setRestoreError((current) => (current?.path === path ? null : current))
  }, [])

  const requestGuard = useCallback((targetPaths: string[], actionLabel: string, onProceed: () => void) => {
    const dirtyTargets = targetPaths.filter((p) => dirtyPathsRef.current.includes(p))
    if (dirtyTargets.length === 0) {
      onProceed()
      return
    }
    setPendingGuard({
      paths: dirtyTargets,
      actionLabel,
      onProceed,
      saving: false,
      error: null,
    })
  }, [])

  const resolveGuardSave = useCallback(async () => {
    if (!pendingGuard || pendingGuard.saving) return
    setPendingGuard((prev) => (prev ? { ...prev, saving: true, error: null } : null))
    try {
      for (const filePath of pendingGuard.paths) {
        const handler = saveHandlersRef.current.get(filePath)
        if (!handler) continue
        // 已知磁盘删除且用户在确认弹窗明确选择「保存并继续」时，只发起「仅重建」写入（recreateIfMissing），
        // 若磁盘恰好重现同名新文件则由主进程返回 CONFLICT 阻止静默覆盖；外部修改冲突（changed）绝不静默 force。
        const recreateDeleted = externalNoticesRef.current[filePath] === 'deleted'
        const result = await handler(recreateDeleted ? { recreateIfMissing: true } : undefined)
        if (!result.ok) {
          if (recreateDeleted && result.code === 'CONFLICT') {
            setExternalNotices((current) => ({ ...current, [filePath]: 'changed' }))
            setRestoreError((current) => (current?.path === filePath ? null : current))
          }
          setPendingGuard((prev) => (prev ? { ...prev, saving: false, error: result.error || '保存失败，请检查文件是否被其他应用占用' } : null))
          return
        }
        if (recreateDeleted) {
          setExternalNotices((current) => {
            if (!(filePath in current)) return current
            const next = { ...current }
            delete next[filePath]
            return next
          })
          setRestoreError((current) => (current?.path === filePath ? null : current))
        }
      }
      const proceed = pendingGuard.onProceed
      setPendingGuard(null)
      proceed()
    } catch (err) {
      const message = err instanceof Error ? err.message : '保存失败，请检查文件是否被其他应用占用'
      setPendingGuard((prev) => (prev ? { ...prev, saving: false, error: message } : null))
    }
  }, [pendingGuard])

  const resolveGuardDiscard = useCallback(() => {
    if (!pendingGuard || pendingGuard.saving) return
    const discarded = new Set(pendingGuard.paths)
    const proceed = pendingGuard.onProceed
    setDirtyPaths((current) => current.filter((item) => !discarded.has(item)))
    setPendingGuard(null)
    proceed()
  }, [pendingGuard])

  const cancelGuard = useCallback(() => {
    setPendingGuard((prev) => (prev && !prev.saving ? null : prev))
  }, [])

  const closeFile = useCallback((path: string) => {
    requestGuard([path], '关闭文档', () => forceCloseFile(path))
  }, [requestGuard, forceCloseFile])

  const dismissExternalNotice = useCallback((path: string) => {
    setExternalNotices((current) => {
      if (!(path in current)) return current
      const next = { ...current }
      delete next[path]
      return next
    })
    setRestoreError((current) => (current?.path === path ? null : current))
  }, [])

  const markDirty = useCallback((path: string, dirty: boolean) => {
    setDirtyPaths((current) => dirty
      ? current.includes(path) ? current : [...current, path]
      : current.filter((item) => item !== path))
    if (!dirty) {
      setExternalNotices((current) => {
        if (current[path] !== 'deleted') return current
        const next = { ...current }
        delete next[path]
        return next
      })
    }
  }, [])

  const saveDeletedDraft = useCallback(async (path: string) => {
    const handler = saveHandlersRef.current.get(path)
    if (!handler || restoringDeletedRef.current) return
    restoringDeletedRef.current = true
    setRestoringDeleted(true)
    setRestoreError((current) => (current?.path === path ? null : current))
    try {
      const result = await handler({ recreateIfMissing: true })
      if (result.ok) {
        dismissExternalNotice(path)
      } else if (result.code === 'CONFLICT') {
        setExternalNotices((current) => ({ ...current, [path]: 'changed' }))
        setRestoreError({ path, message: result.error || '原路径已重新出现新文件，未自动覆盖，请先决定加载磁盘最新或强制覆盖' })
      } else {
        setRestoreError({ path, message: result.error || '保存失败，请重试或检查目标路径权限' })
      }
    } catch {
      setRestoreError({ path, message: '保存失败，请重试或检查目标路径权限' })
    } finally {
      restoringDeletedRef.current = false
      setRestoringDeleted(false)
    }
  }, [dismissExternalNotice])

  const activeFile = files.find((file) => file.path === activePath) ?? null
  const activeExternalNotice: ExternalFileNotice | null = activePath && externalNotices[activePath]
    ? { path: activePath, kind: externalNotices[activePath] }
    : null

  const handleCopyActiveFile = useCallback(async () => {
    if (!activeFile || activeFile.kind !== 'text') return
    try {
      await navigator.clipboard.writeText(activeFile.content)
      setCopiedPath(activeFile.path)
      clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => {
        setCopiedPath((current) => (current === activeFile.path ? null : current))
      }, 1200)
    } catch { /* ignore */ }
  }, [activeFile])

  const handleOpenActiveExternal = useCallback(async () => {
    if (previewData || !activeFile?.path) return
    await window.electronAPI?.project.openExternal?.(activeFile.path)
  }, [previewData, activeFile])

  const handleQueueAnnotation = onTakeToChat
    ? (item: Omit<AnnotationQueueItem, 'id' | 'createdAt'>) => {
        addWorkspaceAnnotation(item)
      }
    : undefined

  const removeQueuedAnnotation = useCallback((id: string) => {
    removeWorkspaceAnnotation(id)
  }, [])

  const clearAnnotationQueue = useCallback(() => {
    clearWorkspaceAnnotations()
  }, [])

  const handleSendQueue = useCallback(() => {
    if (!onTakeToChat || annotationQueue.length === 0) return
    const merged = formatAnnotationQueueForChat(annotationQueue)
    if (merged) onTakeToChat({ text: merged, directSend: true })
    clearWorkspaceAnnotations()
  }, [onTakeToChat, annotationQueue])

  // 背景：后台读取可能晚于当前文件完成；由选中项派生而非由每次完成回调发布，缓存切换与关闭也必须同步上下文。
  useEffect(() => {
    onContextChange?.(activeFile
      ? { kind: 'file', path: activeFile.path, content: activeFile.kind === 'text' ? activeFile.content.slice(0, 12_000) : '' }
      : undefined)
  }, [activeFile, onContextChange])

  return {
    files,
    activePath,
    recentOrder,
    activeFile,
    annotationQueue,
    copiedPath,
    selectPath,
    openFile,
    closeFile,
    forceCloseFile,
    handleCopyActiveFile,
    handleOpenActiveExternal,
    handleQueueAnnotation,
    removeQueuedAnnotation,
    clearAnnotationQueue,
    handleSendQueue,
    dirtyPaths,
    externalNotices,
    externalNotice: activeExternalNotice,
    dismissExternalNotice,
    restoringDeleted,
    restoreError: activePath && restoreError?.path === activePath ? restoreError.message : null,
    saveDeletedDraft,
    externalChangedPath: activeExternalNotice?.path ?? null,
    setExternalChangedPath: (path: string | null) => {
      if (!path) {
        if (activePath) dismissExternalNotice(activePath)
        return
      }
      setExternalNotices((current) => ({ ...current, [path]: 'changed' }))
    },
    markDirty,
    registerSaveHandler,
    pendingGuard,
    requestGuard,
    resolveGuardSave,
    resolveGuardDiscard,
    cancelGuard,
  }
}

type WorkspaceFilesState = ReturnType<typeof useWorkspaceFilesState>

interface WorkspaceFilesPanelProps {
  projectPath: string | null
  previewData?: FileBrowserPreviewData
  onContextChange?: (focus: WorkspaceChatFocus | undefined) => void
  onTakeToChat?: (opts: { text: string; directSend?: boolean }) => void
  /** 由上层融合顶栏托管标签与目录抽屉开关时传入共享状态 */
  externalState?: WorkspaceFilesState
  /** 为 true 时隐藏面板内置标签条，由外部融合顶栏承载 */
  headless?: boolean
  /** 当前面板在右坞中是否处于激活可见状态（控制全局批注快捷键归属，默认 true） */
  active?: boolean
  drawerOpen?: boolean
  onDrawerOpenChange?: (open: boolean) => void
}

/** 项目切换建立新的文件工作区，旧请求和旧预览不能跨项目继续显示。 */
export function WorkspaceFilesPanel(props: WorkspaceFilesPanelProps) {
  if (props.externalState) {
    return <FilesWorkspaceContent {...props} state={props.externalState} />
  }
  return <StandaloneFilesWorkspace key={props.projectPath ?? 'isolated'} {...props} />
}

function StandaloneFilesWorkspace(props: WorkspaceFilesPanelProps) {
  const state = useWorkspaceFilesState({
    projectPath: props.projectPath,
    previewData: props.previewData,
    onContextChange: props.onContextChange,
    onTakeToChat: props.onTakeToChat,
  })
  return <FilesWorkspaceContent {...props} state={state} />
}

/**
 * 背景：用户原来需要在 32% 常驻分屏树和双层套娃 Tab 中阅读文件，既截断长中文文件名又压窄文档与表格。
 * 设计意图：未开文件时 100% 全宽浏览目录；点开文件后进入 100% 全宽阅读纸面，目录降维为按需滑出的悬浮抽屉，选完自动收起。
 * 关键约束：代码文件已有 CodeBlock 内置复制按钮，顶部动作不再重复渲染第二个复制；抽屉支持点遮罩与 Escape 关闭。
 */
function FilesWorkspaceContent({
  projectPath,
  previewData,
  onTakeToChat,
  state,
  headless = false,
  active = true,
  drawerOpen: controlledDrawerOpen,
  onDrawerOpenChange,
}: WorkspaceFilesPanelProps & { state: WorkspaceFilesState }) {
  const [internalDrawerOpen, setInternalDrawerOpen] = useState(false)
  const drawerOpen = controlledDrawerOpen ?? internalDrawerOpen
  const setDrawerOpen = useCallback((next: boolean) => {
    if (onDrawerOpenChange) onDrawerOpenChange(next)
    else setInternalDrawerOpen(next)
  }, [onDrawerOpenChange])

  const prefix = useId()
  const {
    files,
    activePath,
    activeFile,
    annotationQueue,
    copiedPath,
    selectPath,
    openFile,
    closeFile,
    handleCopyActiveFile,
    handleOpenActiveExternal,
    handleQueueAnnotation,
    removeQueuedAnnotation,
    clearAnnotationQueue,
    handleSendQueue,
    dirtyPaths,
    externalNotice,
    dismissExternalNotice,
    restoringDeleted,
    restoreError,
    saveDeletedDraft,
    markDirty,
    registerSaveHandler,
    pendingGuard,
    resolveGuardSave,
    resolveGuardDiscard,
    cancelGuard,
  } = state

  useEffect(() => {
    if (!drawerOpen || files.length === 0) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDrawerOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [drawerOpen, files.length, setDrawerOpen])

  const handleDirectSend = onTakeToChat
    ? (text: string) => onTakeToChat({ text, directSend: true })
    : undefined

  const handleSelectFromTree = (path: string) => {
    openFile(path)
    setDrawerOpen(false)
  }

  // CodeBlock 自带右上角复制按钮，代码文件外层不再重复显示第二个复制图标
  const canCopyMarkdown = Boolean(activeFile && activeFile.kind === 'text' && activeFile.languageHint === 'markdown')
  const canOpenExternal = Boolean(activeFile?.path && !previewData)

  return (
    <div className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col" data-testid="workspace-files-layout">
      {files.length === 0 ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="workspace-file-tree">
          <FileBrowser
            projectPath={projectPath}
            embedded
            mode="files"
            hideProjectHeader={headless}
            previewData={previewData}
            previewState={activeFile}
            onFileSelect={handleSelectFromTree}
            onClose={() => {}}
          />
        </div>
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="workspace-file-preview">
          {!headless && (
            <div className="flex h-10 shrink-0 select-none items-center gap-1 border-b px-2" style={{ borderColor: 'var(--border-subtle)' }}>
              <IconButton
                size={28}
                label={drawerOpen ? '收起文件目录' : '展开文件目录'}
                aria-expanded={drawerOpen}
                onClick={() => setDrawerOpen(!drawerOpen)}
                style={{ color: drawerOpen ? 'var(--accent-fg)' : 'var(--text-muted)' }}
              >
                {drawerOpen ? <PanelLeftClose size={14} /> : <PanelLeftOpen size={14} />}
              </IconButton>
              <TabStrip
                label="文件预览"
                itemTestId="workspace-file-preview-tab"
                activeId={activePath}
                items={files.map((file, index) => {
                  const base = file.path.split(/[/\\]/).pop() || file.path
                  const isDirty = dirtyPaths.includes(file.path)
                  return {
                    id: file.path,
                    label: isDirty ? `• ${base}` : base,
                    panelId: prefix + '-file-' + index,
                  }
                })}
                onSelect={selectPath}
                onClose={closeFile}
              />
              {(canCopyMarkdown || canOpenExternal) && (
                <div className="flex shrink-0 items-center gap-0.5 pl-1">
                  {canCopyMarkdown && activeFile && (
                    <IconButton
                      label="复制正文"
                      title={copiedPath === activeFile.path ? '已复制' : '复制正文'}
                      size={24}
                      style={{ color: copiedPath === activeFile.path ? 'var(--success)' : 'var(--text-muted)' }}
                      onClick={() => { void handleCopyActiveFile() }}
                    >
                      {copiedPath === activeFile.path ? <Check size={12} /> : <Copy size={12} />}
                    </IconButton>
                  )}
                  {canOpenExternal && (
                    <IconButton
                      label="用系统应用打开"
                      size={24}
                      style={{ color: 'var(--text-muted)' }}
                      onClick={() => { void handleOpenActiveExternal() }}
                    >
                      <ExternalLink size={12} />
                    </IconButton>
                  )}
                </div>
              )}
            </div>
          )}

          <AnnotationQueueDrawer
            items={annotationQueue}
            activeFilePath={activePath}
            shortcutActive={active}
            onRemove={removeQueuedAnnotation}
            onClear={clearAnnotationQueue}
            onSendAll={handleSendQueue}
          />

          {externalNotice && (
            <div
              role={externalNotice.kind === 'deleted' ? 'alert' : 'status'}
              className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b px-3 py-2 text-[12px] leading-5"
              style={{
                borderColor: 'var(--border-subtle)',
                background: externalNotice.kind === 'deleted' ? 'color-mix(in srgb, var(--danger) 10%, transparent)' : 'var(--warning-subtle)',
                color: 'var(--text-secondary)',
              }}
              data-testid="workspace-external-file-notice"
              data-notice-kind={externalNotice.kind}
            >
              <div className="min-w-[160px] flex-1 break-words [overflow-wrap:anywhere]">
                <span>
                  {externalNotice.kind === 'deleted'
                    ? `文件已被删除或移走：${externalNotice.path.split(/[/\\]/).pop()}（已保留未保存草稿）`
                    : `文件已被外部修改：${externalNotice.path.split(/[/\\]/).pop()}`}
                </span>
                {restoreError && (
                  <p className="mt-1 text-[11.5px]" style={{ color: 'var(--danger)' }}>
                    {restoreError}
                  </p>
                )}
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                {externalNotice.kind === 'deleted' ? (
                  <>
                    <ActionButton
                      size="sm"
                      tone="accent"
                      disabled={restoringDeleted}
                      aria-busy={restoringDeleted}
                      onClick={() => { void saveDeletedDraft(externalNotice.path) }}
                    >
                      {restoringDeleted ? '正在保存…' : '保存回原路径'}
                    </ActionButton>
                    <ActionButton size="sm" variant="plain" disabled={restoringDeleted} onClick={() => dismissExternalNotice(externalNotice.path)}>保留编辑</ActionButton>
                    <ActionButton size="sm" variant="plain" disabled={restoringDeleted} onClick={() => closeFile(externalNotice.path)}>关闭标签</ActionButton>
                  </>
                ) : (
                  <>
                    <ActionButton
                      size="sm"
                      tone="accent"
                      onClick={() => {
                        const target = externalNotice.path
                        dismissExternalNotice(target)
                        openFile(target, true, { forceDiscardDirty: true })
                      }}
                    >
                      加载磁盘最新
                    </ActionButton>
                    <ActionButton size="sm" variant="plain" onClick={() => dismissExternalNotice(externalNotice.path)}>保留我的编辑</ActionButton>
                  </>
                )}
              </div>
            </div>
          )}

          {files.map((file, index) => {
            const isCurrent = file.path === activePath
            return (
              <div
                key={file.path}
                id={!headless ? prefix + '-file-' + index : undefined}
                role={!headless ? 'tabpanel' : undefined}
                aria-label={!headless ? (file.path.split(/[/\\]/).pop() || file.path) : undefined}
                hidden={!isCurrent}
                className={isCurrent ? 'flex min-h-0 min-w-0 flex-1 flex-col' : 'hidden'}
              >
                <FileBrowser
                  projectPath={projectPath}
                  embedded
                  mode="preview"
                  hideProjectHeader
                  hidePreviewClose
                  hidePreviewHeader
                  previewData={previewData}
                  previewState={file}
                  onClose={() => closeFile(file.path)}
                  onPreviewStateChange={(next) => { if (!next) closeFile(file.path) }}
                  onRetry={() => openFile(file.path, true)}
                  onTakeToChat={handleDirectSend}
                  onQueueAnnotation={handleQueueAnnotation}
                  onDirtyChange={(dirty) => markDirty(file.path, dirty)}
                  onRegisterSaveHandler={(handler) => registerSaveHandler(file.path, handler)}
                />
              </div>
            )
          })}
        </div>
      )}

      {files.length > 0 && drawerOpen && (
        <>
          <div
            aria-hidden="true"
            className="absolute inset-0 z-[calc(var(--z-drawer)-1)] bg-black/15 transition-opacity"
            data-testid="workspace-file-drawer-backdrop"
            onClick={() => setDrawerOpen(false)}
          />
          <aside
            aria-label="文件目录抽屉"
            data-testid="workspace-file-tree-drawer"
            className="absolute inset-y-0 left-0 z-[var(--z-drawer)] flex w-[268px] max-w-[82%] flex-col border-r shadow-xl"
            style={{
              background: 'var(--bg-primary)',
              borderColor: 'var(--border-color)',
            }}
          >
            <div className="flex min-h-0 flex-1 flex-col" data-testid="workspace-file-tree">
              <FileBrowser
                projectPath={projectPath}
                embedded
                mode="files"
                hideProjectHeader
                previewData={previewData}
                previewState={activeFile}
                onFileSelect={handleSelectFromTree}
                onClose={() => setDrawerOpen(false)}
              />
            </div>
          </aside>
        </>
      )}

      <UnsavedChangesModal
        open={Boolean(pendingGuard)}
        filePaths={pendingGuard?.paths ?? []}
        actionLabel={pendingGuard?.actionLabel ?? '继续'}
        saving={pendingGuard?.saving}
        error={pendingGuard?.error}
        onSaveAndContinue={() => { void resolveGuardSave() }}
        onDiscardAndContinue={resolveGuardDiscard}
        onCancel={cancelGuard}
      />
    </div>
  )
}
