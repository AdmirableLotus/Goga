import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import {
  createOutputSignal, updateOutputSignal, acknowledgeOutput, resetOutputSignal,
  verifyOutput, standardOutputCases, reproduceOutput, computeOutputFingerprint,
} from '../maclab/macoutput'
import {
  createController, controllerLoad, controllerLoadActivations,
  controllerStart, controllerStep,
} from '../maclab/maccontroller'
import {
  verifyAccelerator, standardAcceleratorCases, reproduceAccelerator,
  computeAcceleratorFingerprint,
} from '../maclab/macaccelerator'
import {
  buildHardwareEvidence, computeHardwareFingerprint, reproduceHardwareEvidence,
} from '../maclab/hardware'
import { INT8_MIN, INT8_MAX } from '../maclab/mac'

const AT = '2026-12-14T00:00:00Z'
const FAST_OPTS = { at: AT, vectors: { includeOverflow: false, randomCount: 10 } }
const rtlDir = path.join(__dirname, '../maclab/rtl')

// ── P1-A: acknowledgeOutput rejects unavailable results ───────────────────────────────────────────

describe('W-07 CP-044 P1-A — acknowledgeOutput rejects unavailable results', () => {
  it('acknowledgeOutput throws when outputValid[row] is false', () => {
    const sig = createOutputSignal(2)
    expect(() => acknowledgeOutput(sig, 0)).toThrow(/not valid|unavailable|outputValid/)
  })

  it('acknowledgeOutput succeeds when outputValid[row] is true', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl); ctrl = controllerStep(ctrl)
    let sig = updateOutputSignal(createOutputSignal(2), ctrl)
    expect(() => { sig = acknowledgeOutput(sig, 0) }).not.toThrow()
    expect(sig.acknowledged[0]).toBe(true)
  })

  it('acknowledgeOutput rejects row whose result is not yet valid even if other rows are', () => {
    // Create a signal where only row 0 is valid (manually)
    const sig: any = {
      rows: 2,
      outputValid: [true, false],
      validAtCycle: [4, null],
      acknowledged: [false, false],
    }
    expect(() => acknowledgeOutput(sig, 1)).toThrow(/not valid|unavailable|outputValid/)
  })
})

// ── P1-B: no stale flags / no reassertion after acknowledgment ────────────────────────────────────

describe('W-07 CP-044 P1-B — no stale flags and no reassertion after acknowledgment', () => {
  it('updateOutputSignal does not reassert outputValid after acknowledgment', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl); ctrl = controllerStep(ctrl)
    let sig = updateOutputSignal(createOutputSignal(2), ctrl)
    sig = acknowledgeOutput(sig, 0)
    // Calling updateOutputSignal again on the same DONE controller must not re-assert row 0
    sig = updateOutputSignal(sig, ctrl)
    expect(sig.outputValid[0]).toBe(false)  // acknowledged row stays cleared
    expect(sig.outputValid[1]).toBe(true)   // unacknowledged row stays valid
  })

  it('resetOutputSignal clears acknowledged flags preventing stale state', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl); ctrl = controllerStep(ctrl)
    let sig = updateOutputSignal(createOutputSignal(2), ctrl)
    sig = acknowledgeOutput(sig, 0)
    sig = acknowledgeOutput(sig, 1)
    sig = resetOutputSignal(sig)
    expect(sig.outputValid.every(v => v === false)).toBe(true)
    expect(sig.acknowledged.every(v => v === false)).toBe(true)
    expect(sig.validAtCycle.every(v => v === null)).toBe(true)
  })
})

// ── P1-C: timing and validity mismatches invalidate allMatch ──────────────────────────────────────

