/**
 * w07-cp078.test.ts — CP-078: CsDb vector file format and RTL comparison
 *
 * P1 — emitCsDbVectorFile / parseCsDbVectorFile: format correctness and validation.
 * P2 — runRtlCsDbVectorComparison: RTL comparison (toolchain-gated).
 * P3 — csDbVecRtlEvidence wired into HardwareEvidence: field presence and fingerprint binding.
 * P4 — Tamper detection: altering csDbVecRtlEvidence breaks reproduce.
 * P5 — Version is 0.30.0.
 */

import crypto from 'crypto'
import {
  HARDWARE_HARNESS_VERSION,
  buildHardwareEvidence,
  reproduceHardwareEvidence,
  computeHardwareFingerprint,
  emitCsDbVectorFile,
  parseCsDbVectorFile,
  runRtlCsDbVectorComparison,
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

// ── P1: emitCsDbVectorFile / parseCsDbVectorFile ──────────────────────────────

describe('CP-078 P1 — emitCsDbVectorFile / parseCsDbVectorFile', () => {
  it('P1-emit-returns-string: emitCsDbVectorFile returns a non-empty string', () => {
    const text = emitCsDbVectorFile(makeRuns(3))
    expect(typeof text).toBe('string')
    expect(text.length).toBeGreaterThan(0)
  })

  it('P1-emit-header-format: header line is "rows cols n_runs"', () => {
    const text = emitCsDbVectorFile(makeRuns(3, 4, 4))
    const firstLine = text.split('\n')[0].trim()
    expect(firstLine).toBe('4 4 3')
  })

  it('P1-parse-roundtrip: parsed file matches emitted dimensions', () => {
    const runs = makeRuns(3, 4, 4)
    const text = emitCsDbVectorFile(runs)
    const parsed = parseCsDbVectorFile(text)
    expect(parsed.rows).toBe(4)
    expect(parsed.cols).toBe(4)
    expect(parsed.nRuns).toBe(3)
    expect(parsed.runs).toHaveLength(3)
  })

  it('P1-parse-hash-non-empty: parsed file has a non-empty hash', () => {
    const text = emitCsDbVectorFile(makeRuns(2))
    const parsed = parseCsDbVectorFile(text)
    expect(typeof parsed.hash).toBe('string')
    expect(parsed.hash.length).toBeGreaterThan(0)
  })

  it('P1-parse-expAcc-correct: expAcc matches independent BigInt reference', () => {
    const W = [[1, 2], [3, 4]]
    const x = [5, 6]
    const runs = [{ name: 'r0', W, x }]
    const text = emitCsDbVectorFile(runs, 'wrap')
    const parsed = parseCsDbVectorFile(text)
    // row 0: 1*5 + 2*6 = 17; row 1: 3*5 + 4*6 = 39
    expect(parsed.runs[0].expAcc).toEqual([17, 39])
  })

  it('P1-parse-expOvf-zero-for-small-values: expOvf all 0 for small inputs', () => {
    const runs = makeRuns(2, 2, 2)
    const text = emitCsDbVectorFile(runs, 'wrap')
    const parsed = parseCsDbVectorFile(text)
    for (const r of parsed.runs) {
      expect(r.expOvf.every(v => v === 0)).toBe(true)
    }
  })

  it('P1-emit-rejects-empty-runs: empty runs array throws', () => {
    expect(() => emitCsDbVectorFile([])).toThrow()
  })

  it('P1-emit-rejects-fractional-weight: fractional W value throws', () => {
    const runs = [{ name: 'r0', W: [[1.5, 2], [3, 4]], x: [1, 1] }]
    expect(() => emitCsDbVectorFile(runs)).toThrow()
  })

  it('P1-emit-rejects-out-of-range-weight: W > 127 throws', () => {
    const runs = [{ name: 'r0', W: [[128, 2], [3, 4]], x: [1, 1] }]
    expect(() => emitCsDbVectorFile(runs)).toThrow()
  })

  it('P1-emit-rejects-out-of-range-activation: x < -128 throws', () => {
    const runs = [{ name: 'r0', W: [[1, 2], [3, 4]], x: [-129, 1] }]
    expect(() => emitCsDbVectorFile(runs)).toThrow()
  })

  it('P1-parse-rejects-empty-string: empty string throws', () => {
    expect(() => parseCsDbVectorFile('')).toThrow()
  })

  it('P1-parse-rejects-malformed-header: bad header throws', () => {
    expect(() => parseCsDbVectorFile('not a header\n1 2\n3 4\n')).toThrow()
  })

  it('P1-saturate-mode-emit-parse: saturate mode roundtrips correctly', () => {
    // Use a 1-row, 1-col case with a known non-overflow value
    const W = [[1]]
    const x = [1]
    const runs = [{ name: 'r0', W, x }]
    const text = emitCsDbVectorFile(runs, 'saturate')
    const parsed = parseCsDbVectorFile(text)
    expect(parsed.runs[0].expAcc[0]).toBe(1)
    expect(parsed.runs[0].expOvf[0]).toBe(0)
  })

  it('P1-vector-hash-deterministic: same inputs produce same hash', () => {
    const runs = makeRuns(3)
    const h1 = parseCsDbVectorFile(emitCsDbVectorFile(runs)).hash
    const h2 = parseCsDbVectorFile(emitCsDbVectorFile(runs)).hash
    expect(h1).toBe(h2)
  })

  it('P1-different-inputs-different-hash: different inputs produce different hash', () => {
    const h1 = parseCsDbVectorFile(emitCsDbVectorFile(makeRuns(2, 4, 4))).hash
    const h2 = parseCsDbVectorFile(emitCsDbVectorFile(makeRuns(3, 4, 4))).hash
    expect(h1).not.toBe(h2)
  })
})

// ── P2: runRtlCsDbVectorComparison ────────────────────────────────────────────

describe('CP-078 P2 — runRtlCsDbVectorComparison', () => {
  let result: ReturnType<typeof runRtlCsDbVectorComparison>

  beforeAll(() => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0xC078_0001 })
    result = runRtlCsDbVectorComparison(
      cases.map(c => ({ name: c.name, W: c.W, x: c.x })),
      'wrap', RTL_DIR
    )
  }, 300_000)

  it('P2-result-defined: result is defined', () => {
    expect(result).toBeDefined()
  })

  it('P2-no-fabrication: ran=false implies passed=false', () => {
    if (!result.ran) expect(result.passed).toBe(false)
  })

  it('P2-passed-when-toolchain-present: passed=true when toolchain available', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.ran).toBe(true)
    expect(result.passed).toBe(true)
  })

  it('P2-row-comparisons-correct: rowComparisons = runs * rows when ran', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0xC078_0001 })
    expect(result.rowComparisons).toBe(cases.length * 4)
  })

  it('P2-vector-hash-non-empty: vectorHash is a non-empty string', () => {
    expect(typeof result.vectorHash).toBe('string')
    expect(result.vectorHash.length).toBeGreaterThan(0)
  })

  it('P2-config-hash-non-empty: configHash is a non-empty string', () => {
    expect(typeof result.configHash).toBe('string')
    expect(result.configHash.length).toBeGreaterThan(0)
  })

  it('P2-tbConfig-correct: tbConfig has correct rows/cols/saturate', () => {
    expect(result.tbConfig.rows).toBe(4)
    expect(result.tbConfig.cols).toBe(4)
    expect(result.tbConfig.saturate).toBe(0)
  })

  it('P2-saturate-mode-passes: saturate mode passes when toolchain present', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0xC078_0002 })
    const r = runRtlCsDbVectorComparison(
      cases.map(c => ({ name: c.name, W: c.W, x: c.x })),
      'saturate', RTL_DIR
    )
    expect(r.ran).toBe(true)
    expect(r.passed).toBe(true)
    expect(r.tbConfig.saturate).toBe(1)
  })

  it('P2-overlap-positive-multi-run: overlapCycles > 0 for multi-run when ran', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.overlapCycles).toBeGreaterThan(0)
  })
})

