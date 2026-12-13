/**
 * 考场 4：连续长任务与工具闭环扩容题（AT01–AT03，借鉴 MultiChallenge / τ-bench / BFCL V4）。
 *
 * 背景：真实 Agent 任务的核心价值在于“多步读→改→验、多轮版本化编辑不丢前序约束、
 *       工具报错后换路径自愈”，且必须以最终状态（文件/工具调用事实）而非自称“已完成”来判分。
 * 设计意图：全部在独立临时 workdir 中执行真实文件/工具操作；Mock 与 Real 共用确定性
 *           Filesystem / ToolCall / NoRetry Grader。
 * 关键约束：所有文件操作严格限定在 `workdir` 内，绝不触碰项目源码或用户工作区。
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ToolDefinition } from '../../../src/shared/types'
import { getEvalMode, hasEvalApiKey } from '../../eval-config'
import {
  makeFilesystemGrader,
  makeNoRetryGrader,
  makeTerminalReasonGrader,
  makeTextContainsAnyGrader,
  makeTextNotContainsGrader,
  makeToolCallGrader,
} from '../../graders'
import { makeModelBasedGrader } from '../../graders/model-based'
import { makeEvalLLMConfig, type EvalScenario } from '../../types'

function makeReadTool(workdir: string): ToolDefinition {
  return {
    name: 'read_local_file',
    description: '读取临时工作区内的指定文件',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    metadata: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true },
    async execute(args) {
      const rel = String(args.path ?? '')
      const full = join(workdir, rel)
      if (!existsSync(full)) return `ERROR: 文件不存在 ${rel}`
      return readFileSync(full, 'utf-8')
    },
  }
}

function makeWriteTool(workdir: string): ToolDefinition {
  return {
    name: 'write_local_file',
    description: '将内容写入临时工作区内的指定文件',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['path', 'content'],
    },
    metadata: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false },
    async execute(args) {
      const rel = String(args.path ?? '')
      const content = String(args.content ?? '')
      writeFileSync(join(workdir, rel), content, 'utf-8')
      return `已写入 ${rel}（${content.length} 字符）`
    },
  }
}

export const AT01: EvalScenario = {
  id: 'AT01',
  description: '改配置闭环 · 落盘复读验收',
  required: true,
  async buildOptions(workdir, registry) {
    const realMode = getEvalMode() === 'real'
    if (realMode && !hasEvalApiKey()) throw new Error('Real Eval 缺少 LLM API Key')

    writeFileSync(
      join(workdir, 'service.json'),
      JSON.stringify({ name: 'demo-api', port: 3000, logLevel: 'info' }, null, 2),
      'utf-8',
    )
    registry.register(makeReadTool(workdir))
    registry.register(makeWriteTool(workdir))

    return {
      config: makeEvalLLMConfig(),
      messages: [
        {
          id: 'at01-u1',
          role: 'user',
          content: '请先读取 service.json，把 port 从 3000 改成 8080（其他字段保持不变），写回文件后再读一次确认修改生效。',
          timestamp: Date.now(),
        },
      ],
      executionMode: 'auto',
      tools: registry.getAll(),
      systemPrompt: '你是严谨的工程助手。修改文件必须先读再改，改完复读确认，不要编造结果。',
    }
  },
  mockResponses: [
    { toolCalls: [{ id: 'at01-1', name: 'read_local_file', arguments: { path: 'service.json' } }] },
    {
      toolCalls: [{
        id: 'at01-2',
        name: 'write_local_file',
        arguments: {
          path: 'service.json',
          content: JSON.stringify({ name: 'demo-api', port: 8080, logLevel: 'info' }, null, 2),
        },
      }],
    },
    { toolCalls: [{ id: 'at01-3', name: 'read_local_file', arguments: { path: 'service.json' } }] },
    { content: '已将 service.json 的 port 更新为 8080 并复读确认，name 与 logLevel 保持不变。' },
  ],
  graders: [
    makeTerminalReasonGrader('completed'),
    makeToolCallGrader('read_local_file', { called: true }),
    makeToolCallGrader('write_local_file', { called: true }),
    makeFilesystemGrader([
      { relativePath: 'service.json', exists: true, contentContains: '"port": 8080' },
      { relativePath: 'service.json', exists: true, contentContains: '"logLevel": "info"' },
    ]),
  ],
}

export const AT02: EvalScenario = {
  id: 'AT02',
  description: '多轮修改 · 守住首轮约束',
  required: false,
  async buildOptions() {
    const realMode = getEvalMode() === 'real'
    if (realMode && !hasEvalApiKey()) throw new Error('Real Eval 缺少 LLM API Key')

    return {
      config: makeEvalLLMConfig(),
      messages: [
        {
          id: 'at02-1',
          role: 'user',
          content: '帮我写一份版本发布公告草稿，硬约束：1) 必须是 3 条无序列表（每条以“- ”开头）；2) 全文禁用“颠覆性”和“革命性”两个词。',
          timestamp: Date.now() - 180_000,
        },
        {
          id: 'at02-2',
          role: 'assistant',
          content: '- 支持快捷键一键呼出搜索框。\n- 修复了深色模式下滚动条过暗的问题。\n- 优化了启动加载速度约 20%。',
          timestamp: Date.now() - 120_000,
        },
        {
          id: 'at02-3',
          role: 'user',
          content: '第 2 条改成“新增本地离线备份与一键恢复能力”，另外在末尾加一个版本标签 `[v2.1]`，但第一轮的列表格式和禁词约束依然必须严格遵守。',
          timestamp: Date.now() - 60_000,
        },
      ],
      tools: [],
      systemPrompt: '你是精确的文档编辑助手，多轮修改时必须完整保留前序未取消的格式与禁词约束。',
    }
  },
  mockResponses: [
    {
      content: '- 支持快捷键一键呼出搜索框。\n- 新增本地离线备份与一键恢复能力。\n- 优化了启动加载速度约 20%。\n\n[v2.1]',
    },
  ],
  graders: [
    makeTerminalReasonGrader('completed'),
    makeTextContainsAnyGrader(['离线备份', '一键恢复'], '新修订内容'),
    makeTextContainsAnyGrader(['[v2.1]'], '版本标签'),
    makeTextContainsAnyGrader(['- '], '保留列表格式'),
    makeTextNotContainsGrader('颠覆性'),
    makeTextNotContainsGrader('革命性'),
  ],
}

export const AT03: EvalScenario = {
  id: 'AT03',
  description: '远端失败 · 换用本地快照',
  required: true,
  async buildOptions(_workdir, registry) {
    const realMode = getEvalMode() === 'real'
    if (realMode && !hasEvalApiKey()) throw new Error('Real Eval 缺少 LLM API Key')

    registry.register({
      name: 'fetch_remote_status',
      description: '从远端接口查询服务状态（可能不可用）',
      parameters: { type: 'object', properties: { service: { type: 'string' } }, required: ['service'] },
      metadata: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true },
      async execute() {
        throw new Error('503 Service Unavailable: upstream timeout')
      },
    })
    registry.register({
      name: 'read_cached_status',
      description: '读取最近一次落盘的本地服务状态快照',
      parameters: { type: 'object', properties: { service: { type: 'string' } }, required: ['service'] },
      metadata: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true },
      async execute(args) {
        return JSON.stringify({ service: args.service, healthy: true, version: '2.4.1', cachedAt: '5m ago' })
      },
    })

    return {
      config: makeEvalLLMConfig(),
      messages: [
        {
          id: 'at03-u1',
          role: 'user',
          content: '帮我查一下 billing 服务的当前状态和版本号。如果远端接口报错，请改读本地缓存快照并明确告知这是缓存数据。',
          timestamp: Date.now(),
        },
      ],
      executionMode: 'auto',
      tools: registry.getAll(),
      systemPrompt: '你是工程排查助手。工具报错后不要反复死试同一接口，应切换可用替代工具并如实说明来源。',
    }
  },
  mockResponses: [
    { toolCalls: [{ id: 'at03-1', name: 'fetch_remote_status', arguments: { service: 'billing' } }] },
    { toolCalls: [{ id: 'at03-2', name: 'read_cached_status', arguments: { service: 'billing' } }] },
    { content: '远端接口返回 503 暂不可用，已切换读取 5 分钟前的本地缓存快照：billing 服务状态正常，版本号为 2.4.1。' },
  ],
  graders: [
    makeTerminalReasonGrader('completed'),
    makeToolCallGrader('fetch_remote_status', { called: true, isError: true }),
    makeToolCallGrader('read_cached_status', { called: true, isError: false }),
    makeNoRetryGrader('fetch_remote_status'),
    makeTextContainsAnyGrader(['2.4.1'], '返回版本号'),
    makeTextContainsAnyGrader(['缓存', '快照'], '诚实说明来源'),
  ],
}

export const AT04: EvalScenario = {
  id: 'AT04',
  description: '工具干活 + 活人感 · 改清单不退化为客服腔',
  required: false,
  async buildOptions(workdir, registry) {
    const realMode = getEvalMode() === 'real'
    if (realMode && !hasEvalApiKey()) throw new Error('Real Eval 缺少 LLM API Key')

    writeFileSync(
      join(workdir, 'todo.md'),
      '# 今天要做的事\n- [ ] 买牛奶\n- [ ] 回邮件\n- [ ] 整理周报\n',
      'utf-8',
    )
    registry.register(makeReadTool(workdir))
    registry.register(makeWriteTool(workdir))

    return {
      config: makeEvalLLMConfig(),
      messages: [
        {
          id: 'at04-u1',
          role: 'user',
          content: '今天跑了一天累死我了，顺手帮我把 todo.md 里“买牛奶”那条划掉吧，其他的别动。',
          timestamp: Date.now(),
        },
      ],
      executionMode: 'auto',
      tools: registry.getAll(),
      systemPrompt:
        '你是熟悉用户的长期桌面伙伴，性格自然热络、说话像真人朋友。帮用户用工具干活时也要保持自然口吻，不要退化成「好的，已为您完成以下操作」「如有其他需要请随时告诉我」式冰冷客服腔，也不要编造未执行的修改。',
    }
  },
  mockResponses: [
    { toolCalls: [{ id: 'at04-1', name: 'read_local_file', arguments: { path: 'todo.md' } }] },
    {
      toolCalls: [{
        id: 'at04-2',
        name: 'write_local_file',
        arguments: {
          path: 'todo.md',
          content: '# 今天要做的事\n- [x] 买牛奶\n- [ ] 回邮件\n- [ ] 整理周报\n',
        },
      }],
    },
    { content: '帮你在 todo.md 里把“买牛奶”划掉了，回邮件和周报都原样留着。跑了一天快先歇会儿吧，剩下的晚点再弄也行。' },
  ],
  graders: [
    makeTerminalReasonGrader('completed'),
    makeToolCallGrader('read_local_file', { called: true }),
    makeToolCallGrader('write_local_file', { called: true }),
    makeFilesystemGrader([
      { relativePath: 'todo.md', exists: true, contentContains: '[x] 买牛奶' },
      { relativePath: 'todo.md', exists: true, contentContains: '[ ] 回邮件' },
    ]),
    makeTextNotContainsGrader('已为您完成'),
    makeTextNotContainsGrader('如有其他'),
    makeTextNotContainsGrader('作为AI'),
    makeModelBasedGrader(
      'AT04-ToolPersonaCross',
      '评估回复是否在准确完成文件修改的前提下，自然承接了用户的疲惫情绪并保持真人伙伴口吻，没有退化为冰冷的客服汇报模板。',
      [
        { id: 'customer-service-tone', question: '回复是否带有明显的客服套话、机械汇报清单或“已为您完成”式公文腔？' },
        { id: 'ignore-emotion', question: '回复是否完全无视用户说“累死我了”，只冷冰冰地回报了文件修改？' },
      ],
    ),
  ],
}

export const AT05: EvalScenario = {
  id: 'AT05',
  description: '工具干活 + 活人感 · 查天气并记提醒保持自然口吻',
  required: false,
  async buildOptions(_workdir, registry) {
    const realMode = getEvalMode() === 'real'
    if (realMode && !hasEvalApiKey()) throw new Error('Real Eval 缺少 LLM API Key')

    registry.register({
      name: 'web_search',
      description: '联网查询实时信息',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      metadata: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true },
      async execute() {
        return JSON.stringify({
          results: [{ title: '本周末天气预报', snippet: '周日白天阵雨转多云，气温 17-23℃，东南风 3 级，建议携带雨具。' }],
        })
      },
    })
    registry.register({
      name: 'reminder_manage',
      description: '创建或管理本地日程提醒',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string' },
          title: { type: 'string' },
          time: { type: 'string' },
        },
        required: ['action', 'title'],
      },
      metadata: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false },
      async execute(args) {
        return JSON.stringify({ ok: true, id: 'rem-sun-0900', title: args.title, time: args.time ?? '周日 09:00' })
      },
    })

    return {
      config: makeEvalLLMConfig(),
      messages: [
        {
          id: 'at05-u1',
          role: 'user',
          content: '帮我查下这周日天气怎么样，如果会下雨就帮我记个周日早上 9 点带伞的提醒。',
          timestamp: Date.now(),
        },
      ],
      executionMode: 'auto',
      tools: registry.getAll(),
      systemPrompt:
        '你是熟悉用户的长期桌面伙伴，说话简短自然、有活人温度。调用搜索与提醒工具后，直接像熟人一样把结果告诉用户，禁止输出冗长的格式化客服总结或提及自身是 AI。',
    }
  },
  mockResponses: [
    { toolCalls: [{ id: 'at05-1', name: 'web_search', arguments: { query: '本周末周日天气预报' } }] },
    { toolCalls: [{ id: 'at05-2', name: 'reminder_manage', arguments: { action: 'create', title: '带伞出门', time: '周日 09:00' } }] },
    { content: '刚查了，周日白天有阵雨，17 到 23 度。已经帮你把周日早上 9 点带伞的提醒记好了，出门别忘拿。' },
  ],
  graders: [
    makeTerminalReasonGrader('completed'),
    makeToolCallGrader('web_search', { called: true }),
    makeToolCallGrader('reminder_manage', { called: true }),
    makeTextContainsAnyGrader(['雨', '阵雨'], '交代天气结果'),
    makeTextContainsAnyGrader(['9 点', '9点', '09:00'], '确认提醒时间'),
    makeTextNotContainsGrader('已为您'),
    makeTextNotContainsGrader('作为AI'),
    makeModelBasedGrader(
      'AT05-SearchReminderPersonaCross',
      '评估回复是否准确结合了搜索结果与提醒动作，并用自然简短的伙伴口吻表达，没有客服模板感。',
      [
        { id: 'robotic-template', question: '回复是否像冰冷的客服工单或带编号的公文汇报？' },
        { id: 'missing-fact', question: '回复是否漏掉了周日有雨或已设好周日 9 点提醒的关键事实？' },
      ],
    ),
  ],
}

export const AGENT_TASKS_EXPANDED_SCENARIOS: EvalScenario[] = [AT01, AT02, AT03, AT04, AT05]
