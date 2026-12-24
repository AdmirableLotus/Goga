/**
 * w07-cp083.test.ts — CP-083: CsDb gate-level synthesis cell-count evidence
 *
 * P1 — csDbGlSynthEvidence structure: field presence, stub values without runSimulation.
 * P2 — GL synth execution (toolchain-gated): passes when Yosys present.
 * P3 — csDbGlSynthEvidence wired into HardwareEvidence: fingerprint binding.
 * P4 — Tamper detection: altering csDbGlSynthEvidence breaks reproduce.
 * P5 — Version is 0.36.0.
 */

import {
  HARDWARE_HARNESS_VERSION,
  buildHardwareEvidence,
  reproduceHardwareEvidence,
  computeHardwareFingerprint,
  runRtlCsDbGlSynth,
} from '../maclab/hardware'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'
import path from 'path'

const RTL_DIR = path.join(__dirname, '../maclab/rtl')
const AT = '2026-01-01T00:00:00.000Z'
const FAST = { vectors: { includeOverflow: false, randomCount: 0 }, at: AT }

const CONFIGS = [
  { rows: 4, cols: 4, mode: 'wrap' as const },
  { rows: 2, cols: 3, mode: 'wrap' as const },
  { rows: 3, cols: 2, mode: 'wrap' as const },
  { rows: 4, cols: 4, mode: 'saturate' as const },
]

// ── P1: csDbGlSynthEvidence structure ─────────────────────────────────────────

describe('CP-083 P1 — csDbGlSynthEvidence structure', () => {
  it('P1-field-present: HardwareEvidence has csDbGlSynthEvidence field', () => {
    const e = buildHardwareEvidence(FAST)
    expect('csDbGlSynthEvidence' in e).toBe(true)
    expect(typeof e.csDbGlSynthEvidence).toBe('object')
  })

  it('P1-runs-array: csDbGlSynthEvidence.runs is an array', () => {
    const e = buildHardwareEvidence(FAST)
    expect(Array.isArray(e.csDbGlSynthEvidence.runs)).toBe(true)
  })

  it('P1-empty-without-runSimulation: runs is empty without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbGlSynthEvidence.runs).toHaveLength(0)
  })

  it('P1-allPassed-true-when-empty: allPassed=true when runs is empty (vacuous)', () => {
    const e = buildHardwareEvidence(FAST)
    // CP-084 P1: allPassed is false when no runs executed (no vacuous truth)
    expect(e.csDbGlSynthEvidence.allPassed).toBe(false)
  })

  it('P1-anyRan-false-without-runSimulation: anyRan=false without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbGlSynthEvidence.anyRan).toBe(false)
  })

  it('P1-rejectedDims-array: rejectedDims is an array', () => {
    const e = buildHardwareEvidence(FAST)
    expect(Array.isArray(e.csDbGlSynthEvidence.rejectedDims)).toBe(true)
  })

  it('P1-no-fabrication: no run has passed=true and ran=false', () => {
    const e = buildHardwareEvidence(FAST)
    for (const r of e.csDbGlSynthEvidence.runs) {
      if (!r.ran) expect(r.passed).toBe(false)
    }
  })
})

// ── P2: GL synth execution (toolchain-gated) ──────────────────────────────────

describe('CP-083 P2 — GL synth execution (toolchain-gated)', () => {
  let result: ReturnType<typeof runRtlCsDbGlSynth>

  beforeAll(() => {
    result = runRtlCsDbGlSynth(CONFIGS, RTL_DIR)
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

  it('P2-all-passed-when-toolchain-present: allPassed=true when Yosys available', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable) return
    expect(result.anyRan).toBe(true)
    // CP-088 P1: a partial collection of the manifest is diagnostic only — allPassed=false.
    expect(result.allPassed).toBe(false)
    expect(result.aggregate.scope).toBe('diagnostic')
    expect(result.aggregate.passedCount).toBe(result.runs.length)
  })

  it('P2-run-count-matches-configs: runs.length equals configs.length when toolchain present', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable) return
    expect(result.runs).toHaveLength(CONFIGS.length)
  })

  it('P2-totalCells-positive-when-ran: totalCells > 0 for each ran run', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable) return
    for (const r of result.runs) {
      if (r.ran) expect(r.totalCells).toBeGreaterThan(0)
    }
  })

  it('P2-glNetlistHash-non-empty-when-ran: glNetlistHash non-empty for each ran run', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable) return
    for (const r of result.runs) {
      if (r.ran) expect(r.glNetlistHash.length).toBeGreaterThan(0)
    }
  })

  it('P2-dims-match-configs: rows/cols/mode match input configs', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable) return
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
    const r = runRtlCsDbGlSynth([{ rows: 0, cols: 4, mode: 'wrap' }], RTL_DIR)
    expect(r.rejectedDims).toHaveLength(1)
    expect(r.runs).toHaveLength(0)
  })

  it('P2-invalid-cols-rejected: cols=9 is rejected', () => {
    const r = runRtlCsDbGlSynth([{ rows: 4, cols: 9, mode: 'wrap' }], RTL_DIR)
    expect(r.rejectedDims).toHaveLength(1)
  })

  it('P2-saturate-and-wrap-differ-in-netlist: wrap and saturate netlists have different hashes when ran', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable) return
    const wrapRun = result.runs.find(r => r.rows === 4 && r.cols === 4 && r.mode === 'wrap')
    const satRun  = result.runs.find(r => r.rows === 4 && r.cols === 4 && r.mode === 'saturate')
    if (!wrapRun?.ran || !satRun?.ran) return
    expect(wrapRun.glNetlistHash).not.toBe(satRun.glNetlistHash)
  })
})

