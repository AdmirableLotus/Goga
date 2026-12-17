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
 * Acknowledge one row's result. Clears outputValid[row] immediately.
 * No-op if the accelerator is not in DONE state or the row is not valid
 * (mirrors RTL: ack is ignored when output_valid[i]=0).
 * Throws only if row is out of range.
 */
export function acceleratorAckRow(acc: AcceleratorState, row: number): AcceleratorState {
  if (row < 0 || row >= acc.rows)
    throw new Error(`acceleratorAckRow: row ${row} out of range [0, ${acc.rows - 1}]`)
  // No-op if not in DONE or row not valid (RTL ignores ack when output_valid[i]=0)
  if (acc.controller.status !== 'DONE') return acc
  if (!acc.outputSignal.outputValid[row]) return acc
  const sig = acknowledgeOutput(acc.outputSignal, row)
  return { ...acc, outputSignal: sig }
}

/**
 * Acknowledge all rows that currently have outputValid=true.
 * No-op if not in DONE state (mirrors RTL: ack ignored outside DONE).
 * Does not require all rows to be valid — acks only the valid ones.
 * After all rows are acknowledged the accelerator is ready to reload.
 */
export function acceleratorAck(acc: AcceleratorState): AcceleratorState {
  if (acc.controller.status !== 'DONE') return acc
  let sig = acc.outputSignal
  for (let i = 0; i < acc.rows; i++) {
    if (sig.outputValid[i]) sig = acknowledgeOutput(sig, i)
  }
  return { ...acc, outputSignal: sig }
}

/**
 * Reload weights and activations for a second MVM, then run it.
 * Requires that no output rows are still pending (all outputValid cleared).
 * Resets the controller to IDLE, loads new W and x, and runs.
 * Models back-to-back MVM without a full hardware reset.
 */
