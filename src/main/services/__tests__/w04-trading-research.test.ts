import fs from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'
import type { BacktestConfig, Bar } from '../../../shared/strategy'
import {
  DEFAULT_RISK_LIMITS, runExperiment, reproduceExperiment, splitIndex,
  assertValidBars, resolveRiskLimits, computeExperimentFingerprint,
} from '../strategy/experiment'
import type { DecisionRecord } from '../aitrader/decisionRecord'

/**
 * W-04 acceptance: autonomous trading research — out-of-sample experiments.
 *
 * The experiments are pure, offline and order-free. These tests pin the properties that make the
 * research honest: a deterministic train/held-out split, NO held-out leakage into selection, risk
 * limits that gate candidates, transaction costs flowing through to the out-of-sample result,
 * comparison against baselines, an immutable decision journal, and bit-for-bit reproducibility.
 */

/** A deterministic synthetic price wave with a mild uptrend — enough for the crossover to trade. */
function wave(n = 240, { amp = 20, drift = 0.05, seed = 0 } = {}): Bar[] {
  const base = Date.parse('2026-01-01T00:00:00Z')
  const out: Bar[] = []
  for (let i = 0; i < n; i++) {
    const price = 100 + drift * i + amp * Math.sin((i + seed) / 8)
    const o = price, c = price + 0.4, h = Math.max(o, c) + 1, l = Math.min(o, c) - 1
    out.push({ t: new Date(base + i * 86_400_000).toISOString().slice(0, 10), o, h, l, c, v: 1_000 + i })
  }
  return out
}

const base: Omit<BacktestConfig, 'strategyId' | 'params'> = {
  startingCapital: 10_000, commissionPerShare: 0.005, slippageBps: 5,
  riskPct: 1, maxPositionPct: 25, stopAtrMultiple: 2, atrPeriod: 14,
}
const field: BacktestConfig[] = [
  { strategyId: 'sma-cross', params: { fast: 5, slow: 15 }, ...base },
  { strategyId: 'sma-cross', params: { fast: 8, slow: 30 }, ...base },
  { strategyId: 'sma-cross', params: { fast: 3, slow: 10 }, ...base },
]

describe('W-04 — the train/held-out split', () => {
  it('splits chronologically by fraction, with both sides non-empty', () => {
    expect(splitIndex(wave(100), { trainFraction: 0.7 })).toBe(70)
    const r = runExperiment(wave(240), field, { symbol: 'TEST' })
    expect(r.split.trainBars + r.split.testBars).toBe(240)
    expect(r.split.index).toBe(168)
    // The training window ends before the held-out window begins (no overlap, in order).
    expect(r.split.trainTo < r.split.testFrom).toBe(true)
  })

  it('splits by an explicit date', () => {
    const bars = wave(100)
    const date = bars[60].t
    expect(splitIndex(bars, { splitDate: date })).toBe(60)
  })

  it('refuses a split that empties either side', () => {
    expect(() => splitIndex(wave(100), { trainFraction: 0 })).toThrow(/between 0 and 1/)
    expect(() => splitIndex(wave(100), { trainFraction: 1 })).toThrow(/between 0 and 1/)
    expect(() => splitIndex(wave(100), { splitDate: '2000-01-01' })).toThrow(/empty/)
    expect(() => splitIndex(wave(100), { splitDate: '2099-01-01' })).toThrow(/empty/)
  })
})

describe('W-04 — selection never sees the held-out data (no leakage)', () => {
  it('selects the same strategy regardless of what the held-out bars contain', () => {
    const a = wave(240)
    const idx = splitIndex(a, { trainFraction: 0.7 })
    // Identical TRAIN bars, completely different HELD-OUT bars (a crash instead of the wave).
    const crashTail = a.slice(idx).map((b, i) => ({ ...b, o: 100 - i, h: 101 - i, l: 98 - i, c: 99 - i }))
    const b = [...a.slice(0, idx), ...crashTail]

    const ra = runExperiment(a, field, { symbol: 'TEST', riskLimits: { minTrades: 1 } })
    const rb = runExperiment(b, field, { symbol: 'TEST', riskLimits: { minTrades: 1 } })

    expect(ra.selected).not.toBeNull()
    expect(ra.split.index).toBe(rb.split.index)
    // Selection and every in-sample record are identical — the held-out bars did not influence them.
    expect(rb.selected?.strategyId).toBe(ra.selected?.strategyId)
    expect(rb.selected?.params).toEqual(ra.selected?.params)
    expect(rb.candidates.map(c => c.inSample.resultHash)).toEqual(ra.candidates.map(c => c.inSample.resultHash))
    // …but the OUT-OF-SAMPLE result differs (different held-out bars), as it must.
    expect(rb.selected?.outOfSample.resultHash).not.toBe(ra.selected?.outOfSample.resultHash)
    expect(rb.experimentFingerprint).not.toBe(ra.experimentFingerprint)
  })
})

