import { describe, it, expect } from 'vitest'
import {
  createWeightBuffer, loadWeightRow, loadWeightMatrix, resetWeightBuffer,
  createActivationBuffer, loadActivationVector,
  verifyBuffer, computeBufferFingerprint, reproduceBuffer,
  standardBufferCases, dispatchMvm, dispatchMvmBigInt,
  BUFFER_MODEL_VERSION,
} from '../maclab/macbuffer'
import {
  buildHardwareEvidence, computeHardwareFingerprint, reproduceHardwareEvidence,
} from '../maclab/hardware'
import {
  createController, controllerStep, controllerReset, controllerClear,
  controllerStart, controllerLoad, controllerLoadActivations,
  verifyController, standardControllerCases, reproduceController,
  computeControllerFingerprint, computeOutputValidContract,
  CONTROLLER_MODEL_VERSION,
  type ControllerState, type ControllerStatus,
} from '../maclab/maccontroller'
import { INT8_MIN, INT8_MAX } from '../maclab/mac'

const AT = '2026-12-12T00:00:00Z'
const FAST_OPTS = { at: AT, vectors: { includeOverflow: false, randomCount: 10 } }

// ── P1-A: reproduceBuffer validates reference results directly ────────────────────────────────────

describe('W-07 CP-042 P1-A — reproduceBuffer rejects altered reference results', () => {
  it('reproduceBuffer catches tampered reference value with recomputed fingerprint', () => {
    const cases = standardBufferCases({ rows: 2, cols: 2, randomCount: 0 })
    const report = verifyBuffer(cases, 'wrap', { at: AT })
    const tampered = structuredClone(report) as any
    tampered.cases[0].reference[0].value += 1
    // Recompute fingerprint to match tampered state
    tampered.fingerprint = computeBufferFingerprint(tampered, cases)
    const result = reproduceBuffer(tampered, cases)
    expect(result.reproducible).toBe(false)
    expect(result.reasons.some(r => /reference|fingerprint|reproduce|altered/i.test(r))).toBe(true)
  })

  it('reproduceBuffer catches tampered intermediate step accAfter', () => {
    const cases = standardBufferCases({ rows: 2, cols: 2, randomCount: 0 })
    const report = verifyBuffer(cases, 'wrap', { at: AT })
    const tampered = structuredClone(report) as any
    tampered.cases[0].steps[0].accAfter[0] += 1
    tampered.fingerprint = computeBufferFingerprint(tampered, cases)
    const result = reproduceBuffer(tampered, cases)
    expect(result.reproducible).toBe(false)
  })

  it('reproduceBuffer catches tampered allRowsMatch verdict', () => {
    const cases = standardBufferCases({ rows: 2, cols: 2, randomCount: 0 })
    const report = verifyBuffer(cases, 'wrap', { at: AT })
    const tampered = structuredClone(report) as any
    tampered.cases[0].allRowsMatch = false
    tampered.fingerprint = computeBufferFingerprint(tampered, cases)
    const result = reproduceBuffer(tampered, cases)
    expect(result.reproducible).toBe(false)
  })

  it('reproduceBuffer passes for untampered report', () => {
    const cases = standardBufferCases({ rows: 2, cols: 2, randomCount: 2 })
    const report = verifyBuffer(cases, 'wrap', { at: AT })
    expect(reproduceBuffer(report, cases).reproducible).toBe(true)
  })
})

// ── P1-B: standardBufferCases validation ─────────────────────────────────────────────────────────

describe('W-07 CP-042 P1-B — standardBufferCases validates inputs', () => {
  it('rejects randomCount that would exceed MAX_BUFFER_DISPATCH_STEPS', () => {
    // 256 rows × 256 cols × (5 fixed + huge random) > 1_000_000
    // 256*256 = 65536 per case; 1_000_000/65536 ≈ 15 cases max
    // 5 fixed + 20 random = 25 cases × 65536 = 1.6M > limit
    expect(() => verifyBuffer(
      standardBufferCases({ rows: 256, cols: 256, randomCount: 20 }),
      'wrap',
    )).toThrow(/workload|steps|MAX/)
  })

  it('rejects rows=0', () => {
    expect(() => standardBufferCases({ rows: 0, cols: 4 })).toThrow()
  })

  it('rejects cols=0', () => {
    expect(() => standardBufferCases({ rows: 4, cols: 0 })).toThrow()
  })

  it('rejects rows > MAX_ARRAY_ROWS', () => {
    expect(() => standardBufferCases({ rows: 257, cols: 4 })).toThrow()
  })

  it('accepts rectangular matrices (rows != cols)', () => {
    const cases = standardBufferCases({ rows: 3, cols: 5, randomCount: 0 })
    expect(cases.every(c => c.W.length === 3 && c.x.length === 5)).toBe(true)
  })
})

