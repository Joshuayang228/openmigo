/**
 * 对话显示与模型自定义 P0 隔离实验候选。
 *
 * 背景：沿用 docs/requirements/chat-display-options.md 施工合同，对话显示预设与模型高级参数
 *       自定义仍处于未验收实验阶段，不能混入正式设置外观页的同源样张。
 * 设计意图：独立承接「对话显示 / 模型高级」对照实验与模拟消息预览，所有状态仅驻留当前组件内存。
 * 关键约束：禁止调用 window.electronAPI、localStorage 或发起真实网络/模型请求。
 */
import { useState, type ChangeEvent } from 'react'
import { ChevronRight, FileText } from 'lucide-react'
import { MODEL_PARAMETER_LIMITS, modelParameterError } from '../../shared/model-parameters'
import { ActionButton } from '../foundation/ActionButton'
import { SegmentedControl } from '../foundation/SegmentedControl'
import { SelectField } from '../foundation/SelectField'
import { TextField } from '../foundation/TextField'
import { SettingCard, SettingRow, SettingSwitch } from '../settings/SettingsFields'

const labels = {
  reasoning: '显示思考过程',
  elapsed: '显示工作耗时',
  tools: '显示工具调用详情',
  usage: '显示 Token 用量',
  cost: '显示费用估算',
  model: '显示模型名称',
  shortcut: '显示思考强度快捷入口',
}
type Flag = keyof typeof labels
const flags = Object.keys(labels) as Flag[]
const presets: Record<string, Flag[]> = { 沉浸: [], 标准: ['reasoning', 'elapsed'], 专业: flags }
const items = (names: string[]) => names.map((id) => ({ id, label: id }))
const levels = ['关闭思考', '低', '中', '高', '极高']
const fields = ['llmTemperature', 'llmTopP', 'llmMaxTokens'] as const
const muted = { color: 'var(--text-muted)' }

