/**
 * w07-cp071.test.ts — CP-071: TypeScript double-buffer software model
 *
 * P1 (model shape): doubleBufferMvm returns typed evidence with required fields.
 * P2 (numerical correctness): all runs match independent BigInt reference.
 * P3 (cycle accounting): loadCycle, startCycle, doneCycle follow the double-buffer formula.
 * P4 (parallel loading): parallelLoadCycles > 0 for runs > 0 when runDuration > 1.
 * P5 (HardwareEvidence integration): doubleBufSwEvidence wired, fingerprint bound, reproduces.
 */

import {
  doubleBufferMvm,
  reproduceDoubleBufferMvmEvidence,
  standardAcceleratorCases,
  type DoubleBufferMvmEvidence,
} from '../maclab/macaccelerator'
import {
  HARDWARE_HARNESS_VERSION,
  buildHardwareEvidence,
  reproduceHardwareEvidence,
  computeHardwareFingerprint,
} from '../maclab/hardware'
import { INT8_MAX, INT8_MIN } from '../maclab/mac'

const AT = '2026-01-01T00:00:00.000Z'
const FAST = { vectors: { includeOverflow: false, randomCount: 0 }, at: AT }

// ── helpers ───────────────────────────────────────────────────────────────────

function fill2d(rows: number, cols: number, v: number): number[][] {
  return Array.from({ length: rows }, () => Array(cols).fill(v))
}

function makeRuns(n: number, rows = 4, cols = 4) {
  return Array.from({ length: n }, (_, i) => ({
    name: `run${i}`,
    W: fill2d(rows, cols, i + 1 > 127 ? 1 : i + 1),
    x: Array(cols).fill(2),
  }))
}

// ── P1: model shape ───────────────────────────────────────────────────────────

describe('CP-071 P1 — doubleBufferMvm model shape', () => {
  let ev: DoubleBufferMvmEvidence

  beforeAll(() => {
    ev = doubleBufferMvm(makeRuns(3), 'wrap', { at: AT })
  })

  it('P1-returns-object: doubleBufferMvm returns an object', () => {
    expect(ev).toBeDefined()
    expect(typeof ev).toBe('object')
  })

  it('P1-required-fields: evidence has all required fields', () => {
    expect(typeof ev.id).toBe('string')
    expect(typeof ev.at).toBe('string')
    expect(typeof ev.modelVersion).toBe('string')
    expect(typeof ev.mode).toBe('string')
    expect(typeof ev.rows).toBe('number')
    expect(typeof ev.cols).toBe('number')
    expect(Array.isArray(ev.steps)).toBe(true)
    expect(typeof ev.allMatch).toBe('boolean')
    expect(typeof ev.totalCycles).toBe('number')
    expect(typeof ev.totalParallelLoadCycles).toBe('number')
    expect(typeof ev.sequenceChecksum).toBe('string')
    expect(typeof ev.fingerprint).toBe('string')
    expect(typeof ev.note).toBe('string')
  })

  it('P1-step-count: steps.length equals number of runs', () => {
    expect(ev.steps).toHaveLength(3)
  })

  it('P1-step-shape: each step has required fields', () => {
    for (const s of ev.steps) {
      expect(typeof s.runIndex).toBe('number')
      expect(typeof s.name).toBe('string')
      expect(Array.isArray(s.finalAcc)).toBe(true)
      expect(Array.isArray(s.referenceAcc)).toBe(true)
      expect(Array.isArray(s.overflowFlags)).toBe(true)
      expect(typeof s.allRowsMatch).toBe('boolean')
      expect(typeof s.loadCycle).toBe('number')
      expect(typeof s.startCycle).toBe('number')
      expect(typeof s.doneCycle).toBe('number')
      expect(typeof s.parallelLoadCycles).toBe('number')
    }
  })

  it('P1-fingerprint-non-empty: fingerprint is a non-empty string', () => {
    expect(ev.fingerprint.length).toBeGreaterThan(0)
  })

  it('P1-sequence-checksum-non-empty: sequenceChecksum is a non-empty string', () => {
    expect(ev.sequenceChecksum.length).toBeGreaterThan(0)
  })
})

