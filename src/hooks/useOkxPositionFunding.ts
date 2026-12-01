import { useEffect, useState } from 'octane'
import type { FunctionReturnType } from 'convex/server'
import { api } from '@@/convex/_generated/api'
import { convex } from '@/lib/convex/client'
import type { PaperSide } from '@/lib/paper/math'

type FundingRows = FunctionReturnType<typeof api.okxConnections.positionFunding>

export function useOkxPositionFunding(connectionRevision: string | undefined, positionsKey: string) {
  const [snapshot, setSnapshot] = useState<{ revision: string; positionsKey: string; rows: FundingRows } | null>(null)
  useEffect(() => {
    if (!connectionRevision || !convex) return
    const client = convex
    let active = true
    let pending = false
    const read = async () => {
      if (pending) return
      pending = true
      try {
        const rows = await client.action(api.okxConnections.positionFunding, { connectionRevision })
        if (active) setSnapshot({ revision: connectionRevision, positionsKey, rows })
      } catch {
        if (active) setSnapshot(null)
      } finally {
        pending = false
      }
    }
    void read()
    const timer = setInterval(() => void read(), 30_000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [connectionRevision, positionsKey])

  const rows = snapshot?.revision === connectionRevision && snapshot?.positionsKey === positionsKey ? snapshot.rows : undefined
  return (position: { instId: string; side: PaperSide; contractsSz: string }) => rows?.find((row) =>
    row.instId === position.instId && row.side === position.side && row.contracts === Number(position.contractsSz),
  )?.funding
}
