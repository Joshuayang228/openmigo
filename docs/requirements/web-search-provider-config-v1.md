# 施工合同：联网搜索多引擎 API Key 配置 v1

> 状态：已完成施工快照（冻结）
> 生命周期：已完成施工快照（冻结）
> 日期：2026-12-11
> 统一称呼：施工合同

## 1. 需求背景（Why）

当前内置工具 `web_search`（`electron/main/tools/builtins/web-search.ts`）硬编码使用 Tavily `X-Tavily-Access-Mode: keyless` 无 Key 模式，且设置页没有任何配置搜索 API Key 的入口。对外开源发布后，无 Key 模式极易触发限流或 401/429 失效，国内用户也缺少可直连的搜索服务选项。

## 2. 功能目标（What）

1. **多搜索引擎支持**：支持 **Tavily**（填 Key 走正式鉴权，留空保留 keyless 兜底并提示限流风险）、**博查（Bocha，国内直连）**、**Brave Search** 与 **Serper**。
2. **安全凭据存储**：搜索 API Key 统一走 Electron `safeStorage` 加密持久化，严禁明文落盘或写入日志、报错文本与诊断快照。
3. **设置页极简配置 + 测试搜索**：在设置页提供清晰简洁的「联网搜索」配置区（选择引擎 → 填写 API Key → 一键「测试搜索」→ 保存），老用户未配置时行为平滑兼容。

## 3. 技术方案（How）

- **配置与存储**：在设置存储层新增 `webSearchProvider`（`tavily` / `bocha` / `brave` / `serper`）与 `safeStorage` 加密的 `webSearchApiKey`；所有返回给渲染层的设置快照只暴露脱敏状态 `hasWebSearchApiKey: boolean`，不回传明文 Key。
- **IPC 四处同步**：同步 `src/shared/types.ts`、`electron/preload/index.ts`、`electron/main/ipc/settings.ts`、`src/vite-env.d.ts`，新增 `settings.testWebSearch` 只读探测接口（支持使用当前未保存表单值测试）。
- **搜索适配器重构**：将 `electron/main/tools/builtins/web-search.ts` 拆出干净的 Provider 适配函数，统一保留 `MAX_QUERY_LENGTH`、`MAX_RESPONSE_BYTES`、`UNTRUSTED_WEB_NOTICE` 提示注入防护与超时取消信号，复用 `restricted-fetch.ts` 安全请求边界。
- **前端设置 UI**：在 `SettingsPanel`（模型/能力区）复用 Foundation 控件提供搜索服务选择、密码框 Key 输入、脱敏已保存状态与「测试搜索」反馈。

## 4. 影响范围评估

- **主进程**：`electron/main/tools/builtins/web-search.ts`、`electron/main/storage/settings-store.ts`、`electron/main/ipc/settings.ts`、`electron/preload/index.ts`。
- **渲染层与共享类型**：`src/shared/types.ts`、`src/vite-env.d.ts`、`src/components/SettingsPanel.tsx`（及对应子面板）。
- **安全边界**：严格遵循凭据红线，Key 不进日志、不进 Eval/Debug 明文快照、不随明文备份泄露。

## 5. 实施步骤

1. 扩展共享类型与 `settings-store.ts`（`webSearchProvider` + `safeStorage` 加密 Key），并同步四处 IPC（含 `settings.testWebSearch`）。
2. 重构 `web-search.ts` 接入 Tavily（正式 Key / keyless 兜底）、Bocha、Brave、Serper 四种适配器并补全单测。
3. 在设置页落地「联网搜索」配置与一键测试 UI（复用 Foundation 控件）。
4. 跑通 `tsc`、单元测试、`arch:check`、`assets:check`、`audit:all` 与实机测试搜索验证。

## 6. 验收标准

- 配置任意一家有效搜索 Key 后点击「测试搜索」返回成功摘要，且 `web_search` 工具实际走该引擎返回带 `UNTRUSTED_WEB_NOTICE` 的结构化结果。
- 未配置 Key 时默认 Tavily keyless 兜底仍可降级运行，并在失败时给出引导用户配置搜索 Key 的清晰中文提示（不暴露堆栈或 Key）。
- Key 经 `safeStorage` 加密，日志、错误提示与 Debug 快照中均不出现明文 Key。
- `npx tsc --noEmit`、`npm test`、`npm run audit:all`、`npm run assets:check`、`npm run docs:validate` 全部通过。
