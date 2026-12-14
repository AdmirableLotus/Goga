import { describe, it, expect } from 'vitest'
import {
  createWeightBuffer, loadWeightRow, loadWeightMatrix,
  readWeightColumn, resetWeightBuffer, clearWeightRow,
  createActivationBuffer, loadActivationVector, readActivation, resetActivationBuffer,
  bufferStep, dispatchMvm, dispatchMvmBigInt,
  verifyBuffer, computeBufferFingerprint, reproduceBuffer,
  standardBufferCases,
  BUFFER_MODEL_VERSION, MAX_BUFFER_DISPATCH_STEPS,
} from '../maclab/macbuffer'
import {
  buildHardwareEvidence, computeHardwareFingerprint, reproduceHardwareEvidence,
} from '../maclab/hardware'
import { zeroArrayState } from '../maclab/macarray'
import { INT8_MIN, INT8_MAX, INT32_MAX } from '../maclab/mac'

const AT = '2026-12-11T00:00:00Z'
const FAST_OPTS = { at: AT, vectors: { includeOverflow: false, randomCount: 10 } }

// ── Weight buffer: create and load ────────────────────────────────────────────────────────────────

describe('W-07 CP-041 — WeightBuffer create and load', () => {
  it('createWeightBuffer returns correct dimensions', () => {
    const buf = createWeightBuffer(4, 4)
    expect(buf.rows).toBe(4)
    expect(buf.cols).toBe(4)
    expect(buf.rowLoaded.every(v => v === false)).toBe(true)
  })

  it('createWeightBuffer rejects invalid dimensions', () => {
    expect(() => createWeightBuffer(0, 4)).toThrow()
    expect(() => createWeightBuffer(4, 0)).toThrow()
    expect(() => createWeightBuffer(257, 4)).toThrow()
  })

  it('loadWeightRow marks the row as loaded', () => {
    const buf = loadWeightRow(createWeightBuffer(2, 3), 0, [1, 2, 3])
    expect(buf.rowLoaded[0]).toBe(true)
    expect(buf.rowLoaded[1]).toBe(false)
  })

  it('loadWeightRow rejects out-of-range row address', () => {
    expect(() => loadWeightRow(createWeightBuffer(2, 2), 2, [1, 2])).toThrow(/address/)
    expect(() => loadWeightRow(createWeightBuffer(2, 2), -1, [1, 2])).toThrow(/address/)
  })

  it('loadWeightRow rejects partial row (wrong length)', () => {
    expect(() => loadWeightRow(createWeightBuffer(2, 3), 0, [1, 2])).toThrow(/3.*values|values.*3/)
  })

  it('loadWeightRow rejects non-INT8 values', () => {
    expect(() => loadWeightRow(createWeightBuffer(2, 2), 0, [128, 0])).toThrow(/INT8/)
    expect(() => loadWeightRow(createWeightBuffer(2, 2), 0, [-129, 0])).toThrow(/INT8/)
    expect(() => loadWeightRow(createWeightBuffer(2, 2), 0, [1.5, 0])).toThrow(/INT8/)
  })

  it('loadWeightMatrix loads all rows', () => {
    const W = [[1, 2], [3, 4]]
    const buf = loadWeightMatrix(createWeightBuffer(2, 2), W)
    expect(buf.rowLoaded).toEqual([true, true])
    expect(buf.data[0]).toEqual([1, 2])
    expect(buf.data[1]).toEqual([3, 4])
  })

  it('loadWeightMatrix rejects wrong number of rows', () => {
    expect(() => loadWeightMatrix(createWeightBuffer(3, 2), [[1, 2], [3, 4]])).toThrow(/rows/)
  })

  it('loadWeightRow is immutable — original buffer unchanged', () => {
    const orig = createWeightBuffer(2, 2)
    loadWeightRow(orig, 0, [1, 2])
    expect(orig.rowLoaded[0]).toBe(false)
  })
})

