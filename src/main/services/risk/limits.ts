import type { RiskLimitsView } from '../../../shared/broker'
import { SettingsService } from '../settings'

/**
 * ONE set of risk limits, shared by every path that can reach a broker.
 *
 * Before this module there were three: the broker path read `brokerMax*`, the practice desk read
 * `tradingMax*`, and the second Alpaca consumer read a hard-coded budget in shared/venues.ts. A
 * user who changed one and not the others had paths that disagreed about what was allowed.
 *
 * The rule here is min-merge: the effective value is never larger than any of the values it is
 * built from, so this can only ever make a limit tighter, never looser. The historical floors
 * ($2,000 per order, 5 positions) are included so a settings file that raised them cannot widen
 * what the old code allowed.
 *
 * Pure apart from reading settings, so it can be tested directly.
 */

export interface LimitSources {
  brokerMaxPositionPct?: number
  brokerMaxOpenPositions?: number
  brokerMaxOrderNotional?: number
  brokerDailyLossPct?: number
  tradingMaxPositionPct?: number
  tradingDailyLossPct?: number
}

/** The strictest values the old paths could produce. Nothing here may be raised by settings. */
export const LIMIT_FLOORS = {
  maxOrderNotional: 2000,
  maxOpenPositions: 5,
} as const

const finite = (v: unknown, fallback: number): number => {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

const strictest = (...values: number[]): number => Math.min(...values)

/**
 * Merge every limit source into the one set an order is checked against.
 * Each field is the smallest of its sources, so no source can widen another.
 */
export function mergeLimits(s: LimitSources): RiskLimitsView {
  const brokerPosition = finite(s.brokerMaxPositionPct, 10)
  const tradingPosition = finite(s.tradingMaxPositionPct, 10)
  return {
    maxPositionPct: strictest(brokerPosition, tradingPosition),
    maxOpenPositions: strictest(finite(s.brokerMaxOpenPositions, 5), LIMIT_FLOORS.maxOpenPositions),
    maxOrderNotional: strictest(finite(s.brokerMaxOrderNotional, 2000), LIMIT_FLOORS.maxOrderNotional),
    dailyLossPct: strictest(finite(s.brokerDailyLossPct, 3), finite(s.tradingDailyLossPct, 3)),
  }
}

/** The live settings, merged. Read fresh on every call so a settings change applies at once. */
export function effectiveLimits(): RiskLimitsView {
  const s = SettingsService.getInstance().get() as unknown as LimitSources
  return mergeLimits(s)
}

/** A stable key for "these are the limits an order was judged under". Used in audit lines. */
export function limitsFingerprint(l: RiskLimitsView): string {
  return `${l.maxPositionPct}%/${l.maxOpenPositions}/${l.maxOrderNotional}/${l.dailyLossPct}%`
}
