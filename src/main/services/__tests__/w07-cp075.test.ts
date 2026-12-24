/**
 * w07-cp075.test.ts — CP-075: Parameterized RTL Testbench
 *
 * P1 (TB_PARAMS emitted): double_buffer_vec_tb.sv emits "TB_PARAMS: rows=N cols=M saturate=K".
 * P2 (tbParams field): DoubleBufVecRtlResultV2 has tbParams string field.
 * P3 (params match config): tbParams reflects the rows/cols/saturate used.
 * P4 (fingerprint binding): changing tbParams changes hardware fingerprint.
 * P5 (version is 0.34.0): HARDWARE_HARNESS_VERSION bumped.
 * P6 (HardwareEvidence reproduces at v0.34.0): reproduce passes.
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

// ── P1: TB_PARAMS emitted ─────────────────────────────────────────────────────

describe('CP-075 P1 — RTL emits TB_PARAMS line', () => {
  let result: ReturnType<typeof runRtlDoubleBufferVectorComparisonV2>

  beforeAll(() => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0xC075_0001 })
    result = runRtlDoubleBufferVectorComparisonV2(
      cases.map(c => ({ name: c.name, W: c.W, x: c.x })),
      'wrap', RTL_DIR,
    )
  }, 180_000)

  it('P1-result-defined: result is defined', () => {
    expect(result).toBeDefined()
  })

  it('P1-tbparams-field-present: tbParams field exists', () => {
    expect(typeof result.tbParams).toBe('string')
  })

  it('P1-tbparams-emitted-when-ran: when ran=true, output contains TB_PARAMS line', () => {
    if (!result.ran) return
    expect(result.output).toMatch(/TB_PARAMS:/i)
  })

  it('P1-tbparams-contains-rows: TB_PARAMS line contains rows=4', () => {
    if (!result.ran) return
    expect(result.tbParams).toMatch(/rows=4/i)
  })

  it('P1-tbparams-contains-cols: TB_PARAMS line contains cols=4', () => {
    if (!result.ran) return
    expect(result.tbParams).toMatch(/cols=4/i)
  })
})

// ── P2: tbParams field shape ──────────────────────────────────────────────────

describe('CP-075 P2 — tbParams field shape and content', () => {
  it('P2-tbparams-string: tbParams is a string (possibly empty when not ran)', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 0, seed: 0xC075_0002 })
    const r = runRtlDoubleBufferVectorComparisonV2(
      cases.map(c => ({ name: c.name, W: c.W, x: c.x })),
      'wrap', RTL_DIR,
    )
    expect(typeof r.tbParams).toBe('string')
  }, 180_000)

  it('P2-tbparams-non-empty-when-ran: tbParams is non-empty when ran=true', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 1, seed: 0xC075_0003 })
    const r = runRtlDoubleBufferVectorComparisonV2(
      cases.map(c => ({ name: c.name, W: c.W, x: c.x })),
      'wrap', RTL_DIR,
    )
    expect(r.ran).toBe(true)
    expect(r.tbParams.length).toBeGreaterThan(0)
  }, 180_000)

  it('P2-tbparams-saturate-wrap: saturate=0 in tbParams for wrap mode', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 1, seed: 0xC075_0004 })
    const r = runRtlDoubleBufferVectorComparisonV2(
      cases.map(c => ({ name: c.name, W: c.W, x: c.x })),
      'wrap', RTL_DIR,
    )
    expect(r.ran).toBe(true)
    expect(r.tbParams).toMatch(/saturate=0/i)
  }, 180_000)
})

// ── P3: params match config ───────────────────────────────────────────────────

describe('CP-075 P3 — tbParams reflects tbConfig', () => {
  it('P3-tbconfig-rows-cols: tbConfig.rows=4 and tbConfig.cols=4 for standard cases', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 0, seed: 0xC075_0005 })
    const r = runRtlDoubleBufferVectorComparisonV2(
      cases.map(c => ({ name: c.name, W: c.W, x: c.x })),
      'wrap', RTL_DIR,
    )
    expect(r.tbConfig.rows).toBe(4)
    expect(r.tbConfig.cols).toBe(4)
    expect(r.tbConfig.saturate).toBe(0)
  }, 180_000)

  it('P3-tbparams-matches-tbconfig-rows: tbParams rows matches tbConfig.rows when ran', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 1, seed: 0xC075_0006 })
    const r = runRtlDoubleBufferVectorComparisonV2(
      cases.map(c => ({ name: c.name, W: c.W, x: c.x })),
      'wrap', RTL_DIR,
    )
    expect(r.ran).toBe(true)
    expect(r.tbParams).toContain(`rows=${r.tbConfig.rows}`)
    expect(r.tbParams).toContain(`cols=${r.tbConfig.cols}`)
  }, 180_000)

  it('P3-overlap-still-positive: overlapCycles still > 0 with parameterized TB', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0xC075_0007 })
    const r = runRtlDoubleBufferVectorComparisonV2(
      cases.map(c => ({ name: c.name, W: c.W, x: c.x })),
      'wrap', RTL_DIR,
    )
    expect(r.ran).toBe(true)
    expect(r.overlapCycles).toBeGreaterThan(0)
  }, 180_000)

  it('P3-pass-still-reported: PASS line still present with parameterized TB', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 1, seed: 0xC075_0008 })
    const r = runRtlDoubleBufferVectorComparisonV2(
      cases.map(c => ({ name: c.name, W: c.W, x: c.x })),
      'wrap', RTL_DIR,
    )
    expect(r.ran).toBe(true)
    expect(r.passed).toBe(true)
    expect(r.output).toMatch(/PASS:\s*DOUBLE_BUFFER_VEC/i)
  }, 180_000)
})

// ── P4: fingerprint binding ───────────────────────────────────────────────────

describe('CP-075 P4 — fingerprint binding for tbParams', () => {
  it('P4-fingerprint-bound-tbparams: changing tbParams changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      doubleBufVecRtlV2Evidence: {
        ...e1.doubleBufVecRtlV2Evidence,
        tbParams: e1.doubleBufVecRtlV2Evidence.tbParams + '_tampered',
      },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P4-fingerprint-bound-tbconfig: changing tbConfig.rows changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      doubleBufVecRtlV2Evidence: {
        ...e1.doubleBufVecRtlV2Evidence,
        tbConfig: { ...e1.doubleBufVecRtlV2Evidence.tbConfig, rows: 99 },
      },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P4-tamper-tbparams-detected-by-reproduce: altering tbParams breaks reproduce', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = {
      ...e,
      doubleBufVecRtlV2Evidence: {
        ...e.doubleBufVecRtlV2Evidence,
        tbParams: 'TB_PARAMS: rows=99 cols=99 saturate=1',
      },
    }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
  })
})

// ── P5: version bump ──────────────────────────────────────────────────────────

describe('CP-075 P5 — version is 0.34.0', () => {
  it('P5-version-is-0.34.0: HARDWARE_HARNESS_VERSION is exactly 0.34.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.34.0')
  })

  it('P5-hw-evidence-version: buildHardwareEvidence harnessVersion is 0.34.0', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.harnessVersion).toBe('0.34.0')
  })
})

// ── P6: HardwareEvidence reproduces at v0.34.0 ───────────────────────────────

describe('CP-075 P6 — HardwareEvidence reproduces at v0.34.0', () => {
  it('P6-hw-evidence-reproduces: reproduce passes at v0.34.0', () => {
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
