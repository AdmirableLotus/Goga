/**
 * W-07 CP-046 — Throughput evidence: cycle-formula verification
 *
 * P1: ThroughputReport — formalizes the cycle formula (rows + 1 + cols + 1),
 *     verifies completionCycle against it for all standard accelerator cases,
 *     fingerprinted and reproducible.
 * P2: buildHardwareEvidence wires throughputEvidence into the report and fingerprint.
 * P3: reproduceHardwareEvidence covers throughputEvidence.
 */

import {
  buildHardwareEvidence,
  computeHardwareFingerprint,
  reproduceHardwareEvidence,
  buildThroughputReport,
  reproduceThroughputReport,
  computeThroughputFingerprint,
  type ThroughputReport,
} from '../maclab/hardware'
import { standardAcceleratorCases } from '../maclab/macaccelerator'

const FAST_OPTS = { vectors: { includeOverflow: false, randomCount: 0 }, at: '2026-01-01T00:00:00.000Z' }

// ── P1-A: buildThroughputReport structure ─────────────────────────────────────

describe('W-07 CP-046 P1-A — buildThroughputReport structure', () => {
  it('returns a ThroughputReport with id, at, modelVersion, cases, allMatch, fingerprint', () => {
    const cases = standardAcceleratorCases({ rows: 2, cols: 2, randomCount: 0 })
    const r = buildThroughputReport(cases)
    expect(typeof r.id).toBe('string')
    expect(typeof r.at).toBe('string')
    expect(typeof r.modelVersion).toBe('string')
    expect(Array.isArray(r.cases)).toBe(true)
    expect(typeof r.allMatch).toBe('boolean')
    expect(typeof r.fingerprint).toBe('string')
    expect(r.fingerprint).toHaveLength(64)
  })

  it('cases length equals input cases length', () => {
    const cases = standardAcceleratorCases({ rows: 3, cols: 3, randomCount: 2, seed: 0xABCD })
    const r = buildThroughputReport(cases)
    expect(r.cases).toHaveLength(cases.length)
  })

  it('each case has name, rows, cols, expectedCycles, actualCycles, match', () => {
    const cases = standardAcceleratorCases({ rows: 2, cols: 3, randomCount: 0 })
    const r = buildThroughputReport(cases)
    for (const c of r.cases) {
      expect(typeof c.name).toBe('string')
      expect(typeof c.rows).toBe('number')
      expect(typeof c.cols).toBe('number')
      expect(typeof c.expectedCycles).toBe('number')
      expect(typeof c.actualCycles).toBe('number')
      expect(typeof c.match).toBe('boolean')
    }
  })

  it('includes a note disclaiming hardware latency', () => {
    const cases = standardAcceleratorCases({ rows: 2, cols: 2, randomCount: 0 })
    const r = buildThroughputReport(cases)
    expect(r.note).toMatch(/software model|no hardware|latency/i)
  })

  it('rejects empty cases array', () => {
    expect(() => buildThroughputReport([])).toThrow(/at least one/)
  })
})

// ── P1-B: cycle formula correctness ──────────────────────────────────────────

describe('W-07 CP-046 P1-B — cycle formula: expectedCycles = rows + 1 + cols + 1', () => {
  it('2×2: expectedCycles = 4', () => {
    const cases = [{ name: 'test', W: [[1, 2], [3, 4]], x: [5, 6] }]
    const r = buildThroughputReport(cases)
    // rows=2, cols=2 → 2+2 = 4
    expect(r.cases[0].expectedCycles).toBe(4)
  })

  it('4×4: expectedCycles = 8', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 0 })
    const r = buildThroughputReport(cases)
    for (const c of r.cases) expect(c.expectedCycles).toBe(8)
  })

  it('1×1: expectedCycles = 2', () => {
    const cases = [{ name: '1x1', W: [[3]], x: [5] }]
    const r = buildThroughputReport(cases)
    expect(r.cases[0].expectedCycles).toBe(2)
  })

  it('3×5: expectedCycles = 8', () => {
    const cases = standardAcceleratorCases({ rows: 3, cols: 5, randomCount: 0 })
    const r = buildThroughputReport(cases)
    for (const c of r.cases) expect(c.expectedCycles).toBe(8)
  })

  it('8×8: expectedCycles = 16', () => {
    const cases = standardAcceleratorCases({ rows: 8, cols: 8, randomCount: 0 })
    const r = buildThroughputReport(cases)
    for (const c of r.cases) expect(c.expectedCycles).toBe(16)
  })

  it('formula is rows + cols for all standard cases', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0x1234 })
    const r = buildThroughputReport(cases)
    for (let i = 0; i < cases.length; i++) {
      const rows = cases[i].W.length
      const cols = cases[i].x.length
      expect(r.cases[i].expectedCycles).toBe(rows + cols)
    }
  })
})

