import { ApiRequestError, ExchangeClient, HttpTransport, InfoClient, TransportError } from '@nktkas/hyperliquid'
import { formatPrice, formatSize } from '@nktkas/hyperliquid/utils'
import type { AbstractViemJsonRpcAccount } from '@nktkas/hyperliquid/signing'
import { isAddressEqual, keccak256, stringToHex, type Address, type WalletClient } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { hlTickSz, splitHlCoin } from './rest'
import type { HlOpenPosition } from './types'
import type { ExitTargets } from '../paper/math'

const transport = new HttpTransport()
const info = new InfoClient({ transport })
const agents = new Map<Address, ExchangeClient>()
const submissions = new Set<string>()
type PendingOrder = { oid: `0x${string}`; expiresAfter: number }
const pendingOrders = new Map<string, PendingOrder>()
const AGENT_NAME = 'CFX Trading'
const SLIPPAGE = 0.005
export const LIVE_REVIEW_MS = 30_000

const accountKey = (user: Address, coin: string) => `${user.toLowerCase()}:${coin}`

function readPending(key: string): PendingOrder | undefined {
  const inMemory = pendingOrders.get(key)
  if (inMemory) return inMemory
  try {
    const stored = sessionStorage.getItem(`cfx-hl-order:${key}`)
    if (!stored) return
    const { oid, expiresAfter } = JSON.parse(stored)
    if (typeof oid === 'string' && /^0x[a-f0-9]{32}$/.test(oid) && Number.isSafeInteger(expiresAfter)) {
      return { oid: oid as `0x${string}`, expiresAfter }
    }
  } catch {
    // The in-memory record also supports browsers with storage disabled.
  }
}

function writePending(key: string, pending?: PendingOrder) {
  if (pending) pendingOrders.set(key, pending)
  else pendingOrders.delete(key)
  try {
    const storageKey = `cfx-hl-order:${key}`
    if (pending) sessionStorage.setItem(storageKey, JSON.stringify(pending))
    else sessionStorage.removeItem(storageKey)
  } catch {
    // Storage may be unavailable even when trading is permitted.
  }
}

export const hasHlTradingSession = (user: Address) => agents.has(user.toLowerCase() as Address)

export class HlAccountNotActivatedError extends Error {
  constructor() {
    super('This wallet has no active HyperCore account on mainnet. Use the same wallet to deposit on Hyperliquid, then retry. HYPE held on HyperEVM is separate from your HyperCore trading balance.')
  }
}

export async function authorizeHlTrading(user: Address, wallet: WalletClient) {
  // Only a confirmed missing account should stop the wallet prompt.
  const account = await info.userRole({ user }).catch(() => null)
  if (account?.role === 'missing') throw new HlAccountNotActivatedError()

  const agent = privateKeyToAccount(generatePrivateKey())
  const assertWallet = async () => {
    const [active] = await wallet.getAddresses()
    if (!active || !isAddressEqual(active, user)) throw new Error('Your wallet changed. Reconnect and try again.')
  }
  const signer: AbstractViemJsonRpcAccount = {
    getAddresses: async () => [user],
    getChainId: () => wallet.getChainId(),
    async signTypedData(data) {
      await assertWallet()
      const signature = await wallet.signTypedData({ ...data, account: user })
      await assertWallet()
      return signature
    }
  }
  // The agent's key remains in memory and is discarded when the page is reloaded.
  try {
    await new ExchangeClient({ transport, wallet: signer }).approveAgent({ agentAddress: agent.address, agentName: AGENT_NAME })
  } catch (error) {
    if (!(error instanceof ApiRequestError) || !/^Must deposit before performing actions\b/i.test(error.message)) throw error

    const signerAddress = /\bUser:\s*(0x[\da-f]{40})\b/i.exec(error.message)?.[1]
    if (signerAddress && signerAddress.toLowerCase() !== user.toLowerCase()) {
      throw new Error('Hyperliquid recovered a different wallet from the signature. Switch your wallet to Arbitrum One, reconnect it, and retry.', { cause: error })
    }
    throw new Error('Hyperliquid rejected this wallet’s approval. Check the connected address and its account on Hyperliquid mainnet, then retry.', { cause: error })
  }
  agents.set(user.toLowerCase() as Address, new ExchangeClient({ transport, wallet: agent }))
}