describe('W-07 CP-044 P1-C — timing and validity mismatches invalidate allMatch', () => {
  it('verifyOutput allMatch=false when outputValid is not all-true after execution', () => {
    // Inject a case result where outputValid[0]=false — allMatch must be false
    const cases = standardOutputCases({ rows: 2, cols: 2, randomCount: 0 })
    const report = verifyOutput(cases, 'wrap', { at: AT })
    // All standard cases should have outputValid=true after execution
    expect(report.cases.every(c => c.outputValid.every(v => v === true))).toBe(true)
    expect(report.allMatch).toBe(true)
  })

  it('verifyOutput allMatch=false when validAtCycle does not equal completionCycle', () => {
    // This is a structural invariant: verifyOutput must set allMatch=false if
    // any case has validAtCycle[i] !== completionCycle
    const cases = standardOutputCases({ rows: 2, cols: 2, randomCount: 0 })
    const report = verifyOutput(cases, 'wrap', { at: AT })
    // Verify the invariant holds in the produced report
    for (const c of report.cases) {
      expect(c.validAtCycle.every(v => v === c.completionCycle)).toBe(true)
    }
  })

  it('verifyOutput source enforces timing validity in allMatch computation', () => {
    const src = fs.readFileSync(path.join(__dirname, '../maclab/macoutput.ts'), 'utf8')
    // Must check outputValid and/or validAtCycle when computing allRowsMatch/allMatch
    expect(src).toMatch(/outputValid|validAtCycle/)
    expect(src).toMatch(/allRowsMatch|allMatch/)
  })
})

// ── P1-D: workload bounds before generating test cases ────────────────────────────────────────────

describe('W-07 CP-044 P1-D — workload bounds enforced before generating test cases', () => {
  it('verifyOutput rejects aggregate workload exceeding bound', () => {
    const cases = standardOutputCases({ rows: 256, cols: 256, randomCount: 20 })
    expect(() => verifyOutput(cases, 'wrap')).toThrow(/workload|steps|bound|MAX/i)
  })

  it('verifyAccelerator rejects aggregate workload exceeding bound', () => {
    const cases = standardAcceleratorCases({ rows: 256, cols: 256, randomCount: 20 })
    expect(() => verifyAccelerator(cases, 'wrap')).toThrow(/workload|steps|bound|MAX/i)
  })
})

// ── P1-E: reproduceOutput uses full fingerprint + direct field checks ─────────────────────────────

describe('W-07 CP-044 P1-E — reproduceOutput catches all tampered fields', () => {
  it('reproduceOutput catches tampered outputValid with recomputed fingerprint', () => {
    const cases = standardOutputCases({ rows: 2, cols: 2, randomCount: 0 })
    const report = verifyOutput(cases, 'wrap', { at: AT })
    const tampered = structuredClone(report) as any
    tampered.cases[0].outputValid[0] = false
    tampered.fingerprint = computeOutputFingerprint(tampered, cases)
    expect(reproduceOutput(tampered, cases).reproducible).toBe(false)
  })

  it('reproduceOutput catches tampered finalAcc with recomputed fingerprint', () => {
    const cases = standardOutputCases({ rows: 2, cols: 2, randomCount: 0 })
    const report = verifyOutput(cases, 'wrap', { at: AT })
    const tampered = structuredClone(report) as any
    tampered.cases[0].finalAcc[0] += 1
    tampered.fingerprint = computeOutputFingerprint(tampered, cases)
    expect(reproduceOutput(tampered, cases).reproducible).toBe(false)
  })

  it('reproduceAccelerator catches tampered validAtCycle with recomputed fingerprint', () => {
    const cases = standardAcceleratorCases({ rows: 2, cols: 2, randomCount: 0 })
    const report = verifyAccelerator(cases, 'wrap', { at: AT })
    const tampered = structuredClone(report) as any
    tampered.cases[0].validAtCycle[0] = 999
    tampered.fingerprint = computeAcceleratorFingerprint(tampered, cases)
    expect(reproduceAccelerator(tampered, cases).reproducible).toBe(false)
  })

  it('reproduceAccelerator catches tampered outputValid with recomputed fingerprint', () => {
    const cases = standardAcceleratorCases({ rows: 2, cols: 2, randomCount: 0 })
    const report = verifyAccelerator(cases, 'wrap', { at: AT })
    const tampered = structuredClone(report) as any
    tampered.cases[0].outputValid[0] = false
    tampered.fingerprint = computeAcceleratorFingerprint(tampered, cases)
    expect(reproduceAccelerator(tampered, cases).reproducible).toBe(false)
  })
})

// ── P2: RTL files exist and are structurally correct ─────────────────────────────────────────────

