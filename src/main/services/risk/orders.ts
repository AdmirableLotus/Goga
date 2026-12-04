import type { RiskLimitsView } from '../../../shared/broker'
import { ageOf, captureInstant, parseInstant, type Instant } from './clock'
import {
  bareSymbol, buildSymbolExposure, committedBefore, committedSymbols, describeExposure, isReducing,
  projectedExposure, sellableRemaining, sellableShares, sellsCommitted, type ExposureOrder, type ExposurePosition,
  type SymbolExposure,
} from './exposure'
import { validateQuantity } from './quantities'
import type { OrderReservation, PersistedIntent } from './state'

/**
 * The last check before an order is submitted — the one place the rules live.
 *
 * `prepareOrder` checks an order when it is worked out; that can be minutes before the user
 * approves it, and the account moves in between. This module re-derives every condition from the
 * state as it is at submission time and refuses the order if anything no longer holds.
 *
 * It is pure: the caller passes what it just read. Every path that can reach a broker calls this
 * immediately before its network call, with no `await` in between (see services/risk/submissionQueue.ts
 * for how the read-decide-send sequence is also serialised so two orders cannot both pass).
 *
 * Three rules govern the shape of every refusal here:
 *
 *   1. **Anything unreadable, absent, stale or not a number is a refusal by name.** A NaN equity, a
 *      zero price, a missing buying power, a working order whose size cannot be worked out, a
 *      reservation with no usable time, an account read older than `SNAPSHOT_STALE_MS`: each is a
 *      sentence about that exact field, never a quiet zero and never a pass. An order of unknown
 *      size must not read as harmless.
 *
 *   2. **Everything already committed on a symbol is counted before this order.** The held
 *      position, buy orders working at the broker, unsent intents, orders just sent and
 *      reservations persisted across restarts all count against the per-symbol cap and the
 *      position-slot limit. Sells already working, unsent or reserved count against the holding, so
 *      two overlapping sells cannot together exceed it.
 *
 *   3. **A position-reducing exit is judged differently from growth — but only against the growth
 *      caps.** The per-order, per-position and position-slot caps exist to stop exposure growing; a
 *      sell that lowers exposure cannot be trapped by them. The kill switch and the daily loss
 *      limit still apply to it: the user approved an exemption from the growth caps, not from those
 *      two. `isReducing` is the exact test, and it never treats a sell larger than the selling
 *      room — a new short — as a reduction.
 */

/**
 * How old a market/account read may be and still be trusted for a submission.
 *
 * Sixty seconds: longer than any of the reads these paths make, short enough that an order cannot
 * be judged against an account that has moved. A snapshot older than this is refused by name with
 * its age, so the next step (read again) is obvious.
 */
export const SNAPSHOT_STALE_MS = 60_000

export interface FinalPosition {
  symbol: string
  /** Absolute market value held. */
  value: number
  /** SIGNED shares held (long +, short −), when the path can supply them, for share-based eligibility. */
  shares?: number
}

export interface FinalRiskState {
  halted: boolean
  haltReason: string | null
  liveEnabled: boolean
  /** The trading day on which the daily loss limit was hit, if any. */
  lossHaltDay: string | null
  /** Realised result for one trading day, when one is recorded. */
  dayLoss: { day: string; realizedPnl: number } | null
}

export interface FinalCheckInput {
  mode: 'paper' | 'live'
  symbol: string
  side: 'buy' | 'sell'
  /** The dollar value this order commits, as re-priced at submission time. */
  notional: number
  /** Account equity read now. */
  equity: number
  /** Today's change as a percent, from last_equity, read now. */
  dayPnlPct: number
  /** Every position held now. */
  positions: FinalPosition[]
  /** Value of orders already sitting at the broker and not yet filled. */
  openOrderNotional: number
  /** Value of Goga intents that are prepared or approved but not yet sent. */
  pendingIntentNotional: number
  limits: RiskLimitsView
  /**
   * Every per-position cap in force, in percent. More than one when two settings could disagree;
   * the order must satisfy all of them, so a stricter source is never overruled by a looser one.
   */
  positionCaps: number[]
  /** Every per-order cap in force, in dollars. The order must satisfy the strictest of them. */
  orderCaps?: number[]
  state: FinalRiskState | null
  /** Set when the risk state could not be read. Its presence alone is a refusal. */
  stateProblem?: string | null
  /** Today's local calendar day, in the reckoning the daily loss limit uses. */
  today: string

