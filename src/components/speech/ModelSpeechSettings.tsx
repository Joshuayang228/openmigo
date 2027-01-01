/**
 * 模型 → 语音设置卡（正式 SettingsWorkbench 与 Playground 语音候选唯一共享源）。
 *
 * 背景：步骤 1 已在 Playground 打磨并验收精简语音设置卡（云端音色按需展开，连接/伙伴音色/撤权归入
 *       Foundation Disclosure「高级」，默认系统朗读、语音输入与自动朗读关闭）。步骤 2 回流正式
 *       「设置 → 模型」时，必须由单一纯 UI 组件同时驱动正式设置、设置九区预览与语音实验候选，彻底消除双份拷贝。
 * 设计意图：保持纯受控 props、零 IPC/存储/音频副作用；无 DeepSeek 官方连接时通过行内引导明确说明
 *           需添加官方连接，同时保留免费系统朗读与禁用态云端控件。
 * 关键约束：
 * - 严禁直接访问 window.electronAPI、localStorage、fetch、navigator.mediaDevices 或 window.speechSynthesis；
 * - testIdPrefix 默认为空串，正式设置与语音实验候选沿用稳定 `speech-*` testId，九区预览透传 `settings-candidate-`。
 */

import { Play, Square } from 'lucide-react'
import {
  DEEPSEEK_SPEECH_VOICES,
  type DeepSeekSpeechVoiceId,
  type SpeechInputMode,
  type SpeechTtsMode,
} from '../../shared/speech'
import { ActionButton } from '../foundation/ActionButton'
import { Disclosure } from '../foundation/Disclosure'
import { InlineNotice } from '../foundation/InlineNotice'
import { SegmentedControl } from '../foundation/SegmentedControl'
import { SelectField } from '../foundation/SelectField'
import { SurfaceCard } from '../foundation/SurfaceCard'
import { SettingGroup, SettingRow, SettingSwitch } from '../settings/SettingsFields'

interface SpeechConnectionOption {
  id: string
  label: string
}

interface SpeechCompanionOption {
  id: string
  name: string
}

export interface ModelSpeechSettingsProps {
  /** 是否在外部包裹 SettingGroup（title="语音"）；SettingsWorkbench 开启，独立页头场景关闭。 */
  showGroupHeader?: boolean
  /** 当无官方 DeepSeek 连接时是否在卡片内显示精简引导条；独立 EmptyState 场景可关闭避免重复。 */
  showEmptyNotice?: boolean
  onGuideOfficialConnection?: () => void
  testIdPrefix?: string
  officialConnections: readonly SpeechConnectionOption[]
  companions: readonly SpeechCompanionOption[]
  effectiveInputEnabled: boolean
  inputMode: SpeechInputMode
  effectiveTtsMode: SpeechTtsMode
  showCloudVoiceSettings: boolean
  defaultVoice: DeepSeekSpeechVoiceId
  effectiveAutoReadEnabled: boolean
  isAuditioning: boolean
  speechConnectionId: string
  activeRoleId: string
  roleVoices: Record<string, DeepSeekSpeechVoiceId>
  hasAnyCloudConsent: boolean
  onToggleInput: (next: boolean) => void
  onChangeInputMode: (mode: SpeechInputMode) => void
  onChangeTtsMode: (mode: SpeechTtsMode) => void
  onChangeDefaultVoice: (voice: DeepSeekSpeechVoiceId) => void
  onAudition: () => void
  onToggleAutoRead: (next: boolean) => void
  onChangeConnection: (connectionId: string) => void
  onChangeRole: (roleId: string) => void
  onChangeRoleVoice: (voice: 'default' | DeepSeekSpeechVoiceId) => void
  onRevokeCloudConsents: () => void
}