describe('W-04 — risk limits gate candidates before selection', () => {
  it('rejects every candidate when the trade-count floor cannot be met, and selects nothing', () => {
    const r = runExperiment(wave(240), field, { symbol: 'TEST', riskLimits: { minTrades: 10_000 } })
    expect(r.selected).toBeNull()
    expect(r.candidates.every(c => !c.eligible && c.rejectedBy === 'risk:min-trades')).toBe(true)
    expect(r.verdict.note).toMatch(/no eligible candidate/i)
    // Every rejection is journalled with the gate that stopped it.
    const rejections = r.decisions.filter(d => d.action === 'rejected')
    expect(rejections.length).toBe(field.length)
    expect(rejections.every(d => d.rejectedBy === 'risk:min-trades')).toBe(true)
  })

  it('rejects a candidate whose in-sample drawdown exceeds the limit', () => {
    const r = runExperiment(wave(240), field, { symbol: 'TEST', riskLimits: { maxDrawdown: 0 } })
    // With a zero drawdown limit, any candidate that drew down at all is rejected by that gate.
    expect(r.candidates.some(c => c.rejectedBy === 'risk:max-drawdown')).toBe(true)
  })

  it('exposes the resolved limits on the result (defaults merged)', () => {
    const r = runExperiment(wave(240), field, { symbol: 'TEST', riskLimits: { minTrades: 2 } })
    expect(r.riskLimits).toEqual({ ...DEFAULT_RISK_LIMITS, minTrades: 2 })
  })
})

describe('W-04 — baselines, costs and the verdict', () => {
  it('compares the held-out return against buy-and-hold and cash, and the verdict agrees', () => {
    const r = runExperiment(wave(240), field, { symbol: 'TEST', riskLimits: { minTrades: 1 } })
    expect(r.selected).not.toBeNull()
    const buyHold = r.baselines.find(b => b.name === 'buy-and-hold')!
    const cash = r.baselines.find(b => b.name === 'cash')!
    expect(cash.outOfSampleReturn).toBe(0)
    expect(r.verdict.beatBuyHold).toBe(r.selected!.outOfSampleReturn > buyHold.outOfSampleReturn)
    expect(r.verdict.beatCash).toBe(r.selected!.outOfSampleReturn > 0)
    expect(r.verdict.note).toMatch(/not a prediction|no order/i)
    // The overfitting gap is reported (in-sample minus out-of-sample).
    expect(r.selected!.degradation).toBeCloseTo(r.selected!.inSampleReturn - r.selected!.outOfSampleReturn, 10)
  })

  it('passes transaction costs through: higher fees/slippage lower the out-of-sample return', () => {
    const bars = wave(240)
    const cheap: BacktestConfig = { strategyId: 'sma-cross', params: { fast: 3, slow: 10 }, ...base, commissionPerShare: 0, slippageBps: 0, spreadBps: 0 }
    const dear: BacktestConfig = { ...cheap, commissionPerShare: 0.05, slippageBps: 50, spreadBps: 40 }
    const rc = runExperiment(bars, [cheap], { symbol: 'TEST', riskLimits: { minTrades: 1 } })
    const rd = runExperiment(bars, [dear], { symbol: 'TEST', riskLimits: { minTrades: 1 } })
    expect(rc.selected).not.toBeNull()
    expect(rd.selected).not.toBeNull()
    // Same bars, same rules — only costs differ — so the costly run cannot out-earn the cheap one.
    expect(rd.selected!.outOfSampleReturn).toBeLessThanOrEqual(rc.selected!.outOfSampleReturn)
    expect(rd.selected!.outOfSample.summary.totalFees).toBeGreaterThan(rc.selected!.outOfSample.summary.totalFees)
  })
})

describe('W-04 — the decision journal is immutable and complete', () => {
  it('freezes every decision record and records one per candidate plus the verdict', () => {
    const r = runExperiment(wave(240), field, { symbol: 'TEST', riskLimits: { minTrades: 1 } })
    // one decision per candidate + one final verdict decision
    expect(r.decisions.length).toBe(field.length + 1)
    expect(r.decisions.every(d => Object.isFrozen(d))).toBe(true)
    expect(() => { (r.decisions[0] as { action: string }).action = 'tampered' }).toThrow()
    // Exactly one candidate was 'acted' (selected); the field's others are 'rejected'.
    const candidateDecisions = r.decisions.slice(0, field.length)
    expect(candidateDecisions.filter(d => d.action === 'acted').length).toBe(1)
    // Every decision carries a strategy version and non-empty data sources (complete records).
    expect(r.decisions.every(d => d.strategyVersion && d.dataSources.length > 0)).toBe(true)
  })
})