  // ── everything below is optional so a caller with less context still fails safe ──────────

  /** Cash available to buy with, read now. A buy above it is refused rather than left to the broker. */
  buyingPower?: number
  /** The mark/last price used to value this order. A zero or negative price is refused by name. */
  price?: number
  /**
   * When the account/positions read that produced this input was taken. Required by the gate.
   * A full ISO-8601 UTC instant, or an `Instant` from `captureInstant` (which carries a monotonic
   * reading so a wall-clock jump cannot change its age).
   */
  snapshotAsOf?: string | Instant
  /** The clock to measure staleness against. Defaults to now. */
  now?: Date
  /** The monotonic reading for `now`, when the caller took one. Defaults to `monotonicMs()`. */
  nowMono?: number
  /**
   * The share quantity this order carries, when it is a share order. Validated here as a signed,
   * whole-share quantity, so a negative, zero or fractional size cannot reach the send.
   */
  qty?: number | null
  /** True when the venue only accepts whole shares. Defaults to true for stocks. */
  integerShares?: boolean
  /** True when `positions` carry SIGNED `shares`, so sell eligibility is judged by share quantity. */
  sharesKnown?: boolean
  /**
   * The id of the intent being submitted, when there is one. A reservation already holding this
   * intent means the order was already submitted (or its outcome is unknown) and this is a
   * duplicate — refused by name.
   */
  intentId?: string | null
  /**
   * What is already committed on this symbol. When given, it is the authority for the per-symbol
   * cap. When absent, it is built from `positions` + `openOrders` + `intents` + `pendingIntentNotional`.
   */
  exposure?: SymbolExposure
  /** Working orders as read, so the exposure can be built when `exposure` is not passed. */
  openOrders?: ExposureOrder[]
  /** Persisted intents, so the exposure can be built when `exposure` is not passed. */
  intents?: PersistedIntent[]
  /** Submissions Goga just made that the broker list may not show yet. */
  submitted?: { symbol: string; side: 'buy' | 'sell'; notional: number }[]
  /** Order reservations persisted across restarts, counted against the symbol and the slots. */
  reservations?: OrderReservation[]
  /** Position quantity and percent, when the caller has them. Validated when present. */
  positionDetail?: { symbol: string; qty: number; exposurePct: number }[]
}

const money = (n: number) => `$${n.toFixed(2)}`
const halfUp = (n: number) => Math.round(n * 100) / 100
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

/**
 * The exposure used for the per-symbol cap. Built from whatever the caller passed; a caller that
 * passes nothing still gets a figure from positions, the pending-intent total and the reservations.
 */
export function exposureFor(input: FinalCheckInput): SymbolExposure {
  if (input.exposure) return input.exposure
  const intents: PersistedIntent[] = input.intents ?? (
    // No intent list given: the caller handed us one aggregate figure. Attribute it to this symbol,
    // which is the conservative reading — it can only make this order look larger.
    input.pendingIntentNotional > 0
      ? [{ id: 'aggregate', mode: input.mode, symbol: input.symbol, side: 'buy', notional: input.pendingIntentNotional, createdAt: '', expiresAt: '', spent: false }]
      : []
  )
  const sharesKnown = input.sharesKnown ?? input.positions.some(p => p.shares !== undefined)
  return buildSymbolExposure({
    symbol: input.symbol,
    positions: input.positions.map(p => ({ symbol: p.symbol, value: p.value, shares: p.shares })),
    orders: input.openOrders,
    intents,
    submitted: input.submitted,
    reservations: input.reservations,
    sharesKnown,
  })
}

/**
 * Every input that is missing, not a number, impossible, or too old — each named, in plain words.
 * A non-empty result means the order cannot be judged and must not be sent.
 */
