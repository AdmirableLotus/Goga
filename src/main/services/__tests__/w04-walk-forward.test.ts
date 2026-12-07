import fs from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'
import type { BacktestConfig, Bar } from '../../../shared/strategy'
import {
  planFolds, runWalkForward, reproduceWalkForward, computeWalkForwardFingerprint,
  type WalkForwardConfig,
} from '../strategy/walkForward'

/**
 * W-04 (walk-forward) acceptance: rolling walk-forward with strict train/validation/held-out
 * separation, market-regime comparison, costs/slippage/turnover/drawdown, a simulated
 * order/fill/rejection/cancellation ledger, evidence-based selection + learning from rejected
 * strategies, and reproducible, tamper-evident experiment histories. Offline and simulated.
 */

/** A deterministic series: a strong uptrend for the first half, a strong downtrend for the second,
 *  so the rolling test windows span bull, bear and sideways regimes. */
function series(n = 300, { seed = 0 } = {}): Bar[] {
  const baseT = Date.parse('2026-01-01T00:00:00Z')
  const out: Bar[] = []
  for (let i = 0; i < n; i++) {
    const trend = i < n / 2 ? 0.6 * i : 0.6 * (n / 2) - 0.6 * (i - n / 2)
    const price = 100 + trend + 8 * Math.sin((i + seed) / 7)
    const o = price, c = price + 0.3, h = Math.max(o, c) + 1, l = Math.min(o, c) - 1
    out.push({ t: new Date(baseT + i * 86_400_000).toISOString().slice(0, 10), o, h, l, c, v: 1_000 + i })
  }
  return out
}

const basize: Omit<BacktestConfig, 'strategyId' | 'params'> = {
  startingCapital: 10_000, commissionPerShare: 0.005, slippageBps: 5,
  riskPct: 1, maxPositionPct: 25, stopAtrMultiple: 2, atrPeriod: 14,
}
const field: BacktestConfig[] = [
  { strategyId: 'sma-cross', params: { fast: 5, slow: 15 }, ...basize },
  { strategyId: 'sma-cross', params: { fast: 3, slow: 10 }, ...basize },
  { strategyId: 'breakout', params: { lookback: 20, exitLookback: 10 }, ...basize },
]
const CFG: WalkForwardConfig = { trainBars: 60, validationBars: 30, testBars: 30, step: 30, riskLimits: { minTrades: 1 } }

describe('W-04 walk-forward — rolling folds', () => {
  it('plans contiguous, non-overlapping, chronological rolling folds', () => {
    const folds = planFolds(300, CFG)
    expect(folds.length).toBe(7)   // start 0,30,...,180 with span 120
    for (const f of folds) {
      expect(f.train.to).toBe(f.validation.from)       // contiguous
      expect(f.validation.to).toBe(f.test.from)
      expect(f.test.to - f.train.from).toBe(120)       // span
    }
    // Non-overlapping test windows at step = testBars.
    for (let i = 1; i < folds.length; i++) expect(folds[i].test.from).toBe(folds[i - 1].test.to)
  })

  it('refuses invalid sizes or a series too short for one fold', () => {
    expect(() => planFolds(300, { ...CFG, trainBars: 0 })).toThrow(/trainBars/)
    expect(() => planFolds(50, CFG)).toThrow(/no whole fold fits/)
    expect(() => runWalkForward(series(300), field, { ...CFG, testBars: -1 })).toThrow(/testBars/)
  })
})

describe('W-04 walk-forward — strict train/validation/held-out separation', () => {
  it('selects on the VALIDATION window, never on the held-out test', () => {
    const r = runWalkForward(series(300), field, CFG, { at: '2026-06-01T00:00:00Z' })
    expect(r.folds.length).toBe(7)
    for (const f of r.folds) {
      if (!f.selected) continue
      const eligible = f.candidates.filter(c => c.eligible)
      const maxValidation = Math.max(...eligible.map(c => c.validationReturn))
      // The selected candidate is the one with the best VALIDATION return — a function of validation,
      // not of the test window it is then measured on.
      expect(f.selected.validationReturn).toBe(maxValidation)
      expect(eligible.some(c => c.selected)).toBe(true)
    }
  })
})