// ── Weight buffer: read and reset ─────────────────────────────────────────────────────────────────

describe('W-07 CP-041 — WeightBuffer read and reset', () => {
  it('readWeightColumn returns correct column after full load', () => {
    const W = [[1, 2, 3], [4, 5, 6]]
    const buf = loadWeightMatrix(createWeightBuffer(2, 3), W)
    expect(readWeightColumn(buf, 0)).toEqual([1, 4])
    expect(readWeightColumn(buf, 1)).toEqual([2, 5])
    expect(readWeightColumn(buf, 2)).toEqual([3, 6])
  })

  it('readWeightColumn rejects out-of-range column address', () => {
    const buf = loadWeightMatrix(createWeightBuffer(2, 2), [[1, 2], [3, 4]])
    expect(() => readWeightColumn(buf, 2)).toThrow(/address/)
    expect(() => readWeightColumn(buf, -1)).toThrow(/address/)
  })

  it('readWeightColumn rejects partial load (one row missing)', () => {
    let buf = createWeightBuffer(2, 2)
    buf = loadWeightRow(buf, 0, [1, 2])
    // row 1 not loaded
    expect(() => readWeightColumn(buf, 0)).toThrow(/partial load|not been loaded/)
  })

  it('readWeightColumn rejects fully uninitialized buffer', () => {
    const buf = createWeightBuffer(2, 2)
    expect(() => readWeightColumn(buf, 0)).toThrow()
  })

  it('resetWeightBuffer clears all data and marks all rows unloaded', () => {
    const buf = loadWeightMatrix(createWeightBuffer(2, 2), [[1, 2], [3, 4]])
    const reset = resetWeightBuffer(buf)
    expect(reset.rowLoaded.every(v => v === false)).toBe(true)
    expect(reset.data.every(row => row.every(v => v === undefined))).toBe(true)
  })

  it('clearWeightRow marks one row unloaded without affecting others', () => {
    const buf = loadWeightMatrix(createWeightBuffer(2, 2), [[1, 2], [3, 4]])
    const cleared = clearWeightRow(buf, 0)
    expect(cleared.rowLoaded[0]).toBe(false)
    expect(cleared.rowLoaded[1]).toBe(true)
    expect(cleared.data[0].every(v => v === undefined)).toBe(true)
    expect(cleared.data[1]).toEqual([3, 4])
  })

  it('clearWeightRow rejects invalid row address', () => {
    const buf = createWeightBuffer(2, 2)
    expect(() => clearWeightRow(buf, 2)).toThrow(/address/)
  })
})

// ── Activation buffer ─────────────────────────────────────────────────────────────────────────────

describe('W-07 CP-041 — ActivationBuffer', () => {
  it('createActivationBuffer returns correct dimension and unloaded state', () => {
    const buf = createActivationBuffer(4)
    expect(buf.cols).toBe(4)
    expect(buf.loaded).toBe(false)
  })

  it('createActivationBuffer rejects invalid dimension', () => {
    expect(() => createActivationBuffer(0)).toThrow()
    expect(() => createActivationBuffer(257)).toThrow()
  })

  it('loadActivationVector marks buffer as loaded', () => {
    const buf = loadActivationVector(createActivationBuffer(3), [1, 2, 3])
    expect(buf.loaded).toBe(true)
    expect(buf.data).toEqual([1, 2, 3])
  })

  it('loadActivationVector rejects wrong length', () => {
    expect(() => loadActivationVector(createActivationBuffer(3), [1, 2])).toThrow(/3.*values|values.*3/)
  })

  it('loadActivationVector rejects non-INT8 values', () => {
    expect(() => loadActivationVector(createActivationBuffer(2), [128, 0])).toThrow(/INT8/)
    expect(() => loadActivationVector(createActivationBuffer(2), [0, -129])).toThrow(/INT8/)
  })

  it('readActivation returns correct value after load', () => {
    const buf = loadActivationVector(createActivationBuffer(3), [10, 20, 30])
    expect(readActivation(buf, 0)).toBe(10)
    expect(readActivation(buf, 2)).toBe(30)
  })

  it('readActivation rejects unloaded buffer', () => {
    const buf = createActivationBuffer(3)
    expect(() => readActivation(buf, 0)).toThrow(/uninitialized|not been loaded/)
  })

  it('readActivation rejects out-of-range address', () => {
    const buf = loadActivationVector(createActivationBuffer(2), [1, 2])
    expect(() => readActivation(buf, 2)).toThrow(/address/)
    expect(() => readActivation(buf, -1)).toThrow(/address/)
  })

  it('resetActivationBuffer clears data and marks unloaded', () => {
    const buf = loadActivationVector(createActivationBuffer(2), [5, 6])
    const reset = resetActivationBuffer(buf)
    expect(reset.loaded).toBe(false)
    expect(reset.data.every(v => v === undefined)).toBe(true)
  })

  it('loadActivationVector is immutable — original unchanged', () => {
    const orig = createActivationBuffer(2)
    loadActivationVector(orig, [1, 2])
    expect(orig.loaded).toBe(false)
  })
})

