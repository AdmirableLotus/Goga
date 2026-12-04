import crypto from 'crypto'
import type {
  BrokerAccount, BrokerMode, BrokerOrderResult, BrokerSnapshot, KillSwitchResult,
  OrderAuditEntry, OrderIntent,
} from '../../../shared/broker'
import { AlpacaClient, AlpacaError, toOrder, toPosition } from './client'
import { keysFor, credentialStatus } from './credentials'
import { readAudit, recordAudit } from './audit'
import {
  limits, limitSources, lossLimitReached, noteLossBreach, persistExposure, readState, readStateResult,
  riskPasses, riskRefusals, riskStateStore, tradingDay, writeState, type RiskState,
} from './risk'
import { finalRiskPasses, finalRiskRefusals, type FinalRiskState } from '../risk/orders'
import { persistIntent, markIntentSpent, liveIntents } from '../risk/intents'
import { buildSymbolExposure, committedBefore } from '../risk/exposure'
import { noteSubmission, recentSubmissions } from '../risk/recentSubmissions'
import {
  addReservation, attachOrderId, describeReconcile, markReservationAmbiguous, newReservation,
  readReservations, reconcileReservations, releaseReservation, reserveBeforeSend,
} from '../risk/reservations'
import { AMBIGUOUS_SETTLE_MS, classifyError, classifyResponse } from '../risk/ambiguity'
import { captureInstant } from '../risk/clock'
import { orderQuantityString, validateQuantity } from '../risk/quantities'
import { withSubmissionLock } from '../risk/submissionQueue'
import type { RiskSnapshot } from '../risk/state'
import { IntentBook, intentFingerprint } from './intents'

/** The persisted state as the final check needs it. */
function toFinalState(s: RiskSnapshot): FinalRiskState {
  return {
    halted: s.halted, haltReason: s.haltReason, liveEnabled: s.liveEnabled,
    lossHaltDay: s.lossHaltDay, dayLoss: s.dayLoss,
  }
}
import { LogService } from '../logs'
import { carriesPlatformSignal, platformSignalRefusal } from '../aitrader/provenance'

/**
 * The broker: read-only account data, order INTENTS, and the single place an order is
 * actually sent.
 *
 * The shape is deliberate. `prepareOrder` never sends anything — it prices the order,
 * runs every risk rule, writes an audit entry, and returns an intent that expires. Only
 * `sendOrder` sends, and it refuses unless the intent id it is given is one it issued,
 * has not expired, and the user's approval for that exact intent has been recorded.
 */

const INTENT_TTL_MS = 120_000
const MIN_REASON_CHARS = 10

/**
 * The one book of intents. Every order — from the Trading page, from chat, from the strategy
 * loop — is offered here, and `take()` is the only way an intent leaves as a send. The gate
 * behind it binds the approval to the exact order and lets it be spent once.
 */
const book = new IntentBook()

const log = () => LogService.getInstance()

function modeKeys(mode: BrokerMode) {
  return keysFor(mode)
}

export class BrokerService {
  constructor(private http: typeof fetch = fetch) {}

  /**
   * Whether a reservation reconcile has SUCCESSFULLY landed since this process started, per mode.
   * Until it has, new submissions are blocked (T-094): a reconcile whose write failed, or that
   * never ran, must not be papered over by trading on an un-reconciled reservation book.
   */
  private reconciled: Record<BrokerMode, boolean> = { paper: false, live: false }

  private client(mode: BrokerMode): AlpacaClient {
    return new AlpacaClient(() => modeKeys(mode), this.http)
  }

  /**
   * The submission gate for T-094: ensure a reconcile has landed for this mode before anything is
   * sent. If one has not, run it now; if it still cannot be completed and persisted, the caller
   * must refuse the order. Fails closed — a broker that cannot be read, or a state that cannot be
   * written, both leave `ok: false`.
   */
  private async ensureReconciled(mode: BrokerMode): Promise<{ ok: boolean; message: string }> {
    if (this.reconciled[mode]) return { ok: true, message: 'already reconciled' }
    const out = await this.reconcileOrderReservations(mode)
    return { ok: out.ok, message: out.message }
  }

  state(): RiskState { return readState() }

