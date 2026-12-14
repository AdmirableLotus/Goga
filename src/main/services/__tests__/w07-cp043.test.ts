import { describe, it, expect } from 'vitest'
import {
  createController, controllerLoad, controllerLoadActivations,
  controllerStart, controllerStep, controllerReset, controllerClear,
  verifyController, standardControllerCases,
  computeOutputValidContract,
} from '../maclab/maccontroller'
import {
  createOutputSignal, updateOutputSignal, acknowledgeOutput, resetOutputSignal,
  verifyOutput, standardOutputCases, reproduceOutput, computeOutputFingerprint,
  OUTPUT_MODEL_VERSION,
  type OutputSignal,
} from '../maclab/macoutput'
import {
  createAccelerator, acceleratorLoad, acceleratorLoadActivations,
  acceleratorRun, acceleratorReset,
  verifyAccelerator, standardAcceleratorCases,
  ACCELERATOR_MODEL_VERSION,
} from '../maclab/macaccelerator'
import {
  buildHardwareEvidence, computeHardwareFingerprint, reproduceHardwareEvidence,
} from '../maclab/hardware'
import { INT8_MIN, INT8_MAX } from '../maclab/mac'

const AT = '2026-12-13T00:00:00Z'
const FAST_OPTS = { at: AT, vectors: { includeOverflow: false, randomCount: 10 } }

// ── P1-A: loading order — activations before weights ─────────────────────────────────────────────

describe('W-07 CP-043 P1-A — controller supports activations-before-weights loading order', () => {
  it('loading activations first then all weight rows reaches READY', () => {
    // activations loaded before any weight row — must reach READY once all weights loaded
    let ctrl = createController(2, 2)
    // Load activations first — currently this throws because status is IDLE
    // After fix: activations can be loaded in IDLE if we allow it, OR
    // the fix is: load one weight row first (LOADING), then activations, then remaining rows → READY
    // The spec says "every valid input-loading order" — the natural orders are:
    //   (a) all weights then activations  [already works]
    //   (b) some weights, activations, remaining weights → READY after last weight
    ctrl = controllerLoad(ctrl, 0, [1, 2])          // IDLE→LOADING
    ctrl = controllerLoadActivations(ctrl, [5, 6])   // LOADING, not all weights yet → stays LOADING
    ctrl = controllerLoad(ctrl, 1, [3, 4])           // last weight row → should trigger READY
    expect(ctrl.status).toBe('READY')
  })

  it('loading all weights then activations still reaches READY', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    expect(ctrl.status).toBe('READY')
  })

  it('interleaved loading: w0, act, w1 produces correct result after execution', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl); ctrl = controllerStep(ctrl)
    expect(ctrl.status).toBe('DONE')
    expect(ctrl.arrayState[0].acc).toBe(17)  // 1*5+2*6
    expect(ctrl.arrayState[1].acc).toBe(39)  // 3*5+4*6
  })

  it('activations loaded in LOADING state do not count as a loading cycle', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    const cyclesBefore = ctrl.loadingCycles
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    // Activation loading should not increment loadingCycles
    expect(ctrl.loadingCycles).toBe(cyclesBefore)
  })
})

// ── P1-B: ERROR state behavior and recovery ───────────────────────────────────────────────────────