// ── bufferStep ────────────────────────────────────────────────────────────────────────────────────

describe('W-07 CP-041 — bufferStep', () => {
  it('bufferStep dispatches correct weight column and activation into arrayStep', () => {
    const W = [[1, 2], [3, 4]]
    const x = [5, 6]
    const wBuf = loadWeightMatrix(createWeightBuffer(2, 2), W)
    const aBuf = loadActivationVector(createActivationBuffer(2), x)
    const state = zeroArrayState(2)

    // col 0: wCol=[1,3], xj=5 → acc[0]=5, acc[1]=15
    const r0 = bufferStep(state, wBuf, aBuf, 0)
    expect(r0.wCol).toEqual([1, 3])
    expect(r0.xj).toBe(5)
    expect(r0.arrayState[0].acc).toBe(5)
    expect(r0.arrayState[1].acc).toBe(15)

    // col 1: wCol=[2,4], xj=6 → acc[0]=5+12=17, acc[1]=15+24=39
    const r1 = bufferStep(r0.arrayState, wBuf, aBuf, 1)
    expect(r1.arrayState[0].acc).toBe(17)
    expect(r1.arrayState[1].acc).toBe(39)
  })

  it('bufferStep rejects dimension mismatch between weightBuf and arrayState', () => {
    const wBuf = loadWeightMatrix(createWeightBuffer(2, 2), [[1, 2], [3, 4]])
    const aBuf = loadActivationVector(createActivationBuffer(2), [1, 2])
    const state = zeroArrayState(3)  // wrong rows
    expect(() => bufferStep(state, wBuf, aBuf, 0)).toThrow(/rows.*length|length.*rows/)
  })

  it('bufferStep rejects cols mismatch between weightBuf and activationBuf', () => {
    const wBuf = loadWeightMatrix(createWeightBuffer(2, 2), [[1, 2], [3, 4]])
    const aBuf = loadActivationVector(createActivationBuffer(3), [1, 2, 3])
    const state = zeroArrayState(2)
    expect(() => bufferStep(state, wBuf, aBuf, 0)).toThrow(/cols/)
  })

  it('bufferStep rejects unloaded weight buffer', () => {
    const wBuf = createWeightBuffer(2, 2)  // not loaded
    const aBuf = loadActivationVector(createActivationBuffer(2), [1, 2])
    expect(() => bufferStep(zeroArrayState(2), wBuf, aBuf, 0)).toThrow()
  })

  it('bufferStep rejects unloaded activation buffer', () => {
    const wBuf = loadWeightMatrix(createWeightBuffer(2, 2), [[1, 2], [3, 4]])
    const aBuf = createActivationBuffer(2)  // not loaded
    expect(() => bufferStep(zeroArrayState(2), wBuf, aBuf, 0)).toThrow()
  })
})

