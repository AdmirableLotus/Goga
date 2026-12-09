import { describe, it, expect } from 'vitest'
import type { BacktestConfig, Bar, Trade } from '../../../shared/strategy'
import { runWalkForward, reconcileFold, type ExecutionRecord, type WalkForwardConfig } from '../strategy/walkForward'

/**
 * W-04 CP-028 P2 — unique order identities, one-to-one terminal reconciliation, and strict rejection
 * of duplicate fills / missing identities / invalid timestamps / unmatched rejections.
 * Base commit for the regression demonstration: fa4dd69.
 *
 * DEFECT REPRODUCTIONS (each fails on fa4dd69, passes on the fix):
 *  D1 order-ids   — the execution ledger comes DIRECTLY from the engine and every order-bearing record
 *                   carries a UNIQUE orderId, SEPARATE from its tradeId. On base the ledger was
 *                   reconstructed from trades and carried no orderId at all.
 *  D2 duplicate   — an order reported as BOTH filled AND rejected (two terminals for one order) is
 *                   rejected by the 1:1 rule. On base, reconciliation keyed off tradeId and accepted it.
 *  D3 unmatched   — an order-rejection that references no existing order is rejected. On base it was
 *                   invisible (only forward "every order has a terminal" was checked).
 *  D4 timestamp   — a fill with a NON-EMPTY but UNPARSEABLE timestamp is rejected. On base, records
 *                   only required a non-empty string, so a garbage timestamp passed.
 *
 * CONTROLS (pass on base too): the engine's own ledger for a selected fold reconciles ok; a
 * no-selection fold is a KNOWN flat 0% (a genuine no-trade outcome, not an unknown).
 *
 * The file imports ONLY symbols that exist on the base commit, and the fixtures set `orderId` as a
 * plain runtime field (types are stripped by the test transform), so every failure below is a genuine
 * behavioural failure on base — not a module-load or type error. Offline/simulated throughout.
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

const trade = (over: Partial<Trade> = {}): Trade => ({
  entryIndex: 0, entryTime: 't1', entryPrice: 100, exitIndex: 1, exitTime: 't2', exitPrice: 110,
  qty: 10, pnl: 100, pnlPct: 0.1, barsHeld: 1, exitReason: 'signal', ...over,
})

/** A correctly-linked, balanced round trip from the engine's own shape: each order and its terminal
 *  share a UNIQUE orderId; tradeId 'A' groups the round trip and is SEPARATE from the order ids. */
function linkedLedger(): ExecutionRecord[] {
  return [
    { kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'buy', qty: 10, price: 100, at: '2026-01-01T00:00:00Z', reason: '', orderId: 'ord-0', tradeId: 'A' },
    { kind: 'fill', foldIndex: 0, strategyId: 'sma-cross', side: 'buy', qty: 10, price: 100, at: '2026-01-01T00:00:00Z', reason: '', orderId: 'ord-0', tradeId: 'A' },
    { kind: 'order', foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 10, price: 110, at: '2026-01-02T00:00:00Z', reason: '', orderId: 'ord-1', tradeId: 'A' },
    { kind: 'fill', foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 10, price: 110, at: '2026-01-02T00:00:00Z', reason: '', orderId: 'ord-1', tradeId: 'A' },
  ]
}

// ── D1: the engine emits unique order identities, separate from trade identities ────────────────────

describe('W-04 CP-028 P2 — order identities from the engine (D1)', () => {
  it('[DEFECT REPRO] every order-bearing record carries a unique orderId distinct from tradeId', () => {
    const r = runWalkForward(series(300), FIELD, CFG, { at: '2026-06-01T00:00:00Z' })
    const selected = r.folds.filter(f => f.selected)
    expect(selected.length).toBeGreaterThan(0)
    const orderBearing = r.folds.flatMap(f => f.executions)
      .filter(e => e.kind === 'order' || e.kind === 'fill' || e.kind === 'forced-liquidation' || e.kind === 'order-rejection')
    expect(orderBearing.length).toBeGreaterThan(0)
    for (const e of orderBearing) {
      // On base these records were reconstructed from trades and had NO orderId (undefined).
      expect(typeof (e as any).orderId).toBe('string')
      expect((e as any).orderId).not.toBe('')
    }
    // Order ids are SEPARATE from trade ids (a fill's orderId is not merely a copy of its tradeId).
    const fillWithTrade = orderBearing.find(e => e.kind === 'fill' && e.tradeId)
    expect(fillWithTrade).toBeDefined()
    expect((fillWithTrade as any).orderId).not.toBe((fillWithTrade as any).tradeId)
    // Within one fold, every order's id is unique (a 1:1 order↔terminal mapping needs this).
    for (const f of selected) {
      const ids = f.executions.filter(e => e.kind === 'order').map(e => (e as any).orderId)
      expect(new Set(ids).size).toBe(ids.length)
    }
  })

  it('[CONTROL] the engine ledger of every selected fold reconciles ok', () => {
    const r = runWalkForward(series(300), FIELD, CFG, { at: '2026-06-01T00:00:00Z' })
    const selected = r.folds.filter(f => f.selected)
    expect(selected.length).toBeGreaterThan(0)
    for (const f of selected) expect(f.selected!.reconciliation.ok).toBe(true)
  })
})

