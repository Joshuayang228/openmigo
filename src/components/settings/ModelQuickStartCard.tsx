import { useState, type ChangeEvent } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { allowsKeylessConnection } from '../../shared/llm-connection-test'
import { CONNECTION_ADAPTERS, CONNECTION_PRESETS, providerSource } from '../../shared/model-connection-form'
import type { LLMModelFetchResult, LLMProvider, ModelConnectionProfile, WebSearchProvider } from '../../shared/types'
import { ActionButton } from '../foundation/ActionButton'
import { Badge } from '../foundation/Badge'
import { SelectField } from '../foundation/SelectField'
import { TextField } from '../foundation/TextField'
import { SettingCard } from './SettingsFields'

const PROVIDER_KEY_URLS: Record<string, string | undefined> = {
  deepseek: 'https://platform.deepseek.com/api_keys',
  openai: 'https://platform.openai.com/api-keys',
  anthropic: 'https://console.anthropic.com/settings/keys',
  google: 'https://aistudio.google.com/apikey',
  openrouter: 'https://openrouter.ai/keys',
  siliconflow: 'https://cloud.siliconflow.cn/account/ak',
  zhipu: 'https://open.bigmodel.cn/usercenter/apikeys',
  moonshot: 'https://platform.moonshot.cn/console/api-keys',
  dashscope: 'https://bailian.console.aliyun.com/?apiKey=1',
  volces: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey',
}

/** 面向中文用户的下拉分组排序：国内与自定义优先，海外直连置后。 */
const GROUP_ORDER: readonly string[] = ['国内服务商', '本地 / 自定义', '聚合与代理', '编程套餐', '海外直连']

const IMAGE_PROTOCOL_ADAPTERS = CONNECTION_ADAPTERS.filter((item) => item.provider !== 'anthropic')

/** 仅列出真实支持生图 API 的服务商（按国内 → 自定义 → 海外与聚合分组），避免误选不支持生图的纯文本/编程套餐入口。 */
const IMAGE_PROVIDER_GROUPS: ReadonlyArray<{
  group: string
  providerIds?: readonly string[]
  includeCustom?: boolean
}> = [
  { group: '国内常用', providerIds: ['volces', 'dashscope', 'siliconflow'] },
  { group: '自定义', includeCustom: true },
  { group: '海外与聚合', providerIds: ['openai', 'google', 'openrouter'] },
]

function buildGroupedPresets() {
  const byGroup = new Map<string, typeof CONNECTION_PRESETS[number][]>()
  for (const item of CONNECTION_PRESETS) {
    const list = byGroup.get(item.group) ?? []
    list.push(item)
    byGroup.set(item.group, list)
  }
  const ordered: Array<{ group: string; items: typeof CONNECTION_PRESETS[number][] }> = []
  for (const group of GROUP_ORDER) {
    const items = byGroup.get(group)
    if (items?.length) {
      ordered.push({ group, items })
      byGroup.delete(group)
    }
  }
  for (const [group, items] of byGroup) {
    if (items.length) ordered.push({ group, items })
  }
  return ordered
}

const GROUPED_PRESETS = buildGroupedPresets()

export interface QuickStartSubmission {
  profile: ModelConnectionProfile
  modelId: string
  ms: number
  nextIntent: 'chat' | 'create-character'
  imageProfile?: ModelConnectionProfile
  imageModelId?: string
  webSearch?: { provider: WebSearchProvider; apiKey: string }
}

/**
 * 零连接状态下的 30 秒快速开始表单。
 *
 * 背景：首屏冷启只需完成对话模型配置即可上手；中文用户主要使用国内服务商或自定义中转端点，且生图同样需要完整供应商与自定义能力。
 * 设计意图：按「国内服务商 → 本地/自定义 → 聚合与代理 → 编程套餐 → 海外直连」分组展示；自定义端点原地支持 OpenAI / Anthropic / Gemini 三协议；
 * 生图区复用同一份分组预设并支持自定义端点（OpenAI 兼容 / Google Gemini）。
 * 关键约束：仅使用 Foundation 控件；不硬编码静态常用模型列表；生图体验 Key 引导仅出现在生图区，不面向对话 Key。
 */