describe('W-07 CP-043 P1-B — ERROR state behavior and recovery', () => {
  it('controllerReset from ERROR returns to IDLE', () => {
    // Force ERROR by attempting start from IDLE
    let ctrl = createController(2, 2)
    try { ctrl = controllerStart(ctrl) } catch { /* expected */ }
    // Controller should still be in IDLE (start throws, doesn't mutate to ERROR)
    // ERROR is reached via explicit error transition — test reset from a manually set ERROR
    const errCtrl = { ...ctrl, status: 'ERROR' as const }
    const recovered = controllerReset(errCtrl)
    expect(recovered.status).toBe('IDLE')
  })

  it('controllerLoad rejects in ERROR state', () => {
    const ctrl = { ...createController(2, 2), status: 'ERROR' as const }
    expect(() => controllerLoad(ctrl, 0, [1, 2])).toThrow(/ERROR/)
  })

  it('controllerLoadActivations rejects in ERROR state', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    const errCtrl = { ...ctrl, status: 'ERROR' as const }
    expect(() => controllerLoadActivations(errCtrl, [1, 2])).toThrow(/ERROR/)
  })

  it('controllerStart rejects in ERROR state', () => {
    const ctrl = { ...createController(2, 2), status: 'ERROR' as const }
    expect(() => controllerStart(ctrl)).toThrow(/ERROR|must be READY/)
  })
})

// ── P1-C: workload limit in standardControllerCases ──────────────────────────────────────────────

describe('W-07 CP-043 P1-C — standardControllerCases workload limits', () => {
  it('standardControllerCases with large dims and many randoms is bounded by verifyController', () => {
    // 256×256 × (5 fixed + 20 random) = 25 × 65536 = 1.6M > 1M limit
    const cases = standardControllerCases({ rows: 256, cols: 256, randomCount: 20 })
    expect(() => verifyController(cases, 'wrap')).toThrow(/workload|steps|bound|MAX/i)
  })

  it('standardControllerCases with small dims succeeds', () => {
    const cases = standardControllerCases({ rows: 2, cols: 2, randomCount: 2 })
    expect(() => verifyController(cases, 'wrap')).not.toThrow()
  })
})

// ── P1-D: controller state validation before execution ───────────────────────────────────────────

describe('W-07 CP-043 P1-D — controller state validation before execution', () => {
  it('controllerStart rejects when activations not loaded', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    // No activations loaded — status is LOADING not READY
    expect(ctrl.status).toBe('LOADING')
    expect(() => controllerStart(ctrl)).toThrow(/READY|LOADING/)
  })

  it('controllerStart rejects when weights not fully loaded', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    // Only 1 of 2 weight rows loaded — status is LOADING not READY
    expect(ctrl.status).toBe('LOADING')
    expect(() => controllerStart(ctrl)).toThrow(/READY|LOADING/)
  })

  it('controllerStep rejects when DONE', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl); ctrl = controllerStep(ctrl)
    expect(ctrl.status).toBe('DONE')
    expect(() => controllerStep(ctrl)).toThrow(/RUNNING|not running/)
  })
})

// ── P2-A: OutputSignal creation and initial state ─────────────────────────────────────────────────

describe('W-07 CP-043 P2-A — OutputSignal creation and initial state', () => {
  it('createOutputSignal returns all-false outputValid', () => {
    const sig = createOutputSignal(4)
    expect(sig.outputValid.every(v => v === false)).toBe(true)
  })

  it('createOutputSignal returns null validAtCycle for all rows', () => {
    const sig = createOutputSignal(4)
    expect(sig.validAtCycle.every(v => v === null)).toBe(true)
  })

  it('createOutputSignal rejects invalid rows', () => {
    expect(() => createOutputSignal(0)).toThrow()
    expect(() => createOutputSignal(257)).toThrow()
  })

  it('createOutputSignal sets acknowledged=false for all rows', () => {
    const sig = createOutputSignal(3)
    expect(sig.acknowledged.every(v => v === false)).toBe(true)
  })
})

// ── P2-B: updateOutputSignal on DONE ─────────────────────────────────────────────────────────────