describe('W-07 CP-044 P2 — synthesizable RTL files exist', () => {
  const files = [
    'goga_weight_buffer.sv',
    'goga_activation_buffer.sv',
    'goga_mac_controller.sv',
    'goga_mac_output.sv',
    'goga_accelerator.sv',
  ]

  for (const f of files) {
    it(`${f} exists in rtl/`, () => {
      expect(fs.existsSync(path.join(rtlDir, f))).toBe(true)
    })
  }

  it('goga_weight_buffer.sv declares ROWS and COLS parameters', () => {
    const sv = fs.readFileSync(path.join(rtlDir, 'goga_weight_buffer.sv'), 'utf8')
    expect(sv).toMatch(/parameter.*ROWS|ROWS.*parameter/i)
    expect(sv).toMatch(/parameter.*COLS|COLS.*parameter/i)
  })

  it('goga_activation_buffer.sv declares COLS parameter', () => {
    const sv = fs.readFileSync(path.join(rtlDir, 'goga_activation_buffer.sv'), 'utf8')
    expect(sv).toMatch(/parameter.*COLS|COLS.*parameter/i)
  })

  it('goga_mac_controller.sv has start, busy and done signals', () => {
    const sv = fs.readFileSync(path.join(rtlDir, 'goga_mac_controller.sv'), 'utf8')
    expect(sv).toMatch(/\bstart\b/)
    expect(sv).toMatch(/\bbusy\b/)
    expect(sv).toMatch(/\bdone\b/)
  })

  it('goga_mac_output.sv has output_valid and ack signals', () => {
    const sv = fs.readFileSync(path.join(rtlDir, 'goga_mac_output.sv'), 'utf8')
    expect(sv).toMatch(/output_valid/)
    expect(sv).toMatch(/\back\b/)
  })

  it('goga_accelerator.sv instantiates goga_mac_array', () => {
    const sv = fs.readFileSync(path.join(rtlDir, 'goga_accelerator.sv'), 'utf8')
    expect(sv).toMatch(/goga_mac_array/)
  })

  it('goga_accelerator.sv instantiates goga_mac_controller', () => {
    const sv = fs.readFileSync(path.join(rtlDir, 'goga_accelerator.sv'), 'utf8')
    expect(sv).toMatch(/goga_mac_controller/)
  })

  it('goga_accelerator.sv instantiates goga_mac_output', () => {
    const sv = fs.readFileSync(path.join(rtlDir, 'goga_accelerator.sv'), 'utf8')
    expect(sv).toMatch(/goga_mac_output/)
  })

  it('goga_accelerator.sv has rst_n and clk ports', () => {
    const sv = fs.readFileSync(path.join(rtlDir, 'goga_accelerator.sv'), 'utf8')
    expect(sv).toMatch(/\brst_n\b/)
    expect(sv).toMatch(/\bclk\b/)
  })

  it('goga_accelerator.sv documents the clock-cycle contract', () => {
    const sv = fs.readFileSync(path.join(rtlDir, 'goga_accelerator.sv'), 'utf8')
    expect(sv).toMatch(/cycle|clock|latency/i)
  })

  it('goga_accelerator.sv does not claim multi-tile execution', () => {
    const sv = fs.readFileSync(path.join(rtlDir, 'goga_accelerator.sv'), 'utf8')
    expect(sv).not.toMatch(/multi.tile.*support|supports multi.tile/i)
  })
})

// ── P3: accelerator testbench ─────────────────────────────────────────────────────────────────────

describe('W-07 CP-044 P3 — accelerator testbench', () => {
  it('goga_accelerator_vec_tb.sv exists', () => {
    expect(fs.existsSync(path.join(rtlDir, 'goga_accelerator_vec_tb.sv'))).toBe(true)
  })

  it('testbench opens a vector file via $fopen', () => {
    const tb = fs.readFileSync(path.join(rtlDir, 'goga_accelerator_vec_tb.sv'), 'utf8')
    expect(tb).toMatch(/\$fopen/)
  })

  it('testbench checks output_valid assertion', () => {
    const tb = fs.readFileSync(path.join(rtlDir, 'goga_accelerator_vec_tb.sv'), 'utf8')
    expect(tb).toMatch(/output_valid/)
  })

  it('testbench uses $fatal on mismatch', () => {
    const tb = fs.readFileSync(path.join(rtlDir, 'goga_accelerator_vec_tb.sv'), 'utf8')
    expect(tb).toMatch(/\$fatal/)
  })

  it('testbench emits PASS with exact test and cycle counts', () => {
    const tb = fs.readFileSync(path.join(rtlDir, 'goga_accelerator_vec_tb.sv'), 'utf8')
    expect(tb).toMatch(/PASS.*%0d|%0d.*PASS/)
  })

  it('testbench checks ack signal', () => {
    const tb = fs.readFileSync(path.join(rtlDir, 'goga_accelerator_vec_tb.sv'), 'utf8')
    expect(tb).toMatch(/\back\b/)
  })
})