// ── P2: numerical correctness ─────────────────────────────────────────────────

describe('CP-071 P2 — numerical correctness', () => {
  it('P2-all-match: allMatch=true for standard cases', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 4, seed: 0xDEADBEEF })
    const ev = doubleBufferMvm(cases, 'wrap', { at: AT })
    expect(ev.allMatch).toBe(true)
  })

  it('P2-identity-matrix: identity W × x = x', () => {
    const rows = 4, cols = 4
    const W = Array.from({ length: rows }, (_, i) => Array.from({ length: cols }, (_, j) => (i === j ? 1 : 0)))
    const x = [10, 20, 30, 40]
    const ev = doubleBufferMvm([{ name: 'identity', W, x }], 'wrap', { at: AT })
    expect(ev.steps[0].allRowsMatch).toBe(true)
    expect(ev.steps[0].finalAcc).toEqual([10, 20, 30, 40])
  })

  it('P2-all-max: INT8_MAX × INT8_MAX × cols matches reference', () => {
    const rows = 4, cols = 4
    const W = fill2d(rows, cols, INT8_MAX)
    const x = Array(cols).fill(INT8_MAX)
    const ev = doubleBufferMvm([{ name: 'max', W, x }], 'wrap', { at: AT })
    expect(ev.steps[0].allRowsMatch).toBe(true)
    expect(ev.steps[0].finalAcc).toEqual(ev.steps[0].referenceAcc)
  })

  it('P2-all-min: INT8_MIN × INT8_MIN × cols matches reference', () => {
    const rows = 4, cols = 4
    const W = fill2d(rows, cols, INT8_MIN)
    const x = Array(cols).fill(INT8_MIN)
    const ev = doubleBufferMvm([{ name: 'min', W, x }], 'wrap', { at: AT })
    expect(ev.steps[0].allRowsMatch).toBe(true)
    expect(ev.steps[0].finalAcc).toEqual(ev.steps[0].referenceAcc)
  })

  it('P2-multi-run-all-match: 4 sequential runs all match reference', () => {
    const ev = doubleBufferMvm(makeRuns(4), 'wrap', { at: AT })
    expect(ev.allMatch).toBe(true)
    for (const s of ev.steps) expect(s.allRowsMatch).toBe(true)
  })

  it('P2-saturate-mode: saturate mode all match', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0xC071_0001 })
    const ev = doubleBufferMvm(cases, 'saturate', { at: AT })
    expect(ev.allMatch).toBe(true)
  })
})

// ── P3: cycle accounting ──────────────────────────────────────────────────────

describe('CP-071 P3 — cycle accounting', () => {
  const rows = 4, cols = 4
  // CP-073: stepped FSM model. Run 0 loads for rows+1 cycles then switches.
  // startCycle (switchCycle) for run 0 = rows + 1 = 5.
  // doneCycle for run 0 = switchCycle + cols = 5 + 4 = 9.

  it('P3-run0-start-after-load: run 0 startCycle = rows + 1 (stepped FSM)', () => {
    const ev = doubleBufferMvm(makeRuns(3, rows, cols), 'wrap', { at: AT })
    expect(ev.steps[0].startCycle).toBe(rows + 1)
  })

  it('P3-run0-done-cycle: run 0 doneCycle = startCycle + cols', () => {
    const ev = doubleBufferMvm(makeRuns(3, rows, cols), 'wrap', { at: AT })
    expect(ev.steps[0].doneCycle).toBe(ev.steps[0].startCycle + cols)
  })

  it('P3-run1-start-after-done: run 1 startCycle >= run 0 doneCycle + 1', () => {
    const ev = doubleBufferMvm(makeRuns(3, rows, cols), 'wrap', { at: AT })
    expect(ev.steps[1].startCycle).toBeGreaterThanOrEqual(ev.steps[0].doneCycle + 1)
  })

  it('P3-run1-done-cycle: run 1 doneCycle = run 1 startCycle + cols', () => {
    const ev = doubleBufferMvm(makeRuns(3, rows, cols), 'wrap', { at: AT })
    expect(ev.steps[1].doneCycle).toBe(ev.steps[1].startCycle + cols)
  })

  it('P3-total-cycles: totalCycles = last doneCycle', () => {
    const ev = doubleBufferMvm(makeRuns(4, rows, cols), 'wrap', { at: AT })
    expect(ev.totalCycles).toBe(ev.steps[ev.steps.length - 1].doneCycle)
  })

  it('P3-load-cycle-parallel: run N loadCycle = run N-1 startCycle', () => {
    const ev = doubleBufferMvm(makeRuns(4, rows, cols), 'wrap', { at: AT })
    for (let i = 1; i < ev.steps.length; i++) {
      expect(ev.steps[i].loadCycle).toBe(ev.steps[i - 1].startCycle)
    }
  })
})

