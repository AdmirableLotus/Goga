import fs from 'fs'
import { randomUUID } from 'crypto'
import type { AlpacaKeys, MarketData } from './marketData'
import { instrument } from './marketData'
import { carriesPlatformSignal, platformSignalRefusal } from '../aitrader/provenance'
import { finalRiskRefusals, type FinalRiskState } from '../risk/orders'
import { limitSources, readStateResult, riskStateStore, tradingDay } from '../broker/risk'
import { buildSymbolExposure } from '../risk/exposure'
import {
  attachOrderId, describeReconcile, markReservationAmbiguous, newReservation,
  readReservations, releaseReservation, reserveBeforeSend,
} from '../risk/reservations'
import { ensureReconciled, performReconcile } from '../risk/reconcileGate'
import { AlpacaClient } from '../broker/client'
import { AMBIGUOUS_SETTLE_MS, classifyError, classifyResponse } from '../risk/ambiguity'
import { captureInstant } from '../risk/clock'
import { orderQuantityString, validateNotional, validateQuantity } from '../risk/quantities'
import { noteSubmission, recentSubmissions } from '../risk/recentSubmissions'
import { withSubmissionLock } from '../risk/submissionQueue'
import { writeAtomic, type RiskSnapshot } from '../risk/state'
import { pendingIntentNotionalFor, liveIntents } from '../risk/intents'
import { TradingJournal } from './journal'

/**
 * Practice trading with fake money. Stocks and crypto go to the user's Alpaca *paper*
 * account (the address is fixed here; Goga has no way to reach a live account). Forex goes
 * to a ledger on this PC, priced with the daily ECB rates. Every order passes the user's
 * risk rules first, and every trade is written to a journal with the reason for it.
 */

// Paper only, on purpose: there is no setting that points this at real money.
export const ALPACA_PAPER = 'https://paper-api.alpaca.markets/v2'
const FX_START_CASH = 100_000

export interface RiskLimits {
  /** Largest new position, as a percent of account value. */
  maxPositionPct: number
  /** Opening trades must say where the stop is. */
  requireStop: boolean
  /** No new positions after the account is down this percent today. */
  dailyLossPct: number
}

export interface OrderRequest {
  symbol: string
  side: 'buy' | 'sell'
  qty?: number
  notional?: number
  type?: 'market' | 'limit'
  limitPrice?: number
  stopPrice?: number
  takeProfit?: number
  reason: string
}

export interface RiskInput { equity: number; dayPnlPct: number; orderValue: number; opening: boolean; price: number; side: 'buy' | 'sell'; stopPrice?: number; takeProfit?: number; reason: string }

/** Every rule an order breaks, in plain words. Empty means it may go ahead. */
export function riskProblems(o: RiskInput, limits: RiskLimits): string[] {
  const problems: string[] = []
  if (!o.reason || o.reason.trim().length < 10) problems.push('say why you are taking this trade (the journal keeps it)')
  if (!o.opening) return problems
  if (o.side === 'sell') problems.push('only buying to open is allowed in practice; sell only what is held')
  if (!(o.orderValue > 0)) problems.push('give a quantity or a dollar amount')
  const maxValue = o.equity * limits.maxPositionPct / 100
  if (o.orderValue > maxValue) problems.push(`this is $${o.orderValue.toFixed(0)}, over the ${limits.maxPositionPct}% limit per position ($${maxValue.toFixed(0)})`)
  if (o.dayPnlPct <= -limits.dailyLossPct) problems.push(`the account is down ${Math.abs(o.dayPnlPct).toFixed(1)}% today, past the ${limits.dailyLossPct}% daily loss limit: no new positions until tomorrow`)
  if (limits.requireStop && !o.stopPrice) problems.push('set a stop price (where you are proven wrong) — a stop 2×ATR below entry is a common start')
  if (o.stopPrice && o.stopPrice >= o.price) problems.push(`the stop (${o.stopPrice}) must be below the price (${o.price}) for a buy`)
  if (o.takeProfit && o.takeProfit <= o.price) problems.push(`the target (${o.takeProfit}) must be above the price (${o.price})`)
  return problems
}

/** Reward to risk, when both a stop and a target are set. */
export function rewardToRisk(price: number, stop?: number, target?: number): number | undefined {
  if (!stop || !target || stop >= price) return undefined
  return (target - price) / (price - stop)
}