  /** Read-only: keys status, account, positions, open orders. Never sends an order. */
  async snapshot(mode: BrokerMode): Promise<BrokerSnapshot> {
    const state = readState()
    const l = limits()
    const credentials = credentialStatus(state.liveEnabled, state.halted, state.haltReason)
    const keys = modeKeys(mode)
    if (!keys) {
      return {
        credentials, account: null, positions: [], openOrders: [],
        error: mode === 'live'
          ? 'No live Alpaca key is stored. Add one in Goga → Trading if you want real-money trading (off by default).'
          : 'No Alpaca paper key is stored. Add the free paper keys in Goga → Settings → Trading, or below.',
        limits: l,
      }
    }
    try {
      const [account, positions, orders] = await Promise.all([
        this.client(mode).account(mode), this.client(mode).positions(mode), this.client(mode).orders(mode, 'open', 50),
      ])
      const equity = Number(account.equity ?? 0)
      const lastEquity = Number(account.last_equity ?? 0)
      const dayPnl = lastEquity > 0 ? equity - lastEquity : 0
      const dayPnlPct = lastEquity > 0 ? (equity / lastEquity - 1) * 100 : 0
      const breached = lossLimitReached(dayPnlPct, l, state)
      const view: BrokerAccount = {
        mode,
        status: account.status ?? 'unknown',
        currency: account.currency ?? 'USD',
        equity,
        cash: Number(account.cash ?? 0),
        buyingPower: Number(account.buying_power ?? 0),
        dayPnl,
        dayPnlPct,
        dailyLossBreached: breached,
        tradingBlocked: state.halted || (mode === 'live' && !state.liveEnabled) || breached,
        blockedReason: state.halted
          ? `kill switch on${state.haltReason ? `: ${state.haltReason}` : ''}`
          : mode === 'live' && !state.liveEnabled
            ? 'live trading is switched off'
            : breached ? `daily loss limit reached (${dayPnlPct.toFixed(2)}%)` : null,
        asOf: new Date().toISOString(),
      }
      return {
        credentials,
        account: view,
        positions: positions.map(p => toPosition(p, equity)),
        openOrders: orders.map(toOrder),
        error: null,
        limits: l,
      }
    } catch (err) {
      return { credentials, account: null, positions: [], openOrders: [], error: err instanceof Error ? err.message : String(err), limits: l }
    }
  }

  /** Historical daily bars for a symbol. Read-only market data. */
  async bars(symbol: string, mode: BrokerMode = 'paper', days = 120) {
    const sym = String(symbol ?? '').trim().toUpperCase()
    if (!/^[A-Z][A-Z.]{0,9}$/.test(sym)) throw new Error(`"${symbol}" does not look like a stock symbol`)
    return this.client(mode).dailyBars(sym, Math.min(Math.max(days, 5), 1000))
  }