describe('W-04 — reproducibility', () => {
  it('reproduces the whole experiment from the original bars, bit for bit', () => {
    const bars = wave(240)
    const r = runExperiment(bars, field, { symbol: 'TEST', at: '2026-06-01T00:00:00Z' })
    const rep = reproduceExperiment(r, bars)
    expect(rep.reproducible).toBe(true)
    expect(rep.reasons).toEqual([])
    // A second run on the same bars yields an identical fingerprint (the id/at aside).
    const r2 = runExperiment(bars, field, { symbol: 'TEST', at: '2026-06-01T00:00:00Z' })
    expect(r2.experimentFingerprint).toBe(r.experimentFingerprint)
  })

  it('detects divergence when the bars differ from the ones the record was made on', () => {
    const r = runExperiment(wave(240), field, { symbol: 'TEST' })
    const rep = reproduceExperiment(r, wave(240, { seed: 1 }))   // same shape, different prices
    expect(rep.reproducible).toBe(false)
    expect(rep.reasons.join(' ')).toMatch(/fingerprint|reproduce/i)
  })

  it('rejects an invalid experiment timestamp rather than substituting now()', () => {
    expect(() => runExperiment(wave(240), field, { at: 'not-a-date' })).toThrow(/invalid experiment timestamp/)
  })
})

describe('W-04 — offline and order-free', () => {
  it('marks synthetic-data experiments offline', () => {
    expect(runExperiment(wave(240), field, { symbol: 'TEST' }).offline).toBe(true)
  })

  it('the experiment module imports nothing from the broker, risk or order paths', () => {
    const src = fs.readFileSync(path.join(__dirname, '../strategy/experiment.ts'), 'utf8')
    const imports = [...src.matchAll(/from ['"]([^'"]+)['"]/g)].map(m => m[1])
    for (const spec of imports) {
      expect(spec, spec).not.toMatch(/broker|\/risk\/|\/orders|paperTrading|execution|alpaca/i)
    }
  })

  it('needs at least one candidate', () => {
    expect(() => runExperiment(wave(240), [], { symbol: 'TEST' })).toThrow(/at least one candidate/)
  })
})

