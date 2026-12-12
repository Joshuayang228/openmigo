import { useEffect, useState } from 'react'
import { ArrowLeft, BookHeart, FolderKanban, ShieldCheck, Sparkles, Users } from 'lucide-react'
import { normalizeConnectionModels } from '../shared/llm-model-fetch'
import type { ModelConnectionProfile, ModelRouteProfile } from '../shared/types'
import { ActionButton } from './foundation/ActionButton'
import { ModalShell } from './foundation/ModalShell'
import { ModelQuickStartCard, type QuickStartSubmission } from './settings/ModelQuickStartCard'

export type OnboardingModalStep = 'intro' | 'setup'

interface ColdStartOnboardingModalProps {
  open: boolean
  initialStep?: OnboardingModalStep
  avatarSrc?: string | null
  roleName?: string
  onExploreWorld: () => void
  onComplete: (result: { nextIntent: 'chat' | 'create-character'; modelId: string; ms: number }) => void
}

const VALUE_PILLARS = [
  {
    icon: FolderKanban,
    title: '本地工作区',
    desc: '写代码、改表格、实时预览 HTML',
  },
  {
    icon: BookHeart,
    title: '独立人物世界',
    desc: '朋友圈、深夜日记、连载书与记忆',
  },
  {
    icon: Users,
    title: '自由定制伙伴',
    desc: '对话共创专属角色，打包一键分享',
  },
] as const

/**
 * 首页冷启动 2 步弹窗卡片（ColdStartOnboardingModal）。
 *
 * 背景：第 0 秒直接贴脸弹出 API Key 表单会让新用户困惑“为什么必须填 Key”以及“软件有什么特别”；
 *       而冗长的多屏向导又会拖慢老手。
 * 设计意图：在同一张居中弹窗内分为「1. 3 秒认识 OpenMigo + 解释为何自备 Key」与「2. 30 秒连接模型」两步；
 *           首次打开落在介绍屏，零 Key 逛完回来点「配置模型」直接落在配置屏。
 * 关键约束：复用 Foundation `ModalShell` 与 `ModelQuickStartCard(bare)`；无右上角模糊关闭按钮，出口收敛为「先逛逛人物世界」或「测试并开始」。
 */
