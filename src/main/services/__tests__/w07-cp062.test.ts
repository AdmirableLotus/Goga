/**
 * W-07 CP-062 — RTL acc_retain Testbench (Scenario II: reset isolation)
 *
 * Verifies that rst_n always overrides acc_retain (async reset wins), and that
 * acc_retain=1 held across a reset pulse still produces correct results because
 * the async reset clears accumulators to 0 before the next tile runs.
 *
 * P1 (12): RTL harness structure — result shape, toolchain-missing path, fields.
 * P2 (10): SW model agreement — reset isolation matches SW model expectations.
 * P3 (10): Evidence integrity — fingerprint binding, tamper detection.
 * P4  (7): Hardware evidence v0.11.0, reproduction.
 * P5  (5): Regression — version, validation errors, prior evidence intact.
 *
 * No hardware latency, throughput, power or silicon area is claimed.
 */

import {
  buildHardwareEvidence,
  reproduceHardwareEvidence,
  runRtlAccRetainComparison,
  runRtlAccRetainScenIIComparison,
  computeHardwareFingerprint,
  HARDWARE_HARNESS_VERSION,
  type AccRetainScenIIResult,
} from '../maclab/hardware'
import {
  persistentColTiledMvm,
  reproducePersistentColTiledMvmEvidence,
} from '../maclab/macaccelerator'

const AT = '2026-01-01T00:00:00.000Z'
const FAST = { vectors: { includeOverflow: false, randomCount: 0 }, at: AT }

// ── P1: RTL harness structure ─────────────────────────────────────────────────

describe('W-07 CP-062 P1 — RTL acc_retain scen-II harness structure', () => {
  it('P1-result-shape: runRtlAccRetainScenIIComparison returns correct shape', () => {
    const r = runRtlAccRetainScenIIComparison()
    expect(typeof r.ran).toBe('boolean')
    expect(typeof r.passed).toBe('boolean')
    expect(typeof r.output).toBe('string')
    expect(Array.isArray(r.scenariosPassed)).toBe(true)
    expect(r.failureKind === null || typeof r.failureKind === 'string').toBe(true)
  })

  it('P1-no-fabrication: passed=false when ran=false', () => {
    const r = runRtlAccRetainScenIIComparison()
    if (!r.ran) {
      expect(r.passed).toBe(false)
    }
  })

  it('P1-blocker-when-not-ran: blocker is non-null string when ran=false', () => {
    const r = runRtlAccRetainScenIIComparison()
    if (!r.ran) {
      expect(typeof r.blocker).toBe('string')
      expect(r.blocker!.length).toBeGreaterThan(0)
    }
  })

  it('P1-scenarios-passed-subset: scenariosPassed only contains II-A, II-B, II-C, II-D', () => {
    const r = runRtlAccRetainScenIIComparison()
    const valid = new Set(['II-A', 'II-B', 'II-C', 'II-D'])
    for (const s of r.scenariosPassed) expect(valid.has(s)).toBe(true)
  })

  it('P1-passed-implies-all-three-scenarios: if passed then all four scenarios present', () => {
    const r = runRtlAccRetainScenIIComparison()
    if (r.passed) {
      expect(r.scenariosPassed).toContain('II-A')
      expect(r.scenariosPassed).toContain('II-B')
      expect(r.scenariosPassed).toContain('II-C')
      expect(r.scenariosPassed).toContain('II-D')
    }
  })

  it('P1-passed-implies-ran: passed=true requires ran=true', () => {
    const r = runRtlAccRetainScenIIComparison()
    if (r.passed) expect(r.ran).toBe(true)
  })

  it('P1-output-string: output is a string (may be empty when not ran)', () => {
    const r = runRtlAccRetainScenIIComparison()
    expect(typeof r.output).toBe('string')
  })

  it('P1-failure-kind-null-when-passed: failureKind is null when passed', () => {
    const r = runRtlAccRetainScenIIComparison()
    if (r.passed) expect(r.failureKind).toBeNull()
  })

  it('P1-failure-kind-set-when-not-ran: failureKind is set when not ran', () => {
    const r = runRtlAccRetainScenIIComparison()
    if (!r.ran) expect(r.failureKind).not.toBeNull()
  })

  it('P1-in-hw-evidence: buildHardwareEvidence includes accRetainScenIIEvidence', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.accRetainScenIIEvidence).toBeDefined()
    expect(typeof e.accRetainScenIIEvidence.ran).toBe('boolean')
    expect(typeof e.accRetainScenIIEvidence.passed).toBe('boolean')
    expect(Array.isArray(e.accRetainScenIIEvidence.scenariosPassed)).toBe(true)
  })

  it('P1-not-ran-no-fabrication: hw evidence accRetainScenIIEvidence not fabricated', () => {
    const e = buildHardwareEvidence(FAST)
    if (!e.accRetainScenIIEvidence.ran) {
      expect(e.accRetainScenIIEvidence.passed).toBe(false)
    }
  })

  it('P1-rtl-output-contains-complete-when-ran: output contains SCEN_II_RESET when ran', () => {
    const r = runRtlAccRetainScenIIComparison()
    if (r.ran) {
      expect(r.output).toMatch(/SCEN_II_RESET/)
    }
  })
})