export function acceleratorReloadAndRun(
  acc: AcceleratorState,
  W: number[][],
  x: number[],
): AcceleratorState {
  if (acc.outputSignal.outputValid.some(v => v))
    throw new Error('acceleratorReloadAndRun: pending output rows must be acknowledged before reloading')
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

// ── multi-run sequence evidence ──────────────────────────────────────────────────────────────────
//
// CP-052: sequence-level evidence binding inputs, outputs, ack transitions,
// overflow flags and measured SW model cycles for back-to-back MVMs.

export interface MultiRunStep {
  runIndex: number
  name: string
  W: number[][]
  x: number[]
  finalAcc: number[]
  referenceAcc: number[]
  overflowFlags: boolean[]
  /** outputValid state immediately after run (before ack). */
  outputValidBeforeAck: boolean[]
  /** outputValid state after all-rows ack. */
  outputValidAfterAck: boolean[]
  completionCycle: number | null
  allRowsMatch: boolean
}

export interface MultiRunSequenceEvidence {
  id: string
  at: string
  modelVersion: string
  mode: OverflowMode
  rows: number
  cols: number
  steps: MultiRunStep[]
  allMatch: boolean
  /** SHA-256 binding all inputs, outputs, overflow flags and ack transitions. */
  sequenceChecksum: string
  fingerprint: string
}

function newSeqId(): string {
  try { return `macseq-${crypto.randomUUID()}` } catch { return `macseq-${Date.now()}` }
}

/**
 * Run a sequence of back-to-back MVMs on a single accelerator instance.
 * Each step: load W/x, run, record outputs, ack all rows, reload for next.
 * Returns sequence-level evidence binding all inputs, outputs and transitions.
 * No hardware latency, throughput, power or silicon area is claimed.
 */
export function runMultiRunSequence(
  runs: Array<{ name: string; W: number[][]; x: number[] }>,
  mode: OverflowMode = 'wrap',
  opts: { id?: string; at?: string } = {},
): MultiRunSequenceEvidence {
  if (runs.length === 0) throw new Error('runMultiRunSequence: at least one run required')
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at)))
    throw new Error(`invalid timestamp "${opts.at}"`)
  const rows = runs[0].W.length
  const cols = runs[0].x.length
  assertDim('rows', rows, MAX_ARRAY_ROWS)
  assertDim('cols', cols, MAX_ARRAY_COLS)

  // CP-054: enforce workload bound before allocating.
  const MAX_TOTAL_STEPS = 1_000_000
  let totalSteps = 0
  for (const r of runs) {
    totalSteps += r.W.length * r.x.length
    if (totalSteps > MAX_TOTAL_STEPS)
      throw new Error(`runMultiRunSequence: aggregate workload ${totalSteps} steps exceeds bound (${MAX_TOTAL_STEPS})`)
  }

  // CP-054: freeze inputs — deep-copy W and x so callers cannot mutate them after the call.
  const frozenRuns = runs.map(r => ({
    name: r.name,
    W: r.W.map(row => [...row]),
    x: [...r.x],
  }))

  let state = createAccelerator(rows, cols, mode)
  const steps: MultiRunStep[] = []

  for (let ri = 0; ri < frozenRuns.length; ri++) {
    const run = frozenRuns[ri]
    if (run.W.length !== rows || run.x.length !== cols)
      throw new Error(`runMultiRunSequence: run ${ri} dimensions mismatch (expected ${rows}x${cols})`)
    state = acceleratorLoad(state, run.W)
    state = acceleratorLoadActivations(state, run.x)
    state = acceleratorRun(state)

    const finalAcc = state.controller.arrayState.map(r => r.acc)
    const referenceAcc = bigIntRef(run.W, run.x, mode)
    const overflowFlags = state.controller.arrayState.map(r => r.overflow)
    const outputValidBeforeAck = [...state.outputSignal.outputValid]

    // Ack all rows
    state = acceleratorAck(state)
    const outputValidAfterAck = [...state.outputSignal.outputValid]

    let allRowsMatch = true
    for (let i = 0; i < rows; i++) {
      if (finalAcc[i] !== referenceAcc[i]) { allRowsMatch = false; break }
    }

    steps.push({
      runIndex: ri,
      name: run.name,
      W: run.W,
      x: run.x,
      finalAcc,
      referenceAcc,
      overflowFlags,
      outputValidBeforeAck,
      outputValidAfterAck,
      completionCycle: state.controller.completionCycle,
      allRowsMatch,
    })

    // Reset for next run (if not last)
    if (ri < frozenRuns.length - 1) {
      state = acceleratorReset(state)
    }
  }

  const allMatch = steps.every(s => s.allRowsMatch)
  const sequenceChecksum = crypto.createHash('sha256').update(JSON.stringify({
    mode, rows, cols,
    steps: steps.map(s => ({
      runIndex: s.runIndex, name: s.name,
      W: s.W, x: s.x,
      finalAcc: s.finalAcc, referenceAcc: s.referenceAcc,
      overflowFlags: s.overflowFlags,
      outputValidBeforeAck: s.outputValidBeforeAck,
      outputValidAfterAck: s.outputValidAfterAck,
      completionCycle: s.completionCycle,
    })),
  })).digest('hex')

  const evidence: MultiRunSequenceEvidence = {
    id: opts.id?.trim() || newSeqId(),
    at: (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString(),
    modelVersion: ACCELERATOR_MODEL_VERSION,
    mode, rows, cols, steps, allMatch, sequenceChecksum,
    fingerprint: '',
  }
  evidence.fingerprint = exactHash({
    modelVersion: evidence.modelVersion,
    mode: evidence.mode,
    rows: evidence.rows,
    cols: evidence.cols,
    allMatch: evidence.allMatch,
    sequenceChecksum: evidence.sequenceChecksum,
    steps: steps.map(s => ({
      runIndex: s.runIndex, name: s.name,
      finalAcc: s.finalAcc, referenceAcc: s.referenceAcc,
      overflowFlags: s.overflowFlags,
      outputValidBeforeAck: s.outputValidBeforeAck,
      outputValidAfterAck: s.outputValidAfterAck,
      completionCycle: s.completionCycle,
      allRowsMatch: s.allRowsMatch,
    })),
  })
  return evidence
}

