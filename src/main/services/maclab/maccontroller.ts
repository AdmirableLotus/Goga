/**
 * W-07 CP-042 — Goga-MAC execution controller.
 *
 * A deterministic state machine that coordinates the weight buffer, activation buffer,
 * and MAC processing array through a complete matrix-vector multiply.
 *
 * States: IDLE → LOADING → READY → RUNNING → DONE (or ERROR on invalid operation)
 *
 * Cycle accounting:
 *   loadingCycles   — one per weight row loaded
 *   computeCycles   — one per column dispatched (equals cols after full MVM)
 *   completionCycle — total cycles elapsed when DONE is reached
 *
 * CP-043 preparation: computeOutputValidContract defines the timing contract for
 * output-valid signaling. This is a SOFTWARE MODEL only — no hardware latency claimed.
 */

import crypto from 'crypto'
import { exactHash } from '../seclab/evidence'
import { type OverflowMode, INT8_MIN, INT8_MAX, bigIntWrapInt32, bigIntSaturateInt32, INT32_MAX, INT32_MIN } from './mac'
import {
  MAX_ARRAY_ROWS, MAX_ARRAY_COLS,
  zeroArrayState, type ArrayState,
} from './macarray'
import {
  createWeightBuffer, loadWeightRow, createActivationBuffer, loadActivationVector,
  resetWeightBuffer, resetActivationBuffer, bufferStep,
  type WeightBuffer, type ActivationBuffer,
} from './macbuffer'

export const CONTROLLER_MODEL_VERSION = '0.1.0'

export type ControllerStatus = 'IDLE' | 'LOADING' | 'READY' | 'RUNNING' | 'DONE' | 'ERROR'

export interface ControllerTransition {
  from: ControllerStatus
  to: ControllerStatus
  cycle: number
  reason: string
}

export interface ControllerState {
  readonly rows: number
  readonly cols: number
  readonly mode: OverflowMode
  status: ControllerStatus
  weightBuffer: WeightBuffer
  activationBuffer: ActivationBuffer
  arrayState: ArrayState
  /** Number of weight rows loaded so far (one loading cycle per row). */
  loadingCycles: number
  /** Number of column dispatches completed. */
  computeCycles: number
  /** Total cycle at which DONE was reached (loadingCycles + computeCycles). */
  completionCycle: number | null
  /** Ordered log of all state transitions. */
  transitions: ControllerTransition[]
  /** Current column index being dispatched (0..cols-1 during RUNNING). */
  currentCol: number
}

// ── validation helpers ────────────────────────────────────────────────────────────────────────────

function assertDim(name: string, v: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max)
    throw new Error(`${name} must be an integer in [1, ${max}] (got ${String(v)})`)
  return v
}

function transition(
  ctrl: ControllerState,
  to: ControllerStatus,
  reason: string,
): ControllerState {
  const cycle = ctrl.loadingCycles + ctrl.computeCycles
  return {
    ...ctrl,
    status: to,
    transitions: [...ctrl.transitions, { from: ctrl.status, to, cycle, reason }],
  }
}

// ── factory ───────────────────────────────────────────────────────────────────────────────────────

export function createController(
  rows: number,
  cols: number,
  mode: OverflowMode = 'wrap',
): ControllerState {
  assertDim('rows', rows, MAX_ARRAY_ROWS)
  assertDim('cols', cols, MAX_ARRAY_COLS)
  if (typeof mode !== 'string' || !['wrap', 'saturate'].includes(mode))
    throw new Error(`overflow mode must be 'wrap' or 'saturate' (got ${String(mode)})`)
  return {
    rows, cols, mode,
    status: 'IDLE',
    weightBuffer: createWeightBuffer(rows, cols),
    activationBuffer: createActivationBuffer(cols),
    arrayState: zeroArrayState(rows),
    loadingCycles: 0,
    computeCycles: 0,
    completionCycle: null,
    transitions: [],
    currentCol: 0,
  }
}

// ── load operations ───────────────────────────────────────────────────────────────────────────────