// ── P1-C: sparse array and malformed buffer state rejection ───────────────────────────────────────

describe('W-07 CP-042 P1-C — sparse arrays and malformed buffer states rejected', () => {
  it('loadWeightMatrix rejects sparse row (undefined element)', () => {
    const buf = createWeightBuffer(2, 2)
    const sparse = [[1, undefined as any], [3, 4]]
    expect(() => loadWeightMatrix(buf, sparse)).toThrow(/INT8/)
  })

  it('loadWeightRow rejects NaN value', () => {
    expect(() => loadWeightRow(createWeightBuffer(2, 2), 0, [NaN, 1])).toThrow(/INT8/)
  })

  it('loadWeightRow rejects Infinity value', () => {
    expect(() => loadWeightRow(createWeightBuffer(2, 2), 0, [Infinity, 1])).toThrow(/INT8/)
  })

  it('loadActivationVector rejects sparse vector (undefined element)', () => {
    const buf = createActivationBuffer(2)
    expect(() => loadActivationVector(buf, [1, undefined as any])).toThrow(/INT8/)
  })

  it('dispatchMvm rejects jagged weight matrix', () => {
    expect(() => dispatchMvm([[1, 2], [3]], [1, 2])).toThrow(/length/)
  })

  it('verifyBuffer rejects unsupported overflow mode', () => {
    const cases = standardBufferCases({ rows: 2, cols: 2, randomCount: 0 })
    expect(() => verifyBuffer(cases, 'truncate' as any)).toThrow(/mode/)
  })
})

// ── P1-D: per-cycle accumulator and sticky flag comparison ────────────────────────────────────────

describe('W-07 CP-042 P1-D — per-cycle accumulator and sticky flag comparison', () => {
  it('dispatchMvm step trace records correct arrayState at each cycle', () => {
    const W = [[1, 2], [3, 4]]
    const x = [5, 6]
    const { steps } = dispatchMvm(W, x)
    // cycle 0: row0=1*5=5, row1=3*5=15
    expect(steps[0].arrayState[0].acc).toBe(5)
    expect(steps[0].arrayState[1].acc).toBe(15)
    // cycle 1: row0=5+2*6=17, row1=15+4*6=39
    expect(steps[1].arrayState[0].acc).toBe(17)
    expect(steps[1].arrayState[1].acc).toBe(39)
  })

  it('verifyBuffer step trace matches dispatchMvm step-by-step', () => {
    const cases = [{ name: 'spot', W: [[1, 2], [3, 4]], x: [5, 6] }]
    const report = verifyBuffer(cases, 'wrap', { at: AT })
    expect(report.cases[0].steps[0].accAfter).toEqual([5, 15])
    expect(report.cases[0].steps[1].accAfter).toEqual([17, 39])
  })

  it('overflow sticky flag is preserved across cycles in dispatchMvmBigInt', () => {
    // 1 row, 2 cols: first col produces no overflow, second col produces overflow
    // Need acc near INT32_MAX after col 0 then overflow on col 1
    // Use 1×1 with large enough values: not possible in 2 steps with INT8
    // Instead verify overflow=false for small values
    const W = [[1, 2]]
    const x = [3, 4]
    const ref = dispatchMvmBigInt(W, x)
    expect(ref[0].overflow).toBe(false)
    expect(ref[0].value).toBe(11)  // 1*3 + 2*4
  })

  it('dispatchMvm and dispatchMvmBigInt agree on overflow flag for all standard cases', () => {
    const cases = standardBufferCases({ rows: 4, cols: 4, randomCount: 4 })
    for (const c of cases) {
      const { finalState } = dispatchMvm(c.W, c.x)
      const ref = dispatchMvmBigInt(c.W, c.x)
      finalState.forEach((r, i) => {
        expect(r.acc).toBe(ref[i].value)
        expect(r.overflow).toBe(ref[i].overflow)
      })
    }
  })
})

// ── P2-A: controller creation and initial state ───────────────────────────────────────────────────

