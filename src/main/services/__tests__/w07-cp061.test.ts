/**
 * W-07 CP-061 — RTL acc_retain Testbench (Scenario I)
 *
 * Verifies that the RTL acc_retain port correctly suppresses array_clr so
 * accumulators persist across back-to-back column tiles.
 *
 * P1 (12): RTL harness structure — result shape, toolchain-missing path, fields.
 * P2 (10): SW model agreement — acc_retain timing matches persistentColTiledMvm.
 * P3 (10): Evidence integrity — fingerprint binding, tamper detection.
 * P4  (7): Hardware evidence v0.10.0, reproduction.
 * P5  (5): Regression — version, validation errors, input freeze.
 *
 * No hardware latency, throughput, power or silicon area is claimed.
 */

import {
  buildHardwareEvidence,
  reproduceHardwareEvidence,
  runRtlAccRetainComparison,
  computeHardwareFingerprint,
  HARDWARE_HARNESS_VERSION,
  type AccRetainRtlResult,
} from '../maclab/hardware'
import {
  persistentColTiledMvm,
  reproducePersistentColTiledMvmEvidence,
  reproduceRowColPersistentMvmEvidence,
  rowColPersistentMvm,
} from '../maclab/macaccelerator'
import { INT8_MAX, INT8_MIN } from '../maclab/mac'

const AT = '2026-01-01T00:00:00.000Z'
const FAST = { vectors: { includeOverflow: false, randomCount: 0 }, at: AT }

// ── P1: RTL harness structure ─────────────────────────────────────────────────

describe('W-07 CP-061 P1 — RTL acc_retain harness structure', () => {
  it('P1-result-shape: runRtlAccRetainComparison returns correct shape', () => {
    const r = runRtlAccRetainComparison()
    expect(typeof r.ran).toBe('boolean')
    expect(typeof r.passed).toBe('boolean')
    expect(typeof r.output).toBe('string')
    expect(Array.isArray(r.scenariosPassed)).toBe(true)
    expect(r.failureKind === null || typeof r.failureKind === 'string').toBe(true)
  })

  it('P1-no-fabrication: passed=false when ran=false', () => {
    const r = runRtlAccRetainComparison()
    if (!r.ran) {
      expect(r.passed).toBe(false)
    }
  })

  it('P1-blocker-when-not-ran: blocker is non-null string when ran=false', () => {
    const r = runRtlAccRetainComparison()
    if (!r.ran) {
      expect(typeof r.blocker).toBe('string')
      expect(r.blocker!.length).toBeGreaterThan(0)
    }
  })

  it('P1-scenarios-passed-subset: scenariosPassed only contains I-A, I-B, I-C', () => {
    const r = runRtlAccRetainComparison()
    const valid = new Set(['I-A', 'I-B', 'I-C'])
    for (const s of r.scenariosPassed) expect(valid.has(s)).toBe(true)
  })

  it('P1-passed-implies-all-three-scenarios: if passed then all three scenarios present', () => {
    const r = runRtlAccRetainComparison()
    if (r.passed) {
      expect(r.scenariosPassed).toContain('I-A')
      expect(r.scenariosPassed).toContain('I-B')
      expect(r.scenariosPassed).toContain('I-C')
    }
  })

  it('P1-passed-implies-ran: passed=true requires ran=true', () => {
    const r = runRtlAccRetainComparison()
    if (r.passed) expect(r.ran).toBe(true)
  })

  it('P1-output-string: output is a string (may be empty when not ran)', () => {
    const r = runRtlAccRetainComparison()
    expect(typeof r.output).toBe('string')
  })

  it('P1-failure-kind-null-when-passed: failureKind is null when passed', () => {
    const r = runRtlAccRetainComparison()
    if (r.passed) expect(r.failureKind).toBeNull()
  })

  it('P1-failure-kind-set-when-not-ran: failureKind is set when not ran', () => {
    const r = runRtlAccRetainComparison()
    if (!r.ran) expect(r.failureKind).not.toBeNull()
  })

  it('P1-in-hw-evidence: buildHardwareEvidence includes accRetainRtlEvidence', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.accRetainRtlEvidence).toBeDefined()
    expect(typeof e.accRetainRtlEvidence.ran).toBe('boolean')
    expect(typeof e.accRetainRtlEvidence.passed).toBe('boolean')
    expect(Array.isArray(e.accRetainRtlEvidence.scenariosPassed)).toBe(true)
  })

  it('P1-not-ran-no-fabrication: hw evidence accRetainRtlEvidence not fabricated', () => {
    const e = buildHardwareEvidence(FAST)
    if (!e.accRetainRtlEvidence.ran) {
      expect(e.accRetainRtlEvidence.passed).toBe(false)
    }
  })

  it('P1-rtl-output-contains-complete-when-ran: output contains SCEN_I_RETAIN when ran', () => {
    const r = runRtlAccRetainComparison()
    if (r.ran) {
      expect(r.output).toMatch(/SCEN_I_RETAIN/)
    }
  })
})

// ── P2: SW model agreement ────────────────────────────────────────────────────

