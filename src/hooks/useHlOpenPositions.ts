import { useEffect, useState } from 'octane'
import { hl, type HlOpenPosition } from '@/lib/hyperliquid'
import type { WalletContextValue } from '@/wallet/types'
import { useHlStatus } from './useHyperliquid'

export function useHlOpenPositions(wallet: Pick<WalletContextValue, 'isConnected' | 'accountType' | 'address'>) {
  const address = wallet.isConnected && wallet.accountType === 'json-rpc' ? wallet.address?.toLowerCase() : undefined
  const status = useHlStatus()
  const [snapshot, setSnapshot] = useState<{ address: string; rows: HlOpenPosition[] } | null>(null)

  useEffect(() => {
    if (!address) return
    return hl.openPositions(address, (rows) => setSnapshot({ address, rows }))
  }, [address])

  const current = snapshot?.address === address ? snapshot : null
  return {
    rows: current?.rows ?? [],
    loading: Boolean(address && !current),
    reconnecting: Boolean(address && current && status !== 'open'),
  }
}
