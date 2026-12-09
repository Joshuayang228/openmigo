# M04 工具系统 — 代码走读

> 对照 `m04-tool-system.md` 的每个章节，展示主流 Agent 框架（如 Claude Code）与我们的真实代码实现。
>
> 参考框架以公开工程模式为主；下方「我们的真实设计」以 `src/shared/types.ts`、`electron/main/tools/builder.ts` 与 `executor.ts` 为准。

---

## §1 对照：工具定义结构

> 代码块中的外部框架类型仅作工程模式参考，不代表当前项目的运行时类型；下方“我们的真实设计”以 `src/shared/types.ts` 和 `builder.ts` 为准。

### CC 的 ToolDef 类型

```typescript
// CC: Tool.ts L24-47
// 工具定义的最小必需字段 —— 调用方声明的接口
export type AnyToolDef = {
  name: string
  description: ToolDescription
  // ↑ ToolDescription = string | (() => string)
  //    可以是固定字符串，也可以是函数（动态生成描述）

  inputSchema: ZodObject<ZodRawShape>
  // ↑ Zod schema 定义工具的输入参数结构

  execute: (
    input: { [key: string]: unknown },
    ctx: ToolUseContext,
  ) => Promise<ToolResult>
  // ↑ 执行函数 —— 接收解析后的参数 + 上下文，返回结果

  maxResultSizeChars?: number
  // ↑ 结果大小上限（字符数）。超过此值时触发落盘。
  //    设为 Infinity 表示永不落盘（如 Read 工具，避免循环）

  // 下面这些元数据字段都是可选的 —— buildTool() 会填充默认值
  isConcurrencySafe?: (input: unknown) => boolean
  isReadOnly?: (input: unknown) => boolean
  isDestructive?: (input: unknown) => boolean
  // ... 还有 checkPermissions / toAutoClassifierInput 等
}
```

**我们的真实设计**：`ToolMetadata` 的三个核心字段默认是静态布尔值；`ToolDefinition.resolveMetadata?(args)` 是可选的动态覆盖入口。`ToolRegistry.resolveEffectiveMetadata()` 统一供权限、Debug 预检、并发分批和实际执行使用；解析失败按可写、破坏性、不可并发 fail-closed。`delegate_task` 已使用动态 metadata：只读研究委派可并发，coder/显式可写委派必须确认。

**设计洞察**：当工具的并发安全性依赖运行时参数时（例如 `delegate_task` 中只读研究子 Agent 可并发，可写 coder 子 Agent 必须串行），静态布尔值就不够用了——这正是我们在 `ToolDefinition` 上增加可选 `resolveMetadata?(args)` 的原因。

**方法论对照**：→ `m04-tool-system.md` §二（元数据）

---

## §2 对照：description 四要素结构

### CC 的 Grep 工具描述

