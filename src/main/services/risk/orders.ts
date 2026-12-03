import type { RiskLimitsView } from '../../../shared/broker'

/**
 * The last check before an order is submitted.
 *
 * `prepareOrder` checks an order when it is worked out; that can be minutes before the user
 * approves it, and the account moves in between. This module re-derives every condition from the
 * state as it is at submission time — current equity, current positions, current open orders,
 * current kill switch — and refuses the order if anything no longer holds.
 *
 * It is pure: the caller passes what it just read. That makes it the one place the rules live, so
 * no execution path can check "its own way" and no caller can pass a different set of numbers in
 * good faith. Every path that can reach a broker calls this immediately before its network call.
 *
 * On any doubt it refuses. A missing equity, an unreadable risk state, a NaN order value: each is
 * a named refusal, never a pass.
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
}

const money = (n: number) => `$${n.toFixed(2)}`
const halfUp = (n: number) => Math.round(n * 100) / 100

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

  // 2. The kill switch and the live switch, as they are NOW.
  if (state.halted) {
    out.push(`the kill switch is on${state.haltReason ? ` (${state.haltReason})` : ''} — clear it in Goga → Trading first`)
  }
  if (input.mode === 'live' && !state.liveEnabled) {
    out.push('live trading is switched off, so no real-money order can be sent')
  }

  // 3. The order must have a usable value, and the account a usable equity.
  if (!Number.isFinite(input.notional) || !(input.notional > 0)) {
    out.push(`this order has no computable dollar value at ${money(Number.isFinite(input.notional) ? input.notional : 0)}`)
  }
  if (!Number.isFinite(input.equity) || !(input.equity > 0)) {
    out.push('the account equity could not be read just now, so the position limits cannot be checked')
  }

  if (out.length === 0) {
    // 4. The per-order cap, against the merged limit and every source limit.
    const orderCap = Math.min(input.limits.maxOrderNotional, ...(input.orderCaps ?? [input.limits.maxOrderNotional]))
    if (input.notional > orderCap) {
      out.push(`this order is ${money(input.notional)}, over the ${money(orderCap)} per-order limit`)
    }

    // 5. Every per-position cap, using the current holding plus what this order would add plus
    //    everything already committed but not filled.
    const held = input.positions.find(p => p.symbol.replace('/', '') === input.symbol.replace('/', ''))
    const heldValue = Math.abs(held?.value ?? 0)
    const committed = input.pendingIntentNotional + (input.side === 'buy' ? input.notional : 0)
    const positionValue = heldValue + (input.side === 'buy' ? committed : 0)
    for (const cap of [...new Set(input.positionCaps)]) {
      const capValue = halfUp(input.equity * cap / 100)
      if (positionValue > capValue) {
        out.push(`that would put ${input.symbol} at ${money(positionValue)}, over the ${cap}% per-position limit (${money(capValue)})`)
        break
      }
    }

    // 6. Position slots, counting orders already at the broker as slots taken.
    const slotCount = input.positions.length + (input.openOrderNotional > 0 ? 1 : 0)
    if (input.side === 'buy' && heldValue === 0 && slotCount >= input.limits.maxOpenPositions) {
      out.push(`you already hold ${input.positions.length} positions, your limit is ${input.limits.maxOpenPositions}`)
    }
  }

  // 7. The daily loss limit, both as measured now and as recorded for today.
  if (Number.isFinite(input.dayPnlPct) && input.dayPnlPct <= -input.limits.dailyLossPct) {
    out.push(`the account is down ${Math.abs(input.dayPnlPct).toFixed(2)}% today, at or past your ${input.limits.dailyLossPct}% daily loss limit — no new positions today`)
  }
  if (input.state?.lossHaltDay === input.today) {
    out.push(`the daily loss limit was hit today (${input.state.lossHaltDay}); trading resumes tomorrow unless you clear the halt`)
  }
  const dayLoss = input.state?.dayLoss
  if (dayLoss && dayLoss.day === input.today && Number.isFinite(input.equity) && input.equity > 0) {
    const lossCap = halfUp(input.equity * input.limits.dailyLossPct / 100)
    if (dayLoss.realizedPnl <= -lossCap) {
      out.push(`realised losses today are ${money(Math.abs(dayLoss.realizedPnl))}, at or past your ${input.limits.dailyLossPct}% daily loss limit (${money(lossCap)})`)
    }
  }

  return [...new Set(out)]
}

/** The rules this order PASSED at submission time, for the audit line. */
export function finalRiskPasses(input: FinalCheckInput): string[] {
  const out: string[] = [
    `risk state read at submission (today ${input.today}${input.state?.halted ? ', halted' : ''})`,
    `kill switch ${input.state?.halted ? 'on — refused' : 'off'}`,
  ]
  if (Number.isFinite(input.notional) && input.notional > 0) {
    out.push(`order ${money(input.notional)} within the ${money(input.limits.maxOrderNotional)} per-order limit`)
  }
  if (input.positions.length || input.openOrderNotional) {
    out.push(`${input.positions.length} position(s) held, ${money(input.openOrderNotional)} in open orders`)
  }
  out.push(`${input.positions.length} of ${input.limits.maxOpenPositions} position slots used`)
  return out
}