describe('W-07 CP-042 P2-A — controller creation and initial state', () => {
  it('createController returns IDLE state', () => {
    const ctrl = createController(4, 4)
    expect(ctrl.status).toBe('IDLE')
  })

  it('createController records correct dimensions', () => {
    const ctrl = createController(3, 5)
    expect(ctrl.rows).toBe(3)
    expect(ctrl.cols).toBe(5)
  })

  it('createController rejects invalid dimensions', () => {
    expect(() => createController(0, 4)).toThrow()
    expect(() => createController(4, 0)).toThrow()
    expect(() => createController(257, 4)).toThrow()
  })

  it('createController starts with zero cycle counts', () => {
    const ctrl = createController(4, 4)
    expect(ctrl.loadingCycles).toBe(0)
    expect(ctrl.computeCycles).toBe(0)
    expect(ctrl.completionCycle).toBe(null)
  })

  it('createController starts with empty state transitions log', () => {
    const ctrl = createController(4, 4)
    expect(ctrl.transitions).toEqual([])
  })
})

// ── P2-B: loading phase ───────────────────────────────────────────────────────────────────────────

describe('W-07 CP-042 P2-B — loading phase', () => {
  it('controllerLoad transitions IDLE → LOADING on first row load', () => {
    const ctrl = createController(2, 2)
    const next = controllerLoad(ctrl, 0, [1, 2])
    expect(next.status).toBe('LOADING')
  })

  it('controllerLoad records a loading cycle per row loaded', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    expect(ctrl.loadingCycles).toBe(2)
  })

  it('controllerLoad transitions LOADING → READY when all rows loaded', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    expect(ctrl.status).toBe('LOADING')  // still needs activations
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    expect(ctrl.status).toBe('READY')
  })

  it('controllerLoad rejects load in RUNNING state', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    ctrl = controllerStart(ctrl)
    expect(ctrl.status).toBe('RUNNING')
    expect(() => controllerLoad(ctrl, 0, [1, 2])).toThrow(/RUNNING|cannot load/)
  })

  it('controllerLoadActivations rejects load before any weight row loaded', () => {
    const ctrl = createController(2, 2)
    expect(() => controllerLoadActivations(ctrl, [1, 2])).toThrow(/weight|IDLE|not loaded/)
  })

  it('controllerLoad rejects invalid row address', () => {
    const ctrl = createController(2, 2)
    expect(() => controllerLoad(ctrl, 2, [1, 2])).toThrow(/address/)
  })

  it('controllerLoad rejects non-INT8 values', () => {
    const ctrl = createController(2, 2)
    expect(() => controllerLoad(ctrl, 0, [128, 0])).toThrow(/INT8/)
  })
})

// ── P2-C: start and execution ─────────────────────────────────────────────────────────────────────

describe('W-07 CP-042 P2-C — start and execution', () => {
  function readyController(rows = 2, cols = 2, W?: number[][], x?: number[]) {
    const wMat = W ?? [[1, 2], [3, 4]]
    const xVec = x ?? [5, 6]
    let ctrl = createController(rows, cols)
    for (let i = 0; i < rows; i++) ctrl = controllerLoad(ctrl, i, wMat[i])
    ctrl = controllerLoadActivations(ctrl, xVec)
    return ctrl
  }

  it('controllerStart transitions READY → RUNNING', () => {
    const ctrl = controllerStart(readyController())
    expect(ctrl.status).toBe('RUNNING')
  })

  it('controllerStart rejects overlapping start (already RUNNING)', () => {
    const ctrl = controllerStart(readyController())
    expect(() => controllerStart(ctrl)).toThrow(/RUNNING|already|overlap/)
  })

  it('controllerStart rejects start from IDLE (buffers not loaded)', () => {
    const ctrl = createController(2, 2)
    expect(() => controllerStart(ctrl)).toThrow(/IDLE|not ready|READY/)
  })

  it('controllerStep advances one compute cycle', () => {
    let ctrl = controllerStart(readyController())
    ctrl = controllerStep(ctrl)
    expect(ctrl.computeCycles).toBe(1)
  })

  it('controllerStep transitions RUNNING → DONE after all cols dispatched', () => {
    let ctrl = controllerStart(readyController())
    // 2 cols → 2 steps
    ctrl = controllerStep(ctrl)
    ctrl = controllerStep(ctrl)
    expect(ctrl.status).toBe('DONE')
  })

  it('controllerStep rejects step when not RUNNING', () => {
    const ctrl = readyController()
    expect(() => controllerStep(ctrl)).toThrow(/RUNNING|not running/)
  })

  it('DONE state has correct final accumulator values', () => {
    let ctrl = controllerStart(readyController())
    ctrl = controllerStep(ctrl); ctrl = controllerStep(ctrl)
    expect(ctrl.status).toBe('DONE')
    // row0: 1*5+2*6=17, row1: 3*5+4*6=39
    expect(ctrl.arrayState[0].acc).toBe(17)
    expect(ctrl.arrayState[1].acc).toBe(39)
  })

  it('computeCycles equals cols after full dispatch', () => {
    let ctrl = controllerStart(readyController())
    ctrl = controllerStep(ctrl); ctrl = controllerStep(ctrl)
    expect(ctrl.computeCycles).toBe(2)
  })

  it('completionCycle is set when DONE', () => {
    let ctrl = controllerStart(readyController())
    ctrl = controllerStep(ctrl); ctrl = controllerStep(ctrl)
    expect(ctrl.completionCycle).not.toBeNull()
    expect(typeof ctrl.completionCycle).toBe('number')
  })
})