```typescript
// CC: tools/GrepTool/prompt.ts L6-18
export function getDescription(): string {
  return `A powerful search tool built on ripgrep

  Usage:
  - ALWAYS use ${GREP_TOOL_NAME} for search tasks. NEVER invoke \`grep\` or \`rg\` as a ${BASH_TOOL_NAME} command. The ${GREP_TOOL_NAME} tool has been optimized for correct permissions and access.
  // ↑ 第一条：强约束 —— "ALWAYS / NEVER" 引导模型选对工具

  - Supports full regex syntax (e.g., "log.*Error", "function\\s+\\w+")
  // ↑ 功能说明

  - Filter files with glob parameter (e.g., "*.js", "**/*.tsx") or type parameter (e.g., "js", "py", "rust")
  - Output modes: "content" shows matching lines, "files_with_matches" shows only file paths (default), "count" shows match counts
  // ↑ 使用方式

  - Use ${AGENT_TOOL_NAME} tool for open-ended searches requiring multiple rounds
  // ↑ 何时不用（何时改用别的工具）—— 这是最容易被忽略的

  - Pattern syntax: Uses ripgrep (not grep) - literal braces need escaping (use \`interface\\{\\}\` to find \`interface{}\` in Go code)
  - Multiline matching: By default patterns match within single lines only. For cross-line patterns like \`struct \\{[\\s\\S]*?field\`, use \`multiline: true\`
  // ↑ 边界条件和特殊情况
`
}
```

**结构特征**：开头一句话说清楚 what，然后用 bullet list 展开"ALWAYS / NEVER / Use X instead"三类约束。每一条都在消除歧义——告诉模型"什么时候该用我，什么时候别用我"。

**中文版的同等结构**：在我们自己的 `write_file` 等中文工具描述里，也采用同样紧凑的四要素写法——第一句说功能，接着用列表写清前置条件（已存在文件先读再写）、何时不用（局部修改优先用 `edit_file`）与特殊约束。

**方法论对照**：→ `m04-tool-system.md` §三（description 是工具最重要的字段）

---

## §3 对照：并发调度算法

### CC 的 partitionToolCalls

```typescript
// CC: services/tools/toolOrchestration.ts L91-116
// 把工具调用列表分批 —— 连续的并发安全工具合并成一批，遇到非安全的就打断
function partitionToolCalls(
  toolUseMessages: ToolUseBlock[],
  toolUseContext: ToolUseContext,
): Batch[] {
  return toolUseMessages.reduce((acc: Batch[], toolUse) => {
    const tool = findToolByName(toolUseContext.options.tools, toolUse.name)
    const parsedInput = tool?.inputSchema.safeParse(toolUse.input)

    // 核心判定：调用 isConcurrencySafe 函数，传入解析后的参数
    const isConcurrencySafe = parsedInput?.success
      ? (() => {
          try {
            return Boolean(tool?.isConcurrencySafe(parsedInput.data))
            // ↑ 这里调用的是函数！传入 parsedInput.data（解析后的输入对象）
          } catch {
            // 如果 isConcurrencySafe 抛异常（比如 shell-quote 解析失败）
            // 保守处理：视为不安全
            return false
          }
        })()
      : false  // 参数解析失败 → 不安全

    // 分批逻辑：如果当前工具安全 && 上一批也是安全批 → 追加到上一批
    if (isConcurrencySafe && acc[acc.length - 1]?.isConcurrencySafe) {
      acc[acc.length - 1]!.blocks.push(toolUse)
    } else {
      // 否则新建一批（不管是不安全工具，还是安全工具但上一批不安全，都打断）
      acc.push({ isConcurrencySafe, blocks: [toolUse] })
    }
    return acc
  }, [])
}
```

**算法保证**：LLM 返回的工具调用顺序被完整保留——不会为了凑并发而打乱顺序。

### CC 的并发上限 + runToolsConcurrently

```typescript
// CC: toolOrchestration.ts L8-12
// 环境变量覆盖，默认 10
function getMaxToolUseConcurrency(): number {
  return (
    parseInt(process.env.CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY || '', 10) || 10
  )
}