export function validateRiskInputs(input: FinalCheckInput): string[] {
  const out: string[] = []
  const now = input.now ?? new Date()
  const nowInstant = captureInstant(now, input.nowMono)

  // The snapshot's age. An account read from a minute ago is not the account.
  //
  // Measured through `ageOf`, which uses the monotonic clock when the caller supplied an
  // `Instant` and refuses a timestamp from the future outright. A wall clock that jumped
  // backwards used to make `now - at` negative; a negative age is not greater than the staleness
  // bound, so a stale snapshot read as fresh and the order went out against it.
  if (input.snapshotAsOf === undefined || input.snapshotAsOf === null
    || (typeof input.snapshotAsOf === 'string' && input.snapshotAsOf.trim() === '')) {
    out.push('no time is given for the account read, so its age cannot be checked and the figures cannot be trusted')
  } else {
    const age = ageOf(input.snapshotAsOf, { now: nowInstant, staleMs: SNAPSHOT_STALE_MS, what: 'the account read' })
    if (!age.ok) {
      if (age.problem === 'unreadable') {
        const shown = typeof input.snapshotAsOf === 'string' ? input.snapshotAsOf : input.snapshotAsOf.iso
        out.push(`the time of the account read could not be read ("${shown}"), so the figures cannot be trusted`)
      } else if (age.problem === 'future') {
        out.push(
          `the account read is stamped ${Math.round(-age.ageMs / 1000)} seconds in the future, which means the clock moved backwards`
          + ' or the stamp is wrong — the figures cannot be trusted against it',
        )
      } else {
        out.push(`the account figures are ${Math.round(age.ageMs / 1000)} seconds old, past the ${Math.round(SNAPSHOT_STALE_MS / 1000)}-second limit, so they are too old to judge an order against — read the account again`)
      }
    }
  }

  // The share quantity, validated once as a signed, whole-share number. The number that passes
  // here is the number the send path writes into the order body; nothing rounds it afterwards.
  if (input.qty !== undefined && input.qty !== null) {
    const q = validateQuantity({
      qty: input.qty,
      rules: { symbol: bareSymbol(input.symbol), integerShares: input.integerShares ?? true },
    })
    if (!q.ok) out.push(q.problem)
  }

  // Equity.
  if (!finite(input.equity)) out.push('the account equity is not a number, so the position limits cannot be checked')
  else if (input.equity <= 0) out.push('the account equity could not be read just now, so the position limits cannot be checked')

  // Buying power, when the caller knows it.
  if (input.buyingPower !== undefined) {
    if (!finite(input.buyingPower)) out.push('the buying power is not a number, so the order cannot be shown to be affordable')
    else if (input.buyingPower < 0) out.push('the buying power is negative, which is impossible, so the order cannot be shown to be affordable')
  }

  // Price, when the caller knows it.
  if (input.price !== undefined) {
    if (!finite(input.price)) out.push('the price used to value this order is not a number')
    else if (input.price <= 0) out.push('the price used to value this order is zero or negative, so its size is unknown')
  }

  // Daily change.
  if (!finite(input.dayPnlPct)) out.push("today's change is not a number, so the daily loss limit cannot be checked")

  // Positions: each value must be a real, non-negative number.
  for (const p of input.positions) {
    if (!finite(p.value)) { out.push(`the value of the ${p.symbol} position is not a number, so the exposure on that symbol is unknown`); continue }
    if (p.value < 0) out.push(`the value of the ${p.symbol} position is negative, which is impossible, so the exposure on that symbol is unknown`)
  }
  for (const d of input.positionDetail ?? []) {
    if (!finite(d.qty)) out.push(`the quantity held of ${d.symbol} is not a number`)
    if (!finite(d.exposurePct)) out.push(`the exposure percent of ${d.symbol} is not a number`)
  }

  // The aggregate figures the caller computed.
  if (!finite(input.notional)) out.push('this order has no computable dollar value')
  if (!finite(input.openOrderNotional) || input.openOrderNotional < 0) out.push('the value of orders already working at the broker is not a usable number')
  if (!finite(input.pendingIntentNotional) || input.pendingIntentNotional < 0) out.push('the value of unsent orders is not a usable number')

  // The exposure on this symbol. Every part of it is a number, or the order cannot be judged.
  const exposure = exposureFor(input)
  if (!finite(exposure.held)) out.push(`the held value on ${bareSymbol(input.symbol)} is not a number, so the exposure on that symbol is unknown`)
  else if (exposure.held < 0) out.push(`the held value on ${bareSymbol(input.symbol)} is negative, which is impossible, so the exposure on that symbol is unknown`)
  const label: Record<string, string> = {
    workingBuys: 'working buys', pendingBuys: 'unsent buys', submittedBuys: 'just-sent buys', reservedBuys: 'reservations',
    workingSells: 'working sells', pendingSells: 'unsent sells', reservedSells: 'reserved sells',
  }
  for (const [field, name] of Object.entries(label)) {
    const v = (exposure as unknown as Record<string, unknown>)[field]
    if (!finite(v)) out.push(`the exposure figure for ${name} on ${bareSymbol(input.symbol)} is not a number, so nothing can be counted against the limit`)
    else if ((v as number) < 0) out.push(`the exposure figure for ${name} on ${bareSymbol(input.symbol)} is negative, which is impossible`)
  }
  for (const u of exposure.unknownOrders ?? []) {
    out.push(`the size of ${u} could not be worked out, so what is already committed on ${bareSymbol(input.symbol)} is unknown`)
  }

  // Working orders the caller listed separately: each must have a size, or be named.
  for (const o of input.openOrders ?? []) {
    if (!sameSymbolLoose(o.symbol, input.symbol)) continue
    const n = Number(o.notional)
    const q = Math.abs(Number(o.qty))
    const px = Number(o.limit_price) || Number(o.filled_avg_price) || 0
    const usable = (Number.isFinite(n) && n > 0) || (Number.isFinite(q) && q > 0 && px > 0)
    if (!usable && !(exposure.unknownOrders ?? []).length) {
      out.push(`the size of a working ${String(o.side ?? 'buy')} order on ${bareSymbol(input.symbol)} could not be worked out, so what is already committed there is unknown`)
    }
  }

  // Unsent orders: each must carry a usable value, or be named.
  for (const i of input.intents ?? []) {
    if (!i || i.spent) continue
    const v = Number(i.notional)
    if (!finite(v) || v <= 0) out.push(`the unsent order ${i.id || '(no id)'} has no usable dollar value, so it cannot be counted against the limit`)
  }

  // Reservations: a usable value and a readable time, or a named refusal.
  for (const r of input.reservations ?? []) {
    if (!r) continue
    const v = Number(r.notional)
    if (!finite(v) || v <= 0) out.push(`the reservation ${r.id || '(no id)'} has no usable dollar value, so it cannot be counted against the limit`)
    // An ambiguous reservation is deliberately held past the staleness bound: it is waiting on the
    // broker's records, not on a wall clock. It is still COUNTED (conservatively) and is still
    // refused as a duplicate if its intent is resubmitted; the age bound would only block the whole
    // account for a reason that reading the broker fixes.
    if (r.state === 'ambiguous') continue
    // A held reservation is a DURABLE commitment: a working GTC/limit order can sit at the broker
    // for hours, so its age is NOT bounded by the account-snapshot staleness window — bounding it
    // there would let one long-lived working order refuse every new order after 60 seconds. Its age
    // is still checked for INTEGRITY (an unreadable or future time means the clock moved and the
    // reservation cannot be trusted); its lifetime is governed by reconciliation against the broker,
    // not by a wall clock here.
    const age = ageOf(r.at, { now: nowInstant, staleMs: Number.POSITIVE_INFINITY, what: `the reservation ${r.id || '(no id)'}` })
    if (!age.ok) {
      if (age.problem === 'future') {
        out.push(
          `the reservation ${r.id || '(no id)'} is stamped in the future, so the clock moved backwards`
          + ' or its time is wrong and it cannot be trusted',
        )
      } else {
        out.push(`the reservation ${r.id || '(no id)'} has a time that could not be read, so its age is unknown`)
      }
    }
  }

  // A duplicate of the same intent. A reservation already holding this intent means the order was
  // submitted once, or its outcome is UNKNOWN — either way a second submission is refused by name
  // rather than sent as a second order.
  if (input.intentId) {
    const held = (input.reservations ?? []).find(r => r && r.intentId === input.intentId)
    if (held) {
      out.push(held.state === 'ambiguous'
        ? `this order's earlier submission is still unknown (${held.ambiguousReason ?? 'no answer from the broker'}), so it must not be sent again — it will be resolved by reading the broker's own order records`
        : `this order was already submitted (reservation ${held.id}), so sending it again would place a duplicate`)
    }
  }

  // The limits themselves. A NaN limit would let anything through.
  const l = input.limits
  if (!l || typeof l !== 'object') { out.push('the risk limits could not be read, so no order can be judged') }
  else {
    if (!finite(l.maxPositionPct) || l.maxPositionPct <= 0) out.push('the per-position limit is not a usable number')
    if (!finite(l.maxOpenPositions) || l.maxOpenPositions <= 0) out.push('the position-slot limit is not a usable number')
    if (!finite(l.maxOrderNotional) || l.maxOrderNotional <= 0) out.push('the per-order limit is not a usable number')
    if (!finite(l.dailyLossPct) || l.dailyLossPct < 0) out.push('the daily loss limit is not a usable number')
  }
  for (const c of input.positionCaps ?? []) {
    if (!finite(c) || c <= 0) out.push('one of the per-position limits in force is not a usable number')
  }
  for (const c of input.orderCaps ?? []) {
    if (!finite(c) || c <= 0) out.push('one of the per-order limits in force is not a usable number')
  }

  // The kill switch must be a definite answer, not a missing field.
  if (input.state && typeof input.state.halted !== 'boolean') out.push('the risk state does not say whether trading is halted, so no order can be judged')

  return [...new Set(out)]
}