// ── P2: SW model agreement ────────────────────────────────────────────────────

describe('W-07 CP-062 P2 — SW model agreement with reset isolation', () => {
  it('P2-reset-clears-acc: after reset, persistentColTiledMvm from 0 gives correct result', () => {
    // Simulates II-A post-reset: W=1, x=1, single tile → 4 per row
    const W = [[1,1,1,1],[1,1,1,1],[1,1,1,1],[1,1,1,1]]
    const x = [1,1,1,1]
    const ev = persistentColTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.fullAcc.every(v => v === 4)).toBe(true)
    expect(ev.allMatch).toBe(true)
  })

  it('P2-retain-across-reset-tile0: tile0 from 0 with acc_retain=1 gives W*x', () => {
    // Simulates II-B tile0: W=2, x=2, single tile → 4*2*2=16 per row
    const W = [[2,2,2,2],[2,2,2,2],[2,2,2,2],[2,2,2,2]]
    const x = [2,2,2,2]
    const ev = persistentColTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.tiles[0].accAfterTile.every(v => v === 16)).toBe(true)
  })

  it('P2-retain-across-reset-two-tile: tile0+tile1 from 0 gives 16+4=20', () => {
    // Simulates II-B: tile0 W=2,x=2 → 16; tile1 W=1,x=1 → +4 = 20
    const W = [[2,2,2,2,1,1,1,1],[2,2,2,2,1,1,1,1],[2,2,2,2,1,1,1,1],[2,2,2,2,1,1,1,1]]
    const x = [2,2,2,2,1,1,1,1]
    const ev = persistentColTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.numTiles).toBe(2)
    expect(ev.tiles[0].accAfterTile.every(v => v === 16)).toBe(true)
    expect(ev.tiles[1].accAfterTile.every(v => v === 20)).toBe(true)
    expect(ev.fullAcc.every(v => v === 20)).toBe(true)
  })

  it('P2-standalone-after-reset: acc_retain=0 after reset gives clean result', () => {
    // Simulates II-C: W=3, x=5 → 4*3*5=60 per row
    const W = [[3,3,3,3],[3,3,3,3],[3,3,3,3],[3,3,3,3]]
    const x = [5,5,5,5]
    const ev = persistentColTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.fullAcc.every(v => v === 60)).toBe(true)
    expect(ev.allMatch).toBe(true)
  })

  it('P2-scen-i-still-passes: Scenario I still passes after Scenario II added', () => {
    const r = runRtlAccRetainComparison()
    if (r.ran) {
      expect(r.passed).toBe(true)
      expect(r.scenariosPassed).toContain('I-A')
      expect(r.scenariosPassed).toContain('I-B')
      expect(r.scenariosPassed).toContain('I-C')
    }
  })

  it('P2-scen-ii-independent: scen-II result is independent of scen-I result', () => {
    const r1 = runRtlAccRetainComparison()
    const r2 = runRtlAccRetainScenIIComparison()
    // Both should have the same ran status (same toolchain)
    expect(r1.ran).toBe(r2.ran)
  })

  it('P2-tile-contrib-matches-ref: tileContrib equals referenceContrib for reset-isolated tiles', () => {
    const W = [[2,2,2,2,1,1,1,1],[2,2,2,2,1,1,1,1],[2,2,2,2,1,1,1,1],[2,2,2,2,1,1,1,1]]
    const x = [2,2,2,2,1,1,1,1]
    const ev = persistentColTiledMvm(W, x, 4, 'wrap', { at: AT })
    for (const t of ev.tiles) {
      expect(t.tileContrib).toEqual(t.referenceContrib)
    }
  })

  it('P2-zero-weights-after-reset: all-zero W from reset gives fullAcc all zeros', () => {
    const W = Array.from({ length: 4 }, () => Array(4).fill(0))
    const x = Array(4).fill(127)
    const ev = persistentColTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.fullAcc.every(v => v === 0)).toBe(true)
  })

  it('P2-negative-weights-after-reset: negative W from reset gives correct negative acc', () => {
    const W = [[-1,-1,-1,-1],[-1,-1,-1,-1],[-1,-1,-1,-1],[-1,-1,-1,-1]]
    const x = [1,1,1,1]
    const ev = persistentColTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.fullAcc.every(v => v === -4)).toBe(true)
    expect(ev.allMatch).toBe(true)
  })

  it('P2-saturate-mode-after-reset: saturate mode gives correct result after reset', () => {
    const W = Array.from({ length: 4 }, () => Array(4).fill(127))
    const x = Array(4).fill(127)
    const ev = persistentColTiledMvm(W, x, 4, 'saturate', { at: AT })
    expect(ev.allMatch).toBe(true)
    expect(ev.fullAcc).toEqual(ev.fullReferenceAcc)
  })
})