export function ModelQuickStartCard({
  disabled,
  bare = false,
  preview = false,
  onExploreWorld,
  onTestConnection,
  onFetchModels,
  onComplete,
}: {
  disabled: boolean
  bare?: boolean
  preview?: boolean
  onOpenCustom?: () => void
  onExploreWorld?: () => void
  onTestConnection: (connection: ModelConnectionProfile, draftApiKey?: string) => Promise<{ ok: true; model: string; ms: number } | { ok: false; error: string }>
  onFetchModels: (connection: ModelConnectionProfile, draftApiKey?: string) => Promise<LLMModelFetchResult>
  onComplete: (submission: QuickStartSubmission) => Promise<void>
}) {
  const defaultPreset = CONNECTION_PRESETS.find((item) => item.providerId === 'deepseek') ?? CONNECTION_PRESETS[0]
  const [presetId, setPresetId] = useState(defaultPreset?.providerId ?? 'custom')
  const [customBaseUrl, setCustomBaseUrl] = useState('')
  const [customProtocol, setCustomProtocol] = useState<Exclude<LLMProvider, 'auto'>>('openai')
  const [apiKey, setApiKey] = useState('')
  const [modelId, setModelId] = useState('')
  const [busy, setBusy] = useState(false)
  const [fetching, setFetching] = useState(false)
  const [fetchedModels, setFetchedModels] = useState<string[]>([])
  const [error, setError] = useState('')
  const [previewNotice, setPreviewNotice] = useState('')

  const handleExternalLinkClick = (event: React.MouseEvent<HTMLAnchorElement>, label: string) => {
    if (!preview) return
    event.preventDefault()
    setPreviewNotice(`预览模式不打开外部链接（${label}）。`)
  }

  // 可选增强区：生图模型（默认火山引擎 Ark 即梦，复用全量分组预设 + 自定义端点）
  const [imageExpanded, setImageExpanded] = useState(false)
  const [imagePresetId, setImagePresetId] = useState('volces')
  const [imageCustomBaseUrl, setImageCustomBaseUrl] = useState('')
  const [imageCustomProtocol, setImageCustomProtocol] = useState<'openai' | 'gemini'>('openai')
  const [imageApiKey, setImageApiKey] = useState('')
  const [imageModelId, setImageModelId] = useState('')
  const [fetchingImage, setFetchingImage] = useState(false)
  const [fetchedImageModels, setFetchedImageModels] = useState<string[]>([])

  const isCustom = presetId === 'custom'
  const preset = isCustom ? undefined : (CONNECTION_PRESETS.find((item) => item.providerId === presetId) ?? defaultPreset)
  const activeBaseUrl = isCustom ? customBaseUrl.trim() : (preset?.baseUrl ?? '')
  const activeProvider: LLMProvider = isCustom ? customProtocol : 'auto'
  const activeLabel = isCustom ? '自定义连接' : (preset?.label ?? '模型连接')

  const isImageCustom = imagePresetId === 'custom'
  const imagePreset = isImageCustom ? undefined : CONNECTION_PRESETS.find((item) => item.providerId === imagePresetId)
  const imageKeyUrl = imagePreset ? PROVIDER_KEY_URLS[imagePreset.providerId] : undefined
  const activeImageBaseUrl = isImageCustom ? imageCustomBaseUrl.trim() : (imagePreset?.baseUrl ?? '')
  const activeImageProvider: LLMProvider = isImageCustom ? imageCustomProtocol : 'auto'
  const imageKeyless = activeImageBaseUrl
    ? allowsKeylessConnection({ baseUrl: activeImageBaseUrl, provider: activeImageProvider })
    : false

  const keyless = activeBaseUrl ? allowsKeylessConnection({ baseUrl: activeBaseUrl, provider: activeProvider }) : false
  const keyUrl = preset ? PROVIDER_KEY_URLS[preset.providerId] : undefined
  const fieldClass = 'theme-input mt-1.5 h-9 w-full min-w-0 rounded-[var(--radius-md)] border px-3 text-[12.5px] outline-none'

  const handleFetchModels = async () => {
    if (fetching || busy || disabled) return
    if (!activeBaseUrl) {
      setError('请先填写接口地址（Base URL）')
      return
    }
    const trimmedKey = apiKey.trim()
    if (!trimmedKey && !keyless) {
      setError('请先填写 API Key 再获取模型列表')
      return
    }
    setFetching(true)
    setError('')
    try {
      const tempProfile: ModelConnectionProfile = {
        id: 'quick-start-preview',
        name: activeLabel,
        source: isCustom ? 'custom' : providerSource(preset!),
        presetId: isCustom ? '' : preset!.providerId,
        provider: activeProvider,
        baseUrl: activeBaseUrl,
        apiKey: '',
        hasApiKey: Boolean(trimmedKey),
        model: '',
        models: [],
        enabled: true,
      }
      const res = await onFetchModels(tempProfile, trimmedKey)
      if (!res.ok) {
        setError(res.error || '未能获取模型列表，可直接手动输入模型 ID')
        return
      }
      setFetchedModels(res.models.slice(0, 12))
      if (!modelId.trim() && res.models[0]) setModelId(res.models[0])
    } catch {
      setError('模型列表获取未完成，可直接手动输入模型 ID')
    } finally {
      setFetching(false)
    }
  }

  const handleFetchImageModels = async () => {
    if (fetchingImage || busy || disabled) return
    if (!activeImageBaseUrl) {
      setError('请先填写生图接口地址（Base URL）')
      return
    }
    const effectiveImageKey = imageApiKey.trim()
      || (!isCustom && !isImageCustom && imagePresetId === preset?.providerId ? apiKey.trim() : '')
    if (!effectiveImageKey && !imageKeyless) {
      setError('请先填写生图 API Key 再获取模型列表')
      return
    }
    setFetchingImage(true)
    setError('')
    try {
      const tempProfile: ModelConnectionProfile = {
        id: 'quick-start-image-preview',
        name: isImageCustom ? '自定义生图连接' : `${imagePreset?.label ?? '生图'}（生图）`,
        source: isImageCustom ? 'custom' : providerSource(imagePreset!),
        presetId: isImageCustom ? '' : imagePreset!.providerId,
        provider: activeImageProvider,
        baseUrl: activeImageBaseUrl,
        apiKey: '',
        hasApiKey: Boolean(effectiveImageKey),
        model: '',
        models: [],
        enabled: true,
      }
      const res = await onFetchModels(tempProfile, effectiveImageKey)
      if (!res.ok) {
        setError(res.error || '未能获取生图模型列表，可直接手动输入模型 ID')
        return
      }
      setFetchedImageModels(res.models.slice(0, 12))
      if (!imageModelId.trim() && res.models[0]) setImageModelId(res.models[0])
    } catch {
      setError('生图模型列表获取未完成，可直接手动输入模型 ID')
    } finally {
      setFetchingImage(false)
    }
  }

  const handleSubmit = async () => {
    if (busy || disabled) return
    if (!activeBaseUrl) {
      setError('请先填写自定义接口地址（Base URL）')
      return
    }
    const trimmedKey = apiKey.trim()
    const trimmedModel = modelId.trim()
    if (!trimmedKey && !keyless) {
      setError('请先粘贴 API Key（本地服务未启用认证时可留空）')
      return
    }
    if (!trimmedModel) {
      setError('请输入模型 ID，或点击「获取模型」自动选择')
      return
    }
    const trimmedImageModel = imageModelId.trim()
    const trimmedImageKey = imageApiKey.trim()
    if (trimmedImageModel && isImageCustom && !imageCustomBaseUrl.trim()) {
      setError('已填写生图模型 ID，请补充生图自定义接口地址（Base URL）')
      return
    }

    setBusy(true)
    setError('')
    try {
      const profileId = `${isCustom ? 'custom' : preset!.providerId}-${Date.now().toString(36)}`
      const profile: ModelConnectionProfile = {
        id: profileId,
        name: activeLabel,
        source: isCustom ? 'custom' : providerSource(preset!),
        presetId: isCustom ? '' : preset!.providerId,
        provider: activeProvider,
        baseUrl: activeBaseUrl,
        apiKey: trimmedKey,
        hasApiKey: Boolean(trimmedKey),
        model: trimmedModel,
        models: [{ id: trimmedModel, enabled: true }],
        enabled: true,
      }
      const result = await onTestConnection(profile, trimmedKey)
      if (!result.ok) {
        setError(result.error || '连接测试失败，请检查接口地址、API Key 或模型 ID')
        return
      }

      let imageProfile: ModelConnectionProfile | undefined
      if (trimmedImageModel) {
        if (isImageCustom) {
          const imgBaseUrl = imageCustomBaseUrl.trim()
          const imgKeyless = allowsKeylessConnection({ baseUrl: imgBaseUrl, provider: imageCustomProtocol })
          if (trimmedImageKey || imgKeyless) {
            imageProfile = {
              id: `custom-img-${Date.now().toString(36)}`,
              name: '自定义生图连接',
              source: 'custom',
              presetId: '',
              provider: imageCustomProtocol,
              baseUrl: imgBaseUrl,
              apiKey: trimmedImageKey,
              hasApiKey: Boolean(trimmedImageKey),
              model: trimmedImageModel,
              models: [{ id: trimmedImageModel, enabled: true }],
              enabled: true,
            }
          }
        } else if (imagePreset) {
          if (!isCustom && imagePreset.providerId === preset!.providerId && (!trimmedImageKey || trimmedImageKey === trimmedKey)) {
            profile.models = [...(profile.models ?? []), { id: trimmedImageModel, enabled: true }]
            imageProfile = profile
          } else if (trimmedImageKey || allowsKeylessConnection({ baseUrl: imagePreset.baseUrl, provider: 'auto' })) {
            imageProfile = {
              id: `${imagePreset.providerId}-img-${Date.now().toString(36)}`,
              name: `${imagePreset.label}（生图）`,
              source: providerSource(imagePreset),
              presetId: imagePreset.providerId,
              provider: 'auto',
              baseUrl: imagePreset.baseUrl,
              apiKey: trimmedImageKey,
              hasApiKey: Boolean(trimmedImageKey),
              model: trimmedImageModel,
              models: [{ id: trimmedImageModel, enabled: true }],
              enabled: true,
            }
          }
        }
      }

      // 选 DeepSeek 时自动启用 DeepSeek 搜索并复用同一 Key；其余保持默认基础联网搜索
      const webSearch = !isCustom && preset?.providerId === 'deepseek'
        ? { provider: 'deepseek' as const, apiKey: '' }
        : undefined

      await onComplete({
        profile,
        modelId: result.model || trimmedModel,
        ms: result.ms,
        nextIntent: 'chat',
        imageProfile,
        imageModelId: imageProfile ? trimmedImageModel : undefined,
        webSearch,
      })
    } catch {
      setError('连接测试未完成，请检查网络或 API Key 后重试')
    } finally {
      setBusy(false)
    }
  }

  const renderProviderOptions = (customLabel: string) => (
    <>
      {GROUPED_PRESETS.map(({ group, items }) => (
        <optgroup key={group} label={group}>
          {group === '本地 / 自定义' && (
            <option value="custom">{customLabel}</option>
          )}
          {items.map((item) => (
            <option key={item.providerId} value={item.providerId}>
              {item.label}
            </option>
          ))}
        </optgroup>
      ))}
      {!GROUPED_PRESETS.some((entry) => entry.group === '本地 / 自定义') && (
        <optgroup label="自定义">
          <option value="custom">{customLabel}</option>
        </optgroup>
      )}
    </>
  )

  const renderImageProviderOptions = () => (
    <>
      {IMAGE_PROVIDER_GROUPS.map(({ group, providerIds, includeCustom }) => {
        const items = (providerIds ?? [])
          .map((id) => CONNECTION_PRESETS.find((presetItem) => presetItem.providerId === id))
          .filter((item): item is typeof CONNECTION_PRESETS[number] => Boolean(item))
        return (
          <optgroup key={group} label={group}>
            {includeCustom && (
              <option value="custom">自定义生图端点</option>
            )}
            {items.map((item) => (
              <option key={item.providerId} value={item.providerId}>
                {item.label}
              </option>
            ))}
          </optgroup>
        )
      })}
    </>
  )

  const body = (
    <div className="space-y-4" data-testid={bare ? 'model-quick-start-card' : undefined}>
      {!bare && (
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-[14.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              快速开始 · 连接你的对话模型
            </h3>
            <p className="mt-1 text-[12px]" style={{ color: 'var(--text-muted)' }}>
              推荐使用 DeepSeek，一个 Key 同时支持对话与联网搜索；也支持自定义 OpenAI / Anthropic / Gemini 端点。
            </p>
          </div>
          {onExploreWorld && (
            <ActionButton size="sm" variant="default" onClick={onExploreWorld} disabled={busy || disabled} data-testid="quick-start-explore-world">
              先逛逛人物世界
            </ActionButton>
          )}
        </div>
      )}

      {/* 核心必填区：对话模型 */}
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>对话模型</span>
          <Badge tone="accent">必需</Badge>
          <span className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            {!isCustom && preset?.providerId === 'deepseek'
              ? '推荐 DeepSeek，同 Key 自动支持对话与联网搜索'
              : '配置完成后即可对话（默认附带基础联网搜索）'}
          </span>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="min-w-0 text-[12px]" style={{ color: 'var(--text-muted)' }}>
            服务商
            <SelectField
              aria-label="快速开始服务商"
              value={isCustom ? 'custom' : (preset?.providerId ?? '')}
              disabled={busy || disabled}
              onChange={(event) => {
                setPresetId(event.target.value)
                setFetchedModels([])
                setError('')
              }}
              className={fieldClass}
            >
              {renderProviderOptions('自定义端点（OpenAI / Anthropic / Gemini）')}
            </SelectField>
          </label>

          {isCustom ? (
            <>
              <label className="min-w-0 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                接口协议
                <SelectField
                  aria-label="快速开始自定义协议"
                  value={customProtocol}
                  disabled={busy || disabled}
                  onChange={(event) => setCustomProtocol(event.target.value as Exclude<LLMProvider, 'auto'>)}
                  className={fieldClass}
                >
                  {CONNECTION_ADAPTERS.map((adapter) => (
                    <option key={adapter.id} value={adapter.provider}>
                      {adapter.provider === 'openai' ? 'OpenAI 兼容' : adapter.provider === 'anthropic' ? 'Anthropic Claude' : 'Google Gemini'}
                    </option>
                  ))}
                </SelectField>
              </label>
              <label className="min-w-0 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                接口地址（Base URL）
                <TextField
                  aria-label="快速开始自定义接口地址"
                  disabled={busy || disabled}
                  placeholder="例如 https://api.example.com/v1"
                  value={customBaseUrl}
                  onChange={(event: ChangeEvent<HTMLInputElement>) => {
                    setCustomBaseUrl(event.target.value)
                    if (error) setError('')
                  }}
                  className={fieldClass}
                />
              </label>
              <label className="min-w-0 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                API Key
                <TextField
                  aria-label="快速开始 API Key"
                  type="password"
                  autoComplete="off"
                  disabled={busy || disabled}
                  placeholder={keyless ? '本地服务未启用认证时可留空' : '粘贴你的 API Key'}
                  value={apiKey}
                  onChange={(event: ChangeEvent<HTMLInputElement>) => {
                    setApiKey(event.target.value)
                    if (error) setError('')
                  }}
                  className={fieldClass}
                />
              </label>
            </>
          ) : (
            <label className="min-w-0 text-[12px]" style={{ color: 'var(--text-muted)' }}>
              <span className="flex items-center justify-between gap-2">
                <span>API Key</span>
                {keyUrl && (
                  <a
                    href={preview ? '#preview-external-blocked' : keyUrl}
                    target={preview ? undefined : '_blank'}
                    rel={preview ? undefined : 'noopener noreferrer'}
                    onClick={(event) => handleExternalLinkClick(event, '获取 Key')}
                    className="text-[11.5px] font-medium hover:underline"
                    style={{ color: 'var(--accent-fg)' }}
                  >
                    获取 Key ↗
                  </a>
                )}
              </span>
              <TextField
                aria-label="快速开始 API Key"
                type="password"
                autoComplete="off"
                disabled={busy || disabled}
                placeholder={keyless ? '本地服务未启用认证时可留空' : '粘贴你的 API Key'}
                value={apiKey}
                onChange={(event: ChangeEvent<HTMLInputElement>) => {
                  setApiKey(event.target.value)
                  if (error) setError('')
                }}
                className={fieldClass}
              />
            </label>
          )}

          <label className="min-w-0 text-[12px] sm:col-span-2" style={{ color: 'var(--text-muted)' }}>
            模型 ID
            <div className="mt-1.5 flex items-center gap-2">
              <TextField
                aria-label="快速开始模型 ID"
                disabled={busy || disabled}
                placeholder="例如 deepseek-chat、gpt-6.2-sol、claude-sonnet-5-5，或点右侧获取"
                value={modelId}
                onChange={(event: ChangeEvent<HTMLInputElement>) => {
                  setModelId(event.target.value)
                  if (error) setError('')
                }}
                className="theme-input h-9 min-w-0 flex-1 rounded-[var(--radius-md)] border px-3 text-[12.5px] outline-none"
              />
              <ActionButton
                size="sm"
                variant="default"
                disabled={busy || fetching || disabled}
                onClick={() => { void handleFetchModels() }}
                data-testid="quick-start-fetch-models"
              >
                {fetching ? '获取中…' : '获取模型'}
              </ActionButton>
            </div>
          </label>
        </div>

        {fetchedModels.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>已拉取模型：</span>
            {fetchedModels.map((candidate) => (
              <ActionButton
                key={candidate}
                size="sm"
                variant={modelId === candidate ? 'solid' : 'default'}
                tone={modelId === candidate ? 'accent' : 'neutral'}
                disabled={busy || disabled}
                onClick={() => { setModelId(candidate); if (error) setError('') }}
                className="!min-h-6 !rounded-full !px-2.5 text-[11px]"
              >
                {candidate}
              </ActionButton>
            ))}
          </div>
        )}
      </div>

      {/* 单条紧凑折叠栏：生图模型（可选，复用完整分组预设与自定义端点） */}
      <div className="rounded-[var(--radius-md)] border" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-primary)' }}>
        <ActionButton
          variant="plain"
          size="sm"
          disabled={busy || disabled}
          onClick={() => setImageExpanded((v) => !v)}
          className="flex w-full !justify-between gap-3 border-0 !px-3.5 !py-2.5 text-left"
          data-testid="quick-start-toggle-image"
        >
          <span className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>生图模型</span>
            <Badge tone="neutral">可选</Badge>
            <span className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>开启伙伴发图朋友圈与角色头像生成</span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            {imageExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            {imageExpanded ? '收起' : '展开'}
          </span>
        </ActionButton>

        {imageExpanded && (
          <div className="space-y-3 border-t px-3.5 py-3.5" style={{ borderColor: 'var(--border-subtle)' }}>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="min-w-0 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                生图服务商
                <SelectField
                  aria-label="快速开始生图服务商"
                  value={imagePresetId}
                  disabled={busy || disabled}
                  onChange={(event) => {
                    setImagePresetId(event.target.value)
                    setFetchedImageModels([])
                  }}
                  className={fieldClass}
                >
                  {renderImageProviderOptions()}
                </SelectField>
              </label>
              {isImageCustom ? (
                <>
                  <label className="min-w-0 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                    生图协议
                    <SelectField
                      aria-label="快速开始生图自定义协议"
                      value={imageCustomProtocol}
                      disabled={busy || disabled}
                      onChange={(event) => setImageCustomProtocol(event.target.value as 'openai' | 'gemini')}
                      className={fieldClass}
                    >
                      {IMAGE_PROTOCOL_ADAPTERS.map((adapter) => (
                        <option key={adapter.id} value={adapter.provider}>
                          {adapter.provider === 'openai' ? 'OpenAI 兼容' : 'Google Gemini'}
                        </option>
                      ))}
                    </SelectField>
                  </label>
                  <label className="min-w-0 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                    生图接口地址（Base URL）
                    <TextField
                      aria-label="快速开始生图自定义接口地址"
                      disabled={busy || disabled}
                      placeholder="例如 https://api.example.com/v1"
                      value={imageCustomBaseUrl}
                      onChange={(event: ChangeEvent<HTMLInputElement>) => setImageCustomBaseUrl(event.target.value)}
                      className={fieldClass}
                    />
                  </label>
                  <label className="min-w-0 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                    生图 API Key
                    <TextField
                      aria-label="快速开始生图 API Key"
                      type="password"
                      autoComplete="off"
                      disabled={busy || disabled}
                      placeholder="粘贴生图 API Key"
                      value={imageApiKey}
                      onChange={(event: ChangeEvent<HTMLInputElement>) => setImageApiKey(event.target.value)}
                      className={fieldClass}
                    />
                  </label>
                </>
              ) : (
                <label className="min-w-0 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                  <span className="flex items-center justify-between gap-2">
                    <span>生图 API Key</span>
                    {imageKeyUrl && (
                      <a
                        href={preview ? '#preview-external-blocked' : imageKeyUrl}
                        target={preview ? undefined : '_blank'}
                        rel={preview ? undefined : 'noopener noreferrer'}
                        onClick={(event) => handleExternalLinkClick(event, '获取生图 Key')}
                        className="text-[11.5px] font-medium hover:underline"
                        style={{ color: 'var(--accent-fg)' }}
                      >
                        获取 Key ↗
                      </a>
                    )}
                  </span>
                  <TextField
                    aria-label="快速开始生图 API Key"
                    type="password"
                    autoComplete="off"
                    disabled={busy || disabled}
                    placeholder={!isCustom && imagePresetId === preset?.providerId ? '与对话同厂时可留空自动复用' : '粘贴生图 API Key'}
                    value={imageApiKey}
                    onChange={(event: ChangeEvent<HTMLInputElement>) => setImageApiKey(event.target.value)}
                    className={fieldClass}
                  />
                </label>
              )}

              <div className="min-w-0 sm:col-span-2">
                <label className="block text-[12px]" style={{ color: 'var(--text-muted)' }}>
                  生图模型 ID
                  <div className="mt-1.5 flex items-center gap-2">
                    <TextField
                      aria-label="快速开始生图模型 ID"
                      disabled={busy || disabled}
                      placeholder="例如 doubao-seedream-5-5-261028、gpt-image-2.6-flare、nano-banana-3"
                      value={imageModelId}
                      onChange={(event: ChangeEvent<HTMLInputElement>) => setImageModelId(event.target.value)}
                      className="theme-input h-9 min-w-0 flex-1 rounded-[var(--radius-md)] border px-3 text-[12.5px] outline-none"
                    />
                    <ActionButton
                      size="sm"
                      variant="default"
                      disabled={fetchingImage || busy || disabled}
                      onClick={() => { void handleFetchImageModels() }}
                      data-testid="quick-start-fetch-image-models"
                    >
                      {fetchingImage ? '获取中…' : '获取模型'}
                    </ActionButton>
                  </div>
                </label>
                {fetchedImageModels.length > 0 && (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>已拉取模型：</span>
                    {fetchedImageModels.map((candidate) => (
                      <ActionButton
                        key={candidate}
                        size="sm"
                        variant={imageModelId.trim() === candidate ? 'solid' : 'default'}
                        tone={imageModelId.trim() === candidate ? 'accent' : 'neutral'}
                        disabled={busy || disabled}
                        onClick={() => setImageModelId(candidate)}
                      >
                        {candidate}
                      </ActionButton>
                    ))}
                  </div>
                )}
              </div>
            </div>
            <p className="text-[11.5px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              暂时没有生图 Key？可前往{' '}
              <a
                href={preview ? '#preview-external-blocked' : 'https://aithoughts.cn/about.html#wechat'}
                target={preview ? undefined : '_blank'}
                rel={preview ? undefined : 'noopener noreferrer'}
                onClick={(event) => handleExternalLinkClick(event, '作者主页')}
                className="font-medium hover:underline"
                style={{ color: 'var(--accent-fg)' }}
              >
                作者主页（微信 / 邮件）↗
              </a>{' '}
              联系作者领取生图体验 Key。
            </p>
          </div>
        )}
      </div>

      {previewNotice && (
        <p role="status" className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
          {previewNotice}
        </p>
      )}
      {error && (
        <p role="alert" className="text-[12px]" style={{ color: 'var(--danger)' }}>
          {error}
        </p>
      )}

      {/* 底栏仅保留 2 个清晰动作 */}
      <div className={`flex flex-wrap items-center gap-3 pt-1 ${bare && onExploreWorld ? 'justify-between' : 'justify-end'}`}>
        {bare && onExploreWorld && (
          <ActionButton
            size="sm"
            variant="plain"
            onClick={onExploreWorld}
            disabled={busy || disabled}
            className="!min-h-8 border-0 !px-1 text-[12.5px]"
            style={{ color: 'var(--text-secondary)' }}
            data-testid="quick-start-explore-world"
          >
            先逛逛人物世界 →
          </ActionButton>
        )}
        <ActionButton
          variant="solid"
          tone="accent"
          disabled={busy || disabled}
          onClick={() => { void handleSubmit() }}
          data-testid="model-quick-start-submit"
        >
          {busy ? '正在测试连接…' : '测试并开始'}
        </ActionButton>
      </div>
    </div>
  )

  return bare ? body : <SettingCard data-testid="model-quick-start-card">{body}</SettingCard>
}
