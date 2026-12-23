/**
 * w07-cp080.test.ts — CP-080: CsDb Yosys synthesis evidence
 *
 * P1 — csDbSynthEvidence structure: field presence, stub values without runSimulation.
 * P2 — Yosys synthesis execution (toolchain-gated): synthesis passes when Yosys present.
 * P3 — csDbSynthEvidence wired into HardwareEvidence: fingerprint binding.
 * P4 — Tamper detection: altering csDbSynthEvidence breaks reproduce.
 * P5 — Version is 0.32.0.
 */

import {
  HARDWARE_HARNESS_VERSION,
  buildHardwareEvidence,
  reproduceHardwareEvidence,
  computeHardwareFingerprint,
  runYosysDoubleBufSynthesis,
} from '../maclab/hardware'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'
import path from 'path'

const RTL_DIR = path.join(__dirname, '../maclab/rtl')
const AT = '2026-01-01T00:00:00.000Z'
const FAST = { vectors: { includeOverflow: false, randomCount: 0 }, at: AT }

// ── P1: csDbSynthEvidence structure ──────────────────────────────────────────

describe('CP-080 P1 — csDbSynthEvidence structure', () => {
  it('P1-field-present: HardwareEvidence has csDbSynthEvidence field', () => {
    const e = buildHardwareEvidence(FAST)
    expect('csDbSynthEvidence' in e).toBe(true)
    expect(typeof e.csDbSynthEvidence).toBe('object')
  })

  it('P1-not-ran-without-runSimulation: ran=false without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbSynthEvidence.ran).toBe(false)
    expect(e.csDbSynthEvidence.passed).toBe(false)
  })

  it('P1-no-fabrication: passed=false when ran=false', () => {
    const e = buildHardwareEvidence(FAST)
    if (!e.csDbSynthEvidence.ran) expect(e.csDbSynthEvidence.passed).toBe(false)
  })

  it('P1-synthScriptHash-present: synthScriptHash is a non-empty string', () => {
    const e = buildHardwareEvidence(FAST)
    expect(typeof e.csDbSynthEvidence.synthScriptHash).toBe('string')
    expect(e.csDbSynthEvidence.synthScriptHash.length).toBeGreaterThan(0)
  })

  it('P1-rtlSourceHash-present: rtlSourceHash is a non-empty string', () => {
    const e = buildHardwareEvidence(FAST)
    expect(typeof e.csDbSynthEvidence.rtlSourceHash).toBe('string')
    expect(e.csDbSynthEvidence.rtlSourceHash.length).toBeGreaterThan(0)
  })

  it('P1-dependencyHashes-present: dependencyHashes is an object', () => {
    const e = buildHardwareEvidence(FAST)
    expect(typeof e.csDbSynthEvidence.dependencyHashes).toBe('object')
    expect(Object.keys(e.csDbSynthEvidence.dependencyHashes).length).toBeGreaterThan(0)
  })

  it('P1-totalCells-zero-without-runSimulation: totalCells=0 without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbSynthEvidence.totalCells).toBe(0)
  })

  it('P1-netlistHash-empty-without-runSimulation: netlistHash is empty string without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbSynthEvidence.netlistHash).toBe('')
  })

  it('P1-exitCode-minus-one-without-runSimulation: exitCode=-1 without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbSynthEvidence.exitCode).toBe(-1)
  })

  it('P1-checkPassed-false-without-runSimulation: checkPassed=false without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbSynthEvidence.checkPassed).toBe(false)
  })

  it('P1-topModule-empty-without-runSimulation: topModule is empty string without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbSynthEvidence.topModule).toBe('')
  })

  it('P1-blocker-set-without-runSimulation: blocker is non-null without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbSynthEvidence.blocker).not.toBeNull()
  })
})

// ── P2: Yosys synthesis execution (toolchain-gated) ──────────────────────────

describe('CP-080 P2 — Yosys synthesis execution (toolchain-gated)', () => {
  let result: ReturnType<typeof runYosysDoubleBufSynthesis>

  beforeAll(() => {
    result = runYosysDoubleBufSynthesis(RTL_DIR)
  }, 300_000)

  it('P2-result-defined: result is defined', () => {
    expect(result).toBeDefined()
  })

  it('P2-no-fabrication: ran=false implies passed=false', () => {
    if (!result.ran) expect(result.passed).toBe(false)
  })

  it('P2-passed-when-yosys-present: passed=true when Yosys available', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable) return
    expect(result.ran).toBe(true)
    expect(result.passed).toBe(true)
  })

  it('P2-totalCells-positive-when-ran: totalCells > 0 when synthesis ran', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable) return
    expect(result.totalCells).toBeGreaterThan(0)
  })

  it('P2-netlistHash-non-empty-when-ran: netlistHash is non-empty when synthesis ran', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable) return
    expect(result.netlistHash.length).toBeGreaterThan(0)
  })

  it('P2-checkPassed-when-ran: checkPassed=true when synthesis ran', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable) return
    expect(result.checkPassed).toBe(true)
  })

  it('P2-topModule-non-empty-when-ran: topModule is non-empty when synthesis ran', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable) return
    expect(result.topModule.length).toBeGreaterThan(0)
  })

  it('P2-yosysVersion-non-empty-when-ran: yosysVersion is non-empty when synthesis ran', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable) return
    expect(result.yosysVersion.length).toBeGreaterThan(0)
  })

  it('P2-exitCode-zero-when-ran: exitCode=0 when synthesis ran', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable) return
    expect(result.exitCode).toBe(0)
  })

  it('P2-synthScriptHash-non-empty: synthScriptHash is non-empty', () => {
    expect(result.synthScriptHash.length).toBeGreaterThan(0)
  })

  it('P2-rtlSourceHash-non-empty: rtlSourceHash is non-empty', () => {
    expect(result.rtlSourceHash.length).toBeGreaterThan(0)
  })

  it('P2-dependencyHashes-non-empty: dependencyHashes has entries', () => {
    expect(Object.keys(result.dependencyHashes).length).toBeGreaterThan(0)
  })
})