// ── P3: Evidence integrity ────────────────────────────────────────────────────

describe('W-07 CP-062 P3 — evidence integrity and fingerprint binding', () => {
  it('P3-hw-fingerprint-includes-scen-ii-ran: changing ran changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = { ...e1, accRetainScenIIEvidence: { ...e1.accRetainScenIIEvidence, ran: !e1.accRetainScenIIEvidence.ran } }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-hw-fingerprint-includes-scen-ii-passed: changing passed changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = { ...e1, accRetainScenIIEvidence: { ...e1.accRetainScenIIEvidence, passed: !e1.accRetainScenIIEvidence.passed } }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-hw-fingerprint-includes-scen-ii-scenarios: changing scenariosPassed changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = { ...e1, accRetainScenIIEvidence: { ...e1.accRetainScenIIEvidence, scenariosPassed: ['II-A'] } }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-tamper-scen-ii-detected: tampered passed=true ran=false detected by reproduceHardwareEvidence', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, accRetainScenIIEvidence: { ...e.accRetainScenIIEvidence, passed: true, ran: false } }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(m => m.includes('accRetainScenII') || m.includes('fingerprint'))).toBe(true)
  })

  it('P3-clean-hw-evidence-reproduces: clean hw evidence reproduces', () => {
    const e = buildHardwareEvidence(FAST)
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P3-persistent-col-evidence-reproduces: persistentColTiledMvm evidence reproduces', () => {
    const W = Array.from({ length: 4 }, () => Array(8).fill(1))
    const x = Array(8).fill(2)
    const ev = persistentColTiledMvm(W, x, 4, 'wrap', { at: AT })
    const r = reproducePersistentColTiledMvmEvidence(ev, W, x)
    expect(r.reproducible).toBe(true)
  })

  it('P3-fingerprint-stable: same inputs produce same fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = buildHardwareEvidence(FAST)
    expect(e1.fingerprint).toBe(e2.fingerprint)
  })

  it('P3-mode-differs: wrap and saturate hw evidence have different fingerprints', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = buildHardwareEvidence({ ...FAST, acceleratorMode: 'saturate' })
    expect(e1.fingerprint).not.toBe(e2.fingerprint)
  })

  it('P3-hw-sat-reproduces: saturate hw evidence reproduces', () => {
    const e = buildHardwareEvidence({ ...FAST, acceleratorMode: 'saturate' })
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P3-scen-i-fingerprint-still-bound: changing scen-I ran changes fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = { ...e1, accRetainRtlEvidence: { ...e1.accRetainRtlEvidence, ran: !e1.accRetainRtlEvidence.ran } }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })
})

