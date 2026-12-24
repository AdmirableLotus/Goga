/**
 * w07-cp081.test.ts — CP-081: CsDb gate-level simulation evidence
 *
 * P1 — csDbGlEvidence structure: field presence, stub values without runSimulation.
 * P2 — Gate-level simulation execution (toolchain-gated): passes when Yosys+iverilog present.
 * P3 — csDbGlEvidence wired into HardwareEvidence: fingerprint binding.
 * P4 — Tamper detection: altering csDbGlEvidence breaks reproduce.
 * P5 — Version is 0.37.0.
 */

import {
  HARDWARE_HARNESS_VERSION,
  buildHardwareEvidence,
  reproduceHardwareEvidence,
  computeHardwareFingerprint,
  runRtlCsDbGlComparison,
} from '../maclab/hardware'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'
import path from 'path'

const RTL_DIR = path.join(__dirname, '../maclab/rtl')
const AT = '2026-01-01T00:00:00.000Z'
const FAST = { vectors: { includeOverflow: false, randomCount: 0 }, at: AT }

const RUNS = [
  { name: 'r0', W: [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16]], x: [1, 2, 3, 4] },
  { name: 'r1', W: [[-1, -2, -3, -4], [-5, -6, -7, -8], [-9, -10, -11, -12], [-13, -14, -15, -16]], x: [1, 1, 1, 1] },
]

// ── P1: csDbGlEvidence structure ──────────────────────────────────────────────

describe('CP-081 P1 — csDbGlEvidence structure', () => {
  it('P1-field-present: HardwareEvidence has csDbGlEvidence field', () => {
    const e = buildHardwareEvidence(FAST)
    expect('csDbGlEvidence' in e).toBe(true)
    expect(typeof e.csDbGlEvidence).toBe('object')
  })

  it('P1-not-ran-without-runSimulation: ran=false without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbGlEvidence.ran).toBe(false)
    expect(e.csDbGlEvidence.passed).toBe(false)
  })

  it('P1-no-fabrication: passed=false when ran=false', () => {
    const e = buildHardwareEvidence(FAST)
    if (!e.csDbGlEvidence.ran) expect(e.csDbGlEvidence.passed).toBe(false)
  })

  it('P1-synthScriptHash-present: synthScriptHash is a non-empty string', () => {
    const e = buildHardwareEvidence(FAST)
    expect(typeof e.csDbGlEvidence.synthScriptHash).toBe('string')
    expect(e.csDbGlEvidence.synthScriptHash.length).toBeGreaterThan(0)
  })

  it('P1-vectorHash-present: vectorHash is a non-empty string', () => {
    const e = buildHardwareEvidence(FAST)
    expect(typeof e.csDbGlEvidence.vectorHash).toBe('string')
    expect(e.csDbGlEvidence.vectorHash.length).toBeGreaterThan(0)
  })

  it('P1-glNetlistHash-empty-without-runSimulation: glNetlistHash is empty string without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbGlEvidence.glNetlistHash).toBe('')
  })

  it('P1-rowComparisons-zero-without-runSimulation: rowComparisons=0 without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbGlEvidence.rowComparisons).toBe(0)
  })

  it('P1-overlapCycles-zero-without-runSimulation: overlapCycles=0 without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbGlEvidence.overlapCycles).toBe(0)
  })

  it('P1-runsAttempted-positive: runsAttempted > 0 without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbGlEvidence.runsAttempted).toBeGreaterThan(0)
  })

  it('P1-blocker-set-without-runSimulation: blocker is non-null without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbGlEvidence.blocker).not.toBeNull()
  })

  it('P1-failureKind-set-without-runSimulation: failureKind is set without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    // Either toolchain-missing or null (toolchain present but not requested)
    expect(['toolchain-missing', null]).toContain(e.csDbGlEvidence.failureKind)
  })
})

// ── P2: Gate-level simulation execution (toolchain-gated) ────────────────────

describe('CP-081 P2 — gate-level simulation execution (toolchain-gated)', () => {
  let result: ReturnType<typeof runRtlCsDbGlComparison>

  beforeAll(() => {
    result = runRtlCsDbGlComparison(RUNS, 'wrap', RTL_DIR)
  }, 600_000)

  it('P2-result-defined: result is defined', () => {
    expect(result).toBeDefined()
  })

  it('P2-no-fabrication: ran=false implies passed=false', () => {
    if (!result.ran) expect(result.passed).toBe(false)
  })

  it('P2-passed-when-toolchain-present: passed=true when Yosys+iverilog available', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable || !tc.simulatorAvailable) return
    expect(result.ran).toBe(true)
    expect(result.passed).toBe(true)
  })

  it('P2-rowComparisons-positive-when-ran: rowComparisons > 0 when ran', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable || !tc.simulatorAvailable) return
    expect(result.rowComparisons).toBeGreaterThan(0)
  })

  it('P2-glNetlistHash-non-empty-when-ran: glNetlistHash is non-empty when ran', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable || !tc.simulatorAvailable) return
    expect(result.glNetlistHash.length).toBeGreaterThan(0)
  })

  it('P2-vectorHash-non-empty: vectorHash is non-empty', () => {
    expect(result.vectorHash.length).toBeGreaterThan(0)
  })

  it('P2-synthScriptHash-non-empty: synthScriptHash is non-empty', () => {
    expect(result.synthScriptHash.length).toBeGreaterThan(0)
  })

  it('P2-runsAttempted-matches-input: runsAttempted equals runs.length', () => {
    expect(result.runsAttempted).toBe(RUNS.length)
  })

  it('P2-overlapCycles-non-negative-when-ran: overlapCycles >= 0 when ran', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable || !tc.simulatorAvailable) return
    expect(result.overlapCycles).toBeGreaterThanOrEqual(0)
  })

  it('P2-exitCode-zero-when-ran: blocker is null when ran and passed', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable || !tc.simulatorAvailable) return
    expect(result.blocker).toBeNull()
  })
})

