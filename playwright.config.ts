import { defineConfig } from '@playwright/test'

// 多个 Playwright 命令可能同时启动 UI webServer；共享 outDir 会让 Vite 复制静态文件时互相锁定。
// 按一次 Playwright 运行隔离构建目录与端口；worker 会重新加载配置，端口必须通过环境变量保持一致。
const uiPort = Number.parseInt(process.env.MY_AGENT_UI_E2E_PORT ?? '', 10) || (5200 + (process.pid % 200))
process.env.MY_AGENT_UI_E2E_PORT = String(uiPort)
const uiDist = `var/verification/ui-dist-${uiPort}`

const localNoProxy = ['127.0.0.1', 'localhost']
for (const key of ['NO_PROXY', 'no_proxy']) {
  const existing = process.env[key]?.split(',').map((value) => value.trim()).filter(Boolean) ?? []
  process.env[key] = [...new Set([...existing, ...localNoProxy])].join(',')
}
export default defineConfig({
  testDir: './__tests__/e2e',
  timeout: 60000,
  retries: 0,
  projects: [
    {
      name: 'ui',
      testMatch: ['chat.test.ts', 'chat-input-boundaries.test.ts', 'ui-consistency-regression.test.ts', 'ui-concurrency-and-layout-sweep.test.ts', 'markdown-theme.test.ts', 'checkbox.test.ts', 'mcp-oauth-ui.test.ts', 'design-language.test.ts', 'contacts-candidate.test.ts', 'app-health-production.test.ts', 'mac-architecture-production.test.ts', 'settings-preview-parity.test.ts', 'deepseek-speech-playground.test.ts', 'deepseek-speech-production.test.ts', 'chat-display-production.test.ts', 'integrated-preview-audit.test.ts'],

      use: {
        baseURL: `http://127.0.0.1:${uiPort}`,
        channel: 'chrome',
        trace: 'retain-on-failure',
      },
    },
  ],
  webServer: {
    // 开发目录变动曾在操作中触发整页重载；测试使用一次性 ui-e2e 构建，保留隔离模式但不连接 HMR。
    // 独立端口且禁止复用已有服务，防止测试命中用户开发页或过期构建；5174 继续留给人工验收。
    command: `npx vite build --mode ui-e2e --outDir ${uiDist} && npx vite preview --mode ui-e2e --outDir ${uiDist} --host 127.0.0.1 --port ${uiPort} --strictPort`,
    url: `http://127.0.0.1:${uiPort}`,
    reuseExistingServer: false,
    timeout: 60000,
  },
})
