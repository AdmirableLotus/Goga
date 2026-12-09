import fs from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'
import type { BacktestConfig, Bar } from '../../../shared/strategy'
import {
  planFolds, runWalkForward, reproduceWalkForward, computeWalkForwardFingerprint,
  candidateIdentity, validateMetrics, reconcileFold,
  type WalkForwardConfig, type ExecutionRecord,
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

  it('produces a simulated order/fill/strategy-rejection ledger', () => {
    const kinds = new Set(r.folds.flatMap(f => f.executions).map(e => e.kind))
    expect(kinds.has('order')).toBe(true)
    expect(kinds.has('fill')).toBe(true)
    expect(kinds.has('strategy-rejection')).toBe(true)   // non-selected candidates (pre-trade)
    for (const f of r.folds) {
      for (const e of f.executions) {
        if (e.kind === 'forced-liquidation') expect(e.reason).toMatch(/force-liquidated|forced fill/)
        if (e.kind === 'order-rejection') expect(e.reason).toMatch(/no next bar|not filled/)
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

// ── CP-021 regression corrections (eight defects from independent testing) ────────────────────────
describe('W-04 walk-forward CP-021 corrections', () => {
  // (1) Each candidate is bound to its EXACT resolved config and a deterministic identity.
  it('binds every candidate to its exact resolved config and a deterministic identity', () => {
    const r = runWalkForward(series(300), field, CFG, { at: '2026-06-01T00:00:00Z' })
    for (const f of r.folds) {
      for (const c of f.candidates) {
        expect(c.configId).toMatch(/^cfg-[0-9a-f]{16}$/)
        expect(c.configId).toBe(candidateIdentity(c.config))     // identity IS the hash of its config
        expect(c.config.strategyId).toBe(c.strategyId)
      }
    }
  })

  // (2) The selected configuration is the exact configuration tested — even when two candidates
  //     share strategyId+params but differ only in a cost field (the old re-find-by-params was wrong).
  it('tests the exact selected configuration, not a same-params look-alike', () => {
    const twins: BacktestConfig[] = [
      { strategyId: 'sma-cross', params: { fast: 3, slow: 10 }, ...basize, slippageBps: 5 },
      { strategyId: 'sma-cross', params: { fast: 3, slow: 10 }, ...basize, slippageBps: 500 },  // same id+params, costlier
    ]
    const r = runWalkForward(series(300), twins, CFG, { at: '2026-06-01T00:00:00Z' })
    for (const f of r.folds) {
      if (!f.selected) continue
      const picked = f.candidates.find(c => c.selected)!
      expect(f.selected.configId).toBe(picked.configId)
      expect(f.selected.config.slippageBps).toBe(picked.config.slippageBps)   // exact config, not a twin
    }
  })

  // (3) Execution/forced-liquidation accounting: an end-of-window close is a forced-liquidation (a
  //     fill), NOT a cancellation; a cancellation only marks an unfillable final-bar entry.
  it('accounts end-of-window closes as forced-liquidation, not cancellation', () => {
    const r = runWalkForward(series(300), field, CFG, { at: '2026-06-01T00:00:00Z' })
    const all = r.folds.flatMap(f => f.executions)
    expect(all.some(e => e.kind === 'forced-liquidation')).toBe(true)   // at least one window closed a position
    for (const e of all) {
      if (e.kind === 'forced-liquidation') expect(e.reason).toMatch(/force-liquidated|forced fill/)
      if (e.kind === 'order-rejection') expect(e.reason).toMatch(/no next bar|not filled/)
    }
    // Orders and fills are paired for executed trades.
    expect(all.filter(e => e.kind === 'order').length).toBeGreaterThanOrEqual(all.filter(e => e.kind === 'fill').length)
  })

  // (4) The recorded symbol is preserved during reproduction.
  it('preserves the recorded symbol during reproduction', () => {
    const bars = series(300)
    const r = runWalkForward(bars, field, CFG, { symbol: 'SPY', at: '2026-06-01T00:00:00Z' })
    expect(r.symbol).toBe('SPY')
    expect(reproduceWalkForward(r, bars, field).reproducible).toBe(true)
  })

  // (5) The fingerprint binds the actual DATA SEGMENTS (not just date ranges).
  it('fingerprints each data segment and detects a same-range, different-price series', () => {
    const r = runWalkForward(series(300), field, CFG)
    for (const f of r.folds) {
      expect(f.dataFingerprints.train).toMatch(/^[0-9a-f]{64}$/)
      expect(f.dataFingerprints.test).toMatch(/^[0-9a-f]{64}$/)
    }
    // Same bar COUNT and date ranges, different prices → a different history fingerprint.
    const other = runWalkForward(series(300, { seed: 2 }), field, CFG)
    expect(other.fingerprint).not.toBe(r.fingerprint)
    expect(reproduceWalkForward(r, series(300, { seed: 2 }), field).reproducible).toBe(false)
  })

  // (6) Overlapping held-out windows are not misaggregated.
  it('does not double-count overlapping test windows in the aggregate', () => {
    const overlap: WalkForwardConfig = { ...CFG, step: 15 }   // step < testBars(30) → overlap
    const r = runWalkForward(series(300), field, overlap)
    expect(r.aggregate.testWindowsOverlap).toBe(true)
    expect(r.aggregate.aggregatedFoldCount).toBeLessThan(r.aggregate.foldCount)
    expect(r.warnings.join(' ')).toMatch(/overlap/i)
  })

  // (7) No-selection outcomes are included in performance reporting.
  it('includes no-selection folds in the reporting', () => {
    const r = runWalkForward(series(300), field, { ...CFG, riskLimits: { minTrades: 10_000 } })
    expect(r.aggregate.selectedFolds).toBe(0)
    expect(r.aggregate.noSelectionFolds).toBe(r.aggregate.foldCount)
    expect(r.aggregate.avgTestReturnInclNoSelection).toBe(0)   // all flat
    expect(r.warnings.join(' ')).toMatch(/NO selection/i)
  })

  // (8) Costs, slippage, turnover and drawdown calculations are validated.
  it('validates the cost/turnover/drawdown metrics and flags a tampered one', () => {
    const r = runWalkForward(series(300), field, CFG, { at: '2026-06-01T00:00:00Z' })
    expect(validateMetrics(r)).toEqual([])
    expect(r.aggregate.worstDrawdown).toBeGreaterThanOrEqual(0)
    expect(r.aggregate.worstDrawdown).toBeLessThanOrEqual(1)
    const bad = structuredClone(r); bad.aggregate.worstDrawdown = 2; bad.aggregate.avgTurnover = -1
    const problems = validateMetrics(bad)
    expect(problems.join(' ')).toMatch(/worstDrawdown.*above 1/)
    expect(problems.join(' ')).toMatch(/avgTurnover.*below 0/)
  })
})

// ── CP-025 P4 — reconciliation & strategy-vs-order rejection (preserve + distinguish) ─────────────
describe('W-04 CP-025 P4 — execution reconciliation and rejection distinction', () => {
  it('every selected fold reconciles: fills backed by orders, flat position, cash ties out', () => {
    const r = runWalkForward(series(300), field, CFG, { symbol: 'TEST', at: '2026-06-01T00:00:00Z', ...{} })
    const selected = r.folds.filter(f => f.selected)
    expect(selected.length).toBeGreaterThan(0)
    for (const f of selected) {
      const rec = f.selected!.reconciliation
      expect(rec.ok).toBe(true)
      expect(rec.quantityBalanced).toBe(true)      // position flat at window end
      expect(rec.ordersCoverFills).toBe(true)
      expect(rec.cashConsistent).toBe(true)        // Σ trade P&L == equity change
    }
  })

  it('distinguishes strategy rejection (pre-trade) from order rejection (unfilled order)', () => {
    const r = runWalkForward(series(300), field, { ...CFG, riskLimits: { minTrades: 1 } }, { at: '2026-06-01T00:00:00Z' })
    const kinds = new Set(r.folds.flatMap(f => f.executions).map(e => e.kind))
    expect(kinds.has('strategy-rejection')).toBe(true)   // the field's non-selected candidates
    // A strategy rejection carries no order (qty 0, no price); an order rejection references a bar.
    for (const f of r.folds) for (const e of f.executions) {
      if (e.kind === 'strategy-rejection') { expect(e.qty).toBe(0); expect(e.price).toBeNull() }
      if (e.kind === 'order-rejection') { expect(e.at).not.toBe('') }
    }
  })

  it('reconcileFold catches an unbalanced ledger', () => {
    const balanced: ExecutionRecord[] = [
      { kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'buy', qty: 10, price: 100, at: '2026-01-01T00:00:00Z', reason: '', orderId: 'o1', tradeId: 'A' },
      { kind: 'fill', foldIndex: 0, strategyId: 'sma-cross', side: 'buy', qty: 10, price: 100, at: '2026-01-01T00:00:00Z', reason: '', orderId: 'o1', tradeId: 'A' },
      { kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 10, price: 110, at: '2026-01-02T00:00:00Z', reason: '', orderId: 'o2', tradeId: 'A' },
      { kind: 'fill', foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 10, price: 110, at: '2026-01-02T00:00:00Z', reason: '', orderId: 'o2', tradeId: 'A' },
    ]
    const trades = [{ entryIndex: 0, entryTime: 't1', entryPrice: 100, exitIndex: 1, exitTime: 't2', exitPrice: 110, qty: 10, pnl: 100, pnlPct: 0.1, barsHeld: 1, exitReason: 'signal' as const }]
    const ok = reconcileFold(balanced, trades, 10_000, 10_100, 0)
    expect(ok.ok).toBe(true)
    expect(ok.quantityBalanced).toBe(true)
    // Drop the sell fill → unbalanced quantity → reconciliation fails.
    const unbalanced = balanced.filter(e => !(e.kind === 'fill' && e.side === 'sell'))
    expect(reconcileFold(unbalanced, trades, 10_000, 10_100, 0).quantityBalanced).toBe(false)
    // A trade P&L that does not match the ledger cash (net of fees) → cashConsistent false.
    expect(reconcileFold(balanced, [{ ...trades[0], pnl: 999 }], 10_000, 10_100, 0).cashConsistent).toBe(false)
  })
})
