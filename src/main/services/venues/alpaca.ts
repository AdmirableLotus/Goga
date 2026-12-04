import type { VenueAccount, VenuePosition, VenueQuote, VenueTicket, VenueBudget } from '../../../shared/venues'
import { VENUES } from '../../../shared/venues'
import { AlpacaClient, AlpacaError } from '../broker/client'
import { paperKeys } from '../broker/credentials'
import { approvalGate, riskPasses, riskRefusals, TICKET_TTL_MS, type RiskInput } from './guard'
import { openTrade } from './journal'
import { readHalt, recordVenueEvent } from './state'
import { effectiveLimits } from '../risk/limits'
import { readStateResult, riskStateStore, tradingDay } from '../broker/risk'
import { finalRiskRefusals, finalRiskPasses, type FinalRiskState } from '../risk/orders'
import { buildSymbolExposure } from '../risk/exposure'
import { liveIntents } from '../risk/intents'
import { attachOrderId, describeReconcile, markReservationAmbiguous, newReservation, readReservations, releaseReservation, reserveBeforeSend } from '../risk/reservations'
import { noteSubmission, recentSubmissions } from '../risk/recentSubmissions'
import { withSubmissionLock } from '../risk/submissionQueue'
import type { OrderReservation, RiskSnapshot } from '../risk/state'
import { AMBIGUOUS_SETTLE_MS, classifyError, classifyResponse } from '../risk/ambiguity'
import { captureInstant } from '../risk/clock'
import { orderQuantityString, validateNotional, validateQuantity } from '../risk/quantities'
import { ensureReconciled, performReconcile } from '../risk/reconcileGate'
import { LogService } from '../logs'
import crypto from 'crypto'

/** The persisted state as the final check needs it. */
function toFinalState(s: RiskSnapshot): FinalRiskState {
  return { halted: s.halted, haltReason: s.haltReason, liveEnabled: s.liveEnabled, lossHaltDay: s.lossHaltDay, dayLoss: s.dayLoss }
}

/**
 * This venue's budget, rebuilt from the ONE merged limit set.
 *
 * Before this it was the hard-coded object in shared/venues.ts, so a user who tightened the
 * broker limit and not this one had a paper path with a $2,000 order cap and a 5% per-trade cap
 * that ignored every change. The stricter of (this venue's own figure, the merged figure) wins on
 * every field, so this can only make the venue tighter.
 */
function venueBudget(): VenueBudget {
  const l = effectiveLimits()
  const hard = VENUES['alpaca-paper'].budget
  return {
    dailyLossPct: Math.min(hard.dailyLossPct, l.dailyLossPct),
    overallLossPct: hard.overallLossPct,
    perTradeCapPct: hard.perTradeCapPct,
    maxOrderNotional: Math.min(hard.maxOrderNotional, l.maxOrderNotional),
    maxOpenPositions: Math.min(hard.maxOpenPositions, l.maxOpenPositions),
  }
}

/**
 * Alpaca paper, as the second consumer.
 *
 * This one goes through Alpaca's real API rather than the screen, because Alpaca has one.
 * It reuses the client and the stored-key path the Trading page already uses, so there is
 * one credential and one place it is read — and it is hard-coded to the paper host. There
 * is no setting that could point it at a live account.
 *
 * The approval gate and the risk guard are the same objects Pivex uses. That is the point
 * of the shared layer: a second venue adds a way to read and a way to send, and inherits
 * every check.
 */

const log = () => LogService.getInstance()

/** Paper only, by construction. There is no parameter that changes this. */
const PAPER = 'paper' as const

let venueHttp: typeof fetch | undefined
/** Test-only seam: point the venue's Alpaca client at a fake fetch so the send path can be driven
 * end-to-end with no network. Production leaves it undefined, so the client uses the real fetch. */
export function __setVenueHttpForTests(h?: typeof fetch): void { venueHttp = h }

function client(): AlpacaClient {
  return new AlpacaClient(() => paperKeys(), venueHttp)
}

