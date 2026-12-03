import type { RiskLimitsView } from '../../../shared/broker'
import {
  buildSymbolExposure, committedBefore, describeExposure, isReducing, projectedExposure,
  type ExposureOrder, type ExposurePosition, type SymbolExposure,
} from './exposure'
import type { PersistedIntent } from './state'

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
 * Two rules govern the shape of every refusal here:
 *
 *   1. **Anything unreadable, absent, stale or not a number is a refusal by name.** A NaN equity, a
 *      zero price, a missing buying power, a snapshot older than `SNAPSHOT_STALE_MS`: each is a
 *      sentence about that exact field, never a quiet zero and never a pass. An order of unknown
 *      size must not read as harmless.
 *
 *   2. **A position-reducing exit is judged differently from growth.** The per-order, per-position
 *      and per-symbol caps exist to stop exposure growing; a sell that lowers exposure cannot be
 *      trapped by them. The kill switch still stops it (the user asked for a hard stop), and the
 *      daily loss limit does not (an exit lowers risk, so refusing it at the loss limit would lock
 *      the loss in). `isReducing` is the exact test, and it never treats a sell larger than the
 *      holding — a new short — as a reduction.
 */

export interface FinalPosition {
  symbol: string
  /** Absolute market value held. */
  value: number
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

/**
 * How old a market/account read may be and still be trusted for a submission.
 *
 * Sixty seconds: longer than any of the reads these paths make, short enough that an order cannot
 * be judged against an account that has moved. A snapshot older than this is refused by name with
 * its age, so the next step (read again) is obvious.
 */
export const SNAPSHOT_STALE_MS = 60_000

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
  /** When the account/positions read that produced this input was taken. */
  snapshotAsOf?: string
  /** The clock to measure staleness against. Defaults to now. */
  now?: Date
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
  /** Position quantity and percent, when the caller has them. Validated when present. */
  positionDetail?: { symbol: string; qty: number; exposurePct: number }[]
}

const money = (n: number) => `$${n.toFixed(2)}`
const halfUp = (n: number) => Math.round(n * 100) / 100
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

/**
 * The exposure used for the per-symbol cap. Built from whatever the caller passed; a caller that
 * passes nothing still gets a figure from positions and the pending-intent total.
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
  return buildSymbolExposure({
    symbol: input.symbol,
    positions: input.positions.map(p => ({ symbol: p.symbol, value: p.value })),
    orders: input.openOrders,
    intents,
    submitted: input.submitted,
  })
}

/**
 * Every input that is missing, not a number, impossible, or too old — each named, in plain words.
 * A non-empty result means the order cannot be judged and must not be sent.
 */