describe('W-07 CP-043 P2-B — updateOutputSignal sets valid flags on DONE', () => {
  it('updateOutputSignal sets outputValid=true for all rows when DONE', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl); ctrl = controllerStep(ctrl)
    const sig = updateOutputSignal(createOutputSignal(2), ctrl)
    expect(sig.outputValid).toEqual([true, true])
  })

  it('updateOutputSignal sets validAtCycle to completionCycle for all rows', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl); ctrl = controllerStep(ctrl)
    const sig = updateOutputSignal(createOutputSignal(2), ctrl)
    expect(sig.validAtCycle).toEqual([ctrl.completionCycle, ctrl.completionCycle])
  })

  it('updateOutputSignal does not set valid during RUNNING', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl)  // only 1 of 2 steps
    const sig = updateOutputSignal(createOutputSignal(2), ctrl)
    expect(sig.outputValid.every(v => v === false)).toBe(true)
  })

  it('updateOutputSignal does not set valid during LOADING', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    const sig = updateOutputSignal(createOutputSignal(2), ctrl)
    expect(sig.outputValid.every(v => v === false)).toBe(true)
  })

  it('updateOutputSignal rejects rows mismatch', () => {
    const ctrl = createController(2, 2)
    const sig = createOutputSignal(3)  // wrong rows
    expect(() => updateOutputSignal(sig, ctrl)).toThrow(/rows|mismatch/)
  })
})

// ── P2-C: acknowledgeOutput and stale flag prevention ────────────────────────────────────────────

describe('W-07 CP-043 P2-C — acknowledgeOutput and stale flag prevention', () => {
  it('acknowledgeOutput sets acknowledged=true for specified row', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl); ctrl = controllerStep(ctrl)
    let sig = updateOutputSignal(createOutputSignal(2), ctrl)
    sig = acknowledgeOutput(sig, 0)
    expect(sig.acknowledged[0]).toBe(true)
    expect(sig.acknowledged[1]).toBe(false)
  })

  it('resetOutputSignal clears all valid flags and acknowledged flags', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl); ctrl = controllerStep(ctrl)
    let sig = updateOutputSignal(createOutputSignal(2), ctrl)
    sig = acknowledgeOutput(sig, 0)
    sig = resetOutputSignal(sig)
    expect(sig.outputValid.every(v => v === false)).toBe(true)
    expect(sig.validAtCycle.every(v => v === null)).toBe(true)
    expect(sig.acknowledged.every(v => v === false)).toBe(true)
  })

  it('stale valid flags cleared after reset and new calculation', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl); ctrl = controllerStep(ctrl)
    let sig = updateOutputSignal(createOutputSignal(2), ctrl)
    expect(sig.outputValid).toEqual([true, true])
    // Reset and start new calculation
    ctrl = controllerReset(ctrl)
    sig = resetOutputSignal(sig)
    expect(sig.outputValid.every(v => v === false)).toBe(true)
    // Mid-computation: still not valid
    ctrl = controllerLoad(ctrl, 0, [2, 0])
    ctrl = controllerLoad(ctrl, 1, [0, 3])
    ctrl = controllerLoadActivations(ctrl, [4, 5])
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl)
    sig = updateOutputSignal(sig, ctrl)
    expect(sig.outputValid.every(v => v === false)).toBe(true)
  })

  it('acknowledgeOutput rejects invalid row address', () => {
    const sig = createOutputSignal(2)
    expect(() => acknowledgeOutput(sig, 2)).toThrow(/address|range/)
    expect(() => acknowledgeOutput(sig, -1)).toThrow(/address|range/)
  })
})

// ── P2-D: verifyOutput report ─────────────────────────────────────────────────────────────────────