export async function fetchHlTradingAccount(user: Address, coin: string) {
  const { dex } = splitHlCoin(coin)
  const [state, asset] = await Promise.all([
    info.clearinghouseState({ user, dex }),
    info.activeAssetData({ user, coin })
  ])
  const position = state.assetPositions.find(({ position }) => builderCoin(position.coin, dex) === coin)?.position
  return { position: position && Number(position.szi) !== 0 ? position : null, asset }
}

export interface HlOrderPreview {
  user: Address
  coin: string
  asset: number
  buy: boolean
  size: string
  limit: string
  reduceOnly: boolean
  positionSize: string | null
  positionEntry: string | null
  leverage: { value: number; type: 'cross' | 'isolated' }
  expiresAfter: number
}

export function hlIocLimit(touch: number, buy: boolean, szDecimals: number, slippage = SLIPPAGE): string {
  if (!Number.isFinite(touch) || touch <= 0) throw new Error('Hyperliquid has no executable quote.')
  const boundary = touch * (buy ? 1 + slippage : 1 - slippage)
  const tick = hlTickSz(szDecimals, boundary)
  const ticks = buy ? Math.floor(boundary / tick) : Math.ceil(boundary / tick)
  const price = formatPrice((ticks * tick).toFixed(6 - szDecimals), szDecimals)
  if (buy ? Number(price) < touch : Number(price) > touch) throw new Error('Hyperliquid has no executable quote within the price limit.')
  return price
}

function builderCoin(coin: string, dex: string): string {
  return dex && !coin.includes(':') ? `${dex}:${coin}` : coin
}

async function hlOrderMarket(coin: string) {
  const { dex } = splitHlCoin(coin)
  const [meta, dexes] = await Promise.all([
    info.meta({ dex }),
    dex ? info.perpDexs() : []
  ])
  const index = meta.universe.findIndex(({ name }) => builderCoin(name, dex) === coin)
  const market = meta.universe[index]
  const dexIndex = dex ? dexes.findIndex((item) => item?.name === dex) : 0
  if (!market || market.isDelisted || (dex && dexIndex < 1)) throw new Error('This Hyperliquid perpetual is unavailable.')
  return { asset: dex ? 100_000 + dexIndex * 10_000 + index : index, szDecimals: market.szDecimals }
}

export async function reviewHlOrder(user: Address, coin: string, request: { buy: boolean; notional: number } | { close: true; expected?: ExitPosition }): Promise<HlOrderPreview> {
  const [market, account, book] = await Promise.all([
    hlOrderMarket(coin), fetchHlTradingAccount(user, coin), info.l2Book({ coin })
  ])
  const reduceOnly = 'close' in request
  const positionSize = account.position?.szi ?? null
  if (reduceOnly && !positionSize) throw new Error('Your Hyperliquid position is already closed.')
  if (reduceOnly && request.expected) {
    const { side, size, entry } = request.expected
    if (Number(positionSize) !== (side === 'up' ? size : -size) || Number(account.position?.entryPx) !== entry) {
      throw new Error('Your Hyperliquid position changed. Review the close again.')
    }
  }
  if (!reduceOnly && positionSize) throw new Error('Close your existing position before opening another.')
  if (!book || book.coin !== coin || Date.now() - book.time > 15_000) throw new Error('Waiting for a current Hyperliquid order book.')

  const buy = reduceOnly ? Number(positionSize) < 0 : request.buy
  const touch = Number(book.levels[buy ? 1 : 0][0]?.px)
  const limit = hlIocLimit(touch, buy, market.szDecimals)
  const quantity = reduceOnly ? positionSize!.replace(/^-/, '') : request.notional / Math.max(touch, Number(limit))
  if (!Number.isFinite(Number(quantity)) || Number(quantity) <= 0) throw new Error('Enter a valid order notional.')
  const size = formatSize(quantity, market.szDecimals)
  if (!reduceOnly && Number(size) > Number(account.asset.maxTradeSzs[buy ? 0 : 1])) {
    throw new Error('This order exceeds your available trading size on Hyperliquid.')
  }
  const { value, type } = account.asset.leverage
  return { user, coin, asset: market.asset, buy, size, limit, reduceOnly, positionSize, positionEntry: account.position?.entryPx ?? null, leverage: { value, type }, expiresAfter: Date.now() + LIVE_REVIEW_MS }
}

