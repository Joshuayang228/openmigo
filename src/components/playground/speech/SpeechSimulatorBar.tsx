/**
 * DeepSeek 语音 Playground 顶部模拟控制栏（严格隔离在产品样张之外）。
 *
 * 背景：所有场景切换、处理中子态、异常类型、宽窄屏、模拟聊天模型/会话与边缘事件触发
 *       均归口到产品画布之外的虚线控制栏，确保下方产品样张干净纯粹。
 * 设计意图：仅复用 Foundation 控件与 Playground 标准切换条（data-playground-switcher），无业务逻辑耦合。
 */

import { type SpeechInputMode } from '../../../shared/speech'
import { ActionButton } from '../../foundation/ActionButton'
import { SegmentedControl } from '../../foundation/SegmentedControl'
import { SelectField } from '../../foundation/SelectField'
import {
  CHAT_MODEL_OPTIONS,
  ERROR_SCENARIO_OPTIONS,
  LOADING_SUB_OPTIONS,
  SCENE_OPTIONS,
  type PlaybackChannel,
  type SpeechCandidateScene,
  type SpeechErrorScenario,
  type SpeechLoadingSubScene,
} from './speech-candidate-fixtures'

export interface SpeechSimulatorBarProps {
  scene: SpeechCandidateScene
  loadingSub: SpeechLoadingSubScene
  widthMode: 'wide' | 'narrow'
  errorScenario: SpeechErrorScenario
  chatModel: string
  sessionName: '会话 A' | '会话 B'
  inputMode: SpeechInputMode
  isRecording: boolean
  canSimulateLimit: boolean
  canToggleAutoStream: boolean
  playbackChannel: PlaybackChannel
  onSelectScene: (scene: SpeechCandidateScene) => void
  onSelectLoadingSub: (sub: SpeechLoadingSubScene) => void
  onSelectWidth: (width: 'wide' | 'narrow') => void
  onSelectErrorScenario: (scenario: SpeechErrorScenario) => void
  onChangeChatModel: (model: string) => void
  onSwitchSession: (session: '会话 A' | '会话 B') => void
  onSimulateUtterance: () => void
  onSimulatePartialFail: () => void
  onSimulateLimit: () => void
  onToggleAutoStream: () => void
  onAdvanceStreamSegment: () => void
  onStopAllPlayback: () => void
}

export function SpeechSimulatorBar({
  scene,
  loadingSub,
  widthMode,
  errorScenario,
  chatModel,
  sessionName,
  inputMode,
  isRecording,
  canSimulateLimit,
  canToggleAutoStream,
  playbackChannel,
  onSelectScene,
  onSelectLoadingSub,
  onSelectWidth,
  onSelectErrorScenario,
  onChangeChatModel,
  onSwitchSession,
  onSimulateUtterance,
  onSimulatePartialFail,
  onSimulateLimit,
  onToggleAutoStream,
  onAdvanceStreamSegment,
  onStopAllPlayback,
}: SpeechSimulatorBarProps) {
  const canPushSegmentEvent = isRecording && inputMode === 'segmented'

  return (
    <section
      aria-label="语音模拟控制栏"
      data-testid="speech-simulator-bar"
      className="space-y-2.5 rounded-[var(--radius-card)] border border-dashed px-3.5 py-3"
      style={{
        borderColor: 'var(--border-color)',
        background: 'color-mix(in srgb, var(--bg-secondary) 72%, transparent)',
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>状态</span>
          <div data-playground-switcher role="tablist" aria-label="语音候选四态">
            {SCENE_OPTIONS.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={scene === item.id}
                data-selected={scene === item.id ? 'true' : undefined}
                data-testid={`speech-scene-${item.id}`}
                onClick={() => onSelectScene(item.id)}
                className="px-2.5 py-1 text-[11px]"
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
        <div data-playground-switcher role="group" aria-label="语音样张宽度">
          {([['wide', '宽屏'], ['narrow', '窄屏']] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={widthMode === id}
              data-selected={widthMode === id ? 'true' : undefined}
              data-testid={`speech-width-${id}`}
              onClick={() => onSelectWidth(id)}
              className="px-2 py-1 text-[11px]"
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {scene === 'loading' && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>处理子态</span>
          <div data-playground-switcher role="tablist" aria-label="处理中子态">
            {LOADING_SUB_OPTIONS.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={loadingSub === item.id}
                data-selected={loadingSub === item.id ? 'true' : undefined}
                data-testid={`speech-loading-${item.id}`}
                onClick={() => onSelectLoadingSub(item.id)}
                className="px-2 py-1 text-[11px]"
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {scene === 'error' && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>异常类型</span>
          <div data-playground-switcher role="tablist" aria-label="语音异常类型">
            {ERROR_SCENARIO_OPTIONS.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={errorScenario === item.id}
                data-selected={errorScenario === item.id ? 'true' : undefined}
                data-testid={`speech-error-${item.id}`}
                onClick={() => onSelectErrorScenario(item.id)}
                className="px-2 py-1 text-[11px]"
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
      )}

      <div
        className="flex flex-wrap items-center gap-2 border-t pt-2.5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="w-44 shrink-0">
          <SelectField
            aria-label="模拟切换聊天模型"
            data-testid="speech-chat-model-select"
            value={chatModel}
            onChange={(event) => onChangeChatModel(event.target.value)}
          >
            {CHAT_MODEL_OPTIONS.map((item) => (
              <option key={item.id} value={item.id}>{item.label}</option>
            ))}
          </SelectField>
        </div>
        <SegmentedControl
          ariaLabel="模拟当前会话"
          value={sessionName}
          onChange={(id) => onSwitchSession(id as '会话 A' | '会话 B')}
          items={[
            { id: '会话 A', label: '会话 A' },
            { id: '会话 B', label: '会话 B' },
          ]}
        />
        <ActionButton
          size="sm"
          variant="default"
          disabled={!canPushSegmentEvent}
          data-testid="speech-sim-utterance-btn"
          onClick={onSimulateUtterance}
        >
          模拟说一句
        </ActionButton>
        <ActionButton
          size="sm"
          variant="default"
          disabled={!canPushSegmentEvent}
          data-testid="speech-sim-partial-fail-btn"
          onClick={onSimulatePartialFail}
        >
          模拟部分失败
        </ActionButton>
        <ActionButton
          size="sm"
          variant="default"
          disabled={!canSimulateLimit}
          data-testid="speech-sim-limit-btn"
          onClick={onSimulateLimit}
        >
          模拟到 2 分钟上限
        </ActionButton>
        <ActionButton
          size="sm"
          variant={playbackChannel === 'auto' ? 'solid' : 'default'}
          tone={playbackChannel === 'auto' ? 'accent' : 'neutral'}
          disabled={playbackChannel !== 'auto' && !canToggleAutoStream}
          data-testid="speech-auto-stream-btn"
          onClick={onToggleAutoStream}
        >
          {playbackChannel === 'auto' ? '停止流式朗读' : '模拟新回复朗读'}
        </ActionButton>
        <ActionButton
          size="sm"
          variant="plain"
          disabled={playbackChannel !== 'auto'}
          data-testid="speech-sim-next-segment-btn"
          onClick={onAdvanceStreamSegment}
        >
          下一段
        </ActionButton>
        <ActionButton
          size="sm"
          variant="plain"
          disabled={playbackChannel === 'none'}
          data-testid="speech-stop-all-btn"
          onClick={onStopAllPlayback}
        >
          全部停止
        </ActionButton>
      </div>
    </section>
  )
}