describe('W-07 CP-043 P2-D — verifyOutput report', () => {
  it('verifyOutput produces allMatch=true for standard cases', () => {
    const cases = standardOutputCases({ rows: 4, cols: 4, randomCount: 4 })
    const report = verifyOutput(cases, 'wrap', { at: AT })
    expect(report.allMatch).toBe(true)
  })

  it('verifyOutput rejects empty suite', () => {
    expect(() => verifyOutput([], 'wrap')).toThrow(/at least one/)
  })

  it('verifyOutput report has correct modelVersion', () => {
    const cases = standardOutputCases({ rows: 2, cols: 2, randomCount: 0 })
    const report = verifyOutput(cases, 'wrap', { at: AT })
    expect(report.modelVersion).toBe(OUTPUT_MODEL_VERSION)
  })

  it('verifyOutput fingerprint is stable', () => {
    const cases = standardOutputCases({ rows: 2, cols: 2, randomCount: 2 })
    const r1 = verifyOutput(cases, 'wrap', { at: AT })
    const r2 = verifyOutput(cases, 'wrap', { at: AT })
    expect(r1.fingerprint).toBe(r2.fingerprint)
  })

  it('verifyOutput case records validAtCycle equal to completionCycle', () => {
    const cases = [{ name: 'spot', W: [[1, 2], [3, 4]], x: [5, 6] }]
    const report = verifyOutput(cases, 'wrap', { at: AT })
    const c = report.cases[0]
    expect(c.validAtCycle.every(v => v === c.completionCycle)).toBe(true)
  })

  it('verifyOutput case records outputValid=true for all rows', () => {
    const cases = [{ name: 'spot', W: [[1, 2], [3, 4]], x: [5, 6] }]
    const report = verifyOutput(cases, 'wrap', { at: AT })
    expect(report.cases[0].outputValid).toEqual([true, true])
  })

  it('reproduceOutput returns reproducible=true for untampered report', () => {
    const cases = standardOutputCases({ rows: 2, cols: 2, randomCount: 2 })
    const report = verifyOutput(cases, 'wrap', { at: AT })
    expect(reproduceOutput(report, cases).reproducible).toBe(true)
  })

  it('reproduceOutput catches tampered validAtCycle with recomputed fingerprint', () => {
    const cases = standardOutputCases({ rows: 2, cols: 2, randomCount: 0 })
    const report = verifyOutput(cases, 'wrap', { at: AT })
    const tampered = structuredClone(report) as any
    tampered.cases[0].validAtCycle[0] = 999
    tampered.fingerprint = computeOutputFingerprint(tampered, cases)
    const result = reproduceOutput(tampered, cases)
    expect(result.reproducible).toBe(false)
  })

  it('verifyOutput note disclaims hardware latency', () => {
    const cases = standardOutputCases({ rows: 2, cols: 2, randomCount: 0 })
    const report = verifyOutput(cases, 'wrap', { at: AT })
    expect(report.note).toMatch(/software model|not.*hardware|no.*hardware/i)
  })
})

// ── P3-A: integrated accelerator ─────────────────────────────────────────────────────────────────