  /**
   * Price an order and check it. Sends nothing. Returns a confirmation the user must
   * approve before `sendOrder` will accept the intent.
   */
  async prepareOrder(input: {
    mode: BrokerMode
    symbol: string
    side: 'buy' | 'sell'
    qty?: number | null
    notional?: number | null
    orderType?: 'market' | 'limit'
    limitPrice?: number | null
    stopPrice?: number | null
    takeProfit?: number | null
    reason: string
  }): Promise<OrderIntent> {
    const state = readState()
    const mode: BrokerMode = input.mode === 'live' ? 'live' : 'paper'
    const symbol = String(input.symbol ?? '').trim().toUpperCase()
    const side: 'buy' | 'sell' = input.side === 'sell' ? 'sell' : 'buy'
    const reason = String(input.reason ?? '').trim()

    if (!/^[A-Z][A-Z.]{0,9}$/.test(symbol)) throw new Error(`"${input.symbol}" does not look like a stock symbol (e.g. AAPL)`)
    if (reason.length < MIN_REASON_CHARS) throw new Error(`say why in at least ${MIN_REASON_CHARS} characters — the audit log keeps it`)
    // A signal read from AI-Trader can never be the reason for an order. Checked here, before
    // anything is priced, so no tool, chat route, scheduled task or strategy can route one through.
    const fromPlatform = carriesPlatformSignal(reason)
    if (fromPlatform) {
      const why = platformSignalRefusal(fromPlatform, 'broker.prepareOrder')
      recordAudit({ stage: 'refused', mode, symbol, side, orderType: 'market', price: 0, detail: why })
      throw new Error(`Order not prepared — ${why}`)
    }
    if (mode === 'live' && !state.liveEnabled) throw new Error('live trading is switched off in Goga → Trading. Switch it on there first; paper orders work now.')
    const keys = modeKeys(mode)
    if (!keys) {
      throw new Error(mode === 'live'
        ? 'no live Alpaca key is stored — Goga will not guess one. Add your own live key in Goga → Trading.'
        : 'no Alpaca paper key is stored — add your own free paper key in Goga → Settings → Trading.')
    }

    const orderType: 'market' | 'limit' = input.orderType === 'limit' ? 'limit' : 'market'
    if (orderType === 'limit' && !(Number(input.limitPrice) > 0)) throw new Error('a limit order needs a limit price above zero')
    const roundCents = (v: number) => Math.round(v * 100) / 100
    const rawStop = input.stopPrice === undefined || input.stopPrice === null ? null : Number(input.stopPrice)
    const rawTake = input.takeProfit === undefined || input.takeProfit === null ? null : Number(input.takeProfit)
    if (rawStop !== null && !(rawStop > 0)) throw new Error('a stop price must be above zero, or leave it out')
    if (rawTake !== null && !(rawTake > 0)) throw new Error('a take-profit price must be above zero, or leave it out')
    // Alpaca rejects sub-penny prices on stocks, so the intent carries cent-rounded levels and
    // the plan shows the same numbers the broker will actually receive.
    const stopPrice = rawStop === null ? null : roundCents(rawStop)
    const takeProfit = rawTake === null ? null : roundCents(rawTake)

    const [account, positions, openOrders] = await Promise.all([
      this.client(mode).account(mode), this.client(mode).positions(mode), this.client(mode).orders(mode, 'open', 50),
    ])
    const equity = Number(account.equity ?? 0)
    const lastEquity = Number(account.last_equity ?? 0)
    // Unknown is not flat: a missing last_equity makes today's change NaN, and the gate then
    // refuses by name rather than letting the daily-loss check pass on a fabricated zero.
    const dayPnlPct = lastEquity > 0 ? (equity / lastEquity - 1) * 100 : Number.NaN

    // Price: the limit price when given, otherwise the position's mark or the last daily close.
    let estimatedPrice = Number(input.limitPrice ?? 0)
    if (!(estimatedPrice > 0)) {
      const held = positions.find(p => p.symbol === symbol)
      if (held && Number(held.current_price) > 0) estimatedPrice = Number(held.current_price)
      else {
        const bars = await this.client(mode).dailyBars(symbol, 10)
        const last = bars[bars.length - 1]
        if (!last) throw new Error(`no price available for ${symbol} — check the symbol`)
        estimatedPrice = last.c
      }
    }

    const qty = input.qty === undefined || input.qty === null ? null : Number(input.qty)
    if (qty !== null && !(qty > 0)) throw new Error('the quantity must be above zero, or leave it empty and give a dollar amount')
    const requestedNotional = input.notional === undefined || input.notional === null ? null : Number(input.notional)
    if (qty === null && requestedNotional === null) throw new Error('give either a share quantity or a dollar amount')
    const estimatedNotional = qty !== null ? qty * estimatedPrice : Number(requestedNotional)

    const held = positions.find(p => p.symbol === symbol)
    if (side === 'sell' && !held) throw new Error(`there is no ${symbol} position to sell in the ${mode} account`)
    if (side === 'sell' && qty !== null && held && qty > Math.abs(Number(held.qty))) throw new Error(`only ${held.qty} ${symbol} are held`)

    // The prepare-time check is the SAME gate the submission check runs, on the same figures, so
    // the plan the user reads and the refusal they may get later cannot disagree about what was
    // counted. `sinceReadMs` stays 0: these reads were taken a moment ago.
    const stateRead = readStateResult()
    const l = limitSources()
    const reservations = readReservations(riskStateStore(), mode)
    const openOrderViews = openOrders.map(o => ({
      symbol: o.symbol, side: o.side, notional: o.notional === null ? null : Number(o.notional),
      qty: o.qty === null ? null : Number(o.qty), limit_price: o.limit_price === null ? null : Number(o.limit_price),
      filled_avg_price: o.filled_avg_price === null ? null : Number(o.filled_avg_price),
    }))
    const intentsNow = liveIntents()
    const submittedNow = recentSubmissions()
    const exposure = buildSymbolExposure({
      symbol,
      positions: positions.map(p => ({ symbol: p.symbol, value: Math.abs(Number(p.market_value) || 0) })),
      orders: openOrderViews,
      intents: intentsNow,
      submitted: submittedNow,
      reservations,
    })
    const check = {
      mode, symbol, side, notional: estimatedNotional, equity, buyingPower: Number(account.buying_power ?? 0),
      price: estimatedPrice, dayPnlPct, positions: positions.map(p => ({ symbol: p.symbol, value: Math.abs(Number(p.market_value) || 0) })),
      openOrderNotional: exposure.workingBuys + exposure.workingSells,
      pendingIntentNotional: exposure.pendingBuys + exposure.pendingSells,
      limits: l.merged, positionCaps: l.positionCaps, orderCaps: l.orderCaps,
      state: stateRead.ok ? toFinalState(stateRead.state) : null,
      stateProblem: stateRead.ok ? null : stateRead.problem,
      today: tradingDay(), snapshotAsOf: new Date().toISOString(), exposure,
      openOrders: openOrderViews, intents: intentsNow, submitted: submittedNow, reservations,
    }
    const refusals = finalRiskRefusals(check)
    if (refusals.length) {
      recordAudit({ stage: 'refused', mode, symbol, side, qty, notional: estimatedNotional, orderType, price: estimatedPrice, detail: refusals.join('; ') })
      throw new Error(`Order not prepared — ${refusals.join('; ')}`)
    }
    const checks = finalRiskPasses(check)

    // Keep a snapshot of the equity and holdings this order was judged against, so a later
    // re-check can say what changed rather than only that something did.
    persistExposure(equity, positions.map(p => ({ symbol: p.symbol, side: p.side, value: Math.abs(Number(p.market_value) || 0) })))

    const expiresAt = new Date(Date.now() + INTENT_TTL_MS).toISOString()
    const id = crypto.randomUUID()
    const protection = stopPrice !== null
      ? `, stop ${stopPrice.toFixed(2)}${takeProfit !== null ? `, target ${takeProfit.toFixed(2)}` : ''}`
      : ''
    const intent: OrderIntent = {
      id,
      createdAt: new Date().toISOString(),
      expiresAt,
      mode,
      symbol,
      side,
      qty,
      notional: requestedNotional ?? estimatedNotional,
      orderType,
      limitPrice: orderType === 'limit' ? Number(input.limitPrice) : null,
      stopPrice,
      takeProfit,
      estimatedPrice,
      estimatedNotional,
      confirmation: `${side.toUpperCase()} ${qty !== null ? `${qty} ${symbol}` : `$${requestedNotional?.toFixed(2)} of ${symbol}`}`
        + ` — ${orderType.toUpperCase()}${orderType === 'limit' ? ` at ${input.limitPrice}` : ` (about $${estimatedPrice.toFixed(2)} now)`}`
        + protection
        + ` ≈ $${estimatedNotional.toFixed(2)} in your ${mode === 'live' ? 'REAL-MONEY' : 'paper'} Alpaca account`,
      checks,
      reason,
    }
    book.offer(intent)
    persistIntent(intent)
    recordAudit({ stage: 'intent', mode, symbol, side, qty, notional: estimatedNotional, orderType, price: estimatedPrice, detail: intent.confirmation })
    log().info(`Broker: order intent ${id} prepared (${intent.confirmation}) — NOT sent, waiting for approval`)
    return intent
  }

