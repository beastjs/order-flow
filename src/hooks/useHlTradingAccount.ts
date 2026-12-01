import { useEffect, useState } from 'octane'
import type { Address } from 'viem'
import { fetchHlTradingAccount } from '@/lib/hyperliquid/trading'

type Account = Awaited<ReturnType<typeof fetchHlTradingAccount>>

export function useHlTradingAccount(user: Address | undefined, coin: string | undefined) {
  const [refresh, setRefresh] = useState(0)
  const [snapshot, setSnapshot] = useState<{ user: Address; coin: string; account: Account | null } | null>(null)

  useEffect(() => {
    if (!user || !coin) return
    let active = true
    let reading = false
    const read = async () => {
      if (reading) return
      reading = true
      try {
        const account = await fetchHlTradingAccount(user, coin)
        if (active) setSnapshot({ user, coin, account })
      } catch {
        if (active) setSnapshot({ user, coin, account: null })
      } finally {
        reading = false
      }
    }
    void read()
    const timer = setInterval(() => void read(), 10_000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [user, coin, refresh])

  const current = snapshot?.user === user && snapshot?.coin === coin ? snapshot : null
  return {
    account: current?.account ?? null,
    readError: current?.account === null,
    refreshAccount: () => setRefresh((version) => version + 1),
  }
}