export function ChatDisplayCandidate() {
  const [visible, setVisible] = useState<Flag[]>(presets.标准)
  const [tab, setTab] = useState('对话显示')
  const [scene, setScene] = useState('完成')
  const [expanded, setExpanded] = useState(false)
  const [supported, setSupported] = useState(true)
  const [custom, setCustom] = useState(false)
  const [effort, setEffort] = useState('中')
  const [override, setOverride] = useState('')
  const [generation, setGeneration] = useState(false)
  const [draft, setDraft] = useState({ llmTemperature: '0.7', llmTopP: '1', llmMaxTokens: '' })
  const show = (key: Flag) => visible.includes(key)
  // 逐项微调后组合可能重新匹配预设。只从展示项推导选中态，切换预设不能改写模型或会话参数。
  const mode = Object.keys(presets).find((name) => presets[name].length === visible.length && presets[name].every(show))
  const active = scene === '思考' || scene === '执行'
  const reasoning = show('reasoning')
  const tools = show('tools') && scene !== '思考'
  const details = reasoning || tools
  const status = scene === '思考' ? '思考中' : scene === '执行' ? '正在整理文件' : ''
  const time = scene === '思考' ? '38秒' : scene === '执行' ? '1分12秒' : '2分4秒'
  const title = active ? status + (show('elapsed') ? ' · ' + time : '') : show('elapsed') ? '用时 ' + time : '查看过程'
  const effective = supported ? override || (custom ? effort : '模型默认') : '模型默认'
  const modelName = supported ? '示例模型 A' : '示例模型 B'
  const options = levels.map((level) => <option key={level} value={level}>{level}</option>)
  const selectClass = 'theme-input max-w-full rounded-[var(--radius-control)] border px-2 py-1 text-[12px]'

  return (
    <SettingCard testId="chat-display-candidate">
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <SegmentedControl ariaLabel="偏好样张" items={items(['对话显示', '模型高级'])} value={tab} onChange={setTab} />
          <span className="text-[12px]" style={muted}>仅预览 · 模拟数据</span>
        </div>
        {tab === '对话显示' ? (
          <SettingRow label={mode ? '显示模式' : '显示模式 · 自定义'} description="只改变聊天中看到的信息。">
            <SegmentedControl ariaLabel="显示模式" items={items(Object.keys(presets))} value={mode ?? ''} onChange={(name) => setVisible(presets[name])} />
          </SettingRow>
        ) : (
          <SettingRow label="模型能力样张">
            <SegmentedControl ariaLabel="模型能力" items={items(['可调强度', '不支持'])} value={supported ? '可调强度' : '不支持'} onChange={(id) => setSupported(id === '可调强度')} />
          </SettingRow>
        )}
        <div className="space-y-3 rounded-[var(--radius-card)] p-3 text-[13px]" style={{ background: 'var(--bg-primary)', color: 'var(--text-primary)' }} data-testid="chat-display-preview">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium">小林 {show('model') && <span className="text-[12px]" style={muted}> · {modelName}</span>}</span>
            <SelectField aria-label="消息场景" className={selectClass} style={{ width: '7rem' }} value={scene} onChange={(e) => { setScene(e.target.value); setExpanded(false) }}>
              {['思考', '执行', '等待审批', '失败', '完成'].map((value) => <option key={value}>{value}</option>)}
            </SelectField>
          </div>
          {scene !== '思考' && <p>好，我来整理这周的笔记。</p>}
          {details ? (
            <ActionButton variant="plain" aria-expanded={expanded} className="gap-1 border-0 !px-0 text-[12px] tabular-nums" style={muted} onClick={() => setExpanded(!expanded)}>
              <span className={active ? 'text-shimmer' : ''}>{title}</span><ChevronRight size={14} className={expanded ? 'rotate-90' : ''} />
            </ActionButton>
          ) : (active || show('elapsed')) && <p className="text-[12px] tabular-nums" style={muted}>{title}</p>}
          {expanded && details && (
            <div className="space-y-1 border-l pl-3 text-[12px]" style={{ ...muted, borderColor: 'var(--border-subtle)' }}>
              {reasoning && <p>思考摘要 · 按日期归类，再提取待办。</p>}
              {tools && <p>读取文件 · 本周笔记.md</p>}
            </div>
          )}
          {scene === '等待审批' && <p>等待你确认是否写入「周报.md」</p>}
          {scene === '失败' && <p style={{ color: 'var(--danger)' }}>写入失败，文件未保存。</p>}
          {scene === '完成' && (
            <>
              <p>整理好了，没做完的事都放在最后一节。</p>
              <div className="flex items-center gap-1" style={{ color: 'var(--accent-fg)' }}><FileText size={14} />周报.md</div>
              <div className="flex flex-wrap gap-3 text-[12px] tabular-nums" style={muted}>
                {show('usage') && <span>输入 1,280 · 输出 320 Token</span>}
                {show('cost') && <span>预估 ¥0.012</span>}
              </div>
            </>
          )}
          {supported && show('shortcut') && (
            <div className="flex flex-wrap items-center justify-end gap-2 text-[12px]" style={muted}>
              本次对话
              <SelectField aria-label="本次对话思考强度" className={selectClass} style={{ width: '7rem' }} value={override} onChange={(e) => setOverride(e.target.value)}>
                <option value="">跟随设置</option>{options}
              </SelectField>
            </div>
          )}
        </div>
        {tab === '对话显示' ? (
          <div>
            {flags.map((key) => (
              <SettingSwitch
                key={key}
                label={labels[key]}
                testId={'display-' + key}
                checked={show(key)}
                description={key === 'tools' ? '审批、错误和生成的文件始终可见。' : key === 'shortcut' ? '仅支持调节的模型可用，隐藏后保留本次选择。' : ''}
                onChange={(checked) => setVisible((current) => checked ? [...current, key] : current.filter((item) => item !== key))}
              />
            ))}
          </div>
        ) : (
          <div className="space-y-2">
            <SettingSwitch
              label="自定义思考强度"
              testId="custom-effort"
              checked={supported && custom}
              disabled={!supported}
              onChange={setCustom}
              description={supported ? '仅设置主对话默认值，本次对话的选择优先。' : '当前模型不支持调节，沿用模型默认。'}
            />
            {supported && custom && (
              <SettingRow label="默认强度">
                <SelectField aria-label="默认强度" className={selectClass} style={{ width: '7rem' }} value={effort} onChange={(e) => setEffort(e.target.value)}>{options}</SelectField>
              </SettingRow>
            )}
            <p className="text-[12px]" style={muted}>本次对话 · {effective}{supported && override ? '（会话指定）' : ''}</p>
            <SettingSwitch label="自定义生成参数" testId="custom-generation" checked={generation} onChange={setGeneration} description="关闭时沿用模型默认，保留填写的数值。" />
            {generation && (
              <div className="grid gap-3 grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))]">
                {fields.map((key) => {
                  const { label, min, max, step } = MODEL_PARAMETER_LIMITS[key]
                  const error = modelParameterError(key, draft[key])
                  return (
                    <label key={key} className="min-w-0 text-[12px]" style={muted}>
                      {label}
                      <TextField
                        type="number"
                        min={min}
                        max={max}
                        step={step}
                        value={draft[key]}
                        placeholder="模型默认"
                        aria-invalid={Boolean(error)}
                        className="theme-input mt-1 w-full rounded-[var(--radius-control)] border px-2 py-1"
                        onChange={(e: ChangeEvent<HTMLInputElement>) => setDraft({ ...draft, [key]: e.target.value })}
                      />
                      {error && <span role="alert" style={{ color: 'var(--danger)' }}>{error}</span>}
                    </label>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </SettingCard>
  )
}