/**
 * CP-054: independently reproduce a MultiRunSequenceEvidence record.
 * Re-runs the sequence from the stored inputs and compares all outputs,
 * overflow flags, ack transitions, cycle counts and fingerprint.
 * Rejects tampered evidence even when the parent fingerprint was recomputed.
 */
export function reproduceMultiRunSequence(
  evidence: MultiRunSequenceEvidence,
  runs: Array<{ name: string; W: number[][]; x: number[] }>,
): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []

  // Self-consistency: fingerprint must match stored value.
  const recomputedFp = exactHash({
    modelVersion: evidence.modelVersion,
    mode: evidence.mode,
    rows: evidence.rows,
    cols: evidence.cols,
    allMatch: evidence.allMatch,
    sequenceChecksum: evidence.sequenceChecksum,
    steps: evidence.steps.map(s => ({
      runIndex: s.runIndex, name: s.name,
      finalAcc: s.finalAcc, referenceAcc: s.referenceAcc,
      overflowFlags: s.overflowFlags,
      outputValidBeforeAck: s.outputValidBeforeAck,
      outputValidAfterAck: s.outputValidAfterAck,
      completionCycle: s.completionCycle,
      allRowsMatch: s.allRowsMatch,
    })),
  })
  if (recomputedFp !== evidence.fingerprint)
    reasons.push('sequence evidence does not match its own fingerprint — it was altered after recording')

  // Independent re-run.
  let fresh: MultiRunSequenceEvidence
  try {
    fresh = runMultiRunSequence(runs, evidence.mode, { at: evidence.at })
  } catch (err) {
    reasons.push(`reproduceMultiRunSequence: re-run failed: ${err instanceof Error ? err.message : String(err)}`)
    return { reproducible: false, reasons }
  }

  if (fresh.fingerprint !== evidence.fingerprint) {
    reasons.push('re-running the sequence produced a different fingerprint — it does not reproduce')
    // Still check per-step values to give specific failure reasons.
  }
  if (fresh.sequenceChecksum !== evidence.sequenceChecksum)
    reasons.push('sequenceChecksum does not reproduce — output values or overflow flags were altered after recording')
  if (fresh.allMatch !== evidence.allMatch)
    reasons.push('allMatch does not reproduce — altered after recording')

  for (let si = 0; si < fresh.steps.length; si++) {
    const fs = fresh.steps[si], es = evidence.steps[si]
    if (!es) { reasons.push(`step ${si} missing from stored evidence`); break }
    for (let ri = 0; ri < fresh.rows; ri++) {
      if (fs.finalAcc[ri] !== es.finalAcc[ri]) {
        reasons.push(`step ${si} row ${ri} finalAcc does not reproduce — altered after recording`); break
      }
      if (fs.referenceAcc[ri] !== es.referenceAcc[ri]) {
        reasons.push(`step ${si} row ${ri} referenceAcc does not reproduce — altered after recording`); break
      }
      if (fs.overflowFlags[ri] !== es.overflowFlags[ri]) {
        reasons.push(`step ${si} row ${ri} overflowFlags does not reproduce — altered after recording`); break
      }
      if (fs.outputValidBeforeAck[ri] !== es.outputValidBeforeAck[ri]) {
        reasons.push(`step ${si} row ${ri} outputValidBeforeAck does not reproduce — altered after recording`); break
      }
      if (fs.outputValidAfterAck[ri] !== es.outputValidAfterAck[ri]) {
        reasons.push(`step ${si} row ${ri} outputValidAfterAck does not reproduce — altered after recording`); break
      }
    }
    if (fs.completionCycle !== es.completionCycle)
      reasons.push(`step ${si} completionCycle does not reproduce — altered after recording`)
    if (fs.allRowsMatch !== es.allRowsMatch)
      reasons.push(`step ${si} allRowsMatch does not reproduce — altered after recording`)
    if (reasons.length > 0) break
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
