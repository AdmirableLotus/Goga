import { describe, expect, it } from 'vitest'
import type { Bar, BacktestConfig } from '../../../shared/strategy'
import { ProvenanceLedger, orderDerivationRefusal, carriesPlatformSignal } from '../aitrader/provenance'
import { recordDecision, incompleteReasons, isComplete, summariseDecisions } from '../aitrader/decisionRecord'
import { researchRecord, reproduceResearch, fingerprintBars, resultHash, RESEARCH_ENGINE_VERSION } from '../strategy/research'

/**
 * W-02 acceptance (secondary workstream): structured signal provenance, complete decision records,
 * and reproducible offline backtest research. All pure — no filesystem, network or broker — and
 * NONE of it is wired into order execution (W-01 order doors stay frozen).
 */

// ── Structured signal provenance ─────────────────────────────────────────────

describe('W-02 — structured signal provenance (ID/record-based, not prose)', () => {
  it('mints one record per platform signal and dedups a re-read', () => {
    const l = new ProvenanceLedger()
    const a = l.mintPlatform(5512, 'agent-7', { id: 'p1' })
    const again = l.mintPlatform('5512', 'agent-7')
    expect(again.provenanceId).toBe(a.provenanceId)   // same signal → same record
    expect(l.isPlatform('p1')).toBe(true)
    const local = l.mintLocal({ id: 'p2' })
    expect(l.isPlatform('p2')).toBe(false)
    expect(l.get('p2')?.origin).toBe('local')
  })

  it('is structural: lineage is decided by provenance ids, not by the words in the reason', () => {
    const l = new ProvenanceLedger()
    const plat = l.mintPlatform(42, 'agent-x', { id: 'plat' })
    const mine = l.mintLocal({ id: 'mine' })

    // A reason with innocent prose cannot launder a platform-derived order: the id gives it away.
    expect(orderDerivationRefusal({ provenanceIds: [plat.provenanceId], reason: 'BTC broke the 20-bar high' }, l, 'broker.prepareOrder')).toMatch(/platform signal/i)
    // An order built only from Goga's own strategy signal is allowed.
    expect(orderDerivationRefusal({ provenanceIds: [mine.provenanceId], reason: 'SMA20 crossed SMA50' }, l, 'broker.prepareOrder')).toBeNull()
    // An id the ledger never minted is unknown lineage — fail closed.
    expect(orderDerivationRefusal({ provenanceIds: ['ghost'], reason: 'clean reason' }, l, 'paperTrading.order')).toMatch(/never minted|lineage/i)
  })

  it('still catches the prose markers as a second net when no provenance id is cited', () => {
    const l = new ProvenanceLedger()
    expect(orderDerivationRefusal({ provenanceIds: [], reason: 'copying another agent\'s signal from ai-trader' }, l, 'broker.prepareOrder')).toMatch(/platform signal/i)
    expect(carriesPlatformSignal('a long because the AI-Trader agent said so')).toBeTruthy()
    expect(carriesPlatformSignal('BTC broke the 20-bar high')).toBeNull()
  })

  it('serialises and restores, preserving platform dedup', () => {
    const l = new ProvenanceLedger()
    l.mintPlatform(1, 'a', { id: 'x1' }); l.mintLocal({ id: 'x2' })
    const restored = ProvenanceLedger.fromJSON(JSON.parse(JSON.stringify(l.toJSON())))
    expect(restored.isPlatform('x1')).toBe(true)
    expect(restored.mintPlatform('1', 'a').provenanceId).toBe('x1')   // dedup survived the round-trip
  })
})

// ── Complete decision records ────────────────────────────────────────────────

