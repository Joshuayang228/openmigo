# OpenMigo

**An open-source, local-first desktop AI companion & personal agent that gets real work done — and lives a life of its own.**

[简体中文](./README.md) · **English** · [83s Demo Video](https://aithoughts.cn/projects/openmigo.html#demo) · [Releases](https://github.com/Joshuayang228/openmigo/releases) · [Changelog](./CHANGELOG.md) · [Website](https://aithoughts.cn/projects/openmigo.html) · [Engineering Methodology (M01–M32)](methodology/README.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Electron](https://img.shields.io/badge/Electron-42-47848F.svg)](https://www.electronjs.org/)
[![SQLite](https://img.shields.io/badge/SQLite-Native%20WAL-003B57.svg)](https://www.sqlite.org/)

https://github.com/user-attachments/assets/33a90d56-2ed8-4530-87bd-6e6fd8a0f765

![OpenMigo Main Interface — Chat, Workspace & Living Companion Feed](docs/assets/screenshots/chat-hero.jpg)

---

## Why OpenMigo?

Most AI clients are either **cold command-line utilities** or **hollow chat wrappers**.

**OpenMigo** combines both halves into one local-first desktop app:
- **Gets real work done in your workspace** — edit code & Markdown, preview/annotate Office docs (Excel, Word, PDF, PPT), browse web pages, run sandboxed shell commands, connect MCP servers, and delegate sub-agents.
- **Actually has a life when you close the window** — your companion has their own daily rhythm, Moments feed (with photos & cast comments), wardrobe, bookshelf/culture corner, home rooms, journal, keepsakes, and long-term memory. What you talk about in chat genuinely shapes their world.
- **100% Local-First & BYOK** — powered by native SQLite (`node:sqlite` + WAL + `synchronous=FULL`) on your own machine. Bring your own API keys (OpenAI, Anthropic, Gemini, DeepSeek, or any OpenAI-compatible endpoint). Your memories and data belong solely to you.

---

## Screenshots

### Desktop Workspace: Chat, Code & Live HTML / SVG Preview

![Side Workspace Live HTML & SVG Preview](docs/assets/screenshots/workspace-html-preview.jpg)

### Living Companion World (All 8 Dimensions)

| Living Moments Feed | Companion Journal & Nightly Reflection |
| :---: | :---: |
| ![Moments Feed](docs/assets/screenshots/world-moments.jpg) | ![Companion Journal](docs/assets/screenshots/world-diary.jpg) |

| Gifts & Keepsakes | Wardrobe & Wear-State |
| :---: | :---: |
| ![Gifts & Keepsakes](docs/assets/screenshots/world-keepsakes.jpg) | ![Wardrobe](docs/assets/screenshots/world-wardrobe.jpg) |

| Culture Corner (Books / Films / Music / Photo) | Home & Shared Spaces |
| :---: | :---: |
| ![Culture Corner](docs/assets/screenshots/world-culture.jpg) | ![Home & Shared Spaces](docs/assets/screenshots/world-home.jpg) |

| Living Cast & Crew Directory | Footprints & Journeys |
| :---: | :---: |
| ![Cast Directory](docs/assets/screenshots/world-cast.jpg) | ![Footprints & Journeys](docs/assets/screenshots/world-footprints.jpg) |

---

## Key Capabilities

| Pillar | What you get |
|--------|--------------|
| **Living Companion World** | Custom Role Packs, LifeEngine daily ticks, Catch-up, photo Moments, cast interactions, wardrobe wear-state, culture corner (books/films/music), home rooms, keepsakes & journals |
| **Desktop Agent Workspace** | Five-in-one side workspace: File Explorer, WYSIWYG Markdown & CodeMirror editor, Office/PDF/HTML rich preview with element/text annotations, sandboxed Browser, and Terminal |
| **Production Agent Harness** | Streaming `AsyncGenerator` Agent Loop, multi-tier context compaction, step-level durable turn ledger, sub-agent isolation, MCP (stdio + SSE) & Markdown Skills |
| **Security & Sandbox** | Single-source `ToolContext` sandbox (`read-only` / `workspace-write` / `full-access`), command safety grading, fail-closed approvals, DNS-pinned `restricted-fetch` |
| **Long-Term Memory** | Structured memory store + local vector recall, role-scoped isolation, user-correctable memory & nightly reflection |
| **Data Sovereignty** | Native `node:sqlite` + WAL disk storage, pre-migration automatic snapshots, online consistent backups, and full export/import |

---

## Download & Quick Start

### Option 1: Prebuilt Installers (Recommended)
Download the installer matching your machine from [GitHub Releases](https://github.com/Joshuayang228/openmigo/releases), then open **Settings -> Models** to enter your API key:

| Platform & Chip | Recommended Installer | How to Check |
|-----------------|-----------------------|--------------|
| **macOS · Apple Silicon (M series)** | `OpenMigo_<version>_arm64.dmg` | Apple menu -> **About This Mac**: Chip shows `Apple M*` |
| **macOS · Intel** | `OpenMigo_<version>_x64.dmg` | Apple menu -> **About This Mac**: Processor shows `Intel` |
| **Windows (x64)** | `OpenMigo_<version>_x64.exe` | 64-bit Windows 10 / 11 |

> **Switching from Intel (`x64`) to Native Apple Silicon (`arm64`)**: Quit OpenMigo completely, download the matching `OpenMigo_<version>_arm64.dmg` from [GitHub Releases](https://github.com/Joshuayang228/openmigo/releases), and drag it into `/Applications` to replace the app. Your local chats, memories, and settings are preserved.
>
> **First-launch Gatekeeper / SmartScreen note** (unsigned open-source build):
> - **macOS**: If the app appears damaged, stop installation and download it again from the official GitHub release.
> - **Windows**: If SmartScreen displays a warning, verify the download source before proceeding.

### Option 2: Run from Source
**Requirements:** Node.js ≥ 22, npm ≥ 10

```bash
git clone https://github.com/Joshuayang228/openmigo.git openmigo
cd openmigo
npm install
cp .env.example .env   # or configure API keys directly in Settings -> Models
npm run dev
```

### Useful Scripts

| Command | Purpose |
|---------|---------|
| `npm run dev` | Start desktop app in dev mode (Vite + Electron) |
| `npm run build` | Dual-process TypeScript check + production bundle |
| `npm run package` | Build installers via `electron-builder` |
| `npm test` | Run full Vitest unit test suite (320+ suites) |
| `npm run audit:all` | Run `ast-grep` rules, `fast-check` fuzzing & architecture boundary checks |

---

## Architecture Overview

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

- **Storage**: Electron 42 built-in `node:sqlite` (`DatabaseSync`, SQLite 3.53+, WAL + `synchronous=FULL`) + local Vectra vector store — zero third-party native C++ rebuild headaches.
- **Tech Stack**: Electron 42 · TypeScript · React 19 · Tailwind CSS v4 · Zustand · TipTap · CodeMirror 6 · Vitest · Playwright.
- **4-Layer Automated Quality Gates**: `ast-grep` anti-pattern rules (`npm run audit:ast`), `fast-check` property fuzzing & real SQLite roundtrip invariants (`npm run audit:fuzz`), static architecture & IPC contract boundaries (`npm run arch:check`), 100% Prompt/Asset registry coverage (`npm run assets:check`), plus CodeQL & 320+ Vitest suites.

---

## Open-Source Agent Engineering Methodology (3 Architecture Panoramas + M01–M32)

Beyond the desktop app itself, [`methodology/`](methodology/README.md) documents **3 end-to-end architecture panoramas** plus **32 paired chapters (design philosophy + code walkthroughs)** covering real trade-offs in building a production desktop AI agent and living companion:

- **Start with the 3 Architecture Panoramas**: [01 · Agent Runtime & Defense-in-Depth Security](methodology/agent-runtime-architecture.md) · [02 · Living Companion World Architecture](methodology/companion-world-architecture.md) · [03 · Desktop 5-in-1 Workspace & Frontend Architecture](methodology/desktop-workspace-and-frontend-architecture.md)

| Area | Highlight Chapters |
|------|--------------------|
| **Part I · Core Runtime** | [M01 Agent Loop](methodology/m01-agent-loop.md) (step-level durable Turn Ledger & crash recovery) · [M03 Error System](methodology/m03-error-system.md) (structured `ToolErrorCode`) · [M04 Tool System](methodology/m04-tool-system.md) |
| **Part II · Context & Memory** | [M06 System Prompt Engineering](methodology/m06-system-prompt-engineering.md) (cross-turn KV-Cache separation & compiled requests) · [M07 Context Compression](methodology/m07-context-compression.md) · [M08 Memory System](methodology/m08-memory-system.md) |
| **Part III · Security & Extensions** | [M10 Permission & Security](methodology/m10-permission-security.md) (single-source sandbox, fail-closed approvals, DNS-pinned `restricted-fetch`, IPC origin guard) · [M13 MCP Integration](methodology/m13-mcp-integration.md) |
| **Part IV · Observability & Data** | [M16 Concurrency & Data](methodology/m16-concurrency-data-architecture.md) (native `node:sqlite` WAL, corrupt-DB site preservation & online backups) · [M18 Eval System](methodology/m18-eval.md) |
| **Part V–VI · Multi-Agent & Companion World** | [M19 Multi-Agent](methodology/m19-multi-agent.md) · [M21 Persona Engine](methodology/m21-persona-engine.md) · [M23 Living World](methodology/m23-world-architecture.md) · [M24 Moments & Events](methodology/m24-moments-event-layer.md) · [Desktop Workspace & Frontend](methodology/desktop-workspace-and-frontend-architecture.md) · [Asset Registration Management](methodology/asset-registration-management.md) |

👉 Browse the full 32-chapter map and 3 reading paths in [**methodology/README.md**](methodology/README.md) *(written in Chinese alongside the production codebase)*.

---

## Documentation

- [methodology/README.md](methodology/README.md) — 32-chapter Agent Engineering Methodology & code walkthroughs
- [docs/architecture.md](docs/architecture.md) — System architecture, invariants & data-flow boundaries
- [docs/modules/README.md](docs/modules/README.md) — Product modules (Companion, Memory, Permission, Agent Runtime)
- [docs/quality.md](docs/quality.md) — Automated gates, fuzzing & Eval benchmarks
- [docs/requirements/README.md](docs/requirements/README.md) — Construction contracts
- [docs/changelog.md](docs/changelog.md) — User-facing release history

---

## Author & Contact

- **Creator**: Joshua Yang (瓶盖先生)
- **Website & Online Methodology**: [aithoughts.cn](https://aithoughts.cn/projects/openmigo.html)
- **Community & Role Packs**: [GitHub Discussions](https://github.com/Joshuayang228/openmigo/discussions)
- **Email**: [joshuayang228@gmail.com](mailto:joshuayang228@gmail.com)

---

## License

[MIT](./LICENSE) © OpenMigo Contributors