const triggerKinds = ['stopLoss', 'takeProfit'] as const
type TriggerKind = (typeof triggerKinds)[number]
type ExitPosition = Pick<HlOpenPosition, 'coin' | 'side' | 'size' | 'entry'>

function triggerId(user: Address, coin: string, side: ExitPosition['side'], kind: TriggerKind): `0x${string}` {
  const hash = keccak256(stringToHex(JSON.stringify(['CFX position TP/SL', user.toLowerCase(), coin, side, kind])))
  return `0x${hash.slice(2, 34)}`
}

function myTrigger(orders: Awaited<ReturnType<typeof info.frontendOpenOrders>>, user: Address, coin: string, side: ExitPosition['side'], kind: TriggerKind) {
  const id = triggerId(user, coin, side, kind)
  const { dex } = splitHlCoin(coin)
  const type = kind === 'stopLoss' ? 'Stop Market' : 'Take Profit Market'
  return orders.find((order) => order.cloid?.toLowerCase() === id && builderCoin(order.coin, dex) === coin &&
    order.isTrigger && order.isPositionTpsl && order.reduceOnly && order.side === (side === 'up' ? 'A' : 'B') && order.orderType === type)
}

export async function fetchHlExitTargets(user: Address, positions: readonly Pick<ExitPosition, 'coin' | 'side'>[]): Promise<Record<string, ExitTargets>> {
  const byDex = Map.groupBy(positions, ({ coin }) => splitHlCoin(coin).dex)
  const entries = await Promise.all(Array.from(byDex, async ([dex, rows]) => {
    const orders = await info.frontendOpenOrders({ user, dex })
    return rows.map(({ coin, side }) => [coin, {
      stopLoss: Number(myTrigger(orders, user, coin, side, 'stopLoss')?.triggerPx) || null,
      takeProfit: Number(myTrigger(orders, user, coin, side, 'takeProfit')?.triggerPx) || null,
    }] as const)
  }))
  return Object.fromEntries(entries.flat())
}

export async function saveHlExitTargets(user: Address, position: ExitPosition, targets: ExitTargets, isCurrentWallet: () => Promise<boolean>) {
  const { coin, side } = position
  const key = accountKey(user, coin)
  const exchange = agents.get(user.toLowerCase() as Address)
  if (!exchange) throw new Error('Authorize live trading for this wallet first.')
  if (submissions.has(key) || readPending(key)) throw new Error('Check the previous order before changing exits.')
  submissions.add(key)
  try {
    const { dex } = splitHlCoin(coin)
    const [{ asset, szDecimals }, account, orders] = await Promise.all([
      hlOrderMarket(coin), fetchHlTradingAccount(user, coin), info.frontendOpenOrders({ user, dex }),
    ])
    const signedSize = side === 'up' ? position.size : -position.size
    if (!account.position || Number(account.position.szi) !== signedSize || Number(account.position.entryPx) !== position.entry) {
      throw new Error('Your Hyperliquid position changed. Review its exit targets again.')
    }
    const mark = Number(account.position.positionValue) / position.size
    const buy = side === 'down'
    const changes = triggerKinds.map((kind) => {
      const existing = myTrigger(orders, user, coin, side, kind)
      const value = targets[kind]
      if (value === null) return { existing, order: null }
      if (!(Number.isFinite(value) && value > 0 && Number.isFinite(mark) && mark > 0)) throw new Error('Enter a valid trigger price.')
      const triggerPx = formatPrice(value, szDecimals)
      const stop = kind === 'stopLoss'
      const above = stop ? buy : !buy
      if (above ? Number(triggerPx) <= mark : Number(triggerPx) >= mark) {
        throw new Error(`${stop ? 'Stop loss' : 'Take profit'} must be ${above ? 'above' : 'below'} the current mark price.`)
      }
      return { existing, order: {
        a: asset, b: buy, p: hlIocLimit(Number(triggerPx), buy, szDecimals, 0.1), s: '0', r: true,
        t: { trigger: { isMarket: true, triggerPx, tpsl: stop ? 'sl' as const : 'tp' as const } },
        c: triggerId(user, coin, side, kind),
      } }
    })
    const added = changes.flatMap(({ existing, order }) => !existing && order ? [order] : [])
    const expiresAfter = Date.now() + LIVE_REVIEW_MS
    const checkWallet = async () => {
      if (!(await isCurrentWallet())) throw new Error('Your wallet changed. Review the exit targets again.')
    }
    if (added.length) {
      await checkWallet()
      const response = await exchange.order({ orders: added, grouping: 'positionTpsl' }, { expiresAfter })
      const statuses = response.response.data.statuses
      if (statuses.length !== added.length || statuses.some((status) => status !== 'waitingForTrigger' && !(typeof status === 'object' && 'resting' in status))) {
        throw new Error('Hyperliquid did not confirm all exit targets. Reopen the exit strategy to check which were saved.')
      }
    }
    for (const { existing, order } of changes) {
      if (!existing) continue
      if (order && Number(existing.triggerPx) === Number(order.t.trigger.triggerPx)) continue
      await checkWallet()
      if (order) await exchange.modify({ oid: existing.oid, order }, { expiresAfter })
      else await exchange.cancel({ cancels: [{ a: asset, o: existing.oid }] }, { expiresAfter })
    }
  } finally {
    submissions.delete(key)
  }
}

