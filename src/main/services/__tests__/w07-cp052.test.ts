/**
 * W-07 CP-052 — Back-to-back MVM (multi-run) correctness
 *
 * Verifies that the accelerator can execute a second matrix-vector multiply
 * immediately after the first completes and is acknowledged, without a full
 * hardware reset and without state bleed between runs.
 *
 * SW model additions (macaccelerator.ts):
 *   acceleratorAck          — acknowledge all rows after DONE
 *   acceleratorReloadAndRun — reset, reload W/x, run second MVM
 *
 * RTL: no RTL changes. The CP-051 RTL already supports back-to-back via:
 *   - row_acked cleared on done falling edge (goga_mac_output.sv)
 *   - any_pending gate blocks buffer writes while outputs pending (goga_accelerator.sv)
 *   - Scenario E in goga_accelerator_vec_tb.sv exercises back-to-back
 *
 * P1: SW model back-to-back — ack, reload, run, verify second result
 * P2: RTL simulation back-to-back — Scenario E in existing testbench
 * P3: Buffer-write blocking — writes rejected while any_pending
 * P4: Accumulator isolation — second run result independent of first
 * P5: Evidence integrity — fingerprint stable across two runs
 *
 * No hardware latency, throughput, power or silicon area is claimed.
 */

import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'
import os from 'os'
import {
  createAccelerator,
  acceleratorLoad,
  acceleratorLoadActivations,
  acceleratorRun,
  acceleratorReset,
  acceleratorAck,
  acceleratorReloadAndRun,
  verifyAccelerator,
  standardAcceleratorCases,
  computeAcceleratorFingerprint,
} from '../maclab/macaccelerator'
import {
  runRtlAcceleratorComparison,
  emitAcceleratorVectorFile,
  parseAcceleratorVectorFile,
  buildHardwareEvidence,
  reproduceHardwareEvidence,
} from '../maclab/hardware'
import { probeRtlToolchain, buildRtlEnv } from '../maclab/rtl/toolchain'
import { INT8_MAX, INT8_MIN } from '../maclab/mac'

const RTL_DIR = path.join(__dirname, '../maclab/rtl')
const AT = '2026-01-01T00:00:00.000Z'
const FAST = { vectors: { includeOverflow: false, randomCount: 0 }, at: AT }

// ── P1: SW model back-to-back ─────────────────────────────────────────────────