const sameSymbolLoose = (a: unknown, b: unknown) => bareSymbol(String(a ?? '')) === bareSymbol(String(b ?? ''))

/** Every reason this order may not be submitted right now. Empty means it may. */
export function finalRiskRefusals(input: FinalCheckInput): string[] {
  const out: string[] = []

  // 1. The risk state itself. An unreadable state is a refusal, not a default.
  if (input.stateProblem) {
    out.push(`Goga's risk state could not be read (${input.stateProblem}), so no order can be submitted safely`)
  }
  const state = input.state
  if (!state) {
    out.push('Goga has no readable risk state, so it cannot tell whether trading is halted and will not submit')
    return out
  }

  // 2. Every input validated. A bad input means the order cannot be judged at all.
  const invalid = validateRiskInputs(input)
  if (invalid.length) return [...new Set([...out, ...invalid])]

  // 3. The kill switch and the live switch, as they are NOW. The kill switch stops exits too:
  //    it is the user's hard stop, and nothing in this file can overrule it.
  if (state.halted) {
    out.push(`the kill switch is on${state.haltReason ? ` (${state.haltReason})` : ''} — clear it in Goga → Trading first`)
  }
  if (input.mode === 'live' && !state.liveEnabled) {
    out.push('live trading is switched off, so no real-money order can be sent')
  }
  if (out.length) return [...new Set(out)]

  // 4. The order must have a usable value, and the account a usable equity.
  if (!(input.notional > 0)) {
    out.push(`this order has no computable dollar value at ${money(input.notional)}`)
    return [...new Set(out)]
  }

  const exposure = exposureFor(input)
  const before = committedBefore(exposure)
  const after = projectedExposure(exposure, input.side, input.notional)
  const reducing = isReducing(exposure, input.side, input.notional, input.qty)

  // 5. A sell that would take more than the selling room, or sell a symbol with nothing held, is a
  //    short — not an exit. It is refused by name here, rather than being judged as growth and
  //    quietly sent, which is how an accidental short used to happen. This runs whether or not the
  //    order is reducing, because "not reducing" is exactly the case that opens a short.
  if (input.side === 'sell' && !reducing) {
    const useShares = exposure.sharesKnown && input.qty !== null && input.qty !== undefined && Number.isFinite(input.qty)
    if (useShares) {
      if (!(exposure.heldShares > 0)) {
        out.push(`the ${input.symbol} position is ${exposure.heldShares < 0 ? 'short' : 'flat'} (${exposure.heldShares} shares), so this sell would open or grow a short — Goga does not open shorts from a sell`)
      } else {
        out.push(
          `only ${sellableShares(exposure)} share(s) of ${input.symbol} are available to sell (held ${exposure.heldShares}`
          + `${(exposure.workingSellShares + exposure.pendingSellShares + exposure.reservedSellShares) ? `, less ${exposure.workingSellShares + exposure.pendingSellShares + exposure.reservedSellShares} already committed to sells` : ''})`
          + ` and this order is ${Math.abs(Number(input.qty))} share(s) — sending it would open a short, which Goga will not do from a sell`,
        )
      }
    } else if (!(exposure.held > 0)) {
      out.push(`there is no ${input.symbol} position to sell, so this order would open a short — Goga does not open shorts from a sell`)
    } else {
      out.push(
        `only ${money(sellableRemaining(exposure))} of ${input.symbol} is available to sell (held ${money(exposure.held)}`
        + `${sellsCommitted(exposure) ? `, less ${money(sellsCommitted(exposure))} already committed to sells` : ''})`
        + ` and this order is ${money(Math.abs(input.notional))} — sending it would open a short, which Goga will not do from a sell`,
      )
    }
  }

  // 6. Growth caps. A position-reducing exit is exempt from all of them — that is the one
  //    exemption the user approved. `reducing` is the only way in, and it accounts for sells
  //    already committed, so two overlapping sells cannot both be exempt.
  if (!reducing && input.side === 'buy') {
    // Per-order cap.
    const orderCap = Math.min(input.limits.maxOrderNotional, ...(input.orderCaps ?? [input.limits.maxOrderNotional]))
    if (input.notional > orderCap) {
      out.push(`this order is ${money(input.notional)}, over the ${money(orderCap)} per-order limit`)
    }

    // Affordability.
    if (input.buyingPower !== undefined && input.notional > input.buyingPower) {
      out.push(`this order is ${money(input.notional)}, more than the ${money(input.buyingPower)} of buying power in the ${input.mode} account`)
    }

    // Per-symbol exposure: everything already committed on this symbol plus this order.
    //
    // The merged per-position limit is included alongside every individual source cap, so a caller
    // that passes only a LOOSER cap cannot widen the limit: the merged value is the smallest of all
    // sources, so adding it can only tighten. This is what stops a new path from bypassing the cap
    // by supplying its own.
    for (const cap of [...new Set([...input.positionCaps, input.limits.maxPositionPct])].sort((a, b) => a - b)) {
      const capValue = halfUp(input.equity * cap / 100)
      if (after > capValue) {
        out.push(
          `that would put ${input.symbol} at ${money(after)}, over the ${cap}% per-position limit (${money(capValue)})`
          + ` — counted: ${describeExposure(exposure)} + this order ${money(input.notional)} = ${money(after)}`,
        )
        break
      }
    }

    // Position slots: every DISTINCT symbol already committed — held, working as a buy, unsent as
    // a buy, or reserved — takes a slot. An order on a symbol that takes no slot yet needs a free one.
    const taken = committedSymbols({
      positions: input.positions,
      orders: input.openOrders,
      intents: input.intents,
      reservations: input.reservations,
      submitted: input.submitted,
    })
    // A caller that passed only an aggregate figure still takes the slots its positions show.
    if (!input.openOrders && !input.intents && !input.reservations && !input.submitted) {
      for (const p of input.positions) if (p.value > 0) taken.add(bareSymbol(p.symbol))
    }
    const isNew = !taken.has(bareSymbol(input.symbol))
    if (isNew && after > 0 && taken.size >= input.limits.maxOpenPositions) {
      out.push(
        `this would be a new position on ${input.symbol}, and the position-slot limit is ${input.limits.maxOpenPositions}`
        + ` — ${taken.size} distinct positions are already committed (${[...taken].sort().join(', ')}),`
        + ` counting what is held, what is working at the broker and what is still pending`,
      )
    }
  }

  // 7. The daily loss limit. It blocks growth, and it blocks an exit too: the user approved an
  //    exemption from the growth caps, NOT from this limit. A closing order at the loss limit is
  //    refused by name, and the refusal says so plainly rather than pretending the rule is absent.
  const lossHit = (finite(input.dayPnlPct) && input.dayPnlPct <= -input.limits.dailyLossPct)
    || input.state?.lossHaltDay === input.today
    || (input.state?.dayLoss != null && input.state.dayLoss.day === input.today
      && finite(input.equity) && input.equity > 0
      && input.state.dayLoss.realizedPnl <= -halfUp(input.equity * input.limits.dailyLossPct / 100))

  if (lossHit) {
    const why = finite(input.dayPnlPct) && input.dayPnlPct <= -input.limits.dailyLossPct
      ? `the account is down ${Math.abs(input.dayPnlPct).toFixed(2)}% today, at or past your ${input.limits.dailyLossPct}% daily loss limit`
      : input.state?.lossHaltDay === input.today
        ? `the daily loss limit was hit today (${input.state.lossHaltDay})`
        : `realised losses today are ${money(Math.abs(input.state?.dayLoss?.realizedPnl ?? 0))}, at or past your ${input.limits.dailyLossPct}% daily loss limit`
    if (reducing) {
      out.push(
        `${why} — closing order is not exempt from the daily loss limit, so this sell is refused.`
        + ` The growth caps do not apply to it, but the loss limit and the kill switch do.`
        + ` Clear the halt in Goga → Trading if you want this position closed today.`,
      )
    } else if (finite(input.dayPnlPct) && input.dayPnlPct <= -input.limits.dailyLossPct) {
      out.push(`${why} — no new positions today`)
    } else if (input.state?.lossHaltDay === input.today) {
      out.push(`${why}; trading resumes tomorrow unless you clear the halt`)
    } else if (input.state?.dayLoss && input.state.dayLoss.day === input.today) {
      const lossCap = halfUp(input.equity * input.limits.dailyLossPct / 100)
      out.push(`${why} (${money(lossCap)})`)
    }
  }

  return [...new Set(out)]
}

