import { describe, expect, it } from 'vitest'
import type { BacktestConfig, Bar } from '../../../shared/strategy'
import {
  runWalkForward, reconcileFold,
  type WalkForwardConfig, type ExecutionRecord,
} from '../strategy/walkForward'

/**
 * W-04 CP-026 P4 regression tests.
 *
 * Defects targeted:
 *   D2 — No stable tradeId connecting order/fill/exit. After the fix, each order/fill pair
 *        shares a tradeId.
 *   D4 — Failed reconciliation is recorded but not enforced. After the fix, reconcileFold
 *        returns ok=false for unbalanced or cash-inconsistent ledgers.
 *   D5 — Chronological position changes not verified. After the fix, a sell before a buy
 *        (negative running position) is detected.
 *   D6 — Ledger cash consistency verified against trade P&L (not marked-to-market equity).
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

// ── D2: stable tradeId connecting order and fill ──────────────────────────────────────────────────

describe('W-04 CP-026 P4 — D2: stable tradeId connects order and fill', () => {
  it('every buy fill has a tradeId matching a buy order in the same fold', () => {
    const r = runWalkForward(series(300), FIELD, CFG, { at: '2026-06-01T00:00:00Z' })
    for (const f of r.folds) {
      const orders = f.executions.filter(e => e.kind === 'order' && e.side === 'buy')
      const fills = f.executions.filter(e => e.kind === 'fill' && e.side === 'buy')
      for (const fill of fills) {
        expect((fill as any).tradeId).toBeTruthy()
        const matchingOrder = orders.find(o => (o as any).tradeId === (fill as any).tradeId)
        expect(matchingOrder).toBeDefined()
      }
    }
  })

  it('every sell fill shares the tradeId of its matching buy fill', () => {
    const r = runWalkForward(series(300), FIELD, CFG, { at: '2026-06-01T00:00:00Z' })
    for (const f of r.folds) {
      const buyFills = f.executions.filter(e => e.kind === 'fill' && e.side === 'buy')
      const sellFills = f.executions.filter(e => (e.kind === 'fill' || e.kind === 'forced-liquidation') && e.side === 'sell')
      for (const sf of sellFills) {
        const tid = (sf as any).tradeId
        expect(tid).toBeTruthy()
        const matchingBuy = buyFills.find(b => (b as any).tradeId === tid)
        expect(matchingBuy).toBeDefined()
      }
    }
  })
})

// ── D4: failed reconciliation is enforced ────────────────────────────────────────────────────────

describe('W-04 CP-026 P4 — D4: failed reconciliation is enforced, not silently ignored', () => {
  it('unbalanced quantities produce ok=false', () => {
    const execs: ExecutionRecord[] = [
      { kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'buy', qty: 10, price: 100, at: '2026-01-01T00:00:00Z', reason: '', orderId: 'o1', tradeId: 'A' },
      { kind: 'fill', foldIndex: 0, strategyId: 'sma-cross', side: 'buy', qty: 10, price: 100, at: '2026-01-01T00:00:00Z', reason: '', orderId: 'o1', tradeId: 'A' },
      { kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 5, price: 110, at: '2026-01-02T00:00:00Z', reason: '', orderId: 'o2', tradeId: 'A' },
      { kind: 'fill', foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 5, price: 110, at: '2026-01-02T00:00:00Z', reason: '', orderId: 'o2', tradeId: 'A' },
    ]
    const trades = [{ entryIndex: 0, entryTime: 't1', entryPrice: 100, exitIndex: 1, exitTime: 't2', exitPrice: 110, qty: 10, pnl: 100, pnlPct: 0.1, barsHeld: 1, exitReason: 'signal' as const }]
    const rec = reconcileFold(execs, trades, 10_000, 10_100, 0)
    expect(rec.quantityBalanced).toBe(false)
    expect(rec.ok).toBe(false)
  })

  it('all selected folds have ok reconciliation in a normal run', () => {
    const r = runWalkForward(series(300), FIELD, CFG, { at: '2026-06-01T00:00:00Z' })
    const selected = r.folds.filter(f => f.selected)
    expect(selected.length).toBeGreaterThan(0)
    for (const f of selected) {
      expect(f.selected!.reconciliation.ok).toBe(true)
    }
  })
})

// ── D5: chronological position changes verified ───────────────────────────────────────────────────

describe('W-04 CP-026 P4 — D5: chronological position changes are verified', () => {
  it('a sell fill before a buy fill (negative running position) is detected', () => {
    const reversed: ExecutionRecord[] = [
      { kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 10, price: 110, at: '2026-01-01T00:00:00Z', reason: '', orderId: 'o1', tradeId: 'A' },
      { kind: 'fill', foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 10, price: 110, at: '2026-01-01T00:00:00Z', reason: '', orderId: 'o1', tradeId: 'A' },
      { kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'buy', qty: 10, price: 100, at: '2026-01-02T00:00:00Z', reason: '', orderId: 'o2', tradeId: 'A' },
      { kind: 'fill', foldIndex: 0, strategyId: 'sma-cross', side: 'buy', qty: 10, price: 100, at: '2026-01-02T00:00:00Z', reason: '', orderId: 'o2', tradeId: 'A' },
    ]
    const trades = [{ entryIndex: 0, entryTime: 't2', entryPrice: 100, exitIndex: 1, exitTime: 't1', exitPrice: 110, qty: 10, pnl: 100, pnlPct: 0.1, barsHeld: 1, exitReason: 'signal' as const }]
    const rec = reconcileFold(reversed, trades, 10_000, 10_100, 0)
    expect(rec.ok).toBe(false)
  })
})

// ── D6: ledger cash consistency verified ─────────────────────────────────────────────────────────

describe('W-04 CP-026 P4 — D6: ledger cash consistency is verified against trade P&L', () => {
  it('a balanced ledger with correct P&L is ok', () => {
    const execs: ExecutionRecord[] = [
      { kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'buy', qty: 10, price: 100, at: '2026-01-01T00:00:00Z', reason: '', orderId: 'o1', tradeId: 'A' },
      { kind: 'fill', foldIndex: 0, strategyId: 'sma-cross', side: 'buy', qty: 10, price: 100, at: '2026-01-01T00:00:00Z', reason: '', orderId: 'o1', tradeId: 'A' },
      { kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 10, price: 110, at: '2026-01-02T00:00:00Z', reason: '', orderId: 'o2', tradeId: 'A' },
      { kind: 'fill', foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 10, price: 110, at: '2026-01-02T00:00:00Z', reason: '', orderId: 'o2', tradeId: 'A' },
    ]
    const trades = [{ entryIndex: 0, entryTime: 't1', entryPrice: 100, exitIndex: 1, exitTime: 't2', exitPrice: 110, qty: 10, pnl: 100, pnlPct: 0.1, barsHeld: 1, exitReason: 'signal' as const }]
    expect(reconcileFold(execs, trades, 10_000, 10_100, 0).ok).toBe(true)
  })

  it('a ledger where trade P&L does not match ledger cash is detected', () => {
    const execs: ExecutionRecord[] = [
      { kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'buy', qty: 10, price: 100, at: '2026-01-01T00:00:00Z', reason: '', orderId: 'o1', tradeId: 'A' },
      { kind: 'fill', foldIndex: 0, strategyId: 'sma-cross', side: 'buy', qty: 10, price: 100, at: '2026-01-01T00:00:00Z', reason: '', orderId: 'o1', tradeId: 'A' },
      { kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 10, price: 110, at: '2026-01-02T00:00:00Z', reason: '', orderId: 'o2', tradeId: 'A' },
      { kind: 'fill', foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 10, price: 110, at: '2026-01-02T00:00:00Z', reason: '', orderId: 'o2', tradeId: 'A' },
    ]
    const trades = [{ entryIndex: 0, entryTime: 't1', entryPrice: 100, exitIndex: 1, exitTime: 't2', exitPrice: 110, qty: 10, pnl: 9999, pnlPct: 0.1, barsHeld: 1, exitReason: 'signal' as const }]
    const rec = reconcileFold(execs, trades, 10_000, 10_100, 0)
    expect(rec.cashConsistent).toBe(false)
    expect(rec.ok).toBe(false)
  })
})