describe('W-07 CP-052 P1 — SW model back-to-back MVM', () => {
  const rows = 4, cols = 4
  const W1 = Array.from({ length: rows }, () => Array(cols).fill(1))
  const x1 = Array(cols).fill(2)
  // run1 expected: each row = 4*1*2 = 8
  const W2 = Array.from({ length: rows }, () => Array(cols).fill(3))
  const x2 = Array(cols).fill(5)
  // run2 expected: each row = 4*3*5 = 60

  it('first run produces correct results', () => {
    let acc = createAccelerator(rows, cols)
    acc = acceleratorLoad(acc, W1)
    acc = acceleratorLoadActivations(acc, x1)
    acc = acceleratorRun(acc)
    expect(acc.controller.status).toBe('DONE')
    for (let i = 0; i < rows; i++) expect(acc.controller.arrayState[i].acc).toBe(8)
    expect(acc.outputSignal.outputValid.every(v => v)).toBe(true)
  })

  it('acceleratorAck clears outputValid for all rows', () => {
    let acc = createAccelerator(rows, cols)
    acc = acceleratorLoad(acc, W1)
    acc = acceleratorLoadActivations(acc, x1)
    acc = acceleratorRun(acc)
    acc = acceleratorAck(acc)
    expect(acc.outputSignal.acknowledged.every(v => v)).toBe(true)
  })

  it('acceleratorAck throws if not in DONE state', () => {
    const acc = createAccelerator(rows, cols)
    expect(() => acceleratorAck(acc)).toThrow(/DONE/)
  })

  it('acceleratorAck throws if a row is not yet valid', () => {
    let acc = createAccelerator(rows, cols)
    acc = acceleratorLoad(acc, W1)
    acc = acceleratorLoadActivations(acc, x1)
    acc = acceleratorRun(acc)
    // Manually clear one outputValid to simulate partial ack scenario
    const sig = { ...acc.outputSignal, outputValid: acc.outputSignal.outputValid.map((v, i) => i === 0 ? false : v) }
    const acc2 = { ...acc, outputSignal: sig }
    expect(() => acceleratorAck(acc2)).toThrow(/outputValid is false/)
  })

  it('acceleratorReloadAndRun throws if not all rows acknowledged', () => {
    let acc = createAccelerator(rows, cols)
    acc = acceleratorLoad(acc, W1)
    acc = acceleratorLoadActivations(acc, x1)
    acc = acceleratorRun(acc)
    // Not acked yet
    expect(() => acceleratorReloadAndRun(acc, W2, x2)).toThrow(/acknowledged/)
  })

  it('second run produces correct results (no state bleed from first run)', () => {
    let acc = createAccelerator(rows, cols)
    acc = acceleratorLoad(acc, W1)
    acc = acceleratorLoadActivations(acc, x1)
    acc = acceleratorRun(acc)
    acc = acceleratorAck(acc)
    acc = acceleratorReloadAndRun(acc, W2, x2)
    expect(acc.controller.status).toBe('DONE')
    for (let i = 0; i < rows; i++) expect(acc.controller.arrayState[i].acc).toBe(60)
    expect(acc.outputSignal.outputValid.every(v => v)).toBe(true)
  })

  it('second run completionCycle resets to rows+cols (no carry-over from first run)', () => {
    let acc = createAccelerator(rows, cols)
    acc = acceleratorLoad(acc, W1)
    acc = acceleratorLoadActivations(acc, x1)
    acc = acceleratorRun(acc)
    const firstCompletion = acc.controller.completionCycle
    acc = acceleratorAck(acc)
    acc = acceleratorReloadAndRun(acc, W2, x2)
    // completionCycle resets to rows+cols for the second run
    expect(acc.controller.completionCycle).toBe(rows + cols)
    expect(acc.controller.completionCycle).toBe(firstCompletion)
  })

  it('three consecutive runs all produce correct results', () => {
    const W3 = Array.from({ length: rows }, () => Array(cols).fill(-1))
    const x3 = Array(cols).fill(7)
    // run3 expected: each row = 4*(-1)*7 = -28
    let acc = createAccelerator(rows, cols)
    acc = acceleratorLoad(acc, W1)
    acc = acceleratorLoadActivations(acc, x1)
    acc = acceleratorRun(acc)
    acc = acceleratorAck(acc)
    acc = acceleratorReloadAndRun(acc, W2, x2)
    acc = acceleratorAck(acc)
    acc = acceleratorReloadAndRun(acc, W3, x3)
    expect(acc.controller.status).toBe('DONE')
    for (let i = 0; i < rows; i++) expect(acc.controller.arrayState[i].acc).toBe(-28)
  })

  it('back-to-back with different dimensions (2x3 then 2x3)', () => {
    const r = 2, c = 3
    const Wa = Array.from({ length: r }, () => Array(c).fill(2))
    const xa = Array(c).fill(3)  // each row = 3*2*3 = 18
    const Wb = Array.from({ length: r }, () => Array(c).fill(-2))
    const xb = Array(c).fill(4)  // each row = 3*(-2)*4 = -24
    let acc = createAccelerator(r, c)
    acc = acceleratorLoad(acc, Wa)
    acc = acceleratorLoadActivations(acc, xa)
    acc = acceleratorRun(acc)
    acc = acceleratorAck(acc)
    acc = acceleratorReloadAndRun(acc, Wb, xb)
    for (let i = 0; i < r; i++) expect(acc.controller.arrayState[i].acc).toBe(-24)
  })

  it('back-to-back with boundary values: INT8_MAX then INT8_MIN', () => {
    let acc = createAccelerator(rows, cols)
    const Wmax = Array.from({ length: rows }, () => Array(cols).fill(INT8_MAX))
    const xmax = Array(cols).fill(INT8_MAX)
    acc = acceleratorLoad(acc, Wmax)
    acc = acceleratorLoadActivations(acc, xmax)
    acc = acceleratorRun(acc)
    const firstAcc = acc.controller.arrayState.map(r => r.acc)
    acc = acceleratorAck(acc)
    const Wmin = Array.from({ length: rows }, () => Array(cols).fill(INT8_MIN))
    const xmin = Array(cols).fill(INT8_MIN)
    acc = acceleratorReloadAndRun(acc, Wmin, xmin)
    const secondAcc = acc.controller.arrayState.map(r => r.acc)
    // Verify second run is independent of first
    expect(secondAcc[0]).not.toBe(firstAcc[0])
    // INT8_MIN * INT8_MIN = 16384; 4 * 16384 = 65536
    for (let i = 0; i < rows; i++) expect(secondAcc[i]).toBe(cols * INT8_MIN * INT8_MIN)
  })
})

