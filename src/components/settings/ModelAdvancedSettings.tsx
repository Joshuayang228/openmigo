import { invalidateRequests } from '../../shared/request-generation'
import { useEffect, useId, useRef, useState, type ChangeEvent } from 'react'
import { ChevronRight, LoaderCircle } from 'lucide-react'
import { ActionButton } from '../foundation/ActionButton'
import { InlineNotice } from '../foundation/InlineNotice'
import { SelectField } from '../foundation/SelectField'
import { TextField } from '../foundation/TextField'
import { SettingCard, SettingRow, SettingSwitch } from './SettingsFields'
import { MODEL_PARAMETER_LIMITS, modelParameterError, type ModelParameterKey } from '../../shared/model-parameters'
import {
  detectModelThinkingCapability,
  resolveSupportedEffort,
  THINKING_EFFORT_LABELS,
  type ThinkingEffort,
} from '../../shared/model-thinking'
import type { LLMConnectionTestResult, LLMProvider } from '../../shared/types'

interface Props {
  values: Partial<Record<ModelParameterKey, string>>
  onChange: (key: ModelParameterKey, value: string) => void
  dailyTokenUsed?: number
  primaryModelMeta?: { baseUrl?: string; model?: string; provider?: LLMProvider } | null
  thinkingEffortEnabled?: boolean
  onThinkingEffortEnabledChange?: (enabled: boolean) => void
  thinkingEffort?: ThinkingEffort
  onThinkingEffortChange?: (effort: ThinkingEffort) => void
  generationParamsEnabled?: boolean
  onGenerationParamsEnabledChange?: (enabled: boolean) => void
  testIdentity: string
  testTarget?: string
  onTest: () => Promise<LLMConnectionTestResult>
  saveFailed?: boolean
  onRetrySave?: () => void | Promise<unknown>
  testIdPrefix?: string
}

/**
 * 候选与正式高级区共用控件和请求状态，但数据保存与测试实现由调用方注入。
 * 用配置身份及请求代际丢弃迟到结果，不把旧连接测试成功显示到新连接；卸载同样失效。
 * 按钮始终保留同一操作槽，候选回调不得触达真实配置或网络。
 */