  /**
   * Record the user's decision about one exact intent. This is the press.
   *
   * It changes nothing about the order: approving only records that this exact intent may be
   * sent, once. A different size, side, price or level is a different intent and needs its own
   * approval — `sendOrder` re-derives the fingerprint and refuses if anything differs.
   */
  approveIntent(intentId: string, approved: boolean): OrderIntent {
    const r = book.decide(intentId, approved)
    if (!r.ok) throw new Error(r.message)
    const held = r.intent
    if (held) {
      recordAudit({
        stage: approved ? 'approved' : 'denied', mode: held.mode, symbol: held.symbol, side: held.side,
        qty: held.qty, notional: held.estimatedNotional, orderType: held.orderType,
        price: held.estimatedPrice, detail: approved ? 'user approved this exact order' : 'user denied this order',
      })
    }
    log().info(`Broker: intent ${intentId} ${approved ? 'APPROVED' : 'DENIED'} by the user`)
    if (!held) throw new Error(`intent ${intentId} is no longer on the book`)
    return held
  }

  /** What the book currently holds: unspent, unexpired intents, newest first. Read-only. */
  openIntents() { return book.list() }

  /**
   * Send an approved intent. This is the only method that reaches the order endpoint.
   *
   * The book refuses unless the intent is one Goga issued, unexpired, approved by the user,
   * unchanged since that approval, and unspent — and it marks it spent before this returns, so
   * a second call cannot send twice. Then, at the last moment, every risk condition is re-derived
   * from the account as it is NOW (`finalRiskRefusals`): equity, positions, open orders, pending
   * unsent intents, the kill switch, the daily loss limit and both caps. Only then is the call
   * made. A refusal here is named and audited, and nothing is sent.
   *
   * This is the single choke point: `placeOrder` is called nowhere else, so a caller cannot skip
   * this by preparing differently.
   */
  async sendOrder(intentId: string): Promise<BrokerOrderResult> {
    // Everything from claiming the approval to the order hitting the network runs as one step.
    // A second submission on the same symbol waits here and then reads the state AFTER the first
    // one was sent, so it sees it and is judged against it. Without this, two orders could each
    // read "nothing committed" and both go through.
    return withSubmissionLock(() => this.sendOrderLocked(intentId))
  }

