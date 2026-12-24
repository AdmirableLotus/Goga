/**
 * w07-cp079.test.ts — CP-079: CsDb multi-dimension RTL run results
 *
 * P1 — runRtlCsDbMultiDim: dimension validation and result structure.
 * P2 — RTL execution (toolchain-gated): multi-dim runs pass when toolchain present.
 * P3 — csDbMultiDimRtlEvidence wired into HardwareEvidence: field presence and fingerprint binding.
 * P4 — Tamper detection: altering csDbMultiDimRtlEvidence breaks reproduce.
 * P5 — Version is 0.36.0.
 */

import {
  HARDWARE_HARNESS_VERSION,
  buildHardwareEvidence,
  reproduceHardwareEvidence,
  computeHardwareFingerprint,
  runRtlCsDbMultiDim,
  emitCsDbVectorFile,
} from '../maclab/hardware'
import { standardAcceleratorCases } from '../maclab/macaccelerator'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'
import path from 'path'

const RTL_DIR = path.join(__dirname, '../maclab/rtl')
const AT = '2026-01-01T00:00:00.000Z'
const FAST = { vectors: { includeOverflow: false, randomCount: 0 }, at: AT }

function fill2d(rows: number, cols: number, v: number): number[][] {
  return Array.from({ length: rows }, () => Array(cols).fill(v))
}

function makeRuns(n: number, rows = 4, cols = 4) {
  return Array.from({ length: n }, (_, i) => ({
    name: `run${i}`,
    W: fill2d(rows, cols, (i % 127) + 1),
    x: Array(cols).fill(2),
  }))
}

// ── P1: runRtlCsDbMultiDim structure and validation ──────────────────────────

