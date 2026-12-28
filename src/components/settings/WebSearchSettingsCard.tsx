import { useState, type ChangeEvent } from 'react'
import type { WebSearchProvider, WebSearchTestResult } from '../../shared/types'
import { ActionButton } from '../foundation/ActionButton'
import { SelectField } from '../foundation/SelectField'
import { TextField } from '../foundation/TextField'
import { SettingCard } from './SettingsFields'

const PROVIDER_OPTIONS: ReadonlyArray<{ id: WebSearchProvider; label: string; hint: string }> = [
  { id: 'deepseek', label: 'DeepSeek 搜索（推荐 · 复用 DeepSeek Key）', hint: '使用 DeepSeek 官方搜索接口，国内直连稳定；已配置 DeepSeek 对话连接时留空即可自动复用。' },
  { id: 'tavily', label: 'Tavily（免密兜底）', hint: '留空时使用免密模式作为基础兜底；填写自有 Key 可获得更稳定配额。' },
  { id: 'bocha', label: '博查 Bocha（国内直连）', hint: '适合中文检索与国内网络环境，需填写博查 API Key。' },
  { id: 'brave', label: 'Brave Search', hint: '独立搜索引擎索引，需填写 Brave Subscription Token。' },
  { id: 'serper', label: 'Serper（Google 搜索结果）', hint: '通过 Serper 获取 Google 搜索结果，需填写 X-API-KEY。' },
]

/**
 * 联网搜索服务商与密钥配置卡片。
 *
 * 背景：内置 web_search 此前硬编码 Tavily keyless，遇公用限流或国内环境无法替换。
 * 设计意图：在设置 → 模型页提供四家服务商切换、加密 Key 保存/清空与一键连通性测试。
 * 关键约束：Renderer 永不接收明文 Key，仅展示“已配置/未配置”；全部控件使用 Foundation。
 */
export function WebSearchSettingsCard({
  provider,
  hasApiKey,
  preview = false,
  testIdPrefix = '',
  onProviderChange,
  onSaveApiKey,
  onClearApiKey,
  onTest,
}: {
  provider: WebSearchProvider
  hasApiKey: boolean
  preview?: boolean
  testIdPrefix?: string
  onProviderChange: (provider: WebSearchProvider) => void
  onSaveApiKey: (apiKey: string) => Promise<void>
  onClearApiKey: () => Promise<void>
  onTest: (draftApiKey?: string) => Promise<WebSearchTestResult>
}) {
  const [draftKey, setDraftKey] = useState('')
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<WebSearchTestResult | null>(null)

  const currentOption = PROVIDER_OPTIONS.find((item) => item.id === provider) ?? PROVIDER_OPTIONS[0]
  const fieldClass = 'theme-input mt-1.5 h-9 w-full min-w-0 rounded-[var(--radius-md)] border px-3 text-[12.5px] outline-none'

  const handleSaveKey = async () => {
    const trimmed = draftKey.trim()
    if (!trimmed || saving || preview) return
    setSaving(true)
    setTestResult(null)
    try {
      await onSaveApiKey(trimmed)
      setDraftKey('')
    } finally {
      setSaving(false)
    }
  }

  const handleClearKey = async () => {
    if (saving || preview) return
    setSaving(true)
    setTestResult(null)
    try {
      await onClearApiKey()
      setDraftKey('')
    } finally {
      setSaving(false)
    }
  }

  const handleTest = async () => {
    if (testing || preview) return
    setTesting(true)
    setTestResult(null)
    try {
      const result = await onTest(draftKey.trim() || undefined)
      setTestResult(result)
    } catch {
      setTestResult({ ok: false, error: '搜索测试未完成，请稍后重试。' })
    } finally {
      setTesting(false)
    }
  }

  return (
    <SettingCard testId={`${testIdPrefix}settings-web-search-card`}>
      <div className="space-y-3.5">
        <div>
          <h3 className="text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            联网搜索
          </h3>
          <p className="mt-1 text-[12px]" style={{ color: 'var(--text-muted)' }}>
            {currentOption.hint}
          </p>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="min-w-0 text-[12px]" style={{ color: 'var(--text-muted)' }}>
            搜索服务商
            <SelectField
              aria-label="联网搜索服务商"
              value={provider}
              disabled={preview || saving || testing}
              onChange={(event) => {
                setTestResult(null)
                onProviderChange(event.target.value as WebSearchProvider)
              }}
              className={fieldClass}
            >
              {PROVIDER_OPTIONS.map((item) => (
                <option key={item.id} value={item.id}>{item.label}</option>
              ))}
            </SelectField>
          </label>

          <label className="min-w-0 text-[12px]" style={{ color: 'var(--text-muted)' }}>
            API Key（{hasApiKey ? '已加密保存' : provider === 'tavily' ? '未配置 · 使用免密兜底' : provider === 'deepseek' ? '留空自动复用 DeepSeek Key' : '未配置'}）
            <TextField
              aria-label="联网搜索 API Key"
              type="password"
              autoComplete="off"
              disabled={preview || saving || testing}
              placeholder={hasApiKey ? '输入新 Key 以覆盖，留空保持当前配置' : provider === 'tavily' ? '可留空（免密兜底）或粘贴 Tavily Key' : provider === 'deepseek' ? '留空自动复用 DeepSeek 对话 Key，或单独粘贴' : '粘贴你的搜索 API Key'}
              value={draftKey}
              onChange={(event: ChangeEvent<HTMLInputElement>) => {
                setDraftKey(event.target.value)
                if (testResult) setTestResult(null)
              }}
              className={fieldClass}
            />
          </label>
        </div>

        {testResult && (
          <p
            role={testResult.ok ? 'status' : 'alert'}
            className="text-[12px]"
            style={{ color: testResult.ok ? 'var(--success, var(--accent-fg))' : 'var(--danger)' }}
            data-testid="web-search-test-result"
          >
            {testResult.ok
              ? `搜索正常（${testResult.provider}${testResult.keyless ? ' · 免密模式' : ''}，返回 ${testResult.resultCount} 条，${testResult.ms}ms）`
              : testResult.error}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          {hasApiKey && (
            <ActionButton
              size="sm"
              variant="default"
              disabled={preview || saving || testing}
              onClick={() => { void handleClearKey() }}
            >
              清除已存 Key
            </ActionButton>
          )}
          <ActionButton
            size="sm"
            variant="default"
            disabled={preview || saving || testing}
            onClick={() => { void handleTest() }}
            data-testid="web-search-test-btn"
          >
            {testing ? '测试中…' : '测试搜索'}
          </ActionButton>
          <ActionButton
            size="sm"
            variant="solid"
            tone="accent"
            disabled={preview || saving || testing || !draftKey.trim()}
            onClick={() => { void handleSaveKey() }}
            data-testid="web-search-save-btn"
          >
            {saving ? '保存中…' : '保存 Key'}
          </ActionButton>
        </div>
      </div>
    </SettingCard>
  )
}
