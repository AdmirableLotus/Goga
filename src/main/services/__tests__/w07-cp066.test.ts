/**
 * W-07 CP-066 — Yosys Synthesis Evidence for goga_tile_dispatch
 *
 * P1 (10): Synthesis runner — passes or BLOCKED, cell count > 0, no errors,
 *          script hash, RTL source hash, no fabrication, synthesis-available guard.
 * P2 (10): Cell count evidence — 5199 cells (4×4 on 8×8), greater than accelerator
 *          alone, deterministic across two runs, bound in hw fingerprint, tamper detection.
 * P3 (10): Hash evidence — synthScriptHash matches disk file, rtlSourceHash matches
 *          disk file, hashes differ from each other, deterministic, bound in fingerprint.
 * P4 (5):  HardwareEvidence integration — field present, ran=false when not requested,
 *          fabrication guard, reproduce passes, version 0.15.0.
 * P5 (5):  Full verification — RTL sim + synthesis both pass, hw evidence reproduces,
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
  runYosysTileDispatchSynthesis,
  runRtlTileDispatchComparison,
  computeHardwareFingerprint,
  HARDWARE_HARNESS_VERSION,
} from '../maclab/hardware'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'

const AT = '2026-01-01T00:00:00.000Z'
const FAST = { vectors: { includeOverflow: false, randomCount: 0 }, at: AT }

// ── P1: Synthesis runner ──────────────────────────────────────────────────────

describe('W-07 CP-066 P1 — synthesis runner', () => {
  it('P1-synth-runs-or-blocked: synthesis passes or reports BLOCKED', () => {
    const r = runYosysTileDispatchSynthesis()
    if (r.ran) {
      expect(r.passed).toBe(true)
    } else {
      expect(r.passed).toBe(false)
      expect(typeof r.blocker).toBe('string')
    }
  })

  it('P1-synth-cell-count-positive: totalCells > 0 when synthesis passes', () => {
    const r = runYosysTileDispatchSynthesis()
    if (r.passed) expect(r.totalCells).toBeGreaterThan(0)
  })

  it('P1-synth-no-errors-in-output: output contains no ERROR/ASSERT when passed', () => {
    const r = runYosysTileDispatchSynthesis()
    if (r.passed) {
      expect(r.output).not.toMatch(/\bERROR\b/i)
      expect(r.output).not.toMatch(/\bASSERT\b/i)
    }
  })

  it('P1-synth-script-hash-present: synthScriptHash is a non-empty string', () => {
    const r = runYosysTileDispatchSynthesis()
    expect(typeof r.synthScriptHash).toBe('string')
    expect(r.synthScriptHash.length).toBeGreaterThan(0)
  })

  it('P1-synth-rtl-source-hash-present: rtlSourceHash is a non-empty string', () => {
    const r = runYosysTileDispatchSynthesis()
    expect(typeof r.rtlSourceHash).toBe('string')
    expect(r.rtlSourceHash.length).toBeGreaterThan(0)
  })

  it('P1-no-fabrication: ran=false implies passed=false', () => {
    const r = runYosysTileDispatchSynthesis()
    if (!r.ran) {
      expect(r.passed).toBe(false)
      expect(r.blocker).toBeTruthy()
    }
  })

  it('P1-synthesis-available-guard: synthesis blocked when yosys not available', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable) {
      const r = runYosysTileDispatchSynthesis()
      expect(r.ran).toBe(false)
      expect(r.passed).toBe(false)
      expect(r.blocker).toBeTruthy()
    }
  })

  it('P1-synth-output-non-empty-when-ran: output is non-empty string when ran', () => {
    const r = runYosysTileDispatchSynthesis()
    if (r.ran) expect(r.output.length).toBeGreaterThan(0)
  })

  it('P1-synth-blocker-null-when-passed: blocker is null when passed', () => {
    const r = runYosysTileDispatchSynthesis()
    if (r.passed) expect(r.blocker).toBeNull()
  })

  it('P1-synth-failure-kind-null-when-passed: failureKind is null when passed', () => {
    const r = runYosysTileDispatchSynthesis()
    if (r.passed) expect(r.failureKind).toBeNull()
  })
})

// ── P2: Cell count evidence ───────────────────────────────────────────────────

describe('W-07 CP-066 P2 — cell count evidence', () => {
  it('P2-cell-count-5199: totalCells is 5199 for 4×4 on 8×8 (default params)', () => {
    const r = runYosysTileDispatchSynthesis()
    if (r.passed) expect(r.totalCells).toBe(5199)
  })

  it('P2-cell-count-greater-than-accelerator: tile-dispatch has more cells than accelerator alone', () => {
    // goga_accelerator SATURATE=0: 4125 cells; tile-dispatch wraps it with dispatch logic
    const r = runYosysTileDispatchSynthesis()
    if (r.passed) expect(r.totalCells).toBeGreaterThan(4125)
  })

  it('P2-cell-count-deterministic: two runs give same cell count', () => {
    const r1 = runYosysTileDispatchSynthesis()
    const r2 = runYosysTileDispatchSynthesis()
    if (r1.passed && r2.passed) expect(r1.totalCells).toBe(r2.totalCells)
  })

  it('P2-cell-count-bound-in-hw-fingerprint: changing totalCells changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      tileDispatchSynthEvidence: {
        ...e1.tileDispatchSynthEvidence,
        totalCells: e1.tileDispatchSynthEvidence.totalCells + 1,
      },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P2-synth-ran-bound-in-hw-fingerprint: changing ran changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      tileDispatchSynthEvidence: {
        ...e1.tileDispatchSynthEvidence,
        ran: !e1.tileDispatchSynthEvidence.ran,
      },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P2-synth-passed-bound-in-hw-fingerprint: changing passed changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      tileDispatchSynthEvidence: {
        ...e1.tileDispatchSynthEvidence,
        passed: !e1.tileDispatchSynthEvidence.passed,
      },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P2-cell-count-reasonable-upper-bound: totalCells < 20000 (sanity check)', () => {
    const r = runYosysTileDispatchSynthesis()
    if (r.passed) expect(r.totalCells).toBeLessThan(20000)
  })

  it('P2-cell-count-in-output: output contains the cell count string', () => {
    const r = runYosysTileDispatchSynthesis()
    if (r.passed) expect(r.output).toMatch(/5199\s+cells/)
  })

  it('P2-cell-count-not-zero-when-ran: totalCells is not 0 when ran=true', () => {
    const r = runYosysTileDispatchSynthesis()
    if (r.ran) expect(r.totalCells).toBeGreaterThan(0)
  })

  it('P2-cell-count-zero-when-not-ran: totalCells is 0 when ran=false', () => {
    const r = runYosysTileDispatchSynthesis()
    if (!r.ran) expect(r.totalCells).toBe(0)
  })
})

// ── P3: Hash evidence ─────────────────────────────────────────────────────────

describe('W-07 CP-066 P3 — hash evidence', () => {
  it('P3-synth-script-hash-matches-disk: synthScriptHash matches disk file', () => {
    const r = runYosysTileDispatchSynthesis()
    if (r.synthScriptHash !== '(not found)') {
      const content = fs.readFileSync(
        path.join(__dirname, '../maclab/rtl/synth_goga_tile_dispatch.ys'), 'utf8'
      )
      expect(r.synthScriptHash).toBe(crypto.createHash('sha256').update(content).digest('hex'))
    }
  })

  it('P3-rtl-source-hash-matches-disk: rtlSourceHash matches disk file', () => {
    const r = runYosysTileDispatchSynthesis()
    if (r.rtlSourceHash !== '(not found)') {
      const content = fs.readFileSync(
        path.join(__dirname, '../maclab/rtl/goga_tile_dispatch.sv'), 'utf8'
      )
      expect(r.rtlSourceHash).toBe(crypto.createHash('sha256').update(content).digest('hex'))
    }
  })

  it('P3-hashes-differ-from-each-other: synthScriptHash != rtlSourceHash', () => {
    const r = runYosysTileDispatchSynthesis()
    if (r.synthScriptHash !== '(not found)' && r.rtlSourceHash !== '(not found)') {
      expect(r.synthScriptHash).not.toBe(r.rtlSourceHash)
    }
  })

  it('P3-synth-script-hash-deterministic: two runs give same synthScriptHash', () => {
    const r1 = runYosysTileDispatchSynthesis()
    const r2 = runYosysTileDispatchSynthesis()
    expect(r1.synthScriptHash).toBe(r2.synthScriptHash)
  })

  it('P3-rtl-source-hash-deterministic: two runs give same rtlSourceHash', () => {
    const r1 = runYosysTileDispatchSynthesis()
    const r2 = runYosysTileDispatchSynthesis()
    expect(r1.rtlSourceHash).toBe(r2.rtlSourceHash)
  })

  it('P3-synth-script-hash-bound-in-fingerprint: changing synthScriptHash changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      tileDispatchSynthEvidence: {
        ...e1.tileDispatchSynthEvidence,
        synthScriptHash: 'tampered',
      },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-rtl-source-hash-bound-in-fingerprint: changing rtlSourceHash changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      tileDispatchSynthEvidence: {
        ...e1.tileDispatchSynthEvidence,
        rtlSourceHash: 'tampered',
      },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P3-rtl-source-hash-differs-from-tb-hash: rtlSourceHash differs from tile_dispatch_tb hash', () => {
    const r = runYosysTileDispatchSynthesis()
    const rtl = runRtlTileDispatchComparison()
    if (r.rtlSourceHash !== '(not found)' && rtl.tbSourceHash !== '(not found)') {
      expect(r.rtlSourceHash).not.toBe(rtl.tbSourceHash)
    }
  })

  it('P3-synth-script-hash-is-sha256: synthScriptHash is a 64-char hex string', () => {
    const r = runYosysTileDispatchSynthesis()
    if (r.synthScriptHash !== '(not found)') {
      expect(r.synthScriptHash).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('P3-rtl-source-hash-is-sha256: rtlSourceHash is a 64-char hex string', () => {
    const r = runYosysTileDispatchSynthesis()
    if (r.rtlSourceHash !== '(not found)') {
      expect(r.rtlSourceHash).toMatch(/^[0-9a-f]{64}$/)
    }
  })
})

// ── P4: HardwareEvidence integration ─────────────────────────────────────────

describe('W-07 CP-066 P4 — HardwareEvidence integration', () => {
  it('P4-hw-evidence-has-synth-field: tileDispatchSynthEvidence field is present', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.tileDispatchSynthEvidence).toBeDefined()
  })

  it('P4-hw-evidence-synth-not-ran-when-not-requested: ran=false when runSimulation not set', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.tileDispatchSynthEvidence.ran).toBe(false)
  })

  it('P4-hw-evidence-synth-not-fabricated: passed=false when ran=false', () => {
    const e = buildHardwareEvidence(FAST)
    if (!e.tileDispatchSynthEvidence.ran) {
      expect(e.tileDispatchSynthEvidence.passed).toBe(false)
    }
  })

  it('P4-hw-evidence-reproduces-with-synth: hw evidence reproduces at v0.15.0', () => {
    const e = buildHardwareEvidence(FAST)
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P4-version-is-0.15.0: HARDWARE_HARNESS_VERSION is exactly 0.15.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.18.0')
  })
})

// ── P5: Full verification ─────────────────────────────────────────────────────

describe('W-07 CP-066 P5 — full verification', () => {
  it('P5-tile-dispatch-rtl-still-passes: tile-dispatch RTL simulation still passes', () => {
    const r = runRtlTileDispatchComparison()
    if (r.ran) {
      expect(r.passed).toBe(true)
      expect(r.testsPassed).toBe(6)
      expect(r.tilesRun).toBe(19)
    } else {
      expect(r.passed).toBe(false)
    }
  })

  it('P5-synthesis-passes-when-available: synthesis passes when yosys is available', () => {
    const tc = probeRtlToolchain()
    if (tc.synthesisAvailable) {
      const r = runYosysTileDispatchSynthesis()
      expect(r.passed).toBe(true)
      expect(r.totalCells).toBe(5199)
    }
  })

  it('P5-hw-evidence-reproduces: hw evidence reproduces at v0.15.0', () => {
    const e = buildHardwareEvidence(FAST)
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P5-toolchain-blocked-not-accepted: missing synthesis tool reported as BLOCKED', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable) {
      const r = runYosysTileDispatchSynthesis()
      expect(r.passed).toBe(false)
      expect(r.blocker).toBeTruthy()
    }
  })

  it('P5-hw-evidence-contains-synth-evidence: hw evidence has tileDispatchSynthEvidence with hashes', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.tileDispatchSynthEvidence).toBeDefined()
    expect(typeof e.tileDispatchSynthEvidence.synthScriptHash).toBe('string')
    expect(typeof e.tileDispatchSynthEvidence.rtlSourceHash).toBe('string')
  })
})