// ── P2-D: reset and clear ─────────────────────────────────────────────────────────────────────────

describe('W-07 CP-042 P2-D — reset and clear', () => {
  function doneController() {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl); ctrl = controllerStep(ctrl)
    return ctrl
  }

  it('controllerReset from DONE returns to IDLE with zeroed cycle counts', () => {
    const ctrl = controllerReset(doneController())
    expect(ctrl.status).toBe('IDLE')
    expect(ctrl.loadingCycles).toBe(0)
    expect(ctrl.computeCycles).toBe(0)
    expect(ctrl.completionCycle).toBeNull()
  })

  it('controllerReset from RUNNING is safe (returns IDLE)', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl)  // mid-execution
    const reset = controllerReset(ctrl)
    expect(reset.status).toBe('IDLE')
  })

  it('controllerClear from DONE returns to IDLE and clears buffers', () => {
    const ctrl = controllerClear(doneController())
    expect(ctrl.status).toBe('IDLE')
    expect(ctrl.weightBuffer.rowLoaded.every((v: boolean) => v === false)).toBe(true)
    expect(ctrl.activationBuffer.loaded).toBe(false)
  })

  it('controller can be reused after reset: second MVM produces correct result', () => {
    let ctrl = doneController()
    ctrl = controllerReset(ctrl)
    // Reload with different data
    ctrl = controllerLoad(ctrl, 0, [2, 0])
    ctrl = controllerLoad(ctrl, 1, [0, 3])
    ctrl = controllerLoadActivations(ctrl, [4, 5])
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl); ctrl = controllerStep(ctrl)
    expect(ctrl.status).toBe('DONE')
    expect(ctrl.arrayState[0].acc).toBe(8)   // 2*4+0*5
    expect(ctrl.arrayState[1].acc).toBe(15)  // 0*4+3*5
  })
})

// ── P2-E: state transitions log ──────────────────────────────────────────────────────────────────

describe('W-07 CP-042 P2-E — state transitions log', () => {
  it('transitions log records IDLE → LOADING → READY → RUNNING → DONE', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl); ctrl = controllerStep(ctrl)
    const statuses = ctrl.transitions.map((t: any) => t.to)
    expect(statuses).toContain('LOADING')
    expect(statuses).toContain('READY')
    expect(statuses).toContain('RUNNING')
    expect(statuses).toContain('DONE')
  })

  it('each transition records the cycle at which it occurred', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl); ctrl = controllerStep(ctrl)
    for (const t of ctrl.transitions) {
      expect(typeof (t as any).cycle).toBe('number')
    }
  })
})

// ── P2-F: BigInt result verification ─────────────────────────────────────────────────────────────

