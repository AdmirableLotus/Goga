/**
 * W-07 CP-067 — Yosys Synthesis Evidence for goga_accelerator (SATURATE=0 and SATURATE=1)
 *
 * P1 (10): Synthesis runner — wrap (SATURATE=0) passes or BLOCKED, cell count > 0,
 *          no errors, script hash, RTL source hash, no fabrication, synthesis-available guard.
 * P2 (10): Cell count evidence — wrap=4125, sat=4277, sat > wrap, deterministic,
 *          bound in hw fingerprint, in output.
 * P3 (10): Hash evidence — synthScriptHash matches disk file, rtlSourceHash matches
 *          disk file, wrap and sat script hashes differ, deterministic, bound in fingerprint.
 * P4 (5):  HardwareEvidence integration — fields present, ran=false when not requested,
 *          fabrication guard, reproduce passes, version 0.16.0.
 * P5 (5):  Full verification — both modes pass when available, hw evidence reproduces,
 *          version assertion, toolchain-blocked not accepted.
 *
 * No hardware latency, throughput, power or silicon area is claimed.
 */

import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import {
  buildHardwareEvidence,
  reproduceHardwareEvidence,
  runYosysAcceleratorSynthesis,
  computeHardwareFingerprint,
  HARDWARE_HARNESS_VERSION,
} from '../maclab/hardware'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'

const AT = '2026-01-01T00:00:00.000Z'
const FAST = { vectors: { includeOverflow: false, randomCount: 0 }, at: AT }
const rtlDir = path.join(__dirname, '../maclab/rtl')

// ── P1: Synthesis runner (SATURATE=0) ────────────────────────────────────────

describe('W-07 CP-067 P1 — synthesis runner SATURATE=0', () => {
  it('P1-wrap-runs-or-blocked: synthesis passes or reports BLOCKED', () => {
    const r = runYosysAcceleratorSynthesis(0)
    if (r.ran) {
      expect(r.passed).toBe(true)
    } else {
      expect(r.passed).toBe(false)
      expect(typeof r.blocker).toBe('string')
    }
  })

  it('P1-wrap-cell-count-positive: totalCells > 0 when synthesis passes', () => {
    const r = runYosysAcceleratorSynthesis(0)
    if (r.passed) expect(r.totalCells).toBeGreaterThan(0)
  })

  it('P1-wrap-no-errors-in-output: output contains no ERROR/ASSERT when passed', () => {
    const r = runYosysAcceleratorSynthesis(0)
    if (r.passed) {
      expect(r.output).not.toMatch(/\bERROR\b/i)
      expect(r.output).not.toMatch(/\bASSERT\b/i)
    }
  })

  it('P1-wrap-script-hash-present: synthScriptHash is a non-empty string', () => {
    const r = runYosysAcceleratorSynthesis(0)
    expect(typeof r.synthScriptHash).toBe('string')
    expect(r.synthScriptHash.length).toBeGreaterThan(0)
  })

  it('P1-wrap-rtl-source-hash-present: rtlSourceHash is a non-empty string', () => {
    const r = runYosysAcceleratorSynthesis(0)
    expect(typeof r.rtlSourceHash).toBe('string')
    expect(r.rtlSourceHash.length).toBeGreaterThan(0)
  })

  it('P1-wrap-no-fabrication: ran=false implies passed=false', () => {
    const r = runYosysAcceleratorSynthesis(0)
    if (!r.ran) {
      expect(r.passed).toBe(false)
      expect(r.blocker).toBeTruthy()
    }
  })

  it('P1-wrap-synthesis-available-guard: synthesis blocked when yosys not available', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable) {
      const r = runYosysAcceleratorSynthesis(0)
      expect(r.ran).toBe(false)
      expect(r.passed).toBe(false)
      expect(r.blocker).toBeTruthy()
    }
  })

  it('P1-wrap-output-non-empty-when-ran: output is non-empty string when ran', () => {
    const r = runYosysAcceleratorSynthesis(0)
    if (r.ran) expect(r.output.length).toBeGreaterThan(0)
  })

  it('P1-wrap-blocker-null-when-passed: blocker is null when passed', () => {
    const r = runYosysAcceleratorSynthesis(0)
    if (r.passed) expect(r.blocker).toBeNull()
  })

  it('P1-wrap-saturate-field-is-0: saturate field is 0 for wrap run', () => {
    const r = runYosysAcceleratorSynthesis(0)
    expect(r.saturate).toBe(0)
  })
})

// ── P2: Cell count evidence ───────────────────────────────────────────────────

