# OpenMigo 桌面五合一工作区与前端架构

> **三大架构全景 · 第三篇** —— 记录 OpenMigo 渲染层（React 19 + TypeScript + Tailwind v4 + Zustand）如何将「AI 对话」「五合一桌面工作区」与「人物生活世界」装进同一个轻量桌面壳，并通过资产注册表、Playground 隔离验收与静态门禁保持长期不腐化。
>
> 最近核对：2026-12-11 · 深入分章见 [M32 体验调试](./m32-experience-debug-playground.md) · [资产注册管理](./asset-registration-management.md)

---

## 一、桌面前端全景分层

OpenMigo 渲染进程（`src/`）承载三类截然不同的交互心智：**主对话与五合一工作区**、**八维度人物生活世界**、以及**只读 Debug / 隔离 Playground 开发者工作台**。为防止代码纠缠成巨型单文件，前端按四层严格拆解：

```text
┌──────────────────────────────────────────────────────────────────────┐
│  App Shell（src/App.tsx + src/components/shell/）                     │
│  · 极简三栏桌面壳: 左侧主导航 + 中间对话/世界主面 + 右侧五合一工作区    │
│  · 只做布局编排与路由切换，不直接持有跨会话流式与后台推送状态           │
└──────────────────────────────┬───────────────────────────────────────┘
                               ▼
┌──────────────────────────────────────────────────────────────────────┐
│  Domain Stores（src/stores/ · Zustand）                               │
│  · chat-turn-store.ts: 按 sessionId 隔离的纯函数流式状态机             │
│  · session-store.ts:   会话目录与活跃会话生命周期                      │
│  · companion-store.ts: 伙伴状态、未读动态与世界推送                    │
│  ★ 长生命周期 IPC 监听统一读写 store.getState()，彻底消灭 Stale Closure│
└──────────────┬───────────────────────────────────────┬───────────────┘
               ▼                                       ▼
┌─────────────────────────────────┐  ┌─────────────────────────────────┐
│  五大生产力工作区 & 人物世界视图 │  │  Foundation 控件 & 资产治理层    │
│  · ChatRightDock 五合一右坞      │  │  · src/components/ui/ 统一控件   │
│  · Excel/HTML/MD/Office 预览批注 │  │  · ui-component-registry.ts     │
│  · Moments / Diary / 8大世界 Tab │  │  · foundation-story-registry.ts │
│  · 统一未保存防丢保护链          │  │  · Debug（只读）≠ Playground     │
└─────────────────────────────────┘  └─────────────────────────────────┘
```

---

## 二、五合一右侧工作区（`ChatRightDock`）的设计取舍

### 1. 单排顶栏 + 按需悬浮目录抽屉
早期把「工具 Tab + 文件 Tab + 常驻 32% 分屏文件树」全堆在 ~500px 宽的右侧工作区里，会严重挤压中文排版与长文件名。当前正式版收敛为**单排融合顶栏 + 按需悬浮目录抽屉**：
- 打开文件直出高保真预览或编辑器，同时在后台隐藏而不卸载终端 / 浏览器面板，完整保留终端草稿与页面状态；
- 主进程 `project:watchFile` 实时监听工作区磁盘变化，AI 在对话中改写代码或表格后，右侧预览立即热刷新；若存在未保存本地草稿，则由渲染层保留并显式让用户选择覆盖或继续编辑。

### 2. 面向 AI 协作的「预览 + 编号批注回传」闭环
传统 AI 客户端只能把整个文件内容复制进聊天框；OpenMigo 在五种文档面统一打通了**可视化选区 → 编号批注 → 结构化回传对话 → AI 原地改写 → 预览实时刷新**的闭环：

| 文档类型 | 预览与编辑实现 | AI 协作批注与写回边界 |
|---|---|---|
| **Excel（`.xlsx`）** | `SpreadsheetPreview` + `exceljs` | 点击单元格或拖拽框选区域，弹出「提出修改要求」生成编号批注（`#1`），一键回传坐标与选区表给 AI；写回保留合并单元格、公式与全表样式，校验 `mtimeMs` 防并发覆盖 |
| **HTML / SVG** | `srcDoc` 沙箱实时渲染 + 源码切换 | 支持预览 / 源码一键切换与页面元素选取批注，适合交互原型、图表与 SVG 动画迭代 |
| **Markdown & 代码** | TipTap v3 WYSIWYG（`splitYamlFrontmatter` 保护头信息）+ CodeMirror 6 | 所见即所得与源码双向同步，统一走 `project:writeFile`（`realpath` 边界 + 临时文件原子替换） |
| **Word / PDF / PPT** | `docx-preview` 秒开 + 本机 Office/WPS/LibreOffice 转 PDF + `pdfjs-dist` Canvas & 透明 `TextLayer` | 支持划词编号批注回传对话，保持高保真排版 |
| **沙箱浏览器** | 主进程 `validateFetchUrl` 校验 + 无同源权限 `sandbox="allow-scripts"` iframe | 不继承应用 preload、Cookie 或本地同源权限，阻断 SSRF 与重定向越界 |

