/**
 * W-07 CP-043 — Goga-MAC integrated accelerator model.
 *
 * Connects all five components into a single input-to-output path:
 *   WeightBuffer → ActivationBuffer → MAC Array → Controller → OutputSignal
 *
 * This is a single-tile, single-MVM model. Multi-tile execution is not implemented
 * and is not claimed. Each acceleratorRun dispatches exactly one matrix-vector multiply.
 *
 * No hardware latency, throughput, power efficiency or silicon area is claimed.
 */

import crypto from 'crypto'
import { exactHash } from '../seclab/evidence'
import { type OverflowMode, INT8_MIN, INT8_MAX, bigIntWrapInt32, bigIntSaturateInt32, INT32_MAX, INT32_MIN } from './mac'
import { MAX_ARRAY_ROWS, MAX_ARRAY_COLS } from './macarray'
import {
  createController, controllerLoad, controllerLoadActivations,
  controllerStart, controllerStep, controllerReset,
  type ControllerState,
} from './maccontroller'
import {
  createOutputSignal, updateOutputSignal, resetOutputSignal, acknowledgeOutput,
  type OutputSignal,
} from './macoutput'

export const ACCELERATOR_MODEL_VERSION = '0.1.0'

function assertDim(name: string, v: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max)
    throw new Error(`${name} must be an integer in [1, ${max}] (got ${String(v)})`)
  return v
}

// ── AcceleratorState ──────────────────────────────────────────────────────────────────────────────

export interface AcceleratorState {
  readonly rows: number
  readonly cols: number
  readonly mode: OverflowMode
  controller: ControllerState
  outputSignal: OutputSignal
}

export function createAccelerator(
  rows: number,
  cols: number,
  mode: OverflowMode = 'wrap',
): AcceleratorState {
  assertDim('rows', rows, MAX_ARRAY_ROWS)
  assertDim('cols', cols, MAX_ARRAY_COLS)
  if (typeof mode !== 'string' || !['wrap', 'saturate'].includes(mode))
    throw new Error(`overflow mode must be 'wrap' or 'saturate' (got ${String(mode)})`)
  return {
    rows, cols, mode,
    controller: createController(rows, cols, mode),
    outputSignal: createOutputSignal(rows),
  }
}

/** Load the full weight matrix. */
export function acceleratorLoad(acc: AcceleratorState, W: number[][]): AcceleratorState {
  if (!Array.isArray(W) || W.length !== acc.rows)
    throw new Error(`acceleratorLoad: expected ${acc.rows} rows, got ${W.length}`)
  let ctrl = acc.controller
  for (let i = 0; i < acc.rows; i++) ctrl = controllerLoad(ctrl, i, W[i])
  return { ...acc, controller: ctrl }
}

/** Load the activation vector. */
export function acceleratorLoadActivations(acc: AcceleratorState, x: number[]): AcceleratorState {
  const ctrl = controllerLoadActivations(acc.controller, x)
  return { ...acc, controller: ctrl }
}

/**
 * Run a complete matrix-vector multiply.
 * Steps through all columns and updates the output signal on completion.
 * Requires READY state (both buffers fully loaded).
 */
export function acceleratorRun(acc: AcceleratorState): AcceleratorState {
  let ctrl = controllerStart(acc.controller)
  for (let j = 0; j < acc.cols; j++) ctrl = controllerStep(ctrl)
  const sig = updateOutputSignal(acc.outputSignal, ctrl)
  return { ...acc, controller: ctrl, outputSignal: sig }
}

/** Reset the accelerator: clear controller and output signal. */
export function acceleratorReset(acc: AcceleratorState): AcceleratorState {
  return {
    ...acc,
    controller: controllerReset(acc.controller),
    outputSignal: resetOutputSignal(acc.outputSignal),
  }
}

/**
 * Acknowledge all rows: marks every output_valid row as consumed.
 * Requires DONE state with all rows valid.
 * Models the consumer driving ack[i]=1 for all i.
 * After ack, the accelerator is ready to accept new weights/activations.
 */
export function acceleratorAck(acc: AcceleratorState): AcceleratorState {
  if (acc.controller.status !== 'DONE')
    throw new Error(`acceleratorAck: controller must be in DONE state (got ${acc.controller.status})`)
  let sig = acc.outputSignal
  for (let i = 0; i < acc.rows; i++) {
    if (!sig.outputValid[i])
      throw new Error(`acceleratorAck: row ${i} outputValid is false — result not yet available`)
    sig = acknowledgeOutput(sig, i)
  }
  return { ...acc, outputSignal: sig }
}

/**
 * Reload weights and activations for a second MVM, then run it.
 * Requires that all rows have been acknowledged (acceleratorAck called first).
 * Resets the controller to IDLE, loads new W and x, and runs.
 * Models back-to-back MVM without a full hardware reset.
 */
export function acceleratorReloadAndRun(
  acc: AcceleratorState,
  W: number[][],
  x: number[],
): AcceleratorState {
  if (!acc.outputSignal.acknowledged.every(v => v))
    throw new Error('acceleratorReloadAndRun: all rows must be acknowledged before reloading')
  // Reset controller (clears accumulators and buffers) and output signal
  let next = acceleratorReset(acc)
  // Load new weights and activations
  next = acceleratorLoad(next, W)
  next = acceleratorLoadActivations(next, x)
  // Run
  return acceleratorRun(next)
}

