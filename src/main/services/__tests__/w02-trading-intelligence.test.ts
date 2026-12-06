import { describe, expect, it } from 'vitest'
import type { Bar, BacktestConfig } from '../../../shared/strategy'
import { ProvenanceLedger, orderDerivationRefusal, carriesPlatformSignal } from '../aitrader/provenance'
import { recordDecision, incompleteReasons, isComplete, summariseDecisions, learnFromRejections } from '../aitrader/decisionRecord'
import { researchRecord, reproduceResearch, fingerprintBars, resultHash, inputsFingerprint, compareStrategies, RESEARCH_ENGINE_VERSION } from '../strategy/research'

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

  it('mints IMMUTABLE records — a minted record cannot be mutated', () => {
    const l = new ProvenanceLedger()
    const rec = l.mintPlatform(9, 'a', { id: 'im1' })
    expect(Object.isFrozen(rec)).toBe(true)
    expect(() => { (rec as { origin: string }).origin = 'local' }).toThrow()
    expect(l.get('im1')?.origin).toBe('platform')   // unchanged
  })

  it('prevents duplicate ids and origin reassignment', () => {
    const l = new ProvenanceLedger()
    l.mintPlatform(1, 'a', { id: 'dup' })
    expect(() => l.mintLocal({ id: 'dup' })).toThrow(/duplicate/i)                 // same id, different record
    expect(() => l.mintPlatform('1', 'a', { id: 'other' })).toThrow(/reassign|new id/i)  // re-mint same signal under a new id
    l.mintLocal({ id: 'loc' })
    expect(() => l.mintPlatform(2, 'a', { id: 'loc' })).toThrow(/duplicate/i)      // local id reused for platform
  })

  it('refuses malformed deserialization instead of silently dropping it', () => {
    expect(() => ProvenanceLedger.fromJSON('not an array' as unknown)).toThrow(/array/)
    expect(() => ProvenanceLedger.fromJSON([{ origin: 'platform', platformSignalId: '1', mintedAt: new Date().toISOString() }] as unknown)).toThrow(/provenanceId/)
    expect(() => ProvenanceLedger.fromJSON([{ provenanceId: 'p', origin: 'weird', mintedAt: new Date().toISOString() }] as unknown)).toThrow(/origin/)
    expect(() => ProvenanceLedger.fromJSON([{ provenanceId: 'p', origin: 'platform', platformSignalId: null, mintedAt: new Date().toISOString() }] as unknown)).toThrow(/platformSignalId/)
    expect(() => ProvenanceLedger.fromJSON([{ provenanceId: 'p', origin: 'platform', platformSignalId: '1', mintedAt: 'nonsense' }] as unknown)).toThrow(/timestamp/)
    // Two records reassigning the same platform signal are refused.
    const bad = [
      { provenanceId: 'a', origin: 'platform', platformSignalId: '1', agentId: null, mintedAt: new Date().toISOString() },
      { provenanceId: 'b', origin: 'platform', platformSignalId: '1', agentId: null, mintedAt: new Date().toISOString() },
    ]
    expect(() => ProvenanceLedger.fromJSON(bad as unknown)).toThrow(/reassign|already minted/i)
  })

  it('makes provenance mandatory: an order citing no lineage is refused', () => {
    const l = new ProvenanceLedger()
    expect(orderDerivationRefusal({ provenanceIds: [], reason: 'SMA crossed, clean reason' }, l, 'broker.prepareOrder')).toMatch(/no provenance|lineage/i)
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

  it('strictly validates the timestamp and data sources — never silently replacing invalid evidence', () => {
    expect(() => recordDecision({ ...base, at: 'not-a-date' })).toThrow(/timestamp/)
    expect(() => recordDecision({ ...base, dataSources: ['ok', '  '] })).toThrow(/non-empty/)
    // A valid provided timestamp is kept exactly.
    const r = recordDecision({ ...base, at: '2026-03-04T10:00:00.000Z' })
    expect(r.at).toBe('2026-03-04T10:00:00.000Z')
  })

  it('learns from rejected opportunities (offline, descriptive only)', () => {
    const recs = [
      recordDecision({ ...base, action: 'rejected', reasoning: 'r', rejectedBy: 'risk:max-exposure', symbol: 'AAPL' }),
      recordDecision({ ...base, action: 'rejected', reasoning: 'r', rejectedBy: 'risk:max-exposure', symbol: 'MSFT' }),
      recordDecision({ ...base, action: 'rejected', reasoning: 'r', rejectedBy: 'provenance:platform', symbol: 'BTC' }),
      recordDecision(base),   // an acted decision is ignored by the lesson extractor
    ]
    const lessons = learnFromRejections(recs)
    expect(lessons[0].gate).toBe('risk:max-exposure')
    expect(lessons[0].count).toBe(2)
    expect(lessons[0].symbols).toEqual(['AAPL', 'MSFT'])
    expect(lessons[0].share).toBeCloseTo(2 / 3)
    expect(lessons[0].lesson).toMatch(/not advice/i)   // descriptive, never an instruction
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

  it('uses EXACT (unrounded) fingerprints: a one-ULP change in a bar, config or result is caught', () => {
    // The next representable double above n (the smallest possible increase).
    const nextUp = (n: number) => { const b = Buffer.alloc(8); b.writeDoubleBE(n, 0); let hi = b.readUInt32BE(0), lo = b.readUInt32BE(4); if (lo === 0xffffffff) { hi = (hi + 1) >>> 0; lo = 0 } else lo++; b.writeUInt32BE(hi, 0); b.writeUInt32BE(lo, 4); return b.readDoubleBE(0) }

    // Bars: the tiniest representable change to one close changes the data fingerprint.
    const bars = wave(); const tiny = wave()
    tiny[20] = { ...tiny[20], c: nextUp(tiny[20].c) }
    expect(tiny[20].c).not.toBe(bars[20].c)
    expect(fingerprintBars(tiny)).not.toBe(fingerprintBars(bars))

    // +0 and -0 are distinguished (rounding to a Number would have merged them).
    const zero = wave(); zero[0] = { ...zero[0], v: 0 }
    const negZero = wave(); negZero[0] = { ...negZero[0], v: -0 }
    expect(fingerprintBars(zero)).not.toBe(fingerprintBars(negZero))

    // Config: a one-ULP change to a numeric input changes the inputs fingerprint.
    const fp = (cfg: BacktestConfig) => inputsFingerprint({ strategyId: cfg.strategyId, params: cfg.params, config: cfg, symbol: 'T', barCount: 1, dataFingerprint: 'd' })
    expect(fp({ ...CONFIG, riskPct: nextUp(CONFIG.riskPct) })).not.toBe(fp(CONFIG))

    // Result: a one-ULP change to a metric changes the result hash (no rounding swallows it).
    const { result } = researchRecord(bars, CONFIG, 'TEST')
    expect(resultHash({ ...result, totalReturn: nextUp(result.totalReturn) })).not.toBe(resultHash(result))
  })

  it('serialises deterministically regardless of object key order', () => {
    const ordered: BacktestConfig = { strategyId: 'sma-cross', params: { fast: 5, slow: 10 }, startingCapital: 10_000, commissionPerShare: 0.005, slippageBps: 5, riskPct: 1, maxPositionPct: 25, stopAtrMultiple: 2, atrPeriod: 14 }
    // Same values, keys inserted in a different order.
    const shuffled = { atrPeriod: 14, stopAtrMultiple: 2, maxPositionPct: 25, riskPct: 1, slippageBps: 5, commissionPerShare: 0.005, startingCapital: 10_000, params: { slow: 10, fast: 5 }, strategyId: 'sma-cross' } as BacktestConfig
    const fp = (cfg: BacktestConfig) => inputsFingerprint({ strategyId: 'sma-cross', params: cfg.params, config: cfg, symbol: 'T', barCount: 1, dataFingerprint: 'd' })
    expect(fp(shuffled)).toBe(fp(ordered))
  })

  it('fingerprints complete, exact inputs — a config change breaks reproduction', () => {
    const bars = wave()
    const { record } = researchRecord(bars, CONFIG, 'TEST')
    expect(record.inputsFingerprint).toBe(inputsFingerprint({
      strategyId: record.strategyId, params: record.params, config: record.config, symbol: 'TEST', barCount: bars.length, dataFingerprint: record.dataFingerprint,
    }))
    // Tamper the record's config: reproduction must catch the inputs mismatch.
    const tampered = { ...record, config: { ...record.config, riskPct: record.config.riskPct + 1 } }
    const check = reproduceResearch(tampered, bars)
    expect(check.reproducible).toBe(false)
    expect(check.reasons.join(' ')).toMatch(/inputs fingerprint|result hash/)
  })

  it('rejects an invalid provided research timestamp rather than substituting now()', () => {
    expect(() => researchRecord(wave(), CONFIG, 'TEST', { at: 'nope' })).toThrow(/timestamp/)
  })

  it('compares strategies offline and ranks them, each row independently reproducible', () => {
    const bars = wave()
    const configs: BacktestConfig[] = [
      { ...CONFIG, strategyId: 'sma-cross', params: { fast: 5, slow: 10 } },
      { ...CONFIG, strategyId: 'breakout', params: { lookback: 10, exitLookback: 5 } },
      { ...CONFIG, strategyId: 'mean-reversion', params: { rsiPeriod: 7, oversold: 30, exitLevel: 55 } },
    ]
    const { ranked, records } = compareStrategies(bars, configs, 'TEST')
    expect(ranked).toHaveLength(3)
    // Sorted by total return descending.
    expect(ranked[0].totalReturn).toBeGreaterThanOrEqual(ranked[1].totalReturn)
    expect(ranked[1].totalReturn).toBeGreaterThanOrEqual(ranked[2].totalReturn)
    // Every candidate is a reproducible record.
    for (const rec of records) expect(reproduceResearch(rec, bars).reproducible).toBe(true)
  })
})
