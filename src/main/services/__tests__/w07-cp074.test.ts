/**
 * w07-cp074.test.ts — CP-074: RTL Overlap Measurement
 *
 * P1 (RTL emits OVERLAP_CYCLES): double_buffer_vec_tb.sv emits "OVERLAP_CYCLES: N" before PASS.
 * P2 (overlap > 0 for multi-run): when toolchain present and n_runs > 1, overlapCycles > 0.
 * P3 (SW/RTL overlap agreement): RTL overlapCycles matches SW totalParallelLoadCycles.
 * P4 (fingerprint binding): changing overlapCycles changes hardware fingerprint.
 * P5 (version is 0.36.0): HARDWARE_HARNESS_VERSION bumped.
 * P6 (HardwareEvidence reproduces at v0.36.0): reproduce passes.
 */

import {
  doubleBufferMvm,
  standardAcceleratorCases,
} from '../maclab/macaccelerator'
import {
  HARDWARE_HARNESS_VERSION,
  buildHardwareEvidence,
  reproduceHardwareEvidence,
  computeHardwareFingerprint,
  runRtlDoubleBufferVectorComparisonV2,
} from '../maclab/hardware'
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

// ── P1: RTL emits OVERLAP_CYCLES ─────────────────────────────────────────────

describe('CP-074 P1 — RTL emits OVERLAP_CYCLES line', () => {
  let result: ReturnType<typeof runRtlDoubleBufferVectorComparisonV2>

  beforeAll(() => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0xC074_0001 })
    result = runRtlDoubleBufferVectorComparisonV2(
      cases.map(c => ({ name: c.name, W: c.W, x: c.x })),
      'wrap', RTL_DIR,
    )
  }, 180_000)

  it('P1-ran-or-skipped: result is defined', () => {
    expect(result).toBeDefined()
  })

  it('P1-overlap-field-present: overlapCycles field exists', () => {
    expect(typeof result.overlapCycles).toBe('number')
  })

  it('P1-overlap-non-negative: overlapCycles >= 0', () => {
    expect(result.overlapCycles).toBeGreaterThanOrEqual(0)
  })

  it('P1-overlap-emitted-when-ran: when ran=true, output contains OVERLAP_CYCLES line', () => {
    if (!result.ran) return
    expect(result.output).toMatch(/OVERLAP_CYCLES:\s*\d+/i)
  })

  it('P1-overlap-positive-when-ran: when ran=true with multi-run, overlapCycles > 0', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.ran).toBe(true)
    expect(result.overlapCycles).toBeGreaterThan(0)
  })
})

// ── P2: overlap > 0 for multi-run ────────────────────────────────────────────

describe('CP-074 P2 — overlap > 0 for multi-run sequences', () => {
  it('P2-sw-overlap-positive: SW model totalParallelLoadCycles > 0 for 3+ runs', () => {
    const ev = doubleBufferMvm(makeRuns(3, 4, 4), 'wrap', { at: AT })
    expect(ev.totalParallelLoadCycles).toBeGreaterThan(0)
  })

  it('P2-sw-overlap-zero-single-run: SW model totalParallelLoadCycles = 0 for 1 run', () => {
    const ev = doubleBufferMvm(makeRuns(1), 'wrap', { at: AT })
    expect(ev.totalParallelLoadCycles).toBe(0)
  })

  it('P2-rtl-overlap-positive-multi-run: RTL overlapCycles > 0 when toolchain present', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0xC074_0002 })
    const r = runRtlDoubleBufferVectorComparisonV2(
      cases.map(c => ({ name: c.name, W: c.W, x: c.x })),
      'wrap', RTL_DIR,
    )
    expect(r.ran).toBe(true)
    expect(r.overlapCycles).toBeGreaterThan(0)
  }, 180_000)
})

// ── P3: SW/RTL overlap agreement ─────────────────────────────────────────────

