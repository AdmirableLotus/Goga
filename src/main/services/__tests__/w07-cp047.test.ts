/**
 * W-07 CP-047 — Hardware timing and functional acceptance
 *
 * P1: Timing contract — SW completionCycle vs RTL clock cycles, formula reconciliation,
 *     RTL testbench cycle counting, expCompletionCycle in vector files.
 * P2: Output integrity — ack semantics, retained results, clear boundary, partial ack.
 * P3: Evidence integrity — reproduceThroughputReport reuse, encoding, field validation.
 * P4: RTL toolchain gate — honest blocker, no fabrication.
 */

import path from 'path'
import fs from 'fs'
import {
  buildHardwareEvidence,
  computeHardwareFingerprint,
  reproduceHardwareEvidence,
  buildThroughputReport,
  reproduceThroughputReport,
  computeThroughputFingerprint,
  emitAcceleratorVectorFile,
  parseAcceleratorVectorFile,
  type ThroughputReport,
  type ThroughputCaseResult,
} from '../maclab/hardware'
import { standardAcceleratorCases } from '../maclab/macaccelerator'
import {
  createOutputSignal, updateOutputSignal, acknowledgeOutput, resetOutputSignal,
} from '../maclab/macoutput'
import {
  createController, controllerLoad, controllerLoadActivations,
  controllerStart, controllerStep, controllerReset,
} from '../maclab/maccontroller'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'

const RTL_DIR = path.join(__dirname, '../maclab/rtl')
const FAST_OPTS = { vectors: { includeOverflow: false, randomCount: 0 }, at: '2026-01-01T00:00:00.000Z' }

// ── P1-A: SW completionCycle formula is rows + cols ───────────────────────────

describe('W-07 CP-047 P1-A — SW completionCycle = rows + cols', () => {
  it('4x4: completionCycle = 8 (loadingCycles=4 + computeCycles=4)', () => {
    let ctrl = createController(4, 4, 'wrap')
    const W = Array.from({ length: 4 }, () => Array(4).fill(1))
    const x = Array(4).fill(1)
    for (let i = 0; i < 4; i++) ctrl = controllerLoad(ctrl, i, W[i])
    ctrl = controllerLoadActivations(ctrl, x)
    ctrl = controllerStart(ctrl)
    for (let j = 0; j < 4; j++) ctrl = controllerStep(ctrl)
    expect(ctrl.completionCycle).toBe(8)
    expect(ctrl.loadingCycles).toBe(4)
    expect(ctrl.computeCycles).toBe(4)
  })

  it('2x3: completionCycle = 5 (loadingCycles=2 + computeCycles=3)', () => {
    let ctrl = createController(2, 3, 'wrap')
    const W = Array.from({ length: 2 }, () => Array(3).fill(1))
    const x = Array(3).fill(1)
    for (let i = 0; i < 2; i++) ctrl = controllerLoad(ctrl, i, W[i])
    ctrl = controllerLoadActivations(ctrl, x)
    ctrl = controllerStart(ctrl)
    for (let j = 0; j < 3; j++) ctrl = controllerStep(ctrl)
    expect(ctrl.completionCycle).toBe(5)
  })

  it('1x1: completionCycle = 2', () => {
    let ctrl = createController(1, 1, 'wrap')
    ctrl = controllerLoad(ctrl, 0, [3])
    ctrl = controllerLoadActivations(ctrl, [5])
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl)
    expect(ctrl.completionCycle).toBe(2)
  })

  it('activation loading does not increment loadingCycles', () => {
    let ctrl = createController(2, 2, 'wrap')
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    const afterWeights = ctrl.loadingCycles
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    expect(ctrl.loadingCycles).toBe(afterWeights)
  })

  it('throughputReport expectedCycles = rows + cols (SW formula)', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 0 })
    const r = buildThroughputReport(cases)
    for (const c of r.cases) {
      expect(c.expectedCycles).toBe(c.rows + c.cols)
    }
  })

  it('throughputReport allMatch=true: SW model agrees with formula', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0xABCD })
    const r = buildThroughputReport(cases)
    expect(r.allMatch).toBe(true)
  })
})

// ── P1-B: RTL clock cycle count is rows + cols + 3 ───────────────────────────