// L152-177
// 用 all() 信号量合并器限制并发数
async function* runToolsConcurrently(
  toolUseMessages: ToolUseBlock[],
  assistantMessages: AssistantMessage[],
  canUseTool: CanUseToolFn,
  toolUseContext: ToolUseContext,
): AsyncGenerator<MessageUpdateLazy, void> {
  yield* all(
    toolUseMessages.map(async function* (toolUse) {
      // 标记工具为"进行中"
      toolUseContext.setInProgressToolUseIDs(prev =>
        new Set(prev).add(toolUse.id),
      )
      // 执行单个工具
      yield* runToolUse(toolUse, /* ... */)
      // 标记完成
      markToolUseAsComplete(toolUseContext, toolUse.id)
    }),
    getMaxToolUseConcurrency(),  // ← 第二个参数：最多同时跑 10 个
  )
}
```

**关键细节**：`all(generators, concurrency)` 是一个并发受限的 async generator 合并器（来自 `utils/generators.js`）。它保证同时运行的 generator 不超过 `concurrency` 个，用完一个槽位后才会启动下一个。

**我们的调度设计**：采用静态布尔 + 可选 `resolveMetadata` 解析每批工具调用的并发安全性（解析失败 fail-closed 为串行），并用受控并发上限避免 `Promise.all` 无节制打满资源。

**方法论对照**：→ `m04-tool-system.md` §四（并发调度）

---

## §4 对照：大结果落盘

### CC 的阈值解析

```typescript
// CC: utils/toolResultStorage.ts L55-78
// getPersistenceThreshold：计算某个工具的实际落盘阈值
export function getPersistenceThreshold(
  toolName: string,
  declaredMaxResultSizeChars: number,
): number {
  // Infinity = 硬退出（永不落盘）
  // 典型场景：Read 工具自身已有 maxTokens 边界，如果落盘会形成循环：
  //   Read 大文件 → 结果落盘 → 返回"结果在 xxx.txt" → 模型调 Read 读 xxx.txt → 又落盘 → 无限循环
  if (!Number.isFinite(declaredMaxResultSizeChars)) {
    return declaredMaxResultSizeChars
  }

  // 检查是否有工具级覆盖（feature flag）
  const overrides = getFeatureValue_CACHED_MAY_BE_STALE<Record<string, number> | null>(
    PERSIST_THRESHOLD_OVERRIDE_FLAG, {}
  )
  const override = overrides?.[toolName]
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return override
  }

  // 默认：取声明值和全局默认值的较小值
  return Math.min(declaredMaxResultSizeChars, DEFAULT_MAX_RESULT_SIZE_CHARS)
}
```

**设计洞察**：`Infinity` 不是"没有上限"，而是"我不走落盘流程"——这是一种显式的 opt-out 机制，避免某些工具陷入循环。

### CC 的落盘实现

```typescript
// CC: toolResultStorage.ts L137-184
// persistToolResult：把工具结果写到磁盘
export async function persistToolResult(
  content: NonNullable<ToolResultBlockParam['content']>,
  toolUseId: string,
): Promise<PersistedToolResult | PersistToolResultError> {
  const isJson = Array.isArray(content)

  // 只能落盘纯文本 —— 如果结果包含图片块，拒绝
  if (isJson) {
    const hasNonTextContent = content.some(block => block.type !== 'text')
    if (hasNonTextContent) {
      return { error: 'Cannot persist tool results containing non-text content' }
    }
  }

  await ensureToolResultsDir()  // 确保 projectDir/sessionId/tool-results/ 存在
  const filepath = getToolResultPath(toolUseId, isJson)
  const contentStr = isJson ? jsonStringify(content, null, 2) : content

  // 关键技巧：用 'wx' flag（写时若文件已存在则失败）
  // tool_use_id 是唯一的 → 如果文件已存在，说明之前写过了（可能是 microcompact 重放消息）
  // → 跳过写入，直接用已有文件生成预览
  try {
    await writeFile(filepath, contentStr, { encoding: 'utf-8', flag: 'wx' })
    logForDebugging(
      `Persisted tool result to ${filepath} (${formatFileSize(contentStr.length)})`,
    )
  } catch (error) {
    if (getErrnoCode(error) !== 'EEXIST') {
      // 不是"文件已存在"错误 → 真的失败了
      logError(toError(error))
      return { error: getFileSystemErrorMessage(toError(error)) }
    }
    // EEXIST：之前已经写过了，fall through 到预览生成
  }

  // 生成预览（前 2000 字节）
  const { preview, hasMore } = generatePreview(contentStr, PREVIEW_SIZE_BYTES)

  return { filepath, originalSize: contentStr.length, isJson, preview, hasMore }
}
```

**幂等性保证**：靠 `tool_use_id` 唯一性 + `flag: 'wx'` 实现——重放消息时不会重复写盘。

### CC 返回给模型的提示

```typescript
// CC: toolResultStorage.ts L189-199
export function buildLargeToolResultMessage(result: PersistedToolResult): string {
  let message = `${PERSISTED_OUTPUT_TAG}\n`
  message += `Output too large (${formatFileSize(result.originalSize)}). Full output saved to: ${result.filepath}\n\n`
  message += `Preview (first ${formatFileSize(PREVIEW_SIZE_BYTES)}):\n`
  message += result.preview
  message += result.hasMore ? '\n...\n' : '\n'
  message += PERSISTED_OUTPUT_CLOSING_TAG
  return message
}

// 常量定义（L27-34）
export const PERSISTED_OUTPUT_TAG = '<persisted-output>'
export const PERSISTED_OUTPUT_CLOSING_TAG = '</persisted-output>'
export const PREVIEW_SIZE_BYTES = 2000
```

**返回格式示例**：
```
<persisted-output>
Output too large (1.2 MB). Full output saved to: /path/to/tool-results/abc123.txt