describe('CP-079 P1 — runRtlCsDbMultiDim structure and validation', () => {
  it('P1-returns-object: returns an object with runs/allPassed/anyRan/rejectedDims', () => {
    const r = runRtlCsDbMultiDim([])
    expect(typeof r).toBe('object')
    expect(Array.isArray(r.runs)).toBe(true)
    expect(typeof r.allPassed).toBe('boolean')
    expect(typeof r.anyRan).toBe('boolean')
    expect(Array.isArray(r.rejectedDims)).toBe(true)
  })

  it('P1-empty-configs-returns-empty: empty configs returns empty runs', () => {
    const r = runRtlCsDbMultiDim([])
    expect(r.runs).toHaveLength(0)
    expect(r.rejectedDims).toHaveLength(0)
  })

  it('P1-rejects-rows-zero: rows=0 is rejected', () => {
    const r = runRtlCsDbMultiDim([{ rows: 0, cols: 4, mode: 'wrap', runs: makeRuns(1, 4, 4) }])
    expect(r.rejectedDims).toHaveLength(1)
    expect(r.rejectedDims[0].rows).toBe(0)
    expect(r.runs).toHaveLength(0)
  })

  it('P1-rejects-rows-nine: rows=9 is rejected', () => {
    const r = runRtlCsDbMultiDim([{ rows: 9, cols: 4, mode: 'wrap', runs: makeRuns(1, 4, 4) }])
    expect(r.rejectedDims).toHaveLength(1)
    expect(r.rejectedDims[0].rows).toBe(9)
  })

  it('P1-rejects-cols-zero: cols=0 is rejected', () => {
    const r = runRtlCsDbMultiDim([{ rows: 4, cols: 0, mode: 'wrap', runs: makeRuns(1, 4, 4) }])
    expect(r.rejectedDims).toHaveLength(1)
    expect(r.rejectedDims[0].cols).toBe(0)
  })

  it('P1-rejects-fractional-rows: fractional rows is rejected', () => {
    const r = runRtlCsDbMultiDim([{ rows: 2.5, cols: 4, mode: 'wrap', runs: makeRuns(1, 4, 4) }])
    expect(r.rejectedDims).toHaveLength(1)
  })

  it('P1-valid-config-produces-run-entry: valid config produces a run entry', () => {
    const r = runRtlCsDbMultiDim([{ rows: 4, cols: 4, mode: 'wrap', runs: makeRuns(2) }])
    expect(r.runs).toHaveLength(1)
    expect(r.runs[0].rows).toBe(4)
    expect(r.runs[0].cols).toBe(4)
    expect(r.runs[0].mode).toBe('wrap')
  })

  it('P1-no-fabrication: ran=false implies passed=false for each run', () => {
    const r = runRtlCsDbMultiDim([
      { rows: 4, cols: 4, mode: 'wrap', runs: makeRuns(2) },
      { rows: 2, cols: 3, mode: 'saturate', runs: makeRuns(2, 2, 3) },
    ])
    for (const run of r.runs) {
      if (!run.ran) expect(run.passed).toBe(false)
    }
  })

  it('P1-multiple-configs-produce-multiple-runs: 3 valid configs produce 3 run entries', () => {
    const r = runRtlCsDbMultiDim([
      { rows: 4, cols: 4, mode: 'wrap',     runs: makeRuns(2) },
      { rows: 2, cols: 3, mode: 'wrap',     runs: makeRuns(2, 2, 3) },
      { rows: 3, cols: 2, mode: 'saturate', runs: makeRuns(2, 3, 2) },
    ])
    expect(r.runs).toHaveLength(3)
  })

  it('P1-mixed-valid-invalid: valid and invalid configs separated correctly', () => {
    const r = runRtlCsDbMultiDim([
      { rows: 4, cols: 4, mode: 'wrap', runs: makeRuns(2) },
      { rows: 0, cols: 4, mode: 'wrap', runs: makeRuns(2) },
      { rows: 2, cols: 3, mode: 'wrap', runs: makeRuns(2, 2, 3) },
    ])
    expect(r.runs).toHaveLength(2)
    expect(r.rejectedDims).toHaveLength(1)
  })

  it('P1-allPassed-true-when-no-runs: allPassed=false when runs is empty', () => {
    const r = runRtlCsDbMultiDim([])
    // empty runs: allPassed = runs.length > 0 && ... = false
    expect(r.allPassed).toBe(false)
  })

  it('P1-anyRan-false-without-toolchain: anyRan=false when toolchain absent', () => {
    const tc = probeRtlToolchain()
    if (tc.simulatorAvailable) return
    const r = runRtlCsDbMultiDim([{ rows: 4, cols: 4, mode: 'wrap', runs: makeRuns(2) }])
    expect(r.anyRan).toBe(false)
  })

  it('P1-run-entry-has-required-fields: run entry has all required fields', () => {
    const r = runRtlCsDbMultiDim([{ rows: 4, cols: 4, mode: 'wrap', runs: makeRuns(2) }])
    const run = r.runs[0]
    expect(typeof run.rows).toBe('number')
    expect(typeof run.cols).toBe('number')
    expect(typeof run.mode).toBe('string')
    expect(typeof run.ran).toBe('boolean')
    expect(typeof run.passed).toBe('boolean')
    expect(typeof run.overlapCycles).toBe('number')
    expect(typeof run.rowComparisons).toBe('number')
  })
})

// ── P2: RTL execution (toolchain-gated) ──────────────────────────────────────