describe('W-04 walk-forward — regimes, costs and the execution ledger', () => {
  const r = runWalkForward(series(300), field, CFG, { at: '2026-06-01T00:00:00Z' })

  it('classifies each test window by market regime and aggregates per regime', () => {
    expect(r.folds.every(f => ['bull', 'bear', 'sideways'].includes(f.regime))).toBe(true)
    expect(new Set(r.folds.map(f => f.regime)).size).toBeGreaterThan(1)   // the series spans >1 regime
    expect(r.regimes.reduce((a, x) => a + x.folds, 0)).toBe(r.folds.length)
  })

  it('measures costs, slippage, turnover and drawdown for the selected strategy', () => {
    const sel = r.folds.find(f => f.selected)!.selected!
    expect(sel.turnover).toBeGreaterThanOrEqual(0)
    expect(sel.totalFees).toBeGreaterThanOrEqual(0)
    expect(sel.testDrawdown).toBeGreaterThanOrEqual(0)
    expect(r.aggregate.foldCount).toBe(7)
    expect(r.aggregate.worstDrawdown).toBeGreaterThanOrEqual(0)
    expect(typeof r.aggregate.beatBuyHoldRate).toBe('number')
  })

  it('produces a simulated order/fill/rejection/cancellation ledger', () => {
    const kinds = new Set(r.folds.flatMap(f => f.executions).map(e => e.kind))
    expect(kinds.has('order')).toBe(true)
    expect(kinds.has('fill')).toBe(true)
    expect(kinds.has('rejection')).toBe(true)   // non-selected candidates are rejected pre-trade
    // Every fill is paired with an order; a cancellation only ever marks an end-of-window close.
    for (const f of r.folds) {
      for (const e of f.executions) {
        if (e.kind === 'cancellation') expect(e.reason).toMatch(/force-closed|cancelled/)
      }
    }
  })
})

describe('W-04 walk-forward — evidence-based selection and learning from rejected strategies', () => {
  it('records why candidates were rejected, aggregated across folds', () => {
    const r = runWalkForward(series(300), field, CFG, { at: '2026-06-01T00:00:00Z' })
    expect(r.rejectedLessons.length).toBeGreaterThan(0)
    expect(r.rejectedLessons.every(l => l.count > 0 && /not advice to trade/.test(l.lesson))).toBe(true)
    // Sorted by count descending.
    for (let i = 1; i < r.rejectedLessons.length; i++) expect(r.rejectedLessons[i - 1].count).toBeGreaterThanOrEqual(r.rejectedLessons[i].count)
    // The journal holds a decision for every candidate in every fold.
    expect(r.decisions.length).toBe(r.folds.length * field.length)
  })

  it('freezes the whole journal (immutable)', () => {
    const r = runWalkForward(series(300), field, CFG)
    expect(Object.isFrozen(r.decisions)).toBe(true)
    expect(() => (r.decisions as unknown as unknown[]).push({})).toThrow()
    expect(() => { (r.decisions[0] as { action: string }).action = 'x' }).toThrow()
  })
})

describe('W-04 walk-forward — reproducible, tamper-evident histories', () => {
  it('reproduces the whole history from the bars, bit for bit, independent of time', () => {
    const bars = series(300)
    const r = runWalkForward(bars, field, CFG, { at: '2026-06-01T00:00:00Z' })
    expect(reproduceWalkForward(r, bars, field).reproducible).toBe(true)
    const later = runWalkForward(bars, field, CFG, { at: '2027-01-01T00:00:00Z' })
    expect(later.fingerprint).toBe(r.fingerprint)
  })

  it('detects tampering with any bound field', () => {
    const bars = series(300)
    const r = runWalkForward(bars, field, CFG, { at: '2026-06-01T00:00:00Z' })
    const t1 = structuredClone(r); t1.aggregate.avgTestReturn += 1
    expect(computeWalkForwardFingerprint(t1)).not.toBe(t1.fingerprint)
    expect(reproduceWalkForward(t1, bars, field).reasons.join(' ')).toMatch(/tamper|altered/i)
    const t2 = structuredClone(r); if (t2.folds[0].selected) t2.folds[0].selected.testReturn += 1
    expect(reproduceWalkForward(t2, bars, field).reproducible).toBe(false)
  })

  it('does not reproduce against different bars', () => {
    const r = runWalkForward(series(300), field, CFG)
    expect(reproduceWalkForward(r, series(300, { seed: 1 }), field).reproducible).toBe(false)
  })
})

describe('W-04 walk-forward — integrity preserved and offline', () => {
  it('keeps the experiment.ts safeguards: validates bars and risk limits', () => {
    const bad = series(300); bad[10] = { ...bad[10], c: NaN }
    expect(() => runWalkForward(bad, field, CFG)).toThrow(/invalid c/)
    const dup = series(300); dup[10] = { ...dup[10], t: dup[9].t }
    expect(() => runWalkForward(dup, field, CFG)).toThrow(/duplicate timestamp/)
    expect(() => runWalkForward(series(300), field, { ...CFG, riskLimits: { maxDrawdown: NaN } })).toThrow(/finite number/)
    expect(() => runWalkForward(series(300), [], CFG)).toThrow(/at least one candidate/)
  })

  it('places no order and imports nothing from the broker/execution paths', () => {
    const src = fs.readFileSync(path.join(__dirname, '../strategy/walkForward.ts'), 'utf8')
    const imports = [...src.matchAll(/from ['"]([^'"]+)['"]/g)].map(m => m[1])
    for (const spec of imports) expect(spec, spec).not.toMatch(/broker|\/risk\/|\/orders|paperTrading|execution|alpaca/i)
    expect(runWalkForward(series(300), field, CFG).offline).toBe(true)
  })
})