describe('W-07 CP-043 P3-A — integrated accelerator model', () => {
  it('createAccelerator returns correct dimensions', () => {
    const acc = createAccelerator(4, 4)
    expect(acc.rows).toBe(4)
    expect(acc.cols).toBe(4)
  })

  it('acceleratorRun produces correct result for 2×2 case', () => {
    let acc = createAccelerator(2, 2)
    acc = acceleratorLoad(acc, [[1, 2], [3, 4]])
    acc = acceleratorLoadActivations(acc, [5, 6])
    acc = acceleratorRun(acc)
    expect(acc.outputSignal.outputValid).toEqual([true, true])
    expect(acc.controller.arrayState[0].acc).toBe(17)
    expect(acc.controller.arrayState[1].acc).toBe(39)
  })

  it('acceleratorRun result matches independent BigInt reference', () => {
    const W = [[10, -5], [-3, 7]]
    const x = [4, -2]
    let acc = createAccelerator(2, 2)
    acc = acceleratorLoad(acc, W)
    acc = acceleratorLoadActivations(acc, x)
    acc = acceleratorRun(acc)
    // row0: 10*4 + (-5)*(-2) = 40+10 = 50
    // row1: (-3)*4 + 7*(-2) = -12-14 = -26
    expect(acc.controller.arrayState[0].acc).toBe(50)
    expect(acc.controller.arrayState[1].acc).toBe(-26)
  })

  it('acceleratorRun handles rectangular 3×5 matrix', () => {
    const W = [[1, 0, 0, 0, 0], [0, 1, 0, 0, 0], [0, 0, 1, 0, 0]]
    const x = [7, 8, 9, 10, 11]
    let acc = createAccelerator(3, 5)
    acc = acceleratorLoad(acc, W)
    acc = acceleratorLoadActivations(acc, x)
    acc = acceleratorRun(acc)
    expect(acc.controller.arrayState[0].acc).toBe(7)
    expect(acc.controller.arrayState[1].acc).toBe(8)
    expect(acc.controller.arrayState[2].acc).toBe(9)
  })

  it('acceleratorReset clears output-valid flags', () => {
    let acc = createAccelerator(2, 2)
    acc = acceleratorLoad(acc, [[1, 2], [3, 4]])
    acc = acceleratorLoadActivations(acc, [5, 6])
    acc = acceleratorRun(acc)
    expect(acc.outputSignal.outputValid).toEqual([true, true])
    acc = acceleratorReset(acc)
    expect(acc.outputSignal.outputValid.every((v: boolean) => v === false)).toBe(true)
  })

  it('accelerator supports repeated calculations', () => {
    let acc = createAccelerator(2, 2)
    acc = acceleratorLoad(acc, [[1, 0], [0, 1]])
    acc = acceleratorLoadActivations(acc, [3, 7])
    acc = acceleratorRun(acc)
    expect(acc.controller.arrayState[0].acc).toBe(3)
    expect(acc.controller.arrayState[1].acc).toBe(7)
    // Second calculation
    acc = acceleratorReset(acc)
    acc = acceleratorLoad(acc, [[2, 0], [0, 3]])
    acc = acceleratorLoadActivations(acc, [4, 5])
    acc = acceleratorRun(acc)
    expect(acc.controller.arrayState[0].acc).toBe(8)
    expect(acc.controller.arrayState[1].acc).toBe(15)
  })

  it('acceleratorLoad rejects incomplete weight matrix', () => {
    const acc = createAccelerator(2, 2)
    expect(() => acceleratorLoad(acc, [[1, 2]])).toThrow(/rows/)
  })

  it('acceleratorLoadActivations rejects wrong length', () => {
    let acc = createAccelerator(2, 2)
    acc = acceleratorLoad(acc, [[1, 2], [3, 4]])
    expect(() => acceleratorLoadActivations(acc, [1])).toThrow()
  })

  it('acceleratorRun rejects when weights not loaded', () => {
    const acc = createAccelerator(2, 2)
    expect(() => acceleratorRun(acc)).toThrow(/READY|not ready|IDLE/)
  })

  it('verifyAccelerator allMatch=true for standard cases', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 4 })
    const report = verifyAccelerator(cases, 'wrap', { at: AT })
    expect(report.allMatch).toBe(true)
  })

  it('verifyAccelerator handles rectangular 3×5 cases', () => {
    const cases = standardAcceleratorCases({ rows: 3, cols: 5, randomCount: 2 })
    const report = verifyAccelerator(cases, 'wrap', { at: AT })
    expect(report.allMatch).toBe(true)
  })

  it('verifyAccelerator report has correct modelVersion', () => {
    const cases = standardAcceleratorCases({ rows: 2, cols: 2, randomCount: 0 })
    const report = verifyAccelerator(cases, 'wrap', { at: AT })
    expect(report.modelVersion).toBe(ACCELERATOR_MODEL_VERSION)
  })

  it('verifyAccelerator fingerprint is stable', () => {
    const cases = standardAcceleratorCases({ rows: 2, cols: 2, randomCount: 2 })
    const r1 = verifyAccelerator(cases, 'wrap', { at: AT })
    const r2 = verifyAccelerator(cases, 'wrap', { at: AT })
    expect(r1.fingerprint).toBe(r2.fingerprint)
  })
})