describe('CP-079 P2 — RTL execution (toolchain-gated)', () => {
  let result: ReturnType<typeof runRtlCsDbMultiDim>

  beforeAll(() => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0xC079_0001 })
    result = runRtlCsDbMultiDim([
      { rows: 4, cols: 4, mode: 'wrap',     runs: cases.map(c => ({ name: c.name, W: c.W, x: c.x })) },
      { rows: 2, cols: 3, mode: 'wrap',     runs: cases.slice(0, 3).map((c, i) => ({ name: `r${i}`, W: c.W.slice(0,2).map(r=>r.slice(0,3)), x: c.x.slice(0,3) })) },
      { rows: 3, cols: 2, mode: 'wrap',     runs: cases.slice(0, 3).map((c, i) => ({ name: `r${i}`, W: c.W.slice(0,3).map(r=>r.slice(0,2)), x: c.x.slice(0,2) })) },
      { rows: 4, cols: 4, mode: 'saturate', runs: cases.map(c => ({ name: c.name, W: c.W, x: c.x })) },
    ], RTL_DIR)
  }, 600_000)

  it('P2-result-defined: result is defined', () => {
    expect(result).toBeDefined()
  })

  it('P2-four-run-entries: 4 valid configs produce 4 run entries', () => {
    expect(result.runs).toHaveLength(4)
  })

  it('P2-no-rejected-dims: no rejected dimensions', () => {
    expect(result.rejectedDims).toHaveLength(0)
  })

  it('P2-no-fabrication: ran=false implies passed=false for each run', () => {
    for (const run of result.runs) {
      if (!run.ran) expect(run.passed).toBe(false)
    }
  })

  it('P2-all-pass-when-toolchain-present: all runs pass when toolchain available', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.anyRan).toBe(true)
    // CP-088 P1: this is a partial (4 of 6 manifest configs) collection. It is diagnostic only,
    // so allPassed must be false even though every executed config passed.
    expect(result.allPassed).toBe(false)
    expect(result.aggregate).toMatchObject({ scope: 'diagnostic', status: 'INCOMPLETE', passedCount: result.runs.length })
    for (const run of result.runs) {
      expect(run.ran).toBe(true)
      expect(run.passed).toBe(true)
    }
  })

  it('P2-overlap-positive-for-multi-run: overlapCycles > 0 for multi-run when ran', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    for (const run of result.runs) {
      expect(run.overlapCycles).toBeGreaterThan(0)
    }
  })

  it('P2-row-comparisons-correct: rowComparisons = runs * rows when ran', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0xC079_0001 })
    const run4x4 = result.runs.find(r => r.rows === 4 && r.cols === 4 && r.mode === 'wrap')
    expect(run4x4?.rowComparisons).toBe(cases.length * 4)
  })

  it('P2-saturate-mode-passes: saturate mode run passes when toolchain present', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const satRun = result.runs.find(r => r.mode === 'saturate')
    expect(satRun?.ran).toBe(true)
    expect(satRun?.passed).toBe(true)
  })

  it('P2-different-dims-all-pass: 2x3 and 3x2 runs pass when toolchain present', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const r2x3 = result.runs.find(r => r.rows === 2 && r.cols === 3)
    const r3x2 = result.runs.find(r => r.rows === 3 && r.cols === 2)
    expect(r2x3?.passed).toBe(true)
    expect(r3x2?.passed).toBe(true)
  })
})

// ── P3: csDbMultiDimRtlEvidence in HardwareEvidence ──────────────────────────

