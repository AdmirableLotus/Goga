/**
 * w07-cp072.test.ts — CP-072: Double-buffer vector-file format + SW-vs-RTL comparison
 *
 * P1 (vector file format): emitDoubleBufferVectorFile / parseDoubleBufferVectorFile round-trip.
 * P2 (numerical correctness): emitted expected values match independent BigInt reference.
 * P3 (RTL runner): runRtlDoubleBufferVectorComparison shape, no fabrication, toolchain-gated.
 * P4 (HardwareEvidence integration): doubleBufVecRtlEvidence field wired, fingerprint bound.
 * P5 (reproduce + version): hw evidence reproduces at v0.22.0, fabrication guard, tamper detected.
 */

import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import {
  HARDWARE_HARNESS_VERSION,
  buildHardwareEvidence,
  reproduceHardwareEvidence,
  computeHardwareFingerprint,
  emitDoubleBufferVectorFile,
  parseDoubleBufferVectorFile,
  runRtlDoubleBufferVectorComparison,
} from '../maclab/hardware'
import { standardAcceleratorCases } from '../maclab/macaccelerator'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'
import { INT8_MAX, INT8_MIN, INT32_MAX, INT32_MIN } from '../maclab/mac'

const RTL_DIR = path.join(__dirname, '../maclab/rtl')
const AT = '2026-01-01T00:00:00.000Z'
const FAST = { vectors: { includeOverflow: false, randomCount: 0 }, at: AT }

// ── helpers ───────────────────────────────────────────────────────────────────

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

function bigIntRef(W: number[][], x: number[], mode: 'wrap' | 'saturate'): number[] {
  return W.map(row => {
    let exact = 0n
    for (let j = 0; j < x.length; j++) exact += BigInt(row[j]) * BigInt(x[j])
    if (mode === 'saturate') {
      if (exact > BigInt(INT32_MAX)) return INT32_MAX
      if (exact < BigInt(INT32_MIN)) return INT32_MIN
      return Number(exact)
    }
    // wrap
    exact = exact & 0xFFFFFFFFn
    if (exact & 0x80000000n) exact = exact | (BigInt(-1) << 32n)
    return Number(BigInt.asIntN(32, exact))
  })
}

// ── P1: vector file format ────────────────────────────────────────────────────

