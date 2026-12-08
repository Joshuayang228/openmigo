# OpenMigo

**An open-source, local-first desktop AI companion & personal agent that gets real work done — and lives a life of its own.**

[简体中文](./README.md) · **English** · [Releases](https://github.com/Joshuayang228/openmigo/releases) · [Architecture](docs/architecture.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Electron](https://img.shields.io/badge/Electron-42-47848F.svg)](https://www.electronjs.org/)
[![SQLite](https://img.shields.io/badge/SQLite-Native%20WAL-003B57.svg)](https://www.sqlite.org/)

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
Download the latest **Windows (`.exe`)** or **macOS (`.dmg`)** installer from [GitHub Releases](https://github.com/Joshuayang228/openmigo/releases).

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

---

## Documentation

- [docs/modules/README.md](docs/modules/README.md) — Product modules (Companion, Memory, Permission, Agent Runtime)
- [docs/architecture.md](docs/architecture.md) — System architecture & invariants
- [docs/quality.md](docs/quality.md) — Automated gates, fuzzing & Eval benchmarks
- [docs/requirements/README.md](docs/requirements/README.md) — Construction contracts
- [docs/changelog.md](docs/changelog.md) — User-facing release history

---

## License

[MIT](./LICENSE) © OpenMigo Contributors