export function ModelSpeechSettings({
  showGroupHeader = true,
  showEmptyNotice = true,
  onGuideOfficialConnection,
  testIdPrefix = '',
  officialConnections,
  companions,
  effectiveInputEnabled,
  inputMode,
  effectiveTtsMode,
  showCloudVoiceSettings,
  defaultVoice,
  effectiveAutoReadEnabled,
  isAuditioning,
  speechConnectionId,
  activeRoleId,
  roleVoices,
  hasAnyCloudConsent,
  onToggleInput,
  onChangeInputMode,
  onChangeTtsMode,
  onChangeDefaultVoice,
  onAudition,
  onToggleAutoRead,
  onChangeConnection,
  onChangeRole,
  onChangeRoleVoice,
  onRevokeCloudConsents,
}: ModelSpeechSettingsProps) {
  const hasOfficialConnection = officialConnections.length > 0
  const resolvedRoleId = companions.some((item) => item.id === activeRoleId)
    ? activeRoleId
    : (companions[0]?.id ?? activeRoleId)

  const card = (
    <SurfaceCard className="space-y-4" data-testid={`${testIdPrefix}speech-settings-card`}>
      {!hasOfficialConnection && showEmptyNotice && (
        <div data-testid={`${testIdPrefix}speech-empty-official-notice`}>
          <InlineNotice
            tone="info"
            action={onGuideOfficialConnection ? (
              <ActionButton
                size="sm"
                variant="default"
                data-testid={`${testIdPrefix}speech-empty-guide-btn`}
                onClick={onGuideOfficialConnection}
              >
                添加官方连接
              </ActionButton>
            ) : undefined}
          >
            需在上方添加 DeepSeek 官方连接后才可开启云端语音；系统朗读仍可免费使用。
          </InlineNotice>
        </div>
      )}

      <SettingSwitch
        label="语音输入"
        description="按录音时长计费，结果插入草稿。"
        checked={effectiveInputEnabled}
        disabled={!hasOfficialConnection}
        testId={`${testIdPrefix}speech-input-switch`}
        onChange={onToggleInput}
      />

      {effectiveInputEnabled && (
        <div
          className="border-t pt-4"
          style={{ borderColor: 'var(--border-subtle)' }}
          data-testid={`${testIdPrefix}speech-input-mode-row`}
        >
          <SettingRow
            label="转写模式"
            description={inputMode === 'segmented' ? '停顿后分段转写，按段计费。' : '停录后整段转写，按时长计费。'}
          >
            <SegmentedControl
              ariaLabel="语音转写模式"
              value={inputMode}
              onChange={(id) => onChangeInputMode(id as SpeechInputMode)}
              items={[
                { id: 'segmented', label: '边说边转' },
                { id: 'whole', label: '结束后转写' },
              ]}
            />
          </SettingRow>
        </div>
      )}

      <div className="border-t pt-4" style={{ borderColor: 'var(--border-subtle)' }}>
        <SettingRow label="伙伴朗读" description="系统免费；DeepSeek 按字符计费。">
          <SegmentedControl
            ariaLabel="伙伴朗读方式"
            value={effectiveTtsMode}
            onChange={(id) => onChangeTtsMode(id as SpeechTtsMode)}
            items={[
              { id: 'system', label: '系统' },
              { id: 'deepseek', label: 'DeepSeek', disabled: !hasOfficialConnection },
              { id: 'off', label: '关闭' },
            ]}
          />
        </SettingRow>
      </div>

      {showCloudVoiceSettings && (
        <div
          className="space-y-4 border-t pt-4"
          style={{ borderColor: 'var(--border-subtle)' }}
          data-testid={`${testIdPrefix}speech-cloud-options`}
        >
          <SettingRow label="默认音色">
            <div className="flex flex-wrap items-center gap-2">
              <SegmentedControl
                ariaLabel="全局默认音色"
                value={defaultVoice}
                onChange={(id) => onChangeDefaultVoice(id as DeepSeekSpeechVoiceId)}
                items={DEEPSEEK_SPEECH_VOICES.map((voice) => ({ id: voice.id, label: voice.labelZh }))}
              />
              <ActionButton
                size="sm"
                variant={isAuditioning ? 'solid' : 'default'}
                tone={isAuditioning ? 'accent' : 'neutral'}
                data-testid={`${testIdPrefix}speech-audition-btn`}
                onClick={onAudition}
              >
                {isAuditioning ? (
                  <>
                    <Square size={12} aria-hidden="true" />
                    <span>停止</span>
                  </>
                ) : (
                  <>
                    <Play size={12} aria-hidden="true" />
                    <span>试听</span>
                  </>
                )}
              </ActionButton>
            </div>
          </SettingRow>

          <SettingSwitch
            label="新回复自动朗读"
            description="开启后新回复将持续产生云端费用。"
            checked={effectiveAutoReadEnabled}
            testId={`${testIdPrefix}speech-autoread-switch`}
            onChange={onToggleAutoRead}
          />
        </div>
      )}

      <div
        className="border-t pt-3"
        style={{ borderColor: 'var(--border-subtle)' }}
        data-testid={`${testIdPrefix}speech-advanced-disclosure`}
      >
        <Disclosure summary="高级" contentClassName="mt-3 space-y-4">
          <SettingRow label="官方连接">
            <div className="w-full sm:w-52">
              <SelectField
                aria-label="DeepSeek 官方语音连接"
                data-testid={`${testIdPrefix}speech-connection-select`}
                value={hasOfficialConnection ? speechConnectionId : ''}
                disabled={!hasOfficialConnection}
                onChange={(event) => onChangeConnection(event.target.value)}
              >
                {hasOfficialConnection ? (
                  officialConnections.map((item) => (
                    <option key={item.id} value={item.id}>{item.label}</option>
                  ))
                ) : (
                  <option value="">无可用官方连接</option>
                )}
              </SelectField>
            </div>
          </SettingRow>

          <SettingRow label="伙伴音色" stacked>
            <div className="flex flex-wrap items-center gap-2">
              <div className="w-28 shrink-0">
                <SelectField
                  aria-label="选择伙伴"
                  data-testid={`${testIdPrefix}speech-role-select`}
                  value={resolvedRoleId}
                  disabled={companions.length === 0}
                  onChange={(event) => onChangeRole(event.target.value)}
                >
                  {companions.length > 0 ? (
                    companions.map((item) => (
                      <option key={item.id} value={item.id}>{item.name}</option>
                    ))
                  ) : (
                    <option value="">暂无伙伴</option>
                  )}
                </SelectField>
              </div>
              <SegmentedControl
                ariaLabel="当前伙伴音色"
                value={roleVoices[resolvedRoleId] ?? 'default'}
                onChange={(val) => onChangeRoleVoice(val as 'default' | DeepSeekSpeechVoiceId)}
                items={[
                  { id: 'default', label: '跟随默认' },
                  ...DEEPSEEK_SPEECH_VOICES.map((voice) => ({ id: voice.id, label: voice.labelZh })),
                ]}
              />
            </div>
          </SettingRow>

          <SettingRow label="云端授权" description="关闭云端语音并切回免费系统朗读。">
            <ActionButton
              size="sm"
              variant="default"
              tone="danger"
              disabled={!hasAnyCloudConsent}
              data-testid={`${testIdPrefix}speech-revoke-consents`}
              onClick={onRevokeCloudConsents}
            >
              撤销授权
            </ActionButton>
          </SettingRow>
        </Disclosure>
      </div>
    </SurfaceCard>
  )

  if (!showGroupHeader) return card
  return <SettingGroup title="语音">{card}</SettingGroup>
}