export interface JournalEntry { time: string; symbol: string; side: string; qty: number; price: number; stop?: number; target?: number; reason: string; orderId?: string; status: string }
export interface Position { symbol: string; qty: number; avgPrice: number; price: number; pnl: number; pnlPct: number; stop?: number }
export interface AccountView { name: string; equity: number; cash: number; dayPnlPct: number; positions: Position[]; openOrders: string[]; warnings?: string[] }
type RawOrder = Record<string, string>

/** One open order in plain words, e.g. "sell 10 AAPL, stop at 140". */
export function describeOrder(o: RawOrder): string {
  const how = o.type === 'stop' ? `stop at ${o.stop_price}`
    : o.type === 'stop_limit' ? `stop at ${o.stop_price} (limit ${o.limit_price})`
    : o.type === 'limit' ? `limit ${o.limit_price}`
    : o.type === 'trailing_stop' ? `trailing stop${o.trail_percent ? ` ${o.trail_percent}%` : ''}`
    : String(o.type)
  return `${o.id}: ${o.side} ${o.qty ?? `$${o.notional}`} ${o.symbol}, ${how} (${o.status})`
}

/**
 * Stop orders that don't fit what is held: several stops on one holding (usually leftovers
 * from earlier sessions), stops covering more than is owned, or stops so far away they
 * barely protect anything. Goga says so instead of planning more trades on top.
 */
export function orderWarnings(positions: { symbol: string; qty: number; price: number }[], orders: RawOrder[]): string[] {
  const warnings: string[] = []
  const stops = orders.filter(o => o.side === 'sell' && /stop/.test(String(o.type)) && o.stop_price)
  for (const symbol of [...new Set(stops.map(o => o.symbol))]) {
    const mine = stops.filter(o => o.symbol === symbol)
    const covered = mine.reduce((s, o) => s + Number(o.qty || 0), 0)
    const held = positions.find(p => p.symbol.replace('/', '') === symbol.replace('/', ''))
    const highest = Math.max(...mine.map(o => Number(o.stop_price)))
    if (!held) { warnings.push(`${mine.length} stop order(s) on ${symbol}, but no ${symbol} is held — they look left over and could be cancelled.`); continue }
    if (mine.length > 1) warnings.push(`${mine.length} separate stop orders on ${symbol} cover ${covered} of ${held.qty} shares. One stop for the whole position is usually enough; the others look left over from earlier.`)
    if (covered > held.qty) warnings.push(`The ${symbol} stops would sell ${covered}, more than the ${held.qty} held.`)
    if (held.price > 0 && highest < held.price * 0.8) warnings.push(`The highest ${symbol} stop (${highest}) is ${Math.round((1 - highest / held.price) * 100)}% below the price (${held.price}), so it barely protects the position.`)
  }
  return warnings
}

interface FxLedger { cash: number; startOfDay: { date: string; equity: number }; positions: Record<string, { units: number; avgPrice: number; stop?: number; target?: number }> }

const today = () => new Date().toISOString().slice(0, 10)

/** The persisted state as the final check needs it. */
function toFinalState(s: RiskSnapshot): FinalRiskState {
  return {
    halted: s.halted, haltReason: s.haltReason, liveEnabled: s.liveEnabled,
    lossHaltDay: s.lossHaltDay, dayLoss: s.dayLoss,
  }
}

export class PaperTrading {
  constructor(
    private deps: {
      keys: () => AlpacaKeys | null
      data: MarketData
      limits: () => RiskLimits
      journalFile: string
      fxFile: string
      http?: typeof fetch
    },
  ) {}

  /** The most recent archive path, when a write had to move older originals aside. */
  lastArchive: string | null = null

  private journalStore: TradingJournal | null = null

  /** The stock/crypto paper account and the forex ledger, with what is held. */
  async accounts(): Promise<AccountView[]> {
    const views: AccountView[] = []
    if (this.deps.keys()) views.push(await this.alpacaAccount())
    views.push(await this.fxAccount())
    return views
  }

