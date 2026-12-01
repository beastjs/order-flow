import { useEffect, useState } from 'octane'
import type { FunctionReturnType } from 'convex/server'
import { api } from '@@/convex/_generated/api'
import { convex } from '@/lib/convex/client'

type LeverageLimits = FunctionReturnType<typeof api.okxConnections.leverageLimits>

export function useOkxLeverageLimits(instId: string, connectionRevision?: string) {
  const [refresh, setRefresh] = useState(0)
  const [snapshot, setSnapshot] = useState<{ key: string; limits: LeverageLimits | null } | null>(null)
  const key = connectionRevision && JSON.stringify([connectionRevision, instId, refresh])

  useEffect(() => {
    if (!key || !connectionRevision || !convex) return
    let active = true
    void convex.action(api.okxConnections.leverageLimits, { instId, connectionRevision }).then(
      (limits) => { if (active) setSnapshot({ key, limits }) },
      () => { if (active) setSnapshot({ key, limits: null }) },
    )
    return () => { active = false }
  }, [key, instId, connectionRevision])

  return {
    limits: snapshot && snapshot.key === key ? snapshot.limits : undefined,
    refreshLimits: () => setRefresh((version) => version + 1),
  }
}