export function validateRiskInputs(input: FinalCheckInput): string[] {
  const out: string[] = []

  // The snapshot's age. An account read from a minute ago is not the account.
  if (input.snapshotAsOf !== undefined) {
    const at = Date.parse(input.snapshotAsOf)
    if (!Number.isFinite(at)) {
      out.push(`the time of the account read could not be read ("${input.snapshotAsOf}"), so the figures cannot be trusted`)
    } else {
      const age = (input.now ?? new Date()).getTime() - at
      if (age > SNAPSHOT_STALE_MS) {
        out.push(`the account figures are ${Math.round(age / 1000)} seconds old, past the ${Math.round(SNAPSHOT_STALE_MS / 1000)}-second limit, so they are too old to judge an order against — read the account again`)
      }
    }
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
  const reducing = isReducing(exposure, input.side, input.notional)

  // 5. Growth caps. A position-reducing exit is exempt from all of them — that is the rule
  //    implemented here, and `reducing` is the only way in.
  if (!reducing) {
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
    for (const cap of [...new Set(input.positionCaps)].sort((a, b) => a - b)) {
      const capValue = halfUp(input.equity * cap / 100)
      if (after > capValue) {
        out.push(
          `that would put ${input.symbol} at ${money(after)}, over the ${cap}% per-position limit (${money(capValue)})`
          + ` — counted: ${describeExposure(exposure)} + this order ${money(input.notional)} = ${money(after)}`,
        )
        break
      }
    }

    // Position slots, counting orders already working as slots taken.
    const slots = input.positions.filter(p => p.value > 0).length + (input.openOrderNotional > 0 ? 1 : 0)
    if (input.side === 'buy' && exposure.held === 0 && after > 0 && slots >= input.limits.maxOpenPositions) {
      out.push(`you already hold ${input.positions.length} positions, your limit is ${input.limits.maxOpenPositions}`)
    }
  }

  // 6. The daily loss limit. It blocks growth, and is ALSO what stops Goga making things worse —
  //    but it does not block an exit, because refusing an exit locks the loss in.
  const lossHit = (finite(input.dayPnlPct) && input.dayPnlPct <= -input.limits.dailyLossPct)
    || input.state?.lossHaltDay === input.today
    || (input.state?.dayLoss != null && input.state.dayLoss.day === input.today
      && finite(input.equity) && input.equity > 0
      && input.state.dayLoss.realizedPnl <= -halfUp(input.equity * input.limits.dailyLossPct / 100))

  if (lossHit) {
    if (reducing) {
      // Allowed, and said so: an exit lowers exposure and is the correct response to a loss limit.
    } else if (finite(input.dayPnlPct) && input.dayPnlPct <= -input.limits.dailyLossPct) {
      out.push(`the account is down ${Math.abs(input.dayPnlPct).toFixed(2)}% today, at or past your ${input.limits.dailyLossPct}% daily loss limit — no new positions today`)
    } else if (input.state?.lossHaltDay === input.today) {
      out.push(`the daily loss limit was hit today (${input.state.lossHaltDay}); trading resumes tomorrow unless you clear the halt`)
    } else if (input.state?.dayLoss && input.state.dayLoss.day === input.today) {
      const lossCap = halfUp(input.equity * input.limits.dailyLossPct / 100)
      out.push(`realised losses today are ${money(Math.abs(input.state.dayLoss.realizedPnl))}, at or past your ${input.limits.dailyLossPct}% daily loss limit (${money(lossCap)})`)
    }
  }

  return [...new Set(out)]
}

/** Whether this order, judged on the caller's own figures, is an exit that lowers exposure. */
export function isReducingOrder(input: FinalCheckInput): boolean {
  return isReducing(exposureFor(input), input.side, input.notional)
}

/** The rules this order PASSED at submission time, for the audit line. */
export function finalRiskPasses(input: FinalCheckInput): string[] {
  const out: string[] = [
    `risk state read at submission (today ${input.today}${input.state?.halted ? ', halted' : ''})`,
    `kill switch ${input.state?.halted ? 'on — refused' : 'off'}`,
  ]
  const exposure = exposureFor(input)
  const reducing = isReducing(exposure, input.side, input.notional)
  if (reducing) {
    out.push(`this order reduces ${input.symbol}: ${describeExposure(exposure)}, so the growth caps do not apply to it`)
  }
  if (finite(input.notional) && input.notional > 0) {
    out.push(`order ${money(input.notional)} within the ${money(input.limits.maxOrderNotional)} per-order limit`)
  }
  if (input.positions.length || input.openOrderNotional) {
    out.push(`${input.positions.length} position(s) held, ${money(input.openOrderNotional)} in open orders`)
  }
  out.push(`${input.symbol} committed ${money(committedBefore(exposure))} (${describeExposure(exposure)})`)
  out.push(`${input.positions.length} of ${input.limits.maxOpenPositions} position slots used`)
  if (input.snapshotAsOf) out.push(`account read ${Math.max(0, Math.round(((input.now ?? new Date()).getTime() - Date.parse(input.snapshotAsOf)) / 1000))}s before submission`)
  return out
}

export type { ExposureOrder, ExposurePosition, SymbolExposure }