  async order(req: OrderRequest): Promise<string> {
    // Same rule as the broker door: a signal read from AI-Trader can never be the reason for an
    // order. The auto-trader's own reasons never carry it; this refuses it if anything ever does.
    const fromPlatform = carriesPlatformSignal(req.reason)
    if (fromPlatform) throw new Error(`Order not placed — ${platformSignalRefusal(fromPlatform, 'paperTrading.order')}`)
    const inst = instrument(req.symbol)
    // One submission at a time, shared with the broker and venue paths, so two orders raised in
    // the same tick cannot both pass an exposure check made before either was sent.
    return withSubmissionLock(async () =>
      inst.market === 'forex' ? this.fxOrder(inst.symbol, req) : this.alpacaOrder(inst.symbol, inst.market === 'crypto', req),
    )
  }

  /**
   * The last check before this path sends anything, sharing `finalRiskRefusals` with the broker.
   *
   * `riskProblems` above checks the trade's own shape (stop present, size sane). This checks the
   * account as it is NOW against the same limits every other path uses: the kill switch, both
   * per-position caps, the per-order cap, position slots, open orders and the daily loss limit.
   * It also refuses when the risk state could not be read, rather than trading on a default.
   */
  private submissionRefusals(input: {
    symbol: string; side: 'buy' | 'sell'; notional: number
    equity: number; dayPnlPct: number
    positions: { symbol: string; value: number }[]
    openOrderNotional: number
    buyingPower?: number
    price?: number
    /** The share quantity, validated as a signed whole-share number by the gate. */
    qty?: number | null
    /** True for stocks and ETFs: whole shares only. */
    integerShares?: boolean
    exposure?: ReturnType<typeof buildSymbolExposure>
    reservations?: ReturnType<typeof readReservations>
  }): string[] {
    const read = readStateResult()
    const l = limitSources()
    const reservations = input.reservations ?? readReservations(riskStateStore(), 'paper')
    const intents = liveIntents().filter(i => !i.spent)
    const submitted = recentSubmissions()
    const exposure = input.exposure ?? buildSymbolExposure({
      symbol: input.symbol, positions: input.positions, orders: undefined,
      intents, submitted, reservations,
    })
    return finalRiskRefusals({
      mode: 'paper', symbol: input.symbol, side: input.side, notional: input.notional,
      equity: input.equity, dayPnlPct: input.dayPnlPct,
      positions: input.positions.map(p => ({ symbol: p.symbol, value: p.value })),
      openOrderNotional: input.openOrderNotional,
      pendingIntentNotional: exposure.pendingBuys + exposure.pendingSells,
      buyingPower: input.buyingPower, price: input.price,
      limits: l.merged, positionCaps: l.positionCaps, orderCaps: l.orderCaps,
      state: read.ok ? toFinalState(read.state) : null,
      stateProblem: read.ok ? null : read.problem,
      today: tradingDay(), snapshotAsOf: captureInstant(),
      qty: input.qty ?? null, integerShares: input.integerShares ?? true,
      exposure,
      intents, submitted, reservations,
    })
  }

  async cancel(orderId: string): Promise<string> {
    if (!/^[\w-]{8,64}$/.test(orderId)) throw new Error('not an order id')
    // The start of an id is enough, as long as exactly one open order begins with it.
    const open = await this.alpaca('/orders?status=open&limit=100') as RawOrder[]
    const matches = open.filter(o => o.id === orderId || o.id.startsWith(orderId))
    if (matches.length === 0) throw new Error(`no open order starts with ${orderId}`)
    if (matches.length > 1) throw new Error(`${matches.length} open orders start with ${orderId}; give more of the id`)
    await this.alpaca(`/orders/${matches[0].id}`, 'DELETE')
    return `Cancelled order ${describeOrder(matches[0])}`
  }

  /** Whether the US stock market is open now (crypto never closes). */
  async stockMarketOpen(): Promise<boolean> {
    return Boolean((await this.alpaca('/clock')).is_open)
  }

