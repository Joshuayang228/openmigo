import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { auth, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { McpServerConfig } from '../../../src/shared/types'
import { createOAuthFetch, resolveOAuthTarget, withOAuthAbort } from './oauth-network'
import type { McpOAuthTokenStore, PersistedMcpOAuthRecord } from './oauth-token-store'

export class McpLoginRequiredError extends Error {
  constructor() { super('请登录此 MCP 服务。'); this.name = 'McpLoginRequiredError' }
}
export class McpOAuthRegistrationError extends Error {
  constructor() { super('此服务不支持自动注册，请填写服务提供的公共客户端 ID。'); this.name = 'McpOAuthRegistrationError' }
}
interface Session { key: string; provider: OAuthClientProvider; fetch: FetchLike; clear: () => void }
interface Attempt { owner: number; controller: AbortController }
export interface McpOAuthHost {
  openBrowser: (url: string, owner: number) => Promise<void>
  returnToApp: (owner: number) => void
}
const identity = (config: McpServerConfig) => JSON.stringify([config.id, config.url, config.oauth?.clientId ?? ''])
const REFRESH_SKEW_MS = 30_000

/**
 * 背景：MCP OAuth 登录需支持跨重启会话保持与静默刷新，同时守住本地回环回调与 SSRF 边界。
 * 意图：SDK 完成 PKCE 授权与刷新协议；授权成功后经 safeStorage 持久化令牌（含可选 refresh_token），
 *       重启自动恢复并在接近过期或 401 时静默刷新，后台绝不擅自弹窗开浏览器。
 * 约束：取消不得复活连接；只有主动 authorize 可开浏览器；refresh 失败或配置变更立即清除持久令牌并要求重新登录。
 */
export class McpOAuthSessions {
  private sessions = new Map<string, Session>()
  private attempts = new Map<string, Attempt>()
  private tokenStore?: McpOAuthTokenStore

  setTokenStore(store?: McpOAuthTokenStore): void {
    this.tokenStore = store
  }

  get(config: McpServerConfig): Session | undefined {
    const session = this.sessions.get(config.id)
    return session?.key === identity(config) ? session : undefined
  }

  clear(id: string): void {
    this.attempts.get(id)?.controller.abort()
    this.attempts.delete(id)
    this.sessions.get(id)?.clear()
    this.sessions.delete(id)
    void this.tokenStore?.delete(id)
  }

  cancelOwner(owner: number): void {
    for (const [id, attempt] of this.attempts) if (attempt.owner === owner) this.clear(id)
  }

  /**
   * 应用启动时从安全存储恢复已登录的 MCP OAuth 会话。
   * 端点或 clientId 发生变化时自动作废旧令牌；若 access_token 已过期且存在 refresh_token，自动静默刷新。
   */
  async restore(config: McpServerConfig, signal?: AbortSignal): Promise<boolean> {
    if (!config.oauth || !config.url || config.transport !== 'streamable-http' || !this.tokenStore) return false
    if (this.get(config)) return true
    const record = await this.tokenStore.get(config.id)
    if (!record) return false
    const expectedKey = identity(config)
    if (record.key !== expectedKey) {
      await this.tokenStore.delete(config.id)
      return false
    }
    const expiresAt = record.expiresAt === null ? Infinity : record.expiresAt
    const token: OAuthTokens = {
      access_token: record.accessToken,
      token_type: record.tokenType,
      ...(record.expiresAt !== null ? { expires_in: Math.max(0, Math.floor((record.expiresAt - Date.now()) / 1000)) } : {}),
      ...(record.refreshToken ? { refresh_token: record.refreshToken } : {}),
      ...(record.scope ? { scope: record.scope } : {}),
    }
    const clientInfo: OAuthClientInformationMixed | undefined = record.clientInfo
      ?? (config.oauth.clientId ? { client_id: config.oauth.clientId } : undefined)

    const isExpired = Date.now() >= expiresAt - REFRESH_SKEW_MS
    if (isExpired && !token.refresh_token) {
      await this.tokenStore.delete(config.id)
      return false
    }

    const session = this.createRuntimeSession(config, token, expiresAt, clientInfo)
    this.sessions.set(config.id, session)

    if (isExpired) {
      try {
        await session.provider.tokens()
        signal?.throwIfAborted()
      } catch {
        this.clear(config.id)
        return false
      }
    }
    return true
  }

  private persistRecord(
    serverId: string,
    key: string,
    token: OAuthTokens,
    expiresAt: number,
    clientInfo: OAuthClientInformationMixed | undefined,
  ): void {
    if (!this.tokenStore) return
    const record: PersistedMcpOAuthRecord = {
      key,
      accessToken: token.access_token,
      tokenType: token.token_type,
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
      ...(token.refresh_token ? { refreshToken: token.refresh_token } : {}),
      ...(token.scope ? { scope: token.scope } : {}),
      ...(clientInfo ? { clientInfo } : {}),
    }
    void this.tokenStore.set(serverId, record)
  }

  private createRuntimeSession(
    config: McpServerConfig,
    initialToken: OAuthTokens,
    initialExpiresAt: number,
    initialClient: OAuthClientInformationMixed | undefined,
  ): Session {
    const serverUrl = config.url!
    const key = identity(config)
    let token: OAuthTokens | undefined = { ...initialToken }
    let expiresAt = initialExpiresAt
    let client: OAuthClientInformationMixed | undefined = initialClient
    let refreshInFlight: Promise<OAuthTokens> | null = null
    const runtimeController = new AbortController()
    const runtimeFetch = createOAuthFetch(serverUrl, runtimeController.signal, true)

    const dropToken = () => {
      token = undefined
      void this.tokenStore?.delete(config.id)
    }

    const silentRefresh = async (): Promise<OAuthTokens> => {
      if (refreshInFlight) return refreshInFlight
      if (!token?.refresh_token) {
        dropToken()
        throw new McpLoginRequiredError()
      }
      refreshInFlight = (async () => {
        const refreshSignal = AbortSignal.any([runtimeController.signal, AbortSignal.timeout(15_000)])
        const refreshFetch = createOAuthFetch(serverUrl, refreshSignal)
        const refreshProvider: OAuthClientProvider = {
          redirectUrl: 'http://127.0.0.1/oauth/callback',
          clientMetadata: {
            client_name: 'OpenMigo',
            redirect_uris: ['http://127.0.0.1/oauth/callback'],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
          },
          clientInformation: () => client,
          saveClientInformation: (value) => { client = value },
          tokens: () => token,
          saveTokens: (value) => {
            if (!value.access_token || value.access_token.length > 16_384 || value.token_type.toLowerCase() !== 'bearer') {
              throw new McpLoginRequiredError()
            }
            const nextRefresh = value.refresh_token && value.refresh_token.length <= 16_384
              ? value.refresh_token
              : token?.refresh_token
            token = {
              access_token: value.access_token,
              token_type: value.token_type,
              expires_in: value.expires_in,
              scope: value.scope ?? token?.scope,
              ...(nextRefresh ? { refresh_token: nextRefresh } : {}),
            }
            expiresAt = value.expires_in === undefined ? Infinity : Date.now() + value.expires_in * 1000
            this.persistRecord(config.id, key, token, expiresAt, client)
          },
          redirectToAuthorization: () => { throw new McpLoginRequiredError() },
          saveCodeVerifier: () => { throw new McpLoginRequiredError() },
          codeVerifier: () => { throw new McpLoginRequiredError() },
          invalidateCredentials: () => { dropToken() },
        }
        try {
          const outcome = await auth(refreshProvider, { serverUrl, fetchFn: refreshFetch })
          if (outcome !== 'AUTHORIZED' || !token) throw new McpLoginRequiredError()
          return token
        } catch {
          dropToken()
          throw new McpLoginRequiredError()
        }
      })().finally(() => { refreshInFlight = null })
      return refreshInFlight
    }

    // 同步快速路径保留给未过期场景；若已过期且有 refresh_token 则异步静默刷新，否则抛出 McpLoginRequiredError。
    const requireTokenSyncOrAsync = (): OAuthTokens | Promise<OAuthTokens> => {
      if (!token) throw new McpLoginRequiredError()
      if (Date.now() < expiresAt - (token.refresh_token ? REFRESH_SKEW_MS : 0)) {
        return token
      }
      if (token.refresh_token) {
        return silentRefresh()
      }
      dropToken()
      throw new McpLoginRequiredError()
    }

    const runtimeProvider: OAuthClientProvider = {
      redirectUrl: 'http://127.0.0.1/oauth/callback',
      clientMetadata: {
        client_name: 'OpenMigo',
        redirect_uris: ['http://127.0.0.1/oauth/callback'],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      },
      clientInformation: () => client,
      tokens: requireTokenSyncOrAsync,
      saveTokens: () => { throw new McpLoginRequiredError() },
      redirectToAuthorization: () => { throw new McpLoginRequiredError() },
      saveCodeVerifier: () => { throw new McpLoginRequiredError() },
      codeVerifier: () => { throw new McpLoginRequiredError() },
      invalidateCredentials: () => { dropToken() },
    }

    return {
      key,
      provider: runtimeProvider,
      clear: () => { token = undefined; client = undefined; runtimeController.abort() },
      fetch: async (url, init) => {
        const activeToken = await requireTokenSyncOrAsync()
        if (new URL(url).href !== new URL(serverUrl).href) throw new McpLoginRequiredError()
        const response = await runtimeFetch(url, init)
        if (response.status === 401) {
          await response.body?.cancel()
          if (activeToken.refresh_token) {
            const refreshed = await silentRefresh()
            const headers = new Headers(init?.headers)
            headers.set('Authorization', `Bearer ${refreshed.access_token}`)
            const retried = await runtimeFetch(url, { ...init, headers })
            if (retried.status !== 401) return retried
            await retried.body?.cancel()
          }
          dropToken()
          throw new McpLoginRequiredError()
        }
        return response
      },
    }
  }

  async authorize(config: McpServerConfig, owner: number, host: McpOAuthHost, signal?: AbortSignal, timeoutMs = 180_000): Promise<void> {
    if (!config.oauth || !config.url || config.transport !== 'streamable-http') throw new Error('OAuth config rejected')
    if (this.attempts.size >= 8 || [...this.attempts.values()].some(value => value.owner === owner) || this.attempts.has(config.id)) throw new Error('OAuth already pending')
    this.clear(config.id)
    const attempt = { owner, controller: new AbortController() }
    this.attempts.set(config.id, attempt)
    const active = AbortSignal.any([attempt.controller.signal, AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])])
    const serverUrl = config.url
    const state = randomBytes(32).toString('hex')
    let verifier = ''
    let token: OAuthTokens | undefined
    let expiresAt = 0
    let client: OAuthClientInformationMixed | undefined = config.oauth.clientId ? { client_id: config.oauth.clientId } : undefined
    let redirectUrl = ''
    let consumed = false
    let callbackResolve!: (code: string) => void
    let callbackReject!: (error: Error) => void
    const callback = new Promise<string>((resolve, reject) => { callbackResolve = resolve; callbackReject = reject })
    // 拒绝可能早于 SDK 结束发现；提前附加处理，真正 await 仍会收到原始拒绝。
    void callback.catch(() => undefined)
    const server = createServer({ maxHeaderSize: 8192 }, (request, response) => {
      response.setHeader('Content-Type', 'text/plain; charset=utf-8')
      response.setHeader('Cache-Control', 'no-store')
      response.setHeader('Referrer-Policy', 'no-referrer')
      response.setHeader('Content-Security-Policy', "default-src 'none'")
      if (active.aborted || consumed || request.method !== 'GET' || (request.url?.length ?? 0) > 8192 || request.headers.host !== new URL(redirectUrl).host) { response.writeHead(400).end('无效的登录回调。'); return }
      let url: URL
      try { url = new URL(request.url ?? '/', redirectUrl) }
      catch { response.writeHead(400).end('无效的登录回调。'); return }
      const params = url.searchParams
      if (url.origin !== new URL(redirectUrl).origin || url.pathname !== '/oauth/callback' || params.getAll('state').length !== 1 || params.get('state') !== state
        || params.getAll('code').length > 1 || params.getAll('error').length > 1 || Boolean(params.get('code')) === Boolean(params.get('error'))) { response.writeHead(400).end('无效的登录回调。'); return }
      consumed = true
      if (params.has('error')) { response.writeHead(200).end('授权未完成，请返回应用重试。'); callbackReject(new Error('OAuth denied')); return }
      const code = params.get('code')!
      response.writeHead(200).end('已收到授权，请返回应用查看连接结果。')
      callbackResolve(code)
    })
    server.requestTimeout = 5000
    server.headersTimeout = 5000
    server.keepAliveTimeout = 1000
    server.maxConnections = 16
    const onAbort = () => callbackReject(new Error('OAuth cancelled'))
    active.addEventListener('abort', onAbort, { once: true })
    try {
      active.throwIfAborted()
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
      active.throwIfAborted()
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('OAuth listener unavailable')
      redirectUrl = `http://127.0.0.1:${address.port}/oauth/callback`
      const provider: OAuthClientProvider = {
        redirectUrl,
        clientMetadata: { client_name: 'OpenMigo', redirect_uris: [redirectUrl], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' },
        state: () => state,
        clientInformation: () => client,
        saveClientInformation: value => { active.throwIfAborted(); client = value },
        tokens: () => token,
        saveTokens: value => {
          active.throwIfAborted()
          if (!value.access_token || value.access_token.length > 16_384 || value.token_type.toLowerCase() !== 'bearer') throw new Error('OAuth token rejected')
          const refreshToken = typeof value.refresh_token === 'string' && value.refresh_token.length > 0 && value.refresh_token.length <= 16_384
            ? value.refresh_token
            : undefined
          token = {
            access_token: value.access_token,
            token_type: value.token_type,
            expires_in: value.expires_in,
            scope: value.scope,
            ...(refreshToken ? { refresh_token: refreshToken } : {}),
          }
          expiresAt = value.expires_in === undefined ? Infinity : Date.now() + value.expires_in * 1000
        },
        saveCodeVerifier: value => { verifier = value },
        codeVerifier: () => verifier,
        redirectToAuthorization: async url => {
          await withOAuthAbort(resolveOAuthTarget(url, serverUrl), active)
          active.throwIfAborted()
          await withOAuthAbort(host.openBrowser(url.href, owner), active)
          active.throwIfAborted()
        },
        invalidateCredentials: () => { token = undefined },
      }
      const fetchFn = createOAuthFetch(config.url, active)
      const result = await auth(provider, { serverUrl: config.url, fetchFn })
      if (result === 'REDIRECT') {
        const code = await callback
        active.throwIfAborted()
        if (await auth(provider, { serverUrl: config.url, authorizationCode: code, fetchFn }) !== 'AUTHORIZED') throw new Error('OAuth not authorized')
      }
      active.throwIfAborted()
      if (!token || this.attempts.get(config.id) !== attempt) throw new Error('OAuth result expired')
      verifier = ''
      const session = this.createRuntimeSession(config, token, expiresAt, client)
      this.sessions.set(config.id, session)
      this.persistRecord(config.id, session.key, token, expiresAt, client)
      host.returnToApp(owner)
    } catch (error) {
      token = undefined
      client = undefined
      if (this.attempts.get(config.id) === attempt) this.sessions.delete(config.id)
      if (error instanceof Error && error.message === 'Incompatible auth server: does not support dynamic client registration') throw new McpOAuthRegistrationError()
      throw error
    } finally {
      verifier = ''
      active.removeEventListener('abort', onAbort)
      if (this.attempts.get(config.id) === attempt) this.attempts.delete(config.id)
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }
}

export const mcpOAuthSessions = new McpOAuthSessions()