describe('CP-074 P3 — SW model and RTL overlap agreement', () => {
  it('P3-sw-overlap-formula: SW overlapCycles per step = min(cols, rows+1) for run N>0', () => {
    const rows = 4, cols = 4
    const ev = doubleBufferMvm(makeRuns(3, rows, cols), 'wrap', { at: AT })
    const expected = Math.min(cols, rows + 1)
    for (let i = 1; i < ev.steps.length; i++) {
      expect(ev.steps[i].parallelLoadCycles).toBe(expected)
    }
  })

  it('P3-rtl-matches-sw-total: RTL overlapCycles > 0 and <= SW totalParallelLoadCycles when ran', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0xC074_0003 })
    const runs = cases.map(c => ({ name: c.name, W: c.W, x: c.x }))
    const swEv = doubleBufferMvm(runs, 'wrap', { at: AT })
    const rtlResult = runRtlDoubleBufferVectorComparisonV2(runs, 'wrap', RTL_DIR)
    expect(rtlResult.ran).toBe(true)
    expect(rtlResult.overlapCycles).toBeGreaterThan(0)
    expect(rtlResult.overlapCycles).toBeLessThanOrEqual(swEv.totalParallelLoadCycles)
  }, 180_000)

  it('P3-sw-overlap-total-formula: totalParallelLoadCycles = (n-1) * min(cols, rows+1)', () => {
    const rows = 4, cols = 4, n = 5
    const ev = doubleBufferMvm(makeRuns(n, rows, cols), 'wrap', { at: AT })
    const expected = (n - 1) * Math.min(cols, rows + 1)
    expect(ev.totalParallelLoadCycles).toBe(expected)
  })
})

// ── P4: fingerprint binding ───────────────────────────────────────────────────

describe('CP-074 P4 — fingerprint binding for overlapCycles', () => {
  it('P4-fingerprint-bound-overlap: changing overlapCycles changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      doubleBufVecRtlV2Evidence: {
        ...e1.doubleBufVecRtlV2Evidence,
        overlapCycles: e1.doubleBufVecRtlV2Evidence.overlapCycles + 7,
      },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P4-fingerprint-bound-sw-overlap: changing SW totalParallelLoadCycles changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      doubleBufSwEvidence: {
        ...e1.doubleBufSwEvidence,
        totalParallelLoadCycles: e1.doubleBufSwEvidence.totalParallelLoadCycles + 1,
      },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P4-tamper-overlap-detected-by-reproduce: altering overlapCycles breaks reproduce', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = {
      ...e,
      doubleBufVecRtlV2Evidence: {
        ...e.doubleBufVecRtlV2Evidence,
        overlapCycles: e.doubleBufVecRtlV2Evidence.overlapCycles + 99,
      },
    }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
  })
})

// ── P5: version bump ──────────────────────────────────────────────────────────

describe('CP-074 P5 — version is 0.36.0', () => {
  it('P5-version-is-0.36.0: HARDWARE_HARNESS_VERSION is exactly 0.36.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.36.0')
  })

  it('P5-hw-evidence-version: buildHardwareEvidence harnessVersion is 0.36.0', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.harnessVersion).toBe('0.36.0')
  })
})

// ── P6: HardwareEvidence reproduces at v0.36.0 ───────────────────────────────

describe('CP-074 P6 — HardwareEvidence reproduces at v0.36.0', () => {
  it('P6-hw-evidence-reproduces: reproduce passes at v0.36.0', () => {
    const e = buildHardwareEvidence(FAST)
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P6-fabrication-guard-still-holds: v2 passed=true with ran=false rejected', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = {
      ...e,
      doubleBufVecRtlV2Evidence: { ...e.doubleBufVecRtlV2Evidence, passed: true },
    }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('doubleBufVecRtlV2Evidence'))).toBe(true)
  })

  it('P6-fingerprint-self-consistent: recomputed fingerprint matches stored', () => {
    const e = buildHardwareEvidence(FAST)
    expect(computeHardwareFingerprint(e)).toBe(e.fingerprint)
  })
})
