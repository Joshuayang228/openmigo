import { describe, expect, it, vi } from 'vitest'
import { executeWebSearchQuery, normalizeWebSearchProvider } from '../../electron/main/tools/builtins/web-search'

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('web-search multi-provider execution', () => {
  it('normalizes unknown providers to tavily', () => {
    expect(normalizeWebSearchProvider('bocha')).toBe('bocha')
    expect(normalizeWebSearchProvider('brave')).toBe('brave')
    expect(normalizeWebSearchProvider('serper')).toBe('serper')
    expect(normalizeWebSearchProvider('unknown')).toBe('tavily')
    expect(normalizeWebSearchProvider(undefined)).toBe('tavily')
  })

  it('uses Tavily keyless header when apiKey is empty', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://api.tavily.com/search')
      const headers = init?.headers as Record<string, string>
      expect(headers['X-Tavily-Access-Mode']).toBe('keyless')
      expect(headers.Authorization).toBeUndefined()
      return makeJsonResponse({
        answer: 'OpenMigo is a local-first AI companion.',
        results: [{ title: 'OpenMigo', url: 'https://aithoughts.cn', content: 'Desktop AI companion' }],
      })
    })
    const res = await executeWebSearchQuery({
      query: 'OpenMigo',
      maxResults: 3,
      provider: 'tavily',
      apiKey: '',
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.keyless).toBe(true)
      expect(res.answer).toContain('OpenMigo')
      expect(res.results).toHaveLength(1)
    }
  })

  it('uses Tavily Bearer auth when apiKey is configured', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>
      expect(headers.Authorization).toBe('Bearer tvly-secret-123')
      expect(headers['X-Tavily-Access-Mode']).toBeUndefined()
      return makeJsonResponse({ results: [{ title: 'Docs', url: 'https://example.com', content: 'Snippet' }] })
    })
    const res = await executeWebSearchQuery({
      query: 'test',
      maxResults: 2,
      provider: 'tavily',
      apiKey: 'tvly-secret-123',
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.keyless).toBe(false)
  })

  it('supports Bocha (博查) search API and requires API key', async () => {
    const missing = await executeWebSearchQuery({ query: 'test', maxResults: 3, provider: 'bocha', apiKey: '' })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error).toContain('博查')

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://api.bochaai.com/v1/web-search')
      const headers = init?.headers as Record<string, string>
      expect(headers.Authorization).toBe('Bearer bocha-key')
      return makeJsonResponse({
        data: {
          webPages: {
            value: [{ name: '博查结果', url: 'https://bocha.example', summary: '中文摘要内容' }],
          },
        },
      })
    })
    const res = await executeWebSearchQuery({
      query: '测试中文',
      maxResults: 5,
      provider: 'bocha',
      apiKey: 'bocha-key',
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.results[0]).toEqual({
        title: '博查结果',
        url: 'https://bocha.example',
        content: '中文摘要内容',
      })
    }
  })

  it('supports DeepSeek standalone Search API with Bearer token', async () => {
    expect(normalizeWebSearchProvider('deepseek')).toBe('deepseek')
    const missing = await executeWebSearchQuery({ query: 'test', maxResults: 3, provider: 'deepseek', apiKey: '' })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error).toContain('DeepSeek')

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://api.deepseek.com/v1/tools/search')
      const headers = init?.headers as Record<string, string>
      expect(headers.Authorization).toBe('Bearer ds-key')
      return makeJsonResponse({
        results: [{ title: 'DeepSeek Docs', url: 'https://api-docs.deepseek.com', snippet: 'Official search result' }],
      })
    })
    const res = await executeWebSearchQuery({
      query: 'DeepSeek API',
      maxResults: 3,
      provider: 'deepseek',
      apiKey: 'ds-key',
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.keyless).toBe(false)
      expect(res.results[0]).toEqual({
        title: 'DeepSeek Docs',
        url: 'https://api-docs.deepseek.com',
        content: 'Official search result',
      })
    }
  })

  it('supports Brave Search and Serper APIs', async () => {
    const braveFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toContain('https://api.search.brave.com/res/v1/web/search?q=vite')
      expect((init?.headers as Record<string, string>)['X-Subscription-Token']).toBe('brave-key')
      return makeJsonResponse({ web: { results: [{ title: 'Vite', url: 'https://vite.dev', description: 'Build tool' }] } })
    })
    const braveRes = await executeWebSearchQuery({
      query: 'vite',
      maxResults: 3,
      provider: 'brave',
      apiKey: 'brave-key',
      fetchImpl: braveFetch as unknown as typeof fetch,
    })
    expect(braveRes.ok).toBe(true)
    if (braveRes.ok) expect(braveRes.results[0]?.title).toBe('Vite')

    const serperFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://google.serper.dev/search')
      expect((init?.headers as Record<string, string>)['X-API-KEY']).toBe('serper-key')
      return makeJsonResponse({
        answerBox: { answer: 'Electron 42' },
        organic: [{ title: 'Electron', link: 'https://electronjs.org', snippet: 'Desktop apps' }],
      })
    })
    const serperRes = await executeWebSearchQuery({
      query: 'electron',
      maxResults: 3,
      provider: 'serper',
      apiKey: 'serper-key',
      fetchImpl: serperFetch as unknown as typeof fetch,
    })
    expect(serperRes.ok).toBe(true)
    if (serperRes.ok) {
      expect(serperRes.answer).toBe('Electron 42')
      expect(serperRes.results[0]?.url).toBe('https://electronjs.org')
    }
  })

  it('returns actionable error on Tavily keyless 429 and never leaks apiKey on 401', async () => {
    const rateLimited = await executeWebSearchQuery({
      query: 'news',
      maxResults: 3,
      provider: 'tavily',
      apiKey: '',
      fetchImpl: vi.fn(async () => new Response('rate limit', { status: 429 })) as unknown as typeof fetch,
    })
    expect(rateLimited.ok).toBe(false)
    if (!rateLimited.ok) expect(rateLimited.error).toContain('免密搜索额度已达上限')

    const secret = 'super-secret-search-key-999'
    const authFail = await executeWebSearchQuery({
      query: 'news',
      maxResults: 3,
      provider: 'bocha',
      apiKey: secret,
      fetchImpl: vi.fn(async () => new Response('unauthorized', { status: 401 })) as unknown as typeof fetch,
    })
    expect(authFail.ok).toBe(false)
    if (!authFail.ok) {
      expect(authFail.error).toContain('鉴权失败')
      expect(authFail.error).not.toContain(secret)
    }
  })
})