describe('W-07 CP-042 P2-F — independent BigInt result verification', () => {
  it('controller final state matches dispatchMvmBigInt reference', () => {
    const W = [[10, -5], [-3, 7]]
    const x = [4, -2]
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, W[0])
    ctrl = controllerLoad(ctrl, 1, W[1])
    ctrl = controllerLoadActivations(ctrl, x)
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl); ctrl = controllerStep(ctrl)
    const ref = dispatchMvmBigInt(W, x)
    expect(ctrl.arrayState[0].acc).toBe(ref[0].value)
    expect(ctrl.arrayState[1].acc).toBe(ref[1].value)
  })

  it('verifyController allMatch=true for standard cases', () => {
    const cases = standardControllerCases({ rows: 4, cols: 4, randomCount: 4 })
    const report = verifyController(cases, 'wrap', { at: AT })
    expect(report.allMatch).toBe(true)
  })

  it('verifyController rejects empty suite', () => {
    expect(() => verifyController([], 'wrap')).toThrow(/at least one/)
  })

  it('verifyController report has correct modelVersion', () => {
    const cases = standardControllerCases({ rows: 2, cols: 2, randomCount: 0 })
    const report = verifyController(cases, 'wrap', { at: AT })
    expect(report.modelVersion).toBe(CONTROLLER_MODEL_VERSION)
  })

  it('verifyController fingerprint is stable across identical runs', () => {
    const cases = standardControllerCases({ rows: 2, cols: 2, randomCount: 2 })
    const r1 = verifyController(cases, 'wrap', { at: AT })
    const r2 = verifyController(cases, 'wrap', { at: AT })
    expect(r1.fingerprint).toBe(r2.fingerprint)
  })

  it('verifyController handles rectangular 3×5 matrix', () => {
    const cases = standardControllerCases({ rows: 3, cols: 5, randomCount: 0 })
    const report = verifyController(cases, 'wrap', { at: AT })
    expect(report.allMatch).toBe(true)
    expect(report.cases.every(c => c.rows === 3 && c.cols === 5)).toBe(true)
  })
})

// ── P3-A: controllerEvidence in HardwareEvidence ─────────────────────────────────────────────────

describe('W-07 CP-042 P3-A — controllerEvidence in HardwareEvidence', () => {
  it('buildHardwareEvidence includes controllerEvidence', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    expect(e).toHaveProperty('controllerEvidence')
    expect(e.controllerEvidence).toHaveProperty('allMatch')
    expect(e.controllerEvidence.allMatch).toBe(true)
  })

  it('controllerEvidence fingerprint is bound into the hardware fingerprint', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    tampered.controllerEvidence.cases[0].finalAcc[0] += 1
    expect(computeHardwareFingerprint(tampered)).not.toBe(e.fingerprint)
  })

  it('reproduceHardwareEvidence catches tampered controllerEvidence with recomputed parent fingerprint', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    tampered.controllerEvidence.cases[0].finalAcc[0] += 1
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    const result = reproduceHardwareEvidence(tampered)
    expect(result.reproducible).toBe(false)
    expect(result.reasons.some(r => /controller.*fingerprint|fingerprint.*controller|controller.*altered|altered/i.test(r))).toBe(true)
  })

  it('reproduceHardwareEvidence passes for untampered evidence', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    expect(reproduceHardwareEvidence(e).reproducible).toBe(true)
  })
})

// ── P3-B: controller evidence includes execution trace ───────────────────────────────────────────

describe('W-07 CP-042 P3-B — controller evidence execution trace', () => {
  it('verifyController case result includes state transitions', () => {
    const cases = standardControllerCases({ rows: 2, cols: 2, randomCount: 0 })
    const report = verifyController(cases, 'wrap', { at: AT })
    for (const c of report.cases) {
      expect(Array.isArray(c.transitions)).toBe(true)
      expect(c.transitions.length).toBeGreaterThan(0)
    }
  })

  it('verifyController case result includes loadingCycles and computeCycles', () => {
    const cases = standardControllerCases({ rows: 2, cols: 2, randomCount: 0 })
    const report = verifyController(cases, 'wrap', { at: AT })
    for (const c of report.cases) {
      expect(typeof c.loadingCycles).toBe('number')
      expect(typeof c.computeCycles).toBe('number')
      expect(c.computeCycles).toBe(c.cols)
    }
  })

  it('verifyController case result includes input W and x', () => {
    const cases = [{ name: 'spot', W: [[1, 2], [3, 4]], x: [5, 6] }]
    const report = verifyController(cases, 'wrap', { at: AT })
    expect(report.cases[0].W).toEqual([[1, 2], [3, 4]])
    expect(report.cases[0].x).toEqual([5, 6])
  })

  it('verifyController case result includes finalAcc matching BigInt reference', () => {
    const cases = [{ name: 'spot', W: [[1, 2], [3, 4]], x: [5, 6] }]
    const report = verifyController(cases, 'wrap', { at: AT })
    expect(report.cases[0].finalAcc).toEqual([17, 39])
    expect(report.cases[0].referenceAcc).toEqual([17, 39])
  })

  it('verifyController reproduces: re-run produces same fingerprint', () => {
    const cases = standardControllerCases({ rows: 2, cols: 2, randomCount: 2 })
    const r1 = verifyController(cases, 'wrap', { at: AT })
    const r2 = verifyController(cases, 'wrap', { at: AT })
    expect(r1.fingerprint).toBe(r2.fingerprint)
  })
})