export async function checkHlOrder(user: Address, coin: string): Promise<string | null> {
  const key = accountKey(user, coin)
  const pending = readPending(key)
  if (!pending) return null
  if (submissions.has(key)) throw new Error('Hyperliquid is still processing this order.')
  const result = await info.orderStatus({ user, oid: pending.oid })
  if (result.status === 'unknownOid') {
    if (Date.now() <= pending.expiresAfter + 15_000) throw new Error('Waiting for Hyperliquid to confirm the order. Check its status again shortly.')
    writePending(key)
    return 'Hyperliquid could not find the expired order.'
  }
  const { status, order } = result.order
  if (status === 'open' || status === 'triggered') throw new Error('Hyperliquid is still processing this order.')
  writePending(key)
  return `Hyperliquid order #${order.oid} · ${status}`
}

export function hasPendingHlOrder(user: Address, coin: string) {
  return Boolean(readPending(accountKey(user, coin)))
}

export async function submitHlOrder(preview: HlOrderPreview, isCurrentWallet: () => Promise<boolean>) {
  const { user, coin, asset, buy, size, limit, reduceOnly, positionSize, positionEntry, leverage, expiresAfter } = preview
  const exchange = agents.get(user.toLowerCase() as Address)
  if (!exchange) throw new Error('Authorize live trading for this wallet first.')
  const key = accountKey(user, coin)
  if (submissions.has(key) || readPending(key)) throw new Error('Check the previous order before submitting another.')
  submissions.add(key)
  try {
    const { position, asset: current } = await fetchHlTradingAccount(user, coin)
    if ((position?.szi ?? null) !== positionSize || (position?.entryPx ?? null) !== positionEntry) throw new Error('Your position changed. Review a new order.')
    if (!reduceOnly && (current.leverage.value !== leverage.value || current.leverage.type !== leverage.type)) {
      throw new Error('Your leverage or margin mode changed. Review a new order.')
    }
    if (!(await isCurrentWallet())) throw new Error('Your wallet changed. Review a new order.')
    if (Date.now() >= expiresAfter) throw new Error('The price review expired. Review a new order.')
    const oid = `0x${crypto.randomUUID().replace(/-/g, '')}` as const
    writePending(key, { oid, expiresAfter })
    try {
      const result = await exchange.order({
        orders: [{ a: asset, b: buy, p: limit, s: size, r: reduceOnly, t: { limit: { tif: 'Ioc' } }, c: oid }],
        grouping: 'na'
      }, { expiresAfter })
      const status = result?.response?.data?.statuses?.[0]
      if (status && typeof status === 'object' && 'filled' in status) {
        writePending(key)
        return status.filled
      }
    } catch (error) {
      if (!(error instanceof TransportError)) {
        writePending(key)
        throw error
      }
    }
    throw new Error('Hyperliquid did not confirm the fill. Check the order status before submitting another.')
  } finally {
    submissions.delete(key)
  }
}