describe('W-02 — complete decision records (rejected opportunities included)', () => {
  const base = {
    symbol: 'AAPL', side: 'long' as const, action: 'acted' as const,
    reasoning: 'SMA5 crossed above SMA10', strategyId: 'sma-cross', strategyVersion: '2026.1',
    dataSources: ['alpaca:AAPL:1D:2026-01..2026-06'],
  }

  it('records a complete decision', () => {
    const r = recordDecision(base)
    expect(r.id).toMatch(/^dec-/)
    expect(r.action).toBe('acted')
    expect(r.dataSources).toContain('alpaca:AAPL:1D:2026-01..2026-06')
  })

  it('refuses an incomplete record: reasoning, strategy version, or data sources missing', () => {
    expect(() => recordDecision({ ...base, reasoning: '' })).toThrow(/reasoning/)
    expect(() => recordDecision({ ...base, strategyVersion: '' })).toThrow(/version/)
    expect(() => recordDecision({ ...base, dataSources: [] })).toThrow(/data sources/)
    expect(incompleteReasons({ ...base, reasoning: '' }).length).toBe(1)
    expect(isComplete(base)).toBe(true)
  })

  it('records a REJECTED opportunity with its reasoning and the gate that rejected it', () => {
    const rej = recordDecision({ ...base, action: 'rejected', reasoning: 'exposure cap already reached', rejectedBy: 'risk:max-exposure' })
    expect(rej.action).toBe('rejected')
    expect(rej.rejectedBy).toBe('risk:max-exposure')
    // A rejection with no named gate is incomplete.
    expect(() => recordDecision({ ...base, action: 'rejected', rejectedBy: '' })).toThrow(/rule or gate/)
  })

  it('summarises acted/rejected/deferred and rejections by gate', () => {
    const recs = [
      recordDecision(base),
      recordDecision({ ...base, action: 'rejected', reasoning: 'r', rejectedBy: 'risk:max-exposure' }),
      recordDecision({ ...base, action: 'rejected', reasoning: 'r', rejectedBy: 'risk:max-exposure' }),
      recordDecision({ ...base, action: 'rejected', reasoning: 'r', rejectedBy: 'provenance:platform', provenanceIds: ['plat'] }),
      recordDecision({ ...base, action: 'deferred', reasoning: 'waiting for the next bar' }),
    ]
    const s = summariseDecisions(recs)
    expect(s).toMatchObject({ total: 5, acted: 1, rejected: 3, deferred: 1, platformDerived: 1 })
    expect(s.rejectionsByGate[0]).toEqual({ gate: 'risk:max-exposure', count: 2 })
  })
})

// ── Reproducible offline backtest research ───────────────────────────────────

/** A deterministic synthetic price wave, enough to make the crossover strategy trade. */
function wave(n = 160): Bar[] {
  const base = Date.parse('2026-01-01T00:00:00Z')
  const out: Bar[] = []
  for (let i = 0; i < n; i++) {
    const price = 100 + 20 * Math.sin(i / 8)
    const o = price, c = price + 0.4, h = Math.max(o, c) + 1, l = Math.min(o, c) - 1
    out.push({ t: new Date(base + i * 86_400_000).toISOString().slice(0, 10), o, h, l, c, v: 1_000 + i })
  }
  return out
}

const CONFIG: BacktestConfig = {
  strategyId: 'sma-cross', params: { fast: 5, slow: 10 },
  startingCapital: 10_000, commissionPerShare: 0.005, slippageBps: 5,
  riskPct: 1, maxPositionPct: 25, stopAtrMultiple: 2, atrPeriod: 14,
}

describe('W-02 — reproducible offline backtest research', () => {
  it('captures a backtest as a research record with a data fingerprint and result hash', () => {
    const bars = wave()
    const { record, result } = researchRecord(bars, CONFIG, 'TEST')
    expect(record.id).toMatch(/^rsrch-/)
    expect(record.engineVersion).toBe(RESEARCH_ENGINE_VERSION)
    expect(record.dataFingerprint).toBe(fingerprintBars(bars))
    expect(record.resultHash).toBe(resultHash(result))
    expect(record.offline).toBe(true)                 // synthetic bars → offline study
    expect(record.params).toMatchObject({ fast: 5, slow: 10 })
    expect(result.tradeCount).toBeGreaterThan(0)      // the study actually traded
  })

  it('reproduces bit-for-bit on the same bars', () => {
    const bars = wave()
    const { record } = researchRecord(bars, CONFIG, 'TEST')
    const check = reproduceResearch(record, bars)
    expect(check.reproducible).toBe(true)
    expect(check.reasons).toEqual([])
  })

  it('detects when the data differs from the record', () => {
    const bars = wave()
    const { record } = researchRecord(bars, CONFIG, 'TEST')
    const tampered = wave()
    tampered[40] = { ...tampered[40], c: tampered[40].c + 5 }   // change one close
    const check = reproduceResearch(record, tampered)
    expect(check.reproducible).toBe(false)
    expect(check.reasons.join(' ')).toMatch(/data fingerprint/)
  })

  it('is deterministic: the same inputs always hash the same', () => {
    const a = researchRecord(wave(), CONFIG, 'TEST').record.resultHash
    const b = researchRecord(wave(), CONFIG, 'TEST').record.resultHash
    expect(a).toBe(b)
    // A different close changes the fingerprint.
    const other = wave(); other[10] = { ...other[10], c: other[10].c + 1 }
    expect(fingerprintBars(other)).not.toBe(fingerprintBars(wave()))
  })
})