// ── P3: csDbGlEvidence in HardwareEvidence ────────────────────────────────────

describe('CP-081 P3 — csDbGlEvidence in HardwareEvidence', () => {
  it('P3-fingerprint-self-consistent: recomputed fingerprint matches stored', () => {
    const e = buildHardwareEvidence(FAST)
    expect(computeHardwareFingerprint(e)).toBe(e.fingerprint)
  })

  it('P3-ran-changes-fingerprint: changing ran changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbGlEvidence: { ...e.csDbGlEvidence, ran: true } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-passed-changes-fingerprint: changing passed changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbGlEvidence: { ...e.csDbGlEvidence, passed: true } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-rowComparisons-changes-fingerprint: changing rowComparisons changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbGlEvidence: { ...e.csDbGlEvidence, rowComparisons: 9999 } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-vectorHash-changes-fingerprint: changing vectorHash changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbGlEvidence: { ...e.csDbGlEvidence, vectorHash: 'tampered' } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-glNetlistHash-changes-fingerprint: changing glNetlistHash changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbGlEvidence: { ...e.csDbGlEvidence, glNetlistHash: 'tampered' } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-synthScriptHash-changes-fingerprint: changing synthScriptHash changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbGlEvidence: { ...e.csDbGlEvidence, synthScriptHash: 'tampered' } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-overlapCycles-changes-fingerprint: changing overlapCycles changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbGlEvidence: { ...e.csDbGlEvidence, overlapCycles: 9999 } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-runsAttempted-changes-fingerprint: changing runsAttempted changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbGlEvidence: { ...e.csDbGlEvidence, runsAttempted: 9999 } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-hw-evidence-reproduces: reproduceHardwareEvidence passes at v0.37.0', () => {
    const e = buildHardwareEvidence(FAST)
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })
})

// ── P4: Tamper detection ──────────────────────────────────────────────────────

describe('CP-081 P4 — tamper detection', () => {
  it('P4-fabrication-passed-true-ran-false-detected: passed=true ran=false breaks reproduce', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbGlEvidence: { ...e.csDbGlEvidence, passed: true } }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('csDbGlEvidence'))).toBe(true)
  })

  it('P4-tamper-rowComparisons-changes-fingerprint: altering rowComparisons changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbGlEvidence: { ...e.csDbGlEvidence, rowComparisons: 9999 } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })

  it('P4-tamper-glNetlistHash-changes-fingerprint: altering glNetlistHash changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbGlEvidence: { ...e.csDbGlEvidence, glNetlistHash: 'tampered' } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })

  it('P4-tamper-vectorHash-changes-fingerprint: altering vectorHash changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbGlEvidence: { ...e.csDbGlEvidence, vectorHash: 'tampered' } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })

  it('P4-tamper-with-recomputed-fp-still-caught: tampered csDbGl with recomputed fp still caught', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbGlEvidence: { ...e.csDbGlEvidence, passed: true } }
    const newFp = computeHardwareFingerprint(tampered)
    const withNewFp = { ...tampered, fingerprint: newFp }
    const r = reproduceHardwareEvidence(withNewFp)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('csDbGlEvidence'))).toBe(true)
  })

  it('P4-tamper-synthScriptHash-changes-fingerprint: altering synthScriptHash changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbGlEvidence: { ...e.csDbGlEvidence, synthScriptHash: 'injected' } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })

  it('P4-tamper-overlapCycles-changes-fingerprint: altering overlapCycles changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbGlEvidence: { ...e.csDbGlEvidence, overlapCycles: 9999 } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })
})

// ── P5: Version is 0.37.0 ────────────────────────────────────────────────────

describe('CP-081 P5 — version is 0.37.0', () => {
  it('P5-version-is-0.37.0: HARDWARE_HARNESS_VERSION is exactly 0.37.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.37.0')
  })

  it('P5-hw-evidence-version: buildHardwareEvidence harnessVersion is 0.37.0', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.harnessVersion).toBe('0.37.0')
  })

  it('P5-fingerprint-self-consistent: recomputed fingerprint matches stored', () => {
    const e = buildHardwareEvidence(FAST)
    expect(computeHardwareFingerprint(e)).toBe(e.fingerprint)
  })

  it('P5-hw-evidence-reproduces: reproduce passes at v0.37.0', () => {
    const e = buildHardwareEvidence(FAST)
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })
})