/** Load one weight row. Transitions IDLE→LOADING on first call. */
export function controllerLoad(
  ctrl: ControllerState,
  row: number,
  values: number[],
): ControllerState {
  if (ctrl.status === 'RUNNING' || ctrl.status === 'DONE')
    throw new Error(`controllerLoad: cannot load weights in ${ctrl.status} state`)
  if (ctrl.status === 'ERROR')
    throw new Error('controllerLoad: controller is in ERROR state — reset before reuse')

  let next = ctrl
  if (ctrl.status === 'IDLE') {
    next = transition(ctrl, 'LOADING', 'first weight row load')
  }

  // loadWeightRow validates row address and INT8 values
  const newWBuf = loadWeightRow(next.weightBuffer, row, values)
  const updatedCtrl: ControllerState = {
    ...next,
    weightBuffer: newWBuf,
    loadingCycles: next.loadingCycles + 1,
  }
  // If activations are already loaded and all weight rows are now loaded → READY
  const allWeightsNow = newWBuf.rowLoaded.every(v => v)
  if (allWeightsNow && updatedCtrl.activationBuffer.loaded) {
    return transition(updatedCtrl, 'READY', 'all weights and activations loaded')
  }
  return updatedCtrl
}

/** Load the activation vector. Requires at least one weight row to be loaded. */
export function controllerLoadActivations(
  ctrl: ControllerState,
  x: number[],
): ControllerState {
  if (ctrl.status === 'IDLE')
    throw new Error('controllerLoadActivations: cannot load activations before any weight row is loaded')
  if (ctrl.status === 'RUNNING' || ctrl.status === 'DONE')
    throw new Error(`controllerLoadActivations: cannot load activations in ${ctrl.status} state`)
  if (ctrl.status === 'ERROR')
    throw new Error('controllerLoadActivations: controller is in ERROR state — reset before reuse')

  // loadActivationVector validates length and INT8 values
  const newABuf = loadActivationVector(ctrl.activationBuffer, x)

  // Transition to READY only when all weight rows are loaded
  const allWeightsLoaded = ctrl.weightBuffer.rowLoaded.every(v => v)
  let next: ControllerState = { ...ctrl, activationBuffer: newABuf }
  if (allWeightsLoaded) {
    next = transition(next, 'READY', 'all weights and activations loaded')
  }
  return next
}

// ── execution operations ──────────────────────────────────────────────────────────────────────────

/** Start execution. Requires READY state. Transitions READY→RUNNING. */
export function controllerStart(ctrl: ControllerState): ControllerState {
  if (ctrl.status === 'RUNNING')
    throw new Error('controllerStart: overlapping start — controller is already RUNNING')
  if (ctrl.status !== 'READY')
    throw new Error(`controllerStart: cannot start from ${ctrl.status} state — must be READY`)
  return {
    ...transition(ctrl, 'RUNNING', 'execution started'),
    currentCol: 0,
  }
}

/** Advance one compute cycle: dispatch the next column. Transitions RUNNING→DONE when complete. */
export function controllerStep(ctrl: ControllerState): ControllerState {
  if (ctrl.status !== 'RUNNING')
    throw new Error(`controllerStep: not running (status=${ctrl.status})`)

  const result = bufferStep(ctrl.arrayState, ctrl.weightBuffer, ctrl.activationBuffer, ctrl.currentCol, ctrl.mode)
  const nextCol = ctrl.currentCol + 1
  const nextComputeCycles = ctrl.computeCycles + 1

  if (nextCol >= ctrl.cols) {
    // All columns dispatched — transition to DONE
    const completionCycle = ctrl.loadingCycles + nextComputeCycles
    const doneCtrl: ControllerState = {
      ...ctrl,
      arrayState: result.arrayState,
      computeCycles: nextComputeCycles,
      currentCol: nextCol,
      completionCycle,
    }
    return transition(doneCtrl, 'DONE', `all ${ctrl.cols} columns dispatched`)
  }

  return {
    ...ctrl,
    arrayState: result.arrayState,
    computeCycles: nextComputeCycles,
    currentCol: nextCol,
  }
}

// ── reset and clear ───────────────────────────────────────────────────────────────────────────────

