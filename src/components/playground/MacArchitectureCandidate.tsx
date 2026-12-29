/**
 * Mac 架构识别、原生版启动轻提示与关于页入口 Playground 隔离四态候选。
 *
 * 背景：施工合同 `docs/requirements/mac-architecture.md` 要求在回流正式界面前，先在 Playground
 *       以隔离样张验证正常、错装、关闭、异常四态及深浅主题与窄窗口布局，确保启动轻提示非阻塞、
 *       同版本关闭后不再打扰、与更新提示互斥/合并、关于页始终可查，且仅在用户点击后打开固定官方 Release 地址。
 * 设计意图：复用现有 Foundation 原语（`ActionButton`、`Badge`、`InlineNotice`、`SurfaceCard`、
 *           `SegmentedControl`）与设置卡片（`SettingCard`、`SettingRow`）及共享纯函数
 *           （`resolveRuntimeArchitecture`、`buildDiagnosticReport`、`formatPerformanceFeedbackMarkdown`），
 *           完全不触发任何 IPC、本地存储、系统浏览器或剪贴板副作用。
 * 关键约束：
 * - 零 `electronAPI`、零 `localStorage`、零 `window.open`、零 `navigator.clipboard`、零 `fetch`。
 * - 外链仅通过受控测试拦截器或纯内存态记录验证，绝不自动访问或伪造真实下载。
 * - 不修改任何正式 UI 组件默认行为。
 */