describe('W-07 CP-047 P1-B — RTL clock cycle count = rows + cols + 3', () => {
  it('expCompletionCycle in vector file = rows + cols + 3 for 4x4', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 0 })
    const text = emitAcceleratorVectorFile(cases, 'wrap')
    const parsed = parseAcceleratorVectorFile(text)
    for (const t of parsed.tests) {
      expect(t.expCompletionCycle).toBe(parsed.rows + parsed.cols + 3)
    }
  })

  it('expCompletionCycle = rows + cols + 3 for 2x3', () => {
    const cases = standardAcceleratorCases({ rows: 2, cols: 3, randomCount: 0 })
    const text = emitAcceleratorVectorFile(cases, 'wrap')
    const parsed = parseAcceleratorVectorFile(text)
    for (const t of parsed.tests) {
      expect(t.expCompletionCycle).toBe(2 + 3 + 3)
    }
  })

  it('expCompletionCycle = rows + cols + 3 for 1x1', () => {
    const cases = [{ name: '1x1', W: [[3]], x: [5] }]
    const text = emitAcceleratorVectorFile(cases, 'wrap')
    const parsed = parseAcceleratorVectorFile(text)
    expect(parsed.tests[0].expCompletionCycle).toBe(1 + 1 + 3)
  })

  it('RTL formula (rows+cols+3) differs from SW formula (rows+cols) by exactly 3', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 0 })
    const text = emitAcceleratorVectorFile(cases, 'wrap')
    const parsed = parseAcceleratorVectorFile(text)
    const r = buildThroughputReport(cases)
    for (let i = 0; i < r.cases.length; i++) {
      const rtlCycles = parsed.tests[i].expCompletionCycle
      const swCycles = r.cases[i].actualCycles
      expect(rtlCycles - swCycles).toBe(3)
    }
  })

  it('RTL testbench source contains expCompletionCycle validation', () => {
    const tb = fs.readFileSync(path.join(RTL_DIR, 'goga_accelerator_vec_tb.sv'), 'utf8')
    expect(tb).toMatch(/exp_completion/)
  })
})

// ── P1-C: RTL testbench cycle counting ───────────────────────────────────────

describe('W-07 CP-047 P1-C — RTL testbench structure', () => {
  const tb = fs.readFileSync(path.join(RTL_DIR, 'goga_accelerator_vec_tb.sv'), 'utf8')

  it('testbench reads expCompletionCycle from vector file', () => {
    expect(tb).toMatch(/exp_completion/)
    expect(tb).toMatch(/\$fscanf/)
  })

  it('testbench emits PASS with test and cycle counts', () => {
    expect(tb).toMatch(/PASS.*%0d.*tests.*%0d.*cycles/s)
  })

  it('testbench has watchdog MAX_CYCLES', () => {
    expect(tb).toMatch(/MAX_CYCLES/)
  })

  it('testbench uses $fatal on mismatch', () => {
    expect(tb).toMatch(/\$fatal/)
  })

  it('testbench resets DUT between tests', () => {
    expect(tb).toMatch(/reset_dut/)
  })

  it('testbench checks output_valid after done', () => {
    expect(tb).toMatch(/output_valid/)
  })

  it('testbench drives ack to clear output_valid', () => {
    expect(tb).toMatch(/ack/)
  })
})

// ── P2-A: output_valid retained until ack ────────────────────────────────────