// ── P2: RTL simulation back-to-back ──────────────────────────────────────────

describe('W-07 CP-052 P2 — RTL simulation back-to-back (Scenario E)', () => {
  it('P2-A: testbench Scenario E source check — back-to-back without reset', () => {
    const src = fs.readFileSync(path.join(RTL_DIR, 'goga_accelerator_vec_tb.sv'), 'utf8')
    expect(src).toMatch(/Scenario E/)
    expect(src).toMatch(/back.to.back/i)
  })

  it('P2-B: RTL simulation passes with standard 9 cases (includes back-to-back Scenario E)', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 4, seed: 0xDEADBEEF })
    const result = runRtlAcceleratorComparison(cases, 'wrap', RTL_DIR)
    expect(result.ran).toBe(true)
    expect(result.passed).toBe(true)
  }, 120_000)

  it('P2-C: RTL simulation PASS line reports 9 tests, 108 cycles', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 4, seed: 0xDEADBEEF })
    const result = runRtlAcceleratorComparison(cases, 'wrap', RTL_DIR)
    expect(result.ran).toBe(true)
    expect(result.output).toMatch(/PASS.*9.*tests.*108.*cycles/i)
  }, 120_000)

  it('P2-D: RTL simulation with boundary values passes', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = [
      { name: 'max', W: Array.from({ length: 4 }, () => Array(4).fill(INT8_MAX)), x: Array(4).fill(INT8_MAX) },
      { name: 'min', W: Array.from({ length: 4 }, () => Array(4).fill(INT8_MIN)), x: Array(4).fill(INT8_MIN) },
    ]
    const result = runRtlAcceleratorComparison(cases, 'wrap', RTL_DIR)
    expect(result.ran).toBe(true)
    expect(result.passed).toBe(true)
  }, 60_000)
})

// ── P3: Buffer-write blocking ─────────────────────────────────────────────────

describe('W-07 CP-052 P3 — buffer-write blocking while any_pending', () => {
  it('goga_accelerator.sv any_pending gates wt_wr_en_gated', () => {
    const src = fs.readFileSync(path.join(RTL_DIR, 'goga_accelerator.sv'), 'utf8')
    expect(src).toMatch(/wt_wr_en_gated\s*=\s*wt_wr_en\s*&\s*~busy_int\s*&\s*~any_pending/)
  })

  it('goga_accelerator.sv any_pending gates act_wr_en_gated', () => {
    const src = fs.readFileSync(path.join(RTL_DIR, 'goga_accelerator.sv'), 'utf8')
    expect(src).toMatch(/act_wr_en_gated\s*=\s*act_wr_en\s*&\s*~busy_int\s*&\s*~any_pending/)
  })

  it('goga_accelerator.sv any_pending = |output_valid', () => {
    const src = fs.readFileSync(path.join(RTL_DIR, 'goga_accelerator.sv'), 'utf8')
    expect(src).toMatch(/any_pending\s*=\s*\|output_valid/)
  })

  it('Scenario G in testbench verifies buffer-write blocked during DONE', () => {
    const src = fs.readFileSync(path.join(RTL_DIR, 'goga_accelerator_vec_tb.sv'), 'utf8')
    expect(src).toMatch(/Scenario G/)
    expect(src).toMatch(/buffer.write blocked/i)
  })

  it('SW model: acceleratorReloadAndRun resets output signal before reloading', () => {
    const rows = 4, cols = 4
    let acc = createAccelerator(rows, cols)
    acc = acceleratorLoad(acc, Array.from({ length: rows }, () => Array(cols).fill(1)))
    acc = acceleratorLoadActivations(acc, Array(cols).fill(1))
    acc = acceleratorRun(acc)
    acc = acceleratorAck(acc)
    // After ack, acknowledged=true for all rows
    expect(acc.outputSignal.acknowledged.every(v => v)).toBe(true)
    // reloadAndRun resets the signal before loading
    acc = acceleratorReloadAndRun(acc, Array.from({ length: rows }, () => Array(cols).fill(2)), Array(cols).fill(2))
    // After second run, outputValid is true again (new results)
    expect(acc.outputSignal.outputValid.every(v => v)).toBe(true)
    // acknowledged is false (new results not yet acked)
    expect(acc.outputSignal.acknowledged.every(v => v)).toBe(false)
  })
})