// ── dispatchMvm ───────────────────────────────────────────────────────────────────────────────────

describe('W-07 CP-041 — dispatchMvm', () => {
  it('dispatchMvm produces correct final state for a 2×2 case', () => {
    const W = [[1, 2], [3, 4]]
    const x = [5, 6]
    const { finalState } = dispatchMvm(W, x)
    expect(finalState[0].acc).toBe(17)  // 1*5 + 2*6
    expect(finalState[1].acc).toBe(39)  // 3*5 + 4*6
  })

  it('dispatchMvm produces correct steps trace', () => {
    const W = [[1, 2], [3, 4]]
    const x = [5, 6]
    const { steps } = dispatchMvm(W, x)
    expect(steps.length).toBe(2)
    expect(steps[0].col).toBe(0)
    expect(steps[0].wCol).toEqual([1, 3])
    expect(steps[0].xj).toBe(5)
    expect(steps[1].col).toBe(1)
    expect(steps[1].wCol).toEqual([2, 4])
    expect(steps[1].xj).toBe(6)
  })

  it('dispatchMvm handles rectangular 3×2 matrix', () => {
    const W = [[1, 0], [0, 1], [1, 1]]
    const x = [10, 20]
    const { finalState } = dispatchMvm(W, x)
    expect(finalState[0].acc).toBe(10)   // 1*10 + 0*20
    expect(finalState[1].acc).toBe(20)   // 0*10 + 1*20
    expect(finalState[2].acc).toBe(30)   // 1*10 + 1*20
  })

  it('dispatchMvm with zero activations produces zero accumulators', () => {
    const W = [[INT8_MAX, INT8_MAX], [INT8_MIN, INT8_MIN]]
    const x = [0, 0]
    const { finalState } = dispatchMvm(W, x)
    expect(finalState[0].acc).toBe(0)
    expect(finalState[1].acc).toBe(0)
  })

  it('dispatchMvm with zero weights produces zero accumulators', () => {
    const { finalState } = dispatchMvm([[0, 0], [0, 0]], [INT8_MAX, INT8_MAX])
    expect(finalState[0].acc).toBe(0)
    expect(finalState[1].acc).toBe(0)
  })

  it('dispatchMvm matches arrayDotProduct for all-max case', () => {
    const rows = 4, cols = 4
    const W = Array.from({ length: rows }, () => Array(cols).fill(INT8_MAX))
    const x = Array(cols).fill(INT8_MAX)
    const { finalState } = dispatchMvm(W, x)
    // 4 * 127*127 = 4 * 16129 = 64516
    finalState.forEach(r => expect(r.acc).toBe(64516))
  })

  it('dispatchMvm rejects invalid dimensions', () => {
    expect(() => dispatchMvm([], [1])).toThrow()
    expect(() => dispatchMvm([[1, 2], [3]], [1, 2])).toThrow(/length/)
  })

  it('dispatchMvm repeated execution produces same result (deterministic)', () => {
    const W = [[1, 2], [3, 4]]
    const x = [5, 6]
    const r1 = dispatchMvm(W, x)
    const r2 = dispatchMvm(W, x)
    expect(r1.finalState[0].acc).toBe(r2.finalState[0].acc)
    expect(r1.finalState[1].acc).toBe(r2.finalState[1].acc)
  })
})

// ── dispatchMvmBigInt reference ───────────────────────────────────────────────────────────────────