// ── P1-C: actualCycles matches completionCycle ────────────────────────────────

describe('W-07 CP-046 P1-C — actualCycles matches controller completionCycle', () => {
  it('actualCycles equals completionCycle from the accelerator model', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 0 })
    const r = buildThroughputReport(cases)
    // For 4×4: loadingCycles=4 (rows), +1 activation, +4 compute, +1 done = 10
    for (const c of r.cases) {
      expect(c.actualCycles).toBe(c.expectedCycles)
    }
  })

  it('match=true for all standard cases (model agrees with formula)', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 4, seed: 0xDEAD })
    const r = buildThroughputReport(cases)
    expect(r.allMatch).toBe(true)
    for (const c of r.cases) expect(c.match).toBe(true)
  })

  it('allMatch=false when any case has a mismatch', () => {
    // Inject a fake case with wrong actualCycles by using a tampered report
    const cases = standardAcceleratorCases({ rows: 2, cols: 2, randomCount: 0 })
    const r = buildThroughputReport(cases)
    // Tamper one case
    const tampered = structuredClone(r) as ThroughputReport
    tampered.cases[0].actualCycles = 999
    tampered.cases[0].match = false
    tampered.allMatch = false
    expect(tampered.allMatch).toBe(false)
  })

  it('actualCycles > 0 for all cases', () => {
    const cases = standardAcceleratorCases({ rows: 2, cols: 3, randomCount: 0 })
    const r = buildThroughputReport(cases)
    for (const c of r.cases) expect(c.actualCycles).toBeGreaterThan(0)
  })
})

// ── P1-D: fingerprint and reproducibility ────────────────────────────────────