describe('CP-079 P3 — csDbMultiDimRtlEvidence in HardwareEvidence', () => {
  it('P3-field-present: HardwareEvidence has csDbMultiDimRtlEvidence field', () => {
    const e = buildHardwareEvidence(FAST)
    expect('csDbMultiDimRtlEvidence' in e).toBe(true)
    expect(typeof e.csDbMultiDimRtlEvidence).toBe('object')
  })

  it('P3-not-ran-without-runSimulation: anyRan=false without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbMultiDimRtlEvidence.anyRan).toBe(false)
  })

  it('P3-runs-empty-without-runSimulation: runs is empty without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbMultiDimRtlEvidence.runs).toHaveLength(0)
  })

  it('P3-allPassed-false-without-runSimulation: allPassed=false when no runs', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbMultiDimRtlEvidence.allPassed).toBe(false)
  })

  it('P3-rejectedDims-empty: rejectedDims is empty', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbMultiDimRtlEvidence.rejectedDims).toHaveLength(0)
  })

  it('P3-fingerprint-self-consistent: recomputed fingerprint matches stored', () => {
    const e = buildHardwareEvidence(FAST)
    expect(computeHardwareFingerprint(e)).toBe(e.fingerprint)
  })

  it('P3-anyRan-changes-fingerprint: changing anyRan changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbMultiDimRtlEvidence: { ...e.csDbMultiDimRtlEvidence, anyRan: true } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-allPassed-changes-fingerprint: changing allPassed changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbMultiDimRtlEvidence: { ...e.csDbMultiDimRtlEvidence, allPassed: true } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-runs-changes-fingerprint: adding a run entry changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const fakeRun = { rows: 4, cols: 4, mode: 'wrap' as const, ran: false, passed: false, overlapCycles: 0, rowComparisons: 0, blocker: null, failureKind: null as any }
    const e2 = { ...e, csDbMultiDimRtlEvidence: { ...e.csDbMultiDimRtlEvidence, runs: [fakeRun] } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-rejectedDims-changes-fingerprint: adding a rejectedDim changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbMultiDimRtlEvidence: { ...e.csDbMultiDimRtlEvidence, rejectedDims: [{ rows: 0, cols: 4, reason: 'test' }] } }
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

describe('CP-079 P4 — tamper detection', () => {
  it('P4-fabrication-passed-true-ran-false-detected: passed=true ran=false breaks reproduce', () => {
    const e = buildHardwareEvidence(FAST)
    const fakeRun = { rows: 4, cols: 4, mode: 'wrap' as const, ran: false, passed: true, overlapCycles: 0, rowComparisons: 0, blocker: null, failureKind: null as any }
    const tampered = {
      ...e,
      csDbMultiDimRtlEvidence: { ...e.csDbMultiDimRtlEvidence, runs: [fakeRun] },
    }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('csDbMultiDimRtlEvidence'))).toBe(true)
  })

  it('P4-tamper-anyRan-changes-fingerprint: altering anyRan changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbMultiDimRtlEvidence: { ...e.csDbMultiDimRtlEvidence, anyRan: true } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })

  it('P4-tamper-allPassed-changes-fingerprint: altering allPassed changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbMultiDimRtlEvidence: { ...e.csDbMultiDimRtlEvidence, allPassed: true } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })

  it('P4-tamper-with-recomputed-fp-still-caught: tampered csDbMultiDim with recomputed fp still caught', () => {
    const e = buildHardwareEvidence(FAST)
    const fakeRun = { rows: 4, cols: 4, mode: 'wrap' as const, ran: false, passed: true, overlapCycles: 0, rowComparisons: 0, blocker: null, failureKind: null as any }
    const tampered = {
      ...e,
      csDbMultiDimRtlEvidence: { ...e.csDbMultiDimRtlEvidence, runs: [fakeRun] },
    }
    const newFp = computeHardwareFingerprint(tampered)
    const withNewFp = { ...tampered, fingerprint: newFp }
    const r = reproduceHardwareEvidence(withNewFp)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('csDbMultiDimRtlEvidence'))).toBe(true)
  })

  it('P4-tamper-runs-row-changes-fingerprint: altering run rows changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const fakeRun = { rows: 99, cols: 4, mode: 'wrap' as const, ran: false, passed: false, overlapCycles: 0, rowComparisons: 0, blocker: null, failureKind: null as any }
    const tampered = { ...e, csDbMultiDimRtlEvidence: { ...e.csDbMultiDimRtlEvidence, runs: [fakeRun] } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })

  it('P4-tamper-rejectedDims-changes-fingerprint: altering rejectedDims changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbMultiDimRtlEvidence: { ...e.csDbMultiDimRtlEvidence, rejectedDims: [{ rows: 0, cols: 4, reason: 'injected' }] } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })
})

// ── P5: Version is 0.36.0 ────────────────────────────────────────────────────

describe('CP-079 P5 — version is 0.36.0', () => {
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