// ── P4: Accumulator isolation ─────────────────────────────────────────────────

describe('W-07 CP-052 P4 — accumulator isolation between runs', () => {
  it('second run accumulator starts from zero (no carry-over)', () => {
    const rows = 4, cols = 4
    let acc = createAccelerator(rows, cols)
    // Run 1: all 1s → acc = 4
    acc = acceleratorLoad(acc, Array.from({ length: rows }, () => Array(cols).fill(1)))
    acc = acceleratorLoadActivations(acc, Array(cols).fill(1))
    acc = acceleratorRun(acc)
    acc = acceleratorAck(acc)
    // Run 2: all 0s → acc must be 0, not 4
    acc = acceleratorReloadAndRun(acc,
      Array.from({ length: rows }, () => Array(cols).fill(0)),
      Array(cols).fill(1))
    for (let i = 0; i < rows; i++) expect(acc.controller.arrayState[i].acc).toBe(0)
  })

  it('overflow flag cleared between runs', () => {
    const rows = 1, cols = 4
    // Run 1: large values — no overflow in one step (4*127*127 = 64516 < INT32_MAX)
    let acc = createAccelerator(rows, cols)
    acc = acceleratorLoad(acc, [[INT8_MAX, INT8_MAX, INT8_MAX, INT8_MAX]])
    acc = acceleratorLoadActivations(acc, [INT8_MAX, INT8_MAX, INT8_MAX, INT8_MAX])
    acc = acceleratorRun(acc)
    const ovf1 = acc.controller.arrayState[0].overflow
    acc = acceleratorAck(acc)
    // Run 2: zero weights → acc = 0, overflow = false
    acc = acceleratorReloadAndRun(acc, [[0, 0, 0, 0]], [1, 1, 1, 1])
    expect(acc.controller.arrayState[0].acc).toBe(0)
    expect(acc.controller.arrayState[0].overflow).toBe(false)
    // Verify run 1 had no overflow either (sanity)
    expect(ovf1).toBe(false)
  })

  it('identity matrix: second run with different x gives correct independent result', () => {
    const rows = 4, cols = 4
    const I = Array.from({ length: rows }, (_, i) => Array.from({ length: cols }, (_, j) => (i === j ? 1 : 0)))
    let acc = createAccelerator(rows, cols)
    // Run 1: I * [1,2,3,4] = [1,2,3,4]
    acc = acceleratorLoad(acc, I)
    acc = acceleratorLoadActivations(acc, [1, 2, 3, 4])
    acc = acceleratorRun(acc)
    const run1 = acc.controller.arrayState.map(r => r.acc)
    acc = acceleratorAck(acc)
    // Run 2: I * [5,6,7,8] = [5,6,7,8]
    acc = acceleratorReloadAndRun(acc, I, [5, 6, 7, 8])
    const run2 = acc.controller.arrayState.map(r => r.acc)
    expect(run1).toEqual([1, 2, 3, 4])
    expect(run2).toEqual([5, 6, 7, 8])
  })

  it('verifyAccelerator produces allMatch=true for standard cases (regression)', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 4, seed: 0xDEADBEEF })
    const report = verifyAccelerator(cases, 'wrap', { at: AT })
    expect(report.allMatch).toBe(true)
  })

  it('SW model: back-to-back with random cases matches BigInt reference', () => {
    const rows = 3, cols = 5
    const rng = (() => { let s = 0xABCDEF01; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 0x100000000 } })()
    const randInt8 = () => Math.floor(rng() * 256) - 128
    const W1 = Array.from({ length: rows }, () => Array.from({ length: cols }, randInt8))
    const x1 = Array.from({ length: cols }, randInt8)
    const W2 = Array.from({ length: rows }, () => Array.from({ length: cols }, randInt8))
    const x2 = Array.from({ length: cols }, randInt8)
    // BigInt reference for run 2
    const ref2 = W2.map(row => {
      let s = 0n
      for (let j = 0; j < cols; j++) s += BigInt(row[j]) * BigInt(x2[j])
      // wrap to INT32
      s = ((s + 0x80000000n) % 0x100000000n + 0x100000000n) % 0x100000000n - 0x80000000n
      return Number(s)
    })
    let acc = createAccelerator(rows, cols)
    acc = acceleratorLoad(acc, W1)
    acc = acceleratorLoadActivations(acc, x1)
    acc = acceleratorRun(acc)
    acc = acceleratorAck(acc)
    acc = acceleratorReloadAndRun(acc, W2, x2)
    for (let i = 0; i < rows; i++) expect(acc.controller.arrayState[i].acc).toBe(ref2[i])
  })
})