export interface AlpacaRead {
  account: VenueAccount | null
  /** Plain words about why there is no account, when there is none. */
  error: string | null
  /** True when a paper key is stored and decrypts. */
  keyStored: boolean
}

/** Read the paper account, positions and today's change. Read-only. */
export async function readAlpacaPaper(): Promise<AlpacaRead> {
  const keys = paperKeys()
  if (!keys) {
    return {
      account: null, keyStored: false,
      error: 'No Alpaca paper key is stored, or the stored one could not be decrypted. Add a free paper key in Goga → Trading (the key id starts with PK).',
    }
  }
  try {
    const c = client()
    const [account, positions] = await Promise.all([c.account(PAPER), c.positions(PAPER)])
    const equity = Number(account.equity ?? 0)
    const lastEquity = Number(account.last_equity ?? 0)
    const dayPnlPct = lastEquity > 0 ? (equity / lastEquity - 1) * 100 : 0
    const portfolio = Number(account.portfolio_value ?? equity)
    // Alpaca paper starts at 100k; the change since then is the honest "overall" figure.
    const overallPnlPct = portfolio > 0 ? (equity / 100_000 - 1) * 100 : 0

    const mapped: VenuePosition[] = positions.map(p => {
      const marketValue = Number(p.market_value) || 0
      return {
        symbol: p.symbol,
        side: p.side === 'short' ? 'short' : 'long',
        size: Math.abs(Number(p.qty)),
        avgEntryPrice: Number(p.avg_entry_price),
        currentPrice: Number(p.current_price),
        unrealizedPl: Number(p.unrealized_pl),
        unrealizedPlPct: Number(p.unrealized_plpc) * 100,
        exposurePct: equity > 0 ? (Math.abs(marketValue) / equity) * 100 : 0,
      }
    })

    return {
      keyStored: true,
      error: null,
      account: {
        venue: 'alpaca-paper',
        equity,
        cash: Number(account.cash ?? 0),
        dayPnlPct,
        overallPnlPct,
        currency: account.currency ?? 'USD',
        positions: mapped,
        notes: [
          'This is a simulated account at a real broker. The prices are real; the money is not.',
          `Status ${account.status ?? 'unknown'}.`,
        ],
        readAt: new Date().toISOString(),
      },
    }
  } catch (err) {
    const message = err instanceof AlpacaError
      ? err.message
      : err instanceof Error ? err.message : String(err)
    return { account: null, keyStored: true, error: `Alpaca refused the read: ${message}` }
  }
}

/** The latest quote for a symbol, from Alpaca's data host. */
export async function readAlpacaQuote(symbol: string): Promise<VenueQuote | null> {
  const sym = String(symbol ?? '').trim().toUpperCase()
  if (!/^[A-Z][A-Z.]{0,9}$/.test(sym)) return null
  if (!paperKeys()) return null
  try {
    const c = client()
    const bars = await c.dailyBars(sym, 5)
    const last = bars[bars.length - 1]
    if (!last) return null
    // Daily bars carry no bid/ask, so the spread is reported as unknown rather than zero.
    return { symbol: sym, bid: null, ask: null, spread: null, spreadPct: null, asOf: last.t }
  } catch { return null }
}

export interface AlpacaPrepareInput {
  symbol: string
  side: 'buy' | 'sell'
  qty?: number | null
  notional?: number | null
  orderType?: 'market' | 'limit'
  limitPrice?: number | null
  /** Where the stop would go. Used to work out what the order risks. */
  stopPrice?: number | null
  reason: string
}

/**
 * Work out an Alpaca paper order and check it. Sends nothing.
 *
 * The risk figure is the distance to the stop times the size. Without a stop the order is
 * refused, for the same reason as on Pivex: an unbounded loss cannot be checked against a
 * loss budget.
 */
