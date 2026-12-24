/**
 * w07-cp082.test.ts — CP-082: CsDb gate-level multi-dimension RTL evidence
 *
 * P1 — csDbGlMultiDimEvidence structure: field presence, stub values without runSimulation.
 * P2 — GL multi-dim execution (toolchain-gated): passes when Yosys+iverilog present.
 * P3 — csDbGlMultiDimEvidence wired into HardwareEvidence: fingerprint binding.
 * P4 — Tamper detection: altering csDbGlMultiDimEvidence breaks reproduce.
 * P5 — Version is 0.36.0.
 */

import {
  HARDWARE_HARNESS_VERSION,
  buildHardwareEvidence,
  reproduceHardwareEvidence,
  computeHardwareFingerprint,
  runRtlCsDbGlMultiDim,
} from '../maclab/hardware'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'
import path from 'path'

const RTL_DIR = path.join(__dirname, '../maclab/rtl')
const AT = '2026-01-01T00:00:00.000Z'
const FAST = { vectors: { includeOverflow: false, randomCount: 0 }, at: AT }

const RUNS_4x4 = [
  { name: 'r0', W: [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16]], x: [1, 2, 3, 4] },
  { name: 'r1', W: [[-1, -2, -3, -4], [-5, -6, -7, -8], [-9, -10, -11, -12], [-13, -14, -15, -16]], x: [1, 1, 1, 1] },
]
const RUNS_2x3 = [
  { name: 'r0', W: [[1, 2, 3], [4, 5, 6]], x: [1, 2, 3] },
  { name: 'r1', W: [[-1, -2, -3], [-4, -5, -6]], x: [1, 1, 1] },
]
const RUNS_3x2 = [
  { name: 'r0', W: [[1, 2], [3, 4], [5, 6]], x: [1, 2] },
  { name: 'r1', W: [[-1, -2], [-3, -4], [-5, -6]], x: [1, 1] },
]

const CONFIGS = [
  { rows: 4, cols: 4, mode: 'wrap' as const,     runs: RUNS_4x4 },
  { rows: 2, cols: 3, mode: 'wrap' as const,     runs: RUNS_2x3 },
  { rows: 3, cols: 2, mode: 'wrap' as const,     runs: RUNS_3x2 },
  { rows: 4, cols: 4, mode: 'saturate' as const, runs: RUNS_4x4 },
]

// ── P1: csDbGlMultiDimEvidence structure ──────────────────────────────────────

describe('CP-082 P1 — csDbGlMultiDimEvidence structure', () => {
  it('P1-field-present: HardwareEvidence has csDbGlMultiDimEvidence field', () => {
    const e = buildHardwareEvidence(FAST)
    expect('csDbGlMultiDimEvidence' in e).toBe(true)
    expect(typeof e.csDbGlMultiDimEvidence).toBe('object')
  })

  it('P1-runs-array: csDbGlMultiDimEvidence.runs is an array', () => {
    const e = buildHardwareEvidence(FAST)
    expect(Array.isArray(e.csDbGlMultiDimEvidence.runs)).toBe(true)
  })

  it('P1-empty-without-runSimulation: runs is empty without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbGlMultiDimEvidence.runs).toHaveLength(0)
  })

  it('P1-allPassed-false-when-empty: allPassed=false when runs is empty (not-run stub)', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbGlMultiDimEvidence.allPassed).toBe(false)
  })

  it('P1-anyRan-false-without-runSimulation: anyRan=false without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbGlMultiDimEvidence.anyRan).toBe(false)
  })

  it('P1-rejectedDims-array: rejectedDims is an array', () => {
    const e = buildHardwareEvidence(FAST)
    expect(Array.isArray(e.csDbGlMultiDimEvidence.rejectedDims)).toBe(true)
  })

  it('P1-no-fabrication: no run has passed=true and ran=false', () => {
    const e = buildHardwareEvidence(FAST)
    for (const r of e.csDbGlMultiDimEvidence.runs) {
      if (!r.ran) expect(r.passed).toBe(false)
    }
  })
})

// ── P2: GL multi-dim execution (toolchain-gated) ─────────────────────────────

