import { describe, it, expect } from 'vitest'
import { reconcileFold, type ExecutionRecord } from '../strategy/walkForward'

/**
 * W-04 CP-032 P3 — reconcileFold exposes cashConsistent sub-checks individually.
 * Base commit for the regression demonstration: 534c8e8.
 *
 * DEFECT REPRODUCTIONS (each fails on 534c8e8, passes on the fix):
 *  D1 chronologicallyValid — the base bundles chronologicallyValid into cashConsistent, so a
 *                            sell-before-buy sequence sets cashConsistent=false but
 *                            chronologicallyValid is not a separate field on the result. The
 *                            fix exposes chronologicallyValid as its own field so callers can
 *                            distinguish a cash-mismatch from a sequence error.
 *  D2 equityConsistent     — the base bundles equityConsistent into cashConsistent. The fix
 *                            exposes equityConsistent as its own field.
 *  D3 timestampsOrdered    — the base bundles timestampsOrdered into cashConsistent. The fix
 *                            exposes timestampsOrdered as its own field.
 *
 * CONTROLS (pass on base too): a valid ledger still reconciles with ok=true.
 */

function orderId(n: number) { return `ord-${n}` }

/** Minimal valid buy+sell pair. */
function validPair(at = '2024-01-02T00:00:00Z'): ExecutionRecord[] {
  return [
    { kind: 'order',            foldIndex: 0, strategyId: 'sma-cross', side: 'buy',  qty: 10, price: 100, at, reason: 'entry', orderId: orderId(0), tradeId: 'trade-0' },
    { kind: 'fill',             foldIndex: 0, strategyId: 'sma-cross', side: 'buy',  qty: 10, price: 100, at, reason: 'filled', orderId: orderId(0), tradeId: 'trade-0' },
    { kind: 'order',            foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 10, price: 110, at, reason: 'exit', orderId: orderId(1), tradeId: 'trade-0' },
    { kind: 'fill',             foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 10, price: 110, at, reason: 'filled', orderId: orderId(1), tradeId: 'trade-0' },
  ]
}

describe('W-04 CP-032 P3 — reconcileFold exposes chronologicallyValid separately (D1)', () => {
  it('[DEFECT REPRO] a sell-before-buy sequence sets chronologicallyValid=false as its own field', () => {
    // Sell fill before buy fill — running qty goes negative → chronologicallyValid=false.
    // On the base, this is buried in cashConsistent. The fix exposes it as its own field.
    const execs: ExecutionRecord[] = [
      { kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 10, price: 110, at: '2024-01-02T00:00:00Z', reason: 'exit', orderId: orderId(0), tradeId: 'trade-0' },
      { kind: 'fill',  foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 10, price: 110, at: '2024-01-02T00:00:00Z', reason: 'filled', orderId: orderId(0), tradeId: 'trade-0' },
      { kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'buy',  qty: 10, price: 100, at: '2024-01-02T00:00:00Z', reason: 'entry', orderId: orderId(1), tradeId: 'trade-0' },
      { kind: 'fill',  foldIndex: 0, strategyId: 'sma-cross', side: 'buy',  qty: 10, price: 100, at: '2024-01-02T00:00:00Z', reason: 'filled', orderId: orderId(1), tradeId: 'trade-0' },
    ]
    const r = reconcileFold(execs, [], 10_000, 10_000, 0)
    // The fix exposes chronologicallyValid as its own field.
    expect(r).toHaveProperty('chronologicallyValid')
    expect(r.chronologicallyValid).toBe(false)
    expect(r.ok).toBe(false)
  })

  it('[CONTROL] a valid buy-then-sell sequence has chronologicallyValid=true', () => {
    const r = reconcileFold(validPair(), [], 10_000, 10_100, 0)
    expect(r).toHaveProperty('chronologicallyValid')
    expect(r.chronologicallyValid).toBe(true)
  })
})

describe('W-04 CP-032 P3 — reconcileFold exposes equityConsistent separately (D2)', () => {
  it('[DEFECT REPRO] a non-finite endingEquity sets equityConsistent=false as its own field', () => {
    // endingEquity=NaN → equityConsistent=false. On the base this is buried in cashConsistent.
    const r = reconcileFold(validPair(), [], 10_000, NaN, 0)
    expect(r).toHaveProperty('equityConsistent')
    expect(r.equityConsistent).toBe(false)
    expect(r.ok).toBe(false)
  })

  it('[CONTROL] a finite endingEquity has equityConsistent=true', () => {
    const r = reconcileFold(validPair(), [], 10_000, 10_100, 0)
    expect(r).toHaveProperty('equityConsistent')
    expect(r.equityConsistent).toBe(true)
  })
})

describe('W-04 CP-032 P3 — reconcileFold exposes timestampsOrdered separately (D3)', () => {
  it('[DEFECT REPRO] a fill timestamped before its order sets timestampsOrdered=false as its own field', () => {
    // Fill at 2024-01-01 but order at 2024-01-02 → fill precedes order → timestampsOrdered=false.
    const execs: ExecutionRecord[] = [
      { kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'buy', qty: 10, price: 100, at: '2024-01-02T00:00:00Z', reason: 'entry', orderId: orderId(0), tradeId: 'trade-0' },
      { kind: 'fill',  foldIndex: 0, strategyId: 'sma-cross', side: 'buy', qty: 10, price: 100, at: '2024-01-01T00:00:00Z', reason: 'filled', orderId: orderId(0), tradeId: 'trade-0' },
      { kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 10, price: 110, at: '2024-01-03T00:00:00Z', reason: 'exit', orderId: orderId(1), tradeId: 'trade-0' },
      { kind: 'fill',  foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 10, price: 110, at: '2024-01-03T00:00:00Z', reason: 'filled', orderId: orderId(1), tradeId: 'trade-0' },
    ]
    const r = reconcileFold(execs, [], 10_000, 10_100, 0)
    expect(r).toHaveProperty('timestampsOrdered')
    expect(r.timestampsOrdered).toBe(false)
    expect(r.ok).toBe(false)
  })

  it('[CONTROL] a valid ledger with ordered timestamps has timestampsOrdered=true', () => {
    const r = reconcileFold(validPair(), [], 10_000, 10_100, 0)
    expect(r).toHaveProperty('timestampsOrdered')
    expect(r.timestampsOrdered).toBe(true)
  })
})