  /** Sell all of a paper position: its stop and target orders are cancelled first so they can't sell twice. */
  async closePosition(symbol: string, reason: string): Promise<string> {
    const inst = instrument(symbol)
    if (inst.market === 'forex') return this.fxClose(inst.symbol, reason)
    // The real broker close (DELETE /positions below) follows the shared safety controls: it does
    // NOT bypass the kill switch, and it refuses when the risk state cannot be read. It is exempt
    // only from the GROWTH caps — a close reduces exposure — never from the halt.
    const guard = readStateResult()
    if (!guard.ok) throw new Error(`Position not closed — Goga's risk state could not be read (${guard.problem}); clear the problem first.`)
    if (guard.state.halted) throw new Error(`Position not closed — the kill switch is on (${guard.state.haltReason ?? 'engaged'}). Clear the kill switch first.`)
    const sym = inst.symbol
    const bare = sym.replace('/', '')
    const held = (await this.alpaca('/positions') as { symbol: string; qty: string; current_price: string }[])
      .find(p => p.symbol.replace('/', '') === bare)
    if (!held) throw new Error(`no ${sym} position is held`)
    const open = await this.alpaca('/orders?status=open&limit=100&nested=false') as { id: string; symbol: string }[]
    const mine = open.filter(o => o.symbol.replace('/', '') === bare)
    for (const o of mine) await this.alpaca(`/orders/${o.id}`, 'DELETE')
    // Cancels settle a moment later; until then the shares are still reserved by them.
    if (mine.length) await new Promise(r => setTimeout(r, 1500))
    const placed = await this.alpaca(`/positions/${encodeURIComponent(bare)}`, 'DELETE')
    this.writeJournal({ time: new Date().toISOString(), symbol: sym, side: 'sell', qty: Number(held.qty), price: Number(held.current_price), reason, orderId: placed.id, status: placed.status ?? 'submitted' })
    return `Paper position closed: sold ${held.qty} ${sym} (about ${held.current_price}).`
  }

  journal(limit = 20): JournalEntry[] {
    return this.readJournal().slice(-limit)
  }

  /** The journal read as a result object, so a caller can REPORT a corrupt file rather than see []. */
  readonly journalStatus = (): { ok: true; entries: JournalEntry[] } | { ok: false; code: string; problem: string } => {
    return this.journalStoreFor().read()
  }

  // ── Alpaca paper (stocks, ETFs, crypto) ──────────────────────────────────────

  private async alpacaAccount(): Promise<AccountView> {
    const [account, positions, orders] = await Promise.all([this.alpaca('/account'), this.alpaca('/positions'), this.alpaca('/orders?status=open&limit=20')])
    const equity = Number(account.equity)
    const held = (positions as Record<string, string>[]).map(p => ({
      symbol: p.symbol, qty: Number(p.qty), avgPrice: Number(p.avg_entry_price), price: Number(p.current_price),
      pnl: Number(p.unrealized_pl), pnlPct: Number(p.unrealized_plpc) * 100,
    }))
    return {
      name: 'Alpaca paper account (stocks, ETFs, crypto — fake money)',
      equity,
      cash: Number(account.cash),
      dayPnlPct: Number(account.last_equity) ? (equity / Number(account.last_equity) - 1) * 100 : 0,
      positions: held,
      openOrders: (orders as RawOrder[]).map(describeOrder),
      warnings: orderWarnings(held, orders as RawOrder[]),
    }
  }