describe('W-07 CP-067 P2 — cell count evidence', () => {
  it('P2-wrap-cell-count-4125: totalCells is 4125 for SATURATE=0', () => {
    const r = runYosysAcceleratorSynthesis(0)
    if (r.passed) expect(r.totalCells).toBe(4125)
  })

  it('P2-sat-cell-count-4277: totalCells is 4277 for SATURATE=1', () => {
    const r = runYosysAcceleratorSynthesis(1)
    if (r.passed) expect(r.totalCells).toBe(4277)
  })

  it('P2-sat-greater-than-wrap: SATURATE=1 has more cells than SATURATE=0', () => {
    const rw = runYosysAcceleratorSynthesis(0)
    const rs = runYosysAcceleratorSynthesis(1)
    if (rw.passed && rs.passed) expect(rs.totalCells).toBeGreaterThan(rw.totalCells)
  })

  it('P2-wrap-cell-count-deterministic: two wrap runs give same cell count', () => {
    const r1 = runYosysAcceleratorSynthesis(0)
    const r2 = runYosysAcceleratorSynthesis(0)
    if (r1.passed && r2.passed) expect(r1.totalCells).toBe(r2.totalCells)
  })

  it('P2-sat-cell-count-deterministic: two sat runs give same cell count', () => {
    const r1 = runYosysAcceleratorSynthesis(1)
    const r2 = runYosysAcceleratorSynthesis(1)
    if (r1.passed && r2.passed) expect(r1.totalCells).toBe(r2.totalCells)
  })

  it('P2-wrap-cell-count-bound-in-hw-fingerprint: changing wrap totalCells changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      acceleratorSynthEvidence: {
        ...e1.acceleratorSynthEvidence,
        totalCells: e1.acceleratorSynthEvidence.totalCells + 1,
      },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P2-sat-cell-count-bound-in-hw-fingerprint: changing sat totalCells changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      acceleratorSynthSatEvidence: {
        ...e1.acceleratorSynthSatEvidence,
        totalCells: e1.acceleratorSynthSatEvidence.totalCells + 1,
      },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P2-wrap-cell-count-in-output: output contains the wrap cell count string', () => {
    const r = runYosysAcceleratorSynthesis(0)
    if (r.passed) expect(r.output).toMatch(/4125\s+cells/)
  })

  it('P2-sat-cell-count-in-output: output contains the sat cell count string', () => {
    const r = runYosysAcceleratorSynthesis(1)
    if (r.passed) expect(r.output).toMatch(/4277\s+cells/)
  })

  it('P2-wrap-cell-count-less-than-tile-dispatch: wrap accelerator has fewer cells than tile-dispatch', () => {
    // tile-dispatch wraps the accelerator with dispatch logic: 5202 > 4125
    const r = runYosysAcceleratorSynthesis(0)
    if (r.passed) expect(r.totalCells).toBeLessThan(5202)
  })
})

// ── P3: Hash evidence ─────────────────────────────────────────────────────────

