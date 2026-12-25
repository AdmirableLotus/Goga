/**
 * w07-cp073.test.ts — CP-073: Corrective Engineering Checkpoint
 *
 * P1 (stepped bank FSMs): doubleBufferMvm uses clock-stepped bank states, not arithmetic timing.
 * P2 (input/config hashes): each step carries inputHash and configHash.
 * P3 (cycle trace): each step carries a cycleTrace with FSM state per cycle.
 * P4 (overlap correctness): parallelLoadCycles derived from stepped FSM overlap, > 0 for multi-run.
 * P5 (V2 RTL runner): runRtlDoubleBufferVectorComparisonV2 shape, depHashes, configHash, no fabrication.
 * P6 (HardwareEvidence v2 field): doubleBufVecRtlV2Evidence wired, fingerprint bound, reproduces at v0.38.0.
 */

import crypto from 'crypto'
import {
  doubleBufferMvm,
  reproduceDoubleBufferMvmEvidence,
  standardAcceleratorCases,
} from '../maclab/macaccelerator'
import type { DoubleBufferMvmEvidence, DoubleBufferBankState } from '../maclab/macaccelerator'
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

// ── P1: stepped bank FSMs ─────────────────────────────────────────────────────

describe('CP-073 P1 — stepped bank FSM state', () => {
  let ev: DoubleBufferMvmEvidence

  beforeAll(() => {
    ev = doubleBufferMvm(makeRuns(3), 'wrap', { at: AT })
  })

  it('P1-bankState-present: each step has a bankState field', () => {
    for (const s of ev.steps) {
      expect(s.bankState).toBeDefined()
      expect(typeof s.bankState).toBe('object')
    }
  })

  it('P1-bankState-fields: bankState has required fields', () => {
    const bs: DoubleBufferBankState = ev.steps[0].bankState
    expect(typeof bs.fsm).toBe('string')
    expect(typeof bs.loadStartCycle).toBe('number')
    expect(typeof bs.startCycle).toBe('number')
    expect(typeof bs.doneCycle).toBe('number')
    expect(typeof bs.overlapCycles).toBe('number')
    expect(typeof bs.inputHash).toBe('string')
  })

  it('P1-run0-no-overlap: run 0 bankState.overlapCycles = 0', () => {
    expect(ev.steps[0].bankState.overlapCycles).toBe(0)
  })

  it('P1-run1-overlap-positive: run 1 bankState.overlapCycles > 0 for rows+cols > 1', () => {
    expect(ev.steps[1].bankState.overlapCycles).toBeGreaterThan(0)
  })

  it('P1-doneCycle-after-startCycle: doneCycle >= startCycle for all steps', () => {
    for (const s of ev.steps) {
      expect(s.doneCycle).toBeGreaterThanOrEqual(s.startCycle)
    }
  })

  it('P1-monotone-doneCycles: doneCycles are strictly increasing', () => {
    for (let i = 1; i < ev.steps.length; i++) {
      expect(ev.steps[i].doneCycle).toBeGreaterThan(ev.steps[i - 1].doneCycle)
    }
  })

  it('P1-numerical-correctness: allMatch=true for standard cases', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 4, seed: 0xDEADBEEF })
    const e = doubleBufferMvm(cases, 'wrap', { at: AT })
    expect(e.allMatch).toBe(true)
  })

  it('P1-saturate-mode: saturate mode allMatch=true', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0xC073_0001 })
    const e = doubleBufferMvm(cases, 'saturate', { at: AT })
    expect(e.allMatch).toBe(true)
  })
})

// ── P2: input/config hashes ───────────────────────────────────────────────────

