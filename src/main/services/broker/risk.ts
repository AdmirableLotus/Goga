import path from 'path'
import { app } from 'electron'
import type { BrokerMode, RiskLimitsView } from '../../../shared/broker'
import { SettingsService } from '../settings'
import { effectiveLimits, mergeLimits, type LimitSources } from '../risk/limits'
import { RiskStateStore, type ReadResult, type RiskSnapshot } from '../risk/state'

/**
 * Risk state and the rules every order must pass before it can be sent.
 *
 * Two things live here that the generic settings IPC deliberately cannot touch, so no
 * model, tool or stray renderer call can switch them on:
 *   - `liveEnabled`, which must be true before a real-money order is sent at all;
 *   - `halted`, the kill switch, which blocks new intents until the user clears it.
 *
 * The state itself is persisted atomically and read fail-closed (see services/risk/state.ts).
 * `readState()` keeps its old shape for every existing caller, but a state that cannot be read
 * comes back as a HALTED state with the problem as its reason — so anything that trusts
 * "halted means stop" stops, instead of quietly getting permissive defaults.
 */

export interface RiskState {
  liveEnabled: boolean
  halted: boolean
  haltReason: string | null
  haltedOn: string | null
  /** The trading day on which the daily loss limit was hit; blocks new buys that day. */
  lossHaltDay: string | null
  updatedAt: string
}

const FALLBACK_HALTED: (problem: string) => RiskState = problem => ({
  liveEnabled: false,
  halted: true,
  haltReason: `Goga's risk state could not be read (${problem})`,
  haltedOn: null,
  lossHaltDay: null,
  updatedAt: new Date().toISOString(),
})

let store: RiskStateStore | null = null

/** The one store. The path is the same file the previous release used. */
export function riskStateStore(): RiskStateStore {
  return store ??= new RiskStateStore({ file: path.join(app.getPath('userData'), 'broker-risk-state.json') })
}

/** For a test or a throwaway instance: point the store at another file. */
export function useRiskStateFile(file: string): void {
  store = new RiskStateStore({ file })
}

export function toRiskState(s: RiskSnapshot): RiskState {
  return {
    liveEnabled: s.liveEnabled, halted: s.halted, haltReason: s.haltReason,
    haltedOn: s.haltedOn, lossHaltDay: s.lossHaltDay, updatedAt: s.updatedAt,
  }
}

/** The full read, including whether it failed and why. Callers that must decide use this. */
export function readStateResult(): ReadResult { return riskStateStore().read() }

/** Today's stored realised result, for the submission-time check. */
export function storedDayLoss(): { day: string; realizedPnl: number } | null {
  const r = riskStateStore().read()
  return r.ok ? r.state.dayLoss : null
}

/**
 * The state as every caller has always read it. On an unreadable or corrupt file this is a
 * halted state whose reason is the problem, never the permissive default.
 */
export function readState(): RiskState {
  const r = riskStateStore().read()
  return r.ok ? toRiskState(r.state) : FALLBACK_HALTED(r.problem)
}

/** One sentence when the state could not be read, else null. */
export function stateProblem(): string | null {
  const r = riskStateStore().read()
  return r.ok ? null : r.problem
}

/**
 * Apply a change to the state and persist it atomically. Refuses (throws) when the current state
 * cannot be read, so a change can never silently reset a state that was only corrupt.
 * The one exception is an explicit user repair (`{ repair: true }`), which is how the kill-switch
 * screen lets the user clear a state file that was damaged: it writes a complete, non-live state.
 */
export function writeState(patch: Partial<RiskState>, opts: { repair?: boolean } = {}): RiskState {
  const current = riskStateStore().read()
  if (!current.ok && !opts.repair) {
    throw new Error(`The risk state could not be read, so nothing was changed: ${current.problem}`)
  }
  const base: RiskSnapshot = current.ok
    ? current.state
    : {
        schemaVersion: 2, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        liveEnabled: false, halted: true, haltReason: null, haltedOn: null, lossHaltDay: null,
        dayLoss: null, exposure: null, openIntents: [], reservations: [], lastBootAt: null, bootCount: 0,
      }
  const next = riskStateStore().commit({ ...base, ...patch })
  return toRiskState(next)
}

/** Persist today as a loss-halt day, once. Used the moment a loss limit is observed breached. */
export function noteLossBreach(now = new Date()): void {
  const day = tradingDay(now)
  const r = riskStateStore().read()
  if (!r.ok) return // nothing can be trusted; the refusal paths already fail closed
  if (r.state.lossHaltDay === day) return
  try { riskStateStore().commit({ ...r.state, lossHaltDay: day }) } catch { /* the order is refused anyway */ }
}

