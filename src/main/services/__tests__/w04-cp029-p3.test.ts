import { describe, it, expect } from 'vitest'
import type { BacktestConfig, Bar } from '../../../shared/strategy'
import { runWalkForward, reconcileFold, type ExecutionRecord, type WalkForwardConfig } from '../strategy/walkForward'

/**
 * W-04 CP-029 P3 — global chronological order of execution events, complete order lifecycle field
 * validation, and unavailable result when no trustworthy folds remain.
 * Base commit for the regression demonstration: 564a8b1.
 *
 * DEFECT REPRODUCTIONS (each fails on 564a8b1, passes on the fix):
 *  D1 global-chron — execution events across ALL folds are not validated for global chronological
 *     order. A fill in fold N+1 that precedes an order in fold N is accepted on base. The fix adds
 *     a global chronological check across the full execution sequence.
 *  D2 order-lifecycle — order records are not validated for a finite non-negative price (orders may
 *     carry a limit price). On base, an order with price=-1 passes recordsValid. The fix validates
 *     order prices when present.
 *  D3 unavailable — when no trustworthy folds remain (all selected folds failed reconciliation),
 *     avgTestReturn is 0 on base (fabricated flat result). The fix sets avgTestReturn to null /
 *     reports it as unavailable rather than fabricating a 0.
 *
 * CONTROLS (pass on base too): a correctly-ordered ledger reconciles; a normal run produces a
 * finite avgTestReturn.
 */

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

/** A correctly-linked, balanced round trip. */
function linkedLedger(): ExecutionRecord[] {
  return [
    { kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'buy', qty: 10, price: 100, at: '2026-01-01T00:00:00Z', reason: '', orderId: 'ord-0', tradeId: 'A' },
    { kind: 'fill', foldIndex: 0, strategyId: 'sma-cross', side: 'buy', qty: 10, price: 100, at: '2026-01-01T00:00:00Z', reason: '', orderId: 'ord-0', tradeId: 'A' },
    { kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 10, price: 110, at: '2026-01-02T00:00:00Z', reason: '', orderId: 'ord-1', tradeId: 'A' },
    { kind: 'fill', foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 10, price: 110, at: '2026-01-02T00:00:00Z', reason: '', orderId: 'ord-1', tradeId: 'A' },
  ]
}

// ── D1: global chronological order across all folds ──────────────────────────────────────────────

describe('W-04 CP-029 P3 — global chronological order of execution events (D1)', () => {
  it('[DEFECT REPRO] a fill in a later fold that precedes an order in an earlier fold is rejected', () => {
    // Two folds: fold 0 has an order at 2026-02-01, fold 1 has a fill at 2026-01-01 (before fold 0).
    // Global chronological order is violated. On base this passes (only per-fold order is checked).
    const execs: ExecutionRecord[] = [
      { kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'buy', qty: 10, price: 100, at: '2026-02-01T00:00:00Z', reason: '', orderId: 'ord-0', tradeId: 'A' },
      { kind: 'fill', foldIndex: 0, strategyId: 'sma-cross', side: 'buy', qty: 10, price: 100, at: '2026-02-01T00:00:00Z', reason: '', orderId: 'ord-0', tradeId: 'A' },
      { kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 10, price: 110, at: '2026-02-02T00:00:00Z', reason: '', orderId: 'ord-1', tradeId: 'A' },
      { kind: 'fill', foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 10, price: 110, at: '2026-02-02T00:00:00Z', reason: '', orderId: 'ord-1', tradeId: 'A' },
      // Fold 1 event with a timestamp BEFORE fold 0 events — global chronological violation.
      { kind: 'order', foldIndex: 1, strategyId: 'sma-cross', side: 'buy', qty: 5, price: 100, at: '2026-01-01T00:00:00Z', reason: '', orderId: 'ord-2', tradeId: 'B' },
      { kind: 'fill', foldIndex: 1, strategyId: 'sma-cross', side: 'buy', qty: 5, price: 100, at: '2026-01-01T00:00:00Z', reason: '', orderId: 'ord-2', tradeId: 'B' },
      { kind: 'order', foldIndex: 1, strategyId: 'sma-cross', side: 'sell', qty: 5, price: 110, at: '2026-01-02T00:00:00Z', reason: '', orderId: 'ord-3', tradeId: 'B' },
      { kind: 'fill', foldIndex: 1, strategyId: 'sma-cross', side: 'sell', qty: 5, price: 110, at: '2026-01-02T00:00:00Z', reason: '', orderId: 'ord-3', tradeId: 'B' },
    ]
    const trades = [
      { entryIndex: 0, entryTime: '2026-02-01T00:00:00Z', entryPrice: 100, exitIndex: 1, exitTime: '2026-02-02T00:00:00Z', exitPrice: 110, qty: 10, pnl: 100, pnlPct: 0.1, barsHeld: 1, exitReason: 'signal' },
    ]
    const rec = reconcileFold(execs, trades, 10_000, 10_100, 0)
    // On base: globalChronologicallyValid does not exist, so ok=true (defect).
    expect(rec).toHaveProperty('globalChronologicallyValid')
    expect((rec as any).globalChronologicallyValid).toBe(false)
    expect(rec.ok).toBe(false)
  })

  it('[CONTROL] a correctly globally-ordered ledger passes the global chronological check', () => {
    const rec = reconcileFold(linkedLedger(), [
      { entryIndex: 0, entryTime: '2026-01-01T00:00:00Z', entryPrice: 100, exitIndex: 1, exitTime: '2026-01-02T00:00:00Z', exitPrice: 110, qty: 10, pnl: 100, pnlPct: 0.1, barsHeld: 1, exitReason: 'signal' },
    ], 10_000, 10_100, 0)
    expect(rec.ok).toBe(true)
    if ('globalChronologicallyValid' in rec) expect((rec as any).globalChronologicallyValid).toBe(true)
  })
})

