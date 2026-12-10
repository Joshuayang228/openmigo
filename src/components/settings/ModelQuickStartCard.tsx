import { useState, type ChangeEvent } from 'react'
import { allowsKeylessConnection } from '../../shared/llm-connection-test'
import { CONNECTION_PRESETS, providerSource } from '../../shared/model-connection-form'
import type { LLMModelFetchResult, ModelConnectionProfile } from '../../shared/types'
import { ActionButton } from '../foundation/ActionButton'
import { SelectField } from '../foundation/SelectField'
import { TextField } from '../foundation/TextField'
import { SettingCard } from './SettingsFields'

/**
 * 零连接状态下的 1 分钟模型快速开始卡片。
 *
 * 背景：新用户冷启时看到空的用途路由和复杂表单容易迷路；已有连接的老用户不需要重复看到引导。
 * 设计意图：仅在 connections 为空且未打开自定义表单时展示，一站完成「选服务商 → 填 Key/模型 → 测试通过并自动配齐主/辅助路由 → 直达对话」。
 * 关键约束：仅使用 Foundation 控件；不持有持久化状态，通过父级 onComplete 提交连接与路由，失败不落盘。
 */
export function ModelQuickStartCard({
  disabled,
  onOpenCustom,
  onTestConnection,
  onFetchModels,
  onComplete,
}: {
  disabled: boolean
  onOpenCustom: () => void
  onTestConnection: (connection: ModelConnectionProfile, draftApiKey?: string) => Promise<{ ok: true; model: string; ms: number } | { ok: false; error: string }>
  onFetchModels: (connection: ModelConnectionProfile, draftApiKey?: string) => Promise<LLMModelFetchResult>
  onComplete: (profile: ModelConnectionProfile, modelId: string, ms: number) => Promise<void>
}) {
  const defaultPreset = CONNECTION_PRESETS.find((item) => item.providerId === 'deepseek') ?? CONNECTION_PRESETS[0]
  const [presetId, setPresetId] = useState(defaultPreset?.providerId ?? 'openrouter')
  const [apiKey, setApiKey] = useState('')
  const [modelId, setModelId] = useState('')
  const [busy, setBusy] = useState(false)
  const [fetching, setFetching] = useState(false)
  const [fetchedModels, setFetchedModels] = useState<string[]>([])
  const [error, setError] = useState('')

  const preset = CONNECTION_PRESETS.find((item) => item.providerId === presetId) ?? defaultPreset
  if (!preset) return null

  const keyless = allowsKeylessConnection({ baseUrl: preset.baseUrl, provider: 'auto' })
  const fieldClass = 'theme-input mt-1.5 h-9 w-full min-w-0 rounded-[var(--radius-md)] border px-3 text-[12.5px] outline-none'

  const handleFetchModels = async () => {
    if (fetching || busy || disabled) return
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
        name: preset.label,
        source: providerSource(preset),
        presetId: preset.providerId,
        provider: 'auto',
        baseUrl: preset.baseUrl,
        model: modelId.trim(),
        enabled: true,
        models: [],
      }
      const result = await onFetchModels(tempProfile, trimmedKey)
      if (result.ok && result.models.length > 0) {
        setFetchedModels(result.models)
        if (!modelId.trim()) setModelId(result.models[0])
      } else if (!result.ok) {
        setError(result.error)
      } else {
        setError('未获取到可用模型，请手动输入模型 ID')
      }
    } catch {
      setError('获取模型列表失败，请手动输入模型 ID')
    } finally {
      setFetching(false)
    }
  }

  const handleSubmit = async () => {
    if (busy || disabled) return
    const trimmedKey = apiKey.trim()
    const trimmedModel = modelId.trim()
    if (!trimmedKey && !keyless) {
      setError('请先填写 API Key')
      return
    }
    if (!trimmedModel) {
      setError('请先填写或选择一个模型 ID（如 deepseek-chat、gpt-4o）')
      return
    }
    setBusy(true)
    setError('')
    const id = `connection-${crypto.randomUUID()}`
    const source = providerSource(preset)
    const profile: ModelConnectionProfile = {
      id,
      name: source === 'local' ? preset.label : `${preset.label} 连接`,
      source,
      presetId: preset.providerId,
      provider: 'auto',
      baseUrl: preset.baseUrl,
      apiKey: trimmedKey,
      model: trimmedModel,
      enabled: true,
      models: [{ id: trimmedModel, enabled: true }],
    }
    try {
      const testResult = await onTestConnection(profile, trimmedKey)
      if (!testResult.ok) {
        setError(testResult.error)
        return
      }
      await onComplete(profile, trimmedModel, testResult.ms)
      setApiKey('')
    } catch {
      setError('连接测试未完成，请检查网络或 API Key 后重试')
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingCard data-testid="model-quick-start-card">
      <div className="space-y-3.5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              快速开始 · 1 分钟连上模型
            </h3>
            <p className="mt-1 text-[12px]" style={{ color: 'var(--text-muted)' }}>
              选一个常用服务商，填好 API Key 和模型 ID，测试通过即可直接进入对话（主对话与辅助任务会自动配齐）。
            </p>
          </div>
          <ActionButton
            size="sm"
            variant="plain"
            onClick={onOpenCustom}
            disabled={busy || disabled}
            className="!min-h-7 border-0 !px-2 text-[12px]"
            style={{ color: 'var(--accent-fg)' }}
          >
            自定义连接
          </ActionButton>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="min-w-0 text-[12px]" style={{ color: 'var(--text-muted)' }}>
            服务商
            <SelectField
              aria-label="快速开始服务商"
              value={preset.providerId}
              disabled={busy || disabled}
              onChange={(event) => {
                setPresetId(event.target.value)
                setFetchedModels([])
                setError('')
              }}
              className={fieldClass}
            >
              {CONNECTION_PRESETS.map((item) => (
                <option key={item.providerId} value={item.providerId}>
                  {item.label}（{item.group}）
                </option>
              ))}
            </SelectField>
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

          <label className="min-w-0 text-[12px] sm:col-span-2" style={{ color: 'var(--text-muted)' }}>
            模型 ID
            <div className="mt-1.5 flex items-center gap-2">
              <TextField
                aria-label="快速开始模型 ID"
                disabled={busy || disabled}
                placeholder="例如 deepseek-chat、gpt-4o、claude-sonnet-4"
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
              >
                {fetching ? '获取中…' : '获取模型'}
              </ActionButton>
            </div>
          </label>
        </div>

        {fetchedModels.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {fetchedModels.slice(0, 8).map((item) => (
              <ActionButton
                key={item}
                size="sm"
                variant={modelId === item ? 'solid' : 'default'}
                tone={modelId === item ? 'accent' : 'neutral'}
                disabled={busy || disabled}
                onClick={() => setModelId(item)}
                className="!rounded-full !px-2.5 text-[11.5px]"
              >
                {item}
              </ActionButton>
            ))}
          </div>
        )}

        {error && (
          <p role="alert" className="text-[12px]" style={{ color: 'var(--danger)' }}>
            {error}
          </p>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <ActionButton
            variant="solid"
            tone="accent"
            disabled={busy || disabled}
            onClick={() => { void handleSubmit() }}
            data-testid="model-quick-start-submit"
          >
            {busy ? '正在测试连接…' : '测试并进入对话'}
          </ActionButton>
        </div>
      </div>
    </SettingCard>
  )
}
