/**
 * 冻结性能反馈预览与受控 GitHub Issue 草稿外发服务。
 *
 * 背景：用户确认外发的内容必须与此前审阅的脱敏预览逐字节一致，不能在点击确认时重新生成或篡改，
 *       且预览过期后必须强制重新生成预览，防止提交过时或未知内容。
 * 设计意图：每次预览生成独立 `previewId` 与 SHA-256 `fingerprint`（覆盖严格脱敏 Markdown 与目标 URL），
 *           并绑定 5 分钟 TTL；确认打开草稿时先校验输入、过期状态与指纹，再通过注入的 `openExternal`
 *           验证固定仓库前缀并打开系统浏览器。
 * 关键约束：
 * - 取消操作绝不调用本服务的 `openDraft`，不触碰任何外部网络或浏览器。
 * - URL 超长、离线或浏览器打开失败时返回可手动复制的状态，绝不显示「已提交」。
 * - 固定目标仓库为 `Joshuayang228/openmigo`，拒绝任何非目标 URL。
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  APP_HEALTH_GITHUB_DISCLOSURE,
  APP_HEALTH_GITHUB_REPO,
  APP_HEALTH_LIMITS,
  appHealthSummarySchema,
  buildPerformanceGitHubIssueUrl,
  formatPerformanceFeedbackMarkdown,
  frozenFeedbackPreviewSchema,
  isAllowedPerformanceIssueUrl,
  openFeedbackDraftInputSchema,
  type AppHealthSummary,
  type FrozenFeedbackPreview,
  type OpenFeedbackDraftResult,
} from '../../../../src/shared/app-health'

export interface FeedbackPreviewDependencies {
  now?: () => number
  openExternal: (url: string) => Promise<void>
}

export class HealthFeedbackPreviewService {
  private readonly now: () => number
  private readonly openExternal: (url: string) => Promise<void>
  private readonly activePreviews = new Map<string, FrozenFeedbackPreview>()

  constructor(deps: FeedbackPreviewDependencies) {
    this.now = deps.now ?? (() => Date.now())
    this.openExternal = deps.openExternal
  }

  /** 生成并冻结一份脱敏性能反馈预览。 */
  createPreview(rawSummary: AppHealthSummary): FrozenFeedbackPreview {
    const summary = appHealthSummarySchema.parse(rawSummary)
    const markdown = formatPerformanceFeedbackMarkdown(summary)
    const urlResult = buildPerformanceGitHubIssueUrl(markdown)
    const generatedAt = Math.floor(this.now())
    const expiresAt = generatedAt + APP_HEALTH_LIMITS.previewTtlMs
    const previewId = `hpv_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const fingerprint = createHash('sha256')
      .update(`${APP_HEALTH_GITHUB_REPO}\n${markdown}\n${urlResult.url ?? 'MANUAL_COPY'}`)
      .digest('hex')
      .slice(0, 32)

    const preview = frozenFeedbackPreviewSchema.parse({
      previewId,
      fingerprint,
      generatedAt,
      expiresAt,
      targetRepo: APP_HEALTH_GITHUB_REPO,
      disclosure: APP_HEALTH_GITHUB_DISCLOSURE,
      summary,
      markdown,
      githubUrl: urlResult.url,
      urlTooLong: urlResult.urlTooLong,
    })

    this.pruneExpired(generatedAt)
    while (this.activePreviews.size >= APP_HEALTH_LIMITS.maxActivePreviews) {
      const oldest = this.activePreviews.keys().next().value
      if (!oldest) break
      this.activePreviews.delete(oldest)
    }
    this.activePreviews.set(previewId, preview)
    return preview
  }

  /** 按已确认的冻结预览打开 GitHub Issue 草稿页（不自动提交）。 */
  async openDraft(rawInput: unknown): Promise<OpenFeedbackDraftResult> {
    const parsed = openFeedbackDraftInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      return {
        ok: false,
        opened: false,
        status: 'invalid_input',
        message: '预览校验参数无效，请重新生成预览后再试。',
        fallbackCopyAvailable: true,
      }
    }

    const preview = this.activePreviews.get(parsed.data.previewId)
    if (!preview) {
      return {
        ok: false,
        opened: false,
        status: 'not_found',
        message: '预览记录不存在或已失效，请重新预览后再打开草稿。',
        fallbackCopyAvailable: true,
      }
    }

    const nowMs = Math.floor(this.now())
    if (nowMs >= preview.expiresAt) {
      this.activePreviews.delete(preview.previewId)
      return {
        ok: false,
        opened: false,
        status: 'expired',
        message: '当前性能报告预览已过期，为确保发送内容准确，请重新生成预览。',
        fallbackCopyAvailable: true,
      }
    }

    if (preview.fingerprint !== parsed.data.fingerprint) {
      return {
        ok: false,
        opened: false,
        status: 'fingerprint_mismatch',
        message: '预览指纹不匹配，已阻止打开外链；请重新生成预览。',
        fallbackCopyAvailable: true,
      }
    }

    if (preview.urlTooLong || !preview.githubUrl || !isAllowedPerformanceIssueUrl(preview.githubUrl)) {
      return {
        ok: false,
        opened: false,
        status: 'url_too_long',
        message: '脱敏报告超出浏览器地址栏安全长度，请使用「复制脱敏报告」后手动粘贴到 GitHub Issue。',
        fallbackCopyAvailable: true,
      }
    }

    try {
      await this.openExternal(preview.githubUrl)
      return {
        ok: true,
        opened: true,
        status: 'opened_draft',
        message: '已在系统浏览器打开 GitHub Issue 草稿页（尚未提交，请在页面核对后手动提交）。',
        fallbackCopyAvailable: true,
      }
    } catch {
      return {
        ok: false,
        opened: false,
        status: 'open_failed',
        message: '无法在系统浏览器打开 GitHub 草稿页（可能处于离线状态或系统未关联浏览器），可先复制脱敏报告手动提交。',
        fallbackCopyAvailable: true,
      }
    }
  }

  clear(): void {
    this.activePreviews.clear()
  }

  private pruneExpired(nowMs: number): void {
    for (const [id, item] of this.activePreviews.entries()) {
      if (nowMs >= item.expiresAt) {
        this.activePreviews.delete(id)
      }
    }
  }
}