  private async sendOrderLocked(intentId: string): Promise<BrokerOrderResult> {
    const claimed = book.take(intentId)
    const refuse = (detail: string, stage: 'error' | 'refused' = 'error', orderId: string | null = null): BrokerOrderResult => {
      const intent = claimed.intent
      const audit = recordAudit({
        stage, mode: intent?.mode ?? 'paper', symbol: intent?.symbol, side: intent?.side,
        qty: intent?.qty, notional: intent?.estimatedNotional, orderType: intent?.orderType,
        price: intent?.estimatedPrice, detail,
      })
      log().warn(`Broker: refused to send ${intentId}: ${detail}`)
      return { ok: false, orderId, status: null, message: detail, audit }
    }
    if (!claimed.ok || !claimed.intent) return refuse(claimed.message)

    const i = claimed.intent
    // The gate has already spent the approval. That is the desired order: nothing below can send
    // the same intent twice even if this method throws part way through.
    markIntentSpent(i.id)

    // ── THE QUANTITY, DECIDED ONCE ──────────────────────────────────────────────────────────
    // Validated here, as a signed whole-share quantity, and the number that passes is the number
    // written into the order body below. A negative, zero or fractional quantity is refused by
    // name; nothing rounds it afterwards.
    if (i.qty !== null && i.qty !== undefined) {
      const quantityCheck = validateQuantity({ qty: i.qty, rules: { symbol: i.symbol, integerShares: true } })
      if (!quantityCheck.ok) return refuse(`Refused at final revalidation — ${quantityCheck.problem}`, 'refused')
    }
    const sentQty = i.qty !== null && i.qty !== undefined ? i.qty : null

    // ── FINAL REVALIDATION ────────────────────────────────────────────────────────────────
    // NOTE the order of the next two blocks. The account is read FIRST and the risk state and the
    // limits are read AFTER it, so the kill switch and the limits being applied are the ones in
    // force at the instant of the decision — not the ones that were in force when the read started.
    // Reading them first (as the previous version did) let a halt or a tightened limit that landed
    // during the account reads pass unseen.

    // Re-price and re-read the account. If the reads fail, nothing is sent: an order that cannot
    // be re-checked is not allowed through on the strength of a check made when it was prepared.
    let equity = 0
    let buyingPower = 0
    let dayPnlPct = 0
    let positions: { symbol: string; value: number; side: string }[] = []
    let openOrders: { symbol: string; side: string; notional: number | null; qty: number | null; limit_price: number | null; filled_avg_price: number | null }[] = []
    let openOrderNotional = 0
    let priceNow = Number.NaN
    const snapshotAt = captureInstant()
    try {
      const [account, held, working] = await Promise.all([
        this.client(i.mode).account(i.mode), this.client(i.mode).positions(i.mode), this.client(i.mode).orders(i.mode, 'open', 100),
      ])
      equity = Number(account.equity ?? 0)
      buyingPower = Number(account.buying_power ?? 0)
      const lastEquity = Number(account.last_equity ?? 0)
      // A last_equity that is absent or zero means today's change cannot be computed. That is not
      // "flat": it is unknown, and NaN below makes the daily-loss check refuse by name.
      dayPnlPct = lastEquity > 0 ? (equity / lastEquity - 1) * 100 : Number.NaN
      positions = held.map(p => ({ symbol: p.symbol, value: Math.abs(Number(p.market_value) || 0), side: String(p.side ?? 'long') }))
      openOrders = working.map(o => ({
        symbol: o.symbol, side: o.side, notional: o.notional === null ? null : Number(o.notional),
        qty: o.qty === null ? null : Number(o.qty), limit_price: o.limit_price === null ? null : Number(o.limit_price),
        filled_avg_price: o.filled_avg_price === null ? null : Number(o.filled_avg_price),
      }))
      openOrderNotional = openOrders.reduce((s, o) => {
        const n = Number(o.notional)
        if (Number.isFinite(n) && n > 0) return s + Math.abs(n)
        const q = Math.abs(Number(o.qty))
        const px = Number(o.limit_price) || Number(o.filled_avg_price) || 0
        return q > 0 && px > 0 ? s + q * px : s
      }, 0)
      // Re-price the order at the price as it is NOW. A share order is valued at the current mark.
      // There is NO fallback to the price cached when the order was prepared: that stale price is
      // exactly what would let an order prepared at $100 go out when the symbol now trades at $150.
      // If no current price can be read, the order is refused by name below.
      if (i.qty !== null) {
        try {
          const bars = await this.client(i.mode).dailyBars(i.symbol, 5)
          priceNow = Number(bars[bars.length - 1]?.c ?? 0)
        } catch { /* tried again below, then refused */ }
        if (!(priceNow > 0)) {
          const raw = held.find(p => p.symbol.replace('/', '') === i.symbol.replace('/', ''))
          priceNow = Number(raw?.current_price ?? 0) || Number.NaN
        }
      }
      // The clock for every staleness bound below starts when the figures were read. It carries a
      // monotonic reading, so a wall-clock jump after this point cannot make it look fresh or stale.
    } catch (err) {
      return refuse(`the account could not be re-read at submission time, so nothing was sent (${err instanceof Error ? err.message : String(err)})`)
    }

    if (i.qty !== null && !(priceNow > 0)) {
      return refuse(
        `the price of ${i.symbol} could not be read at submission, so this order cannot be sized against the limits`
        + ' — nothing was sent. The price used when it was prepared is deliberately not reused.',
      )
    }

    // T-094 submission gate: the reservation book must be reconciled with the broker (and that
    // reconcile persisted) before anything is sent. This runs its own awaits, so it is done BEFORE
    // the last-instant risk read below — it also refreshes the reservations that read then counts.
    const rec = await this.ensureReconciled(i.mode)
    if (!rec.ok) return refuse(`Refused before sending — ${rec.message}`, 'refused')

    // The risk state and the limits, read at the last instant — after the account reads, with no
    // `await` between this and the decision below.
    const stateRead = readStateResult()
    const l = limitSources()

    const notionalAtSubmit = i.qty !== null ? Math.abs(i.qty) * priceNow : Math.abs(i.estimatedNotional)

    // Everything already promised to this symbol: the position, buys working at the broker,
    // unsent Goga intents, what this process just sent, and reservations persisted across restarts.
    const reservations = readReservations(riskStateStore(), i.mode)
    const exposure = buildSymbolExposure({
      symbol: i.symbol,
      positions: positions.map(p => ({ symbol: p.symbol, value: p.value })),
      orders: openOrders,
      intents: liveIntents().filter(x => x.id !== i.id),
      submitted: recentSubmissions(),
      reservations,
    })

    const check = {
      mode: i.mode, symbol: i.symbol, side: i.side, notional: notionalAtSubmit,
      equity, buyingPower, price: i.qty !== null ? priceNow : undefined, dayPnlPct, positions,
      openOrderNotional, pendingIntentNotional: exposure.pendingBuys + exposure.pendingSells,
      limits: l.merged, positionCaps: l.positionCaps, orderCaps: l.orderCaps,
      state: stateRead.ok ? toFinalState(stateRead.state) : null,
      stateProblem: stateRead.ok ? null : stateRead.problem,
      today: tradingDay(), snapshotAsOf: snapshotAt, qty: sentQty, integerShares: true,
      intentId: i.id,
      exposure,
      openOrders, intents: liveIntents().filter(x => x.id !== i.id), reservations,
    }
    const refusals = finalRiskRefusals(check)
    if (refusals.length) {
      // Record the breach if this was a daily loss refusal, so the halt survives a restart.
      if (stateRead.ok && refusals.some(r => /daily loss limit/.test(r))) noteLossBreach()
      return refuse(`Refused at final revalidation — ${refusals.join('; ')}`, 'refused')
    }

    // Everything still holds. Reserve the commitment BEFORE the send, in the persisted state, and
    // REQUIRE the write: if the reservation cannot be recorded, nothing is sent. The reservation
    // carries the client order id that goes on the request, so an ambiguous answer has an exact
    // handle and the broker itself cannot create the order twice.
    const store = riskStateStore()
    const clientOrderId = crypto.randomUUID()
    const reservation = newReservation({
      mode: i.mode, symbol: i.symbol, side: i.side, notional: notionalAtSubmit,
      qty: sentQty, clientOrderId, intentId: i.id,
    })
    const reserved = reserveBeforeSend(store, reservation)
    if (!reserved.ok) {
      // reserveBeforeSend only ever fails on reading/writing the risk state, never on a limit, so
      // there is no daily-loss breach to note here — this is a fail-closed persistence refusal.
      return refuse(`Refused before sending — ${reserved.problem}`, 'refused')
    }

    // Record what was checked at submission, then send.
    persistExposure(equity, positions)
    recordAudit({
      stage: 'intent', mode: i.mode, symbol: i.symbol, side: i.side, qty: i.qty, notional: notionalAtSubmit,
      orderType: i.orderType, price: priceNow,
      detail: `final revalidation passed: ${finalRiskPasses(check).join('; ')}`,
    })
    // ──────────────────────────────────────────────────────────────────────────────────────

    const body = {
      symbol: i.symbol,
      side: i.side,
      type: i.orderType,
      time_in_force: (i.stopPrice !== null || i.takeProfit !== null) ? 'gtc' as const : 'day' as const,
      // The validated quantity, verbatim: `sentQty` is the number validateQuantity passed, and
      // nothing between the check and here rounds or re-derives it.
      ...(sentQty !== null ? { qty: orderQuantityString(sentQty) } : { notional: String(i.notional) }),
      client_order_id: clientOrderId,
      ...(i.orderType === 'limit' && i.limitPrice !== null ? { limit_price: String(i.limitPrice) } : {}),
      // Stocks carry the stop and target with the order. Alpaca rejects a bracket on a
      // notional order, so protection is only attached when a share quantity was given.
      ...(sentQty !== null && i.side === 'buy' && i.stopPrice !== null
        ? {
            order_class: i.takeProfit !== null ? 'bracket' : 'oto',
            stop_loss: { stop_price: String(i.stopPrice) },
            ...(i.takeProfit !== null ? { take_profit: { limit_price: String(i.takeProfit) } } : {}),
          }
        : {}),
    }
    let response: unknown
    try {
      response = await this.client(i.mode).placeOrder(i.mode, body)
    } catch (err) {
      // A definite refusal releases the reservation. ANYTHING ELSE is ambiguous: the order may well
      // be at the broker, so the reservation is KEPT and marked, a duplicate is refused, and only a
      // read of the broker's own order records may resolve it. Releasing on a timeout is exactly
      // how a retry doubled an order.
      const outcome = classifyError(err)
      const detail = err instanceof AlpacaError ? err.message : err instanceof Error ? err.message : String(err)
      if (outcome.kind === 'refused') {
        releaseReservation(store, reservation.id)
        const audit = recordAudit({ stage: 'error', mode: i.mode, symbol: i.symbol, side: i.side, qty: i.qty, notional: notionalAtSubmit, orderType: i.orderType, price: priceNow, detail })
        log().warn(`Broker: order refused by the broker: ${detail}`)
        return { ok: false, orderId: null, status: null, message: detail, audit }
      }
      markReservationAmbiguous(store, reservation.id, outcome.kind === 'ambiguous' ? outcome.reason : detail)
      const message = `the broker did not answer clearly about this order (${outcome.kind === 'ambiguous' ? outcome.reason : detail})`
        + ' — it is NOT known whether the order was placed, so it is held as ambiguous. It will not be sent again.'
        + ' Goga will resolve it by reading the broker\'s own order records once the settle window has passed'
        + ` (${Math.round(AMBIGUOUS_SETTLE_MS / 1000)} seconds).`
      const audit = recordAudit({ stage: 'error', mode: i.mode, symbol: i.symbol, side: i.side, qty: i.qty, notional: notionalAtSubmit, orderType: i.orderType, price: priceNow, detail: message })
      log().warn(`Broker: order AMBIGUOUS ${reservation.id}: ${message}`)
      return { ok: false, orderId: null, status: 'ambiguous', message, audit }
    }

    // A 200 is not success on its own. The body must name this order.
    const outcome = classifyResponse(response, {
      symbol: i.symbol, side: i.side, qty: sentQty, notional: sentQty === null ? Math.abs(Number(i.notional)) : null,
      clientOrderId,
    })
    if (outcome.kind !== 'placed') {
      markReservationAmbiguous(store, reservation.id, outcome.reason)
      const message = `the broker answered, but ${outcome.reason}`
        + ' — it is held as ambiguous and will not be sent again. Goga will resolve it by reading the'
        + ` broker's own order records after the ${Math.round(AMBIGUOUS_SETTLE_MS / 1000)}-second settle window.`
      const audit = recordAudit({ stage: 'error', mode: i.mode, symbol: i.symbol, side: i.side, qty: i.qty, notional: notionalAtSubmit, orderType: i.orderType, price: priceNow, detail: message })
      log().warn(`Broker: order AMBIGUOUS ${reservation.id}: ${message}`)
      return { ok: false, orderId: null, status: 'ambiguous', message, audit }
    }

    const placed = outcome.order as {
      id: string; status?: string; side?: string; qty?: string | null; notional?: string | null; symbol?: string
    }
    // Attach the broker's id to the reservation, and record the submission for the short window
    // before the broker lists the order.
    attachOrderId(store, reservation.id, placed.id)
    noteSubmission(i.symbol, i.side, notionalAtSubmit, Date.now(), placed.id)
    const audit = recordAudit({
      stage: 'sent', mode: i.mode, symbol: i.symbol, side: i.side, qty: i.qty, notional: notionalAtSubmit,
      orderType: i.orderType, price: priceNow,
      orderId: placed.id, detail: `${placed.status} ${placed.side} ${placed.qty ?? `$${placed.notional}`} ${placed.symbol}`,
    })
    log().info(`Broker: order SENT ${placed.id} (${i.mode}) ${placed.side} ${placed.qty ?? placed.notional} ${placed.symbol}`)
    return {
      ok: true, orderId: placed.id, status: placed.status ?? null,
      message: `Order ${placed.id} ${placed.status}: ${placed.side} ${placed.qty ?? `$${placed.notional}`} ${placed.symbol} (${i.mode === 'live' ? 'REAL MONEY' : 'paper'}).`,
      audit,
    }
  }