describe('CP-073 P2 — input and config hashes', () => {
  it('P2-inputHash-present: each step has a non-empty inputHash', () => {
    const ev = doubleBufferMvm(makeRuns(3), 'wrap', { at: AT })
    for (const s of ev.steps) {
      expect(typeof s.inputHash).toBe('string')
      expect(s.inputHash.length).toBeGreaterThan(0)
    }
  })

  it('P2-inputHash-is-sha256: inputHash is a 64-char hex string', () => {
    const ev = doubleBufferMvm(makeRuns(2), 'wrap', { at: AT })
    for (const s of ev.steps) {
      expect(s.inputHash).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('P2-inputHash-matches-content: inputHash matches SHA-256 of {W, x}', () => {
    const runs = makeRuns(2)
    const ev = doubleBufferMvm(runs, 'wrap', { at: AT })
    for (let i = 0; i < runs.length; i++) {
      const expected = crypto.createHash('sha256')
        .update(JSON.stringify({ W: runs[i].W, x: runs[i].x }))
        .digest('hex')
      expect(ev.steps[i].inputHash).toBe(expected)
    }
  })

  it('P2-configHash-present: each step has a non-empty configHash', () => {
    const ev = doubleBufferMvm(makeRuns(2), 'wrap', { at: AT })
    for (const s of ev.steps) {
      expect(typeof s.configHash).toBe('string')
      expect(s.configHash.length).toBeGreaterThan(0)
    }
  })

  it('P2-configHash-same-across-steps: all steps share the same configHash', () => {
    const ev = doubleBufferMvm(makeRuns(3), 'wrap', { at: AT })
    const first = ev.steps[0].configHash
    for (const s of ev.steps) expect(s.configHash).toBe(first)
  })

  it('P2-configHash-differs-by-mode: wrap vs saturate produce different configHash', () => {
    const runs = makeRuns(2)
    const ew = doubleBufferMvm(runs, 'wrap', { at: AT })
    const es = doubleBufferMvm(runs, 'saturate', { at: AT })
    expect(ew.steps[0].configHash).not.toBe(es.steps[0].configHash)
  })

  it('P2-inputHash-differs-by-run: different runs have different inputHash', () => {
    const ev = doubleBufferMvm(makeRuns(3), 'wrap', { at: AT })
    const hashes = ev.steps.map(s => s.inputHash)
    const unique = new Set(hashes)
    expect(unique.size).toBe(hashes.length)
  })

  it('P2-tamper-inputHash-detected: altering inputHash breaks reproduction', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0xC073_0002 })
    const ev = doubleBufferMvm(cases, 'wrap', { at: AT })
    const tampered: DoubleBufferMvmEvidence = {
      ...ev,
      steps: ev.steps.map((s, i) =>
        i === 0 ? { ...s, inputHash: 'a'.repeat(64) } : s
      ),
    }
    const r = reproduceDoubleBufferMvmEvidence(tampered, cases)
    expect(r.reproducible).toBe(false)
  })
})

// ── P3: cycle trace ───────────────────────────────────────────────────────────

describe('CP-073 P3 — cycle trace', () => {
  it('P3-cycleTrace-present: each step has a cycleTrace array', () => {
    const ev = doubleBufferMvm(makeRuns(3), 'wrap', { at: AT })
    for (const s of ev.steps) {
      expect(Array.isArray(s.cycleTrace)).toBe(true)
    }
  })

  it('P3-cycleTrace-non-empty: cycleTrace has at least one entry per step', () => {
    const ev = doubleBufferMvm(makeRuns(2), 'wrap', { at: AT })
    for (const s of ev.steps) {
      expect(s.cycleTrace.length).toBeGreaterThan(0)
    }
  })

  it('P3-cycleTrace-entry-shape: each entry has cycle, activeFsm, loadFsm', () => {
    const ev = doubleBufferMvm(makeRuns(2), 'wrap', { at: AT })
    for (const s of ev.steps) {
      for (const entry of s.cycleTrace) {
        expect(typeof entry.cycle).toBe('number')
        expect(typeof entry.activeFsm).toBe('string')
        expect(typeof entry.loadFsm).toBe('string')
      }
    }
  })

  it('P3-cycleTrace-valid-fsm-states: FSM states are valid enum values', () => {
    const valid = new Set(['IDLE', 'LOADING', 'READY', 'RUNNING', 'DONE'])
    const ev = doubleBufferMvm(makeRuns(2), 'wrap', { at: AT })
    for (const s of ev.steps) {
      for (const entry of s.cycleTrace) {
        expect(valid.has(entry.activeFsm)).toBe(true)
        expect(valid.has(entry.loadFsm)).toBe(true)
      }
    }
  })

  it('P3-cycleTrace-monotone-cycles: cycle numbers are non-decreasing within a step', () => {
    const ev = doubleBufferMvm(makeRuns(3), 'wrap', { at: AT })
    for (const s of ev.steps) {
      for (let i = 1; i < s.cycleTrace.length; i++) {
        expect(s.cycleTrace[i].cycle).toBeGreaterThanOrEqual(s.cycleTrace[i - 1].cycle)
      }
    }
  })

  it('P3-run1-trace-has-running-overlap: run 1 trace contains RUNNING active + LOADING load', () => {
    const ev = doubleBufferMvm(makeRuns(3, 4, 4), 'wrap', { at: AT })
    const trace1 = ev.steps[1].cycleTrace
    const hasOverlap = trace1.some(e => e.activeFsm === 'RUNNING' && e.loadFsm === 'LOADING')
    expect(hasOverlap).toBe(true)
  })
})