// ── verification report ───────────────────────────────────────────────────────────────────────────

export interface AcceleratorCaseResult {
  name: string
  rows: number
  cols: number
  mode: OverflowMode
  W: number[][]
  x: number[]
  finalAcc: number[]
  referenceAcc: number[]
  /** Per-row sticky overflow flag from the controller's arrayState after execution. */
  overflowFlags: boolean[]
  outputValid: boolean[]
  validAtCycle: (number | null)[]
  completionCycle: number | null
  loadingCycles: number
  computeCycles: number
  allRowsMatch: boolean
  firstMismatchRow: number | null
}

export interface AcceleratorReport {
  id: string
  at: string
  modelVersion: string
  mode: OverflowMode
  cases: AcceleratorCaseResult[]
  allMatch: boolean
  /**
   * SHA-256 of ordered inputs (W, x, dims), output values (finalAcc), overflow flags,
   * and execution mode — binds the full numerical result to the report.
   */
  outputChecksum: string
  fingerprint: string
}

export interface AcceleratorTestCase {
  name: string
  W: number[][]
  x: number[]
}

function newId(): string {
  try { return `macacc-${crypto.randomUUID()}` } catch { return `macacc-${Date.now()}` }
}

function bigIntRef(W: number[][], x: number[], mode: OverflowMode): number[] {
  return W.map(wRow => {
    let exact = 0n
    for (let j = 0; j < x.length; j++) exact += BigInt(wRow[j]) * BigInt(x[j])
    if (mode === 'saturate') return bigIntSaturateInt32(exact)
    return bigIntWrapInt32(exact)
  })
}

export function verifyAccelerator(
  cases: AcceleratorTestCase[],
  mode: OverflowMode = 'wrap',
  opts: { id?: string; at?: string } = {},
): AcceleratorReport {
  if (typeof mode !== 'string' || !['wrap', 'saturate'].includes(mode))
    throw new Error(`overflow mode must be 'wrap' or 'saturate' (got ${String(mode)})`)
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at)))
    throw new Error(`invalid timestamp "${opts.at}"`)
  if (cases.length === 0)
    throw new Error('verifyAccelerator requires at least one test case')

  const MAX_TOTAL_STEPS = 1_000_000
  let totalSteps = 0
  for (const c of cases) {
    totalSteps += c.W.length * c.x.length
    if (totalSteps > MAX_TOTAL_STEPS)
      throw new Error(`verifyAccelerator: aggregate workload ${totalSteps} steps exceeds bound (${MAX_TOTAL_STEPS})`)
  }

  const results: AcceleratorCaseResult[] = cases.map(c => {
    const rows = c.W.length
    const cols = c.x.length
    assertDim('rows', rows, MAX_ARRAY_ROWS)
    assertDim('cols', cols, MAX_ARRAY_COLS)

    let acc = createAccelerator(rows, cols, mode)
    acc = acceleratorLoad(acc, c.W)
    acc = acceleratorLoadActivations(acc, c.x)
    acc = acceleratorRun(acc)

    const finalAcc = acc.controller.arrayState.map(r => r.acc)
    const referenceAcc = bigIntRef(c.W, c.x, mode)
    const overflowFlags = acc.controller.arrayState.map(r => r.overflow)

    let firstMismatchRow: number | null = null
    for (let i = 0; i < rows; i++) {
      if (finalAcc[i] !== referenceAcc[i]) { firstMismatchRow = i; break }
    }

    return {
      name: c.name, rows, cols, mode,
      W: c.W, x: c.x,
      finalAcc, referenceAcc, overflowFlags,
      outputValid: [...acc.outputSignal.outputValid],
      validAtCycle: [...acc.outputSignal.validAtCycle],
      completionCycle: acc.controller.completionCycle,
      loadingCycles: acc.controller.loadingCycles,
      computeCycles: acc.controller.computeCycles,
      allRowsMatch: firstMismatchRow === null,
      firstMismatchRow,
    }
  })

  const report: AcceleratorReport = {
    id: opts.id?.trim() || newId(),
    at: (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString(),
    modelVersion: ACCELERATOR_MODEL_VERSION,
    mode,
    cases: results,
    allMatch: results.every(r => r.allRowsMatch),
    outputChecksum: computeAcceleratorOutputChecksum(results, cases, mode),
    fingerprint: '',
  }
  report.fingerprint = computeAcceleratorFingerprint(report, cases)
  return report
}

function computeAcceleratorOutputChecksum(
  results: AcceleratorCaseResult[],
  cases: AcceleratorTestCase[],
  mode: OverflowMode,
): string {
  return crypto.createHash('sha256').update(JSON.stringify({
    mode,
    cases: cases.map((c, i) => ({
      name: c.name,
      rows: c.W.length,
      cols: c.x.length,
      W: c.W,
      x: c.x,
      finalAcc: results[i].finalAcc,
      overflowFlags: results[i].overflowFlags,
    })),
  })).digest('hex')
}

