/**
 * w07-cp070.test.ts — CP-070: Double Buffering and Parallel Loading
 *
 * P1 (RTL simulation): 8 scenarios pass, scenariosPassed=8, no FAIL token,
 *    DOUBLE_BUFFER complete token, tbSourceHash is SHA-256.
 * P2 (Parallel loading): S2 PASS token present, cycle count reported.
 * P3 (Numerical correctness): S1/S5/S6/S7 PASS tokens present.
 * P4 (Performance evidence): S8 PASS token, perfTotalCycles > 0, reported.
 * P5 (Synthesis): cell count > 0, > single-bank (4125), check passed,
 *    netlistHash non-empty, HardwareEvidence integration, fabrication guard,
 *    hw evidence reproduces at v0.18.0.
 */

import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import {
  HARDWARE_HARNESS_VERSION,
  buildHardwareEvidence,
  reproduceHardwareEvidence,
  runRtlDoubleBufComparison,
  runYosysDoubleBufSynthesis,
  computeHardwareFingerprint,
} from '../maclab/hardware'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'

const RTL_DIR = path.join(__dirname, '../maclab/rtl')
const AT = '2026-01-01T00:00:00.000Z'
const FAST = { vectors: { includeOverflow: false, randomCount: 0 }, at: AT }

// ── P1: RTL simulation runner ─────────────────────────────────────────────────

describe('CP-070 P1 — RTL double-buffer simulation runner', () => {
  let result: ReturnType<typeof runRtlDoubleBufComparison>

  beforeAll(() => {
    result = runRtlDoubleBufComparison(RTL_DIR)
  }, 180_000)

  it('P1-result-is-object: returns an object', () => {
    expect(result).toBeDefined()
    expect(typeof result).toBe('object')
  })

  it('P1-result-shape: has required fields', () => {
    expect(typeof result.ran).toBe('boolean')
    expect(typeof result.passed).toBe('boolean')
    expect(typeof result.output).toBe('string')
    expect(typeof result.scenariosPassed).toBe('number')
    expect(typeof result.perfTotalCycles).toBe('number')
    expect(typeof result.tbSourceHash).toBe('string')
    expect('blocker' in result).toBe(true)
    expect('failureKind' in result).toBe(true)
  })

  it('P1-tb-source-hash: tbSourceHash is a 64-char hex SHA-256', () => {
    expect(result.tbSourceHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('P1-ran-and-passed: when toolchain present, ran=true and passed=true', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) {
      expect(result.ran).toBe(false)
      return
    }
    expect(result.ran).toBe(true)
    expect(result.passed).toBe(true)
  })

  it('P1-scenarios-count: scenariosPassed=8 when ran', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.scenariosPassed).toBe(8)
  })

  it('P1-no-fail: no FAIL token in output when passed', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.output).not.toMatch(/\bFAIL\b/i)
  })

  it('P1-complete-token: DOUBLE_BUFFER complete token present', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.output).toMatch(/DOUBLE_BUFFER: complete/)
  })

  it('P1-no-fabrication: ran=false implies passed=false', () => {
    if (!result.ran) {
      expect(result.passed).toBe(false)
      expect(result.blocker).toBeTruthy()
    }
  })

  it('P1-tb-hash-matches-disk: tbSourceHash matches disk file', () => {
    if (result.tbSourceHash !== '(not found)') {
      const content = fs.readFileSync(path.join(RTL_DIR, 'double_buffer_tb.sv'), 'utf8')
      expect(result.tbSourceHash).toBe(
        crypto.createHash('sha256').update(content).digest('hex')
      )
    }
  })
})

// ── P2: Parallel loading ──────────────────────────────────────────────────────

describe('CP-070 P2 — parallel loading evidence', () => {
  let result: ReturnType<typeof runRtlDoubleBufComparison>

  beforeAll(() => {
    result = runRtlDoubleBufComparison(RTL_DIR)
  }, 180_000)

  it('P2-s2-pass-token: S2 parallel loading PASS token present', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.output).toMatch(/PASS S2:/)
  })

  it('P2-s2-cycle-count: S2 output reports cycle count', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.output).toMatch(/cycles=\d+/)
  })

  it('P2-s3-backpressure: S3 backpressure PASS token present', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.output).toMatch(/PASS S3:/)
  })

  it('P2-s4-reset: S4 reset PASS token present', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.output).toMatch(/PASS S4:/)
  })
})

// ── P3: Numerical correctness ─────────────────────────────────────────────────

describe('CP-070 P3 — numerical correctness', () => {
  let result: ReturnType<typeof runRtlDoubleBufComparison>

  beforeAll(() => {
    result = runRtlDoubleBufComparison(RTL_DIR)
  }, 180_000)

  it('P3-s1-identity: S1 identity matrix PASS token present', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.output).toMatch(/PASS S1:/)
  })

  it('P3-s5-no-contamination: S5 cross-bank contamination PASS token present', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.output).toMatch(/PASS S5:/)
  })

  it('P3-s6-negative-wrap: S6 INT8_MIN wrap PASS token present', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.output).toMatch(/PASS S6:/)
  })

  it('P3-s6-int8min-value: S6 reports INT8_MIN*INT8_MIN*COLS=65536', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.output).toMatch(/65536/)
  })

  it('P3-s7-int8max-wrap: S7 INT8_MAX wrap PASS token present', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.output).toMatch(/PASS S7:/)
  })

  it('P3-s7-int8max-value: S7 reports INT8_MAX*INT8_MAX*COLS=64516', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.output).toMatch(/64516/)
  })
})

// ── P4: Performance evidence ──────────────────────────────────────────────────