  private async alpacaOrder(symbol: string, crypto: boolean, req: OrderRequest): Promise<string> {
    const account = await this.alpaca('/account')
    const equity = Number(account.equity)
    const dayPnlPct = Number(account.last_equity) ? (equity / Number(account.last_equity) - 1) * 100 : 0
    const held = (await this.alpaca('/positions') as { symbol: string; qty: string }[])
      .find(p => p.symbol.replace('/', '') === symbol.replace('/', ''))
    const price = req.limitPrice ?? (await this.deps.data.quote(symbol)).price
    const opening = req.side === 'buy' || !held
    const orderValue = req.notional ?? (req.qty ?? 0) * price
    const problems = riskProblems({ equity, dayPnlPct, orderValue, opening, price, side: req.side, stopPrice: req.stopPrice, takeProfit: req.takeProfit, reason: req.reason }, this.deps.limits())
    if (req.side === 'sell' && held && (req.qty ?? 0) > Number(held.qty)) problems.push(`only ${held.qty} ${symbol} are held`)
    if (problems.length) throw new Error(`Order not placed — ${problems.join('; ')}`)

    // The same final check the broker's send path runs, against the account as it is now.
    const accountFull = await this.alpaca('/account')
    const buyingPower = Number(accountFull.buying_power ?? 0)
    const all = await this.alpaca('/positions') as { symbol: string; market_value: string }[]
    const openRaw = await this.alpaca('/orders?status=open&limit=100') as { symbol?: string; side?: string; notional?: string | null; qty?: string | null; limit_price?: string | null; filled_avg_price?: string | null }[]
    const openOrderNotional = openRaw.reduce((s, o) => s + Math.abs(Number(o.notional ?? 0) || 0), 0)
    // Re-price at submission: the quote is taken again here rather than reusing the one read when
    // the order was worked out, so the decision is made on what the price is now.
    let priceNow = req.limitPrice ?? 0
    if (!(priceNow > 0)) priceNow = (await this.deps.data.quote(symbol)).price
    if (!(priceNow > 0)) throw new Error(`Order not placed — the price of ${symbol} could not be read at submission, so the order cannot be sized`)
    const orderValueNow = req.notional ?? (req.qty ?? 0) * priceNow
    // The quantity, decided once: signed, whole shares where the venue requires it. The number
    // that passes is the number sent below, with no rounding in between.
    if (req.qty !== undefined && req.qty !== null) {
      // Crypto trades in fractional units; stocks/ETFs are whole shares only. Using whole-share
      // rules for crypto would refuse a legal 0.5-unit order.
      const q = validateQuantity({ qty: req.qty, rules: { symbol, integerShares: !crypto } })
      if (!q.ok) throw new Error(`Order not placed — ${q.problem}`)
    } else {
      const n = validateNotional(req.notional, symbol)
      if (!n.ok) throw new Error(`Order not placed — ${n.problem}`)
    }
    // Shared reconciliation prerequisite (item 6): the automatic trader reaches the broker through
    // this path, so it must see a successful, persisted reconcile for the paper account before it
    // sends — the same gate the broker door and the venue use. Fails closed.
    const gate = await ensureReconciled('paper', () => performReconcile('paper', new AlpacaClient(() => this.deps.keys(), this.deps.http ?? fetch), riskStateStore()))
    if (!gate.ok) throw new Error(`Order not placed — ${gate.message}`)

    // Every buy already working or prepared on this symbol counts against the cap, and anything
    // this process just sent or reserved across a restart does too.
    const reservations = readReservations(riskStateStore(), 'paper')
    const exposure = buildSymbolExposure({
      symbol,
      positions: all.map(p => ({ symbol: p.symbol, value: Math.abs(Number(p.market_value) || 0) })),
      orders: openRaw.map(o => ({
        symbol: o.symbol, side: o.side, notional: o.notional === null || o.notional === undefined ? null : Number(o.notional),
        qty: o.qty === null || o.qty === undefined ? null : Number(o.qty),
        limit_price: o.limit_price === null || o.limit_price === undefined ? null : Number(o.limit_price),
        filled_avg_price: o.filled_avg_price === null || o.filled_avg_price === undefined ? null : Number(o.filled_avg_price),
      })),
      intents: liveIntents(),
      submitted: recentSubmissions(),
      reservations,
    })
    const finalRefusals = this.submissionRefusals({
      symbol, side: req.side, notional: orderValueNow, equity, dayPnlPct,
      positions: all.map(p => ({ symbol: p.symbol, value: Math.abs(Number(p.market_value) || 0) })),
      openOrderNotional, buyingPower, price: priceNow,
      qty: req.qty ?? null, integerShares: !crypto, exposure, reservations,
    })
    if (finalRefusals.length) throw new Error(`Order not placed — ${finalRefusals.join('; ')}`)

    const type = req.type === 'limit' ? 'limit' : 'market'
    const clientOrderId = randomUUID()
    const body: Record<string, unknown> = {
      symbol, side: req.side, type,
      time_in_force: crypto ? 'gtc' : (req.stopPrice || req.takeProfit) && req.side === 'buy' ? 'gtc' : 'day',
      ...(req.qty ? { qty: orderQuantityString(req.qty) } : { notional: String(req.notional) }),
      client_order_id: clientOrderId,
      ...(type === 'limit' ? { limit_price: String(req.limitPrice) } : {}),
    }
    // Stocks carry the stop and target with the order; crypto gets a separate stop order.
    if (!crypto && req.side === 'buy' && req.stopPrice) {
      if (!req.qty) throw new Error('Order not placed — for a stock with a stop, give a whole-share quantity (qty), not a dollar amount')
      body.order_class = req.takeProfit ? 'bracket' : 'oto'
      body.stop_loss = { stop_price: String(req.stopPrice) }
      if (req.takeProfit) body.take_profit = { limit_price: String(req.takeProfit) }
    }
    // Reserve the commitment before the send, and REQUIRE it: if the reservation cannot be
    // recorded, nothing is sent. The reservation carries the client order id on the request, so an
    // ambiguous answer has an exact handle and the broker cannot create the order twice.
    const store = riskStateStore()
    const reservation = newReservation({
      mode: 'paper', symbol, side: req.side, notional: orderValueNow,
      qty: req.qty ?? null, clientOrderId,
    })
    const reserved = reserveBeforeSend(store, reservation)
    if (!reserved.ok) throw new Error(`Order not placed — ${reserved.problem}`)
    let response: unknown
    try {
      response = await this.alpaca('/orders', 'POST', body)
    } catch (err) {
      const outcome = classifyError(err)
      if (outcome.kind === 'refused') {
        releaseReservation(store, reservation.id)
        throw err
      }
      // Unknown outcome: keep the reservation, mark it, and tell the caller plainly. It will not be
      // retried; it is resolved by reading the broker's own order records.
      markReservationAmbiguous(store, reservation.id, outcome.kind === 'ambiguous' ? outcome.reason : String(err))
      throw new Error(
        `the broker did not answer clearly about this order (${outcome.kind === 'ambiguous' ? outcome.reason : String(err)})`
        + ' — it is held as ambiguous, will not be sent again, and will be resolved by reading the'
        + ` broker's own order records after ${Math.round(AMBIGUOUS_SETTLE_MS / 1000)} seconds`,
      )
    }
    const outcome = classifyResponse(response, {
      symbol, side: req.side, qty: req.qty ?? null, notional: req.qty ? null : Number(req.notional), clientOrderId,
    })
    if (outcome.kind !== 'placed') {
      markReservationAmbiguous(store, reservation.id, outcome.reason)
      throw new Error(
        `the broker answered, but ${outcome.reason}`
        + ' — it is held as ambiguous, will not be sent again, and will be resolved by reading the'
        + ` broker's own order records after ${Math.round(AMBIGUOUS_SETTLE_MS / 1000)} seconds`,
      )
    }
    const placed = outcome.order as { id: string; status?: string; qty?: string }
    attachOrderId(store, reservation.id, placed.id)
    noteSubmission(symbol, req.side, orderValueNow, Date.now(), placed.id)
    let note = ''
    if (crypto && req.side === 'buy' && req.stopPrice) {
      // The separately-submitted crypto protective stop is a real broker order, so it follows the
      // shared controls: it does NOT bypass the kill switch, it is reserved before it is sent, and
      // an unclear answer is held ambiguous rather than retried.
      const guard = readStateResult()
      if (!guard.ok || guard.state.halted) {
        note = ` A protective stop was NOT placed (${guard.ok ? `the kill switch is on: ${guard.state.haltReason ?? 'engaged'}` : 'the risk state could not be read'}) — protect it by hand.`
      } else {
        try {
          const qty = req.qty ?? await this.filledQty(placed.id)
          const stopClientId = randomUUID()
          const stopReservation = newReservation({ mode: 'paper', symbol, side: 'sell', notional: Math.abs(Number(qty)) * req.stopPrice, qty: Number(qty), clientOrderId: stopClientId })
          const reservedStop = reserveBeforeSend(store, stopReservation)
          if (!reservedStop.ok) {
            note = ` The protective stop was not placed (${reservedStop.problem}) — protect it by hand.`
          } else {
            const stopBody = { symbol, side: 'sell', type: 'stop_limit', time_in_force: 'gtc', qty: orderQuantityString(Number(qty)), stop_price: String(req.stopPrice), limit_price: String((req.stopPrice * 0.995).toFixed(2)), client_order_id: stopClientId }
            try {
              const stopResp = await this.alpaca('/orders', 'POST', stopBody)
              const stopOutcome = classifyResponse(stopResp, { symbol, side: 'sell', qty: Number(qty), notional: null, clientOrderId: stopClientId })
              if (stopOutcome.kind === 'placed') { attachOrderId(store, stopReservation.id, stopOutcome.orderId); note = ` A stop order at ${req.stopPrice} protects it.` }
              else { markReservationAmbiguous(store, stopReservation.id, stopOutcome.reason); note = ` The protective stop's outcome is UNKNOWN (${stopOutcome.reason}); it is held ambiguous and resolved by reading the broker — check it by hand.` }
            } catch (err) {
              const outcome = classifyError(err)
              if (outcome.kind === 'refused') { releaseReservation(store, stopReservation.id); note = ` The stop order was refused (${(err as Error).message}) — protect it by hand.` }
              else { const why = outcome.kind === 'ambiguous' ? outcome.reason : String(err); markReservationAmbiguous(store, stopReservation.id, why); note = ` The protective stop's outcome is UNKNOWN (${why}); it is held ambiguous — check it by hand.` }
            }
          }
        } catch (err) { note = ` The stop order could not be placed (${(err as Error).message}) — watch it by hand.` }
      }
    }
    const qty = Number(placed.qty ?? 0) || req.qty || 0
    this.writeJournal({ time: new Date().toISOString(), symbol, side: req.side, qty, price: priceNow, stop: req.stopPrice, target: req.takeProfit, reason: req.reason, orderId: placed.id, status: String(placed.status ?? 'submitted') })
    const rr = rewardToRisk(price, req.stopPrice, req.takeProfit)
    return `Paper order placed: ${req.side} ${req.qty ?? `$${req.notional} of`} ${symbol} (${type}, about ${price}), status ${placed.status}, id ${placed.id}.${note}${rr ? ` Reward to risk ${rr.toFixed(1)} : 1.` : ''}`
  }