### 3. 统一未保存防丢保护链
`useWorkspaceFilesState` 将所有脏稿拦截收敛至 `requestGuard` + `UnsavedChangesModal`，并联动浏览器 `beforeunload` 与 Electron 主进程 `will-prevent-unload`，完整覆盖关标签、关工作区、切项目与退出应用四类离开路径。

---

## 三、前端领域状态解耦与反 Stale Closure 架构

### 1. 为什么从根组件 `useState` 迁出到 Zustand 领域 Store？
在「多会话流式对话」与「伙伴后台实时推送（朋友圈、资产、视觉覆写、提醒）」并存的桌面应用里，把状态和 IPC 回调堆在 `App.tsx` 会必然触发两类高危缺陷：
- **Stale Closure（闭包过期）**：长生命周期的 `companion.on*` 回调读到旧的 `activeSessionId` / `activeRoleId`，导致跨会话串消息或界面不刷新；
- **流式状态撕裂**：切会话或并发推送时，流式 delta、工具步骤与排队发送互相覆盖。

### 2. 三大领域 Store 与纯函数流式 Reducer
- **`chat-turn-store.ts`**：按 `sessionId` 隔离每个会话的流式输出、思考块、工具步骤、待确认审批与排队消息；核心归约逻辑提取为纯函数 `reduceAgentStreamEvent` 与 `resetChatTurnState`，可直接用单测高密度验证边界事件序列；
- **`session-store.ts`**：统一管理会话列表、置顶/归档、当前活跃会话与切换清理；
- **`companion-store.ts`**：集中管理当前伙伴、多维度世界数据缓存与后台实时推送，彻底消除跨组件 prop drilling 与过期闭包。

---

## 四、Foundation 设计资产与 Debug / Playground 严格边界

### 1. 组件注册表与故事注册表分离
- **`src/shared/ui-component-registry.ts`**：只登记 Foundation 控件的身份、真实源码路径与生命周期状态；
- **`src/shared/foundation-story-registry.ts`**：只登记稳定的 story key、viewId、分组与 renderer；
- Playground 目录、Foundation 展厅与工作台摘要全部从注册表动态派生，**禁止**手写第二份重复清单。

### 2. Debug（生产真相）≠ Playground（隔离实验）
- **Debug**：默认只读展示真实 Prompt 组装、伙伴与人格资产、记忆策略、工具 Schema、Skill、Eval、模型 Provider 与调用链 Trace（通过 `debug:model-context-assets` 单一事实源聚合），回答「系统现在实际是什么」；
- **Playground**：隔离的设计系统、Foundation 控件四态验收（正常 / 空态 / 加载 / 报错）、模拟夹具与模型/工具试验场，默认绝不写入真实会话、生产设置或角色资产；
- **先验收后回流**：任何新 UI 或页面改版先在 Playground 对照相邻页面验收四态，确认后再回流正式页，且严禁把展厅目录或隔离夹具带入生产页面。

---

## 五、前端自动化质量门禁（`foundation-enforcement-gate.test.ts`）

与后端架构边界一样，前端纪律同样通过 AST 静态解析与单测强制落地：

1. **禁止未授权原生交互标签**：正式业务面、Debug 页与 Playground 禁止绕过 Foundation 控件手写原生 `<input type="date">` 等散装控件，防止多套交互风格漂移；
2. **禁止裸 Tailwind `ring-1/2/4/8`**：强制显式指定 ring 颜色类，避免 Tailwind v4 默认 `currentColor` 产生意外黑框；
3. **禁止 `<TextField title={...}>`**：防止输入长文本时悬停弹出失控的原生超长 Tooltip；
4. **候选与正式复用同一表单**：通过 AST 校验确认模型配置等核心表单在 Playground 候选页与正式设置页真实复用同一组件，而不是复制第二套代码。

---

## 延伸阅读

- **配套架构全景**：[Agent 底层运行时与纵深安全架构](./agent-runtime-architecture.md) · [人物生活世界抽象架构](./companion-world-architecture.md)
- **前端与资产分章深挖**：[M12 IPC 架构](./m12-ipc-architecture.md) · [M32 体验调试：Debug 与 Playground](./m32-experience-debug-playground.md) · [Agent 生产资产注册与管理](./asset-registration-management.md)