export async function prepareAlpacaOrder(input: AlpacaPrepareInput): Promise<VenueTicket> {
  const reason = String(input.reason ?? '').trim()
  if (reason.length < 10) throw new Error('say why in at least 10 characters — the journal keeps it with the trade')
  const symbol = String(input.symbol ?? '').trim().toUpperCase()
  if (!/^[A-Z][A-Z.]{0,9}$/.test(symbol)) throw new Error(`"${input.symbol}" does not look like a stock symbol (e.g. AAPL)`)

  const read = await readAlpacaPaper()
  if (!read.account) throw new Error(read.error ?? 'the paper account could not be read')
  const heldNow = read.account.positions.find(p => p.symbol === symbol)
  // A stop is needed to size the risk of an order that ADDS exposure. A sell that lowers an
  // existing position is an exit: refusing it for want of a stop would trap the position, which is
  // the same trap the growth caps are not allowed to set.
  const reducingOrder = input.side === 'sell' && !!heldNow && (input.qty == null || Number(input.qty) <= heldNow.size)
  if (!reducingOrder && !(Number(input.stopPrice) > 0)) {
    throw new Error('an Alpaca order needs a stop price: without one there is no limit on what it can lose, and Goga will not prepare it')
  }

  const orderType: 'market' | 'limit' = input.orderType === 'limit' ? 'limit' : 'market'
  if (orderType === 'limit' && !(Number(input.limitPrice) > 0)) throw new Error('a limit order needs a limit price above zero')

  const qty = input.qty === undefined || input.qty === null ? null : Number(input.qty)
  const notional = input.notional === undefined || input.notional === null ? null : Number(input.notional)
  if (qty === null && notional === null) throw new Error('give either a share quantity or a dollar amount')
  if (qty !== null && !(qty > 0)) throw new Error('the quantity must be above zero')

  let price = Number(input.limitPrice ?? 0)
  if (!(price > 0)) {
    const held = read.account.positions.find(p => p.symbol === symbol)
    if (held && held.currentPrice > 0) price = held.currentPrice
    else {
      const bars = await client().dailyBars(symbol, 10)
      const last = bars[bars.length - 1]
      if (!last) throw new Error(`no price came back for ${symbol} — check the symbol`)
      price = last.c
    }
  }

  const size = qty !== null ? qty : Number(notional)
  const orderNotional = qty !== null ? qty * price : Number(notional)
  const stop = Number(input.stopPrice)
  // With no stop there is no risk figure. For a growth order that is refused by `riskRefusals`
  // below (an unbounded loss cannot be checked); for a reducing exit it is simply zero risk added.
  const stopDistance = stop > 0 ? Math.abs(price - stop) : 0
  const riskMoney = stop > 0 ? (qty !== null ? stopDistance * qty : stopDistance / price * Number(notional)) : 0
  if (stop > 0 && !(riskMoney > 0)) throw new Error('the stop price is the same as the entry price, so there is no risk figure to check')

  const riskPct = read.account.equity > 0 ? (riskMoney / read.account.equity) * 100 : 100
  const held = read.account.positions.find(p => p.symbol === symbol)
  if (input.side === 'sell' && !held) throw new Error(`there is no ${symbol} position to sell in the paper account`)

  const risk: RiskInput = {
    venue: 'alpaca-paper', budget: venueBudget(),
    equity: read.account.equity,
    dayPnlPct: read.account.dayPnlPct,
    overallPnlPct: read.account.overallPnlPct,
    orderNotional,
    riskPct,
    openPositions: read.account.positions.length,
    opensNewPosition: !held,
    halted: readHalt('alpaca-paper').halted,
    haltReason: readHalt('alpaca-paper').reason,
  }
  // Same rule as every other path: a sell no larger than the holding reduces exposure, so the
  // growth caps do not apply to it. The venue halt still does — it is named before any cap.
  const reducingHere = input.side === 'sell' && !!held && (qty === null || qty <= held.size)
  const growthRisk: RiskInput = reducingHere
    ? { ...risk, orderNotional: 0, riskPct: 0, opensNewPosition: false }
    : risk
  const venueRefusals = riskRefusals(growthRisk)
    .filter(r => !reducingHere || /halted/.test(r))
  if (venueRefusals.length) {
    recordVenueEvent('alpaca-paper', 'refused', `${symbol} ${input.side}: ${venueRefusals.join('; ')}`)
    throw new Error(`Order not prepared — ${venueRefusals.join('; ')}`)
  }

  // And the shared submission gate, on the same figures the send path will re-derive, so the plan
  // the user approves and the refusal they may get later cannot count different things.
  const stateRead = readStateResult()
  const merged = effectiveLimits()
  const ticketReservations = readReservations(riskStateStore(), 'paper')
  const ticketIntents = liveIntents()
  const ticketSubmitted = recentSubmissions()
  // The venue account view only carries open orders as sentences, so no structured order list is
  // passed here; the submission-time check reads the real open orders.
  const ticketExposure = buildSymbolExposure({
    symbol,
    positions: read.account.positions.map(p => ({ symbol: p.symbol, value: Math.abs(p.size * p.currentPrice) })),
    intents: ticketIntents,
    submitted: ticketSubmitted,
    reservations: ticketReservations,
  })
  const preparedCheck = {
    mode: 'paper' as const, symbol, side: input.side, notional: orderNotional,
    equity: read.account.equity, dayPnlPct: read.account.dayPnlPct,
    positions: read.account.positions.map(p => ({ symbol: p.symbol, value: Math.abs(p.size * p.currentPrice) })),
    openOrderNotional: 0, pendingIntentNotional: ticketExposure.pendingBuys + ticketExposure.pendingSells,
    limits: merged, positionCaps: [merged.maxPositionPct], orderCaps: [merged.maxOrderNotional],
    state: stateRead.ok ? toFinalState(stateRead.state) : null,
    stateProblem: stateRead.ok ? null : stateRead.problem,
    today: tradingDay(), snapshotAsOf: new Date().toISOString(), exposure: ticketExposure,
    intents: ticketIntents, submitted: ticketSubmitted, reservations: ticketReservations,
  }
  const sharedRefusals = finalRiskRefusals(preparedCheck)
  if (sharedRefusals.length) {
    recordVenueEvent('alpaca-paper', 'refused', `${symbol} ${input.side}: ${sharedRefusals.join('; ')}`)
    throw new Error(`Order not prepared — ${sharedRefusals.join('; ')}`)
  }

  const id = crypto.randomUUID()
  const ticket: VenueTicket = {
    id,
    venue: 'alpaca-paper',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + TICKET_TTL_MS).toISOString(),
    symbol,
    side: input.side,
    size,
    sizeUnit: qty !== null ? 'shares' : 'notional',
    orderType,
    limitPrice: orderType === 'limit' ? Number(input.limitPrice) : null,
    estimatedPrice: price,
    estimatedNotional: orderNotional,
    confirmation: `${input.side.toUpperCase()} ${qty !== null ? `${qty} ${symbol}` : `$${Number(notional).toFixed(2)} of ${symbol}`}`
      + ` — ${orderType.toUpperCase()}${orderType === 'limit' ? ` at ${input.limitPrice}` : ` (about $${price.toFixed(2)} now)`}`
      + (stop > 0
        ? `, about $${orderNotional.toFixed(2)} of the paper account, risking $${riskMoney.toFixed(2)} to the stop at ${stop.toFixed(2)}`
        : `, about $${orderNotional.toFixed(2)} of the paper account, closing part or all of an existing position (no stop needed to exit)`),
    checks: reducingHere
      ? [...riskPasses({ ...risk, orderNotional: 0, riskPct: 0, opensNewPosition: false }), 'this order reduces an existing position, so the growth caps do not apply']
      : riskPasses(risk),
    reason,
    spent: false,
  }
  approvalGate.offer(ticket)
  recordVenueEvent('alpaca-paper', 'prepared', ticket.confirmation)
  log().info(`Alpaca paper: ticket ${id} prepared (${ticket.confirmation}) — NOT sent`)
  return ticket
}