// ── P4: overlap correctness ───────────────────────────────────────────────────

describe('CP-073 P4 — overlap correctness from stepped FSM', () => {
  it('P4-run0-parallelLoadCycles-zero: run 0 parallelLoadCycles = 0', () => {
    const ev = doubleBufferMvm(makeRuns(3), 'wrap', { at: AT })
    expect(ev.steps[0].parallelLoadCycles).toBe(0)
  })

  it('P4-run1-parallelLoadCycles-positive: run 1 parallelLoadCycles > 0', () => {
    const ev = doubleBufferMvm(makeRuns(3, 4, 4), 'wrap', { at: AT })
    expect(ev.steps[1].parallelLoadCycles).toBeGreaterThan(0)
  })

  it('P4-parallelLoadCycles-equals-overlapCycles: parallelLoadCycles = bankState.overlapCycles', () => {
    const ev = doubleBufferMvm(makeRuns(4), 'wrap', { at: AT })
    for (const s of ev.steps) {
      expect(s.parallelLoadCycles).toBe(s.bankState.overlapCycles)
    }
  })

  it('P4-totalParallelLoadCycles-sum: totalParallelLoadCycles = sum of step parallelLoadCycles', () => {
    const ev = doubleBufferMvm(makeRuns(4), 'wrap', { at: AT })
    const sum = ev.steps.reduce((acc, s) => acc + s.parallelLoadCycles, 0)
    expect(ev.totalParallelLoadCycles).toBe(sum)
  })

  it('P4-reproduce-self-consistent: reproduceDoubleBufferMvmEvidence reproduces', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0xC073_0003 })
    const ev = doubleBufferMvm(cases, 'wrap', { at: AT })
    const r = reproduceDoubleBufferMvmEvidence(ev, cases)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P4-fingerprint-bound-inputHash: changing inputHash changes fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      doubleBufSwEvidence: {
        ...e1.doubleBufSwEvidence,
        steps: e1.doubleBufSwEvidence.steps.map((s, i) =>
          i === 0 ? { ...s, inputHash: 'b'.repeat(64) } : s
        ),
      },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })
})

// ── P5: V2 RTL runner ─────────────────────────────────────────────────────────

