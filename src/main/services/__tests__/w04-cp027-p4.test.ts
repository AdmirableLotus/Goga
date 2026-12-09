import { describe, it, expect } from 'vitest'
import type { BacktestConfig, Bar, Trade } from '../../../shared/strategy'
import { runWalkForward, reconcileFold, type ExecutionRecord, type WalkForwardConfig } from '../strategy/walkForward'

/**
 * W-04 CP-027 P4 — exact order/fill identities, per-record validation, zero orders on no-selection.
 * Base commit for the regression demonstration: 7f9ed55.
 *
 * DEFECT REPRODUCTIONS (each fails on 7f9ed55, passes on the fix):
 *  A  identity   — a fill whose tradeId does not match its order is rejected EVEN WHEN aggregate
 *                  quantities and cash balance.
 *  D1 terminal   — an order left with no terminal outcome (no fill/forced-liq/rejection) is rejected.
 *  D2 record     — a fill with an empty timestamp is rejected (records must be well-formed).
 *  B  zero-order — a fold with NO selection emits ONLY strategy-rejection records: zero orders/fills.
 *
 * CONTROLS (pass on base too): a correctly-linked balanced ledger reconciles; a normal selected run
 * still produces an order/fill ledger.
 *
 * This file imports ONLY symbols that exist on the base commit, so every failure below is a genuine
 * behavioural failure on the base, not a module-load error. Offline/simulated throughout.
 */

const trade = (over: Partial<Trade> = {}): Trade => ({
  entryIndex: 0, entryTime: 't1', entryPrice: 100, exitIndex: 1, exitTime: 't2', exitPrice: 110,
  qty: 10, pnl: 100, pnlPct: 0.1, barsHeld: 1, exitReason: 'signal', ...over,
})

/** A correctly-linked, balanced round trip (buy 10 @100, sell 10 @110; P&L +100, no fees). CP-028 P2:
 *  each order and its terminal share a UNIQUE orderId (o1 entry, o2 exit); tradeId 'A' groups the
 *  whole round trip and is SEPARATE from the order identities. */
function linkedLedger(): ExecutionRecord[] {
  return [
    { kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'buy', qty: 10, price: 100, at: '2026-01-01T00:00:00Z', reason: '', orderId: 'o1', tradeId: 'A' },
    { kind: 'fill', foldIndex: 0, strategyId: 'sma-cross', side: 'buy', qty: 10, price: 100, at: '2026-01-01T00:00:00Z', reason: '', orderId: 'o1', tradeId: 'A' },
    { kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 10, price: 110, at: '2026-01-02T00:00:00Z', reason: '', orderId: 'o2', tradeId: 'A' },
    { kind: 'fill', foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 10, price: 110, at: '2026-01-02T00:00:00Z', reason: '', orderId: 'o2', tradeId: 'A' },
  ]
}

describe('W-04 CP-027 P4 — exact order/fill identities (A)', () => {
  it('[CONTROL] a correctly-linked balanced ledger reconciles ok (passes on base too)', () => {
    const rec = reconcileFold(linkedLedger(), [trade()], 10_000, 10_100, 0)
    expect(rec.ok).toBe(true)
    expect(rec.quantityBalanced).toBe(true)
    expect(rec.cashConsistent).toBe(true)
  })

  it('[DEFECT REPRO] rejects a mismatched fill identity even though quantities and cash balance', () => {
    const execs = linkedLedger()
    // CP-028 P2: corrupt ONLY the sell fill's ORDER id: it no longer resolves its sell order.
    // Quantities (10/10) and cash (+100 == P&L) still balance, so an aggregate-only check passes.
    execs[3] = { ...execs[3], orderId: 'ghost' }
    const rec = reconcileFold(execs, [trade()], 10_000, 10_100, 0)
    expect(rec.quantityBalanced).toBe(true)   // aggregate still balances...
    expect(rec.cashConsistent).toBe(true)
    expect(rec.identitiesValid).toBe(false)    // ...but the fill does not resolve any order
    expect(rec.ok).toBe(false)
  })
})