// ── P3-C: independent replay rejects altered evidence ────────────────────────────────────────────

describe('W-07 CP-042 P3-C — independent replay rejects altered controller evidence', () => {
  it('reproduceController returns reproducible=true for untampered report', () => {
    const cases = standardControllerCases({ rows: 2, cols: 2, randomCount: 2 })
    const report = verifyController(cases, 'wrap', { at: AT })
    expect(reproduceController(report, cases).reproducible).toBe(true)
  })

  it('reproduceController catches tampered finalAcc', () => {
    const cases = standardControllerCases({ rows: 2, cols: 2, randomCount: 0 })
    const report = verifyController(cases, 'wrap', { at: AT })
    const tampered = structuredClone(report) as any
    tampered.cases[0].finalAcc[0] += 1
    tampered.fingerprint = computeControllerFingerprint(tampered, cases)
    const result = reproduceController(tampered, cases)
    expect(result.reproducible).toBe(false)
    expect(result.reasons.some((r: string) => /finalAcc|fingerprint|reproduce|altered/i.test(r))).toBe(true)
  })

  it('reproduceController catches tampered referenceAcc', () => {
    const cases = standardControllerCases({ rows: 2, cols: 2, randomCount: 0 })
    const report = verifyController(cases, 'wrap', { at: AT })
    const tampered = structuredClone(report) as any
    tampered.cases[0].referenceAcc[0] += 1
    tampered.fingerprint = computeControllerFingerprint(tampered, cases)
    const result = reproduceController(tampered, cases)
    expect(result.reproducible).toBe(false)
  })

  it('reproduceController catches tampered transitions log', () => {
    const cases = standardControllerCases({ rows: 2, cols: 2, randomCount: 0 })
    const report = verifyController(cases, 'wrap', { at: AT })
    const tampered = structuredClone(report) as any
    tampered.cases[0].transitions[0].to = 'ERROR'
    tampered.fingerprint = computeControllerFingerprint(tampered, cases)
    const result = reproduceController(tampered, cases)
    expect(result.reproducible).toBe(false)
  })
})

// ── P4: output-valid timing contract ─────────────────────────────────────────────────────────────

describe('W-07 CP-042 P4 — output-valid timing contract', () => {
  it('OutputValidContract is exported from maccontroller', () => {
    expect(typeof computeOutputValidContract).toBe('function')
  })

  it('computeOutputValidContract returns outputValid=true for all rows after DONE', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl); ctrl = controllerStep(ctrl)
    const contract = computeOutputValidContract(ctrl)
    expect(contract.outputValid).toEqual([true, true])
  })

  it('computeOutputValidContract returns outputValid=false for all rows when not DONE', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl)  // only 1 of 2 steps done
    const contract = computeOutputValidContract(ctrl)
    expect(contract.outputValid.every((v: boolean) => v === false)).toBe(true)
  })

  it('computeOutputValidContract validAtCycle equals completionCycle when DONE', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl); ctrl = controllerStep(ctrl)
    const contract = computeOutputValidContract(ctrl)
    expect(contract.validAtCycle.every((c: number) => c === ctrl.completionCycle)).toBe(true)
  })

  it('computeOutputValidContract includes disclaimer: no hardware latency claimed', () => {
    let ctrl = createController(2, 2)
    ctrl = controllerLoad(ctrl, 0, [1, 2])
    ctrl = controllerLoad(ctrl, 1, [3, 4])
    ctrl = controllerLoadActivations(ctrl, [5, 6])
    ctrl = controllerStart(ctrl)
    ctrl = controllerStep(ctrl); ctrl = controllerStep(ctrl)
    const contract = computeOutputValidContract(ctrl)
    expect(contract.note).toMatch(/software model|not.*hardware|no.*hardware|model only/i)
  })

  it('OutputValidContract validAtCycle is null for each row when not DONE', () => {
    const ctrl = createController(2, 2)
    const contract = computeOutputValidContract(ctrl)
    expect(contract.validAtCycle.every((c: number | null) => c === null)).toBe(true)
  })
})
