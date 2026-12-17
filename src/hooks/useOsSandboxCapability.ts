import { useEffect, useState } from 'react'
import type { OsSandboxCapability } from '../shared/types'

let cachedCapability: OsSandboxCapability | null = null

export function useOsSandboxCapability(): OsSandboxCapability | null {
  const [capability, setCapability] = useState<OsSandboxCapability | null>(cachedCapability)

  useEffect(() => {
    if (cachedCapability) return
    const api = window.electronAPI?.settings?.getRuntimeSummary
    if (!api) return
    let cancelled = false
    void api().then((summary) => {
      if (!summary?.osSandbox) return
      cachedCapability = summary.osSandbox
      if (!cancelled) setCapability(summary.osSandbox)
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [])

  return capability
}
