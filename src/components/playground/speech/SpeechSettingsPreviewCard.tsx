/**
 * DeepSeek 语音 Playground 设置卡（模型 → 语音）。
 *
 * 背景：按前端规范极简克制原则收口设置项：只保留计费/风险等删不掉的一行提示，
 *       控件本身已自明的状态不重复写说明小字；云端音色与自动朗读按需展开，
 *       连接、伙伴音色与撤销授权收纳进 Foundation Disclosure「高级」。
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
import { SettingRow, SettingSwitch } from '../../settings/SettingsFields'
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
    <SurfaceCard className="space-y-4" data-testid="speech-settings-card">
      <SettingSwitch
        label="语音输入"
        description="按录音时长计费，结果插入草稿。"
        checked={effectiveInputEnabled}
        disabled={!hasOfficialConnection}
        testId="speech-input-switch"
        onChange={onToggleInput}
      />

      {effectiveInputEnabled && (
        <div
          className="border-t pt-4"
          style={{ borderColor: 'var(--border-subtle)' }}
          data-testid="speech-input-mode-row"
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
            testId="speech-autoread-switch"
            onChange={onToggleAutoRead}
          />
        </div>
      )}

      <div className="border-t pt-3" style={{ borderColor: 'var(--border-subtle)' }} data-testid="speech-advanced-disclosure">
        <Disclosure summary="高级" contentClassName="mt-3 space-y-4">
          <SettingRow label="官方连接">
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

          <SettingRow label="伙伴音色" stacked>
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

          <SettingRow label="云端授权" description="关闭云端语音并切回免费系统朗读。">
            <ActionButton
              size="sm"
              variant="default"
              tone="danger"
              disabled={!hasAnyCloudConsent}
              data-testid="speech-revoke-consents"
              onClick={onRevokeCloudConsents}
            >
              撤销授权
            </ActionButton>
          </SettingRow>
        </Disclosure>
      </div>
    </SurfaceCard>
  )
}