export function ColdStartOnboardingModal({
  open,
  initialStep = 'intro',
  avatarSrc,
  roleName = '路飞',
  onExploreWorld,
  onComplete,
}: ColdStartOnboardingModalProps) {
  const [step, setStep] = useState<OnboardingModalStep>(initialStep)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (open) setStep(initialStep)
  }, [open, initialStep])

  const handleTestConnection = async (connection: ModelConnectionProfile, draftApiKey?: string) => {
    const apiKey = draftApiKey?.trim()
    return window.electronAPI.settings.testConnection({
      baseUrl: connection.baseUrl,
      model: connection.model,
      provider: connection.provider,
      ...(apiKey ? { apiKey } : { useStoredApiKey: true, connectionId: connection.id }),
    })
  }

  const handleFetchModels = async (connection: ModelConnectionProfile, draftApiKey?: string) => {
    const apiKey = draftApiKey?.trim()
    return window.electronAPI.settings.fetchModels({
      baseUrl: connection.baseUrl,
      provider: connection.provider,
      ...(apiKey ? { apiKey } : { useStoredApiKey: true, connectionId: connection.id }),
    })
  }

  const normalizeProfile = (connection: ModelConnectionProfile): ModelConnectionProfile => {
    const models = normalizeConnectionModels(connection)
    return { ...connection, models, model: models.find((item) => item.enabled)?.id ?? models[0]?.id ?? '' }
  }

  const handleComplete = async ({
    profile,
    modelId,
    ms,
    nextIntent,
    imageProfile,
    imageModelId,
    webSearch,
  }: QuickStartSubmission) => {
    setSaving(true)
    try {
      const nextConnections = imageProfile && imageProfile.id !== profile.id
        ? [normalizeProfile(profile), normalizeProfile(imageProfile)]
        : [normalizeProfile(profile)]
      const nextRoutes: ModelRouteProfile[] = [
        { purpose: 'primary', connectionId: profile.id, model: modelId, enabled: true },
        { purpose: 'auxiliary', connectionId: profile.id, model: modelId, enabled: true },
        ...(imageProfile && imageModelId
          ? [{ purpose: 'image' as const, connectionId: imageProfile.id, model: imageModelId, enabled: true }]
          : []),
      ]
      await window.electronAPI.settings.saveModelConfiguration({
        connections: JSON.stringify(nextConnections),
        routes: JSON.stringify(nextRoutes),
      })
      if (webSearch) {
        await window.electronAPI.settings.set('webSearchProvider', webSearch.provider)
        if (webSearch.apiKey.trim()) {
          await window.electronAPI.settings.set('webSearchApiKey', webSearch.apiKey.trim())
        }
      }
      onComplete({ nextIntent, modelId, ms })
    } finally {
      setSaving(false)
    }
  }

  return (
    <ModalShell
      open={open}
      onClose={() => {}}
      closeOnBackdrop={false}
      closeOnEscape={false}
      backdropTone="subtle"
      ariaLabel="欢迎来到 OpenMigo"
      testId="cold-start-onboarding-modal"
      panelClassName="max-w-[600px] overflow-hidden"
    >
      {/* 顶部温暖欢迎头 */}
      <div
        className="flex items-center justify-between gap-3 border-b px-6 py-4"
        style={{
          borderColor: 'var(--border-subtle)',
          background: 'color-mix(in srgb, var(--bg-secondary) 72%, var(--card-bg))',
        }}
      >
        <div className="flex min-w-0 items-center gap-3.5">
          {avatarSrc ? (
            <img
              src={avatarSrc}
              alt={roleName}
              className="h-11 w-11 shrink-0 rounded-full border object-cover shadow-sm"
              style={{ borderColor: 'var(--border-color)' }}
            />
          ) : (
            <div
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border"
              style={{
                borderColor: 'var(--border-color)',
                background: 'var(--accent-soft)',
                color: 'var(--accent-fg)',
              }}
            >
              <Sparkles className="h-5 w-5" />
            </div>
          )}
          <div className="min-w-0">
            <h2 className="text-[16px] font-semibold tracking-tight" style={{ color: 'var(--text-primary)' }}>
              {step === 'intro' ? '欢迎来到 OpenMigo' : '连接你的对话模型'}
            </h2>
            <p className="mt-0.5 text-[12.5px] leading-snug" style={{ color: 'var(--text-muted)' }}>
              {step === 'intro'
                ? '白天在工作区陪你干活，晚上过自己的日子。'
                : '填一个 API Key，30 秒激活你的桌面伙伴。'}
            </p>
          </div>
        </div>
        {step === 'setup' && initialStep === 'intro' && (
          <ActionButton
            size="sm"
            variant="plain"
            disabled={saving}
            onClick={() => setStep('intro')}
            className="shrink-0 gap-1 border-0 !px-2 text-[12px]"
            style={{ color: 'var(--text-muted)' }}
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            返回
          </ActionButton>
        )}
      </div>

      {/* 主体 */}
      <div className="max-h-[calc(86vh-92px)] overflow-y-auto px-6 py-5">
        {step === 'intro' ? (
          <div className="space-y-4" data-testid="cold-start-intro-step">
            {/* 3 张极简亮点卡 */}
            <div className="grid gap-3 sm:grid-cols-3">
              {VALUE_PILLARS.map(({ icon: Icon, title, desc }) => (
                <div
                  key={title}
                  className="rounded-[var(--radius-md)] border p-3.5"
                  style={{
                    borderColor: 'var(--border-subtle)',
                    background: 'var(--bg-primary)',
                  }}
                >
                  <div
                    className="mb-2 flex h-7 w-7 items-center justify-center rounded-[var(--radius-sm)]"
                    style={{ background: 'var(--accent-subtle)', color: 'var(--accent-fg)' }}
                  >
                    <Icon className="h-4 w-4" />
                  </div>
                  <div className="text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {title}
                  </div>
                  <p className="mt-1 text-[11.5px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                    {desc}
                  </p>
                </div>
              ))}
            </div>

            {/* 为什么需要自备 API Key */}
            <div
              className="flex items-start gap-3 rounded-[var(--radius-md)] border px-4 py-3"
              style={{
                borderColor: 'var(--border-subtle)',
                background: 'color-mix(in srgb, var(--accent-subtle) 45%, var(--bg-primary))',
              }}
            >
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" style={{ color: 'var(--accent-fg)' }} />
              <div className="min-w-0 space-y-1 text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                <div className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                  为什么需要自备 API Key？
                </div>
                <ul className="list-disc space-y-0.5 pl-4">
                  <li>伙伴陪你聊天、帮你干活，以及 TA 自己的生活，都需要大模型驱动，API Key 就是调用大模型的凭证。</li>
                  <li>OpenMigo 是开源本地软件，不收订阅费、不经过第三方中转，聊天与记忆只存在你本机，按实际用量向厂商付费。</li>
                </ul>
              </div>
            </div>

            {/* 底部 2 个清晰动作 */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <ActionButton
                size="sm"
                variant="plain"
                onClick={onExploreWorld}
                className="!min-h-8 border-0 !px-1 text-[12.5px]"
                style={{ color: 'var(--text-secondary)' }}
                data-testid="cold-start-intro-explore"
              >
                先逛逛人物世界 →
              </ActionButton>
              <ActionButton
                variant="solid"
                tone="accent"
                onClick={() => setStep('setup')}
                data-testid="cold-start-intro-continue"
              >
                30 秒配置模型开始
              </ActionButton>
            </div>
          </div>
        ) : (
          <ModelQuickStartCard
            bare
            disabled={saving}
            onExploreWorld={onExploreWorld}
            onTestConnection={handleTestConnection}
            onFetchModels={handleFetchModels}
            onComplete={handleComplete}
          />
        )}
      </div>
    </ModalShell>
  )
}