  private async filledQty(orderId: string): Promise<number> {
    for (let i = 0; i < 6; i++) {
      const o = await this.alpaca(`/orders/${orderId}`)
      if (Number(o.filled_qty) > 0) return Number(o.filled_qty)
      await new Promise(r => setTimeout(r, 1000))
    }
    throw new Error('the buy has not filled yet')
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async alpaca(pathAndQuery: string, method = 'GET', body?: unknown): Promise<any> {
    const keys = this.deps.keys()
    if (!keys) throw new Error('the paper account needs Alpaca keys — add them in Settings → Trading (free at alpaca.markets)')
    const res = await (this.deps.http ?? fetch)(`${ALPACA_PAPER}${pathAndQuery}`, {
      method,
      headers: { 'APCA-API-KEY-ID': keys.keyId, 'APCA-API-SECRET-KEY': keys.secret, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    })
    if (res.status === 401 || res.status === 403) throw new Error('Alpaca refused the keys — check they are the PAPER keys in Settings → Trading')
    const text = await res.text()
    if (!res.ok) throw new Error(`Alpaca: ${(() => { try { return JSON.parse(text).message } catch { return text.slice(0, 200) } })()}`)
    return text ? JSON.parse(text) : {}
  }

  // ── Forex ledger on this PC ──────────────────────────────────────────────────

  private async fxAccount(): Promise<AccountView> {
    const ledger = this.readFx()
    const positions: Position[] = []
    let value = ledger.cash
    for (const [symbol, p] of Object.entries(ledger.positions)) {
      const price = (await this.deps.data.quote(symbol)).price
      // A stop or target the daily rate has crossed closes the position at that level.
      const exit = p.stop && price <= p.stop ? p.stop : p.target && price >= p.target ? p.target : undefined
      if (exit) {
        ledger.cash += this.value(symbol, p.units, p.avgPrice, exit)
        this.writeJournal({ time: new Date().toISOString(), symbol, side: 'sell', qty: p.units, price: exit, reason: exit === p.stop ? 'stop reached' : 'target reached', status: 'filled' })
        delete ledger.positions[symbol]
        value += this.value(symbol, p.units, p.avgPrice, exit)
        continue
      }
      const pnl = this.value(symbol, p.units, p.avgPrice, price) - this.value(symbol, p.units, p.avgPrice, p.avgPrice)
      positions.push({ symbol, qty: p.units, avgPrice: p.avgPrice, price, pnl, pnlPct: (price / p.avgPrice - 1) * 100, stop: p.stop })
      value += this.value(symbol, p.units, p.avgPrice, price)
    }
    if (ledger.startOfDay.date !== today()) ledger.startOfDay = { date: today(), equity: value }
    this.saveFx(ledger)
    return { name: 'Forex practice ledger on this PC (fake money, daily ECB rates)', equity: value, cash: ledger.cash, dayPnlPct: (value / ledger.startOfDay.equity - 1) * 100, positions, openOrders: [] }
  }

  private async fxOrder(symbol: string, req: OrderRequest): Promise<string> {
    if (!/\/USD$|^USD\//.test(symbol)) throw new Error('practice forex is for pairs with USD in them, like EUR/USD or USD/JPY')
    if (req.type === 'limit') throw new Error('practice forex fills at the daily rate; use a market order')
    const view = await this.fxAccount()
    const ledger = this.readFx()
    const price = (await this.deps.data.quote(symbol)).price
    const units = req.qty ?? (req.notional ? this.unitsFor(symbol, req.notional, price) : 0)
    const held = ledger.positions[symbol]
    const opening = req.side === 'buy' || !held
    const problems = riskProblems({ equity: view.equity, dayPnlPct: view.dayPnlPct, orderValue: this.value(symbol, units, price, price), opening, price, side: req.side, stopPrice: req.stopPrice, takeProfit: req.takeProfit, reason: req.reason }, this.deps.limits())
    if (req.side === 'sell' && held && units > held.units) problems.push(`only ${held.units} units of ${symbol} are held`)
    if (problems.length) throw new Error(`Order not placed — ${problems.join('; ')}`)
    const cost = req.side === 'buy' ? this.value(symbol, units, price, price) : this.value(symbol, units, held!.avgPrice, price)
    if (req.side === 'buy') {
      if (cost > ledger.cash) throw new Error(`Order not placed — it costs $${cost.toFixed(0)} and the ledger has $${ledger.cash.toFixed(0)}`)
      const prev = held ?? { units: 0, avgPrice: price }
      ledger.positions[symbol] = { units: prev.units + units, avgPrice: (prev.units * prev.avgPrice + units * price) / (prev.units + units), stop: req.stopPrice ?? held?.stop, target: req.takeProfit ?? held?.target }
      ledger.cash -= cost
    } else {
      ledger.cash += cost
      held!.units -= units
      if (held!.units <= 1e-9) delete ledger.positions[symbol]
    }
    this.saveFx(ledger)
    this.writeJournal({ time: new Date().toISOString(), symbol, side: req.side, qty: units, price, stop: req.stopPrice, target: req.takeProfit, reason: req.reason, status: 'filled' })
    return `Practice forex ${req.side} of ${units.toFixed(0)} ${symbol.split('/')[0]} at ${price} filled ($${cost.toFixed(0)}). The ledger checks stops and targets against each day's rate.`
  }

  /** Sell all of a practice forex position at the daily rate; its stop/target go with it. */
  private async fxClose(symbol: string, reason: string): Promise<string> {
    const held = this.readFx().positions[symbol]
    if (!held) throw new Error(`no ${symbol} position is held in the practice forex ledger`)
    return this.fxOrder(symbol, { symbol, side: 'sell', qty: held.units, reason })
  }

  /**
   * Dollar value of a position of `units` of the pair's first currency bought at `avg`, now at
   * `price`. For USD/XXX the units are dollars and the gain is earned in XXX, so it is converted back.
   */
  private value(symbol: string, units: number, avg: number, price: number): number {
    return symbol.endsWith('/USD') ? units * price : units * (2 - avg / price)
  }

  private unitsFor(symbol: string, usd: number, price: number): number {
    return symbol.endsWith('/USD') ? usd / price : usd
  }

  private readFx(): FxLedger {
    try { return JSON.parse(fs.readFileSync(this.deps.fxFile, 'utf8')) } catch { return { cash: FX_START_CASH, startOfDay: { date: today(), equity: FX_START_CASH }, positions: {} } }
  }

  private saveFx(ledger: FxLedger): void {
    fs.writeFileSync(this.deps.fxFile, JSON.stringify(ledger, null, 2), { mode: 0o600 })
  }

  private readJournal(): JournalEntry[] {
    return this.journalStoreFor().recent(1000)
  }

  private journalStoreFor(): TradingJournal {
    return this.journalStore ??= new TradingJournal(this.deps.journalFile)
  }

  /**
   * Append one entry. A journal that cannot be read REFUSES the write with the named cause rather
   * than being replaced by a one-entry file — that was the defect: a corrupt journal read as empty
   * and the next trade wrote over every earlier record.
   */
  private writeJournal(entry: JournalEntry): void {
    const r = this.journalStoreFor().append(entry)
    if (!r.ok) throw new Error(`the trade was not recorded — ${r.problem}`)
    if (r.archived) this.lastArchive = r.archived
  }
}