  /**
   * Startup reconciliation: compare the persisted reservations with the broker's open orders.
   *
   * Called once, before anything may be submitted. A reservation for an order the broker still
   * lists stays counted; one whose order is gone is released; an order the broker lists with no
   * reservation is counted from now on. Never throws — a failure to read the account leaves the
   * reservations as they are, which over-counts rather than under-counts.
   */
  async reconcileOrderReservations(mode: BrokerMode = 'paper'): Promise<{ ok: boolean; message: string }> {
    if (!modeKeys(mode)) {
      this.reconciled[mode] = false
      return { ok: false, message: `no ${mode} key is stored, so the reservations could not be reconciled` }
    }
    try {
      // Both the open orders and the full recent history: an ambiguous order may already have
      // filled, cancelled, rejected or partially filled, and a terminal order is not in the open
      // list. Reading only 'open' would call a filled order "not placed". The reconciler is
      // status-aware, so filled/dead orders are released rather than kept as live commitments.
      const [open, all] = await Promise.all([
        this.client(mode).orders(mode, 'open', 200),
        this.client(mode).orders(mode, 'all', 200),
      ])
      const seen = new Map<string, (typeof all)[number]>()
      for (const o of [...all, ...open]) if (o?.id) seen.set(o.id, o)
      // A definitive lookup by the durable client order id: the order, null for a 404 (does not
      // exist), or 'unknown' when the broker could not be reached — never a time-based guess.
      const lookupByClientId = async (clientOrderId: string) => {
        try { return await this.client(mode).orderByClientId(mode, clientOrderId) }
        catch { return 'unknown' as const }
      }
      const out = await reconcileReservations(riskStateStore(), [...seen.values()], { mode, lookupByClientId })
      if (!out.ok) {
        // Fail closed: an unreadable state OR a reconciled view that could not be written both block
        // new submissions until a reconcile actually lands.
        this.reconciled[mode] = false
        return { ok: false, message: `reservations could not be reconciled and persisted (${out.problem}); new ${mode} orders are blocked until this succeeds` }
      }
      this.reconciled[mode] = true
      const message = describeReconcile(out)
      log().info(`Broker: ${message}`)
      return { ok: true, message }
    } catch (err) {
      this.reconciled[mode] = false
      return { ok: false, message: `the broker's orders could not be read (${err instanceof Error ? err.message : String(err)}), so reconciliation did not complete; new ${mode} orders are blocked until it does` }
    }
  }