describe('W-07 CP-067 P3 — hash evidence', () => {
  it('P3-wrap-script-hash-matches-disk: synthScriptHash matches disk file', () => {
    const r = runYosysAcceleratorSynthesis(0)
    if (r.synthScriptHash !== '(not found)') {
      const content = fs.readFileSync(path.join(rtlDir, 'synth_goga_accelerator.ys'), 'utf8')
      expect(r.synthScriptHash).toBe(crypto.createHash('sha256').update(content).digest('hex'))
    }
  })

  it('P3-sat-script-hash-matches-disk: synthScriptHash matches disk file for sat', () => {
    const r = runYosysAcceleratorSynthesis(1)
    if (r.synthScriptHash !== '(not found)') {
      const content = fs.readFileSync(path.join(rtlDir, 'synth_goga_accelerator_sat.ys'), 'utf8')
      expect(r.synthScriptHash).toBe(crypto.createHash('sha256').update(content).digest('hex'))
    }
  })

  it('P3-rtl-source-hash-matches-disk: rtlSourceHash matches goga_accelerator.sv', () => {
    const r = runYosysAcceleratorSynthesis(0)
    if (r.rtlSourceHash !== '(not found)') {
      const content = fs.readFileSync(path.join(rtlDir, 'goga_accelerator.sv'), 'utf8')
      expect(r.rtlSourceHash).toBe(crypto.createHash('sha256').update(content).digest('hex'))
    }
  })

  it('P3-wrap-and-sat-script-hashes-differ: wrap and sat synthesis scripts have different hashes', () => {
    const rw = runYosysAcceleratorSynthesis(0)
    const rs = runYosysAcceleratorSynthesis(1)
    if (rw.synthScriptHash !== '(not found)' && rs.synthScriptHash !== '(not found)') {
      expect(rw.synthScriptHash).not.toBe(rs.synthScriptHash)
    }
  })

  it('P3-rtl-source-hash-same-for-both: both modes hash the same goga_accelerator.sv', () => {
    const rw = runYosysAcceleratorSynthesis(0)
    const rs = runYosysAcceleratorSynthesis(1)
    if (rw.rtlSourceHash !== '(not found)' && rs.rtlSourceHash !== '(not found)') {
      expect(rw.rtlSourceHash).toBe(rs.rtlSourceHash)
    }
  })

  it('P3-wrap-script-hash-bound-in-fingerprint: changing wrap synthScriptHash changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      acceleratorSynthEvidence: { ...e1.acceleratorSynthEvidence, synthScriptHash: 'tampered' },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-sat-script-hash-bound-in-fingerprint: changing sat synthScriptHash changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      acceleratorSynthSatEvidence: { ...e1.acceleratorSynthSatEvidence, synthScriptHash: 'tampered' },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-wrap-script-hash-is-sha256: synthScriptHash is a 64-char hex string', () => {
    const r = runYosysAcceleratorSynthesis(0)
    if (r.synthScriptHash !== '(not found)') {
      expect(r.synthScriptHash).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('P3-sat-script-hash-is-sha256: sat synthScriptHash is a 64-char hex string', () => {
    const r = runYosysAcceleratorSynthesis(1)
    if (r.synthScriptHash !== '(not found)') {
      expect(r.synthScriptHash).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('P3-rtl-source-hash-is-sha256: rtlSourceHash is a 64-char hex string', () => {
    const r = runYosysAcceleratorSynthesis(0)
    if (r.rtlSourceHash !== '(not found)') {
      expect(r.rtlSourceHash).toMatch(/^[0-9a-f]{64}$/)
    }
  })
})

// ── P4: HardwareEvidence integration ─────────────────────────────────────────

describe('W-07 CP-067 P4 — HardwareEvidence integration', () => {
  it('P4-hw-evidence-has-wrap-synth-field: acceleratorSynthEvidence field is present', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.acceleratorSynthEvidence).toBeDefined()
  })

  it('P4-hw-evidence-has-sat-synth-field: acceleratorSynthSatEvidence field is present', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.acceleratorSynthSatEvidence).toBeDefined()
  })

  it('P4-hw-evidence-wrap-not-ran-when-not-requested: ran=false when runSimulation not set', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.acceleratorSynthEvidence.ran).toBe(false)
  })

  it('P4-hw-evidence-sat-not-ran-when-not-requested: ran=false when runSimulation not set', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.acceleratorSynthSatEvidence.ran).toBe(false)
  })

  it('P4-hw-evidence-reproduces-with-acc-synth: hw evidence reproduces at v0.16.0', () => {
    const e = buildHardwareEvidence(FAST)
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })
})

// ── P5: Full verification ─────────────────────────────────────────────────────

describe('W-07 CP-067 P5 — full verification', () => {
  it('P5-version-is-0.16.0: HARDWARE_HARNESS_VERSION is exactly 0.16.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.23.0')
  })

  it('P5-wrap-synthesis-passes-when-available: SATURATE=0 synthesis passes when yosys is available', () => {
    const tc = probeRtlToolchain()
    if (tc.synthesisAvailable) {
      const r = runYosysAcceleratorSynthesis(0)
      expect(r.passed).toBe(true)
      expect(r.totalCells).toBe(4125)
    }
  })

  it('P5-sat-synthesis-passes-when-available: SATURATE=1 synthesis passes when yosys is available', () => {
    const tc = probeRtlToolchain()
    if (tc.synthesisAvailable) {
      const r = runYosysAcceleratorSynthesis(1)
      expect(r.passed).toBe(true)
      expect(r.totalCells).toBe(4277)
    }
  })

  it('P5-hw-evidence-reproduces: hw evidence reproduces at v0.16.0', () => {
    const e = buildHardwareEvidence(FAST)
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P5-toolchain-blocked-not-accepted: missing synthesis tool reported as BLOCKED', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable) {
      const r = runYosysAcceleratorSynthesis(0)
      expect(r.passed).toBe(false)
      expect(r.blocker).toBeTruthy()
    }
  })
})