/** Reset to IDLE: zero cycle counts, reset array state, keep buffer dimensions. */
export function controllerReset(ctrl: ControllerState): ControllerState {
  return {
    ...ctrl,
    status: 'IDLE',
    weightBuffer: resetWeightBuffer(ctrl.weightBuffer),
    activationBuffer: resetActivationBuffer(ctrl.activationBuffer),
    arrayState: zeroArrayState(ctrl.rows),
    loadingCycles: 0,
    computeCycles: 0,
    completionCycle: null,
    transitions: [],
    currentCol: 0,
  }
}

/** Clear to IDLE: same as reset but also explicitly clears buffer contents. */
export function controllerClear(ctrl: ControllerState): ControllerState {
  return controllerReset(ctrl)
}

// ── CP-043: output-valid timing contract ─────────────────────────────────────────────────────────

export interface OutputValidContract {
  /** True for each row whose accumulator holds a valid result (only true when DONE). */
  outputValid: boolean[]
  /** Cycle at which each row's output became valid. Null when not yet valid. */
  validAtCycle: (number | null)[]
  /** Explicit disclaimer: this is a software model cycle count, not measured hardware latency. */
  note: string
}

/**
 * Compute the output-valid timing contract for the current controller state.
 * All rows become valid simultaneously at completionCycle when DONE.
 * This is a SOFTWARE MODEL only — no hardware latency, throughput or power is claimed.
 */
export function computeOutputValidContract(ctrl: ControllerState): OutputValidContract {
  const done = ctrl.status === 'DONE'
  return {
    outputValid: Array(ctrl.rows).fill(done),
    validAtCycle: Array(ctrl.rows).fill(done ? ctrl.completionCycle : null),
    note: 'Software model cycle count only — no hardware latency, throughput or power efficiency is claimed or implied.',
  }
}

// ── verification report ───────────────────────────────────────────────────────────────────────────

export interface ControllerCaseResult {
  name: string
  rows: number
  cols: number
  mode: OverflowMode
  W: number[][]
  x: number[]
  /** Per-row final accumulator from the controller. */
  finalAcc: number[]
  /** Per-row independent BigInt reference. */
  referenceAcc: number[]
  allRowsMatch: boolean
  firstMismatchRow: number | null
  loadingCycles: number
  computeCycles: number
  completionCycle: number | null
  transitions: ControllerTransition[]
}

export interface ControllerReport {
  id: string
  at: string
  modelVersion: string
  mode: OverflowMode
  cases: ControllerCaseResult[]
  allMatch: boolean
  fingerprint: string
}

export interface ControllerTestCase {
  name: string
  W: number[][]
  x: number[]
}

function newId(): string {
  try { return `macctrl-${crypto.randomUUID()}` } catch { return `macctrl-${Date.now()}` }
}

function bigIntRef(
  W: number[][], x: number[], mode: OverflowMode,
): number[] {
  return W.map(wRow => {
    let exact = 0n
    for (let j = 0; j < x.length; j++) exact += BigInt(wRow[j]) * BigInt(x[j])
    if (mode === 'saturate') return bigIntSaturateInt32(exact)
    return bigIntWrapInt32(exact)
  })
}

