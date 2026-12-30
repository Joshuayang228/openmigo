import { ipcMain, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { resolveWhitelistedIpcCategory } from '../../../src/shared/app-health'

type IpcSender = Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>
const trustedWindows = new WeakMap<WebContents, { window: BrowserWindow; url: string }>()
let ipcTimingObserver: ((channel: string, durationMs: number) => void) | null = null

/** 注入白名单 IPC 耗时观察者；非白名单频道与流式推送频道零打点、零额外分配。 */
export function setIpcTimingObserver(observer: ((channel: string, durationMs: number) => void) | null): void {
  ipcTimingObserver = observer
}

function documentUrl(value: string): string {
  const url = new URL(value)
  url.hash = ''
  // 背景：Windows 下 Node pathToFileURL 会保留原始盘符大小写（如 file:///d:/），而 Chromium 主框架加载后会规范化为大写盘符（file:///D:/），导致生产包误判 IPC 来源。
  // 设计意图：仅对 file: 协议首段盘符做大写规范化，放弃对整条 URL 忽略大小写，确保其余路径段与 http/https 校验保持严格一致。
  // 关键约束：不得放宽 pathname 匹配、hash 外查询参数或主框架校验；仅匹配 ^/([a-z]):/ 单盘符前缀。
  if (url.protocol === 'file:') {
    url.pathname = url.pathname.replace(/^\/([a-z]):\//, (_match, drive: string) => `/${drive.toUpperCase()}:/`)
  }
  return url.href
}

/** 主进程在导航前绑定窗口与应用文档，开发和打包使用各自的实际入口。 */
export function registerTrustedIpcWindow(window: BrowserWindow, url: string): void {
  trustedWindows.set(window.webContents, { window, url: documentUrl(url) })
}

/** 供权限拦截复用：确认请求来自已登记聊天主窗口的当前受信任顶层文档。 */
export function isTrustedMainWindowDocument(sender: WebContents | null | undefined, url: string): boolean {
  if (!sender || sender.isDestroyed()) return false
  const trusted = trustedWindows.get(sender)
  if (!trusted || trusted.window.isDestroyed()) return false
  try {
    return documentUrl(url) === trusted.url
  } catch {
    return false
  }
}

/** 特权请求必须由已登记窗口的当前应用主文档发出。缺字段、子框架和离页文档一律拒绝。 */
export function isTrustedIpcSender(event: IpcSender | null | undefined): boolean {
  if (!event?.sender || event.sender.isDestroyed()) return false
  const trusted = trustedWindows.get(event.sender)
  const frame = event.senderFrame
  if (!trusted || trusted.window.isDestroyed() || !frame || frame.detached || frame !== event.sender.mainFrame) return false
  try {
    return documentUrl(frame.url) === trusted.url
  } catch {
    return false
  }
}

export function registerSecureIpcHandler(
  channel: string,
  listener: (event: IpcMainInvokeEvent, ...args: any[]) => unknown,
): void {
  const trackable = resolveWhitelistedIpcCategory(channel) !== null
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrustedIpcSender(event)) throw new Error('无效的请求来源。')
    const observer = trackable ? ipcTimingObserver : null
    if (!observer) return listener(event, ...args)
    const start = performance.now()
    try {
      const result = listener(event, ...args)
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        return Promise.resolve(result).finally(() => {
          observer(channel, performance.now() - start)
        })
      }
      observer(channel, performance.now() - start)
      return result
    } catch (error) {
      observer(channel, performance.now() - start)
      throw error
    }
  })
}

/** 动态回复和普通 invoke 使用同一来源检查，非法消息不会消耗合法请求的监听器。 */
export function listenForSecureIpcResponse(
  channel: string,
  sender: WebContents,
  listener: (event: IpcMainEvent, ...args: any[]) => void,
): () => void {
  const originalFrame = sender.mainFrame
  const onResponse = (event: IpcMainEvent, ...args: any[]) => {
    if (event.sender === sender && event.senderFrame === originalFrame && isTrustedIpcSender(event)) listener(event, ...args)
  }
  ipcMain.on(channel, onResponse)
  return () => { ipcMain.removeListener(channel, onResponse) }
}

/** 请求在发起文档关闭、进程退出或跨文档导航时取消，同页导航保留。 */
export function watchIpcDocument(sender: WebContents, cancel: () => void): () => void {
  const navigate = (_event: unknown, _url: string, inPlace: boolean, isMainFrame: boolean) => {
    if (isMainFrame && !inPlace) cancel()
  }
  sender.on('destroyed', cancel)
  sender.on('render-process-gone', cancel)
  sender.on('did-start-navigation', navigate)
  return () => {
    sender.removeListener('destroyed', cancel)
    sender.removeListener('render-process-gone', cancel)
    sender.removeListener('did-start-navigation', navigate)
  }
}