import { type CSSProperties, useCallback, useMemo, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  HelpCircle,
  Info,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react'
import {
  APP_HEALTH_LIMITS,
  appHealthSummarySchema,
  formatPerformanceFeedbackMarkdown,
} from '../../shared/app-health'
import { LAYOUT_CLASSES } from '../../shared/content-layout'
import { buildDiagnosticReport } from '../../shared/diagnostic-report'
import {
  formatHardwareArchLabel,
  formatProcessArchLabel,
  formatTranslationStatusLabel,
  isAllowedOfficialReleaseUrl,
  MAC_ARM64_MANUAL_REPLACEMENT_STEPS,
  MAC_CHIP_IDENTIFY_HINT,
  OPENMIGO_OFFICIAL_RELEASES_URL,
  resolveRuntimeArchitecture,
  type RuntimeArchitectureInfo,
} from '../../shared/mac-architecture'
import { ActionButton } from '../foundation/ActionButton'
import { Badge } from '../foundation/Badge'
import { InlineNotice } from '../foundation/InlineNotice'
import { SegmentedControl } from '../foundation/SegmentedControl'
import { SurfaceCard } from '../foundation/SurfaceCard'
import { SettingCard, SettingRow, SettingSwitch } from '../settings/SettingsFields'

export type MacArchCandidateScene = 'normal' | 'mismatched' | 'dismissed' | 'abnormal'
export type MacArchAbnormalMode = 'arch_unknown' | 'missing_or_open_failed'

const SCENE_OPTIONS: readonly { id: MacArchCandidateScene; label: string }[] = [
  { id: 'normal', label: '正常' },
  { id: 'mismatched', label: '错装' },
  { id: 'dismissed', label: '关闭' },
  { id: 'abnormal', label: '异常' },
]

const ABNORMAL_OPTIONS: readonly { id: MacArchAbnormalMode; label: string }[] = [
  { id: 'arch_unknown', label: '状态未知' },
  { id: 'missing_or_open_failed', label: '缺包 / 打开失败' },
]

export interface MacArchitectureCandidateProps {
  panelStyle?: CSSProperties
  initialScene?: MacArchCandidateScene
  /** 隔离验收外链拦截器：仅验证用户点击后打开的官方白名单 URL，绝不拉起真实系统浏览器。 */
  onOpenExternalInterceptor?: (url: string) => Promise<{ ok: boolean; error?: string }>
}

interface ActionFeedback {
  tone: 'info' | 'success' | 'warning' | 'danger'
  text: string
  url?: string
}

function buildSceneArch(
  scene: MacArchCandidateScene,
  abnormalMode: MacArchAbnormalMode,
  appVersion: string,
): RuntimeArchitectureInfo {
  if (scene === 'normal') {
    return resolveRuntimeArchitecture({
      appVersion,
      platform: 'darwin',
      processArch: 'arm64',
      runningUnderARM64Translation: false,
    })
  }
  if (scene === 'mismatched' || scene === 'dismissed') {
    return resolveRuntimeArchitecture({
      appVersion,
      platform: 'darwin',
      processArch: 'x64',
      runningUnderARM64Translation: true,
    })
  }
  if (abnormalMode === 'arch_unknown') {
    return resolveRuntimeArchitecture({
      appVersion,
      platform: 'darwin',
      processArch: 'x64',
      runningUnderARM64Translation: undefined,
      runningUnderARM64TranslationError: true,
    })
  }
  return resolveRuntimeArchitecture({
    appVersion,
    platform: 'darwin',
    processArch: 'x64',
    runningUnderARM64Translation: true,
  })
}

export function MacArchitectureCandidate({
  panelStyle,
  initialScene = 'mismatched',
  onOpenExternalInterceptor,
}: MacArchitectureCandidateProps) {
  const [scene, setScene] = useState<MacArchCandidateScene>(initialScene)
  const [abnormalMode, setAbnormalMode] = useState<MacArchAbnormalMode>('arch_unknown')
  const [simulatedVersion, setSimulatedVersion] = useState<string>('0.1.13')
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(
    initialScene === 'dismissed' ? '0.1.13' : null,
  )
  const [updatePromptCoexists, setUpdatePromptCoexists] = useState(false)
  const [showManualSteps, setShowManualSteps] = useState(false)
  const [showDiagnosticPreview, setShowDiagnosticPreview] = useState(false)
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null)
  const [openingUrl, setOpeningUrl] = useState(false)

  const handleSelectScene = (nextScene: MacArchCandidateScene) => {
    setScene(nextScene)
    setSimulatedVersion('0.1.13')
    setDismissedVersion(nextScene === 'dismissed' ? '0.1.13' : null)
    setUpdatePromptCoexists(false)
    setShowManualSteps(false)
    setFeedback(null)
  }

  const archInfo = useMemo(
    () => buildSceneArch(scene, abnormalMode, simulatedVersion),
    [scene, abnormalMode, simulatedVersion],
  )

  const isDismissedForCurrentVersion = dismissedVersion === archInfo.appVersion
  const shouldShowStartupBanner =
    archInfo.shouldPromptNativeArm64
    && scene !== 'abnormal'
    && !isDismissedForCurrentVersion
    && !updatePromptCoexists

  const primaryManualUrl = useMemo(() => {
    if (scene === 'abnormal' && abnormalMode === 'arch_unknown') {
      return archInfo.officialReleasesUrl
    }
    return archInfo.sameVersionArm64DmgUrl ?? archInfo.sameVersionReleasePageUrl
  }, [scene, abnormalMode, archInfo])

  const triggerManualDownload = useCallback(async (targetUrl: string, label: string) => {
    if (!isAllowedOfficialReleaseUrl(targetUrl)) {
      setFeedback({
        tone: 'danger',
        text: '下载地址未通过官方白名单校验，已阻止打开。',
      })
      return
    }
    setOpeningUrl(true)
    try {
      const injected = onOpenExternalInterceptor
        ?? (typeof window !== 'undefined'
          ? (window as unknown as {
            __macArchOpenExternalInterceptor?: (url: string) => Promise<{ ok: boolean; error?: string }>
          }).__macArchOpenExternalInterceptor
          : undefined)

      if (scene === 'abnormal' && abnormalMode === 'missing_or_open_failed') {
        if (injected) {
          await injected(targetUrl)
        }
        setFeedback({
          tone: 'danger',
          text: '无法拉起系统浏览器打开官方下载地址，请复制下方固定官方链接后在浏览器手动下载并替换应用。',
          url: targetUrl,
        })
        return
      }

      if (injected) {
        const res = await injected(targetUrl)
        if (!res.ok) {
          setFeedback({
            tone: 'danger',
            text: res.error || '无法打开官方下载地址，请复制下方固定官方链接手动下载。',
            url: targetUrl,
          })
          return
        }
      }

      setFeedback({
        tone: 'success',
        text: `已按你的点击准备打开「${label}」（隔离预览，未触发真实系统浏览器）。`,
        url: targetUrl,
      })
    } finally {
      setOpeningUrl(false)
    }
  }, [abnormalMode, onOpenExternalInterceptor, scene])

  const handleSimulatedCopyUrl = (url: string) => {
    setFeedback({
      tone: 'info',
      text: '已记录隔离复制链接（预览模式不写入系统剪贴板）。',
      url,
    })
  }

  const diagnosticMarkdown = useMemo(() => {
    const summary = appHealthSummarySchema.parse({
      schemaVersion: 1,
      scope: 'last_5m',
      monitoringStatus: 'disabled',
      severity: 'insufficient_data',
      relativeWindowSec: 0,
      appVersion: archInfo.appVersion,
      osPlatform: archInfo.osPlatform,
      osMajorVersion: '15',
      hardwareArch: archInfo.hardwareArch,
      processArch: archInfo.processArch,
      translationStatus: archInfo.translationStatus,
      gpuCompositing: 'unknown',
      startupStage: 'ready',
      uncoveredStartupWindowMs: null,
      processMetrics: [],
      mainEventLoop: { lagP50Ms: null, lagP95Ms: null, lagMaxMs: null, blockingEventCount: 0 },
      rendererMetrics: {
        capabilityAvailable: false,
        longTaskCount: 0,
        longTaskP95Ms: null,
        longTaskMaxMs: null,
        inputDelayP50Ms: null,
        inputDelayP95Ms: null,
        inputDelayMaxMs: null,
        paintDelayP95Ms: null,
        blockingIncidentCount: 0,
        coldStartFirstClickMs: null,
      },
      ipcMetrics: [],
      historyProjection: {
        state: 'unavailable',
        windowSec: 300,
        llmRequestCount: 0,
        llmErrorCount: 0,
        llmDurationP50Ms: null,
        llmDurationP95Ms: null,
        toolCallCount: 0,
        toolErrorCount: 0,
        toolDurationP95Ms: null,
        compressCount: 0,
      },
      memoryTrend: {
        status: 'insufficient_data',
        comparableIdleWindows: 0,
        firstMedianMiB: null,
        latestMedianMiB: null,
        deltaMiB: null,
        deltaPercent: null,
      },
      diagnosis: {
        observedFacts: [{ code: 'monitoring_disabled' }],
        possibleCauses: [{ code: 'insufficient_evidence_to_locate', relation: 'suspected', confidence: 'low' }],
        missingEvidence: ['monitoring_paused_or_disabled'],
        suggestions: ['enable_monitoring_to_diagnose'],
      },
      bufferStats: {
        usedBytes: 0,
        maxBytes: APP_HEALTH_LIMITS.maxRingBufferBytes,
        sampleCount: 0,
        evictedCount: 0,
        sampleIntervalMs: APP_HEALTH_LIMITS.defaultProcessSampleIntervalMs,
      },
    })
    const perfBlock = formatPerformanceFeedbackMarkdown(summary)
    const generalBlock = buildDiagnosticReport({
      appVersion: archInfo.appVersion,
      isPackaged: true,
      platform: 'darwin',
      hardwareArch: archInfo.hardwareArch,
      processArch: archInfo.processArch,
      translationStatus: archInfo.translationStatus,
      activeRoleId: 'lin',
      modelBaseUrl: 'https://api.openai.com/v1',
      modelName: 'gpt-4o',
      webSearchProvider: 'deepseek',
      autonomousLifeEnabled: true,
    })
    return `${generalBlock}\n\n---\n\n${perfBlock}`
  }, [archInfo])

  const statusBadgeProps = useMemo((): { tone: 'success' | 'accent' | 'danger' | 'neutral'; label: string } => {
    if (archInfo.macStatus === 'native_arm64') return { tone: 'success', label: '原生 Apple 芯片' }
    if (archInfo.macStatus === 'native_x64') return { tone: 'success', label: '原生 Intel' }
    if (archInfo.macStatus === 'rosetta_x64_on_arm64') return { tone: 'accent', label: 'Rosetta 2 转译' }
    return { tone: 'neutral', label: '架构状态未知' }
  }, [archInfo.macStatus])

  return (
    <div
      className={LAYOUT_CLASSES.section}
      style={panelStyle}
      data-testid="mac-arch-candidate"
      data-scene={scene}
    >
      {/* 场景切换器（Playground 专用隔离控制器） */}
      <SurfaceCard padding="md" className="space-y-3" data-testid="mac-arch-controls">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              架构场景
            </span>
            <div
              className="flex flex-wrap gap-1"
              data-playground-switcher
              role="tablist"
              aria-label="Mac 架构场景"
              data-testid="mac-arch-scene-switcher"
            >
              {SCENE_OPTIONS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={scene === item.id}
                  data-selected={scene === item.id ? 'true' : undefined}
                  data-testid={`mac-arch-scene-${item.id}`}
                  onClick={() => handleSelectScene(item.id)}
                  className="settings-option px-2.5 py-1 text-[11.5px]"
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          <Badge tone={statusBadgeProps.tone}>
            <Cpu size={11} className="mr-1 shrink-0" aria-hidden="true" />
            {statusBadgeProps.label}
          </Badge>
        </div>

        {scene === 'abnormal' && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3" style={{ borderColor: 'var(--border-subtle)' }}>
            <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>异常子场景</span>
            <SegmentedControl
              ariaLabel="异常子场景"
              items={ABNORMAL_OPTIONS}
              value={abnormalMode}
              onChange={(val) => {
                setAbnormalMode(val as MacArchAbnormalMode)
                setFeedback(null)
              }}
            />
          </div>
        )}

        {(scene === 'mismatched' || scene === 'dismissed') && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3" style={{ borderColor: 'var(--border-subtle)' }}>
            <div className="min-w-0 flex-1">
              <SettingSwitch
                checked={updatePromptCoexists}
                label="模拟同时收到新版本更新提示"
                description="开启后验证与更新提示合并/互斥，不出现双弹窗叠加。"
                onChange={setUpdatePromptCoexists}
                testId="mac-arch-toggle-update-coexist"
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <ActionButton
                size="sm"
                onClick={() => {
                  setSimulatedVersion((prev) => (prev === '0.1.13' ? '0.1.14' : '0.1.13'))
                  setFeedback(null)
                }}
                data-testid="mac-arch-toggle-version"
              >
                <RefreshCw size={12} aria-hidden="true" />
                模拟版本：v{simulatedVersion}
              </ActionButton>
              {isDismissedForCurrentVersion && (
                <ActionButton
                  size="sm"
                  onClick={() => {
                    setDismissedVersion(null)
                    setFeedback(null)
                  }}
                  data-testid="mac-arch-reset-dismiss"
                >
                  恢复本版本提示
                </ActionButton>
              )}
            </div>
          </div>
        )}
      </SurfaceCard>

      {/* 区域一：首屏就绪后的非阻塞启动轻提示区域 */}
      <section className="space-y-2.5" aria-label="首屏启动轻提示预览" data-testid="mac-arch-startup-preview">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="m-0 text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            首屏启动轻提示（非阻塞）
          </h3>
          <span className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            当前版本 v{archInfo.appVersion}
          </span>
        </div>

        {shouldShowStartupBanner && (
          <div
            role="status"
            data-testid="mac-arch-startup-banner"
            className="flex flex-col gap-3 rounded-[var(--radius-md)] border px-3.5 py-3 lg:flex-row lg:items-center lg:justify-between"
            style={{
              borderColor: 'color-mix(in srgb, var(--warning) 35%, var(--border-subtle))',
              background: 'color-mix(in srgb, var(--warning) 8%, var(--bg-secondary))',
            }}
          >
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-2 text-[13px] font-medium leading-snug" style={{ color: 'var(--text-primary)' }}>
                <Cpu size={14} className="shrink-0" style={{ color: 'var(--warning)' }} aria-hidden="true" />
                <span>当前运行的是 Intel 版 OpenMigo（Rosetta 2 转译）</span>
              </div>
              <p className="m-0 text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                你的 Mac 使用 Apple 芯片。换用原生版后，无需再通过 Rosetta 转译。
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <ActionButton
                size="sm"
                tone="accent"
                variant="solid"
                disabled={openingUrl}
                onClick={() => { void triggerManualDownload(primaryManualUrl, `OpenMigo v${archInfo.appVersion} Apple 芯片版`) }}
                data-testid="mac-arch-banner-download"
              >
                <Download size={12} aria-hidden="true" />
                下载 Apple 芯片版
              </ActionButton>
              <ActionButton
                size="sm"
                onClick={() => setShowManualSteps((v) => !v)}
                data-testid="mac-arch-banner-steps-toggle"
              >
                替换说明
              </ActionButton>
              <ActionButton
                size="sm"
                variant="plain"
                onClick={() => {
                  setDismissedVersion(archInfo.appVersion)
                  setFeedback({
                    tone: 'info',
                    text: `已关闭 v${archInfo.appVersion} 的启动提示；同版本重启后不再打扰，可随时在「关于 OpenMigo」查看。`,
                  })
                }}
                data-testid="mac-arch-banner-dismiss"
              >
                <X size={12} aria-hidden="true" />
                本版本不再提示
              </ActionButton>
            </div>
          </div>
        )}

        {updatePromptCoexists && archInfo.shouldPromptNativeArm64 && scene !== 'abnormal' && (
          <div
            role="status"
            data-testid="mac-arch-merged-update-banner"
            className="flex flex-col gap-3 rounded-[var(--radius-md)] border px-3.5 py-3 lg:flex-row lg:items-center lg:justify-between"
            style={{
              borderColor: 'color-mix(in srgb, var(--accent) 35%, var(--border-subtle))',
              background: 'color-mix(in srgb, var(--accent) 8%, var(--bg-secondary))',
            }}
          >
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-2 text-[13px] font-medium leading-snug" style={{ color: 'var(--text-primary)' }}>
                <Sparkles size={14} className="shrink-0" style={{ color: 'var(--accent-fg)' }} aria-hidden="true" />
                <span>发现新版本 v0.1.14（已合并 Apple 芯片原生版引导）</span>
              </div>
              <p className="m-0 text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                当前存在更新提示时，启动架构轻提示自动让位合并，不重复打扰；本次将核验并优先提供 Apple 芯片（arm64）安装包。
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <ActionButton
                size="sm"
                tone="accent"
                variant="solid"
                disabled={openingUrl}
                onClick={() => {
                  const nextUrl = `https://github.com/Joshuayang228/openmigo/releases/download/v0.1.14/OpenMigo_0.1.14_arm64.dmg`
                  void triggerManualDownload(nextUrl, 'OpenMigo v0.1.14 Apple 芯片版')
                }}
                data-testid="mac-arch-merged-download"
              >
                <Download size={12} aria-hidden="true" />
                获取 v0.1.14（arm64）
              </ActionButton>
            </div>
          </div>
        )}

        {!shouldShowStartupBanner && !(updatePromptCoexists && archInfo.shouldPromptNativeArm64 && scene !== 'abnormal') && (
          <SurfaceCard padding="md" data-testid="mac-arch-startup-silent">
            <div className="flex items-start gap-2.5 text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
              {scene === 'normal' ? (
                <>
                  <CheckCircle2 size={15} className="mt-0.5 shrink-0" style={{ color: 'var(--success)' }} aria-hidden="true" />
                  <span>当前为原生 Apple 芯片（arm64）运行，首屏不弹出任何架构提示。</span>
                </>
              ) : scene === 'abnormal' && abnormalMode === 'arch_unknown' ? (
                <>
                  <HelpCircle size={15} className="mt-0.5 shrink-0" style={{ color: 'var(--text-muted)' }} aria-hidden="true" />
                  <span>转译状态读取异常或缺失，不猜测本机硬件，也不弹出误装提示；可在下方关于页核对并前往官方 Release。</span>
                </>
              ) : scene === 'abnormal' && abnormalMode === 'missing_or_open_failed' ? (
                <>
                  <AlertTriangle size={15} className="mt-0.5 shrink-0" style={{ color: 'var(--danger)' }} aria-hidden="true" />
                  <span>更新清单缺少目标 arm64 ZIP 或无法确认实际选包一致，已停止自动下载；请使用下方官方手动下载入口。</span>
                </>
              ) : (
                <>
                  <Info size={15} className="mt-0.5 shrink-0" style={{ color: 'var(--text-muted)' }} aria-hidden="true" />
                  <span>你已在 v{archInfo.appVersion} 关闭启动提示，同版本重启后不再打扰；下方「关于 OpenMigo」入口仍保持可用。</span>
                </>
              )}
            </div>
          </SurfaceCard>
        )}
      </section>

      {/* 区域二：关于页运行环境与原生版入口 */}
      <section className="space-y-2.5" aria-label="关于页架构与更新入口预览" data-testid="mac-arch-about-preview">
        <h3 className="m-0 text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
          关于 OpenMigo · 运行架构与安装包入口
        </h3>
        <SettingCard>
          <div className="space-y-4">
            <div className="grid gap-3 text-[12px] sm:grid-cols-3" style={{ color: 'var(--text-secondary)' }}>
              <div>
                <div style={{ color: 'var(--text-muted)' }}>硬件架构</div>
                <div className="mt-1 text-[13px] font-medium" style={{ color: 'var(--text-primary)' }} data-testid="mac-arch-hardware-value">
                  {formatHardwareArchLabel(archInfo.hardwareArch, archInfo.osPlatform)}
                </div>
              </div>
              <div>
                <div style={{ color: 'var(--text-muted)' }}>运行架构</div>
                <div className="mt-1 text-[13px] font-medium" style={{ color: 'var(--text-primary)' }} data-testid="mac-arch-process-value">
                  {formatProcessArchLabel(archInfo.processArch)}
                </div>
              </div>
              <div>
                <div style={{ color: 'var(--text-muted)' }}>转译状态</div>
                <div className="mt-1 text-[13px] font-medium" style={{ color: 'var(--text-primary)' }} data-testid="mac-arch-translation-value">
                  {formatTranslationStatusLabel(archInfo.translationStatus)}
                </div>
              </div>
            </div>

            {scene === 'abnormal' && (
              <InlineNotice
                tone={abnormalMode === 'missing_or_open_failed' ? 'danger' : 'warning'}
                testId="mac-arch-abnormal-notice"
              >
                {abnormalMode === 'arch_unknown'
                  ? '暂时无法确认 Mac 芯片或转译状态，已暂停下载。请在「关于本机」核对芯片后手动选择安装包。'
                  : '远端更新清单缺少 arm64 自动更新包（或浏览器打开失败），已停止自动下载。请手动下载官方 arm64 DMG 替换应用。'}
              </InlineNotice>
            )}

            <div className="border-t pt-4" style={{ borderColor: 'var(--border-subtle)' }}>
              <SettingRow
                label={
                  archInfo.shouldPromptNativeArm64
                    ? '更换原生 Apple 芯片版'
                    : scene === 'abnormal' && abnormalMode === 'arch_unknown'
                      ? '官方安装包下载'
                      : '运行架构状态'
                }
                description={
                  archInfo.shouldPromptNativeArm64
                    ? `无需等待版本更新。点击下方按钮即可从 GitHub 下载 OpenMigo_${archInfo.appVersion}_arm64.dmg。`
                    : scene === 'abnormal' && abnormalMode === 'arch_unknown'
                      ? MAC_CHIP_IDENTIFY_HINT
                      : '当前已是与 Apple 芯片匹配的原生 arm64 版本，自动更新将继续只接收 arm64 更新包。'
                }
              >
                <div className="flex flex-wrap items-center gap-2">
                  {archInfo.shouldPromptNativeArm64 && (
                    <ActionButton
                      size="sm"
                      tone="accent"
                      variant="solid"
                      disabled={openingUrl}
                      onClick={() => { void triggerManualDownload(primaryManualUrl, `OpenMigo v${archInfo.appVersion} Apple 芯片版 DMG`) }}
                      data-testid="mac-arch-about-download"
                    >
                      <ExternalLink size={12} aria-hidden="true" />
                      下载 Apple 芯片版（arm64）
                    </ActionButton>
                  )}
                  {scene === 'abnormal' && abnormalMode === 'arch_unknown' && (
                    <ActionButton
                      size="sm"
                      tone="accent"
                      disabled={openingUrl}
                      onClick={() => { void triggerManualDownload(OPENMIGO_OFFICIAL_RELEASES_URL, '官方 GitHub Releases') }}
                      data-testid="mac-arch-about-open-releases"
                    >
                      <ExternalLink size={12} aria-hidden="true" />
                      前往官方 Release
                    </ActionButton>
                  )}
                  {(archInfo.shouldPromptNativeArm64 || scene === 'abnormal') && (
                    <ActionButton
                      size="sm"
                      onClick={() => setShowManualSteps((v) => !v)}
                      data-testid="mac-arch-about-manual-steps"
                    >
                      {showManualSteps ? '收起替换说明' : '手动替换说明'}
                    </ActionButton>
                  )}
                </div>
              </SettingRow>
            </div>

            {showManualSteps && (
              <div
                className="rounded-[var(--radius-md)] border px-3.5 py-3 text-[12px] leading-relaxed"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
                data-testid="mac-arch-manual-steps-panel"
              >
                <div className="mb-1.5 font-medium" style={{ color: 'var(--text-primary)' }}>
                  手动切换为原生 Apple 芯片版步骤
                </div>
                <ol className="m-0 list-decimal space-y-1 pl-4">
                  {MAC_ARM64_MANUAL_REPLACEMENT_STEPS.map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
                <p className="mt-2 mb-0 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                  {MAC_CHIP_IDENTIFY_HINT}
                </p>
              </div>
            )}

            {feedback && (
              <InlineNotice
                tone={feedback.tone}
                testId="mac-arch-action-feedback"
                action={feedback.url ? (
                  <ActionButton
                    size="sm"
                    onClick={() => handleSimulatedCopyUrl(feedback.url!)}
                    data-testid="mac-arch-copy-url"
                  >
                    <Copy size={12} aria-hidden="true" />
                    复制官方链接
                  </ActionButton>
                ) : undefined}
              >
                <div className="space-y-1">
                  <div>{feedback.text}</div>
                  {feedback.url && (
                    <div className="break-all font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      {feedback.url}
                    </div>
                  )}
                </div>
              </InlineNotice>
            )}

            <div className="border-t pt-4" style={{ borderColor: 'var(--border-subtle)' }}>
              <SettingRow
                label="诊断报告枚举字段预览"
                description="关闭监测时无需启动采样即可识别架构；本地报告与 GitHub 草稿仅使用枚举，不含机器标识。"
              >
                <ActionButton
                  size="sm"
                  onClick={() => setShowDiagnosticPreview((v) => !v)}
                  data-testid="mac-arch-toggle-diagnostic-preview"
                >
                  {showDiagnosticPreview ? '收起报告片段' : '查看报告字段'}
                </ActionButton>
              </SettingRow>
              {showDiagnosticPreview && (
                <pre
                  className="mt-3 max-h-56 overflow-y-auto whitespace-pre-wrap break-words rounded-[var(--radius-md)] border p-3 font-mono text-[11px] leading-relaxed"
                  style={{
                    borderColor: 'var(--border-subtle)',
                    background: 'var(--bg-secondary)',
                    color: 'var(--text-secondary)',
                  }}
                  data-testid="mac-arch-diagnostic-preview"
                >
                  {diagnosticMarkdown}
                </pre>
              )}
            </div>
          </div>
        </SettingCard>
      </section>
    </div>
  )
}