// ── P3: csDbVecRtlEvidence in HardwareEvidence ────────────────────────────────

describe('CP-078 P3 — csDbVecRtlEvidence in HardwareEvidence', () => {
  it('P3-field-present: HardwareEvidence has csDbVecRtlEvidence field', () => {
    const e = buildHardwareEvidence(FAST)
    expect('csDbVecRtlEvidence' in e).toBe(true)
    expect(typeof e.csDbVecRtlEvidence).toBe('object')
  })

  it('P3-not-ran-without-runSimulation: ran=false without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbVecRtlEvidence.ran).toBe(false)
    expect(e.csDbVecRtlEvidence.passed).toBe(false)
  })

  it('P3-vector-hash-present: vectorHash is a non-empty string', () => {
    const e = buildHardwareEvidence(FAST)
    expect(typeof e.csDbVecRtlEvidence.vectorHash).toBe('string')
    expect(e.csDbVecRtlEvidence.vectorHash.length).toBeGreaterThan(0)
  })

  it('P3-config-hash-present: configHash is a non-empty string', () => {
    const e = buildHardwareEvidence(FAST)
    expect(typeof e.csDbVecRtlEvidence.configHash).toBe('string')
    expect(e.csDbVecRtlEvidence.configHash.length).toBeGreaterThan(0)
  })

  it('P3-tbConfig-matches-acceleratorMode: tbConfig.saturate matches acceleratorMode', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbVecRtlEvidence.tbConfig.saturate).toBe(0)
    const esat = buildHardwareEvidence({ ...FAST, acceleratorMode: 'saturate' })
    expect(esat.csDbVecRtlEvidence.tbConfig.saturate).toBe(1)
  })

  it('P3-fingerprint-self-consistent: recomputed fingerprint matches stored', () => {
    const e = buildHardwareEvidence(FAST)
    expect(computeHardwareFingerprint(e)).toBe(e.fingerprint)
  })

  it('P3-csDbVecRtl-ran-changes-fingerprint: changing ran changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbVecRtlEvidence: { ...e.csDbVecRtlEvidence, ran: true } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-csDbVecRtl-vectorHash-changes-fingerprint: changing vectorHash changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbVecRtlEvidence: { ...e.csDbVecRtlEvidence, vectorHash: 'tampered' } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-csDbVecRtl-rowComparisons-changes-fingerprint: changing rowComparisons changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbVecRtlEvidence: { ...e.csDbVecRtlEvidence, rowComparisons: 999 } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-csDbVecRtl-overlapCycles-changes-fingerprint: changing overlapCycles changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbVecRtlEvidence: { ...e.csDbVecRtlEvidence, overlapCycles: 999 } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-hw-evidence-reproduces: reproduceHardwareEvidence passes at v0.30.0', () => {
    const e = buildHardwareEvidence(FAST)
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })
})