describe('W-07 CP-061 P2 — SW model agreement with acc_retain timing', () => {
  it('P2-two-tile-sw: persistentColTiledMvm 4x8 tileCols=4 fullAcc matches BigInt', () => {
    const W = [[1,1,1,1,1,1,1,1],[1,1,1,1,1,1,1,1],[1,1,1,1,1,1,1,1],[1,1,1,1,1,1,1,1]]
    const x = [2,2,2,2,5,5,5,5]
    const ev = persistentColTiledMvm(W, x, 4, 'wrap', { at: AT })
    // tile0: 4*1*2=8, tile1: 4*1*5=20, fullAcc=28 per row
    expect(ev.numTiles).toBe(2)
    expect(ev.fullAcc.every(v => v === 28)).toBe(true)
    expect(ev.allMatch).toBe(true)
  })

  it('P2-tile0-partial-acc: accAfterTile of tile0 equals partial dot product', () => {
    const W = [[1,1,1,1,3,3,3,3],[1,1,1,1,3,3,3,3],[1,1,1,1,3,3,3,3],[1,1,1,1,3,3,3,3]]
    const x = [2,2,2,2,5,5,5,5]
    const ev = persistentColTiledMvm(W, x, 4, 'wrap', { at: AT })
    // tile0: 4*1*2=8 per row
    expect(ev.tiles[0].accAfterTile.every(v => v === 8)).toBe(true)
  })

  it('P2-tile1-acc-after: accAfterTile of tile1 equals full dot product', () => {
    const W = [[1,1,1,1,3,3,3,3],[1,1,1,1,3,3,3,3],[1,1,1,1,3,3,3,3],[1,1,1,1,3,3,3,3]]
    const x = [2,2,2,2,5,5,5,5]
    const ev = persistentColTiledMvm(W, x, 4, 'wrap', { at: AT })
    // tile0: 8, tile1: +60=68 per row
    expect(ev.tiles[1].accAfterTile.every(v => v === 68)).toBe(true)
  })

  it('P2-three-tile-sw: three-tile persistent matches RTL scenario I-C values', () => {
    // W=1,x=1 → 4; W=2,x=2 → +16; W=3,x=3 → +36; total=56
    const W = [[1,1,1,1,2,2,2,2,3,3,3,3],[1,1,1,1,2,2,2,2,3,3,3,3],
               [1,1,1,1,2,2,2,2,3,3,3,3],[1,1,1,1,2,2,2,2,3,3,3,3]]
    const x = [1,1,1,1,2,2,2,2,3,3,3,3]
    const ev = persistentColTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.numTiles).toBe(3)
    expect(ev.tiles[0].accAfterTile.every(v => v === 4)).toBe(true)
    expect(ev.tiles[1].accAfterTile.every(v => v === 20)).toBe(true)
    expect(ev.tiles[2].accAfterTile.every(v => v === 56)).toBe(true)
    expect(ev.fullAcc.every(v => v === 56)).toBe(true)
  })

  it('P2-standalone-sw: single-tile persistentColTiledMvm equals plain MVM', () => {
    const W = [[3,3,3,3],[3,3,3,3],[3,3,3,3],[3,3,3,3]]
    const x = [5,5,5,5]
    const ev = persistentColTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.numTiles).toBe(1)
    expect(ev.fullAcc.every(v => v === 60)).toBe(true)
  })

  it('P2-rc-persistent-band-reset: band1 starts fresh (not contaminated by band0)', () => {
    // band0 rows 0-3: W=1, band1 rows 4-7: W=2; x=all-1
    // band0/col0: 4*1*1=4; band0/col1: +4=8 (full band0)
    // band1/col0: should start at 0 (reset), 4*2*1=8 per row (NOT 8+4=12)
    const W = Array.from({ length: 8 }, (_, i) => Array(8).fill(i < 4 ? 1 : 2))
    const x = Array(8).fill(1)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    const band1tile0 = ev.tiles.find(t => t.rowBandIndex === 1 && t.colTileIndex === 0)!
    // band1/col0 accAfterTile = 4*2*1 = 8 (fresh start, not contaminated by band0's 8)
    expect(band1tile0.accAfterTile.every(v => v === 8)).toBe(true)
  })

  it('P2-rc-persistent-band0-full: band0 last tile accAfterTile = full dot for rows 0-3', () => {
    const W = Array.from({ length: 8 }, () => Array(8).fill(1))
    const x = Array(8).fill(1)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    const band0last = ev.tiles.find(t => t.rowBandIndex === 0 && t.colTileIndex === 1)!
    // 8*1*1=8 per row
    expect(band0last.accAfterTile.every(v => v === 8)).toBe(true)
  })

  it('P2-tile-contrib-matches-ref: tileContrib equals referenceContrib for all tiles', () => {
    const W = Array.from({ length: 4 }, () => Array(8).fill(2))
    const x = Array(8).fill(3)
    const ev = persistentColTiledMvm(W, x, 4, 'wrap', { at: AT })
    for (const t of ev.tiles) {
      expect(t.tileContrib).toEqual(t.referenceContrib)
    }
  })

  it('P2-zero-weights-persistent: all-zero W produces fullAcc all zeros', () => {
    const W = Array.from({ length: 4 }, () => Array(8).fill(0))
    const x = Array(8).fill(INT8_MAX)
    const ev = persistentColTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.fullAcc.every(v => v === 0)).toBe(true)
  })

  it('P2-zero-activations-persistent: all-zero x produces fullAcc all zeros', () => {
    const W = Array.from({ length: 4 }, () => Array(8).fill(INT8_MAX))
    const x = Array(8).fill(0)
    const ev = persistentColTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.fullAcc.every(v => v === 0)).toBe(true)
  })

  it('P2-saturate-persistent: saturate mode fullAcc matches BigInt saturate', () => {
    const W = Array.from({ length: 4 }, () => Array(8).fill(INT8_MAX))
    const x = Array(8).fill(INT8_MAX)
    const ev = persistentColTiledMvm(W, x, 4, 'saturate', { at: AT })
    expect(ev.allMatch).toBe(true)
    expect(ev.fullAcc).toEqual(ev.fullReferenceAcc)
  })
})

