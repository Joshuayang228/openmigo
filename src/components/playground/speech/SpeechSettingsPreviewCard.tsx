/**
 * DeepSeek 语音 Playground 设置预览卡（设置预览 · 模型 → 语音）。
 *
 * 背景：遵守前端规范精简设置层级：默认系统朗读、输入与自动朗读关闭；
 *       语音输入开启后展开转写模式（「边说边转」与「结束后转写」独立授权）；
 *       伙伴朗读切至 DeepSeek 后展开默认音色/试听与自动朗读；
 *       官方连接、伙伴音色覆盖与撤销云端授权收纳至 Foundation Disclosure「高级」。
 */

import { Play, Square } from 'lucide-react'
import {
  DEEPSEEK_SPEECH_VOICES,
  type DeepSeekSpeechVoiceId,
  type SpeechInputMode,
  type SpeechTtsMode,
} from '../../../shared/speech'
import { ActionButton } from '../../foundation/ActionButton'
import { Disclosure } from '../../foundation/Disclosure'
import { SegmentedControl } from '../../foundation/SegmentedControl'
import { SelectField } from '../../foundation/SelectField'
import { SurfaceCard } from '../../foundation/SurfaceCard'
import { SettingGroup, SettingRow, SettingSwitch } from '../../settings/SettingsFields'
import { OFFICIAL_CONNECTIONS, SAMPLE_COMPANIONS, type PlaybackChannel } from './speech-candidate-fixtures'

export interface SpeechSettingsPreviewCardProps {
  hasOfficialConnection: boolean
  effectiveInputEnabled: boolean
  inputMode: SpeechInputMode
  effectiveTtsMode: SpeechTtsMode
  showCloudVoiceSettings: boolean
  defaultVoice: DeepSeekSpeechVoiceId
  effectiveAutoReadEnabled: boolean
  playbackChannel: PlaybackChannel
  speechConnectionId: string
  activeRoleId: string
  activeCompanionName: string
  effectiveVoiceLabel: string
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

export function SpeechSettingsPreviewCard({
  hasOfficialConnection,
  effectiveInputEnabled,
  inputMode,
  effectiveTtsMode,
  showCloudVoiceSettings,
  defaultVoice,
  effectiveAutoReadEnabled,
  playbackChannel,
  speechConnectionId,
  activeRoleId,
  activeCompanionName,
  effectiveVoiceLabel,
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
}: SpeechSettingsPreviewCardProps) {
  return (
    <SettingGroup title="设置预览 · 模型 → 语音">
      <SurfaceCard className="space-y-4" data-testid="speech-settings-card">
        <SettingSwitch
          label="语音输入"
          description="按录音时长计费，结果仅插入草稿，由你确认发送。"
          checked={effectiveInputEnabled}
          disabled={!hasOfficialConnection}
          testId="speech-input-switch"
          onChange={onToggleInput}
        />

        {/* 开启语音输入后展开转写模式：边说边转与结束后转写独立授权 */}
        {effectiveInputEnabled && (
          <div
            className="border-t pt-4"
            style={{ borderColor: 'var(--border-subtle)' }}
            data-testid="speech-input-mode-row"
          >
            <SettingRow
              label="转写模式"
              description={
                inputMode === 'segmented'
                  ? '停顿后分段上传并逐句预览，按段计费，已上传内容无法撤回。'
                  : '停止录音后整段上传转写，到 2 分钟上限先等待你确认。'
              }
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
          <SettingRow label="伙伴朗读" description="系统朗读免费；DeepSeek 云端按字符计费。">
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

        {/* 云端音色与自动朗读仅在 DeepSeek 模式下展开 */}
        {showCloudVoiceSettings && (
          <div
            className="space-y-4 border-t pt-4"
            style={{ borderColor: 'var(--border-subtle)' }}
            data-testid="speech-cloud-options"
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
                  variant={playbackChannel === 'audition' ? 'solid' : 'default'}
                  tone={playbackChannel === 'audition' ? 'accent' : 'neutral'}
                  data-testid="speech-audition-btn"
                  onClick={onAudition}
                >
                  {playbackChannel === 'audition' ? (
                    <>
                      <Square size={12} aria-hidden="true" />
                      <span>停止试听</span>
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
              description="开启后前台会话新回复将持续产生云端费用。"
              checked={effectiveAutoReadEnabled}
              testId="speech-autoread-switch"
              onChange={onToggleAutoRead}
            />
          </div>
        )}

        {/* 高级折叠区：连接选择、伙伴音色覆盖与撤销授权 */}
        <div className="border-t pt-3" style={{ borderColor: 'var(--border-subtle)' }} data-testid="speech-advanced-disclosure">
          <Disclosure summary="高级（连接、伙伴音色与授权）" contentClassName="mt-3 space-y-4">
            <SettingRow label="DeepSeek 官方连接">
              <div className="w-full sm:w-52">
                <SelectField
                  aria-label="DeepSeek 官方语音连接"
                  data-testid="speech-connection-select"
                  value={hasOfficialConnection ? speechConnectionId : ''}
                  disabled={!hasOfficialConnection}
                  onChange={(event) => onChangeConnection(event.target.value)}
                >
                  {hasOfficialConnection ? (
                    OFFICIAL_CONNECTIONS.map((item) => (
                      <option key={item.id} value={item.id}>{item.label}</option>
                    ))
                  ) : (
                    <option value="">无可用官方连接</option>
                  )}
                </SelectField>
              </div>
            </SettingRow>

            <SettingRow
              label="伙伴音色覆盖"
              description={`${activeCompanionName}当前使用：${effectiveVoiceLabel}`}
              stacked
            >
              <div className="flex flex-wrap items-center gap-2">
                <div className="w-28 shrink-0">
                  <SelectField
                    aria-label="选择伙伴"
                    data-testid="speech-role-select"
                    value={activeRoleId}
                    onChange={(event) => onChangeRole(event.target.value)}
                  >
                    {SAMPLE_COMPANIONS.map((item) => (
                      <option key={item.id} value={item.id}>{item.name}</option>
                    ))}
                  </SelectField>
                </div>
                <SegmentedControl
                  ariaLabel="当前伙伴音色"
                  value={roleVoices[activeRoleId] ?? 'default'}
                  onChange={(val) => onChangeRoleVoice(val as 'default' | DeepSeekSpeechVoiceId)}
                  items={[
                    { id: 'default', label: '跟随默认' },
                    ...DEEPSEEK_SPEECH_VOICES.map((voice) => ({ id: voice.id, label: voice.labelZh })),
                  ]}
                />
              </div>
            </SettingRow>

            <SettingRow label="云端语音授权" description="撤销后将关闭云端输入与朗读，立即切回免费系统朗读。">
              <ActionButton
                size="sm"
                variant="default"
                tone="danger"
                disabled={!hasAnyCloudConsent}
                data-testid="speech-revoke-consents"
                onClick={onRevokeCloudConsents}
              >
                撤销云端授权
              </ActionButton>
            </SettingRow>
          </Disclosure>
        </div>
      </SurfaceCard>
    </SettingGroup>
  )
}