export function ModelAdvancedSettings({
  values,
  onChange,
  dailyTokenUsed,
  primaryModelMeta,
  thinkingEffortEnabled = false,
  onThinkingEffortEnabledChange,
  thinkingEffort = 'medium',
  onThinkingEffortChange,
  generationParamsEnabled = false,
  onGenerationParamsEnabledChange,
  testIdentity,
  testTarget,
  onTest,
  saveFailed,
  onRetrySave,
  testIdPrefix = 'settings-',
}: Props) {
  const [expanded, setExpanded] = useState(false)
  const [state, setState] = useState<'idle' | 'loading' | 'success' | 'error'>('idle')
  const [message, setMessage] = useState('')
  const [retryingSave, setRetryingSave] = useState(false)
  const request = useRef(0)
  const pending = useRef(false)
  const retryPending = useRef(false)
  const panelId = useId()
  useEffect(() => { if (saveFailed) setExpanded(true) }, [saveFailed])
  const handleRetrySave = async () => {
    if (!onRetrySave || retryPending.current) return
    retryPending.current = true
    setRetryingSave(true)
    try {
      await onRetrySave()
    } finally {
      retryPending.current = false
      setRetryingSave(false)
    }
  }
  useEffect(() => {
    request.current++
    pending.current = false
    setState('idle')
    setMessage('')
    return () => { invalidateRequests(request); pending.current = false }
  }, [testIdentity])
  const thinkingCapability = detectModelThinkingCapability(primaryModelMeta)
  const effectiveEffort = resolveSupportedEffort(thinkingCapability, thinkingEffort)
    ?? thinkingCapability.supportedEfforts[0]
    ?? 'medium'

  const test = async () => {
    if (pending.current || !testTarget) return
    pending.current = true
    const token = ++request.current
    setState('loading')
    setMessage('')
    try {
      const result = await onTest()
      if (token !== request.current) return
      setState(result.ok ? 'success' : 'error')
      setMessage(result.ok ? `连接测试通过：${result.model}` : result.error)
    } catch {
      if (token !== request.current) return
      setState('error')
      setMessage('连接测试未完成，请重试。')
    } finally {
      if (token === request.current) pending.current = false
    }
  }
  const field = (key: ModelParameterKey, placeholder?: string) => {
    const limits = MODEL_PARAMETER_LIMITS[key]
    const rawValue = values[key] ?? ''
    const error = modelParameterError(key, rawValue)
    const errorId = `${panelId}-${key}-error`
    return <label className="block min-w-0 text-[12px]" style={{ color: 'var(--text-muted)' }}>
      {limits.label}
      <TextField type="number" min={limits.min} max={limits.max} step={limits.step} placeholder={placeholder} aria-label={limits.label}
        value={rawValue} onChange={(event: ChangeEvent<HTMLInputElement>) => onChange(key, event.target.value)} aria-invalid={Boolean(error)} aria-describedby={error ? errorId : undefined}
        className="theme-input mt-1.5 w-full rounded-[var(--radius-md)] border px-2.5 py-2 text-[12.5px]" />
      {error && <span id={errorId} role="alert" className="mt-1 block text-[11.5px]" style={{ color: 'var(--danger)' }}>{error}</span>}
    </label>
  }
  return <SettingCard testId={`${testIdPrefix}model-advanced`}>
    <ActionButton variant="plain" padding="none" onClick={() => setExpanded(value => !value)} aria-expanded={expanded} aria-controls={panelId}
      className="-mx-2 w-[calc(100%+1rem)] gap-3 rounded-[var(--radius-md)] border-0 px-2 py-1 text-left" style={{ justifyContent: 'space-between' }} data-testid={`${testIdPrefix}model-advanced-toggle`}>
      <span className="min-w-0"><span className="block text-[13.5px] font-medium" style={{ color: 'var(--text-primary)' }}>高级设置</span>
        <span className="mt-1 block text-[12px]" style={{ color: 'var(--text-muted)' }}>思考强度、运行预算、生成参数与连通性测试</span></span>
      <ChevronRight size={14} className={`shrink-0 transition ${expanded ? 'rotate-90' : ''}`} aria-hidden="true" />
    </ActionButton>
    {expanded && <div id={panelId} className="view-transition mt-4 space-y-4 border-t pt-4" style={{ borderColor: 'var(--border-subtle)' }}>
      {typeof dailyTokenUsed === 'number' && (() => {
        const budget = Number.parseInt(values.dailyTokenBudget || '0', 10) || 0
        const ratio = budget > 0 ? Math.min(100, Math.round((dailyTokenUsed / budget) * 100)) : 0
        return (
          <div className="rounded-[var(--radius-md)] border px-3.5 py-2.5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-secondary)' }} data-testid={`${testIdPrefix}daily-token-usage`}>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
              <span style={{ color: 'var(--text-secondary)' }}>今日已用 Token</span>
              <span className="font-medium tabular-nums" style={{ color: 'var(--text-primary)' }}>
                {dailyTokenUsed.toLocaleString()}
                {budget > 0 ? ` / ${budget.toLocaleString()} (${ratio}%)` : '（不限额）'}
              </span>
            </div>
            {budget > 0 && (
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full" style={{ background: 'var(--border-subtle)' }}>
                <div className="h-full rounded-full transition-all" style={{ width: `${ratio}%`, background: ratio >= 90 ? 'var(--danger)' : 'var(--accent)' }} />
              </div>
            )}
          </div>
        )
      })()}
      {onThinkingEffortEnabledChange && (
        <div className="space-y-2 border-b pb-3.5" style={{ borderColor: 'var(--border-subtle)' }} data-testid={`${testIdPrefix}model-thinking`}>
          <SettingSwitch
            label="自定义思考强度"
            testId={`${testIdPrefix}custom-effort`}
            checked={thinkingCapability.supported && thinkingEffortEnabled}
            disabled={!thinkingCapability.supported}
            description={thinkingCapability.supported ? '仅设置主对话默认值，本次对话的选择优先。' : '当前模型不支持调节，沿用模型默认。'}
            onChange={onThinkingEffortEnabledChange}
          />
          {thinkingCapability.supported && thinkingEffortEnabled && onThinkingEffortChange && (
            <SettingRow label="默认强度">
              <SelectField
                aria-label="默认强度"
                data-testid={`${testIdPrefix}model-thinking-effort`}
                className="theme-input max-w-full rounded-[var(--radius-control)] border px-2.5 py-1.5 text-[12px]"
                style={{ width: '7.5rem' }}
                value={effectiveEffort}
                onChange={(event) => onThinkingEffortChange(event.target.value as ThinkingEffort)}
              >
                {thinkingCapability.supportedEfforts.map((level) => (
                  <option key={level} value={level}>{THINKING_EFFORT_LABELS[level]}</option>
                ))}
              </SelectField>
            </SettingRow>
          )}
        </div>
      )}
      <div className="space-y-3" data-testid={`${testIdPrefix}model-budget`}>
        <div className="grid gap-3 sm:grid-cols-2">
          {field('sessionTokenBudget')}
          {field('dailyTokenBudget')}
        </div>
        <p className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>预算填 0 表示不限制。</p>
      </div>
      <div className="space-y-3 border-t pt-3.5" style={{ borderColor: 'var(--border-subtle)' }} data-testid={`${testIdPrefix}model-generation`}>
        {onGenerationParamsEnabledChange && (
          <SettingSwitch
            label="自定义生成参数"
            testId={`${testIdPrefix}custom-generation`}
            checked={generationParamsEnabled}
            description="关闭时沿用模型默认，保留填写的数值。"
            onChange={onGenerationParamsEnabledChange}
          />
        )}
        {(generationParamsEnabled || !onGenerationParamsEnabledChange) && (
          <>
            <div className="grid gap-3 sm:grid-cols-3">
              {field('llmTemperature')}
              {field('llmTopP')}
              {field('llmMaxTokens', '留空沿用模型默认')}
            </div>
            <p className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>最大输出留空或填 0 沿用模型默认；Temperature 建议 0–2，Top-P 建议 0–1。</p>
          </>
        )}
      </div>
      {saveFailed && (
        <InlineNotice
          tone="danger"
          role="alert"
          testId={`${testIdPrefix}model-save-failed`}
          action={onRetrySave ? (
            <ActionButton
              size="sm"
              disabled={retryingSave}
              aria-busy={retryingSave}
              onClick={() => { void handleRetrySave() }}
            >
              {retryingSave ? '重试中…' : '重试保存'}
            </ActionButton>
          ) : undefined}
        >
          设置未保存，修改仍保留。
        </InlineNotice>
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-3 border-t pt-3.5" style={{ borderColor: 'var(--border-subtle)' }}>
        <ActionButton onClick={() => { void test() }} disabled={!testTarget || state === 'loading'} aria-busy={state === 'loading'}
          className="min-h-8 min-w-28 gap-1.5 whitespace-nowrap px-3 text-[12px]" data-testid={`${testIdPrefix}model-test`}>
          {state === 'loading' && <LoaderCircle size={12} className="shrink-0 animate-spin" aria-hidden="true" />}
          测试连接
        </ActionButton>
        <span className="min-w-0 break-all text-[12px]" style={{ color: 'var(--text-muted)' }}>{testTarget ? `主对话 · ${testTarget}` : '请先为主对话安排模型。'}</span>
      </div>
      {message && (
        <InlineNotice
          tone={state === 'success' ? 'success' : 'danger'}
          role="status"
          testId={`${testIdPrefix}model-status`}
        >
          {message}
        </InlineNotice>
      )}
    </div>}
  </SettingCard>
}