export function verifyController(
  cases: ControllerTestCase[],
  mode: OverflowMode = 'wrap',
  opts: { id?: string; at?: string } = {},
): ControllerReport {
  if (typeof mode !== 'string' || !['wrap', 'saturate'].includes(mode))
    throw new Error(`overflow mode must be 'wrap' or 'saturate' (got ${String(mode)})`)
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at)))
    throw new Error(`invalid timestamp "${opts.at}"`)
  if (cases.length === 0)
    throw new Error('verifyController requires at least one test case')

  // Bound total work (rows × cols × cases) before allocating.
  const MAX_TOTAL_STEPS = 1_000_000
  let totalSteps = 0
  for (const c of cases) {
    totalSteps += c.W.length * c.x.length
    if (totalSteps > MAX_TOTAL_STEPS)
      throw new Error(`verifyController: aggregate workload ${totalSteps} steps exceeds bound (${MAX_TOTAL_STEPS})`)
  }

  const results: ControllerCaseResult[] = cases.map(c => {
    const rows = c.W.length
    const cols = c.x.length
    assertDim('rows', rows, MAX_ARRAY_ROWS)
    assertDim('cols', cols, MAX_ARRAY_COLS)

    let ctrl = createController(rows, cols, mode)
    for (let i = 0; i < rows; i++) ctrl = controllerLoad(ctrl, i, c.W[i])
    ctrl = controllerLoadActivations(ctrl, c.x)
    ctrl = controllerStart(ctrl)
    for (let j = 0; j < cols; j++) ctrl = controllerStep(ctrl)

    const finalAcc = ctrl.arrayState.map(r => r.acc)
    const referenceAcc = bigIntRef(c.W, c.x, mode)

    let firstMismatchRow: number | null = null
    for (let i = 0; i < rows; i++) {
      if (finalAcc[i] !== referenceAcc[i]) { firstMismatchRow = i; break }
    }

    return {
      name: c.name, rows, cols, mode,
      W: c.W, x: c.x,
      finalAcc, referenceAcc,
      allRowsMatch: firstMismatchRow === null,
      firstMismatchRow,
      loadingCycles: ctrl.loadingCycles,
      computeCycles: ctrl.computeCycles,
      completionCycle: ctrl.completionCycle,
      transitions: ctrl.transitions,
    }
  })

  const report: ControllerReport = {
    id: opts.id?.trim() || newId(),
    at: (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString(),
    modelVersion: CONTROLLER_MODEL_VERSION,
    mode,
    cases: results,
    allMatch: results.every(r => r.allRowsMatch),
    fingerprint: '',
  }
  report.fingerprint = computeControllerFingerprint(report, cases)
  return report
}

export function computeControllerFingerprint(
  report: ControllerReport,
  cases: ControllerTestCase[],
): string {
  return exactHash({
    modelVersion: report.modelVersion,
    mode: report.mode,
    inputs: cases.map(c => ({ name: c.name, rows: c.W.length, cols: c.x.length, W: c.W, x: c.x })),
    cases: report.cases.map(c => ({
      name: c.name, rows: c.rows, cols: c.cols, mode: c.mode,
      finalAcc: c.finalAcc, referenceAcc: c.referenceAcc,
      allRowsMatch: c.allRowsMatch, firstMismatchRow: c.firstMismatchRow,
      loadingCycles: c.loadingCycles, computeCycles: c.computeCycles,
      completionCycle: c.completionCycle, transitions: c.transitions,
    })),
    allMatch: report.allMatch,
  })
}

export function reproduceController(
  report: ControllerReport,
  cases: ControllerTestCase[],
): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []
  if (computeControllerFingerprint(report, cases) !== report.fingerprint)
    reasons.push('the report does not match its own fingerprint — it was altered after recording')
  const fresh = verifyController(cases, report.mode, { at: report.at })
  if (fresh.fingerprint !== report.fingerprint) {
    reasons.push('re-running the verification produced a different fingerprint — it does not reproduce')
  } else {
    // Direct comparison of finalAcc, referenceAcc, and transitions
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
      }
      if (reasons.length > 0) break
      if (fc.transitions.length !== ec.transitions.length ||
          fc.transitions.some((t, i) => t.to !== ec.transitions[i]?.to)) {
        reasons.push(`case "${ec.name}" transitions log does not reproduce — altered after recording`)
        break
      }
    }
  }
  return { reproducible: reasons.length === 0, reasons }
}

// ── standard controller test cases ───────────────────────────────────────────────────────────────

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

export function standardControllerCases(opts: {
  rows?: number; cols?: number; randomCount?: number; seed?: number
} = {}): ControllerTestCase[] {
  const rows = opts.rows ?? 4
  const cols = opts.cols ?? 4
  assertDim('rows', rows, MAX_ARRAY_ROWS)
  assertDim('cols', cols, MAX_ARRAY_COLS)
  const randomCount = opts.randomCount ?? 4
  const rng = mulberry32(opts.seed ?? 0xFEEDFACE)
  const fill2d = (v: number) => Array.from({ length: rows }, () => Array.from({ length: cols }, () => v))
  const cases: ControllerTestCase[] = [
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