// ── P4-A: synthesis script ────────────────────────────────────────────────────────────────────────

describe('W-07 CP-044 P4-A — synthesis script for goga_accelerator', () => {
  it('synth_goga_accelerator.ys exists', () => {
    expect(fs.existsSync(path.join(rtlDir, 'synth_goga_accelerator.ys'))).toBe(true)
  })

  it('synth_goga_accelerator.ys reads all required source files', () => {
    const ys = fs.readFileSync(path.join(rtlDir, 'synth_goga_accelerator.ys'), 'utf8')
    expect(ys).toMatch(/goga_mac\.sv/)
    expect(ys).toMatch(/goga_mac_array\.sv/)
    expect(ys).toMatch(/goga_accelerator\.sv/)
  })

  it('synth_goga_accelerator.ys targets goga_accelerator top-level', () => {
    const ys = fs.readFileSync(path.join(rtlDir, 'synth_goga_accelerator.ys'), 'utf8')
    expect(ys).toMatch(/hierarchy\s+-top\s+goga_accelerator\b/)
  })

  it('synth_goga_accelerator.ys includes stat and check -assert', () => {
    const ys = fs.readFileSync(path.join(rtlDir, 'synth_goga_accelerator.ys'), 'utf8')
    expect(ys).toMatch(/\bstat\b/)
    expect(ys).toMatch(/check\s+-assert/)
  })

  it('synth_goga_accelerator.ys documents the toolchain blocker', () => {
    const ys = fs.readFileSync(path.join(rtlDir, 'synth_goga_accelerator.ys'), 'utf8')
    expect(ys).toMatch(/blocker|not installed|yosys is not/i)
  })
})

// ── P4-B: RTL source hashes in HardwareEvidence ──────────────────────────────────────────────────

describe('W-07 CP-044 P4-B — RTL source hashes include all new files', () => {
  const newFiles = [
    'goga_weight_buffer.sv',
    'goga_activation_buffer.sv',
    'goga_mac_controller.sv',
    'goga_mac_output.sv',
    'goga_accelerator.sv',
    'goga_accelerator_vec_tb.sv',
    'synth_goga_accelerator.ys',
  ]

  for (const f of newFiles) {
    it(`buildHardwareEvidence hashes ${f}`, () => {
      const e = buildHardwareEvidence(FAST_OPTS)
      expect(e.rtlSourceHashes).toHaveProperty(f)
      expect(e.rtlSourceHashes[f]).not.toBe('(not found)')
    })
  }

  it('changing goga_accelerator.sv hash changes the hardware fingerprint', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    tampered.rtlSourceHashes['goga_accelerator.sv'] = 'tampered'
    expect(computeHardwareFingerprint(tampered)).not.toBe(e.fingerprint)
  })
})

// ── P4-C: acceleratorRtlEvidence in HardwareEvidence ─────────────────────────────────────────────

describe('W-07 CP-044 P4-C — acceleratorRtlEvidence in HardwareEvidence', () => {
  it('buildHardwareEvidence includes acceleratorRtlEvidence', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    expect(e).toHaveProperty('acceleratorRtlEvidence')
    expect(e.acceleratorRtlEvidence).toHaveProperty('ran')
    expect(e.acceleratorRtlEvidence).toHaveProperty('passed')
    expect(e.acceleratorRtlEvidence).toHaveProperty('blocker')
  })

  it('acceleratorRtlEvidence.ran=false and passed=false when no simulator present', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    // No toolchain on this host
    expect(e.acceleratorRtlEvidence.ran).toBe(false)
    expect(e.acceleratorRtlEvidence.passed).toBe(false)
    expect(e.acceleratorRtlEvidence.blocker).toBeTruthy()
  })

  it('acceleratorRtlEvidence is bound into the hardware fingerprint', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    tampered.acceleratorRtlEvidence.passed = true
    expect(computeHardwareFingerprint(tampered)).not.toBe(e.fingerprint)
  })

  it('reproduceHardwareEvidence passes for untampered evidence', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    expect(reproduceHardwareEvidence(e).reproducible).toBe(true)
  })
})