  /** Cancel every open order in the mode, then stop the strategy loop. */
  async killSwitch(mode: BrokerMode, reason: string): Promise<KillSwitchResult> {
    const why = String(reason ?? '').trim() || 'kill switch engaged by the user'
    // A repair write, because the kill switch must engage even when the state file is damaged:
    // "could not read the state" is exactly when the user most needs trading stopped.
    writeState({ halted: true, haltReason: why, haltedOn: new Date().toISOString() }, { repair: true })
    let cancelled = 0
    let message = `Kill switch ON: ${why}. No new order can be prepared or sent until you clear it.`
    if (modeKeys(mode)) {
      try {
        const open = await this.client(mode).orders(mode, 'open', 500)
        for (const o of open) {
          try { await this.client(mode).cancelOrder(mode, o.id); cancelled++ } catch { /* record per-order failure below */ }
        }
        message += ` Cancelled ${cancelled} of ${open.length} open ${mode} order(s).`
      } catch (err) {
        message += ` Could not list open ${mode} orders: ${err instanceof Error ? err.message : String(err)}. Check the account manually.`
      }
    } else {
      message += ` No ${mode} key is stored, so there were no open orders to cancel.`
    }
    recordAudit({ stage: 'refused', mode, detail: `KILL SWITCH: ${why}; cancelled ${cancelled} open order(s)` })
    log().warn(`Broker: KILL SWITCH — ${message}`)
    return { ok: true, cancelled, halted: true, message }
  }