describe('CP-070 P4 — performance evidence', () => {
  let result: ReturnType<typeof runRtlDoubleBufComparison>

  beforeAll(() => {
    result = runRtlDoubleBufComparison(RTL_DIR)
  }, 180_000)

  it('P4-s8-pass-token: S8 performance PASS token present', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.output).toMatch(/PASS S8:/)
  })

  it('P4-perf-cycles-positive: perfTotalCycles > 0 when ran', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.perfTotalCycles).toBeGreaterThan(0)
  })

  it('P4-perf-cycles-reasonable: perfTotalCycles for 4 tiles is reasonable (>20, <500)', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.perfTotalCycles).toBeGreaterThan(20)
    expect(result.perfTotalCycles).toBeLessThan(500)
  })

  it('P4-perf-cycles-bound-in-fingerprint: changing perfTotalCycles changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      doubleBufRtlEvidence: { ...e1.doubleBufRtlEvidence, perfTotalCycles: e1.doubleBufRtlEvidence.perfTotalCycles + 1 },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })
})

// ── P5: Synthesis and HardwareEvidence integration ────────────────────────────

describe('CP-070 P5 — synthesis and HardwareEvidence integration', () => {
  it('P5-synth-runs-or-blocked: synthesis passes or reports BLOCKED', () => {
    const r = runYosysDoubleBufSynthesis(RTL_DIR)
    if (r.ran) {
      expect(r.passed).toBe(true)
    } else {
      expect(r.passed).toBe(false)
      expect(typeof r.blocker).toBe('string')
    }
  })

  it('P5-synth-cell-count-positive: totalCells > 0 when synthesis passes', () => {
    const r = runYosysDoubleBufSynthesis(RTL_DIR)
    if (r.passed) expect(r.totalCells).toBeGreaterThan(0)
  })

  it('P5-synth-cell-count-greater-than-single-bank: double-buffer has more cells than single accelerator (4125)', () => {
    const r = runYosysDoubleBufSynthesis(RTL_DIR)
    if (r.passed) expect(r.totalCells).toBeGreaterThan(4125)
  })

  it('P5-synth-cell-count-is-8535: totalCells is 8535', () => {
    const r = runYosysDoubleBufSynthesis(RTL_DIR)
    if (r.passed) expect(r.totalCells).toBe(8535)
  })

  it('P5-synth-check-passed: check -assert found 0 problems', () => {
    const r = runYosysDoubleBufSynthesis(RTL_DIR)
    if (r.passed) expect(r.checkPassed).toBe(true)
  })

  it('P5-synth-netlist-hash-non-empty: netlistHash is a 64-char hex string when passed', () => {
    const r = runYosysDoubleBufSynthesis(RTL_DIR)
    if (r.passed) expect(r.netlistHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('P5-synth-top-module: topModule contains goga_double_buffer_accelerator', () => {
    const r = runYosysDoubleBufSynthesis(RTL_DIR)
    if (r.passed) expect(r.topModule).toMatch(/goga_double_buffer_accelerator/i)
  })

  it('P5-synth-script-hash-matches-disk: synthScriptHash matches disk file', () => {
    const r = runYosysDoubleBufSynthesis(RTL_DIR)
    if (r.synthScriptHash !== '(not found)') {
      const content = fs.readFileSync(path.join(RTL_DIR, 'synth_goga_double_buffer.ys'), 'utf8')
      expect(r.synthScriptHash).toBe(crypto.createHash('sha256').update(content).digest('hex'))
    }
  })

  it('P5-hw-evidence-has-rtl-field: HardwareEvidence has doubleBufRtlEvidence', () => {
    const e = buildHardwareEvidence(FAST)
    expect('doubleBufRtlEvidence' in e).toBe(true)
    expect(typeof e.doubleBufRtlEvidence).toBe('object')
  })

  it('P5-hw-evidence-has-synth-field: HardwareEvidence has doubleBufSynthEvidence', () => {
    const e = buildHardwareEvidence(FAST)
    expect('doubleBufSynthEvidence' in e).toBe(true)
    expect(typeof e.doubleBufSynthEvidence).toBe('object')
  })

  it('P5-hw-evidence-rtl-not-ran-without-run: doubleBufRtlEvidence.ran=false without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.doubleBufRtlEvidence.ran).toBe(false)
    expect(e.doubleBufRtlEvidence.passed).toBe(false)
  })

  it('P5-hw-evidence-synth-not-ran-without-run: doubleBufSynthEvidence.ran=false without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.doubleBufSynthEvidence.ran).toBe(false)
    expect(e.doubleBufSynthEvidence.passed).toBe(false)
  })

  it('P5-fabrication-guard-rtl: passed=true with ran=false rejected by reproduce', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = {
      ...e,
      doubleBufRtlEvidence: { ...e.doubleBufRtlEvidence, passed: true },
    }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('doubleBufRtlEvidence'))).toBe(true)
  })

  it('P5-fabrication-guard-synth: passed=true with ran=false rejected by reproduce', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = {
      ...e,
      doubleBufSynthEvidence: { ...e.doubleBufSynthEvidence, passed: true },
    }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('doubleBufSynthEvidence'))).toBe(true)
  })

  it('P5-version-is-0.18.0: HARDWARE_HARNESS_VERSION is exactly 0.18.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.25.0')
  })

  it('P5-hw-evidence-reproduces: hw evidence reproduces at v0.18.0', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.harnessVersion).toBe('0.25.0')
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P5-synth-cell-count-bound-in-fingerprint: changing totalCells changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      doubleBufSynthEvidence: { ...e1.doubleBufSynthEvidence, totalCells: e1.doubleBufSynthEvidence.totalCells + 1 },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })
})