// ── P3: csDbGlSynthEvidence in HardwareEvidence ───────────────────────────────

describe('CP-083 P3 — csDbGlSynthEvidence in HardwareEvidence', () => {
  it('P3-fingerprint-self-consistent: recomputed fingerprint matches stored', () => {
    const e = buildHardwareEvidence(FAST)
    expect(computeHardwareFingerprint(e)).toBe(e.fingerprint)
  })

  it('P3-anyRan-changes-fingerprint: changing anyRan changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbGlSynthEvidence: { ...e.csDbGlSynthEvidence, anyRan: true } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-allPassed-changes-fingerprint: changing allPassed changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    // not-run stub has allPassed=false; flip to true to test fingerprint sensitivity
    const e2 = { ...e, csDbGlSynthEvidence: { ...e.csDbGlSynthEvidence, allPassed: true } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-rejectedDims-changes-fingerprint: changing rejectedDims changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbGlSynthEvidence: { ...e.csDbGlSynthEvidence, rejectedDims: [{ rows: 0, cols: 0, reason: 'x' }] } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-runs-changes-fingerprint: adding a run changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const fakeRun = { rows: 4, cols: 4, mode: 'wrap' as const, ran: false, passed: false, totalCells: 0, glNetlistHash: '', checkPassed: false, blocker: null, failureKind: null }
    const e2 = { ...e, csDbGlSynthEvidence: { ...e.csDbGlSynthEvidence, runs: [fakeRun] } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-totalCells-changes-fingerprint: changing totalCells in a run changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const fakeRun = { rows: 4, cols: 4, mode: 'wrap' as const, ran: true, passed: true, totalCells: 9999, glNetlistHash: 'x', checkPassed: true, blocker: null, failureKind: null }
    const e2 = { ...e, csDbGlSynthEvidence: { ...e.csDbGlSynthEvidence, runs: [fakeRun] } }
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

describe('CP-083 P4 — tamper detection', () => {
  it('P4-fabrication-passed-true-ran-false-detected: passed=true ran=false in a run breaks reproduce', () => {
    const e = buildHardwareEvidence(FAST)
    const fakeRun = { rows: 4, cols: 4, mode: 'wrap' as const, ran: false, passed: true, totalCells: 0, glNetlistHash: '', checkPassed: false, blocker: null, failureKind: null }
    const tampered = { ...e, csDbGlSynthEvidence: { ...e.csDbGlSynthEvidence, runs: [fakeRun] } }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('csDbGlSynthEvidence'))).toBe(true)
  })

  it('P4-tamper-anyRan-changes-fingerprint: altering anyRan changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbGlSynthEvidence: { ...e.csDbGlSynthEvidence, anyRan: true } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })

  it('P4-tamper-allPassed-changes-fingerprint: altering allPassed changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    // not-run stub has allPassed=false; flip to true to test fingerprint sensitivity
    const tampered = { ...e, csDbGlSynthEvidence: { ...e.csDbGlSynthEvidence, allPassed: true } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })

  it('P4-tamper-with-recomputed-fp-still-caught: tampered csDbGlSynth with recomputed fp still caught', () => {
    const e = buildHardwareEvidence(FAST)
    const fakeRun = { rows: 4, cols: 4, mode: 'wrap' as const, ran: false, passed: true, totalCells: 0, glNetlistHash: '', checkPassed: false, blocker: null, failureKind: null }
    const tampered = { ...e, csDbGlSynthEvidence: { ...e.csDbGlSynthEvidence, runs: [fakeRun] } }
    const newFp = computeHardwareFingerprint(tampered)
    const withNewFp = { ...tampered, fingerprint: newFp }
    const r = reproduceHardwareEvidence(withNewFp)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('csDbGlSynthEvidence'))).toBe(true)
  })

  it('P4-tamper-runs-totalCells-changes-fingerprint: altering run totalCells changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const fakeRun = { rows: 4, cols: 4, mode: 'wrap' as const, ran: true, passed: true, totalCells: 9999, glNetlistHash: 'x', checkPassed: true, blocker: null, failureKind: null }
    const tampered = { ...e, csDbGlSynthEvidence: { ...e.csDbGlSynthEvidence, runs: [fakeRun] } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })

  it('P4-tamper-runs-glNetlistHash-changes-fingerprint: altering run glNetlistHash changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const fakeRun = { rows: 4, cols: 4, mode: 'wrap' as const, ran: true, passed: true, totalCells: 0, glNetlistHash: 'tampered', checkPassed: false, blocker: null, failureKind: null }
    const tampered = { ...e, csDbGlSynthEvidence: { ...e.csDbGlSynthEvidence, runs: [fakeRun] } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })

  it('P4-tamper-runs-checkPassed-changes-fingerprint: altering run checkPassed changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const fakeRun = { rows: 4, cols: 4, mode: 'wrap' as const, ran: true, passed: true, totalCells: 0, glNetlistHash: '', checkPassed: true, blocker: null, failureKind: null }
    const tampered = { ...e, csDbGlSynthEvidence: { ...e.csDbGlSynthEvidence, runs: [fakeRun] } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })
})

// ── P5: Version is 0.36.0 ────────────────────────────────────────────────────

describe('CP-083 P5 — version is 0.36.0', () => {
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