export function computeAcceleratorFingerprint(
  report: AcceleratorReport,
  cases: AcceleratorTestCase[],
): string {
  return exactHash({
    modelVersion: report.modelVersion,
    mode: report.mode,
    outputChecksum: report.outputChecksum,
    inputs: cases.map(c => ({ name: c.name, rows: c.W.length, cols: c.x.length, W: c.W, x: c.x })),
    cases: report.cases.map(c => ({
      name: c.name, rows: c.rows, cols: c.cols, mode: c.mode,
      finalAcc: c.finalAcc, referenceAcc: c.referenceAcc, overflowFlags: c.overflowFlags,
      outputValid: c.outputValid, validAtCycle: c.validAtCycle,
      completionCycle: c.completionCycle,
      loadingCycles: c.loadingCycles, computeCycles: c.computeCycles,
      allRowsMatch: c.allRowsMatch, firstMismatchRow: c.firstMismatchRow,
    })),
    allMatch: report.allMatch,
  })
}

export function reproduceAccelerator(
  report: AcceleratorReport,
  cases: AcceleratorTestCase[],
): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []
  if (computeAcceleratorFingerprint(report, cases) !== report.fingerprint)
    reasons.push('the report does not match its own fingerprint — it was altered after recording')
  const fresh = verifyAccelerator(cases, report.mode, { at: report.at })
  if (fresh.fingerprint !== report.fingerprint) {
    reasons.push('re-running the verification produced a different fingerprint — it does not reproduce')
  } else {
    // Check outputChecksum independently.
    if (fresh.outputChecksum !== report.outputChecksum)
      reasons.push('outputChecksum does not reproduce — output values or overflow flags were altered after recording')
    for (let ci = 0; ci < fresh.cases.length; ci++) {
      const fc = fresh.cases[ci], ec = report.cases[ci]
      if (!ec) { reasons.push(`case ${ci} missing`); break }
      for (let ri = 0; ri < fc.finalAcc.length; ri++) {
        if (fc.finalAcc[ri] !== ec.finalAcc[ri]) {
          reasons.push(`case "${ec.name}" row ${ri} finalAcc does not reproduce — altered after recording`)
          break
        }
        if (fc.referenceAcc[ri] !== ec.referenceAcc[ri]) {
          reasons.push(`case "${ec.name}" row ${ri} referenceAcc does not reproduce — altered after recording`)
          break
        }
        if (fc.overflowFlags[ri] !== ec.overflowFlags[ri]) {
          reasons.push(`case "${ec.name}" row ${ri} overflowFlags does not reproduce — altered after recording`)
          break
        }
        if (fc.validAtCycle[ri] !== ec.validAtCycle[ri]) {
          reasons.push(`case "${ec.name}" row ${ri} validAtCycle does not reproduce — altered after recording`)
          break
        }
        if (fc.outputValid[ri] !== ec.outputValid[ri]) {
          reasons.push(`case "${ec.name}" row ${ri} outputValid does not reproduce — altered after recording`)
          break
        }
      }
      if (reasons.length > 0) break
    }
  }
  return { reproducible: reasons.length === 0, reasons }
}

// ── standard accelerator test cases ──────────────────────────────────────────────────────────────

function mulberry32(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6D2B79F5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function randInt8(rng: () => number): number {
  return INT8_MIN + Math.floor(rng() * (INT8_MAX - INT8_MIN + 1))
}

export function standardAcceleratorCases(opts: {
  rows?: number; cols?: number; randomCount?: number; seed?: number
} = {}): AcceleratorTestCase[] {
  const rows = opts.rows ?? 4
  const cols = opts.cols ?? 4
  assertDim('rows', rows, MAX_ARRAY_ROWS)
  assertDim('cols', cols, MAX_ARRAY_COLS)
  const randomCount = opts.randomCount ?? 4
  const rng = mulberry32(opts.seed ?? 0x1234ABCD)
  const fill2d = (v: number) => Array.from({ length: rows }, () => Array.from({ length: cols }, () => v))
  const cases: AcceleratorTestCase[] = [
    { name: 'all +max·+max', W: fill2d(INT8_MAX), x: Array(cols).fill(INT8_MAX) },
    { name: 'all -min·-min', W: fill2d(INT8_MIN), x: Array(cols).fill(INT8_MIN) },
    { name: 'zero activations', W: fill2d(INT8_MAX), x: Array(cols).fill(0) },
    { name: 'zero weights', W: fill2d(0), x: Array(cols).fill(INT8_MAX) },
    { name: 'identity weights', W: Array.from({ length: rows }, (_, i) => Array.from({ length: cols }, (_, j) => (i === j ? 1 : 0))), x: Array(cols).fill(INT8_MAX) },
  ]
  for (let i = 0; i < randomCount; i++) {
    cases.push({
      name: `random#${i}`,
      W: Array.from({ length: rows }, () => Array.from({ length: cols }, () => randInt8(rng))),
      x: Array.from({ length: cols }, () => randInt8(rng)),
    })
  }
  return cases
}