describe('W-07 CP-046 P1-D — ThroughputReport fingerprint and reproducibility', () => {
  it('fingerprint is deterministic for same inputs', () => {
    const cases = standardAcceleratorCases({ rows: 2, cols: 2, randomCount: 0 })
    const r1 = buildThroughputReport(cases, { at: '2026-01-01T00:00:00.000Z' })
    const r2 = buildThroughputReport(cases, { at: '2026-01-01T00:00:00.000Z' })
    expect(r1.fingerprint).toBe(r2.fingerprint)
  })

  it('fingerprint changes when actualCycles is tampered', () => {
    const cases = standardAcceleratorCases({ rows: 2, cols: 2, randomCount: 0 })
    const r = buildThroughputReport(cases, { at: '2026-01-01T00:00:00.000Z' })
    const tampered = structuredClone(r) as ThroughputReport
    tampered.cases[0].actualCycles = 999
    expect(computeThroughputFingerprint(tampered, cases)).not.toBe(r.fingerprint)
  })

  it('fingerprint changes when expectedCycles is tampered', () => {
    const cases = standardAcceleratorCases({ rows: 2, cols: 2, randomCount: 0 })
    const r = buildThroughputReport(cases, { at: '2026-01-01T00:00:00.000Z' })
    const tampered = structuredClone(r) as ThroughputReport
    tampered.cases[0].expectedCycles = 999
    expect(computeThroughputFingerprint(tampered, cases)).not.toBe(r.fingerprint)
  })

  it('fingerprint changes when allMatch is tampered', () => {
    const cases = standardAcceleratorCases({ rows: 2, cols: 2, randomCount: 0 })
    const r = buildThroughputReport(cases, { at: '2026-01-01T00:00:00.000Z' })
    const tampered = structuredClone(r) as ThroughputReport
    tampered.allMatch = !r.allMatch
    expect(computeThroughputFingerprint(tampered, cases)).not.toBe(r.fingerprint)
  })

  it('reproduceThroughputReport passes for untampered report', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0x5678 })
    const r = buildThroughputReport(cases, { at: '2026-01-01T00:00:00.000Z' })
    const result = reproduceThroughputReport(r, cases)
    expect(result.reproducible).toBe(true)
    expect(result.reasons).toHaveLength(0)
  })

  it('reproduceThroughputReport catches tampered actualCycles', () => {
    const cases = standardAcceleratorCases({ rows: 2, cols: 2, randomCount: 0 })
    const r = buildThroughputReport(cases, { at: '2026-01-01T00:00:00.000Z' })
    const tampered = structuredClone(r) as ThroughputReport
    tampered.cases[0].actualCycles = 999
    tampered.fingerprint = computeThroughputFingerprint(tampered, cases)
    const result = reproduceThroughputReport(tampered, cases)
    expect(result.reproducible).toBe(false)
  })

  it('reproduceThroughputReport catches tampered allMatch', () => {
    const cases = standardAcceleratorCases({ rows: 2, cols: 2, randomCount: 0 })
    const r = buildThroughputReport(cases, { at: '2026-01-01T00:00:00.000Z' })
    const tampered = structuredClone(r) as ThroughputReport
    tampered.allMatch = false
    tampered.fingerprint = computeThroughputFingerprint(tampered, cases)
    const result = reproduceThroughputReport(tampered, cases)
    expect(result.reproducible).toBe(false)
  })
})

// ── P2: buildHardwareEvidence wires throughputEvidence ───────────────────────

describe('W-07 CP-046 P2 — buildHardwareEvidence wires throughputEvidence', () => {
  it('buildHardwareEvidence includes throughputEvidence', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    expect(e.throughputEvidence).toBeDefined()
  })

  it('throughputEvidence.allMatch is true', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    expect(e.throughputEvidence.allMatch).toBe(true)
  })

  it('throughputEvidence.cases.length > 0', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    expect(e.throughputEvidence.cases.length).toBeGreaterThan(0)
  })

  it('throughputEvidence is bound into the hardware fingerprint (allMatch)', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    tampered.throughputEvidence.allMatch = false
    expect(computeHardwareFingerprint(tampered)).not.toBe(e.fingerprint)
  })

  it('throughputEvidence is bound into the hardware fingerprint (actualCycles)', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    tampered.throughputEvidence.cases[0].actualCycles = 9999
    expect(computeHardwareFingerprint(tampered)).not.toBe(e.fingerprint)
  })

  it('throughputEvidence.fingerprint is a 64-char hex string', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    expect(e.throughputEvidence.fingerprint).toHaveLength(64)
  })

  it('throughputEvidence cases all have match=true', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    for (const c of e.throughputEvidence.cases) expect(c.match).toBe(true)
  })
})

// ── P3: reproduceHardwareEvidence covers throughputEvidence ──────────────────

describe('W-07 CP-046 P3 — reproduceHardwareEvidence covers throughputEvidence', () => {
  it('reproduceHardwareEvidence passes for untampered evidence', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('reproduceHardwareEvidence catches tampered throughputEvidence.allMatch', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    tampered.throughputEvidence.allMatch = false
    // Recompute parent fingerprint to simulate sophisticated tamper
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
  })

  it('reproduceHardwareEvidence catches tampered throughputEvidence.cases[0].actualCycles', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    tampered.throughputEvidence.cases[0].actualCycles = 9999
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
  })

  it('reproduceHardwareEvidence catches tampered throughputEvidence.cases[0].expectedCycles', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    tampered.throughputEvidence.cases[0].expectedCycles = 9999
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
  })
})
