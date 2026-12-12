import { describe, expect, it } from 'vitest'
import {
  buildDiagnosticReport,
  buildGitHubIssueUrl,
  extractSafeHost,
  redactSensitiveText,
} from '../../src/shared/diagnostic-report'

describe('diagnostic-report', () => {
  it('redacts API keys, bearer tokens, and query secrets', () => {
    const raw = 'Error with sk-proj-1234567890abcdef and Bearer secret.jwt.token and ?api_key=abc123&foo=1 and tvly-secret999999'
    const clean = redactSensitiveText(raw)
    expect(clean).not.toContain('sk-proj-1234567890abcdef')
    expect(clean).not.toContain('secret.jwt.token')
    expect(clean).not.toContain('abc123')
    expect(clean).not.toContain('tvly-secret999999')
    expect(clean).toContain('[REDACTED]')
  })

  it('extracts only protocol + host from endpoint URLs', () => {
    expect(extractSafeHost('https://api.deepseek.com/v1/chat/completions?key=123')).toBe('https://api.deepseek.com')
    expect(extractSafeHost('')).toBe('未配置')
    expect(extractSafeHost('not-a-url')).toBe('自定义端点（格式待检查）')
  })

  it('builds structured Markdown diagnostic report and GitHub issue URL', () => {
    const report = buildDiagnosticReport({
      appVersion: '0.1.2',
      isPackaged: true,
      platform: 'Win32',
      activeRoleId: 'luffy',
      modelBaseUrl: 'https://api.openai.com/v1',
      modelName: 'gpt-4o',
      webSearchProvider: 'bocha',
      autonomousLifeEnabled: false,
      note: 'Using sk-secretkey123456 failed',
    })
    expect(report).toContain('v0.1.2（安装包）')
    expect(report).toContain('https://api.openai.com')
    expect(report).toContain('bocha')
    expect(report).toContain('已暂停')
    expect(report).not.toContain('sk-secretkey123456')

    const url = buildGitHubIssueUrl(report)
    expect(url).toContain('https://github.com/Joshuayang228/openmigo/issues/new?')
    expect(url).toContain('v0.1.2')
  })
})