Preview (first 2.0 KB):
[前 2000 字节的实际内容]
...
</persisted-output>
```

模型看到这段提示后,可以自己决定：是直接用预览，还是调 Read 工具读完整文件。

### CC 的空结果保护

```typescript
// CC: toolResultStorage.ts L272-334（部分）
async function maybePersistLargeToolResult(
  toolResultBlock: ToolResultBlockParam,
  toolName: string,
  persistenceThreshold?: number,
): Promise<ToolResultBlockParam> {
  const content = toolResultBlock.content

  // 空结果保护（inc-4586 bug 修复）
  // 问题：某些模型遇到空 tool_result 会提前结束回合（误以为任务完成）
  // 解法：空结果时注入占位文本 "(工具名 completed with no output)"
  if (isToolResultContentEmpty(content)) {
    logEvent('tengu_tool_empty_result', {
      toolName: sanitizeToolNameForAnalytics(toolName),
    })
    return {
      ...toolResultBlock,
      content: `(${toolName} completed with no output)`,
    }
  }

  // 后面才是正常的大小判断 + 落盘逻辑...
}
```

**工程洞察**：看似"空结果直接返回就好"，但实际遇到过模型 bug——空 `tool_result` 会触发某些模型的提前停止。这种边缘 case 只有在真实场景大量运行后才会暴露，纯理论设计发现不了。

**方法论对照**：→ `m04-tool-system.md` §五（大结果落盘）

---

## §5 对照：buildTool 工厂

### CC 的 TOOL_DEFAULTS

```typescript
// CC: Tool.ts L757-769
const TOOL_DEFAULTS = {
  isEnabled: () => true,
  isConcurrencySafe: (_input?: unknown) => false,  // 默认不安全
  isReadOnly: (_input?: unknown) => false,          // 默认会写
  isDestructive: (_input?: unknown) => false,       // 默认不破坏
  checkPermissions: (input, _ctx?) =>
    Promise.resolve({ behavior: 'allow', updatedInput: input }),
  toAutoClassifierInput: (_input?: unknown) => '',
  userFacingName: (_input?: unknown) => '',
}
```

**fail-closed 原则**：`isConcurrencySafe` 和 `isReadOnly` 默认都是 `false`（假设工具会写、不能并发），这样即使开发者忘记声明元数据，调度系统也会选择安全侧（串行执行）。

### CC 的 buildTool 函数

```typescript
// CC: Tool.ts L783-792
export function buildTool<D extends AnyToolDef>(def: D): BuiltTool<D> {
  // 运行时就是一个对象 spread：
  // { ...默认值, userFacingName: () => def.name, ...用户定义 }
  // 用户定义的字段会覆盖默认值
  return {
    ...TOOL_DEFAULTS,
    userFacingName: () => def.name,
    ...def,
  } as BuiltTool<D>
}
```

**类型安全保证**：泛型 `<D extends AnyToolDef>` 确保返回类型 `BuiltTool<D>` 精确追踪用户定义的字段，TypeScript 能在编译时检查工具定义的完整性。全部内置工具使用这个工厂，零类型错误。

**工厂模式优势**：相比在每个工具文件里手动 spread 基底对象，统一工厂函数（`buildTool` + `TOOL_DEFAULTS`）在新增元数据字段时只需改一处，即可让全仓工具获得一致的默认安全边界。

**方法论对照**：→ `m04-tool-system.md` §六（工厂模式）

---

## 附加发现：超出方法论的工程细节

### 1. CC 的 ContentReplacementState（聚合预算）

```typescript
// CC: toolResultStorage.ts L390-412
// ContentReplacementState：跨回合稳定的消息级落盘决策状态
export type ContentReplacementState = {
  seenIds: Set<string>
  // ↑ 已决策的 tool_use_id 集合 —— 冻结决策，后续回合不再重新判断

  replacements: Map<string, string>
  // ↑ 被替换结果的精确文本 —— 重放时纯 Map 查找、零 IO、字节级一致
}
```

**为什么需要这个状态**：工具结果落盘后，对话历史里保留的是"(结果在 xxx.txt)"。下一轮 LLM 调用时，Anthropic API 要求 prompt cache 前缀必须字节级一致才能命中缓存。如果每次都重新判断"这个结果该不该落盘"，可能因为临时文件被删、阈值动态调整等原因导致决策不一致 → cache miss。

**解法**：第一次决策后，把 `tool_use_id` 和替换后的文本都存到 `ContentReplacementState` 里。后续回合直接查 Map，保证返回的文本完全一样。

**我们的实现状态**：✅ 已有类似机制 —— `resultPersistenceMiddleware` 的 `replacementCache` Map（见 `middleware.ts` L183-190）。

### 2. 单回合幂等去重防护

对于具有副作用且单回合只应触发一次的写入类工具（如写日记、发送通知），可在调度层按工具名或参数摘要做单回合去重，防止模型在异常重试时连续发起重复副作用。

**我们的实现状态**：按需在领域层与事务边界做幂等保护，避免把业务去重硬编码进通用调度器。

---

## 更新记录

| 日期 | 变更 |
|------|------|
| 2026-06-26 | 初始创建，覆盖 §1-§5 工具系统代码走读与工程细节 |