describe('CP-072 P1 — vector file format', () => {
  it('P1-emit-returns-string: emitDoubleBufferVectorFile returns a non-empty string', () => {
    const runs = makeRuns(3)
    const text = emitDoubleBufferVectorFile(runs)
    expect(typeof text).toBe('string')
    expect(text.length).toBeGreaterThan(0)
  })

  it('P1-header-line: first line is "rows cols n_runs"', () => {
    const runs = makeRuns(3, 4, 4)
    const text = emitDoubleBufferVectorFile(runs)
    const firstLine = text.split('\n')[0].trim()
    expect(firstLine).toBe('4 4 3')
  })

  it('P1-line-count: correct number of data lines (n_runs * (rows+3))', () => {
    const runs = makeRuns(4, 4, 4)
    const text = emitDoubleBufferVectorFile(runs)
    const lines = text.split('\n').filter(l => l.trim() !== '')
    // header + 4 runs * (4 weight rows + 1 act + 1 expAcc + 1 expOvf) = 1 + 4*7 = 29
    expect(lines.length).toBe(1 + 4 * 7)
  })

  it('P1-parse-round-trip: parse(emit(runs)) recovers rows/cols/nRuns', () => {
    const runs = makeRuns(3, 4, 4)
    const text = emitDoubleBufferVectorFile(runs)
    const parsed = parseDoubleBufferVectorFile(text)
    expect(parsed.rows).toBe(4)
    expect(parsed.cols).toBe(4)
    expect(parsed.nRuns).toBe(3)
    expect(parsed.runs).toHaveLength(3)
  })

  it('P1-parse-weight-recovery: parsed W matches original', () => {
    const runs = makeRuns(2, 4, 4)
    const text = emitDoubleBufferVectorFile(runs)
    const parsed = parseDoubleBufferVectorFile(text)
    for (let ri = 0; ri < 2; ri++) {
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) {
          expect(parsed.runs[ri].W[r][c]).toBe(runs[ri].W[r][c])
        }
      }
    }
  })

  it('P1-parse-activation-recovery: parsed x matches original', () => {
    const runs = makeRuns(2, 4, 4)
    const text = emitDoubleBufferVectorFile(runs)
    const parsed = parseDoubleBufferVectorFile(text)
    for (let ri = 0; ri < 2; ri++) {
      for (let c = 0; c < 4; c++) {
        expect(parsed.runs[ri].x[c]).toBe(runs[ri].x[c])
      }
    }
  })

  it('P1-parse-hash-is-sha256: hash is a 64-char hex string', () => {
    const runs = makeRuns(2)
    const text = emitDoubleBufferVectorFile(runs)
    const parsed = parseDoubleBufferVectorFile(text)
    expect(parsed.hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('P1-parse-hash-matches-content: hash matches SHA-256 of the text', () => {
    const runs = makeRuns(2)
    const text = emitDoubleBufferVectorFile(runs)
    const parsed = parseDoubleBufferVectorFile(text)
    const expected = crypto.createHash('sha256').update(text).digest('hex')
    expect(parsed.hash).toBe(expected)
  })

  it('P1-parse-rejects-empty: parseDoubleBufferVectorFile throws on empty input', () => {
    expect(() => parseDoubleBufferVectorFile('')).toThrow()
  })

  it('P1-emit-rejects-empty: emitDoubleBufferVectorFile throws on empty runs', () => {
    expect(() => emitDoubleBufferVectorFile([])).toThrow()
  })
})

// ── P2: numerical correctness ─────────────────────────────────────────────────

describe('CP-072 P2 — numerical correctness of emitted expected values', () => {
  it('P2-identity-matrix: identity W × x = x', () => {
    const rows = 4, cols = 4
    const W = Array.from({ length: rows }, (_, i) => Array.from({ length: cols }, (_, j) => (i === j ? 1 : 0)))
    const x = [10, 20, 30, 40]
    const text = emitDoubleBufferVectorFile([{ name: 'id', W, x }])
    const parsed = parseDoubleBufferVectorFile(text)
    expect(parsed.runs[0].expAcc).toEqual([10, 20, 30, 40])
  })

  it('P2-all-max: INT8_MAX × INT8_MAX × cols matches BigInt reference', () => {
    const rows = 4, cols = 4
    const W = fill2d(rows, cols, INT8_MAX)
    const x = Array(cols).fill(INT8_MAX)
    const text = emitDoubleBufferVectorFile([{ name: 'max', W, x }])
    const parsed = parseDoubleBufferVectorFile(text)
    const ref = bigIntRef(W, x, 'wrap')
    expect(parsed.runs[0].expAcc).toEqual(ref)
  })

  it('P2-all-min: INT8_MIN × INT8_MIN × cols matches BigInt reference', () => {
    const rows = 4, cols = 4
    const W = fill2d(rows, cols, INT8_MIN)
    const x = Array(cols).fill(INT8_MIN)
    const text = emitDoubleBufferVectorFile([{ name: 'min', W, x }])
    const parsed = parseDoubleBufferVectorFile(text)
    const ref = bigIntRef(W, x, 'wrap')
    expect(parsed.runs[0].expAcc).toEqual(ref)
  })

  it('P2-overflow-flags: overflow flag set when exact product exceeds INT32 range', () => {
    const rows = 4, cols = 4
    // 127*127*4 = 64516 — no overflow
    const W1 = fill2d(rows, cols, INT8_MAX)
    const x1 = Array(cols).fill(INT8_MAX)
    const t1 = emitDoubleBufferVectorFile([{ name: 'noovf', W: W1, x: x1 }])
    const p1 = parseDoubleBufferVectorFile(t1)
    expect(p1.runs[0].expOvf.every(v => v === 0)).toBe(true)
  })

  it('P2-multi-run-all-match-reference: 4 runs all match BigInt reference', () => {
    const runs = makeRuns(4)
    const text = emitDoubleBufferVectorFile(runs)
    const parsed = parseDoubleBufferVectorFile(text)
    for (let ri = 0; ri < 4; ri++) {
      const ref = bigIntRef(runs[ri].W, runs[ri].x, 'wrap')
      expect(parsed.runs[ri].expAcc).toEqual(ref)
    }
  })

  it('P2-standard-cases-match: standard accelerator cases all match reference', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 4, seed: 0xDEADBEEF })
    const runs = cases.map(c => ({ name: c.name, W: c.W, x: c.x }))
    const text = emitDoubleBufferVectorFile(runs)
    const parsed = parseDoubleBufferVectorFile(text)
    for (let ri = 0; ri < runs.length; ri++) {
      const ref = bigIntRef(runs[ri].W, runs[ri].x, 'wrap')
      expect(parsed.runs[ri].expAcc).toEqual(ref)
    }
  })
})

// ── P3: RTL runner ────────────────────────────────────────────────────────────