describe('CP-082 P2 — GL multi-dim execution (toolchain-gated)', () => {
  let result: ReturnType<typeof runRtlCsDbGlMultiDim>

  beforeAll(() => {
    result = runRtlCsDbGlMultiDim(CONFIGS, RTL_DIR)
  }, 1_200_000)

  it('P2-result-defined: result is defined', () => {
    expect(result).toBeDefined()
  })

  it('P2-runs-array: result.runs is an array', () => {
    expect(Array.isArray(result.runs)).toBe(true)
  })

  it('P2-no-fabrication: ran=false implies passed=false for every run', () => {
    for (const r of result.runs) {
      if (!r.ran) expect(r.passed).toBe(false)
    }
  })

  it('P2-all-passed-when-toolchain-present: allPassed=true when Yosys+iverilog available', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable || !tc.simulatorAvailable) return
    expect(result.anyRan).toBe(true)
    // CP-088 P1: this is a partial (4 of 6 manifest configs) collection. It is diagnostic only,
    // so allPassed must be false even though every executed config passed.
    expect(result.allPassed).toBe(false)
    expect(result.aggregate).toMatchObject({ scope: 'diagnostic', status: 'INCOMPLETE', passedCount: result.runs.length })
  })

  it('P2-run-count-matches-configs: runs.length equals configs.length when toolchain present', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable || !tc.simulatorAvailable) return
    expect(result.runs).toHaveLength(CONFIGS.length)
  })

  it('P2-rowComparisons-positive-when-ran: rowComparisons > 0 for each ran run', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable || !tc.simulatorAvailable) return
    for (const r of result.runs) {
      if (r.ran) expect(r.rowComparisons).toBeGreaterThan(0)
    }
  })

  it('P2-glNetlistHash-non-empty-when-ran: glNetlistHash non-empty for each ran run', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable || !tc.simulatorAvailable) return
    for (const r of result.runs) {
      if (r.ran) expect(r.glNetlistHash.length).toBeGreaterThan(0)
    }
  })

  it('P2-overlapCycles-non-negative-when-ran: overlapCycles >= 0 for each ran run', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable || !tc.simulatorAvailable) return
    for (const r of result.runs) {
      if (r.ran) expect(r.overlapCycles).toBeGreaterThanOrEqual(0)
    }
  })

  it('P2-dims-match-configs: rows/cols/mode match input configs', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable || !tc.simulatorAvailable) return
    for (let i = 0; i < result.runs.length; i++) {
      expect(result.runs[i].rows).toBe(CONFIGS[i].rows)
      expect(result.runs[i].cols).toBe(CONFIGS[i].cols)
      expect(result.runs[i].mode).toBe(CONFIGS[i].mode)
    }
  })

  it('P2-rejected-dims-empty-for-valid-configs: rejectedDims is empty for valid configs', () => {
    expect(result.rejectedDims).toHaveLength(0)
  })

  it('P2-invalid-dims-rejected: rows=0 is rejected', () => {
    const r = runRtlCsDbGlMultiDim([{ rows: 0, cols: 4, mode: 'wrap', runs: RUNS_4x4 }], RTL_DIR)
    expect(r.rejectedDims).toHaveLength(1)
    expect(r.runs).toHaveLength(0)
  })

  it('P2-invalid-cols-rejected: cols=9 is rejected', () => {
    const r = runRtlCsDbGlMultiDim([{ rows: 4, cols: 9, mode: 'wrap', runs: RUNS_4x4 }], RTL_DIR)
    expect(r.rejectedDims).toHaveLength(1)
  })
})

// ── P3: csDbGlMultiDimEvidence in HardwareEvidence ───────────────────────────

describe('CP-082 P3 — csDbGlMultiDimEvidence in HardwareEvidence', () => {
  it('P3-fingerprint-self-consistent: recomputed fingerprint matches stored', () => {
    const e = buildHardwareEvidence(FAST)
    expect(computeHardwareFingerprint(e)).toBe(e.fingerprint)
  })

  it('P3-anyRan-changes-fingerprint: changing anyRan changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbGlMultiDimEvidence: { ...e.csDbGlMultiDimEvidence, anyRan: true } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-allPassed-changes-fingerprint: changing allPassed changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbGlMultiDimEvidence: { ...e.csDbGlMultiDimEvidence, allPassed: true } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-rejectedDims-changes-fingerprint: changing rejectedDims changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbGlMultiDimEvidence: { ...e.csDbGlMultiDimEvidence, rejectedDims: [{ rows: 0, cols: 0, reason: 'x' }] } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-runs-changes-fingerprint: adding a run changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const fakeRun = { rows: 4, cols: 4, mode: 'wrap' as const, ran: false, passed: false, overlapCycles: 0, rowComparisons: 0, glNetlistHash: '', blocker: null, failureKind: null }
    const e2 = { ...e, csDbGlMultiDimEvidence: { ...e.csDbGlMultiDimEvidence, runs: [fakeRun] } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-hw-evidence-reproduces: reproduceHardwareEvidence passes at v0.36.0', () => {
    const e = buildHardwareEvidence(FAST)
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })
})