/** Today's date in the same reckoning the loss limit uses (local calendar day). */
export function tradingDay(now = new Date()): string {
  const y = now.getFullYear(), m = String(now.getMonth() + 1).padStart(2, '0'), d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/**
 * The limits an order is checked against — the strictest of every source.
 * Kept as a function so existing callers do not change, but it now reads the merged set.
 */
export function limits(): RiskLimitsView {
  return effectiveLimits()
}

/** Every raw limit source, for the submission-time check to enforce each one separately. */
export function limitSources(): { merged: RiskLimitsView; positionCaps: number[]; orderCaps: number[] } {
  const s = SettingsService.getInstance().get() as unknown as LimitSources
  const merged = mergeLimits(s)
  const asNum = (v: unknown, f: number) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : f }
  return {
    merged,
    positionCaps: [asNum(s.brokerMaxPositionPct, 10), asNum(s.tradingMaxPositionPct, 10)],
    orderCaps: [asNum(s.brokerMaxOrderNotional, 2000)],
  }
}

export interface OrderUnderReview {
  mode: BrokerMode
  symbol: string
  side: 'buy' | 'sell'
  estimatedNotional: number
  /** Equity of the account the order goes to. */
  equity: number
  /** Today's change as a percentage, from last_equity. */
  dayPnlPct: number
  /** Value already held in this symbol, if any. */
  existingPositionValue: number
  openPositionCount: number
}

/**
 * Every reason this order may NOT be sent, in plain words. Empty means it may.
 * Deliberately conservative: anything unknown is a refusal, not a pass.
 */
export function riskRefusals(o: OrderUnderReview, l: RiskLimitsView, state: RiskState, now = new Date()): string[] {
  const out: string[] = []
  if (state.halted) out.push(`the kill switch is on${state.haltReason ? ` (${state.haltReason})` : ''} — clear it in Goga → Trading first`)
  if (o.mode === 'live' && !state.liveEnabled) out.push('live trading is switched off, so no real-money order can be sent')
  if (!(o.estimatedNotional > 0)) out.push('the order has no computable dollar value (check the quantity and price)')
  if (!Number.isFinite(o.estimatedNotional)) out.push('the order value is not a finite number')
  if (!(o.equity > 0)) out.push('the account equity could not be read, so position limits cannot be checked')
  if (o.estimatedNotional > l.maxOrderNotional) out.push(`this order is $${o.estimatedNotional.toFixed(2)}, over your $${l.maxOrderNotional.toFixed(2)} per-order limit`)
  const positionValue = o.existingPositionValue + (o.side === 'buy' ? o.estimatedNotional : 0)
  const maxValue = o.equity * l.maxPositionPct / 100
  if (positionValue > maxValue) out.push(`that would put ${o.symbol} at $${positionValue.toFixed(2)}, over your ${l.maxPositionPct}% per-position limit ($${maxValue.toFixed(2)})`)
  if (o.side === 'buy' && o.existingPositionValue === 0 && o.openPositionCount >= l.maxOpenPositions) out.push(`you already hold ${o.openPositionCount} positions, your limit is ${l.maxOpenPositions}`)
  if (o.dayPnlPct <= -l.dailyLossPct) out.push(`the account is down ${Math.abs(o.dayPnlPct).toFixed(2)}% today, at or past your ${l.dailyLossPct}% daily loss limit — no new positions today`)
  if (state.lossHaltDay === tradingDay(now)) out.push(`the daily loss limit was hit today (${state.lossHaltDay}); trading resumes tomorrow unless you clear the halt`)
  return out
}

/** Every rule the order PASSED, so the confirmation can say what was checked. */
export function riskPasses(o: OrderUnderReview, l: RiskLimitsView, state: RiskState): string[] {
  const out: string[] = []
  out.push(state.liveEnabled || o.mode === 'paper' ? 'kill switch off' : 'kill switch off (live still off)')
  out.push(`order $${o.estimatedNotional.toFixed(2)} within the $${l.maxOrderNotional.toFixed(2)} per-order limit`)
  out.push(`position stays within ${l.maxPositionPct}% of equity ($${(o.equity * l.maxPositionPct / 100).toFixed(2)})`)
  out.push(`${o.openPositionCount} of ${l.maxOpenPositions} position slots used`)
  out.push(`today ${o.dayPnlPct >= 0 ? '+' : ''}${o.dayPnlPct.toFixed(2)}% vs a ${l.dailyLossPct}% daily loss limit`)
  return out
}

/** True when today's loss should halt trading outright (not just block new buys). */
export function lossLimitReached(dayPnlPct: number, l: RiskLimitsView, state: RiskState, now = new Date()): boolean {
  return state.lossHaltDay === tradingDay(now) || dayPnlPct <= -l.dailyLossPct
}

/** Record an equity/positions snapshot in the state so exposure survives a restart. */
export function persistExposure(equity: number, positions: { symbol: string; side: string; value: number }[]): void {
  const r = riskStateStore().read()
  if (!r.ok) return
  try {
    riskStateStore().commit({
      ...r.state,
      exposure: { asOf: new Date().toISOString(), equity, positions, openPositionCount: positions.length },
    })
  } catch { /* exposure is a record; a failed write must not fail the read that produced it */ }
}