  clearKillSwitch(): KillSwitchResult {
    // An explicit repair: the user pressing "clear" is the one action allowed to rebuild a state
    // file that could not be read. Everything else refuses until the file is fixed.
    writeState({ halted: false, haltReason: null, haltedOn: null, lossHaltDay: null }, { repair: true })
    log().info('Broker: kill switch cleared by the user')
    return { ok: true, cancelled: 0, halted: false, message: 'Kill switch off and the daily loss halt cleared. New orders may be prepared again.' }
  }

  setLiveEnabled(enabled: boolean, confirmPhrase: string): { liveEnabled: boolean; message: string } {
    if (enabled && String(confirmPhrase ?? '').trim().toUpperCase() !== 'REAL MONEY') {
      throw new Error('to switch on real-money trading, type REAL MONEY in the confirmation box')
    }
    if (enabled && !keysFor('live')) throw new Error('add your live Alpaca key first — live trading cannot be switched on without one')
    writeState({ liveEnabled: !!enabled })
    log().warn(`Broker: live trading ${enabled ? 'ENABLED by the user' : 'disabled'}`)
    return {
      liveEnabled: !!enabled,
      message: enabled
        ? 'Live trading is ON. Every real order still needs your approval of that exact order, and the kill switch and limits still apply.'
        : 'Live trading is OFF. Paper orders keep working.',
    }
  }

  audit(limit = 100): OrderAuditEntry[] { return readAudit(limit) }

  /** Today's realized day P/L check, used by the strategy loop before it proposes anything. */
  today(): string { return tradingDay() }
}

let instance: BrokerService | null = null
export function broker(): BrokerService {
  return instance ??= new BrokerService()
}