// ── P3: csDbSynthEvidence in HardwareEvidence ─────────────────────────────────

describe('CP-080 P3 — csDbSynthEvidence in HardwareEvidence', () => {
  it('P3-fingerprint-self-consistent: recomputed fingerprint matches stored', () => {
    const e = buildHardwareEvidence(FAST)
    expect(computeHardwareFingerprint(e)).toBe(e.fingerprint)
  })

  it('P3-ran-changes-fingerprint: changing ran changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbSynthEvidence: { ...e.csDbSynthEvidence, ran: true } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-passed-changes-fingerprint: changing passed changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbSynthEvidence: { ...e.csDbSynthEvidence, passed: true } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-totalCells-changes-fingerprint: changing totalCells changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbSynthEvidence: { ...e.csDbSynthEvidence, totalCells: 9999 } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-synthScriptHash-changes-fingerprint: changing synthScriptHash changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbSynthEvidence: { ...e.csDbSynthEvidence, synthScriptHash: 'tampered' } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-rtlSourceHash-changes-fingerprint: changing rtlSourceHash changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbSynthEvidence: { ...e.csDbSynthEvidence, rtlSourceHash: 'tampered' } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-netlistHash-changes-fingerprint: changing netlistHash changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbSynthEvidence: { ...e.csDbSynthEvidence, netlistHash: 'tampered' } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-checkPassed-changes-fingerprint: changing checkPassed changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbSynthEvidence: { ...e.csDbSynthEvidence, checkPassed: true } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-topModule-changes-fingerprint: changing topModule changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbSynthEvidence: { ...e.csDbSynthEvidence, topModule: 'tampered' } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-dependencyHashes-changes-fingerprint: changing dependencyHashes changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbSynthEvidence: { ...e.csDbSynthEvidence, dependencyHashes: { 'goga_mac.sv': 'tampered' } } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-hw-evidence-reproduces: reproduceHardwareEvidence passes at v0.32.0', () => {
    const e = buildHardwareEvidence(FAST)
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })
})

// ── P4: Tamper detection ──────────────────────────────────────────────────────

describe('CP-080 P4 — tamper detection', () => {
  it('P4-fabrication-passed-true-ran-false-detected: passed=true ran=false breaks reproduce', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbSynthEvidence: { ...e.csDbSynthEvidence, passed: true } }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('csDbSynthEvidence'))).toBe(true)
  })

  it('P4-tamper-totalCells-changes-fingerprint: altering totalCells changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbSynthEvidence: { ...e.csDbSynthEvidence, totalCells: 9999 } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })

  it('P4-tamper-netlistHash-changes-fingerprint: altering netlistHash changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbSynthEvidence: { ...e.csDbSynthEvidence, netlistHash: 'tampered' } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })

  it('P4-tamper-checkPassed-changes-fingerprint: altering checkPassed changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbSynthEvidence: { ...e.csDbSynthEvidence, checkPassed: true } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })

  it('P4-tamper-with-recomputed-fp-still-caught: tampered csDbSynth with recomputed fp still caught', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbSynthEvidence: { ...e.csDbSynthEvidence, passed: true } }
    const newFp = computeHardwareFingerprint(tampered)
    const withNewFp = { ...tampered, fingerprint: newFp }
    const r = reproduceHardwareEvidence(withNewFp)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('csDbSynthEvidence'))).toBe(true)
  })

  it('P4-tamper-topModule-changes-fingerprint: altering topModule changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbSynthEvidence: { ...e.csDbSynthEvidence, topModule: 'injected' } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })

  it('P4-tamper-synthScriptHash-changes-fingerprint: altering synthScriptHash changes fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = { ...e, csDbSynthEvidence: { ...e.csDbSynthEvidence, synthScriptHash: 'injected' } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })
})

// ── P5: Version is 0.32.0 ────────────────────────────────────────────────────

describe('CP-080 P5 — version is 0.32.0', () => {
  it('P5-version-is-0.32.0: HARDWARE_HARNESS_VERSION is exactly 0.32.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.32.0')
  })

  it('P5-hw-evidence-version: buildHardwareEvidence harnessVersion is 0.32.0', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.harnessVersion).toBe('0.32.0')
  })

  it('P5-fingerprint-self-consistent: recomputed fingerprint matches stored', () => {
    const e = buildHardwareEvidence(FAST)
    expect(computeHardwareFingerprint(e)).toBe(e.fingerprint)
  })

  it('P5-hw-evidence-reproduces: reproduce passes at v0.32.0', () => {
    const e = buildHardwareEvidence(FAST)
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })
})