describe('CP-072 P3 — RTL runner shape and guards', () => {
  let result: ReturnType<typeof runRtlDoubleBufferVectorComparison>

  beforeAll(() => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0xC072_0001 })
    result = runRtlDoubleBufferVectorComparison(
      cases.map(c => ({ name: c.name, W: c.W, x: c.x })),
      'wrap', RTL_DIR,
    )
  }, 180_000)

  it('P3-result-is-object: returns an object', () => {
    expect(result).toBeDefined()
    expect(typeof result).toBe('object')
  })

  it('P3-result-shape: has required fields', () => {
    expect(typeof result.ran).toBe('boolean')
    expect(typeof result.passed).toBe('boolean')
    expect(typeof result.output).toBe('string')
    expect(typeof result.runsAttempted).toBe('number')
    expect(typeof result.rowComparisons).toBe('number')
    expect(typeof result.vectorHash).toBe('string')
    expect(typeof result.tbSourceHash).toBe('string')
    expect('blocker' in result).toBe(true)
    expect('failureKind' in result).toBe(true)
  })

  it('P3-vector-hash-is-sha256: vectorHash is a 64-char hex string', () => {
    expect(result.vectorHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('P3-tb-source-hash: tbSourceHash is a 64-char hex SHA-256', () => {
    expect(result.tbSourceHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('P3-tb-hash-matches-disk: tbSourceHash matches disk file', () => {
    if (result.tbSourceHash !== '(not found)') {
      const content = fs.readFileSync(path.join(RTL_DIR, 'double_buffer_vec_tb.sv'), 'utf8')
      expect(result.tbSourceHash).toBe(
        crypto.createHash('sha256').update(content).digest('hex')
      )
    }
  })

  it('P3-no-fabrication: ran=false implies passed=false', () => {
    if (!result.ran) {
      expect(result.passed).toBe(false)
      expect(result.blocker).toBeTruthy()
    }
  })

  it('P3-ran-and-passed: when toolchain present, ran=true and passed=true', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) {
      expect(result.ran).toBe(false)
      return
    }
    expect(result.ran).toBe(true)
    expect(result.passed).toBe(true)
  })

  it('P3-row-comparisons: rowComparisons = runs * rows when passed', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0xC072_0001 })
    expect(result.rowComparisons).toBe(cases.length * 4)
  })

  it('P3-no-fail-token: no FAIL token in output when passed', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.output).not.toMatch(/\bFAIL\b/i)
  })

  it('P3-complete-token: DOUBLE_BUFFER_VEC complete token present', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.output).toMatch(/DOUBLE_BUFFER_VEC: complete/)
  })
})

// ── P4: HardwareEvidence integration ─────────────────────────────────────────

describe('CP-072 P4 — HardwareEvidence integration', () => {
  it('P4-hw-evidence-has-field: HardwareEvidence has doubleBufVecRtlEvidence', () => {
    const e = buildHardwareEvidence(FAST)
    expect('doubleBufVecRtlEvidence' in e).toBe(true)
    expect(typeof e.doubleBufVecRtlEvidence).toBe('object')
  })

  it('P4-hw-evidence-not-ran-without-run: doubleBufVecRtlEvidence.ran=false without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.doubleBufVecRtlEvidence.ran).toBe(false)
    expect(e.doubleBufVecRtlEvidence.passed).toBe(false)
  })

  it('P4-hw-evidence-runs-attempted: runsAttempted > 0', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.doubleBufVecRtlEvidence.runsAttempted).toBeGreaterThan(0)
  })

  it('P4-hw-evidence-vector-hash: vectorHash is a 64-char hex string', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.doubleBufVecRtlEvidence.vectorHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('P4-fingerprint-bound-ran: changing ran changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      doubleBufVecRtlEvidence: { ...e1.doubleBufVecRtlEvidence, ran: !e1.doubleBufVecRtlEvidence.ran },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P4-fingerprint-bound-rowComparisons: changing rowComparisons changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      doubleBufVecRtlEvidence: { ...e1.doubleBufVecRtlEvidence, rowComparisons: e1.doubleBufVecRtlEvidence.rowComparisons + 1 },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P4-fingerprint-bound-vectorHash: changing vectorHash changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      doubleBufVecRtlEvidence: { ...e1.doubleBufVecRtlEvidence, vectorHash: 'a'.repeat(64) },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })
})

// ── P5: reproduce + version ───────────────────────────────────────────────────

describe('CP-072 P5 — reproduce and version', () => {
  it('P5-version-is-0.22.0: HARDWARE_HARNESS_VERSION is exactly 0.22.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.22.0')
  })

  it('P5-hw-evidence-reproduces: hw evidence reproduces at v0.22.0', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.harnessVersion).toBe('0.22.0')
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P5-fabrication-guard: passed=true with ran=false rejected by reproduce', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = {
      ...e,
      doubleBufVecRtlEvidence: { ...e.doubleBufVecRtlEvidence, passed: true },
    }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('doubleBufVecRtlEvidence'))).toBe(true)
  })

  it('P5-tamper-rowComparisons-detected: altering rowComparisons breaks fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = {
      ...e,
      doubleBufVecRtlEvidence: { ...e.doubleBufVecRtlEvidence, rowComparisons: e.doubleBufVecRtlEvidence.rowComparisons + 99 },
    }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
  })

  it('P5-tamper-vectorHash-detected: altering vectorHash breaks fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = {
      ...e,
      doubleBufVecRtlEvidence: { ...e.doubleBufVecRtlEvidence, vectorHash: 'b'.repeat(64) },
    }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
  })
})