/** Whether this order, judged on the caller's own figures, is an exit that lowers exposure. */
export function isReducingOrder(input: FinalCheckInput): boolean {
  return isReducing(exposureFor(input), input.side, input.notional, input.qty)
}

/** The rules this order PASSED at submission time, for the audit line. */
export function finalRiskPasses(input: FinalCheckInput): string[] {
  const out: string[] = [
    `risk state read at submission (today ${input.today}${input.state?.halted ? ', halted' : ''})`,
    `kill switch ${input.state?.halted ? 'on — refused' : 'off'}`,
  ]
  const exposure = exposureFor(input)
  const reducing = isReducing(exposure, input.side, input.notional, input.qty)
  if (reducing) {
    out.push(`this order reduces ${input.symbol}: ${describeExposure(exposure)}, so the growth caps do not apply to it (the kill switch and the daily loss limit still do)`)
  }
  if (finite(input.notional) && input.notional > 0) {
    out.push(`order ${money(input.notional)} within the ${money(input.limits.maxOrderNotional)} per-order limit`)
  }
  if (input.positions.length || input.openOrderNotional) {
    out.push(`${input.positions.length} position(s) held, ${money(input.openOrderNotional)} in open orders`)
  }
  out.push(`${input.symbol} committed ${money(committedBefore(exposure))} (${describeExposure(exposure)})`)
  if (input.reservations?.length) out.push(`${input.reservations.length} reservation(s) counted`)
  out.push(`${input.positions.length} of ${input.limits.maxOpenPositions} position slots used`)
  if (input.snapshotAsOf) {
    const what = typeof input.snapshotAsOf === 'string' ? input.snapshotAsOf : input.snapshotAsOf.iso
    const age = ageOf(input.snapshotAsOf, { now: captureInstant(input.now ?? new Date(), input.nowMono), what: 'the account read' })
    out.push(`account read ${age.ok ? Math.max(0, Math.round(age.ageMs / 1000)) : '?'}s before submission${age.ok ? '' : ` (${what})`}`)
  }
  return out
}

export type { ExposureOrder, ExposurePosition, SymbolExposure }