// ── P4-A: outputEvidence in HardwareEvidence ─────────────────────────────────────────────────────

describe('W-07 CP-043 P4-A — outputEvidence in HardwareEvidence', () => {
  it('buildHardwareEvidence includes outputEvidence', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    expect(e).toHaveProperty('outputEvidence')
    expect(e.outputEvidence).toHaveProperty('allMatch')
    expect(e.outputEvidence.allMatch).toBe(true)
  })

  it('outputEvidence fingerprint is bound into the hardware fingerprint', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    tampered.outputEvidence.cases[0].validAtCycle[0] = 999
    expect(computeHardwareFingerprint(tampered)).not.toBe(e.fingerprint)
  })

  it('reproduceHardwareEvidence catches tampered outputEvidence with recomputed parent fingerprint', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    tampered.outputEvidence.cases[0].validAtCycle[0] = 999
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    const result = reproduceHardwareEvidence(tampered)
    expect(result.reproducible).toBe(false)
    expect(result.reasons.some((r: string) => /output.*fingerprint|fingerprint.*output|output.*altered|altered/i.test(r))).toBe(true)
  })

  it('reproduceHardwareEvidence passes for untampered evidence', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    expect(reproduceHardwareEvidence(e).reproducible).toBe(true)
  })
})

// ── P4-B: accelerator evidence integrity ─────────────────────────────────────────────────────────

describe('W-07 CP-043 P4-B — accelerator evidence integrity', () => {
  it('buildHardwareEvidence includes acceleratorEvidence', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    expect(e).toHaveProperty('acceleratorEvidence')
    expect(e.acceleratorEvidence).toHaveProperty('allMatch')
    expect(e.acceleratorEvidence.allMatch).toBe(true)
  })

  it('acceleratorEvidence fingerprint is bound into the hardware fingerprint', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    tampered.acceleratorEvidence.cases[0].finalAcc[0] += 1
    expect(computeHardwareFingerprint(tampered)).not.toBe(e.fingerprint)
  })

  it('reproduceHardwareEvidence catches tampered acceleratorEvidence with recomputed parent fingerprint', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    tampered.acceleratorEvidence.cases[0].finalAcc[0] += 1
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    const result = reproduceHardwareEvidence(tampered)
    expect(result.reproducible).toBe(false)
    expect(result.reasons.some((r: string) => /accelerator.*fingerprint|fingerprint.*accelerator|accelerator.*altered|altered/i.test(r))).toBe(true)
  })
})

// ── P5: RTL interface documentation ──────────────────────────────────────────────────────────────

describe('W-07 CP-043 P5 — RTL interface documentation', () => {
  it('macoutput.ts contains RTL interface documentation', () => {
    const fs = require('fs')
    const path = require('path')
    const src = fs.readFileSync(path.join(__dirname, '../maclab/macoutput.ts'), 'utf8')
    expect(src).toMatch(/RTL|SystemVerilog|output_valid/i)
  })

  it('macoutput.ts explicitly disclaims hardware latency', () => {
    const fs = require('fs')
    const path = require('path')
    const src = fs.readFileSync(path.join(__dirname, '../maclab/macoutput.ts'), 'utf8')
    expect(src).toMatch(/not.*hardware|software model|no.*latency|no.*physical/i)
  })

  it('macaccelerator.ts does not claim multi-tile execution is implemented', () => {
    const fs = require('fs')
    const path = require('path')
    const src = fs.readFileSync(path.join(__dirname, '../maclab/macaccelerator.ts'), 'utf8')
    // Must not claim multi-tile IS implemented — only acceptable to say it is NOT implemented
    // Reject patterns like "multi-tile execution is supported" or "implements multi-tile"
    expect(src).not.toMatch(/multi.tile.*is supported|supports multi.tile|implements multi.tile/i)
  })
})
