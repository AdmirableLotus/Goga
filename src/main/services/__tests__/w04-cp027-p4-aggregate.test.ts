import { describe, it, expect } from 'vitest'
import { runWalkForward, successFolds, type FoldOutcome, type SelectedStrategy, type WalkForwardConfig } from '../strategy/walkForward'
import type { BacktestConfig, Bar } from '../../../shared/strategy'

/**
 * W-04 CP-027 P4 (C) — a FAILED reconciliation must not enter the successful research aggregates.
 * Base commit for the regression demonstration: 7f9ed55.
 *
 * This file imports `successFolds`, which the fix introduces. On the base commit the import does not
 * resolve, so the demonstration is: the base has no mechanism to exclude a failed-reconciliation fold
 * from the success aggregates; the fix adds `successFolds` (used by runWalkForward) and the
 * `aggregate.reconciliationFailures` count. Offline/simulated throughout.
 */

/** A selected fold whose reconciliation.ok is `ok`. Only the fields successFolds inspects are real. */
function fold(index: number, ok: boolean): FoldOutcome {
  const selected = {
    configId: 'cfg', strategyId: 'sma-cross', params: {}, config: {} as BacktestConfig,
    validationReturn: 0, testReturn: 0.5, testDrawdown: 0, turnover: 0, totalFees: 0, totalSpreadCost: 0,
    beatBuyHold: true, validationInputsFingerprint: '', testInputsFingerprint: '', testResultHash: '',
    reconciliation: {
      buyQty: 0, sellQty: 0, quantityBalanced: true, orders: 0, fills: 0, ordersCoverFills: true,
      tradePnl: 0, equityDelta: 0, cashConsistent: true, totalFees: 0,
      identitiesValid: ok, terminalStatesValid: ok, recordsValid: true, ok,
    },
  } as unknown as SelectedStrategy
  return {
    index, trainFrom: '', trainTo: '', validationFrom: '', validationTo: '', testFrom: '', testTo: '',
    dataFingerprints: { train: '', validation: '', test: '' },
    regime: 'bull', buyHoldTestReturn: 0, candidates: [], selected, executions: [],
  }
}

describe('W-04 CP-027 P4 — failed reconciliation excluded from success aggregates (C)', () => {
  it('[DEFECT REPRO] successFolds keeps only selected folds whose reconciliation is ok', () => {
    const folds = [fold(0, true), fold(1, false), fold(2, true)]
    const kept = successFolds(folds)
    expect(kept.map(f => f.index)).toEqual([0, 2])   // the failed-reconciliation fold (1) is excluded
  })

  // Not a baseline control: it asserts the fix's new reconciliationFailures field, so it only holds
  // on the fix (the base lacks the field). It confirms a healthy run reports zero failures.
  it('[FIX] a normal run reconciles every selected fold (zero failures)', () => {
    const r = runWalkForward(series(300), FIELD, CFG, { at: '2026-06-01T00:00:00Z' })
    expect(r.aggregate.reconciliationFailures).toBe(0)
    for (const f of r.folds) if (f.selected) expect(f.selected.reconciliation.ok).toBe(true)
  })
})

function series(n = 300, seed = 0): Bar[] {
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
const BASE: Omit<BacktestConfig, 'strategyId' | 'params'> = {
  startingCapital: 10_000, commissionPerShare: 0.005, slippageBps: 5,
  riskPct: 1, maxPositionPct: 25, stopAtrMultiple: 2, atrPeriod: 14,
}
const FIELD: BacktestConfig[] = [
  { strategyId: 'sma-cross', params: { fast: 5, slow: 15 }, ...BASE },
  { strategyId: 'breakout', params: { lookback: 20, exitLookback: 10 }, ...BASE },
]
const CFG: WalkForwardConfig = { trainBars: 60, validationBars: 30, testBars: 30, step: 30, riskLimits: { minTrades: 1 } }