// ── Research-integrity corrections — six independently reproduced failures ────────────────────────
describe('W-04 integrity — the six corrections', () => {
  // (1) Invalid, duplicate or out-of-order bar timestamps, and invalid numerical data, are refused.
  it('rejects invalid, duplicate or out-of-order timestamps and invalid OHLCV', () => {
    const good = wave(240)
    expect(() => assertValidBars(good)).not.toThrow()
    const dup = wave(10); dup[5] = { ...dup[5], t: dup[4].t }
    expect(() => assertValidBars(dup)).toThrow(/duplicate timestamp/)
    const ooo = wave(10); const tmp = ooo[6]; ooo[6] = ooo[7]; ooo[7] = tmp
    expect(() => assertValidBars(ooo)).toThrow(/out of order|duplicate/)
    const badT = wave(10); badT[3] = { ...badT[3], t: 'not-a-date' }
    expect(() => assertValidBars(badT)).toThrow(/invalid timestamp/)
    const nan = wave(10); nan[2] = { ...nan[2], c: NaN }
    expect(() => assertValidBars(nan)).toThrow(/invalid c/)
    const inf = wave(10); inf[2] = { ...inf[2], o: Infinity }
    expect(() => assertValidBars(inf)).toThrow(/invalid o/)
    const negV = wave(10); negV[2] = { ...negV[2], v: -1 }
    expect(() => assertValidBars(negV)).toThrow(/negative volume/)
    const ohlc = wave(10); ohlc[2] = { ...ohlc[2], h: ohlc[2].l - 1 }
    expect(() => assertValidBars(ohlc)).toThrow(/OHLC bounds/)
    // runExperiment refuses bad bars before doing anything.
    expect(() => runExperiment(dup, field, { symbol: 'TEST' })).toThrow(/duplicate timestamp/)
  })

  // (2) Risk limits are validated strictly: NaN, infinity and out-of-range values are rejected.
  it('rejects invalid risk limits (NaN, infinity, out of range, non-integer minTrades)', () => {
    expect(() => resolveRiskLimits({ maxDrawdown: NaN })).toThrow(/finite number/)
    expect(() => resolveRiskLimits({ maxExposure: Infinity })).toThrow(/finite number/)
    expect(() => resolveRiskLimits({ maxDrawdown: 1.5 })).toThrow(/between 0 and 1/)
    expect(() => resolveRiskLimits({ maxDrawdown: -0.1 })).toThrow(/between 0 and 1/)
    expect(() => resolveRiskLimits({ minTrades: -3 })).toThrow(/between 0 and/)
    expect(() => resolveRiskLimits({ minTrades: 2.5 })).toThrow(/whole number/)
    expect(() => runExperiment(wave(240), field, { riskLimits: { maxDrawdown: NaN } })).toThrow(/finite number/)
    // A valid partial resolves with defaults merged.
    expect(resolveRiskLimits({ minTrades: 3 })).toEqual({ ...DEFAULT_RISK_LIMITS, minTrades: 3 })
  })

  // (3) The ENTIRE decision journal is immutable — the array, not merely each record.
  it('freezes the whole journal array, not merely the individual records', () => {
    const r = runExperiment(wave(240), field, { symbol: 'TEST', riskLimits: { minTrades: 1 } })
    expect(Object.isFrozen(r.decisions)).toBe(true)
    expect(() => (r.decisions as DecisionRecord[]).push(r.decisions[0])).toThrow()
    expect(() => (r.decisions as DecisionRecord[]).pop()).toThrow()
    expect(() => { (r.decisions[0] as { action: string }).action = 'x' }).toThrow()
  })

  // (4) The fingerprint binds the whole experiment: tampering with any bound field is detected.
  it('binds data, candidates, limits, selection, baselines, verdict and journal into the fingerprint', () => {
    const bars = wave(240)
    const r = runExperiment(bars, field, { symbol: 'TEST', riskLimits: { minTrades: 1 } })
    expect(computeExperimentFingerprint(r)).toBe(r.experimentFingerprint)
    // Tamper with a baseline number → detected.
    const t1 = structuredClone(r); t1.baselines[0].outOfSampleReturn += 0.0001
    expect(computeExperimentFingerprint(t1)).not.toBe(t1.experimentFingerprint)
    expect(reproduceExperiment(t1, bars).reasons.join(' ')).toMatch(/tamper|altered/i)
    // Tamper with the verdict → detected.
    const t2 = structuredClone(r); t2.verdict.beatBuyHold = !t2.verdict.beatBuyHold
    expect(reproduceExperiment(t2, bars).reproducible).toBe(false)
    // Tamper with the selection's out-of-sample return → detected.
    const t3 = structuredClone(r); if (t3.selected) t3.selected.outOfSampleReturn += 1
    expect(reproduceExperiment(t3, bars).reproducible).toBe(false)
    // Tamper with a journal entry's recorded content → detected.
    const t4 = structuredClone(r); (t4.decisions[0] as { reasoning: string }).reasoning = 'rewritten'
    expect(computeExperimentFingerprint(t4)).not.toBe(t4.experimentFingerprint)
  })

  // (5) The whole experiment reproduces independently, and tampering is caught.
  it('reproduces the whole experiment from the bars and flags tampering', () => {
    const bars = wave(240)
    const r = runExperiment(bars, field, { symbol: 'TEST', at: '2026-06-01T00:00:00Z', riskLimits: { minTrades: 1 } })
    const rep = reproduceExperiment(r, bars)
    expect(rep.reproducible).toBe(true)
    expect(rep.reasons).toEqual([])
    // The fingerprint is independent of id/timestamp: a run at a different time matches.
    const later = runExperiment(bars, field, { symbol: 'TEST', at: '2027-01-01T00:00:00Z', riskLimits: { minTrades: 1 } })
    expect(later.experimentFingerprint).toBe(r.experimentFingerprint)
  })

  // (6) The held-out data is ALWAYS fingerprinted, even when no candidate qualifies.
  it('always fingerprints both segments, even when nothing is selected', () => {
    const r = runExperiment(wave(240), field, { symbol: 'TEST', riskLimits: { minTrades: 10_000 } })
    expect(r.selected).toBeNull()
    expect(r.dataFingerprints.train).toMatch(/^[0-9a-f]{64}$/)
    expect(r.dataFingerprints.heldOut).toMatch(/^[0-9a-f]{64}$/)
    expect(r.dataFingerprints.heldOut).not.toBe(r.dataFingerprints.train)
    // And it still reproduces, with the held-out fingerprint bound in.
    expect(reproduceExperiment(r, wave(240)).reproducible).toBe(true)
  })
})
