import { AsyncLocalStorage } from 'node:async_hooks'

export interface RequestMeter {
  limit: number
  calls: number
  blocked: boolean
  usage: { promptTokens: number; completionTokens: number }
}

/** 一次评测可能跨多次工具续写、重试和裁判请求。用异步作用域共享预算，
 * 只在真正调用 fetch 之前扣次，避免估算值冒充账单或影响同时进行的普通聊天。 */
export const requestMeter = new AsyncLocalStorage<RequestMeter>()

export function countModelRequest(): void {
  const meter = requestMeter.getStore()
  if (!meter) return
  if (meter.calls >= meter.limit) {
    meter.blocked = true
    throw new Error('模型请求已达到本次调用上限')
  }
  meter.calls++
}