describe('W-04 CP-027 P4 — terminal-state and record validation (D)', () => {
  it('[DEFECT REPRO] rejects a ledger with an order left in no terminal state', () => {
    const execs = linkedLedger()
    // A dangling order (its own orderId o3) with no fill, forced-liquidation or rejection resolving it.
    execs.push({ kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'buy', qty: 0, price: 100, at: '2026-01-03T00:00:00Z', reason: 'dangling', orderId: 'o3', tradeId: 'X' })
    const rec = reconcileFold(execs, [trade()], 10_000, 10_100, 0)
    expect(rec.quantityBalanced).toBe(true)
    expect(rec.terminalStatesValid).toBe(false)
    expect(rec.ok).toBe(false)
  })

  it('[DEFECT REPRO] rejects a fill with an empty timestamp', () => {
    const execs = linkedLedger()
    execs[3] = { ...execs[3], at: '' }   // the sell fill has no timestamp
    const rec = reconcileFold(execs, [trade()], 10_000, 10_100, 0)
    expect(rec.recordsValid).toBe(false)
    expect(rec.ok).toBe(false)
  })
})

// ── (B) a no-selection fold places zero orders ────────────────────────────────────────────────────

/** A strictly-rising series: a Donchian breakout would make a NEW HIGH on every bar (including the
 *  last bar of each test window), so the base's final-bar probe emits a spurious order even when no
 *  candidate was selected. */
function risingSeries(n = 180): Bar[] {
  const baseT = Date.parse('2026-01-01T00:00:00Z')
  const out: Bar[] = []
  for (let i = 0; i < n; i++) {
    const c = 100 + i          // strictly increasing close
    const o = c - 0.5, h = c + 0.5, l = o - 0.5
    out.push({ t: new Date(baseT + i * 86_400_000).toISOString().slice(0, 10), o, h, l, c, v: 1_000 + i })
  }
  return out
}

const RISE_BASE: Omit<BacktestConfig, 'strategyId' | 'params'> = {
  startingCapital: 10_000, commissionPerShare: 0.005, slippageBps: 5,
  riskPct: 1, maxPositionPct: 25, stopAtrMultiple: 2, atrPeriod: 14,
}
// resolved[0] is the breakout (the candidate the base's no-selection probe would run).
const RISE_FIELD: BacktestConfig[] = [
  { strategyId: 'breakout', params: { lookback: 5, exitLookback: 3 }, ...RISE_BASE },
  { strategyId: 'sma-cross', params: { fast: 3, slow: 8 }, ...RISE_BASE },
]
const RISE_CFG: WalkForwardConfig = { trainBars: 30, validationBars: 15, testBars: 15, step: 15, riskLimits: { minTrades: 10_000 } }

describe('W-04 CP-027 P4 — a no-selection fold places zero orders (B)', () => {
  it('[DEFECT REPRO] every execution in a no-selection run is a strategy-rejection (no orders/fills)', () => {
    const r = runWalkForward(risingSeries(), RISE_FIELD, RISE_CFG, { at: '2026-06-01T00:00:00Z' })
    expect(r.aggregate.selectedFolds).toBe(0)                 // minTrades is impossible → nothing selected
    expect(r.aggregate.noSelectionFolds).toBe(r.aggregate.foldCount)
    const kinds = new Set(r.folds.flatMap(f => f.executions).map(e => e.kind))
    // The base emitted 'order' / 'order-rejection' from the non-selected probe; the fix emits none.
    expect([...kinds]).toEqual(['strategy-rejection'])
    for (const f of r.folds) for (const e of f.executions) expect(e.kind).toBe('strategy-rejection')
  })

  it('[CONTROL] a normal selected run still produces an order/fill ledger', () => {
    const r = runWalkForward(risingSeries(), RISE_FIELD, { ...RISE_CFG, riskLimits: { minTrades: 1 } }, { at: '2026-06-01T00:00:00Z' })
    const kinds = new Set(r.folds.flatMap(f => f.executions).map(e => e.kind))
    expect(kinds.has('order')).toBe(true)
    expect(kinds.has('fill')).toBe(true)
  })
})
