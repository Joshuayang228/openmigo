# 桌面五合一工作区与前端状态架构

> 记录 OpenMigo 渲染层（React 19）如何将「AI 对话」与「桌面生产力工作区」合二为一，并通过 Zustand 领域分层与静态架构门禁杜绝巨型组件与 Stale Closure。
>
> 最近核对：2026-12-09

---

## 一、五合一右侧工作区（`ChatRightDock`）的设计取舍

### 1. 单排顶栏 + 悬浮目录抽屉
早期将「工具 Tab + 文件 Tab + 常驻 32% 分屏文件树」堆在 500px 宽的右侧工作区里，会严重挤压中文阅读与长文件名。当前正式版收敛为**单排融合顶栏 + 按需悬浮目录抽屉**：
- 打开文件直出高保真预览或编辑器，同时在后台隐藏而不卸载终端/浏览器面板，保留终端草稿与审阅状态；
- `project:watchFile` 监听当前工作区文件变化，AI 在对话中改写磁盘文件后，右侧预览可实时热刷新，未保存草稿则由渲染层保留并显式让用户选择覆盖或继续编辑。

### 2. 面向 AI 协作的「预览 + 编号批注回传」闭环
传统 AI 客户端只能把整个文件复制进聊天框；OpenMigo 在五种文档面统一打通了**可视化选区 → 编号批注 → 结构化回传对话 → AI 原地改写**的闭环：

| 文档类型 | 预览与编辑实现 | AI 协作批注与写回边界 |
|----------|----------------|------------------------|
| **Excel（`.xlsx`）** | `SpreadsheetPreview` + `exceljs` | 点击单元格或拖拽框选区域，弹出「提出修改要求」生成金色编号批注（`#1`），一键回传坐标与选区表给 AI；写回保留合并单元格、公式与全表样式，校验 `mtimeMs` 防覆盖 |
| **HTML / SVG** | `srcDoc` 沙箱实时渲染 + 源码切换 | 支持预览 / 源码一键切换与页面元素选取批注，适合交互原型、图表与 2D/SVG 动画迭代 |
| **Markdown & 代码** | TipTap v3 WYSIWYG（`splitYamlFrontmatter` 保护头信息）+ CodeMirror 6 | 所见即所得与源码双向同步，统一走 `project:writeFile`（realpath 边界 + 临时文件原子替换） |
| **Word / PDF / PPT** | `docx-preview` 秒开 + 本机 Office/WPS/LibreOffice 转 PDF + `pdfjs-dist` Canvas & 透明 `TextLayer` | 支持划词编号批注回传对话，保持高保真排版 |
| **沙箱浏览器** | 主进程 `validateFetchUrl` 校验 + 无同源权限 `sandbox="allow-scripts"` iframe | 不继承应用 preload、Cookie 或本地同源权限，阻断 SSRF 与重定向越界 |

### 3. 统一未保存防丢保护链
`useWorkspaceFilesState` 将脏稿拦截统一收敛至 `requestGuard` + `UnsavedChangesModal`，并联动 `beforeunload` / `will-prevent-unload`，完整覆盖关标签、关工作区、切项目与退出应用四类离开路径。

---

## 二、前端领域状态解耦与反 Stale Closure 架构

### 1. 为什么从 `App.tsx` 巨型状态迁出到 Zustand
在多会话流式对话 + 伙伴后台实时推送（朋友圈、资产、视觉覆写、提醒）并存的桌面应用中，把所有 `useState` 与 IPC 监听器堆在根组件 `App.tsx` 会必然导致两类顽疾：
- **Stale Closure（闭包过期）**：长生命周期的 `companion.on*` 回调读到旧的 `activeSessionId` / `activeRoleId`，导致跨会话串消息或丢刷新；
- **流式状态撕裂**：切会话或并发推送时，流式 delta、工具步骤与排队发送互相覆盖。

### 2. 当前四层渲染端分层

```text
src/stores/
  ├── chat-turn-store.ts      # 按 sessionId 隔离的纯函数流式状态机 reduceAgentStreamEvent + resetChatTurnState
  ├── session-store.ts        # 会话目录与活跃会话生命周期
  └── companion-store.ts      # 伙伴全局态与未读/世界状态
src/services/
  ├── chat-send-service.ts    # 发送、排队发送、编辑重发、重新生成（完整保留图片/文件/@引用/批注附件）
  └── companion-ipc-bridge.ts # 统一收敛 10+ 条 companion.on* 监听，通过 getState() 读取实时上下文消灭闭包过期
```

### 3. 防回流静态门禁
光靠口头约定挡不住后续需求把逻辑重新塞回 `App.tsx`，因此我们在 `__tests__/unit/architecture-boundaries.test.ts` 与 `foundation-enforcement-gate.test.ts` 中将前端边界固化为自动化测试：
- 禁止 `src/stores/` 与 `src/services/` 反向 import `App.tsx` 或页面级组件；
- 禁止 `App.tsx` 内联流式 reducer 或直连 `companion.on*` 订阅，并锁定行数与 `electronAPI` 直接引用上限；
- 禁止正式页与 Playground 绕过 Foundation 基础控件手写原生交互标签或裸 `ring-*` / `divide-*` 类名；
- `__tests__/unit/chat-turn-state-machine.test.ts` 使用 `fast-check` 对状态机执行 200 轮乱序流式事件轰炸与跨会话隔离验证。