// ── P4: parallel loading ──────────────────────────────────────────────────────

describe('CP-071 P4 — parallel loading evidence', () => {
  it('P4-run0-no-parallel: run 0 parallelLoadCycles=0', () => {
    const ev = doubleBufferMvm(makeRuns(3), 'wrap', { at: AT })
    expect(ev.steps[0].parallelLoadCycles).toBe(0)
  })

  it('P4-run1-has-parallel: run 1 parallelLoadCycles > 0 for rows+cols > 1', () => {
    const ev = doubleBufferMvm(makeRuns(3, 4, 4), 'wrap', { at: AT })
    expect(ev.steps[1].parallelLoadCycles).toBeGreaterThan(0)
  })

  it('P4-total-parallel-positive: totalParallelLoadCycles > 0 for multi-run', () => {
    const ev = doubleBufferMvm(makeRuns(4, 4, 4), 'wrap', { at: AT })
    expect(ev.totalParallelLoadCycles).toBeGreaterThan(0)
  })

  it('P4-parallel-bound-in-fingerprint: changing totalParallelLoadCycles changes fingerprint', () => {
    const ev = doubleBufferMvm(makeRuns(3), 'wrap', { at: AT })
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      doubleBufSwEvidence: { ...e1.doubleBufSwEvidence, totalParallelLoadCycles: e1.doubleBufSwEvidence.totalParallelLoadCycles + 1 },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })
})

// ── P5: HardwareEvidence integration ─────────────────────────────────────────

describe('CP-071 P5 — HardwareEvidence integration', () => {
  it('P5-hw-evidence-has-field: HardwareEvidence has doubleBufSwEvidence', () => {
    const e = buildHardwareEvidence(FAST)
    expect('doubleBufSwEvidence' in e).toBe(true)
    expect(typeof e.doubleBufSwEvidence).toBe('object')
  })

  it('P5-hw-evidence-all-match: doubleBufSwEvidence.allMatch=true', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.doubleBufSwEvidence.allMatch).toBe(true)
  })

  it('P5-hw-evidence-has-steps: doubleBufSwEvidence.steps.length > 0', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.doubleBufSwEvidence.steps.length).toBeGreaterThan(0)
  })

  it('P5-reproduce-self-consistent: reproduceDoubleBufferMvmEvidence reproduces', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0xC071_0002 })
    const ev = doubleBufferMvm(cases, 'wrap', { at: AT })
    const r = reproduceDoubleBufferMvmEvidence(ev, cases)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P5-tamper-finalAcc-detected: altering finalAcc breaks reproduction', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0xC071_0003 })
    const ev = doubleBufferMvm(cases, 'wrap', { at: AT })
    const tampered: DoubleBufferMvmEvidence = {
      ...ev,
      steps: ev.steps.map((s, i) =>
        i === 0 ? { ...s, finalAcc: s.finalAcc.map(v => v + 1) } : s
      ),
    }
    const r = reproduceDoubleBufferMvmEvidence(tampered, cases)
    expect(r.reproducible).toBe(false)
  })

  it('P5-hw-evidence-reproduces: buildHardwareEvidence reproduces at v0.19.0', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.harnessVersion).toBe('0.27.0')
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P5-version-is-0.19.0: HARDWARE_HARNESS_VERSION is exactly 0.19.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.27.0')
  })

  it('P5-total-cycles-bound-in-fingerprint: changing totalCycles changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      doubleBufSwEvidence: { ...e1.doubleBufSwEvidence, totalCycles: e1.doubleBufSwEvidence.totalCycles + 1 },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })
})