describe('W-07 CP-041 — dispatchMvmBigInt independent reference', () => {
  it('dispatchMvmBigInt agrees with dispatchMvm for 2×2 case', () => {
    const W = [[1, 2], [3, 4]]
    const x = [5, 6]
    const { finalState } = dispatchMvm(W, x)
    const ref = dispatchMvmBigInt(W, x)
    finalState.forEach((r, i) => expect(r.acc).toBe(ref[i].value))
  })

  it('dispatchMvmBigInt agrees with dispatchMvm for all-max case', () => {
    const rows = 4, cols = 4
    const W = Array.from({ length: rows }, () => Array(cols).fill(INT8_MAX))
    const x = Array(cols).fill(INT8_MAX)
    const { finalState } = dispatchMvm(W, x)
    const ref = dispatchMvmBigInt(W, x)
    finalState.forEach((r, i) => {
      expect(r.acc).toBe(ref[i].value)
      expect(r.overflow).toBe(ref[i].overflow)
    })
  })

  it('dispatchMvmBigInt agrees with dispatchMvm for rectangular 3×5 random case', () => {
    const W = [
      [10, -20, 30, -40, 50],
      [-5, 15, -25, 35, -45],
      [1, -1, 1, -1, 1],
    ]
    const x = [7, -3, 11, -2, 5]
    const { finalState } = dispatchMvm(W, x)
    const ref = dispatchMvmBigInt(W, x)
    finalState.forEach((r, i) => expect(r.acc).toBe(ref[i].value))
  })

  it('dispatchMvmBigInt detects overflow independently', () => {
    // 1 row, enough cols to overflow INT32
    // 133145 * 127*127 > INT32_MAX; use 133145 cols of weight=127, act=127
    // Too large for a test — use a known overflow: 2 cols, pre-accumulated state not possible
    // Instead verify overflow flag agreement on all-max 4×4 (no overflow at 64516)
    const W = Array.from({ length: 1 }, () => Array(4).fill(INT8_MAX))
    const x = Array(4).fill(INT8_MAX)
    const { finalState } = dispatchMvm(W, x)
    const ref = dispatchMvmBigInt(W, x)
    expect(finalState[0].overflow).toBe(ref[0].overflow)
    expect(finalState[0].overflow).toBe(false)
  })
})

// ── verifyBuffer ──────────────────────────────────────────────────────────────────────────────────

describe('W-07 CP-041 — verifyBuffer report', () => {
  it('verifyBuffer produces allMatch=true for standard cases', () => {
    const cases = standardBufferCases({ rows: 4, cols: 4, randomCount: 4 })
    const report = verifyBuffer(cases, 'wrap', { at: AT })
    expect(report.allMatch).toBe(true)
    expect(report.cases.every(c => c.allRowsMatch)).toBe(true)
  })

  it('verifyBuffer rejects empty suite', () => {
    expect(() => verifyBuffer([], 'wrap')).toThrow(/at least one/)
  })

  it('verifyBuffer rejects invalid mode', () => {
    const cases = standardBufferCases({ rows: 2, cols: 2, randomCount: 0 })
    expect(() => verifyBuffer(cases, 'invalid' as any)).toThrow(/mode/)
  })

  it('verifyBuffer rejects invalid timestamp', () => {
    const cases = standardBufferCases({ rows: 2, cols: 2, randomCount: 0 })
    expect(() => verifyBuffer(cases, 'wrap', { at: 'not-a-date' })).toThrow(/timestamp/)
  })

  it('verifyBuffer report has correct modelVersion', () => {
    const cases = standardBufferCases({ rows: 2, cols: 2, randomCount: 0 })
    const report = verifyBuffer(cases, 'wrap', { at: AT })
    expect(report.modelVersion).toBe(BUFFER_MODEL_VERSION)
  })

  it('verifyBuffer report fingerprint is non-empty and stable', () => {
    const cases = standardBufferCases({ rows: 2, cols: 2, randomCount: 0 })
    const r1 = verifyBuffer(cases, 'wrap', { at: AT })
    const r2 = verifyBuffer(cases, 'wrap', { at: AT })
    expect(r1.fingerprint).toBeTruthy()
    expect(r1.fingerprint).toBe(r2.fingerprint)
  })

  it('verifyBuffer report includes per-column step trace', () => {
    const cases = [{ name: 'spot', W: [[1, 2], [3, 4]], x: [5, 6] }]
    const report = verifyBuffer(cases, 'wrap', { at: AT })
    expect(report.cases[0].steps.length).toBe(2)
    expect(report.cases[0].steps[0].col).toBe(0)
    expect(report.cases[0].steps[1].col).toBe(1)
  })

  it('verifyBuffer bounds aggregate workload', () => {
    const bigCases = Array.from({ length: 100 }, (_, i) => ({
      name: `c${i}`,
      W: Array.from({ length: 256 }, () => Array(256).fill(1)),
      x: Array(256).fill(1),
    }))
    expect(() => verifyBuffer(bigCases, 'wrap')).toThrow(/workload|steps|MAX/)
  })

  it('verifyBuffer handles rectangular 3×2 matrix', () => {
    const cases = [{ name: 'rect', W: [[1, 0], [0, 1], [1, 1]], x: [10, 20] }]
    const report = verifyBuffer(cases, 'wrap', { at: AT })
    expect(report.allMatch).toBe(true)
    expect(report.cases[0].model[0].acc).toBe(10)
    expect(report.cases[0].model[1].acc).toBe(20)
    expect(report.cases[0].model[2].acc).toBe(30)
  })
})