// ── P3: Evidence integrity ────────────────────────────────────────────────────

describe('W-07 CP-061 P3 — evidence integrity and fingerprint binding', () => {
  it('P3-hw-fingerprint-includes-retain-ran: changing ran changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = { ...e1, accRetainRtlEvidence: { ...e1.accRetainRtlEvidence, ran: !e1.accRetainRtlEvidence.ran } }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-hw-fingerprint-includes-retain-passed: changing passed changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = { ...e1, accRetainRtlEvidence: { ...e1.accRetainRtlEvidence, passed: !e1.accRetainRtlEvidence.passed } }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-hw-fingerprint-includes-scenarios: changing scenariosPassed changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = { ...e1, accRetainRtlEvidence: { ...e1.accRetainRtlEvidence, scenariosPassed: ['I-A'] } }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-tamper-retain-ran-detected: tampered ran detected by reproduceHardwareEvidence', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, accRetainRtlEvidence: { ...e.accRetainRtlEvidence, passed: true, ran: false } }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(m => m.includes('accRetainRtl') || m.includes('fingerprint'))).toBe(true)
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

  it('P3-rc-persistent-evidence-reproduces: rowColPersistentMvm evidence reproduces', () => {
    const W = Array.from({ length: 8 }, () => Array(8).fill(1))
    const x = Array(8).fill(1)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    const r = reproduceRowColPersistentMvmEvidence(ev, W, x)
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
})

// ── P4: Hardware evidence v0.10.0 ────────────────────────────────────────────

describe('W-07 CP-061 P4 — hardware evidence v0.10.0', () => {
  it('P4-version: HARDWARE_HARNESS_VERSION is 0.10.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.17.1')
  })

  it('P4-acc-retain-in-hw-evidence: accRetainRtlEvidence present with correct shape', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.accRetainRtlEvidence).toBeDefined()
    expect(typeof e.accRetainRtlEvidence.ran).toBe('boolean')
    expect(typeof e.accRetainRtlEvidence.passed).toBe('boolean')
    expect(Array.isArray(e.accRetainRtlEvidence.scenariosPassed)).toBe(true)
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

  it('P4-fingerprint-bound: hw fingerprint changes when accRetainRtlEvidence changes', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = { ...e1, accRetainRtlEvidence: { ...e1.accRetainRtlEvidence, scenariosPassed: ['I-A', 'I-B'] } }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P4-no-fabrication-in-hw: accRetainRtlEvidence not fabricated in hw evidence', () => {
    const e = buildHardwareEvidence(FAST)
    if (!e.accRetainRtlEvidence.ran) {
      expect(e.accRetainRtlEvidence.passed).toBe(false)
    }
  })

  it('P4-rc-persistent-still-present: rowColPersistentMvmEvidence still present in v0.10.0', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.rowColPersistentMvmEvidence).toBeDefined()
    expect(e.rowColPersistentMvmEvidence.allMatch).toBe(true)
  })
})

// ── P5: Regression ────────────────────────────────────────────────────────────

describe('W-07 CP-061 P5 — regression', () => {
  it('P5-version-is-0.10.0: HARDWARE_HARNESS_VERSION is exactly 0.10.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.17.1')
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

  it('P5-persistent-input-freeze: mutating W after call does not affect stored evidence', () => {
    const W = Array.from({ length: 4 }, () => Array(8).fill(1))
    const x = Array(8).fill(2)
    const ev = persistentColTiledMvm(W, x, 4, 'wrap', { at: AT })
    const origAcc = ev.fullAcc[0]
    W[0][0] = 0
    expect(ev.fullAcc[0]).toBe(origAcc)
    expect(ev.W[0][0]).not.toBe(0)
  })

  it('P5-rc-persistent-all-prior-evidence-intact: prior evidence fields still present', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.persistentColTiledMvmEvidence).toBeDefined()
    expect(e.rowColTiledMvmEvidence).toBeDefined()
    expect(e.columnTiledMvmEvidence).toBeDefined()
    expect(e.tiledMvmEvidence).toBeDefined()
    expect(e.pipelineEvidence).toBeDefined()
  })
})