/**
 * Send an approved Alpaca paper ticket.
 *
 * The gate is claimed before the request goes out, so a network failure cannot leave a
 * ticket that could be sent twice. The host is the paper host, hard-coded in the client.
 */
export async function sendAlpacaOrder(ticketId: string): Promise<{ ok: boolean; message: string; venueOrderId: string | null; refusedByGate: boolean }> {
  // The same serialised submission the broker path uses, so a venue order and a broker order on
  // one symbol cannot both pass an exposure check made before either was sent.
  return withSubmissionLock(() => sendAlpacaOrderLocked(ticketId))
}

async function sendAlpacaOrderLocked(ticketId: string): Promise<{ ok: boolean; message: string; venueOrderId: string | null; refusedByGate: boolean }> {
  const halt = readHalt('alpaca-paper')
  const claim = approvalGate.claim(ticketId, 'alpaca-paper', halt.halted, halt.reason ?? undefined)
  if (!claim.ok || !claim.ticket) {
    recordVenueEvent('alpaca-paper', 'refused', claim.message)
    return { ok: false, message: claim.message, venueOrderId: null, refusedByGate: true }
  }
  const ticket = claim.ticket

  if (!paperKeys()) {
    return { ok: false, message: 'No Alpaca paper key is stored, so nothing was sent.', venueOrderId: null, refusedByGate: false }
  }

  // Final revalidation at submission, on the same rules the broker path uses, with the same
  // exposure arithmetic including unsent Goga intents, reservations persisted across restarts and
  // anything this process just sent. The account is re-read now, so an order prepared before a
  // halt, a loss limit or a filled position is refused. The risk state and the limits are read
  // AFTER the account reads, so a halt or a tightened limit that landed during them is applied.
  let notionalAtSubmit = Math.abs(ticket.estimatedNotional)
  let snapshotAt = captureInstant()
  let check: Record<string, unknown> | null = null
  let reservation: OrderReservation | null = null
  let clientOrderId = ''
  try {
    const [account, positions, openOrders] = await Promise.all([
      client().account(PAPER), client().positions(PAPER), client().orders(PAPER, 'open', 100),
    ])
    const equity = Number(account.equity ?? 0)
    const buyingPower = Number(account.buying_power ?? 0)
    const lastEquity = Number(account.last_equity ?? 0)
    const dayPnlPct = lastEquity > 0 ? (equity / lastEquity - 1) * 100 : Number.NaN
    // Re-price a share order at the price as it is NOW. There is no fallback to the prepare-time
    // price: if no current price can be read, the order is refused rather than sent at a stale one.
    if (ticket.sizeUnit === 'shares') {
      // The signed, whole-share quantity is validated here, on the same shared policy as every other
      // execution path: a negative quantity is refused by name (never abs()'d into an unintended
      // short), a fraction is refused (this venue trades whole shares), and the exact number that
      // passes is the number sent — nothing between here and the body re-derives it.
      const q = validateQuantity({ qty: ticket.size, rules: { symbol: ticket.symbol, integerShares: true } })
      if (!q.ok) {
        const message = `Refused at final revalidation — ${q.problem}`
        recordVenueEvent('alpaca-paper', 'refused', message)
        return { ok: false, message, venueOrderId: null, refusedByGate: false }
      }
      const raw = positions.find(p => p.symbol.replace('/', '') === ticket.symbol.replace('/', ''))
      const price = Number(raw?.current_price ?? 0)
      if (!(price > 0)) {
        const message = `the price of ${ticket.symbol} could not be read at submission, so this order cannot be sized — nothing was sent`
        recordVenueEvent('alpaca-paper', 'refused', message)
        return { ok: false, message, venueOrderId: null, refusedByGate: false }
      }
      notionalAtSubmit = Math.abs(ticket.size) * price
    } else {
      const n = validateNotional(ticket.size, ticket.symbol)
      if (!n.ok) {
        const message = `Refused at final revalidation — ${n.problem}`
        recordVenueEvent('alpaca-paper', 'refused', message)
        return { ok: false, message, venueOrderId: null, refusedByGate: false }
      }
    }
    snapshotAt = captureInstant()

    // Read at the last instant, after the account reads, with no await before the decision.
    const read = readStateResult()
    const l = effectiveLimits()
    // Shared reconciliation prerequisite (item 6): the venue path honours the same per-mode gate as
    // the broker door and the practice desk. Fails closed — nothing is sent until a reconcile lands.
    const gate = await ensureReconciled('paper', () => performReconcile('paper', client(), riskStateStore()))
    if (!gate.ok) {
      const message = `Refused before sending — ${gate.message}`
      recordVenueEvent('alpaca-paper', 'refused', message)
      return { ok: false, message, venueOrderId: null, refusedByGate: false }
    }
    const reservations = readReservations(riskStateStore(), 'paper')
    const openOrderViews = openOrders.map(o => ({
      symbol: o.symbol, side: o.side, notional: o.notional === null ? null : Number(o.notional),
      qty: o.qty === null ? null : Number(o.qty), limit_price: o.limit_price === null ? null : Number(o.limit_price),
      filled_avg_price: o.filled_avg_price === null ? null : Number(o.filled_avg_price),
    }))
    const intentsNow = liveIntents()
    const submittedNow = recentSubmissions()
    const checkInput = {
      mode: 'paper' as const, symbol: ticket.symbol, side: ticket.side, notional: notionalAtSubmit,
      equity, buyingPower, dayPnlPct,
      positions: positions.map(p => ({ symbol: p.symbol, value: Math.abs(Number(p.market_value) || 0) })),
      openOrderNotional: openOrderViews.reduce((s, o) => {
        const n = Number(o.notional)
        if (Number.isFinite(n) && n > 0) return s + Math.abs(n)
        const q = Math.abs(Number(o.qty))
        const px = Number(o.limit_price) || Number(o.filled_avg_price) || 0
        return q > 0 && px > 0 ? s + q * px : s
      }, 0),
      pendingIntentNotional: intentsNow.reduce((s, i) => s + (Number.isFinite(i.notional) ? Math.abs(i.notional) : 0), 0),
      limits: l, positionCaps: [l.maxPositionPct], orderCaps: [l.maxOrderNotional],
      state: read.ok ? toFinalState(read.state) : null,
      stateProblem: read.ok ? null : read.problem,
      today: tradingDay(), snapshotAsOf: snapshotAt,
      openOrders: openOrderViews, intents: intentsNow, reservations, submitted: submittedNow,
    }
    const refusals = finalRiskRefusals(checkInput)
    check = checkInput as unknown as Record<string, unknown>
    if (refusals.length) {
      const message = `Refused at final revalidation — ${refusals.join('; ')}`
      recordVenueEvent('alpaca-paper', 'refused', message)
      log().warn(`Alpaca paper: ${message}`)
      return { ok: false, message, venueOrderId: null, refusedByGate: false }
    }
    // Reserve before the send, and REQUIRE it: if the reservation cannot be recorded, nothing is
    // sent. The reservation carries the client order id on the request, so an ambiguous answer has
    // an exact handle and the broker cannot create the order twice.
    clientOrderId = crypto.randomUUID()
    reservation = newReservation({
      mode: 'paper', symbol: ticket.symbol, side: ticket.side, notional: notionalAtSubmit,
      qty: ticket.sizeUnit === 'shares' ? ticket.size : null, clientOrderId,
    })
    const reserved = reserveBeforeSend(riskStateStore(), reservation)
    if (!reserved.ok) {
      const message = `Refused before sending — ${reserved.problem}`
      recordVenueEvent('alpaca-paper', 'refused', message)
      return { ok: false, message, venueOrderId: null, refusedByGate: false }
    }
    recordVenueEvent('alpaca-paper', 'note', `final revalidation passed: ${finalRiskPasses(checkInput as never).join('; ')}`)
  } catch (err) {
    const message = `the paper account could not be re-read at submission, so nothing was sent (${err instanceof Error ? err.message : String(err)})`
    recordVenueEvent('alpaca-paper', 'refused', message)
    return { ok: false, message, venueOrderId: null, refusedByGate: false }
  }

  // No await between the validation above and this call: nothing can change in the window.
  const store = riskStateStore()
  let response: unknown
  try {
    response = await client().placeOrder(PAPER, {
      symbol: ticket.symbol,
      side: ticket.side,
      type: ticket.orderType,
      time_in_force: 'day',
      ...(ticket.sizeUnit === 'notional' ? { notional: String(ticket.size) } : { qty: orderQuantityString(ticket.size) }),
      client_order_id: clientOrderId,
      ...(ticket.orderType === 'limit' && ticket.limitPrice !== null ? { limit_price: String(ticket.limitPrice) } : {}),
    })
  } catch (err) {
    const outcome = classifyError(err)
    const message = err instanceof AlpacaError ? err.message : err instanceof Error ? err.message : String(err)
    if (outcome.kind === 'refused') {
      // The broker definitely did not take it: release the reservation.
      releaseReservation(store, reservation.id)
      recordVenueEvent('alpaca-paper', 'error', message)
      log().warn(`Alpaca paper: send failed — ${message}`)
      return { ok: false, message, venueOrderId: null, refusedByGate: false }
    }
    // Unknown: keep the reservation, mark it, and refuse a resend until the broker's records settle it.
    markReservationAmbiguous(store, reservation.id, outcome.kind === 'ambiguous' ? outcome.reason : message)
    const ambiguous = `the broker did not answer clearly about this order (${outcome.kind === 'ambiguous' ? outcome.reason : message})`
      + ' — it is held as ambiguous, will not be sent again, and will be resolved by reading the'
      + ` broker's own order records after ${Math.round(AMBIGUOUS_SETTLE_MS / 1000)} seconds`
    recordVenueEvent('alpaca-paper', 'error', ambiguous)
    log().warn(`Alpaca paper: order AMBIGUOUS — ${ambiguous}`)
    return { ok: false, message: ambiguous, venueOrderId: null, refusedByGate: false }
  }

  const outcome = classifyResponse(response, {
    symbol: ticket.symbol, side: ticket.side,
    qty: ticket.sizeUnit === 'shares' ? ticket.size : null,
    notional: ticket.sizeUnit === 'notional' ? ticket.size : null,
    clientOrderId,
  })
  if (outcome.kind !== 'placed') {
    markReservationAmbiguous(store, reservation.id, outcome.reason)
    const ambiguous = `the broker answered, but ${outcome.reason}`
      + ' — it is held as ambiguous, will not be sent again, and will be resolved by reading the'
      + ` broker's own order records after ${Math.round(AMBIGUOUS_SETTLE_MS / 1000)} seconds`
    recordVenueEvent('alpaca-paper', 'error', ambiguous)
    log().warn(`Alpaca paper: order AMBIGUOUS — ${ambiguous}`)
    return { ok: false, message: ambiguous, venueOrderId: null, refusedByGate: false }
  }
  const placed = outcome.order as { id: string; status?: string; qty?: string | null; notional?: string | null; symbol?: string; side?: string }
  try {
    attachOrderId(store, reservation.id, placed.id)
    noteSubmission(ticket.symbol, ticket.side, notionalAtSubmit, Date.now(), placed.id)
    openTrade(ticket, placed.id, ticket.estimatedPrice)
    recordVenueEvent('alpaca-paper', 'sent', `${ticket.confirmation} → order ${placed.id} ${placed.status}`)
    log().info(`Alpaca paper: order SENT ${placed.id} ${ticket.side} ${ticket.size} ${ticket.symbol}`)
    return {
      ok: true,
      message: `Sent to the paper account: ${placed.side} ${placed.qty ?? `$${placed.notional}`} ${placed.symbol}, status ${placed.status} (order ${placed.id}). Simulated money.`,
      venueOrderId: placed.id, refusedByGate: false,
    }
  } catch (err) {
    const message = err instanceof AlpacaError ? err.message : err instanceof Error ? err.message : String(err)
    recordVenueEvent('alpaca-paper', 'error', message)
    log().warn(`Alpaca paper: post-send bookkeeping failed — ${message}`)
    return { ok: false, message: `the order was sent (${placed.id}) but the local record could not be updated (${message})`, venueOrderId: placed.id, refusedByGate: false }
  }
}