// ── P4: Tamper detection ──────────────────────────────────────────────────────

describe('CP-082 P4 — tamper detection', () => {
  it('P4-fabrication-passed-true-ran-false-detected: passed=true ran=false in a run breaks reproduce', () => {
    const e = buildHardwareEvidence(FAST)
    const fakeRun = { rows: 4, cols: 4, mode: 'wrap' as const, ran: false, passed: true, overlapCycles: 0, rowComparisons: 0, glNetlistHash: '', blocker: null, failureKind: null }
    const tampered = { ...e, csDbGlMultiDimEvidence: { ...e.csDbGlMultiDimEvidence, runs: [fakeRun] } }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('csDbGlMultiDimEvidence'))).toBe(true)
  })

  it('P4-tamper-anyRan-changes-fingerprint: altering anyRan changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbGlMultiDimEvidence: { ...e.csDbGlMultiDimEvidence, anyRan: true } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })

  it('P4-tamper-allPassed-changes-fingerprint: altering allPassed changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbGlMultiDimEvidence: { ...e.csDbGlMultiDimEvidence, allPassed: true } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })

  it('P4-tamper-with-recomputed-fp-still-caught: tampered csDbGlMultiDim with recomputed fp still caught', () => {
    const e = buildHardwareEvidence(FAST)
    const fakeRun = { rows: 4, cols: 4, mode: 'wrap' as const, ran: false, passed: true, overlapCycles: 0, rowComparisons: 0, glNetlistHash: '', blocker: null, failureKind: null }
    const tampered = { ...e, csDbGlMultiDimEvidence: { ...e.csDbGlMultiDimEvidence, runs: [fakeRun] } }
    const newFp = computeHardwareFingerprint(tampered)
    const withNewFp = { ...tampered, fingerprint: newFp }
    const r = reproduceHardwareEvidence(withNewFp)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('csDbGlMultiDimEvidence'))).toBe(true)
  })

  it('P4-tamper-runs-rowComparisons-changes-fingerprint: altering run rowComparisons changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const fakeRun = { rows: 4, cols: 4, mode: 'wrap' as const, ran: true, passed: true, overlapCycles: 0, rowComparisons: 9999, glNetlistHash: 'x', blocker: null, failureKind: null }
    const tampered = { ...e, csDbGlMultiDimEvidence: { ...e.csDbGlMultiDimEvidence, runs: [fakeRun] } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })

  it('P4-tamper-runs-glNetlistHash-changes-fingerprint: altering run glNetlistHash changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const fakeRun = { rows: 4, cols: 4, mode: 'wrap' as const, ran: true, passed: true, overlapCycles: 0, rowComparisons: 0, glNetlistHash: 'tampered', blocker: null, failureKind: null }
    const tampered = { ...e, csDbGlMultiDimEvidence: { ...e.csDbGlMultiDimEvidence, runs: [fakeRun] } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })
})

// ── P5: Version is 0.36.0 ────────────────────────────────────────────────────

describe('CP-082 P5 — version is 0.36.0', () => {
  it('P5-version-is-0.36.0: HARDWARE_HARNESS_VERSION is exactly 0.36.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.36.0')
  })

  it('P5-hw-evidence-version: buildHardwareEvidence harnessVersion is 0.36.0', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.harnessVersion).toBe('0.36.0')
  })

  it('P5-fingerprint-self-consistent: recomputed fingerprint matches stored', () => {
    const e = buildHardwareEvidence(FAST)
    expect(computeHardwareFingerprint(e)).toBe(e.fingerprint)
  })

  it('P5-hw-evidence-reproduces: reproduce passes at v0.36.0', () => {
    const e = buildHardwareEvidence(FAST)
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })
})