describe('CP-073 P5 — V2 RTL runner shape and guards', () => {
  let result: ReturnType<typeof runRtlDoubleBufferVectorComparisonV2>

  beforeAll(() => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0xC073_0004 })
    result = runRtlDoubleBufferVectorComparisonV2(
      cases.map(c => ({ name: c.name, W: c.W, x: c.x })),
      'wrap', RTL_DIR,
    )
  }, 180_000)

  it('P5-result-is-object: returns an object', () => {
    expect(result).toBeDefined()
    expect(typeof result).toBe('object')
  })

  it('P5-result-shape: has all required fields', () => {
    expect(typeof result.ran).toBe('boolean')
    expect(typeof result.passed).toBe('boolean')
    expect(typeof result.output).toBe('string')
    expect(typeof result.runsAttempted).toBe('number')
    expect(typeof result.rowComparisons).toBe('number')
    expect(typeof result.vectorHash).toBe('string')
    expect(typeof result.tbSourceHash).toBe('string')
    expect(typeof result.overlapCycles).toBe('number')
    expect(typeof result.depHashes).toBe('object')
    expect(typeof result.configHash).toBe('string')
    expect(typeof result.tbConfig).toBe('object')
    expect('blocker' in result).toBe(true)
    expect('failureKind' in result).toBe(true)
  })

  it('P5-depHashes-present: depHashes has entries for all RTL deps', () => {
    expect(Object.keys(result.depHashes).length).toBeGreaterThan(0)
    expect('goga_double_buffer_accelerator.sv' in result.depHashes).toBe(true)
  })

  it('P5-configHash-is-sha256: configHash is a 64-char hex string', () => {
    expect(result.configHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('P5-tbConfig-shape: tbConfig has rows, cols, saturate', () => {
    expect(typeof result.tbConfig.rows).toBe('number')
    expect(typeof result.tbConfig.cols).toBe('number')
    expect(result.tbConfig.saturate === 0 || result.tbConfig.saturate === 1).toBe(true)
  })

  it('P5-no-fabrication: ran=false implies passed=false', () => {
    if (!result.ran) {
      expect(result.passed).toBe(false)
      expect(result.blocker).toBeTruthy()
    }
  })

  it('P5-ran-and-passed: when toolchain present, ran=true and passed=true', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) {
      expect(result.ran).toBe(false)
      return
    }
    expect(result.ran).toBe(true)
    expect(result.passed).toBe(true)
  })

  it('P5-overlapCycles-non-negative: overlapCycles >= 0', () => {
    expect(result.overlapCycles).toBeGreaterThanOrEqual(0)
  })
})

// ── P6: HardwareEvidence v2 field ─────────────────────────────────────────────

describe('CP-073 P6 — HardwareEvidence v0.38.0 and doubleBufVecRtlV2Evidence', () => {
  it('P6-version-is-0.38.0: HARDWARE_HARNESS_VERSION is exactly 0.38.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.38.0')
  })

  it('P6-hw-evidence-has-v2-field: HardwareEvidence has doubleBufVecRtlV2Evidence', () => {
    const e = buildHardwareEvidence(FAST)
    expect('doubleBufVecRtlV2Evidence' in e).toBe(true)
    expect(typeof e.doubleBufVecRtlV2Evidence).toBe('object')
  })

  it('P6-v2-not-ran-without-run: doubleBufVecRtlV2Evidence.ran=false without runSimulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.doubleBufVecRtlV2Evidence.ran).toBe(false)
    expect(e.doubleBufVecRtlV2Evidence.passed).toBe(false)
  })

  it('P6-v2-depHashes-present: depHashes populated even without simulation', () => {
    const e = buildHardwareEvidence(FAST)
    expect(Object.keys(e.doubleBufVecRtlV2Evidence.depHashes).length).toBeGreaterThan(0)
  })

  it('P6-v2-configHash-is-sha256: configHash is a 64-char hex string', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.doubleBufVecRtlV2Evidence.configHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('P6-fingerprint-bound-v2-ran: changing v2 ran changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      doubleBufVecRtlV2Evidence: { ...e1.doubleBufVecRtlV2Evidence, ran: !e1.doubleBufVecRtlV2Evidence.ran },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P6-fingerprint-bound-v2-overlapCycles: changing overlapCycles changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      doubleBufVecRtlV2Evidence: { ...e1.doubleBufVecRtlV2Evidence, overlapCycles: e1.doubleBufVecRtlV2Evidence.overlapCycles + 1 },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P6-fingerprint-bound-v2-configHash: changing configHash changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = {
      ...e1,
      doubleBufVecRtlV2Evidence: { ...e1.doubleBufVecRtlV2Evidence, configHash: 'c'.repeat(64) },
    }
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P6-hw-evidence-reproduces: hw evidence reproduces at v0.38.0', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.harnessVersion).toBe('0.38.0')
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P6-fabrication-guard: v2 passed=true with ran=false rejected by reproduce', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = {
      ...e,
      doubleBufVecRtlV2Evidence: { ...e.doubleBufVecRtlV2Evidence, passed: true },
    }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('doubleBufVecRtlV2Evidence'))).toBe(true)
  })

  it('P6-tamper-v2-rowComparisons-detected: altering rowComparisons breaks fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = {
      ...e,
      doubleBufVecRtlV2Evidence: { ...e.doubleBufVecRtlV2Evidence, rowComparisons: e.doubleBufVecRtlV2Evidence.rowComparisons + 99 },
    }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
  })
})