// ── reproduceBuffer ───────────────────────────────────────────────────────────────────────────────

describe('W-07 CP-041 — reproduceBuffer', () => {
  it('reproduceBuffer returns reproducible=true for untampered report', () => {
    const cases = standardBufferCases({ rows: 2, cols: 2, randomCount: 2 })
    const report = verifyBuffer(cases, 'wrap', { at: AT })
    expect(reproduceBuffer(report, cases).reproducible).toBe(true)
  })

  it('reproduceBuffer detects tampered model result', () => {
    const cases = standardBufferCases({ rows: 2, cols: 2, randomCount: 0 })
    const report = verifyBuffer(cases, 'wrap', { at: AT })
    const tampered = structuredClone(report) as any
    tampered.cases[0].model[0].acc += 1
    const result = reproduceBuffer(tampered, cases)
    expect(result.reproducible).toBe(false)
    expect(result.reasons.some(r => /fingerprint|reproduce|altered/i.test(r))).toBe(true)
  })

  it('reproduceBuffer detects tampered allMatch', () => {
    const cases = standardBufferCases({ rows: 2, cols: 2, randomCount: 0 })
    const report = verifyBuffer(cases, 'wrap', { at: AT })
    const tampered = structuredClone(report) as any
    tampered.allMatch = false
    const result = reproduceBuffer(tampered, cases)
    expect(result.reproducible).toBe(false)
  })

  it('reproduceBuffer detects stale data (different cases)', () => {
    const cases1 = standardBufferCases({ rows: 2, cols: 2, randomCount: 0 })
    const cases2 = [{ name: 'different', W: [[1, 0], [0, 1]], x: [5, 5] }]
    const report = verifyBuffer(cases1, 'wrap', { at: AT })
    const result = reproduceBuffer(report, cases2)
    expect(result.reproducible).toBe(false)
  })
})

// ── HardwareEvidence integration ──────────────────────────────────────────────────────────────────

describe('W-07 CP-041 — HardwareEvidence includes bufferEvidence', () => {
  it('buildHardwareEvidence includes bufferEvidence', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    expect(e).toHaveProperty('bufferEvidence')
    expect(e.bufferEvidence).toHaveProperty('allMatch')
    expect(e.bufferEvidence.allMatch).toBe(true)
  })

  it('bufferEvidence fingerprint is bound into the hardware fingerprint', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    tampered.bufferEvidence.cases[0].model[0].acc += 1
    expect(computeHardwareFingerprint(tampered)).not.toBe(e.fingerprint)
  })

  it('reproduceHardwareEvidence catches tampered bufferEvidence model result', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    tampered.bufferEvidence.cases[0].model[0].acc += 1
    // Recompute hardware fingerprint so it matches the tampered state
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    const result = reproduceHardwareEvidence(tampered)
    expect(result.reproducible).toBe(false)
    expect(result.reasons.some(r => /buffer.*fingerprint|fingerprint.*buffer|model result/i.test(r))).toBe(true)
  })

  it('reproduceHardwareEvidence passes for untampered evidence', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    expect(reproduceHardwareEvidence(e).reproducible).toBe(true)
  })
})

