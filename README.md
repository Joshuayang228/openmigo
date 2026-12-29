# OpenMigo

**开源、本地优先的桌面 AI 伙伴与个人助理 —— 白天在工作区陪你干活，关掉窗口后 TA 自己也在过日子。**

**简体中文** · [English](./README.en.md) · [83 秒实机演示](https://aithoughts.cn/projects/openmigo.html#demo) · [下载安装包](https://github.com/Joshuayang228/openmigo/releases) · [更新日志](./CHANGELOG.md) · [官网](https://aithoughts.cn/projects/openmigo.html) · [工程方法论 (M01–M32)](methodology/README.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Electron](https://img.shields.io/badge/Electron-42-47848F.svg)](https://www.electronjs.org/)
[![SQLite](https://img.shields.io/badge/SQLite-Native%20WAL-003B57.svg)](https://www.sqlite.org/)

https://github.com/user-attachments/assets/33a90d56-2ed8-4530-87bd-6e6fd8a0f765

![OpenMigo 主界面 — 对话、工作区与伙伴实时动态](docs/assets/screenshots/chat-hero.jpg)

---

## 为什么做 OpenMigo？

市面上的 AI 客户端，要么是**冰冷的命令行/工具壳**，要么是**只能闲聊的花瓶**。

**OpenMigo** 把这两件事真正合二为一：
- **真能干活的桌面工作搭子**：内置右侧五功能工作区（项目文件树、类 Typora 所见即所得 Markdown / CodeMirror 编辑、Excel / Word / PDF / PPT / HTML 预览与编号批注回传、沙箱浏览器、终端），完整支持 MCP、Skills 与多子 Agent 委派。
- **有自己生活的数字伙伴**：不只是一个聊天框——TA 有自己的作息、带图朋友圈与同框伙伴互动、衣柜穿搭、文化角书架、家居房间、日记、礼物信物和长期记忆；你在聊天里随口聊到的一句话，会真实反哺 TA 的生活世界。
- **100% 本地优先与数据自主权**：基于 Electron 42 内置原生 SQLite（`node:sqlite` + WAL + `synchronous=FULL`）本地增量落盘，自备 API Key（BYOK，支持 OpenAI、Anthropic、Gemini、DeepSeek 及各类兼容端点），零订阅费、支持一键完整备份导出——你的对话、记忆与陪伴历史永远属于你自己。

---

## 界面预览

### 桌面工作区：边聊边写、右侧实时预览 HTML / SVG 与代码

![右侧工作区实时预览 HTML 与 SVG 动画](docs/assets/screenshots/workspace-html-preview.jpg)

### 人物生活世界（8 大完整维度）

| 朋友圈与伙伴互动 | 日记与深夜反思 |
| :---: | :---: |
| ![伙伴朋友圈](docs/assets/screenshots/world-moments.jpg) | ![日记与深夜反思](docs/assets/screenshots/world-diary.jpg) |

| 礼物与关系信物 | 衣柜穿搭与可视化状态 |
| :---: | :---: |
| ![礼物与关系信物](docs/assets/screenshots/world-keepsakes.jpg) | ![衣柜穿搭](docs/assets/screenshots/world-wardrobe.jpg) |

| 文化角（书籍 / 影视 / 音乐 / 摄影） | 家居与共享空间 |
| :---: | :---: |
| ![文化角](docs/assets/screenshots/world-culture.jpg) | ![家居与共享空间](docs/assets/screenshots/world-home.jpg) |

| 伙伴通讯录与配角世界 | 足迹与旅程档案 |
| :---: | :---: |
| ![伙伴通讯录](docs/assets/screenshots/world-cast.jpg) | ![足迹与旅程档案](docs/assets/screenshots/world-footprints.jpg) |

---

## 核心能力

| 维度 | 能力说明 |
|------|----------|
| **人物生活世界** | 自定义 Role Pack 角色包、LifeEngine 后台生活节拍、离线补叙、带图朋友圈、配角互动与召唤、衣柜换装、文化角（书籍/影视/音乐/摄影）、家居房间、日记与信物 |
| **右侧五功能工作区** | 文件管理、Markdown 所见即所得 / 代码原地编辑、Office & PDF & HTML 高保真预览与划词/选元素编号批注、隔离沙箱浏览器、终端 |
| **生产级 Agent 底座** | 流式 `AsyncGenerator` Agent Loop、多级上下文压缩、步级持久 Turn Ledger 崩溃恢复、子 Agent 权限隔离、MCP（stdio/SSE）与按需注入 Skills |
| **纵深安全与沙箱** | 单源 `ToolContext` 沙箱（`read-only` / `workspace-write` / `full-access`）、命令安全分级、无审批器默认拒绝（Fail-Closed）、DNS 固定 IP 的 `restricted-fetch` |
| **长期记忆与成长** | 结构化记忆 + 本地向量检索、按角色隔离、支持用户纠错与深夜反思成长 |
| **可靠本地存储** | 原生 `node:sqlite` + WAL 磁盘引擎、Schema 升级前自动快照、损坏现场保护绝不静默删库、一致性在线热备 |

---

## 安装与快速开始

### 方式一：直接下载安装包（推荐）
前往 [GitHub Releases](https://github.com/Joshuayang228/openmigo/releases) 下载与本机芯片匹配的安装包，打开后在「设置 → 模型」填入你的 API Key 即可使用：

| 平台与芯片 | 推荐安装包 | 如何确认 |
|------------|------------|----------|
| **macOS · Apple 芯片（M 系列）** | `OpenMigo_<版本>_arm64.dmg` | 左上角 Apple 菜单 →「关于本机」，芯片显示 Apple M 系列 |
| **macOS · Intel 芯片** | `OpenMigo_<版本>_x64.dmg` | 左上角 Apple 菜单 →「关于本机」，处理器显示 Intel |
| **Windows（x64）** | `OpenMigo_<版本>_x64.exe` | 64 位 Windows 10 / 11 |

> **Apple 芯片误装 Intel（x64）版如何手动切换**：先完全退出 OpenMigo，从 [GitHub Releases](https://github.com/Joshuayang228/openmigo/releases) 下载对应版本的 `OpenMigo_<版本>_arm64.dmg`，拖入「应用程序」替换旧文件即可（本地对话、记忆与设置不会丢失）。
>
> **首次打开时的系统提示**（个人开源项目暂未购买苹果/微软代码签名证书）：
> - **macOS** 若提示「应用已损坏」，请停止安装，核对官方来源后重新下载。
> - **Windows** 弹出蓝色「Windows 已保护你的电脑」：点击左侧 **「更多信息」** → **「仍要运行」** 即可安装。

### 方式二：源码运行
**环境要求**：Node.js ≥ 22、npm ≥ 10

```bash
git clone https://github.com/Joshuayang228/openmigo.git openmigo
cd openmigo
npm install
cp .env.example .env   # 也可启动后直接在应用内「设置 → 模型」配置
npm run dev
```

### 常用开发命令

| 命令 | 说明 |
|------|------|
| `npm run dev` | 启动开发模式（Vite + Electron） |
| `npm run build` | 双进程 TypeScript 检查 + 生产构建 |
| `npm run package` | 使用 `electron-builder` 只打包当前平台和当前架构，并校验对应的 `sharp` 原生模块 |
| `npm run package:mac-arm64` | 在 macOS Apple Silicon 原生环境安装可选依赖并打包 ARM64 安装包 |
| `npm run package:mac-x64` | 在 macOS Intel 原生环境安装可选依赖并打包 x64 安装包 |
| `npm test` | 运行全量单元测试（320+ 套件） |
| `npm run audit:all` | 运行 `ast-grep` 反模式规则、`fast-check` 模糊测试与架构边界门禁 |

---

## 架构总览

```text
┌────────────────────────────────────────────────────────────────┐
│                     OpenMigo (Electron 42)                     │
│  ┌──────────────────────┐  IPC / Stream  ┌──────────────────┐  │
│  │  Renderer (React 19) │◄──────────────►│ Main (Node 24)   │  │
│  │  Chat · Workspace ·  │                │ Agent Host ·     │  │
│  │  World Hub · Debug   │                │ Loop · Tools ·   │  │
│  │  Zustand Stores      │                │ Companion World  │  │
│  └──────────────────────┘                │ Native SQLite    │  │
│                                          │ (WAL) · Sandbox  │  │
│                                          └──────────────────┘  │
└────────────────────────────────────────────────────────────────┘
```

- **本地存储**：Electron 42 内置原生 `node:sqlite`（`DatabaseSync`，SQLite 3.53+，WAL + `synchronous=FULL`）+ 本地 Vectra 向量库，零第三方 C++ 原生编译负担。
- **技术栈**：Electron 42 · TypeScript · React 19 · Tailwind CSS v4 · Zustand · TipTap · CodeMirror 6 · Vitest · Playwright。
- **四层自动化防退化门禁**：`ast-grep` 结构化反模式规则（`npm run audit:ast`）+ `fast-check` 属性模糊测试与真实 SQLite 往返不变量（`npm run audit:fuzz`）+ 静态架构边界与双端 IPC 契约门禁（`npm run arch:check`）+ Prompt/资产注册表 100% 覆盖门禁（`npm run assets:check`）+ CodeQL & 320+ 单元测试套件。

---

## 开源 Agent 工程方法论（三大架构全景 + M01–M32）

OpenMigo 不仅是一个可开箱即用的桌面软件，更在 [`methodology/`](methodology/README.md) 中完整沉淀了我们的 **三大架构全景** 与 **32 章工程方法论**（每章配对「设计理念 `.md` + 真实源码走读 `-code.md`」）：

- **三大架构全景（推荐先读）**：[01 · Agent 底层运行时与纵深安全架构](methodology/agent-runtime-architecture.md) · [02 · 人物生活世界抽象架构](methodology/companion-world-architecture.md) · [03 · 桌面五合一工作区与前端架构](methodology/desktop-workspace-and-frontend-architecture.md)

| 模块 | 代表章节与核心议题 |
|------|--------------------|
| **Part I · 核心运行时** | [M01 Agent Loop](methodology/m01-agent-loop.md)（步级持久 Turn Ledger 与崩溃三态恢复）· [M03 错误体系](methodology/m03-error-system.md)（统一 `ToolErrorCode`）· [M04 工具系统](methodology/m04-tool-system.md) · [M05 LLM 路由](methodology/m05-llm-routing.md) |
| **Part II · 上下文与记忆** | [M06 System Prompt 工程化](methodology/m06-system-prompt-engineering.md)（跨轮 KV-Cache 动静分离与编译配方签发）· [M07 多级上下文压缩](methodology/m07-context-compression.md) · [M08 记忆系统](methodology/m08-memory-system.md) |
| **Part III · 安全与扩展** | [M10 权限与安全](methodology/m10-permission-security.md)（单源作用域沙箱、Fail-Closed、DNS 固定 IP 与主框架 IPC 校验）· [M12 IPC 架构](methodology/m12-ipc-architecture.md) · [M13 MCP 集成](methodology/m13-mcp-integration.md) |
| **Part IV · 可观测与质量** | [M16 并发与数据架构](methodology/m16-concurrency-data-architecture.md)（原生 `node:sqlite` WAL、损坏现场保护与在线热备）· [M17 测试架构](methodology/m17-testing-architecture.md) · [M18 Eval 体系](methodology/m18-eval.md)（含人格化 Eval） |
| **Part V · 智能与进化** | [M19 多 Agent 协作](methodology/m19-multi-agent.md) · [M20 自进化架构](methodology/m20-self-evolution.md) |
| **Part VI · 伙伴生活世界** | [M21 人格引擎](methodology/m21-persona-engine.md) · [M22 成长核与反思](methodology/m22-growth-mutable.md) · [M23 生活世界架构](methodology/m23-world-architecture.md) · [M24 朋友圈与事件层](methodology/m24-moments-event-layer.md) · [M27 对话行为与两空间](methodology/m27-conversation-two-spaces.md) |
| **独立专题** | [Agent 生产资产注册与管理](methodology/asset-registration-management.md) · [桌面五合一工作区与前端状态架构](methodology/desktop-workspace-and-frontend-architecture.md) · [规则体系的进化](methodology/rule-system-evolution.md) |

👉 查看完整 32 章导览与三条快速阅读路线：[**methodology/README.md**](methodology/README.md)

---

## 文档导航

- [methodology/README.md](methodology/README.md) — 32 章 Agent 工程方法论与源码走读（Part I–VI）
- [docs/architecture.md](docs/architecture.md) — 系统架构、分层铁律与数据流边界
- [docs/modules/README.md](docs/modules/README.md) — 产品模块卡（伙伴世界、记忆、权限、Agent 运行时）
- [docs/quality.md](docs/quality.md) — 测试、模糊测试与四层自动化质量门禁
- [docs/requirements/README.md](docs/requirements/README.md) — 施工合同索引
- [docs/changelog.md](docs/changelog.md) — 用户可感知变更日志

---

## 作者与交流

- **作者**：瓶盖先生（Joshua Yang）
- **官网与在线方法论**：[aithoughts.cn](https://aithoughts.cn/projects/openmigo.html)
- **社区讨论 & Role Pack 分享**：[GitHub Discussions](https://github.com/Joshuayang228/openmigo/discussions)
- **联系邮箱**：[joshuayang228@gmail.com](mailto:joshuayang228@gmail.com)

---

## 开源协议

[MIT](./LICENSE) © OpenMigo Contributors