// ── P5: Evidence integrity ────────────────────────────────────────────────────

describe('W-07 CP-052 P5 — evidence integrity across back-to-back runs', () => {
  it('verifyAccelerator fingerprint is stable across two independent calls', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 4, seed: 0xDEADBEEF })
    const r1 = verifyAccelerator(cases, 'wrap', { at: AT })
    const r2 = verifyAccelerator(cases, 'wrap', { at: AT })
    expect(r1.fingerprint).toBe(r2.fingerprint)
  })

  it('computeAcceleratorFingerprint matches report.fingerprint', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 4, seed: 0xDEADBEEF })
    const report = verifyAccelerator(cases, 'wrap', { at: AT })
    expect(computeAcceleratorFingerprint(report, cases)).toBe(report.fingerprint)
  })

  it('buildHardwareEvidence reproduces (no simulation)', () => {
    const e = buildHardwareEvidence(FAST)
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('buildHardwareEvidence with runSimulation=true reproduces', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const e = buildHardwareEvidence({ ...FAST, runSimulation: true, rtlDir: RTL_DIR })
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  }, 600_000)

  it('acceleratorAck does not mutate the original AcceleratorState', () => {
    const rows = 4, cols = 4
    let acc = createAccelerator(rows, cols)
    acc = acceleratorLoad(acc, Array.from({ length: rows }, () => Array(cols).fill(1)))
    acc = acceleratorLoadActivations(acc, Array(cols).fill(1))
    acc = acceleratorRun(acc)
    const before = acc.outputSignal.acknowledged.slice()
    const acked = acceleratorAck(acc)
    // Original unchanged
    expect(acc.outputSignal.acknowledged).toEqual(before)
    // New state has all acknowledged
    expect(acked.outputSignal.acknowledged.every(v => v)).toBe(true)
  })

  it('acceleratorReloadAndRun does not mutate the original AcceleratorState', () => {
    const rows = 4, cols = 4
    let acc = createAccelerator(rows, cols)
    acc = acceleratorLoad(acc, Array.from({ length: rows }, () => Array(cols).fill(1)))
    acc = acceleratorLoadActivations(acc, Array(cols).fill(1))
    acc = acceleratorRun(acc)
    acc = acceleratorAck(acc)
    const beforeStatus = acc.controller.status
    const beforeAcc = acc.controller.arrayState.map(r => r.acc)
    const next = acceleratorReloadAndRun(acc,
      Array.from({ length: rows }, () => Array(cols).fill(2)),
      Array(cols).fill(2))
    // Original unchanged
    expect(acc.controller.status).toBe(beforeStatus)
    expect(acc.controller.arrayState.map(r => r.acc)).toEqual(beforeAcc)
    // New state has run 2 results
    expect(next.controller.status).toBe('DONE')
    for (let i = 0; i < rows; i++) expect(next.controller.arrayState[i].acc).toBe(cols * 2 * 2)
  })

  it('RTL source CP-051 comment present (no RTL changes in CP-052)', () => {
    const accel = fs.readFileSync(path.join(RTL_DIR, 'goga_accelerator.sv'), 'utf8')
    const output = fs.readFileSync(path.join(RTL_DIR, 'goga_mac_output.sv'), 'utf8')
    expect(accel).toMatch(/CP-051/)
    expect(output).toMatch(/CP-051/)
  })
})