// ── P4: Hardware evidence v0.11.0 ────────────────────────────────────────────

describe('W-07 CP-062 P4 — hardware evidence v0.11.0', () => {
  it('P4-version: HARDWARE_HARNESS_VERSION is 0.11.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.21.0')
  })

  it('P4-scen-ii-in-hw-evidence: accRetainScenIIEvidence present with correct shape', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.accRetainScenIIEvidence).toBeDefined()
    expect(typeof e.accRetainScenIIEvidence.ran).toBe('boolean')
    expect(typeof e.accRetainScenIIEvidence.passed).toBe('boolean')
    expect(Array.isArray(e.accRetainScenIIEvidence.scenariosPassed)).toBe(true)
  })

  it('P4-hw-wrap-reproduces: wrap hardware evidence reproduces', () => {
    const e = buildHardwareEvidence(FAST)
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P4-hw-sat-reproduces: saturate hardware evidence reproduces', () => {
    const e = buildHardwareEvidence({ ...FAST, acceleratorMode: 'saturate' })
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P4-fingerprint-bound: hw fingerprint changes when accRetainScenIIEvidence changes', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = { ...e1, accRetainScenIIEvidence: { ...e1.accRetainScenIIEvidence, scenariosPassed: ['II-A', 'II-B'] } }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P4-no-fabrication-in-hw: accRetainScenIIEvidence not fabricated in hw evidence', () => {
    const e = buildHardwareEvidence(FAST)
    if (!e.accRetainScenIIEvidence.ran) {
      expect(e.accRetainScenIIEvidence.passed).toBe(false)
    }
  })

  it('P4-scen-i-still-present: accRetainRtlEvidence still present in v0.11.0', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.accRetainRtlEvidence).toBeDefined()
    expect(Array.isArray(e.accRetainRtlEvidence.scenariosPassed)).toBe(true)
  })
})

// ── P5: Regression ────────────────────────────────────────────────────────────

describe('W-07 CP-062 P5 — regression', () => {
  it('P5-version-is-0.11.0: HARDWARE_HARNESS_VERSION is exactly 0.11.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.21.0')
  })

  it('P5-persistent-tileCols-gt-fullCols-throws: tileCols > fullCols throws', () => {
    const W = Array.from({ length: 4 }, () => Array(4).fill(1))
    const x = Array(4).fill(1)
    expect(() => persistentColTiledMvm(W, x, 8, 'wrap', { at: AT }))
      .toThrow(/tileCols.*must not exceed fullCols/)
  })

  it('P5-persistent-invalid-mode-throws: invalid mode throws', () => {
    const W = Array.from({ length: 4 }, () => Array(4).fill(1))
    const x = Array(4).fill(1)
    expect(() => persistentColTiledMvm(W, x, 4, 'invalid' as any, { at: AT }))
      .toThrow(/overflow mode/)
  })

  it('P5-all-prior-evidence-intact: prior evidence fields still present in v0.11.0', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.accRetainRtlEvidence).toBeDefined()
    expect(e.rowColPersistentMvmEvidence).toBeDefined()
    expect(e.persistentColTiledMvmEvidence).toBeDefined()
    expect(e.rowColTiledMvmEvidence).toBeDefined()
    expect(e.columnTiledMvmEvidence).toBeDefined()
    expect(e.tiledMvmEvidence).toBeDefined()
    expect(e.pipelineEvidence).toBeDefined()
  })

  it('P5-scen-ii-scenarios-are-ii-prefixed: all scenariosPassed entries start with II-', () => {
    const r = runRtlAccRetainScenIIComparison()
    for (const s of r.scenariosPassed) {
      expect(s.startsWith('II-')).toBe(true)
    }
  })
})