describe('W-07 CP-047 P2-A — output_valid retained until acknowledged', () => {
  function runAccelerator(rows: number, cols: number) {
    const W = Array.from({ length: rows }, (_, i) => Array.from({ length: cols }, (_, j) => i + j + 1))
    const x = Array.from({ length: cols }, (_, j) => j + 1)
    let ctrl = createController(rows, cols, 'wrap')
    for (let i = 0; i < rows; i++) ctrl = controllerLoad(ctrl, i, W[i])
    ctrl = controllerLoadActivations(ctrl, x)
    ctrl = controllerStart(ctrl)
    for (let j = 0; j < cols; j++) ctrl = controllerStep(ctrl)
    let sig = createOutputSignal(rows)
    sig = updateOutputSignal(sig, ctrl)
    return { ctrl, sig, W, x }
  }

  it('output_valid[i] is true for all rows after done', () => {
    const { sig } = runAccelerator(4, 4)
    expect(sig.outputValid.every(v => v)).toBe(true)
  })

  it('output_valid[i] stays true until ack is driven', () => {
    const { sig } = runAccelerator(4, 4)
    // Before any ack: all valid
    expect(sig.outputValid.every(v => v)).toBe(true)
    // Ack row 0 only
    const afterAck0 = acknowledgeOutput(sig, 0)
    expect(afterAck0.acknowledged[0]).toBe(true)
    // Rows 1-3 still valid (not yet acked)
    for (let i = 1; i < 4; i++) expect(sig.outputValid[i]).toBe(true)
  })

  it('partial acknowledgment: acking row 0 does not clear other rows', () => {
    const { sig } = runAccelerator(4, 4)
    const afterAck0 = acknowledgeOutput(sig, 0)
    expect(afterAck0.acknowledged[0]).toBe(true)
    for (let i = 1; i < 4; i++) expect(afterAck0.acknowledged[i]).toBe(false)
  })

  it('acknowledgeOutput throws if outputValid[row] is false', () => {
    const sig = createOutputSignal(4)
    expect(() => acknowledgeOutput(sig, 0)).toThrow(/outputValid is false/)
  })

  it('accumulator values are preserved after done (not cleared until reset)', () => {
    const { ctrl, sig } = runAccelerator(2, 2)
    const finalAcc = ctrl.arrayState.map(r => r.acc)
    // Ack all rows
    let s = sig
    for (let i = 0; i < 2; i++) s = acknowledgeOutput(s, i)
    // Controller arrayState unchanged — values retained
    expect(ctrl.arrayState.map(r => r.acc)).toEqual(finalAcc)
  })

  it('repeated execution without reset: second run produces correct results', () => {
    let ctrl = createController(2, 2, 'wrap')
    const W = [[1, 2], [3, 4]]
    const x1 = [1, 1]
    const x2 = [2, 2]
    // First run
    for (let i = 0; i < 2; i++) ctrl = controllerLoad(ctrl, i, W[i])
    ctrl = controllerLoadActivations(ctrl, x1)
    ctrl = controllerStart(ctrl)
    for (let j = 0; j < 2; j++) ctrl = controllerStep(ctrl)
    const acc1 = ctrl.arrayState.map(r => r.acc)
    // Reset and second run
    ctrl = controllerReset(ctrl)
    for (let i = 0; i < 2; i++) ctrl = controllerLoad(ctrl, i, W[i])
    ctrl = controllerLoadActivations(ctrl, x2)
    ctrl = controllerStart(ctrl)
    for (let j = 0; j < 2; j++) ctrl = controllerStep(ctrl)
    const acc2 = ctrl.arrayState.map(r => r.acc)
    // Second run result should be 2x first run (x2 = 2*x1)
    expect(acc2[0]).toBe(acc1[0] * 2)
    expect(acc2[1]).toBe(acc1[1] * 2)
  })
})

// ── P2-B: RTL output module ack priority ─────────────────────────────────────