// ── P4: Tamper detection ──────────────────────────────────────────────────────

describe('CP-078 P4 — tamper detection', () => {
  it('P4-fabrication-passed-true-ran-false-detected: passed=true ran=false breaks reproduce', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = {
      ...e,
      csDbVecRtlEvidence: { ...e.csDbVecRtlEvidence, passed: true },
    }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('csDbVecRtlEvidence'))).toBe(true)
  })

  it('P4-tamper-vectorHash-changes-fingerprint: altering vectorHash changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbVecRtlEvidence: { ...e.csDbVecRtlEvidence, vectorHash: 'tampered' } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })

  it('P4-tamper-configHash-changes-fingerprint: altering configHash changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbVecRtlEvidence: { ...e.csDbVecRtlEvidence, configHash: 'tampered' } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })

  it('P4-tamper-tbConfig-changes-fingerprint: altering tbConfig changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = {
      ...e,
      csDbVecRtlEvidence: {
        ...e.csDbVecRtlEvidence,
        tbConfig: { ...e.csDbVecRtlEvidence.tbConfig, rows: 99 },
      },
    }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })

  it('P4-tamper-with-recomputed-fp-still-caught: tampered csDbVecRtl with recomputed fp still caught', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = {
      ...e,
      csDbVecRtlEvidence: { ...e.csDbVecRtlEvidence, passed: true },
    }
    const newFp = computeHardwareFingerprint(tampered)
    const withNewFp = { ...tampered, fingerprint: newFp }
    const r = reproduceHardwareEvidence(withNewFp)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('csDbVecRtlEvidence'))).toBe(true)
  })

  it('P4-tamper-runsAttempted-changes-fingerprint: altering runsAttempted changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbVecRtlEvidence: { ...e.csDbVecRtlEvidence, runsAttempted: 999 } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })
})

// ── P5: Version is 0.30.0 ────────────────────────────────────────────────────

describe('CP-078 P5 — version is 0.30.0', () => {
  it('P5-version-is-0.30.0: HARDWARE_HARNESS_VERSION is exactly 0.30.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.30.0')
  })

  it('P5-hw-evidence-version: buildHardwareEvidence harnessVersion is 0.30.0', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.harnessVersion).toBe('0.30.0')
  })

  it('P5-fingerprint-self-consistent: recomputed fingerprint matches stored', () => {
    const e = buildHardwareEvidence(FAST)
    expect(computeHardwareFingerprint(e)).toBe(e.fingerprint)
  })

  it('P5-hw-evidence-reproduces: reproduce passes at v0.30.0', () => {
    const e = buildHardwareEvidence(FAST)
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })
})