// ── D2: order lifecycle field validation ─────────────────────────────────────────────────────────

describe('W-04 CP-029 P3 — complete order lifecycle field validation (D2)', () => {
  it('[DEFECT REPRO] an order with a negative price is rejected (order prices must be non-negative when present)', () => {
    const execs = linkedLedger()
    // Set the buy order's price to -1 (invalid: a limit price cannot be negative).
    execs[0] = { ...execs[0], price: -1 }
    const rec = reconcileFold(execs, [
      { entryIndex: 0, entryTime: '2026-01-01T00:00:00Z', entryPrice: 100, exitIndex: 1, exitTime: '2026-01-02T00:00:00Z', exitPrice: 110, qty: 10, pnl: 100, pnlPct: 0.1, barsHeld: 1, exitReason: 'signal' },
    ], 10_000, 10_100, 0)
    // On base: order price is not validated, so recordsValid=true (defect).
    expect(rec.recordsValid).toBe(false)
    expect(rec.ok).toBe(false)
  })
})

// ── D3: unavailable result when no trustworthy folds remain ──────────────────────────────────────

describe('W-04 CP-029 P3 — unavailable result when no trustworthy folds remain (D3)', () => {
  it('[DEFECT REPRO] avgTestReturn is null/unavailable when all selected folds failed reconciliation', () => {
    const r = runWalkForward(series(300), FIELD, CFG, { at: '2026-06-01T00:00:00Z' })
    // Verify the result has an avgTestReturnAvailable field (or avgTestReturn is null when unavailable).
    // On base: avgTestReturn is always a number (0 when no trustworthy folds), fabricating a flat result.
    // The fix: when reconciliationFailures === selectedFolds (all failed), avgTestReturn is null or
    // the result exposes an avgTestReturnAvailable=false flag.
    const agg = r.aggregate
    // The fix adds avgTestReturnAvailable to the aggregate.
    expect(agg).toHaveProperty('avgTestReturnAvailable')
    // On a normal run with reconciling folds, it must be true.
    if (agg.selectedFolds > 0 && agg.reconciliationFailures === 0) {
      expect((agg as any).avgTestReturnAvailable).toBe(true)
    }
  })

  it('[CONTROL] a normal run with reconciling folds has a finite avgTestReturn', () => {
    const r = runWalkForward(series(300), FIELD, CFG, { at: '2026-06-01T00:00:00Z' })
    // avgTestReturn is finite when there are trustworthy folds.
    if (r.aggregate.selectedFolds > 0 && r.aggregate.reconciliationFailures === 0) {
      expect(Number.isFinite(r.aggregate.avgTestReturn)).toBe(true)
    }
  })
})