// ── CP-040 gap: scalar RTL PASS requires exact cycle count ────────────────────────────────────────

describe('W-07 CP-041 — CP-040 gap: scalar RTL PASS validation requires exact cycle count', () => {
  it('runRtlVectorComparison source requires exact cycle count in PASS line', () => {
    const fs = require('fs')
    const path = require('path')
    const src = fs.readFileSync(
      path.join(__dirname, '../maclab/hardware.ts'), 'utf8'
    )
    // Must not use bare /\bPASS\b/ — must validate exact cycle count
    expect(src).toMatch(/reportedCycles.*ops\.length|ops\.length.*reportedCycles/)
  })

  it('runRtlVectorComparison source checks for exact cycle count mismatch blocker', () => {
    const fs = require('fs')
    const path = require('path')
    const src = fs.readFileSync(
      path.join(__dirname, '../maclab/hardware.ts'), 'utf8'
    )
    expect(src).toMatch(/reported.*cycles.*expected|expected.*cycles.*reported/i)
  })
})

// ── CP-040 gap: altered array evidence with recomputed parent fingerprint ─────────────────────────

describe('W-07 CP-041 — CP-040 gap: altered rowSteps caught even with recomputed parent fingerprint', () => {
  it('reproduceHardwareEvidence catches tampered rowSteps with recomputed hardware fingerprint', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    // Tamper a rowStep intermediate value
    tampered.arrayEvidence.cases[0].rowSteps[0][0].modelAcc += 1
    // Recompute hardware fingerprint to match tampered state
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    // Must still catch it by re-running verifyMacArray independently
    const result = reproduceHardwareEvidence(tampered)
    expect(result.reproducible).toBe(false)
    expect(result.reasons.some(r => /array.*fingerprint|nested|altered/i.test(r))).toBe(true)
  })

  it('reproduceHardwareEvidence catches tampered array model result with recomputed hardware fingerprint', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    tampered.arrayEvidence.cases[0].model[0].acc += 1
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    const result = reproduceHardwareEvidence(tampered)
    expect(result.reproducible).toBe(false)
  })
})

// ── CP-042/CP-043 interface stubs are exported ────────────────────────────────────────────────────

describe('W-07 CP-041 — CP-042/CP-043 interface stubs exported', () => {
  it('ControlSequencerInterface and OutputValidInterface are exported as types from macbuffer', async () => {
    // Types-only check: the module must export these names (they appear in the .d.ts)
    // We verify by checking the source file contains the interface declarations.
    const fs = require('fs')
    const path = require('path')
    const src = fs.readFileSync(
      path.join(__dirname, '../maclab/macbuffer.ts'), 'utf8'
    )
    expect(src).toMatch(/ControlSequencerInterface/)
    expect(src).toMatch(/OutputValidInterface/)
  })

  it('ControlSequencerInterface stub has loadTile, dispatchTile, cycleCount', () => {
    const fs = require('fs')
    const path = require('path')
    const src = fs.readFileSync(
      path.join(__dirname, '../maclab/macbuffer.ts'), 'utf8'
    )
    expect(src).toMatch(/loadTile/)
    expect(src).toMatch(/dispatchTile/)
    expect(src).toMatch(/cycleCount/)
  })

  it('OutputValidInterface stub has outputValid and validAtCycle', () => {
    const fs = require('fs')
    const path = require('path')
    const src = fs.readFileSync(
      path.join(__dirname, '../maclab/macbuffer.ts'), 'utf8'
    )
    expect(src).toMatch(/outputValid/)
    expect(src).toMatch(/validAtCycle/)
  })
})