// ── D2: a duplicate terminal (filled AND rejected) breaks the 1:1 rule ──────────────────────────────

describe('W-04 CP-028 P2 — one-to-one terminal reconciliation (D2)', () => {
  it('[DEFECT REPRO] an order reported as BOTH filled and rejected is rejected as a duplicate terminal', () => {
    const execs = linkedLedger()
    // Add a SECOND terminal for the sell order ord-1: it was already filled; now also "rejected".
    // Aggregate quantities (10/10) and cash (+100) still balance, so a tradeId-only check accepts it.
    execs.push({ kind: 'order-rejection', foldIndex: 0, strategyId: 'sma-cross', side: 'sell', qty: 0, price: null, at: '2026-01-02T00:00:00Z', reason: 'spurious second terminal', orderId: 'ord-1', tradeId: 'A' })
    const rec = reconcileFold(execs, [trade()], 10_000, 10_100, 0)
    expect(rec.quantityBalanced).toBe(true)
    expect(rec.terminalStatesValid).toBe(false)
    expect(rec.ok).toBe(false)
  })
})

// ── D3: an order-rejection that references no order is rejected ──────────────────────────────────────

describe('W-04 CP-028 P2 — unmatched rejection (D3)', () => {
  it('[DEFECT REPRO] an order-rejection referencing no existing order is rejected', () => {
    const execs = linkedLedger()
    execs.push({ kind: 'order-rejection', foldIndex: 0, strategyId: 'sma-cross', side: 'buy', qty: 0, price: null, at: '2026-01-03T00:00:00Z', reason: 'rejection for an order that does not exist', orderId: 'ghost', tradeId: 'Z' })
    const rec = reconcileFold(execs, [trade()], 10_000, 10_100, 0)
    expect(rec.quantityBalanced).toBe(true)
    expect(rec.terminalStatesValid).toBe(false)
    expect(rec.ok).toBe(false)
  })
})

// ── D4: a non-empty but unparseable timestamp is rejected ───────────────────────────────────────────

describe('W-04 CP-028 P2 — invalid timestamps (D4)', () => {
  it('[DEFECT REPRO] a fill with a non-empty but unparseable timestamp is rejected', () => {
    const execs = linkedLedger()
    execs[3] = { ...execs[3], at: 'notadate' }   // non-empty, but Date.parse → NaN
    const rec = reconcileFold(execs, [trade()], 10_000, 10_100, 0)
    expect(rec.recordsValid).toBe(false)
    expect(rec.ok).toBe(false)
  })

  it('[CONTROL] the correctly-timestamped linked ledger reconciles ok', () => {
    const rec = reconcileFold(linkedLedger(), [trade()], 10_000, 10_100, 0)
    expect(rec.ok).toBe(true)
    expect(rec.identitiesValid).toBe(true)
    expect(rec.terminalStatesValid).toBe(true)
    expect(rec.recordsValid).toBe(true)
  })
})

// ── no-trade vs failed reconciliation: a no-selection fold is a KNOWN flat 0% ────────────────────────

describe('W-04 CP-028 P2 — a no-selection fold is a genuine no-trade outcome', () => {
  it('[CONTROL] folds with no selection are reported as a flat 0% in the inclusive average (not unknown)', () => {
    // Impossible risk gate → nothing is ever selected. Every fold held cash: a KNOWN flat 0% return.
    const r = runWalkForward(series(300), FIELD, { ...CFG, riskLimits: { minTrades: 1_000_000 } }, { at: '2026-06-01T00:00:00Z' })
    expect(r.aggregate.selectedFolds).toBe(0)
    expect(r.aggregate.noSelectionFolds).toBe(r.aggregate.foldCount)
    // No selection anywhere → no trusted return → inclusive average is a flat 0% (cash), not a fabricated number.
    expect(r.aggregate.avgTestReturnInclNoSelection).toBe(0)
    expect(r.aggregate.reconciliationFailures).toBe(0)
  })
})