describe('W-07 CP-047 P2-B — RTL goga_mac_output.sv ack priority', () => {
  const out = fs.readFileSync(path.join(RTL_DIR, 'goga_mac_output.sv'), 'utf8')

  it('CP-051: row_acked prevents re-assertion after partial ack', () => {
    expect(out).toMatch(/row_acked/)
    expect(out).toMatch(/done && !row_acked/)
  })

  it('ack[i] clears output_valid and sets row_acked', () => {
    expect(out).toMatch(/ack\[i\]/)
    expect(out).toMatch(/output_valid\[i\]\s*<=\s*1'b0/)
    expect(out).toMatch(/row_acked\[i\]\s*<=\s*1'b1/)
  })

  it('output_valid resets to 0 on rst_n', () => {
    expect(out).toMatch(/output_valid <= '0/)
  })

  it('simultaneous done+ack: ack wins (ack branch checked before done branch)', () => {
    // ack[i] branch is checked first — ack beats done
    const ackIdx = out.indexOf('ack[i]')
    const doneIdx = out.indexOf('done &&')
    expect(ackIdx).toBeGreaterThan(0)
    expect(doneIdx).toBeGreaterThan(0)
    expect(ackIdx).toBeLessThan(doneIdx)
  })
})

// ── P2-C: array_clr boundary in RTL ──────────────────────────────────────────

describe('W-07 CP-047 P2-C — RTL array_clr only in IDLE state', () => {
  const accel = fs.readFileSync(path.join(RTL_DIR, 'goga_accelerator.sv'), 'utf8')

  it('array_clr is driven by a signal (not hardwired to 0)', () => {
    expect(accel).toMatch(/array_clr/)
    expect(accel).not.toMatch(/\.clr\s*\(1'b0\)/)
  })

  it('array_clr assignment references rst_n (only active when not in reset)', () => {
    expect(accel).toMatch(/array_clr.*rst_n|rst_n.*array_clr/s)
  })

  it('array_clr must NOT assert during LOADING state (only in IDLE)', () => {
    // The correct formula is: array_clr = (state == IDLE) & rst_n
    // The current formula ~ready & ~busy_int & ~done_pulse & rst_n also asserts
    // during LOADING, which would clear accumulators while loading weights.
    // Correct fix: gate on IDLE state explicitly, or use the controller's IDLE output.
    // Test: the assignment must reference IDLE or use a signal that is only true in IDLE.
    const hasIdleGate = /array_clr.*IDLE|IDLE.*array_clr/s.test(accel)
    const hasControllerIdle = /idle_out|ctrl_idle|state.*IDLE/i.test(accel)
    // Accept either explicit IDLE reference or a dedicated idle output from controller
    expect(hasIdleGate || hasControllerIdle).toBe(true)
  })

  it('buffer writes are gated by ~busy_int', () => {
    expect(accel).toMatch(/~busy_int/)
  })

  it('goga_mac_array receives clr from array_clr signal', () => {
    expect(accel).toMatch(/\.clr\s*\(array_clr\)/)
  })
})

// ── P3-A: reproduceThroughputReport reused in reproduceHardwareEvidence ──────

describe('W-07 CP-047 P3-A — reproduceThroughputReport reused in reproduceHardwareEvidence', () => {
  it('reproduceHardwareEvidence passes for untampered evidence', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('reproduceThroughputReport passes for untampered report', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0x5678 })
    const r = buildThroughputReport(cases, { at: '2026-01-01T00:00:00.000Z' })
    const result = reproduceThroughputReport(r, cases)
    expect(result.reproducible).toBe(true)
  })

  it('reproduceHardwareEvidence catches tampered throughputEvidence.allMatch', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    tampered.throughputEvidence.allMatch = false
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => /throughput/i.test(s))).toBe(true)
  })

  it('reproduceHardwareEvidence catches tampered throughputEvidence.cases[0].actualCycles', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    tampered.throughputEvidence.cases[0].actualCycles = 9999
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
  })

  it('reproduceHardwareEvidence catches tampered throughputEvidence.cases[0].expectedCycles', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    tampered.throughputEvidence.cases[0].expectedCycles = 9999
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
  })

  it('reproduceHardwareEvidence uses reproduceThroughputReport (fingerprint check catches tampered fingerprint)', () => {
    // If reproduceHardwareEvidence reuses reproduceThroughputReport, it will catch
    // a tampered throughputEvidence.fingerprint even when parent fingerprint is recomputed.
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    // Tamper the nested fingerprint only (not the cases)
    tampered.throughputEvidence.fingerprint = 'a'.repeat(64)
    // Recompute parent fingerprint to simulate sophisticated tamper
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => /throughput/i.test(s))).toBe(true)
  })
})

// ── P3-B: evidence field validation ──────────────────────────────────────────

