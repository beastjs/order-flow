import { useAvailableBalance } from './usePaperAccount'

export interface TradingBalance {
  label: string
  balance: number | null
  currency: 'USD' | 'USDT'
}

export function useTradingBalance(selected?: TradingBalance): TradingBalance {
  const paper = useAvailableBalance()
  return selected ?? { label: paper.mode === 'cloud' ? 'Paper' : 'Practice', balance: paper.balance, currency: 'USD' }
}

export function formatTradingBalance({ balance, currency }: TradingBalance, compact = false): string {
  if (balance === null) return '—'
  const number = balance.toLocaleString('en-US', compact
    ? { notation: 'compact', maximumFractionDigits: balance >= 1000 ? 1 : 2 }
    : { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return currency === 'USD' ? `$${number}` : `${number} USDT`
}