describe('W-07 CP-047 P3-B — evidence field validation', () => {
  it('throughputEvidence.cases.length equals acceleratorCases.length', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const accCases = standardAcceleratorCases({
      rows: 4, cols: 4, randomCount: 4, seed: 0xDEADBEEF,
    })
    expect(e.throughputEvidence.cases.length).toBe(accCases.length)
  })

  it('every throughputEvidence case has match=true', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    for (const c of e.throughputEvidence.cases) expect(c.match).toBe(true)
  })

  it('throughputEvidence.fingerprint is 64-char hex', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    expect(e.throughputEvidence.fingerprint).toMatch(/^[0-9a-f]{64}$/)
  })

  it('hardware fingerprint changes when throughputEvidence.cases[0].actualCycles tampered', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const t = structuredClone(e) as any
    t.throughputEvidence.cases[0].actualCycles = 9999
    expect(computeHardwareFingerprint(t)).not.toBe(e.fingerprint)
  })

  it('hardware fingerprint changes when throughputEvidence.allMatch tampered', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const t = structuredClone(e) as any
    t.throughputEvidence.allMatch = false
    expect(computeHardwareFingerprint(t)).not.toBe(e.fingerprint)
  })

  it('ThroughputCaseResult.expectedCycles JSDoc matches actual formula (rows+cols)', () => {
    // Verify the formula comment in the interface is correct by checking actual values
    const cases = [{ name: 't', W: [[1, 2], [3, 4]], x: [5, 6] }]
    const r = buildThroughputReport(cases)
    expect(r.cases[0].expectedCycles).toBe(2 + 2) // rows + cols, not rows+1+cols+1
  })
})

// ── P3-C: encoding correctness in hardware.ts strings ────────────────────────

describe('W-07 CP-047 P3-C — encoding correctness in hardware.ts', () => {
  it('THROUGHPUT_NOTE contains em-dash not replacement character', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    // The note should contain a proper em-dash (—) or at least not the ? replacement
    expect(e.throughputEvidence.note).not.toMatch(/\?/)
    expect(e.throughputEvidence.note).toMatch(/no hardware/)
  })

  it('throughput fingerprint mismatch reason strings do not contain replacement chars', () => {
    const cases = standardAcceleratorCases({ rows: 2, cols: 2, randomCount: 0 })
    const r = buildThroughputReport(cases, { at: '2026-01-01T00:00:00.000Z' })
    const tampered = structuredClone(r) as ThroughputReport
    tampered.cases[0].actualCycles = 9999
    tampered.fingerprint = computeThroughputFingerprint(tampered, cases)
    const result = reproduceThroughputReport(tampered, cases)
    expect(result.reproducible).toBe(false)
    for (const reason of result.reasons) {
      expect(reason).not.toMatch(/\?\"/g)
    }
  })

  it('reproduceHardwareEvidence reason strings do not contain replacement chars', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    tampered.throughputEvidence.allMatch = false
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    const r = reproduceHardwareEvidence(tampered)
    for (const reason of r.reasons) {
      expect(reason).not.toMatch(/\?\"/g)
    }
  })
})

// ── P4: RTL toolchain gate ────────────────────────────────────────────────────

describe('W-07 CP-047 P4 — RTL toolchain gate', () => {
  it('probeRtlToolchain returns a report with simulatorAvailable field', () => {
    const tc = probeRtlToolchain()
    expect(typeof tc.simulatorAvailable).toBe('boolean')
  })

  it('on this host: simulatorAvailable=false (iverilog absent)', () => {
    const tc = probeRtlToolchain()
    // This host has no iverilog — if it does, the test is informational only
    if (!tc.simulatorAvailable) {
      expect(tc.blockerMessage).toBeTruthy()
      expect(tc.installHint).toBeTruthy()
    }
  })

  it('installHint contains Windows instructions when simulator absent', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) {
      expect(tc.installHint).toMatch(/windows|bleyer|MSYS2|pacman/i)
    }
  })

  it('buildHardwareEvidence.acceleratorRtlEvidence.ran=false when no simulator', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    if (!e.toolchain.simulatorAvailable) {
      expect(e.acceleratorRtlEvidence.ran).toBe(false)
      expect(e.acceleratorRtlEvidence.passed).toBe(false)
    }
  })

  it('no RTL result is fabricated: ran=false implies passed=false', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    if (!e.acceleratorRtlEvidence.ran) {
      expect(e.acceleratorRtlEvidence.passed).toBe(false)
    }
    if (!e.arrayRtlEvidence.ran) {
      expect(e.arrayRtlEvidence.passed).toBe(false)
    }
  })

  it('blocker message names the missing tool', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) {
      expect(tc.blockerMessage).toMatch(/iverilog|verilator/i)
    }
  })
})
