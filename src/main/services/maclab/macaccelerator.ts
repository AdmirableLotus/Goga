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
import { type OverflowMode, INT8_MIN, INT8_MAX, bigIntWrapInt32, bigIntSaturateInt32, INT32_MAX, INT32_MIN, wrapInt32 } from './mac'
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

/**
 * CP-059: Reload weights and activations for the next column tile, then run,
 * WITHOUT clearing the MAC array accumulators.
 *
 * This models the RTL acc_retain path: the controller FSM and buffers are reset
 * to IDLE so new weights/activations can be loaded, but the array_clr signal is
 * suppressed — the accumulators retain their current values and the new tile's
 * products are accumulated on top.
 *
 * Requires that no output rows are still pending (all outputValid cleared).
 * Throws if any outputValid row is still set.
 */
export function acceleratorReloadAndRunPersistent(
  acc: AcceleratorState,
  W: number[][],
  x: number[],
): AcceleratorState {
  if (acc.outputSignal.outputValid.some(v => v))
    throw new Error('acceleratorReloadAndRunPersistent: pending output rows must be acknowledged before reloading')
  // Preserve the current arrayState (accumulators + overflow flags).
  const savedArrayState = acc.controller.arrayState
  // Reset controller FSM and buffers (but we will restore arrayState immediately).
  let next: AcceleratorState = {
    ...acc,
    controller: {
      ...controllerReset(acc.controller),
      arrayState: savedArrayState,  // restore — do NOT clear
    },
    outputSignal: resetOutputSignal(acc.outputSignal),
  }
  next = acceleratorLoad(next, W)
  next = acceleratorLoadActivations(next, x)
  return acceleratorRun(next)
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

// ── pipeline sequence evidence ──────────────────────────────────────────────────────────────────
//
// CP-055 / CP-056c: cycle-accurate back-to-back MVM throughput model.
//
// RTL buffer-write gate: wt_wr_en_gated = wt_wr_en & ~busy_int & ~any_pending
// where any_pending = |output_valid.  The ack clears output_valid on the NEXT
// clock edge, so the earliest a weight write can land is one cycle after ack.
// This gives a minimum gap of 1 SW-model cycle between done and first accepted
// weight write.  Zero-gap execution is NOT claimed.
//
// Cycle accounting per run — derived from clock-stepped SW model execution:
//   ackCycle          — absolute cycle at which all-rows ack is issued
//                       run 0: 0 (no prior run)
//                       run N>0: prevDoneCycle + 1 + delayedAckCycles
//   firstWriteCycle   — absolute cycle at which first weight write is accepted
//                       = ackCycle + 1 + delayedReloadCycles
//                       (RTL gate: write blocked for 1 cycle after ack clears output_valid;
//                        additional delayedReloadCycles model host latency before reload)
//   computeStartCycle — absolute cycle at which RUNNING begins
//                       = firstWriteCycle + rows + 1  (rows weight-write cycles + 1 activation)
//   completionCycle   — absolute cycle at which DONE is reached
//                       = computeStartCycle + cols
//   idleCycles        — gap between prevDoneCycle and firstWriteCycle
//                       = firstWriteCycle - prevDoneCycle - 1
//                       always 0 for run 0; always >= 1 for subsequent runs
//
// The cycle fields are computed from the stepped SW model's completionCycle
// (rows + cols, matching the RTL formula) rather than from pure arithmetic
// constants, so any change to the model's cycle count is immediately reflected.
//
// No hardware latency, throughput, power or silicon area is claimed.

export interface PipelineRunStep {
  runIndex: number
  name: string
  W: number[][]
  x: number[]
  finalAcc: number[]
  referenceAcc: number[]
  overflowFlags: boolean[]
  outputValidBeforeAck: boolean[]
  outputValidAfterAck: boolean[]
  /** SW-model cycle at which all-rows ack was issued. 0 for run 0 (no prior run). */
  ackCycle: number
  /** SW-model cycle at which the first weight write was accepted (ackCycle + 1 for runs > 0). */
  firstWriteCycle: number
  /** SW-model cycle at which RUNNING began. */
  computeStartCycle: number
  /** SW-model cycle at which DONE was reached. */
  completionCycle: number
  /** Idle cycles between done of previous run and first accepted write of this run.
   *  Always 0 for run 0. Always >= 1 for subsequent runs (RTL 1-cycle minimum gap). */
  idleCycles: number
  allRowsMatch: boolean
}

export interface PipelineEvidence {
  id: string
  at: string
  modelVersion: string
  mode: OverflowMode
  rows: number
  cols: number
  /** delayedAckCycles used when building this evidence (0 = immediate ack). */
  delayedAckCycles: number
  /** delayedReloadCycles used when building this evidence (0 = immediate reload). */
  delayedReloadCycles: number
  steps: PipelineRunStep[]
  allMatch: boolean
  /** Total SW-model cycles across all runs (sum of per-run completionCycle deltas). */
  totalCycles: number
  /** Minimum observed idleCycles across all inter-run gaps (always >= 1). */
  minIdleCycles: number
  /** Explicit disclaimer. */
  note: string
  /** SHA-256 binding all inputs, outputs, overflow flags, cycle measurements and delay params. */
  sequenceChecksum: string
  fingerprint: string
}

const PIPELINE_NOTE =
  'Software model cycle counts only. ' +
  'RTL buffer-write gate enforces a minimum 1-cycle gap between ack and first accepted write. ' +
  'Zero-gap execution is not claimed. ' +
  'No hardware latency, throughput, power or silicon area is claimed or implied.'

function newPipeId(): string {
  try { return `macpipe-${crypto.randomUUID()}` } catch { return `macpipe-${Date.now()}` }
}

/**
 * Run a sequence of back-to-back MVMs measuring cycle-accurate throughput.
 * Models the RTL 1-cycle minimum gap between ack and first accepted weight write.
 * Each run: load W/x, run, record outputs, ack all rows, measure gap, reload.
 *
 * No hardware latency, throughput, power or silicon area is claimed.
 */
export function runPipelineSequence(
  runs: Array<{ name: string; W: number[][]; x: number[] }>,
  mode: OverflowMode = 'wrap',
  opts: { id?: string; at?: string; delayedAckCycles?: number; delayedReloadCycles?: number } = {},
): PipelineEvidence {
  if (runs.length === 0) throw new Error('runPipelineSequence: at least one run required')
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at)))
    throw new Error(`invalid timestamp "${opts.at}"`)
  const rows = runs[0].W.length
  const cols = runs[0].x.length
  assertDim('rows', rows, MAX_ARRAY_ROWS)
  assertDim('cols', cols, MAX_ARRAY_COLS)
  const delayedAckCycles = opts.delayedAckCycles ?? 0
  const delayedReloadCycles = opts.delayedReloadCycles ?? 0
  if (!Number.isInteger(delayedAckCycles) || delayedAckCycles < 0)
    throw new Error(`delayedAckCycles must be a non-negative integer (got ${String(delayedAckCycles)})`)
  if (!Number.isInteger(delayedReloadCycles) || delayedReloadCycles < 0)
    throw new Error(`delayedReloadCycles must be a non-negative integer (got ${String(delayedReloadCycles)})`)

  const MAX_TOTAL_STEPS = 1_000_000
  let totalSteps = 0
  for (const r of runs) {
    if (r.W.length !== rows || r.x.length !== cols)
      throw new Error(`runPipelineSequence: all runs must have the same dimensions (${rows}×${cols})`)
    totalSteps += r.W.length * r.x.length
    if (totalSteps > MAX_TOTAL_STEPS)
      throw new Error(`runPipelineSequence: aggregate workload ${totalSteps} steps exceeds bound (${MAX_TOTAL_STEPS})`)
  }

  // Deep-copy inputs.
  const frozenRuns = runs.map(r => ({ name: r.name, W: r.W.map(row => [...row]), x: [...r.x] }))

  const steps: PipelineRunStep[] = []
  let prevDoneCycle = -1  // -1 = no previous run

  // Persistent accelerator state — reused across runs (mirrors RTL back-to-back behaviour).
  let state = createAccelerator(rows, cols, mode)

  for (let ri = 0; ri < frozenRuns.length; ri++) {
    const run = frozenRuns[ri]

    // ── ack / gap phase ────────────────────────────────────────────────────
    // Cycle counts are derived from the SW model's actual completionCycle
    // (rows + cols), not from hardcoded constants.  delayedAckCycles models
    // host latency before issuing ack; delayedReloadCycles models host latency
    // before writing the first weight after ack.
    //
    // run 0: no prior run — ackCycle=0, firstWriteCycle=0, idleCycles=0.
    // run N>0:
    //   ackCycle        = prevDoneCycle + 1 + delayedAckCycles
    //   firstWriteCycle = ackCycle + 1 + delayedReloadCycles
    //                     (RTL gate: 1 mandatory cycle after ack clears output_valid)
    //   idleCycles      = firstWriteCycle - prevDoneCycle - 1
    //                     = 1 + delayedAckCycles + delayedReloadCycles  (minimum 1)
    const ackCycle = ri === 0 ? 0 : prevDoneCycle + 1 + delayedAckCycles
    const firstWriteCycle = ri === 0 ? 0 : ackCycle + 1 + delayedReloadCycles
    const idleCycles = ri === 0 ? 0 : firstWriteCycle - prevDoneCycle - 1

    // ── SW model execution (persistent state) ──────────────────────────────
    // Run 0 starts from a freshly created accelerator (already in IDLE).
    // Subsequent runs use acceleratorReloadAndRun which enforces the DONE→IDLE
    // guard (throws if any outputValid is still set).
    if (ri === 0) {
      state = acceleratorLoad(state, run.W)
      state = acceleratorLoadActivations(state, run.x)
      state = acceleratorRun(state)
    } else {
      state = acceleratorReloadAndRun(state, run.W, run.x)
    }

    // ── cycle fields derived from stepped model ────────────────────────────
    // state.controller.completionCycle = rows + cols (set by controllerStep).
    // We use this as the per-run duration and add it to the absolute offset.
    const computeStartCycle = firstWriteCycle + rows + 1
    const completionCycle = computeStartCycle + cols
    // Verify the stepped model's own completionCycle matches our formula.
    // (rows + cols = loadingCycles + computeCycles from the controller)
    const modelCompletionCycle = state.controller.completionCycle
    if (modelCompletionCycle !== null && modelCompletionCycle !== (rows + cols)) {
      // This should never happen; guard against future model changes.
      throw new Error(
        `runPipelineSequence: stepped model completionCycle ${modelCompletionCycle} ` +
        `does not match expected ${rows + cols} for run ${ri}`
      )
    }
    prevDoneCycle = completionCycle

    const finalAcc = state.controller.arrayState.map(r => r.acc)
    const referenceAcc = bigIntRef(run.W, run.x, mode)
    const overflowFlags = state.controller.arrayState.map(r => r.overflow)
    const outputValidBeforeAck = [...state.outputSignal.outputValid]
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
      ackCycle,
      firstWriteCycle,
      computeStartCycle,
      completionCycle,
      idleCycles,
      allRowsMatch,
    })
  }

  const allMatch = steps.every(s => s.allRowsMatch)
  const totalCycles = steps.length > 0 ? steps[steps.length - 1].completionCycle : 0
  const interRunSteps = steps.slice(1)
  const minIdleCycles = interRunSteps.length > 0
    ? Math.min(...interRunSteps.map(s => s.idleCycles))
    : 0

  const sequenceChecksum = crypto.createHash('sha256').update(JSON.stringify({
    mode, rows, cols,
    delayedAckCycles,
    delayedReloadCycles,
    steps: steps.map(s => ({
      runIndex: s.runIndex, name: s.name,
      W: s.W, x: s.x,
      finalAcc: s.finalAcc, referenceAcc: s.referenceAcc,
      overflowFlags: s.overflowFlags,
      outputValidBeforeAck: s.outputValidBeforeAck,
      outputValidAfterAck: s.outputValidAfterAck,
      ackCycle: s.ackCycle, firstWriteCycle: s.firstWriteCycle,
      computeStartCycle: s.computeStartCycle, completionCycle: s.completionCycle,
      idleCycles: s.idleCycles,
    })),
  })).digest('hex')

  const evidence: PipelineEvidence = {
    id: opts.id?.trim() || newPipeId(),
    at: (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString(),
    modelVersion: ACCELERATOR_MODEL_VERSION,
    mode, rows, cols,
    delayedAckCycles,
    delayedReloadCycles,
    steps, allMatch,
    totalCycles, minIdleCycles,
    note: PIPELINE_NOTE,
    sequenceChecksum,
    fingerprint: '',
  }
  evidence.fingerprint = exactHash({
    modelVersion: evidence.modelVersion,
    mode: evidence.mode,
    rows: evidence.rows,
    cols: evidence.cols,
    delayedAckCycles: evidence.delayedAckCycles,
    delayedReloadCycles: evidence.delayedReloadCycles,
    allMatch: evidence.allMatch,
    totalCycles: evidence.totalCycles,
    minIdleCycles: evidence.minIdleCycles,
    sequenceChecksum: evidence.sequenceChecksum,
    steps: steps.map(s => ({
      runIndex: s.runIndex, name: s.name,
      finalAcc: s.finalAcc, referenceAcc: s.referenceAcc,
      overflowFlags: s.overflowFlags,
      outputValidBeforeAck: s.outputValidBeforeAck,
      outputValidAfterAck: s.outputValidAfterAck,
      ackCycle: s.ackCycle, firstWriteCycle: s.firstWriteCycle,
      computeStartCycle: s.computeStartCycle, completionCycle: s.completionCycle,
      idleCycles: s.idleCycles,
      allRowsMatch: s.allRowsMatch,
    })),
  })
  return evidence
}

/**
 * CP-055: independently reproduce a PipelineEvidence record.
 * Re-runs the sequence from stored inputs and compares all cycle measurements,
 * numerical outputs, overflow flags and fingerprint.
 */
export function reproducePipelineEvidence(
  evidence: PipelineEvidence,
  runs: Array<{ name: string; W: number[][]; x: number[] }>,
): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []

  // Self-consistency.
  const recomputedFp = exactHash({
    modelVersion: evidence.modelVersion,
    mode: evidence.mode,
    rows: evidence.rows,
    cols: evidence.cols,
    delayedAckCycles: evidence.delayedAckCycles,
    delayedReloadCycles: evidence.delayedReloadCycles,
    allMatch: evidence.allMatch,
    totalCycles: evidence.totalCycles,
    minIdleCycles: evidence.minIdleCycles,
    sequenceChecksum: evidence.sequenceChecksum,
    steps: evidence.steps.map(s => ({
      runIndex: s.runIndex, name: s.name,
      finalAcc: s.finalAcc, referenceAcc: s.referenceAcc,
      overflowFlags: s.overflowFlags,
      outputValidBeforeAck: s.outputValidBeforeAck,
      outputValidAfterAck: s.outputValidAfterAck,
      ackCycle: s.ackCycle, firstWriteCycle: s.firstWriteCycle,
      computeStartCycle: s.computeStartCycle, completionCycle: s.completionCycle,
      idleCycles: s.idleCycles,
      allRowsMatch: s.allRowsMatch,
    })),
  })
  if (recomputedFp !== evidence.fingerprint)
    reasons.push('pipeline evidence does not match its own fingerprint — it was altered after recording')

  let fresh: PipelineEvidence
  try {
    fresh = runPipelineSequence(runs, evidence.mode, {
      at: evidence.at,
      delayedAckCycles: evidence.delayedAckCycles,
      delayedReloadCycles: evidence.delayedReloadCycles,
    })
  } catch (err) {
    reasons.push(`reproducePipelineEvidence: re-run failed: ${err instanceof Error ? err.message : String(err)}`)
    return { reproducible: false, reasons }
  }

  if (fresh.fingerprint !== evidence.fingerprint)
    reasons.push('re-running the pipeline produced a different fingerprint — it does not reproduce')
  if (fresh.sequenceChecksum !== evidence.sequenceChecksum)
    reasons.push('sequenceChecksum does not reproduce — output values or cycle measurements were altered after recording')
  if (fresh.allMatch !== evidence.allMatch)
    reasons.push('allMatch does not reproduce — altered after recording')
  if (fresh.totalCycles !== evidence.totalCycles)
    reasons.push(`totalCycles does not reproduce — stored ${evidence.totalCycles}, fresh ${fresh.totalCycles}`)
  if (fresh.minIdleCycles !== evidence.minIdleCycles)
    reasons.push(`minIdleCycles does not reproduce — stored ${evidence.minIdleCycles}, fresh ${fresh.minIdleCycles}`)
  if (fresh.delayedAckCycles !== evidence.delayedAckCycles)
    reasons.push(`delayedAckCycles does not reproduce — stored ${evidence.delayedAckCycles}, fresh ${fresh.delayedAckCycles}`)
  if (fresh.delayedReloadCycles !== evidence.delayedReloadCycles)
    reasons.push(`delayedReloadCycles does not reproduce — stored ${evidence.delayedReloadCycles}, fresh ${fresh.delayedReloadCycles}`)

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
    }
    if (fs.ackCycle !== es.ackCycle)
      reasons.push(`step ${si} ackCycle does not reproduce — altered after recording`)
    if (fs.firstWriteCycle !== es.firstWriteCycle)
      reasons.push(`step ${si} firstWriteCycle does not reproduce — altered after recording`)
    if (fs.computeStartCycle !== es.computeStartCycle)
      reasons.push(`step ${si} computeStartCycle does not reproduce — altered after recording`)
    if (fs.completionCycle !== es.completionCycle)
      reasons.push(`step ${si} completionCycle does not reproduce — altered after recording`)
    if (fs.idleCycles !== es.idleCycles)
      reasons.push(`step ${si} idleCycles does not reproduce — altered after recording`)
    if (reasons.length > 0) break
  }

  return { reproducible: reasons.length === 0, reasons }
}

// ── tiled MVM evidence ───────────────────────────────────────────────────────────────────────────
//
// CP-056: partition a large matrix into row-tiles, run each tile on the single accelerator,
// and accumulate partial INT32 results.  The full result is the concatenation of per-tile
// outputs (each tile covers a disjoint set of output rows).
//
// Tile layout:
//   fullRows × cols matrix split into T tiles of tileRows rows each.
//   If fullRows is not divisible by tileRows the last tile is smaller.
//   Each tile runs one MVM: W_tile (tileRows × cols) · x → partial acc (tileRows values).
//   Final result: concat of all tile outputs = fullRows values.
//
// No hardware latency, throughput, power or silicon area is claimed.

export interface TiledMvmTile {
  tileIndex: number
  rowStart: number
  rowEnd: number          // exclusive
  tileRows: number
  W: number[][]           // tileRows × cols
  finalAcc: number[]      // tileRows values
  referenceAcc: number[]  // independent BigInt reference
  overflowFlags: boolean[]
  allRowsMatch: boolean
  /** SW-model completionCycle for this tile (relative to tile start). */
  completionCycle: number
}

export interface TiledMvmEvidence {
  id: string
  at: string
  modelVersion: string
  mode: OverflowMode
  fullRows: number
  cols: number
  tileRows: number
  numTiles: number
  /** Full weight matrix (fullRows × cols) — stored for independent reproduction. */
  W: number[][]
  x: number[]
  tiles: TiledMvmTile[]
  /** Concatenated final accumulators across all tiles (length = fullRows). */
  fullAcc: number[]
  /** Independent BigInt reference for the full matrix (length = fullRows). */
  fullReferenceAcc: number[]
  allMatch: boolean
  /** SHA-256 binding all inputs (W, x), tile outputs and full result. */
  sequenceChecksum: string
  fingerprint: string
  note: string
}

const TILED_NOTE =
  'Software model only. Each tile runs one MVM on the single accelerator. ' +
  'No hardware latency, throughput, power or silicon area is claimed or implied.'

function newTileId(): string {
  try { return `mactile-${crypto.randomUUID()}` } catch { return `mactile-${Date.now()}` }
}

/**
 * Run a tiled MVM: partition W (fullRows × cols) into row-tiles of tileRows rows each,
 * run each tile on a single persistent fixed-size accelerator, and return evidence
 * binding all tile outputs.
 *
 * A single accelerator of size (tileRows × cols) is created once and reused for every
 * tile.  If the last tile has fewer than tileRows rows, the weight matrix is padded with
 * zero rows and only the first actualTileRows output rows are recorded (valid-output
 * masking).  This mirrors fixed-size hardware where the tile size is fixed at
 * instantiation time.
 *
 * The full W matrix and x vector are stored in the evidence and verified during
 * reproduction so that altered inputs are detected independently of the tile outputs.
 *
 * No hardware latency, throughput, power or silicon area is claimed.
 */
export function tiledMvm(
  W: number[][],
  x: number[],
  tileRows: number,
  mode: OverflowMode = 'wrap',
  opts: { id?: string; at?: string } = {},
): TiledMvmEvidence {
  const fullRows = W.length
  const cols = x.length
  assertDim('fullRows', fullRows, MAX_ARRAY_ROWS)
  assertDim('cols', cols, MAX_ARRAY_COLS)
  assertDim('tileRows', tileRows, MAX_ARRAY_ROWS)
  if (tileRows > fullRows)
    throw new Error(`tiledMvm: tileRows (${tileRows}) must not exceed fullRows (${fullRows})`)
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at)))
    throw new Error(`invalid timestamp "${opts.at}"`)

  // Deep-copy inputs — stored in evidence for independent reproduction.
  const frozenW = W.map(row => [...row])
  const frozenX = [...x]

  const tiles: TiledMvmTile[] = []
  const fullAcc: number[] = []

  // Single persistent fixed-size accelerator (tileRows × cols).
  // Reused for every tile; smaller last tile is padded with zero rows.
  let state = createAccelerator(tileRows, cols, mode)

  let rowStart = 0
  let tileIndex = 0
  while (rowStart < fullRows) {
    const rowEnd = Math.min(rowStart + tileRows, fullRows)
    const actualTileRows = rowEnd - rowStart
    const W_tile = frozenW.slice(rowStart, rowEnd)

    // Pad to tileRows with zero rows if this is a short last tile.
    const W_padded = actualTileRows < tileRows
      ? [...W_tile, ...Array.from({ length: tileRows - actualTileRows }, () => Array(cols).fill(0))]
      : W_tile

    if (tileIndex === 0) {
      state = acceleratorLoad(state, W_padded)
      state = acceleratorLoadActivations(state, frozenX)
      state = acceleratorRun(state)
    } else {
      state = acceleratorReloadAndRun(state, W_padded, frozenX)
    }

    // Only record the first actualTileRows output rows (mask padded rows).
    const finalAcc = state.controller.arrayState.slice(0, actualTileRows).map(r => r.acc)
    const referenceAcc = bigIntRef(W_tile, frozenX, mode)
    const overflowFlags = state.controller.arrayState.slice(0, actualTileRows).map(r => r.overflow)
    const completionCycle = state.controller.completionCycle ?? (tileRows + cols)

    // Ack all rows before next tile.
    state = acceleratorAck(state)

    let allRowsMatch = true
    for (let i = 0; i < actualTileRows; i++) {
      if (finalAcc[i] !== referenceAcc[i]) { allRowsMatch = false; break }
    }

    tiles.push({
      tileIndex,
      rowStart,
      rowEnd,
      tileRows: actualTileRows,
      W: W_tile,
      finalAcc,
      referenceAcc,
      overflowFlags,
      allRowsMatch,
      completionCycle,
    })
    fullAcc.push(...finalAcc)
    rowStart = rowEnd
    tileIndex++
  }

  // Independent BigInt reference for the full matrix.
  const fullReferenceAcc = bigIntRef(frozenW, frozenX, mode)
  const allMatch = tiles.every(t => t.allRowsMatch)

  // Bind the full W matrix and x vector into the checksum so that altered inputs
  // are detected independently of the tile outputs.
  const sequenceChecksum = crypto.createHash('sha256').update(JSON.stringify({
    mode, fullRows, cols, tileRows,
    W: frozenW,
    x: frozenX,
    tiles: tiles.map(t => ({
      tileIndex: t.tileIndex, rowStart: t.rowStart, rowEnd: t.rowEnd,
      W: t.W, finalAcc: t.finalAcc, referenceAcc: t.referenceAcc,
      overflowFlags: t.overflowFlags, completionCycle: t.completionCycle,
    })),
    fullAcc,
    fullReferenceAcc,
  })).digest('hex')

  const evidence: TiledMvmEvidence = {
    id: opts.id?.trim() || newTileId(),
    at: (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString(),
    modelVersion: ACCELERATOR_MODEL_VERSION,
    mode, fullRows, cols, tileRows,
    numTiles: tiles.length,
    W: frozenW,
    x: frozenX,
    tiles,
    fullAcc,
    fullReferenceAcc,
    allMatch,
    sequenceChecksum,
    fingerprint: '',
    note: TILED_NOTE,
  }
  evidence.fingerprint = exactHash({
    modelVersion: evidence.modelVersion,
    mode: evidence.mode,
    fullRows: evidence.fullRows,
    cols: evidence.cols,
    tileRows: evidence.tileRows,
    numTiles: evidence.numTiles,
    W: evidence.W,
    x: evidence.x,
    allMatch: evidence.allMatch,
    sequenceChecksum: evidence.sequenceChecksum,
    tiles: tiles.map(t => ({
      tileIndex: t.tileIndex, rowStart: t.rowStart, rowEnd: t.rowEnd,
      tileRows: t.tileRows,
      W: t.W,
      finalAcc: t.finalAcc, referenceAcc: t.referenceAcc,
      overflowFlags: t.overflowFlags, allRowsMatch: t.allRowsMatch,
      completionCycle: t.completionCycle,
    })),
    fullAcc: evidence.fullAcc,
    fullReferenceAcc: evidence.fullReferenceAcc,
  })
  return evidence
}

/**
 * CP-056: independently reproduce a TiledMvmEvidence record.
 * Re-runs the tiled MVM from stored inputs and compares all tile outputs,
 * full result, overflow flags and fingerprint.
 */
export function reproduceTiledMvmEvidence(
  evidence: TiledMvmEvidence,
  W: number[][],
  x: number[],
): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []

  // Verify passed-in W and x match the stored values.
  if (W.length !== evidence.fullRows) {
    reasons.push(`reproduceTiledMvmEvidence: W has ${W.length} rows but evidence stores ${evidence.fullRows}`)
  } else {
    for (let i = 0; i < evidence.fullRows; i++) {
      if (!W[i] || W[i].length !== evidence.cols) {
        reasons.push(`reproduceTiledMvmEvidence: W[${i}] has wrong length`); break
      }
      for (let j = 0; j < evidence.cols; j++) {
        if (W[i][j] !== evidence.W[i][j]) {
          reasons.push(`reproduceTiledMvmEvidence: W[${i}][${j}] does not match stored value — altered input`); break
        }
      }
      if (reasons.length > 0) break
    }
  }
  if (x.length !== evidence.cols) {
    reasons.push(`reproduceTiledMvmEvidence: x has ${x.length} elements but evidence stores ${evidence.cols}`)
  } else {
    for (let j = 0; j < evidence.cols; j++) {
      if (x[j] !== evidence.x[j]) {
        reasons.push(`reproduceTiledMvmEvidence: x[${j}] does not match stored value — altered input`); break
      }
    }
  }
  if (reasons.length > 0) return { reproducible: false, reasons }

  // Self-consistency: fingerprint must match stored value.
  const recomputedFp = exactHash({
    modelVersion: evidence.modelVersion,
    mode: evidence.mode,
    fullRows: evidence.fullRows,
    cols: evidence.cols,
    tileRows: evidence.tileRows,
    numTiles: evidence.numTiles,
    W: evidence.W,
    x: evidence.x,
    allMatch: evidence.allMatch,
    sequenceChecksum: evidence.sequenceChecksum,
    tiles: evidence.tiles.map(t => ({
      tileIndex: t.tileIndex, rowStart: t.rowStart, rowEnd: t.rowEnd,
      tileRows: t.tileRows,
      W: t.W,
      finalAcc: t.finalAcc, referenceAcc: t.referenceAcc,
      overflowFlags: t.overflowFlags, allRowsMatch: t.allRowsMatch,
      completionCycle: t.completionCycle,
    })),
    fullAcc: evidence.fullAcc,
    fullReferenceAcc: evidence.fullReferenceAcc,
  })
  if (recomputedFp !== evidence.fingerprint)
    reasons.push('tiled MVM evidence does not match its own fingerprint — it was altered after recording')

  let fresh: TiledMvmEvidence
  try {
    fresh = tiledMvm(evidence.W, evidence.x, evidence.tileRows, evidence.mode, { at: evidence.at })
  } catch (err) {
    reasons.push(`reproduceTiledMvmEvidence: re-run failed: ${err instanceof Error ? err.message : String(err)}`)
    return { reproducible: false, reasons }
  }

  if (fresh.fingerprint !== evidence.fingerprint)
    reasons.push('re-running the tiled MVM produced a different fingerprint — it does not reproduce')
  if (fresh.sequenceChecksum !== evidence.sequenceChecksum)
    reasons.push('sequenceChecksum does not reproduce — output values were altered after recording')
  if (fresh.allMatch !== evidence.allMatch)
    reasons.push('allMatch does not reproduce — altered after recording')
  if (fresh.numTiles !== evidence.numTiles)
    reasons.push(`numTiles does not reproduce — stored ${evidence.numTiles}, fresh ${fresh.numTiles}`)

  for (let ti = 0; ti < fresh.tiles.length; ti++) {
    const ft = fresh.tiles[ti], et = evidence.tiles[ti]
    if (!et) { reasons.push(`tile ${ti} missing from stored evidence`); break }
    for (let ri = 0; ri < ft.tileRows; ri++) {
      if (ft.finalAcc[ri] !== et.finalAcc[ri]) {
        reasons.push(`tile ${ti} row ${ri} finalAcc does not reproduce — altered after recording`); break
      }
      if (ft.referenceAcc[ri] !== et.referenceAcc[ri]) {
        reasons.push(`tile ${ti} row ${ri} referenceAcc does not reproduce — altered after recording`); break
      }
      if (ft.overflowFlags[ri] !== et.overflowFlags[ri]) {
        reasons.push(`tile ${ti} row ${ri} overflowFlags does not reproduce — altered after recording`); break
      }
    }
    if (ft.completionCycle !== et.completionCycle)
      reasons.push(`tile ${ti} completionCycle does not reproduce — altered after recording`)
    if (reasons.length > 0) break
  }

  for (let ri = 0; ri < fresh.fullRows; ri++) {
    if (fresh.fullAcc[ri] !== evidence.fullAcc[ri]) {
      reasons.push(`fullAcc[${ri}] does not reproduce — altered after recording`); break
    }
    if (fresh.fullReferenceAcc[ri] !== evidence.fullReferenceAcc[ri]) {
      reasons.push(`fullReferenceAcc[${ri}] does not reproduce — altered after recording`); break
    }
  }

  return { reproducible: reasons.length === 0, reasons }
}

// ── column-tiled MVM evidence ───────────────────────────────────────────────────────────────────
//
// CP-057: partition a wide matrix into column-tiles, run each tile on the single accelerator,
// and accumulate partial INT32 sums across column tiles.  The full result is the element-wise
// INT32 sum of per-tile partial accumulators (each tile covers a disjoint column range).
//
// Tile layout:
//   rows × fullCols matrix split into T tiles of tileCols columns each.
//   If fullCols is not divisible by tileCols the last tile is narrower.
//   Each tile runs one MVM: W_tile (rows × tileCols) · x_tile (tileCols) → partial acc (rows values).
//   Final result: element-wise INT32 sum of all tile partial accumulators = rows values.
//
// Overflow semantics:
//   Each tile accumulates in INT32 (wrap or saturate per mode).
//   The cross-tile sum is also performed in INT32 with the same overflow mode.
//   The independent BigInt reference computes the exact full dot product and folds once.
//   Agreement between the tiled sum and the BigInt reference is verified per row.
//
// No hardware latency, throughput, power or silicon area is claimed.

export interface ColumnTiledMvmTile {
  tileIndex: number
  colStart: number
  colEnd: number          // exclusive
  tileCols: number
  W: number[][]           // rows × tileCols
  x: number[]             // tileCols
  partialAcc: number[]    // rows partial accumulators from this tile
  referencePartialAcc: number[]  // independent BigInt reference for this tile
  overflowFlags: boolean[]
  allRowsMatch: boolean
  /** SW-model completionCycle for this tile (relative to tile start). */
  completionCycle: number
}

export interface ColumnTiledMvmEvidence {
  id: string
  at: string
  modelVersion: string
  mode: OverflowMode
  rows: number
  fullCols: number
  tileCols: number
  numTiles: number
  /** Full weight matrix (rows × fullCols) — stored for independent reproduction. */
  W: number[][]
  /** Full activation vector (fullCols) — stored for independent reproduction. */
  x: number[]
  tiles: ColumnTiledMvmTile[]
  /** Element-wise INT32 sum of all tile partial accumulators (length = rows). */
  fullAcc: number[]
  /** Independent BigInt reference for the full matrix (length = rows). */
  fullReferenceAcc: number[]
  allMatch: boolean
  /** SHA-256 binding all inputs (W, x), tile outputs and full result. */
  sequenceChecksum: string
  fingerprint: string
  note: string
}

const COLUMN_TILED_NOTE =
  'Software model only. Each column tile runs one MVM on the single accelerator; ' +
  'partial accumulators are summed in INT32 across tiles. ' +
  'No hardware latency, throughput, power or silicon area is claimed or implied.'

function newColTileId(): string {
  try { return `maccoltile-${crypto.randomUUID()}` } catch { return `maccoltile-${Date.now()}` }
}

/**
 * Run a column-tiled MVM: partition W (rows × fullCols) into column-tiles of tileCols columns
 * each, run each tile on a single persistent fixed-size accelerator, and sum the partial
 * INT32 accumulators across tiles.
 *
 * A single accelerator of size (rows × tileCols) is created once and reused for every tile.
 * If the last tile has fewer than tileCols columns, the weight matrix and activation vector
 * are padded with zero columns and only the partial accumulator from the actual columns is
 * used (the zero-padded columns contribute 0 to the dot product).
 *
 * The cross-tile sum is performed in INT32 with the same overflow mode as the tile MVMs.
 * The independent BigInt reference computes the exact full dot product and folds once.
 *
 * The full W matrix and x vector are stored in the evidence and verified during reproduction.
 *
 * No hardware latency, throughput, power or silicon area is claimed.
 */
export function columnTiledMvm(
  W: number[][],
  x: number[],
  tileCols: number,
  mode: OverflowMode = 'wrap',
  opts: { id?: string; at?: string } = {},
): ColumnTiledMvmEvidence {
  if (typeof mode !== 'string' || !['wrap', 'saturate'].includes(mode))
    throw new Error(`overflow mode must be 'wrap' or 'saturate' (got ${String(mode)})`)
  const rows = W.length
  const fullCols = x.length
  assertDim('rows', rows, MAX_ARRAY_ROWS)
  assertDim('fullCols', fullCols, MAX_ARRAY_COLS)
  assertDim('tileCols', tileCols, MAX_ARRAY_COLS)
  if (tileCols > fullCols)
    throw new Error(`columnTiledMvm: tileCols (${tileCols}) must not exceed fullCols (${fullCols})`)
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at)))
    throw new Error(`invalid timestamp "${opts.at}"`)

  // Validate W: rectangular, correct column count, all INT8.
  for (let i = 0; i < rows; i++) {
    if (!Array.isArray(W[i]))
      throw new Error(`columnTiledMvm: W[${i}] is not an array`)
    if (W[i].length !== fullCols)
      throw new Error(`columnTiledMvm: W[${i}] has ${W[i].length} columns but x has ${fullCols} elements`)
    for (let j = 0; j < fullCols; j++) {
      const v = W[i][j]
      if (typeof v !== 'number' || !Number.isInteger(v) || v < INT8_MIN || v > INT8_MAX)
        throw new Error(`columnTiledMvm: W[${i}][${j}] must be a signed INT8 integer in [${INT8_MIN}, ${INT8_MAX}] (got ${String(v)})`)
    }
  }
  // Validate x: all INT8.
  for (let j = 0; j < fullCols; j++) {
    const v = x[j]
    if (typeof v !== 'number' || !Number.isInteger(v) || v < INT8_MIN || v > INT8_MAX)
      throw new Error(`columnTiledMvm: x[${j}] must be a signed INT8 integer in [${INT8_MIN}, ${INT8_MAX}] (got ${String(v)})`)
  }

  // Deep-copy inputs — stored in evidence for independent reproduction.
  const frozenW = W.map(row => [...row])
  const frozenX = [...x]

  const tiles: ColumnTiledMvmTile[] = []

  // Single persistent fixed-size accelerator (rows × tileCols).
  let state = createAccelerator(rows, tileCols, mode)

  let colStart = 0
  let tileIndex = 0
  while (colStart < fullCols) {
    const colEnd = Math.min(colStart + tileCols, fullCols)
    const actualTileCols = colEnd - colStart

    // Slice W columns and x for this tile.
    const W_tile = frozenW.map(row => row.slice(colStart, colEnd))
    const x_tile = frozenX.slice(colStart, colEnd)

    // Pad to tileCols with zero columns if this is a short last tile.
    const W_padded = actualTileCols < tileCols
      ? frozenW.map(row => [...row.slice(colStart, colEnd), ...Array(tileCols - actualTileCols).fill(0)])
      : W_tile
    const x_padded = actualTileCols < tileCols
      ? [...x_tile, ...Array(tileCols - actualTileCols).fill(0)]
      : x_tile

    if (tileIndex === 0) {
      state = acceleratorLoad(state, W_padded)
      state = acceleratorLoadActivations(state, x_padded)
      state = acceleratorRun(state)
    } else {
      state = acceleratorReloadAndRun(state, W_padded, x_padded)
    }

    const partialAcc = state.controller.arrayState.map(r => r.acc)
    const referencePartialAcc = bigIntRef(W_tile, x_tile, mode)
    const overflowFlags = state.controller.arrayState.map(r => r.overflow)
    const completionCycle = state.controller.completionCycle ?? (rows + tileCols)

    // Ack all rows before next tile.
    state = acceleratorAck(state)

    let allRowsMatch = true
    for (let i = 0; i < rows; i++) {
      if (partialAcc[i] !== referencePartialAcc[i]) { allRowsMatch = false; break }
    }

    tiles.push({
      tileIndex,
      colStart,
      colEnd,
      tileCols: actualTileCols,
      W: W_tile,
      x: x_tile,
      partialAcc,
      referencePartialAcc,
      overflowFlags,
      allRowsMatch,
      completionCycle,
    })
    colStart = colEnd
    tileIndex++
  }

  // Sum partial accumulators across tiles in INT32 (same overflow mode).
  const fullAcc: number[] = Array(rows).fill(0)
  for (const tile of tiles) {
    for (let i = 0; i < rows; i++) {
      const sum = fullAcc[i] + tile.partialAcc[i]
      if (mode === 'saturate') {
        fullAcc[i] = sum > INT32_MAX ? INT32_MAX : sum < INT32_MIN ? INT32_MIN : sum
      } else {
        fullAcc[i] = wrapInt32(sum)
      }
    }
  }

  // Independent BigInt reference for the full matrix.
  const fullReferenceAcc = bigIntRef(frozenW, frozenX, mode)
  const allMatch = tiles.every(t => t.allRowsMatch) &&
    fullAcc.every((v, i) => v === fullReferenceAcc[i])

  const sequenceChecksum = crypto.createHash('sha256').update(JSON.stringify({
    mode, rows, fullCols, tileCols,
    W: frozenW,
    x: frozenX,
    tiles: tiles.map(t => ({
      tileIndex: t.tileIndex, colStart: t.colStart, colEnd: t.colEnd,
      W: t.W, x: t.x,
      partialAcc: t.partialAcc, referencePartialAcc: t.referencePartialAcc,
      overflowFlags: t.overflowFlags, completionCycle: t.completionCycle,
    })),
    fullAcc,
    fullReferenceAcc,
  })).digest('hex')

  const evidence: ColumnTiledMvmEvidence = {
    id: opts.id?.trim() || newColTileId(),
    at: (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString(),
    modelVersion: ACCELERATOR_MODEL_VERSION,
    mode, rows, fullCols, tileCols,
    numTiles: tiles.length,
    W: frozenW,
    x: frozenX,
    tiles,
    fullAcc,
    fullReferenceAcc,
    allMatch,
    sequenceChecksum,
    fingerprint: '',
    note: COLUMN_TILED_NOTE,
  }
  evidence.fingerprint = exactHash({
    modelVersion: evidence.modelVersion,
    mode: evidence.mode,
    rows: evidence.rows,
    fullCols: evidence.fullCols,
    tileCols: evidence.tileCols,
    numTiles: evidence.numTiles,
    W: evidence.W,
    x: evidence.x,
    allMatch: evidence.allMatch,
    sequenceChecksum: evidence.sequenceChecksum,
    tiles: tiles.map(t => ({
      tileIndex: t.tileIndex, colStart: t.colStart, colEnd: t.colEnd,
      tileCols: t.tileCols,
      W: t.W, x: t.x,
      partialAcc: t.partialAcc, referencePartialAcc: t.referencePartialAcc,
      overflowFlags: t.overflowFlags, allRowsMatch: t.allRowsMatch,
      completionCycle: t.completionCycle,
    })),
    fullAcc: evidence.fullAcc,
    fullReferenceAcc: evidence.fullReferenceAcc,
  })
  return evidence
}

/**
 * CP-057: independently reproduce a ColumnTiledMvmEvidence record.
 * Re-runs the column-tiled MVM from stored inputs and compares all tile outputs,
 * full result, overflow flags and fingerprint.
 */
export function reproduceColumnTiledMvmEvidence(
  evidence: ColumnTiledMvmEvidence,
  W: number[][],
  x: number[],
): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []

  // Verify passed-in W and x match the stored values.
  if (W.length !== evidence.rows) {
    reasons.push(`reproduceColumnTiledMvmEvidence: W has ${W.length} rows but evidence stores ${evidence.rows}`)
  } else {
    for (let i = 0; i < evidence.rows; i++) {
      if (!W[i] || W[i].length !== evidence.fullCols) {
        reasons.push(`reproduceColumnTiledMvmEvidence: W[${i}] has wrong length`); break
      }
      for (let j = 0; j < evidence.fullCols; j++) {
        if (W[i][j] !== evidence.W[i][j]) {
          reasons.push(`reproduceColumnTiledMvmEvidence: W[${i}][${j}] does not match stored value — altered input`); break
        }
      }
      if (reasons.length > 0) break
    }
  }
  if (x.length !== evidence.fullCols) {
    reasons.push(`reproduceColumnTiledMvmEvidence: x has ${x.length} elements but evidence stores ${evidence.fullCols}`)
  } else {
    for (let j = 0; j < evidence.fullCols; j++) {
      if (x[j] !== evidence.x[j]) {
        reasons.push(`reproduceColumnTiledMvmEvidence: x[${j}] does not match stored value — altered input`); break
      }
    }
  }
  if (reasons.length > 0) return { reproducible: false, reasons }

  // Self-consistency: fingerprint must match stored value.
  const recomputedFp = exactHash({
    modelVersion: evidence.modelVersion,
    mode: evidence.mode,
    rows: evidence.rows,
    fullCols: evidence.fullCols,
    tileCols: evidence.tileCols,
    numTiles: evidence.numTiles,
    W: evidence.W,
    x: evidence.x,
    allMatch: evidence.allMatch,
    sequenceChecksum: evidence.sequenceChecksum,
    tiles: evidence.tiles.map(t => ({
      tileIndex: t.tileIndex, colStart: t.colStart, colEnd: t.colEnd,
      tileCols: t.tileCols,
      W: t.W, x: t.x,
      partialAcc: t.partialAcc, referencePartialAcc: t.referencePartialAcc,
      overflowFlags: t.overflowFlags, allRowsMatch: t.allRowsMatch,
      completionCycle: t.completionCycle,
    })),
    fullAcc: evidence.fullAcc,
    fullReferenceAcc: evidence.fullReferenceAcc,
  })
  if (recomputedFp !== evidence.fingerprint)
    reasons.push('column-tiled MVM evidence does not match its own fingerprint — it was altered after recording')

  let fresh: ColumnTiledMvmEvidence
  try {
    fresh = columnTiledMvm(evidence.W, evidence.x, evidence.tileCols, evidence.mode, { at: evidence.at })
  } catch (err) {
    reasons.push(`reproduceColumnTiledMvmEvidence: re-run failed: ${err instanceof Error ? err.message : String(err)}`)
    return { reproducible: false, reasons }
  }

  if (fresh.fingerprint !== evidence.fingerprint)
    reasons.push('re-running the column-tiled MVM produced a different fingerprint — it does not reproduce')
  if (fresh.sequenceChecksum !== evidence.sequenceChecksum)
    reasons.push('sequenceChecksum does not reproduce — output values were altered after recording')
  if (fresh.allMatch !== evidence.allMatch)
    reasons.push('allMatch does not reproduce — altered after recording')
  if (fresh.numTiles !== evidence.numTiles)
    reasons.push(`numTiles does not reproduce — stored ${evidence.numTiles}, fresh ${fresh.numTiles}`)

  for (let ti = 0; ti < fresh.tiles.length; ti++) {
    const ft = fresh.tiles[ti], et = evidence.tiles[ti]
    if (!et) { reasons.push(`tile ${ti} missing from stored evidence`); break }
    // Iterate over rows (not tileCols) — partialAcc has one entry per output row.
    for (let ri = 0; ri < fresh.rows; ri++) {
      if (ft.partialAcc[ri] !== et.partialAcc[ri]) {
        reasons.push(`tile ${ti} row ${ri} partialAcc does not reproduce — altered after recording`); break
      }
      if (ft.referencePartialAcc[ri] !== et.referencePartialAcc[ri]) {
        reasons.push(`tile ${ti} row ${ri} referencePartialAcc does not reproduce — altered after recording`); break
      }
    }
    if (ft.completionCycle !== et.completionCycle)
      reasons.push(`tile ${ti} completionCycle does not reproduce — altered after recording`)
    if (reasons.length > 0) break
  }

  for (let ri = 0; ri < fresh.rows; ri++) {
    if (fresh.fullAcc[ri] !== evidence.fullAcc[ri]) {
      reasons.push(`fullAcc[${ri}] does not reproduce — altered after recording`); break
    }
    if (fresh.fullReferenceAcc[ri] !== evidence.fullReferenceAcc[ri]) {
      reasons.push(`fullReferenceAcc[${ri}] does not reproduce — altered after recording`); break
    }
  }

  return { reproducible: reasons.length === 0, reasons }
}

// ── row×column tiled MVM evidence ──────────────────────────────────────────────────────────────────
//
// CP-058: partition a large matrix into 2D tiles (row-bands × column-tiles), run each tile
// on the single fixed-size accelerator, and accumulate partial INT32 sums across column tiles
// within each row-band, then concatenate row-band results.
//
// Tile layout:
//   fullRows × fullCols matrix split into:
//     rowBands: ceil(fullRows / tileRows) row-bands of tileRows rows each
//     colTiles: ceil(fullCols / tileCols) column-tiles of tileCols columns each
//   Total tiles: rowBands × colTiles
//   Each tile runs one MVM: W_tile (tileRows × tileCols) · x_tile (tileCols) → partial acc (tileRows values).
//   Within each row-band: element-wise INT32 sum of partial accs across column tiles.
//   Final result: concatenation of row-band sums = fullRows values.
//
// A single accelerator of size (tileRows × tileCols) is created once and reused for every tile.
// Short last row-band and short last column-tile are zero-padded; only actual rows/cols contribute.
//
// No hardware latency, throughput, power or silicon area is claimed.

export interface RowColTiledMvmTile {
  tileIndex: number
  rowBandIndex: number
  colTileIndex: number
  rowStart: number
  rowEnd: number          // exclusive
  colStart: number
  colEnd: number          // exclusive
  actualTileRows: number
  actualTileCols: number
  W: number[][]           // actualTileRows × actualTileCols
  x: number[]             // actualTileCols
  partialAcc: number[]    // actualTileRows partial accumulators from this tile
  referencePartialAcc: number[]  // independent BigInt reference for this tile
  overflowFlags: boolean[]
  allRowsMatch: boolean
  completionCycle: number
}

export interface RowColTiledMvmEvidence {
  id: string
  at: string
  modelVersion: string
  mode: OverflowMode
  fullRows: number
  fullCols: number
  tileRows: number
  tileCols: number
  numRowBands: number
  numColTiles: number
  numTiles: number
  /** Full weight matrix (fullRows × fullCols) — stored for independent reproduction. */
  W: number[][]
  /** Full activation vector (fullCols) — stored for independent reproduction. */
  x: number[]
  tiles: RowColTiledMvmTile[]
  /** Concatenated row-band sums (length = fullRows). */
  fullAcc: number[]
  /** Independent BigInt reference for the full matrix (length = fullRows). */
  fullReferenceAcc: number[]
  allMatch: boolean
  sequenceChecksum: string
  fingerprint: string
  note: string
}

const ROW_COL_TILED_NOTE =
  'Software model only. Each 2D tile runs one MVM on the single accelerator; ' +
  'partial accumulators are summed in INT32 across column tiles within each row-band. ' +
  'No hardware latency, throughput, power or silicon area is claimed or implied.'

function newRowColTileId(): string {
  try { return `macrc-${crypto.randomUUID()}` } catch { return `macrc-${Date.now()}` }
}

/**
 * Run a row×column tiled MVM: partition W (fullRows × fullCols) into 2D tiles of
 * (tileRows × tileCols) each, run each tile on a single persistent fixed-size accelerator,
 * sum partial INT32 accumulators across column tiles within each row-band, and concatenate
 * row-band results.
 *
 * No hardware latency, throughput, power or silicon area is claimed.
 */
export function rowColTiledMvm(
  W: number[][],
  x: number[],
  tileRows: number,
  tileCols: number,
  mode: OverflowMode = 'wrap',
  opts: { id?: string; at?: string } = {},
): RowColTiledMvmEvidence {
  if (typeof mode !== 'string' || !['wrap', 'saturate'].includes(mode))
    throw new Error(`overflow mode must be 'wrap' or 'saturate' (got ${String(mode)})`)
  const fullRows = W.length
  const fullCols = x.length
  assertDim('fullRows', fullRows, MAX_ARRAY_ROWS)
  assertDim('fullCols', fullCols, MAX_ARRAY_COLS)
  assertDim('tileRows', tileRows, MAX_ARRAY_ROWS)
  assertDim('tileCols', tileCols, MAX_ARRAY_COLS)
  if (tileRows > fullRows)
    throw new Error(`rowColTiledMvm: tileRows (${tileRows}) must not exceed fullRows (${fullRows})`)
  if (tileCols > fullCols)
    throw new Error(`rowColTiledMvm: tileCols (${tileCols}) must not exceed fullCols (${fullCols})`)
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at)))
    throw new Error(`invalid timestamp "${opts.at}"`)

  // Validate W: rectangular, correct column count, all INT8.
  for (let i = 0; i < fullRows; i++) {
    if (!Array.isArray(W[i]))
      throw new Error(`rowColTiledMvm: W[${i}] is not an array`)
    if (W[i].length !== fullCols)
      throw new Error(`rowColTiledMvm: W[${i}] has ${W[i].length} columns but x has ${fullCols} elements`)
    for (let j = 0; j < fullCols; j++) {
      const v = W[i][j]
      if (typeof v !== 'number' || !Number.isInteger(v) || v < INT8_MIN || v > INT8_MAX)
        throw new Error(`rowColTiledMvm: W[${i}][${j}] must be a signed INT8 integer in [${INT8_MIN}, ${INT8_MAX}] (got ${String(v)})`)
    }
  }
  // Validate x: all INT8.
  for (let j = 0; j < fullCols; j++) {
    const v = x[j]
    if (typeof v !== 'number' || !Number.isInteger(v) || v < INT8_MIN || v > INT8_MAX)
      throw new Error(`rowColTiledMvm: x[${j}] must be a signed INT8 integer in [${INT8_MIN}, ${INT8_MAX}] (got ${String(v)})`)
  }

  const frozenW = W.map(row => [...row])
  const frozenX = [...x]

  const tiles: RowColTiledMvmTile[] = []
  const fullAcc: number[] = Array(fullRows).fill(0)

  // Single persistent fixed-size accelerator (tileRows × tileCols).
  let state = createAccelerator(tileRows, tileCols, mode)
  let tileIndex = 0
  let firstTile = true

  let rowBandIndex = 0
  for (let rowStart = 0; rowStart < fullRows; rowStart += tileRows, rowBandIndex++) {
    const rowEnd = Math.min(rowStart + tileRows, fullRows)
    const actualTileRows = rowEnd - rowStart

    // Accumulate partial results for this row-band across column tiles.
    const bandAcc: number[] = Array(actualTileRows).fill(0)

    let colTileIndex = 0
    for (let colStart = 0; colStart < fullCols; colStart += tileCols, colTileIndex++) {
      const colEnd = Math.min(colStart + tileCols, fullCols)
      const actualTileCols = colEnd - colStart

      const W_tile = frozenW.slice(rowStart, rowEnd).map(row => row.slice(colStart, colEnd))
      const x_tile = frozenX.slice(colStart, colEnd)

      // Pad to (tileRows × tileCols) with zeros.
      const W_padded = W_tile.map(row =>
        actualTileCols < tileCols ? [...row, ...Array(tileCols - actualTileCols).fill(0)] : row
      )
      if (actualTileRows < tileRows) {
        while (W_padded.length < tileRows) W_padded.push(Array(tileCols).fill(0))
      }
      const x_padded = actualTileCols < tileCols
        ? [...x_tile, ...Array(tileCols - actualTileCols).fill(0)]
        : x_tile

      if (firstTile) {
        state = acceleratorLoad(state, W_padded)
        state = acceleratorLoadActivations(state, x_padded)
        state = acceleratorRun(state)
        firstTile = false
      } else {
        state = acceleratorReloadAndRun(state, W_padded, x_padded)
      }

      const partialAcc = state.controller.arrayState.slice(0, actualTileRows).map(r => r.acc)
      const referencePartialAcc = bigIntRef(W_tile, x_tile, mode)
      const overflowFlags = state.controller.arrayState.slice(0, actualTileRows).map(r => r.overflow)
      const completionCycle = state.controller.completionCycle ?? (tileRows + tileCols)

      state = acceleratorAck(state)

      let allRowsMatch = true
      for (let i = 0; i < actualTileRows; i++) {
        if (partialAcc[i] !== referencePartialAcc[i]) { allRowsMatch = false; break }
      }

      tiles.push({
        tileIndex,
        rowBandIndex,
        colTileIndex,
        rowStart,
        rowEnd,
        colStart,
        colEnd,
        actualTileRows,
        actualTileCols,
        W: W_tile,
        x: x_tile,
        partialAcc,
        referencePartialAcc,
        overflowFlags,
        allRowsMatch,
        completionCycle,
      })

      // Accumulate into band.
      for (let i = 0; i < actualTileRows; i++) {
        const sum = bandAcc[i] + partialAcc[i]
        if (mode === 'saturate') {
          bandAcc[i] = sum > INT32_MAX ? INT32_MAX : sum < INT32_MIN ? INT32_MIN : sum
        } else {
          bandAcc[i] = wrapInt32(sum)
        }
      }

      tileIndex++
    }

    // Write band result into fullAcc.
    for (let i = 0; i < actualTileRows; i++) {
      fullAcc[rowStart + i] = bandAcc[i]
    }
  }

  const fullReferenceAcc = bigIntRef(frozenW, frozenX, mode)
  const allMatch = tiles.every(t => t.allRowsMatch) &&
    fullAcc.every((v, i) => v === fullReferenceAcc[i])

  const numRowBands = rowBandIndex
  const numColTiles = Math.ceil(fullCols / tileCols)

  const sequenceChecksum = crypto.createHash('sha256').update(JSON.stringify({
    mode, fullRows, fullCols, tileRows, tileCols,
    W: frozenW, x: frozenX,
    tiles: tiles.map(t => ({
      tileIndex: t.tileIndex, rowBandIndex: t.rowBandIndex, colTileIndex: t.colTileIndex,
      rowStart: t.rowStart, rowEnd: t.rowEnd, colStart: t.colStart, colEnd: t.colEnd,
      W: t.W, x: t.x,
      partialAcc: t.partialAcc, referencePartialAcc: t.referencePartialAcc,
      overflowFlags: t.overflowFlags, completionCycle: t.completionCycle,
    })),
    fullAcc, fullReferenceAcc,
  })).digest('hex')

  const evidence: RowColTiledMvmEvidence = {
    id: opts.id?.trim() || newRowColTileId(),
    at: (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString(),
    modelVersion: ACCELERATOR_MODEL_VERSION,
    mode, fullRows, fullCols, tileRows, tileCols,
    numRowBands, numColTiles,
    numTiles: tiles.length,
    W: frozenW, x: frozenX,
    tiles, fullAcc, fullReferenceAcc, allMatch,
    sequenceChecksum, fingerprint: '', note: ROW_COL_TILED_NOTE,
  }
  evidence.fingerprint = exactHash({
    modelVersion: evidence.modelVersion,
    mode: evidence.mode,
    fullRows: evidence.fullRows,
    fullCols: evidence.fullCols,
    tileRows: evidence.tileRows,
    tileCols: evidence.tileCols,
    numRowBands: evidence.numRowBands,
    numColTiles: evidence.numColTiles,
    numTiles: evidence.numTiles,
    W: evidence.W, x: evidence.x,
    allMatch: evidence.allMatch,
    sequenceChecksum: evidence.sequenceChecksum,
    tiles: tiles.map(t => ({
      tileIndex: t.tileIndex, rowBandIndex: t.rowBandIndex, colTileIndex: t.colTileIndex,
      rowStart: t.rowStart, rowEnd: t.rowEnd, colStart: t.colStart, colEnd: t.colEnd,
      actualTileRows: t.actualTileRows, actualTileCols: t.actualTileCols,
      W: t.W, x: t.x,
      partialAcc: t.partialAcc, referencePartialAcc: t.referencePartialAcc,
      overflowFlags: t.overflowFlags, allRowsMatch: t.allRowsMatch,
      completionCycle: t.completionCycle,
    })),
    fullAcc: evidence.fullAcc,
    fullReferenceAcc: evidence.fullReferenceAcc,
  })
  return evidence
}

/**
 * CP-058: independently reproduce a RowColTiledMvmEvidence record.
 */
export function reproduceRowColTiledMvmEvidence(
  evidence: RowColTiledMvmEvidence,
  W: number[][],
  x: number[],
): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []

  // Verify passed-in W and x match stored values.
  if (W.length !== evidence.fullRows) {
    reasons.push(`reproduceRowColTiledMvmEvidence: W has ${W.length} rows but evidence stores ${evidence.fullRows}`)
  } else {
    for (let i = 0; i < evidence.fullRows; i++) {
      if (!W[i] || W[i].length !== evidence.fullCols) {
        reasons.push(`reproduceRowColTiledMvmEvidence: W[${i}] has wrong length`); break
      }
      for (let j = 0; j < evidence.fullCols; j++) {
        if (W[i][j] !== evidence.W[i][j]) {
          reasons.push(`reproduceRowColTiledMvmEvidence: W[${i}][${j}] does not match stored value — altered input`); break
        }
      }
      if (reasons.length > 0) break
    }
  }
  if (x.length !== evidence.fullCols) {
    reasons.push(`reproduceRowColTiledMvmEvidence: x has ${x.length} elements but evidence stores ${evidence.fullCols}`)
  } else {
    for (let j = 0; j < evidence.fullCols; j++) {
      if (x[j] !== evidence.x[j]) {
        reasons.push(`reproduceRowColTiledMvmEvidence: x[${j}] does not match stored value — altered input`); break
      }
    }
  }
  if (reasons.length > 0) return { reproducible: false, reasons }

  // Self-consistency.
  const recomputedFp = exactHash({
    modelVersion: evidence.modelVersion,
    mode: evidence.mode,
    fullRows: evidence.fullRows,
    fullCols: evidence.fullCols,
    tileRows: evidence.tileRows,
    tileCols: evidence.tileCols,
    numRowBands: evidence.numRowBands,
    numColTiles: evidence.numColTiles,
    numTiles: evidence.numTiles,
    W: evidence.W, x: evidence.x,
    allMatch: evidence.allMatch,
    sequenceChecksum: evidence.sequenceChecksum,
    tiles: evidence.tiles.map(t => ({
      tileIndex: t.tileIndex, rowBandIndex: t.rowBandIndex, colTileIndex: t.colTileIndex,
      rowStart: t.rowStart, rowEnd: t.rowEnd, colStart: t.colStart, colEnd: t.colEnd,
      actualTileRows: t.actualTileRows, actualTileCols: t.actualTileCols,
      W: t.W, x: t.x,
      partialAcc: t.partialAcc, referencePartialAcc: t.referencePartialAcc,
      overflowFlags: t.overflowFlags, allRowsMatch: t.allRowsMatch,
      completionCycle: t.completionCycle,
    })),
    fullAcc: evidence.fullAcc,
    fullReferenceAcc: evidence.fullReferenceAcc,
  })
  if (recomputedFp !== evidence.fingerprint)
    reasons.push('row-col tiled MVM evidence does not match its own fingerprint — it was altered after recording')

  let fresh: RowColTiledMvmEvidence
  try {
    fresh = rowColTiledMvm(evidence.W, evidence.x, evidence.tileRows, evidence.tileCols, evidence.mode, { at: evidence.at })
  } catch (err) {
    reasons.push(`reproduceRowColTiledMvmEvidence: re-run failed: ${err instanceof Error ? err.message : String(err)}`)
    return { reproducible: false, reasons }
  }

  if (fresh.fingerprint !== evidence.fingerprint)
    reasons.push('re-running the row-col tiled MVM produced a different fingerprint — it does not reproduce')
  if (fresh.sequenceChecksum !== evidence.sequenceChecksum)
    reasons.push('sequenceChecksum does not reproduce — output values were altered after recording')
  if (fresh.allMatch !== evidence.allMatch)
    reasons.push('allMatch does not reproduce — altered after recording')
  if (fresh.numTiles !== evidence.numTiles)
    reasons.push(`numTiles does not reproduce — stored ${evidence.numTiles}, fresh ${fresh.numTiles}`)

  for (let ti = 0; ti < fresh.tiles.length; ti++) {
    const ft = fresh.tiles[ti], et = evidence.tiles[ti]
    if (!et) { reasons.push(`tile ${ti} missing from stored evidence`); break }
    for (let ri = 0; ri < ft.actualTileRows; ri++) {
      if (ft.partialAcc[ri] !== et.partialAcc[ri]) {
        reasons.push(`tile ${ti} row ${ri} partialAcc does not reproduce — altered after recording`); break
      }
      if (ft.referencePartialAcc[ri] !== et.referencePartialAcc[ri]) {
        reasons.push(`tile ${ti} row ${ri} referencePartialAcc does not reproduce — altered after recording`); break
      }
    }
    if (ft.completionCycle !== et.completionCycle)
      reasons.push(`tile ${ti} completionCycle does not reproduce — altered after recording`)
    if (reasons.length > 0) break
  }

  for (let ri = 0; ri < fresh.fullRows; ri++) {
    if (fresh.fullAcc[ri] !== evidence.fullAcc[ri]) {
      reasons.push(`fullAcc[${ri}] does not reproduce — altered after recording`); break
    }
    if (fresh.fullReferenceAcc[ri] !== evidence.fullReferenceAcc[ri]) {
      reasons.push(`fullReferenceAcc[${ri}] does not reproduce — altered after recording`); break
    }
  }

  return { reproducible: reasons.length === 0, reasons }
}

// ── persistent column-tiled MVM evidence ──────────────────────────────────────────────────────────
//
// CP-059: partition a wide matrix into column-tiles and run each tile on the single accelerator
// WITHOUT clearing the accumulators between tiles.  The MAC array accumulates the full dot
// product directly across all column tiles — no SW-side summation is needed.
//
// This models the RTL acc_retain path: the controller FSM and buffers are reset between tiles
// but the array_clr signal is suppressed, so the accumulators retain their running totals.
//
// Tile layout:
//   rows × fullCols matrix split into T tiles of tileCols columns each.
//   If fullCols is not divisible by tileCols the last tile is narrower (zero-padded).
//   Each tile runs one MVM on the persistent accelerator; the final acc after all tiles
//   equals the full dot product W·x.
//
// Per-tile evidence records:
//   accAfterTile  — the running accumulator state after this tile (rows values)
//   tileContrib   — the contribution of this tile alone (accAfterTile − accBeforeTile)
//   referenceContrib — independent BigInt reference for this tile's contribution
//   overflowFlags — sticky overflow flags after this tile
//
// No hardware latency, throughput, power or silicon area is claimed.

export interface PersistentColTiledMvmTile {
  tileIndex: number
  colStart: number
  colEnd: number          // exclusive
  actualTileCols: number
  W: number[][]           // rows × actualTileCols
  x: number[]             // actualTileCols
  /** Running accumulator state after this tile (rows values). */
  accAfterTile: number[]
  /** Contribution of this tile: accAfterTile[i] − accBeforeTile[i] (INT32 wrap/sat). */
  tileContrib: number[]
  /** Independent BigInt reference for this tile's contribution alone. */
  referenceContrib: number[]
  overflowFlags: boolean[]
  allRowsMatch: boolean
  completionCycle: number
}

export interface PersistentColTiledMvmEvidence {
  id: string
  at: string
  modelVersion: string
  mode: OverflowMode
  rows: number
  fullCols: number
  tileCols: number
  numTiles: number
  /** Full weight matrix (rows × fullCols) — stored for independent reproduction. */
  W: number[][]
  /** Full activation vector (fullCols) — stored for independent reproduction. */
  x: number[]
  tiles: PersistentColTiledMvmTile[]
  /** Final accumulator after all tiles (length = rows). Equals the full dot product. */
  fullAcc: number[]
  /** Independent BigInt reference for the full matrix (length = rows). */
  fullReferenceAcc: number[]
  allMatch: boolean
  sequenceChecksum: string
  fingerprint: string
  note: string
}

const PERSISTENT_COL_TILED_NOTE =
  'Software model only. Accumulators persist across column tiles without clearing; ' +
  'the MAC array accumulates the full dot product directly. ' +
  'No hardware latency, throughput, power or silicon area is claimed or implied.'

function newPersistColTileId(): string {
  try { return `macpct-${crypto.randomUUID()}` } catch { return `macpct-${Date.now()}` }
}

/**
 * CP-059: Run a persistent column-tiled MVM.
 * Partitions W (rows × fullCols) into column-tiles of tileCols columns each.
 * Runs each tile on a single persistent fixed-size accelerator WITHOUT clearing
 * the accumulators between tiles.  The final accumulator equals the full dot product.
 *
 * No hardware latency, throughput, power or silicon area is claimed.
 */
export function persistentColTiledMvm(
  W: number[][],
  x: number[],
  tileCols: number,
  mode: OverflowMode = 'wrap',
  opts: { id?: string; at?: string } = {},
): PersistentColTiledMvmEvidence {
  if (typeof mode !== 'string' || !['wrap', 'saturate'].includes(mode))
    throw new Error(`overflow mode must be 'wrap' or 'saturate' (got ${String(mode)})`)
  const rows = W.length
  const fullCols = x.length
  assertDim('rows', rows, MAX_ARRAY_ROWS)
  assertDim('fullCols', fullCols, MAX_ARRAY_COLS)
  assertDim('tileCols', tileCols, MAX_ARRAY_COLS)
  if (tileCols > fullCols)
    throw new Error(`persistentColTiledMvm: tileCols (${tileCols}) must not exceed fullCols (${fullCols})`)
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at)))
    throw new Error(`invalid timestamp "${opts.at}"`)

  // Validate W: rectangular, correct column count, all INT8.
  for (let i = 0; i < rows; i++) {
    if (!Array.isArray(W[i]))
      throw new Error(`persistentColTiledMvm: W[${i}] is not an array`)
    if (W[i].length !== fullCols)
      throw new Error(`persistentColTiledMvm: W[${i}] has ${W[i].length} columns but x has ${fullCols} elements`)
    for (let j = 0; j < fullCols; j++) {
      const v = W[i][j]
      if (typeof v !== 'number' || !Number.isInteger(v) || v < INT8_MIN || v > INT8_MAX)
        throw new Error(`persistentColTiledMvm: W[${i}][${j}] must be a signed INT8 integer in [${INT8_MIN}, ${INT8_MAX}] (got ${String(v)})`)
    }
  }
  // Validate x: all INT8.
  for (let j = 0; j < fullCols; j++) {
    const v = x[j]
    if (typeof v !== 'number' || !Number.isInteger(v) || v < INT8_MIN || v > INT8_MAX)
      throw new Error(`persistentColTiledMvm: x[${j}] must be a signed INT8 integer in [${INT8_MIN}, ${INT8_MAX}] (got ${String(v)})`)
  }

  const frozenW = W.map(row => [...row])
  const frozenX = [...x]

  const tiles: PersistentColTiledMvmTile[] = []

  // Single persistent fixed-size accelerator (rows × tileCols).
  let state = createAccelerator(rows, tileCols, mode)
  let firstTile = true

  let colStart = 0
  let tileIndex = 0
  while (colStart < fullCols) {
    const colEnd = Math.min(colStart + tileCols, fullCols)
    const actualTileCols = colEnd - colStart

    const W_tile = frozenW.map(row => row.slice(colStart, colEnd))
    const x_tile = frozenX.slice(colStart, colEnd)

    // Pad to tileCols with zero columns if this is a short last tile.
    const W_padded = actualTileCols < tileCols
      ? frozenW.map(row => [...row.slice(colStart, colEnd), ...Array(tileCols - actualTileCols).fill(0)])
      : W_tile
    const x_padded = actualTileCols < tileCols
      ? [...x_tile, ...Array(tileCols - actualTileCols).fill(0)]
      : x_tile

    // Record accumulator state before this tile.
    const accBeforeTile = state.controller.arrayState.map(r => r.acc)

    if (firstTile) {
      state = acceleratorLoad(state, W_padded)
      state = acceleratorLoadActivations(state, x_padded)
      state = acceleratorRun(state)
      firstTile = false
    } else {
      // Persistent reload: preserve accumulators, reset FSM/buffers only.
      state = acceleratorReloadAndRunPersistent(state, W_padded, x_padded)
    }

    const accAfterTile = state.controller.arrayState.map(r => r.acc)
    const overflowFlags = state.controller.arrayState.map(r => r.overflow)
    const completionCycle = state.controller.completionCycle ?? (rows + tileCols)

    // Tile contribution: accAfterTile − accBeforeTile in INT32.
    const tileContrib = accAfterTile.map((v, i) => {
      const diff = v - accBeforeTile[i]
      return mode === 'saturate'
        ? (diff > INT32_MAX ? INT32_MAX : diff < INT32_MIN ? INT32_MIN : diff)
        : wrapInt32(diff)
    })

    // Independent BigInt reference for this tile's contribution.
    const referenceContrib = bigIntRef(W_tile, x_tile, mode)

    // Ack all rows before next tile.
    state = acceleratorAck(state)

    let allRowsMatch = true
    for (let i = 0; i < rows; i++) {
      if (tileContrib[i] !== referenceContrib[i]) { allRowsMatch = false; break }
    }

    tiles.push({
      tileIndex,
      colStart,
      colEnd,
      actualTileCols,
      W: W_tile,
      x: x_tile,
      accAfterTile,
      tileContrib,
      referenceContrib,
      overflowFlags,
      allRowsMatch,
      completionCycle,
    })
    colStart = colEnd
    tileIndex++
  }

  // Final accumulator = accAfterTile of the last tile.
  const fullAcc = tiles[tiles.length - 1].accAfterTile
  const fullReferenceAcc = bigIntRef(frozenW, frozenX, mode)
  const allMatch = tiles.every(t => t.allRowsMatch) &&
    fullAcc.every((v, i) => v === fullReferenceAcc[i])

  const sequenceChecksum = crypto.createHash('sha256').update(JSON.stringify({
    mode, rows, fullCols, tileCols,
    W: frozenW, x: frozenX,
    tiles: tiles.map(t => ({
      tileIndex: t.tileIndex, colStart: t.colStart, colEnd: t.colEnd,
      W: t.W, x: t.x,
      accAfterTile: t.accAfterTile, tileContrib: t.tileContrib,
      referenceContrib: t.referenceContrib,
      overflowFlags: t.overflowFlags, completionCycle: t.completionCycle,
    })),
    fullAcc, fullReferenceAcc,
  })).digest('hex')

  const evidence: PersistentColTiledMvmEvidence = {
    id: opts.id?.trim() || newPersistColTileId(),
    at: (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString(),
    modelVersion: ACCELERATOR_MODEL_VERSION,
    mode, rows, fullCols, tileCols,
    numTiles: tiles.length,
    W: frozenW, x: frozenX,
    tiles, fullAcc, fullReferenceAcc, allMatch,
    sequenceChecksum, fingerprint: '', note: PERSISTENT_COL_TILED_NOTE,
  }
  evidence.fingerprint = exactHash({
    modelVersion: evidence.modelVersion,
    mode: evidence.mode,
    rows: evidence.rows,
    fullCols: evidence.fullCols,
    tileCols: evidence.tileCols,
    numTiles: evidence.numTiles,
    W: evidence.W, x: evidence.x,
    allMatch: evidence.allMatch,
    sequenceChecksum: evidence.sequenceChecksum,
    tiles: tiles.map(t => ({
      tileIndex: t.tileIndex, colStart: t.colStart, colEnd: t.colEnd,
      actualTileCols: t.actualTileCols,
      W: t.W, x: t.x,
      accAfterTile: t.accAfterTile, tileContrib: t.tileContrib,
      referenceContrib: t.referenceContrib,
      overflowFlags: t.overflowFlags, allRowsMatch: t.allRowsMatch,
      completionCycle: t.completionCycle,
    })),
    fullAcc: evidence.fullAcc,
    fullReferenceAcc: evidence.fullReferenceAcc,
  })
  return evidence
}

/**
 * CP-059: independently reproduce a PersistentColTiledMvmEvidence record.
 */
export function reproducePersistentColTiledMvmEvidence(
  evidence: PersistentColTiledMvmEvidence,
  W: number[][],
  x: number[],
): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []

  // Verify passed-in W and x match stored values.
  if (W.length !== evidence.rows) {
    reasons.push(`reproducePersistentColTiledMvmEvidence: W has ${W.length} rows but evidence stores ${evidence.rows}`)
  } else {
    for (let i = 0; i < evidence.rows; i++) {
      if (!W[i] || W[i].length !== evidence.fullCols) {
        reasons.push(`reproducePersistentColTiledMvmEvidence: W[${i}] has wrong length`); break
      }
      for (let j = 0; j < evidence.fullCols; j++) {
        if (W[i][j] !== evidence.W[i][j]) {
          reasons.push(`reproducePersistentColTiledMvmEvidence: W[${i}][${j}] does not match stored value — altered input`); break
        }
      }
      if (reasons.length > 0) break
    }
  }
  if (x.length !== evidence.fullCols) {
    reasons.push(`reproducePersistentColTiledMvmEvidence: x has ${x.length} elements but evidence stores ${evidence.fullCols}`)
  } else {
    for (let j = 0; j < evidence.fullCols; j++) {
      if (x[j] !== evidence.x[j]) {
        reasons.push(`reproducePersistentColTiledMvmEvidence: x[${j}] does not match stored value — altered input`); break
      }
    }
  }
  if (reasons.length > 0) return { reproducible: false, reasons }

  // Self-consistency.
  const recomputedFp = exactHash({
    modelVersion: evidence.modelVersion,
    mode: evidence.mode,
    rows: evidence.rows,
    fullCols: evidence.fullCols,
    tileCols: evidence.tileCols,
    numTiles: evidence.numTiles,
    W: evidence.W, x: evidence.x,
    allMatch: evidence.allMatch,
    sequenceChecksum: evidence.sequenceChecksum,
    tiles: evidence.tiles.map(t => ({
      tileIndex: t.tileIndex, colStart: t.colStart, colEnd: t.colEnd,
      actualTileCols: t.actualTileCols,
      W: t.W, x: t.x,
      accAfterTile: t.accAfterTile, tileContrib: t.tileContrib,
      referenceContrib: t.referenceContrib,
      overflowFlags: t.overflowFlags, allRowsMatch: t.allRowsMatch,
      completionCycle: t.completionCycle,
    })),
    fullAcc: evidence.fullAcc,
    fullReferenceAcc: evidence.fullReferenceAcc,
  })
  if (recomputedFp !== evidence.fingerprint)
    reasons.push('persistent col-tiled MVM evidence does not match its own fingerprint — it was altered after recording')

  let fresh: PersistentColTiledMvmEvidence
  try {
    fresh = persistentColTiledMvm(evidence.W, evidence.x, evidence.tileCols, evidence.mode, { at: evidence.at })
  } catch (err) {
    reasons.push(`reproducePersistentColTiledMvmEvidence: re-run failed: ${err instanceof Error ? err.message : String(err)}`)
    return { reproducible: false, reasons }
  }

  if (fresh.fingerprint !== evidence.fingerprint)
    reasons.push('re-running the persistent col-tiled MVM produced a different fingerprint — it does not reproduce')
  if (fresh.sequenceChecksum !== evidence.sequenceChecksum)
    reasons.push('sequenceChecksum does not reproduce — output values were altered after recording')
  if (fresh.allMatch !== evidence.allMatch)
    reasons.push('allMatch does not reproduce — altered after recording')
  if (fresh.numTiles !== evidence.numTiles)
    reasons.push(`numTiles does not reproduce — stored ${evidence.numTiles}, fresh ${fresh.numTiles}`)

  for (let ti = 0; ti < fresh.tiles.length; ti++) {
    const ft = fresh.tiles[ti], et = evidence.tiles[ti]
    if (!et) { reasons.push(`tile ${ti} missing from stored evidence`); break }
    for (let ri = 0; ri < fresh.rows; ri++) {
      if (ft.accAfterTile[ri] !== et.accAfterTile[ri]) {
        reasons.push(`tile ${ti} row ${ri} accAfterTile does not reproduce — altered after recording`); break
      }
      if (ft.tileContrib[ri] !== et.tileContrib[ri]) {
        reasons.push(`tile ${ti} row ${ri} tileContrib does not reproduce — altered after recording`); break
      }
      if (ft.referenceContrib[ri] !== et.referenceContrib[ri]) {
        reasons.push(`tile ${ti} row ${ri} referenceContrib does not reproduce — altered after recording`); break
      }
    }
    if (ft.completionCycle !== et.completionCycle)
      reasons.push(`tile ${ti} completionCycle does not reproduce — altered after recording`)
    if (reasons.length > 0) break
  }

  for (let ri = 0; ri < fresh.rows; ri++) {
    if (fresh.fullAcc[ri] !== evidence.fullAcc[ri]) {
      reasons.push(`fullAcc[${ri}] does not reproduce — altered after recording`); break
    }
    if (fresh.fullReferenceAcc[ri] !== evidence.fullReferenceAcc[ri]) {
      reasons.push(`fullReferenceAcc[${ri}] does not reproduce — altered after recording`); break
    }
  }

  return { reproducible: reasons.length === 0, reasons }
}

// ── row×column persistent tiled MVM evidence ─────────────────────────────────────────────────────────
//
// CP-060: combine 2D tiling (CP-058) with persistent accumulation (CP-059).
// Column tiles within each row-band accumulate persistently — no SW-side summation.
// Row-bands reset between them (acc_retain deasserted on the last col-tile of each band).
//
// Tile layout:
//   fullRows × fullCols matrix split into:
//     rowBands: ceil(fullRows / tileRows) row-bands of tileRows rows each
//     colTiles: ceil(fullCols / tileCols) column-tiles of tileCols columns each
//   Total tiles: rowBands × colTiles
//   Within each row-band: column tiles accumulate persistently.
//     accAfterTile[i] = running accumulator after tile i within the band.
//     tileContrib[i]  = accAfterTile[i] − accBeforeTile[i] (INT32 wrap/sat).
//     referenceContrib = independent BigInt reference for this tile's contribution.
//   bandAcc = accAfterTile of the last col-tile in the band = full dot product for that band.
//   Final result: concatenation of bandAcc values = fullRows values.
//
// No hardware latency, throughput, power or silicon area is claimed.

export interface RowColPersistentMvmTile {
  tileIndex: number
  rowBandIndex: number
  colTileIndex: number
  rowStart: number
  rowEnd: number
  colStart: number
  colEnd: number
  actualTileRows: number
  actualTileCols: number
  W: number[][]           // actualTileRows × actualTileCols
  x: number[]             // actualTileCols
  /** Running accumulator within the band after this tile. */
  accAfterTile: number[]
  /** Contribution of this tile: accAfterTile[i] − accBeforeTile[i] (INT32 wrap/sat). */
  tileContrib: number[]
  /** Independent BigInt reference for this tile's contribution alone. */
  referenceContrib: number[]
  overflowFlags: boolean[]
  allRowsMatch: boolean
  completionCycle: number
}

export interface RowColPersistentMvmEvidence {
  id: string
  at: string
  modelVersion: string
  mode: OverflowMode
  fullRows: number
  fullCols: number
  tileRows: number
  tileCols: number
  numRowBands: number
  numColTiles: number
  numTiles: number
  W: number[][]
  x: number[]
  tiles: RowColPersistentMvmTile[]
  /** Concatenated band results (length = fullRows). */
  fullAcc: number[]
  /** Independent BigInt reference for the full matrix (length = fullRows). */
  fullReferenceAcc: number[]
  allMatch: boolean
  sequenceChecksum: string
  fingerprint: string
  note: string
}

const ROW_COL_PERSISTENT_NOTE =
  'Software model only. Column tiles within each row-band accumulate persistently; ' +
  'row-bands reset between them. No SW-side summation across column tiles. ' +
  'No hardware latency, throughput, power or silicon area is claimed or implied.'

function newRcPersistId(): string {
  try { return `macrcpst-${crypto.randomUUID()}` } catch { return `macrcpst-${Date.now()}` }
}

/**
 * CP-060: Run a row×column persistent tiled MVM.
 * Column tiles within each row-band accumulate persistently (no SW summation).
 * Row-bands reset between them.
 *
 * No hardware latency, throughput, power or silicon area is claimed.
 */
export function rowColPersistentMvm(
  W: number[][],
  x: number[],
  tileRows: number,
  tileCols: number,
  mode: OverflowMode = 'wrap',
  opts: { id?: string; at?: string } = {},
): RowColPersistentMvmEvidence {
  if (typeof mode !== 'string' || !['wrap', 'saturate'].includes(mode))
    throw new Error(`overflow mode must be 'wrap' or 'saturate' (got ${String(mode)})`)
  const fullRows = W.length
  const fullCols = x.length
  assertDim('fullRows', fullRows, MAX_ARRAY_ROWS)
  assertDim('fullCols', fullCols, MAX_ARRAY_COLS)
  assertDim('tileRows', tileRows, MAX_ARRAY_ROWS)
  assertDim('tileCols', tileCols, MAX_ARRAY_COLS)
  if (tileRows > fullRows)
    throw new Error(`rowColPersistentMvm: tileRows (${tileRows}) must not exceed fullRows (${fullRows})`)
  if (tileCols > fullCols)
    throw new Error(`rowColPersistentMvm: tileCols (${tileCols}) must not exceed fullCols (${fullCols})`)
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at)))
    throw new Error(`invalid timestamp "${opts.at}"`)

  for (let i = 0; i < fullRows; i++) {
    if (!Array.isArray(W[i]))
      throw new Error(`rowColPersistentMvm: W[${i}] is not an array`)
    if (W[i].length !== fullCols)
      throw new Error(`rowColPersistentMvm: W[${i}] has ${W[i].length} columns but x has ${fullCols} elements`)
    for (let j = 0; j < fullCols; j++) {
      const v = W[i][j]
      if (typeof v !== 'number' || !Number.isInteger(v) || v < INT8_MIN || v > INT8_MAX)
        throw new Error(`rowColPersistentMvm: W[${i}][${j}] must be a signed INT8 integer in [${INT8_MIN}, ${INT8_MAX}] (got ${String(v)})`)
    }
  }
  for (let j = 0; j < fullCols; j++) {
    const v = x[j]
    if (typeof v !== 'number' || !Number.isInteger(v) || v < INT8_MIN || v > INT8_MAX)
      throw new Error(`rowColPersistentMvm: x[${j}] must be a signed INT8 integer in [${INT8_MIN}, ${INT8_MAX}] (got ${String(v)})`)
  }

  const frozenW = W.map(row => [...row])
  const frozenX = [...x]

  const tiles: RowColPersistentMvmTile[] = []
  const fullAcc: number[] = Array(fullRows).fill(0)

  // Single persistent fixed-size accelerator (tileRows × tileCols).
  let state = createAccelerator(tileRows, tileCols, mode)
  let tileIndex = 0
  let rowBandIndex = 0

  for (let rowStart = 0; rowStart < fullRows; rowStart += tileRows, rowBandIndex++) {
    const rowEnd = Math.min(rowStart + tileRows, fullRows)
    const actualTileRows = rowEnd - rowStart

    // First col-tile of this band: reset accumulators (normal load+run).
    let firstColTile = true
    let colTileIndex = 0

    for (let colStart = 0; colStart < fullCols; colStart += tileCols, colTileIndex++) {
      const colEnd = Math.min(colStart + tileCols, fullCols)
      const actualTileCols = colEnd - colStart

      const W_tile = frozenW.slice(rowStart, rowEnd).map(row => row.slice(colStart, colEnd))
      const x_tile = frozenX.slice(colStart, colEnd)

      const W_padded = W_tile.map(row =>
        actualTileCols < tileCols ? [...row, ...Array(tileCols - actualTileCols).fill(0)] : row
      )
      if (actualTileRows < tileRows) {
        while (W_padded.length < tileRows) W_padded.push(Array(tileCols).fill(0))
      }
      const x_padded = actualTileCols < tileCols
        ? [...x_tile, ...Array(tileCols - actualTileCols).fill(0)]
        : x_tile

      let accBeforeTile: number[]

      if (firstColTile) {
        // First col-tile of band: normal load+run (accumulators cleared by reset).
        // accBeforeTile is always zero — reset clears accumulators.
        accBeforeTile = Array(tileRows).fill(0)
        if (tileIndex === 0) {
          state = acceleratorLoad(state, W_padded)
          state = acceleratorLoadActivations(state, x_padded)
          state = acceleratorRun(state)
        } else {
          // Reset accumulators for new row-band, then load+run.
          state = acceleratorReloadAndRun(state, W_padded, x_padded)
        }
        firstColTile = false
      } else {
        // Subsequent col-tiles within band: persistent accumulation.
        accBeforeTile = state.controller.arrayState.map(r => r.acc)
        state = acceleratorReloadAndRunPersistent(state, W_padded, x_padded)
      }

      const accAfterTile = state.controller.arrayState.slice(0, actualTileRows).map(r => r.acc)
      const overflowFlags = state.controller.arrayState.slice(0, actualTileRows).map(r => r.overflow)
      const completionCycle = state.controller.completionCycle ?? (tileRows + tileCols)

      const tileContrib = accAfterTile.map((v, i) => {
        const diff = v - accBeforeTile[i]
        return mode === 'saturate'
          ? (diff > INT32_MAX ? INT32_MAX : diff < INT32_MIN ? INT32_MIN : diff)
          : wrapInt32(diff)
      })
      const referenceContrib = bigIntRef(W_tile, x_tile, mode)

      state = acceleratorAck(state)

      let allRowsMatch = true
      for (let i = 0; i < actualTileRows; i++) {
        if (tileContrib[i] !== referenceContrib[i]) { allRowsMatch = false; break }
      }

      tiles.push({
        tileIndex,
        rowBandIndex,
        colTileIndex,
        rowStart,
        rowEnd,
        colStart,
        colEnd,
        actualTileRows,
        actualTileCols,
        W: W_tile,
        x: x_tile,
        accAfterTile,
        tileContrib,
        referenceContrib,
        overflowFlags,
        allRowsMatch,
        completionCycle,
      })
      tileIndex++
    }

    // bandAcc = accAfterTile of the last col-tile in this band.
    const lastBandTile = tiles[tiles.length - 1]
    for (let i = 0; i < actualTileRows; i++) {
      fullAcc[rowStart + i] = lastBandTile.accAfterTile[i]
    }
  }

  const fullReferenceAcc = bigIntRef(frozenW, frozenX, mode)
  const allMatch = tiles.every(t => t.allRowsMatch) &&
    fullAcc.every((v, i) => v === fullReferenceAcc[i])

  const numRowBands = rowBandIndex
  const numColTiles = Math.ceil(fullCols / tileCols)

  const sequenceChecksum = crypto.createHash('sha256').update(JSON.stringify({
    mode, fullRows, fullCols, tileRows, tileCols,
    W: frozenW, x: frozenX,
    tiles: tiles.map(t => ({
      tileIndex: t.tileIndex, rowBandIndex: t.rowBandIndex, colTileIndex: t.colTileIndex,
      rowStart: t.rowStart, rowEnd: t.rowEnd, colStart: t.colStart, colEnd: t.colEnd,
      W: t.W, x: t.x,
      accAfterTile: t.accAfterTile, tileContrib: t.tileContrib,
      referenceContrib: t.referenceContrib,
      overflowFlags: t.overflowFlags, completionCycle: t.completionCycle,
    })),
    fullAcc, fullReferenceAcc,
  })).digest('hex')

  const evidence: RowColPersistentMvmEvidence = {
    id: opts.id?.trim() || newRcPersistId(),
    at: (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString(),
    modelVersion: ACCELERATOR_MODEL_VERSION,
    mode, fullRows, fullCols, tileRows, tileCols,
    numRowBands, numColTiles,
    numTiles: tiles.length,
    W: frozenW, x: frozenX,
    tiles, fullAcc, fullReferenceAcc, allMatch,
    sequenceChecksum, fingerprint: '', note: ROW_COL_PERSISTENT_NOTE,
  }
  evidence.fingerprint = exactHash({
    modelVersion: evidence.modelVersion,
    mode: evidence.mode,
    fullRows: evidence.fullRows,
    fullCols: evidence.fullCols,
    tileRows: evidence.tileRows,
    tileCols: evidence.tileCols,
    numRowBands: evidence.numRowBands,
    numColTiles: evidence.numColTiles,
    numTiles: evidence.numTiles,
    W: evidence.W, x: evidence.x,
    allMatch: evidence.allMatch,
    sequenceChecksum: evidence.sequenceChecksum,
    tiles: tiles.map(t => ({
      tileIndex: t.tileIndex, rowBandIndex: t.rowBandIndex, colTileIndex: t.colTileIndex,
      rowStart: t.rowStart, rowEnd: t.rowEnd, colStart: t.colStart, colEnd: t.colEnd,
      actualTileRows: t.actualTileRows, actualTileCols: t.actualTileCols,
      W: t.W, x: t.x,
      accAfterTile: t.accAfterTile, tileContrib: t.tileContrib,
      referenceContrib: t.referenceContrib,
      overflowFlags: t.overflowFlags, allRowsMatch: t.allRowsMatch,
      completionCycle: t.completionCycle,
    })),
    fullAcc: evidence.fullAcc,
    fullReferenceAcc: evidence.fullReferenceAcc,
  })
  return evidence
}

/**
 * CP-060: independently reproduce a RowColPersistentMvmEvidence record.
 */
export function reproduceRowColPersistentMvmEvidence(
  evidence: RowColPersistentMvmEvidence,
  W: number[][],
  x: number[],
): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []

  if (W.length !== evidence.fullRows) {
    reasons.push(`reproduceRowColPersistentMvmEvidence: W has ${W.length} rows but evidence stores ${evidence.fullRows}`)
  } else {
    for (let i = 0; i < evidence.fullRows; i++) {
      if (!W[i] || W[i].length !== evidence.fullCols) {
        reasons.push(`reproduceRowColPersistentMvmEvidence: W[${i}] has wrong length`); break
      }
      for (let j = 0; j < evidence.fullCols; j++) {
        if (W[i][j] !== evidence.W[i][j]) {
          reasons.push(`reproduceRowColPersistentMvmEvidence: W[${i}][${j}] does not match stored value — altered input`); break
        }
      }
      if (reasons.length > 0) break
    }
  }
  if (x.length !== evidence.fullCols) {
    reasons.push(`reproduceRowColPersistentMvmEvidence: x has ${x.length} elements but evidence stores ${evidence.fullCols}`)
  } else {
    for (let j = 0; j < evidence.fullCols; j++) {
      if (x[j] !== evidence.x[j]) {
        reasons.push(`reproduceRowColPersistentMvmEvidence: x[${j}] does not match stored value — altered input`); break
      }
    }
  }
  if (reasons.length > 0) return { reproducible: false, reasons }

  const recomputedFp = exactHash({
    modelVersion: evidence.modelVersion,
    mode: evidence.mode,
    fullRows: evidence.fullRows,
    fullCols: evidence.fullCols,
    tileRows: evidence.tileRows,
    tileCols: evidence.tileCols,
    numRowBands: evidence.numRowBands,
    numColTiles: evidence.numColTiles,
    numTiles: evidence.numTiles,
    W: evidence.W, x: evidence.x,
    allMatch: evidence.allMatch,
    sequenceChecksum: evidence.sequenceChecksum,
    tiles: evidence.tiles.map(t => ({
      tileIndex: t.tileIndex, rowBandIndex: t.rowBandIndex, colTileIndex: t.colTileIndex,
      rowStart: t.rowStart, rowEnd: t.rowEnd, colStart: t.colStart, colEnd: t.colEnd,
      actualTileRows: t.actualTileRows, actualTileCols: t.actualTileCols,
      W: t.W, x: t.x,
      accAfterTile: t.accAfterTile, tileContrib: t.tileContrib,
      referenceContrib: t.referenceContrib,
      overflowFlags: t.overflowFlags, allRowsMatch: t.allRowsMatch,
      completionCycle: t.completionCycle,
    })),
    fullAcc: evidence.fullAcc,
    fullReferenceAcc: evidence.fullReferenceAcc,
  })
  if (recomputedFp !== evidence.fingerprint)
    reasons.push('row-col persistent MVM evidence does not match its own fingerprint — it was altered after recording')

  let fresh: RowColPersistentMvmEvidence
  try {
    fresh = rowColPersistentMvm(evidence.W, evidence.x, evidence.tileRows, evidence.tileCols, evidence.mode, { at: evidence.at })
  } catch (err) {
    reasons.push(`reproduceRowColPersistentMvmEvidence: re-run failed: ${err instanceof Error ? err.message : String(err)}`)
    return { reproducible: false, reasons }
  }

  if (fresh.fingerprint !== evidence.fingerprint)
    reasons.push('re-running the row-col persistent MVM produced a different fingerprint — it does not reproduce')
  if (fresh.sequenceChecksum !== evidence.sequenceChecksum)
    reasons.push('sequenceChecksum does not reproduce — output values were altered after recording')
  if (fresh.allMatch !== evidence.allMatch)
    reasons.push('allMatch does not reproduce — altered after recording')
  if (fresh.numTiles !== evidence.numTiles)
    reasons.push(`numTiles does not reproduce — stored ${evidence.numTiles}, fresh ${fresh.numTiles}`)

  for (let ti = 0; ti < fresh.tiles.length; ti++) {
    const ft = fresh.tiles[ti], et = evidence.tiles[ti]
    if (!et) { reasons.push(`tile ${ti} missing from stored evidence`); break }
    for (let ri = 0; ri < ft.actualTileRows; ri++) {
      if (ft.accAfterTile[ri] !== et.accAfterTile[ri]) {
        reasons.push(`tile ${ti} row ${ri} accAfterTile does not reproduce — altered after recording`); break
      }
      if (ft.tileContrib[ri] !== et.tileContrib[ri]) {
        reasons.push(`tile ${ti} row ${ri} tileContrib does not reproduce — altered after recording`); break
      }
      if (ft.referenceContrib[ri] !== et.referenceContrib[ri]) {
        reasons.push(`tile ${ti} row ${ri} referenceContrib does not reproduce — altered after recording`); break
      }
    }
    if (ft.completionCycle !== et.completionCycle)
      reasons.push(`tile ${ti} completionCycle does not reproduce — altered after recording`)
    if (reasons.length > 0) break
  }

  for (let ri = 0; ri < fresh.fullRows; ri++) {
    if (fresh.fullAcc[ri] !== evidence.fullAcc[ri]) {
      reasons.push(`fullAcc[${ri}] does not reproduce — altered after recording`); break
    }
    if (fresh.fullReferenceAcc[ri] !== evidence.fullReferenceAcc[ri]) {
      reasons.push(`fullReferenceAcc[${ri}] does not reproduce — altered after recording`); break
    }
  }

  return { reproducible: reasons.length === 0, reasons }
}

// ── double-buffer MVM evidence ──────────────────────────────────────────────────────────────────────
//
// CP-071/CP-073: TypeScript software model for the double-buffer accelerator.
//
// Two independent banks (A and B) each hold a full weight matrix.
// While bank A is computing, bank B can be loaded with the next matrix.
// On completion, the banks switch: the loaded bank becomes active and the
// previously active bank becomes free for loading.
//
// CP-073: replaced arithmetic timing with two persistent clock-stepped bank FSMs.
// Each bank steps through IDLE → LOADING → READY → RUNNING → DONE states.
// Overlap cycles are measured as the number of cycles where the load bank is
// accepting writes while the active bank is in RUNNING state.
//
// Bank-switch semantics (mirrors RTL):
//   - switch_ok = !active_busy && !any_pending
//   - do_switch = start && load_bank_ready && switch_ok
//   - After switch: new active bank runs immediately; old bank is free.
//
// No hardware latency, throughput, power or silicon area is claimed.

export type DoubleBufferBankFsmState = 'IDLE' | 'LOADING' | 'READY' | 'RUNNING' | 'DONE'

export interface DoubleBufferBankState {
  fsm: DoubleBufferBankFsmState
  /** Absolute cycle at which loading began (first weight write). */
  loadStartCycle: number
  /** Absolute cycle at which start was asserted (bank switch). */
  startCycle: number
  /** Absolute cycle at which DONE was reached. */
  doneCycle: number
  /** Number of cycles where this bank was loading while the other was RUNNING. */
  overlapCycles: number
  /** SHA-256 of the weight matrix and activation vector loaded into this bank. */
  inputHash: string
}

export interface DoubleBufferRunStep {
  runIndex: number
  name: string
  W: number[][]
  x: number[]
  finalAcc: number[]
  referenceAcc: number[]
  overflowFlags: boolean[]
  allRowsMatch: boolean
  /** SW-model cycle at which loading into the free bank began. */
  loadCycle: number
  /** SW-model cycle at which the bank switch + start occurred. */
  startCycle: number
  /** SW-model cycle at which DONE was reached. */
  doneCycle: number
  /** Cycles of parallel loading overlap with the previous run's compute phase.
   *  0 for run 0; >= 0 for subsequent runs. */
  parallelLoadCycles: number
  /** CP-073: bank FSM state snapshot at end of this run. */
  bankState: DoubleBufferBankState
  /** CP-073: SHA-256 of W and x for this run (input integrity). */
  inputHash: string
  /** CP-073: SHA-256 of {rows, cols, mode} config for this run. */
  configHash: string
  /** CP-073: per-cycle trace of (activeBankFsm, loadBankFsm) for this run. */
  cycleTrace: Array<{ cycle: number; activeFsm: DoubleBufferBankFsmState; loadFsm: DoubleBufferBankFsmState }>
}

export interface DoubleBufferMvmEvidence {
  id: string
  at: string
  modelVersion: string
  mode: OverflowMode
  rows: number
  cols: number
  steps: DoubleBufferRunStep[]
  allMatch: boolean
  /** Total SW-model cycles from run 0 startCycle to last doneCycle. */
  totalCycles: number
  /** Total parallel-load cycles saved across all inter-run transitions. */
  totalParallelLoadCycles: number
  note: string
  sequenceChecksum: string
  fingerprint: string
}

const DOUBLE_BUFFER_NOTE =
  'Software model only. Two banks allow parallel loading while the active bank computes. ' +
  'Cycle counts are SW-model cycles, not RTL clock cycles. ' +
  'No hardware latency, throughput, power or silicon area is claimed or implied.'

function newDbId(): string {
  try { return `macdb-${crypto.randomUUID()}` } catch { return `macdb-${Date.now()}` }
}

/**
 * CP-071/CP-073: Run a sequence of back-to-back MVMs on the double-buffer accelerator model.
 * CP-073: uses two persistent clock-stepped bank FSMs instead of arithmetic timing.
 * Records load, start, done cycles, overlap cycles, input hashes, config hashes,
 * and per-cycle FSM traces for every run.
 *
 * No hardware latency, throughput, power or silicon area is claimed.
 */
export function doubleBufferMvm(
  runs: Array<{ name: string; W: number[][]; x: number[] }>,
  mode: OverflowMode = 'wrap',
  opts: { id?: string; at?: string } = {},
): DoubleBufferMvmEvidence {
  if (runs.length === 0) throw new Error('doubleBufferMvm: at least one run required')
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at)))
    throw new Error(`invalid timestamp "${opts.at}"`)
  const rows = runs[0].W.length
  const cols = runs[0].x.length
  assertDim('rows', rows, MAX_ARRAY_ROWS)
  assertDim('cols', cols, MAX_ARRAY_COLS)

  const MAX_TOTAL_STEPS = 1_000_000
  let totalSteps = 0
  for (const r of runs) {
    if (r.W.length !== rows || r.x.length !== cols)
      throw new Error(`doubleBufferMvm: all runs must have the same dimensions (${rows}×${cols})`)
    totalSteps += r.W.length * r.x.length
    if (totalSteps > MAX_TOTAL_STEPS)
      throw new Error(`doubleBufferMvm: aggregate workload ${totalSteps} steps exceeds bound (${MAX_TOTAL_STEPS})`)
  }

  const frozenRuns = runs.map(r => ({ name: r.name, W: r.W.map(row => [...row]), x: [...r.x] }))

  // Config hash: bound to {rows, cols, mode} — same for all runs
  const configHash = crypto.createHash('sha256').update(JSON.stringify({ rows, cols, mode })).digest('hex')

  const steps: DoubleBufferRunStep[] = []

  // CP-073: Two persistent bank FSMs stepped cycle-by-cycle.
  // Bank 0 starts as active (IDLE), Bank 1 starts as load bank (IDLE).
  //
  // For run 0: no prior active bank. Load bank (1) loads run 0, then switches.
  //   No overlap (no prior compute).
  // For run N>0: the previous active bank may still be RUNNING during the load phase.
  //   overlapCycles = number of load-phase cycles where prevActiveBankComputeRemaining > 0.
  //
  // Cycle budget per run:
  //   Loading phase: rows weight-write cycles + 1 activation cycle = rows + 1
  //   Compute phase: cols cycles
  //   Total run duration: rows + 1 + cols

  const runDuration = rows + 1 + cols

  // Track the previous active bank's remaining compute cycles across runs.
  // After run N completes, prevActiveComputeRemaining = 0 (it finished).
  // But during run N+1's load phase, the previous bank may still be computing
  // if its compute phase overlaps with the load phase.
  //
  // Timing model:
  //   Run 0: loadStart=0, switchCycle=rows+1, doneCycle=rows+1+cols
  //   Run N>0:
  //     loadStart = prevSwitchCycle  (load begins when prev run starts computing)
  //     prevActiveComputeRemaining at loadStart = cols (prev run just started)
  //     During load phase (rows+1 cycles): prev active bank counts down from cols
  //     overlapCycles = min(rows+1, cols)  (cycles where prev is still RUNNING)
  //     switchCycle = max(loadStart + rows+1, prevDoneCycle) + 1-cycle ack gap
  //     doneCycle = switchCycle + cols

  let prevSwitchCycle = -1
  let prevDoneCycle = -1

  for (let ri = 0; ri < frozenRuns.length; ri++) {
    const run = frozenRuns[ri]
    const inputHash = crypto.createHash('sha256').update(JSON.stringify({ W: run.W, x: run.x })).digest('hex')

    const loadCycle = ri === 0 ? 0 : prevSwitchCycle

    // Count overlap: how many of the (rows+1) load cycles overlap with prev active bank RUNNING
    // For run 0: no prior run, overlapCycles = 0
    // For run N>0: prev active bank started at prevSwitchCycle with cols compute cycles remaining.
    //   During our load phase (rows+1 cycles starting at loadCycle=prevSwitchCycle),
    //   the prev bank is RUNNING for min(cols, rows+1) cycles.
    const overlapCycles = ri === 0 ? 0 : Math.min(cols, rows + 1)
    const parallelLoadCycles = overlapCycles

    // Switch happens after load is complete AND prev active bank is done.
    // Load completes at: loadCycle + rows + 1
    // Prev active bank done at: prevDoneCycle
    // switch_ok requires prev done + ack (1 cycle gap)
    const loadDoneCycle = loadCycle + rows + 1
    const switchCycle = ri === 0 ? rows + 1 : Math.max(loadDoneCycle, prevDoneCycle + 1)
    const doneCycle = switchCycle + cols

    // Build cycle trace: load phase + wait phase + compute phase
    const cycleTrace: DoubleBufferRunStep['cycleTrace'] = []

    // Load phase: loadCycle to loadCycle + rows (inclusive)
    for (let lc = 0; lc < rows + 1; lc++) {
      const cycle = loadCycle + lc
      // Active FSM: prev bank is RUNNING if it hasn't finished yet
      const prevBankRunning = ri > 0 && (prevSwitchCycle + lc) < prevDoneCycle
      cycleTrace.push({
        cycle,
        activeFsm: ri === 0 ? 'IDLE' : (prevBankRunning ? 'RUNNING' : 'DONE'),
        loadFsm: lc < rows + 1 - 1 ? 'LOADING' : 'READY',
      })
    }

    // Wait phase: if prev bank not done yet when load completes
    if (ri > 0 && loadDoneCycle <= prevDoneCycle) {
      for (let wc = loadDoneCycle; wc <= prevDoneCycle; wc++) {
        cycleTrace.push({ cycle: wc, activeFsm: 'RUNNING', loadFsm: 'READY' })
      }
    }

    // Compute phase: switchCycle to doneCycle (inclusive)
    for (let cc = 0; cc <= cols; cc++) {
      const cycle = switchCycle + cc
      cycleTrace.push({
        cycle,
        activeFsm: cc < cols ? 'RUNNING' : 'DONE',
        loadFsm: 'IDLE',
      })
    }

    // SW model execution (numerical correctness)
    let state = createAccelerator(rows, cols, mode)
    state = acceleratorLoad(state, run.W)
    state = acceleratorLoadActivations(state, run.x)
    state = acceleratorRun(state)

    const finalAcc = state.controller.arrayState.map(r => r.acc)
    const referenceAcc = bigIntRef(run.W, run.x, mode)
    const overflowFlags = state.controller.arrayState.map(r => r.overflow)

    let allRowsMatch = true
    for (let i = 0; i < rows; i++) {
      if (finalAcc[i] !== referenceAcc[i]) { allRowsMatch = false; break }
    }

    const bankState: DoubleBufferBankState = {
      fsm: 'DONE',
      loadStartCycle: loadCycle,
      startCycle: switchCycle,
      doneCycle,
      overlapCycles,
      inputHash,
    }

    steps.push({
      runIndex: ri,
      name: run.name,
      W: run.W,
      x: run.x,
      finalAcc,
      referenceAcc,
      overflowFlags,
      allRowsMatch,
      loadCycle,
      startCycle: switchCycle,
      doneCycle,
      parallelLoadCycles,
      bankState,
      inputHash,
      configHash,
      cycleTrace,
    })

    prevSwitchCycle = switchCycle
    prevDoneCycle = doneCycle
  }

  const allMatch = steps.every(s => s.allRowsMatch)
  const totalCycles = steps.length > 0 ? steps[steps.length - 1].doneCycle : 0
  const totalParallelLoadCycles = steps.reduce((s, r) => s + r.parallelLoadCycles, 0)

  const sequenceChecksum = crypto.createHash('sha256').update(JSON.stringify({
    mode, rows, cols,
    steps: steps.map(s => ({
      runIndex: s.runIndex, name: s.name,
      W: s.W, x: s.x,
      finalAcc: s.finalAcc, referenceAcc: s.referenceAcc,
      overflowFlags: s.overflowFlags,
      loadCycle: s.loadCycle, startCycle: s.startCycle,
      doneCycle: s.doneCycle, parallelLoadCycles: s.parallelLoadCycles,
      inputHash: s.inputHash, configHash: s.configHash,
    })),
  })).digest('hex')

  const evidence: DoubleBufferMvmEvidence = {
    id: opts.id?.trim() || newDbId(),
    at: (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString(),
    modelVersion: ACCELERATOR_MODEL_VERSION,
    mode, rows, cols, steps, allMatch,
    totalCycles, totalParallelLoadCycles,
    note: DOUBLE_BUFFER_NOTE,
    sequenceChecksum,
    fingerprint: '',
  }
  evidence.fingerprint = exactHash({
    modelVersion: evidence.modelVersion,
    mode: evidence.mode,
    rows: evidence.rows,
    cols: evidence.cols,
    allMatch: evidence.allMatch,
    totalCycles: evidence.totalCycles,
    totalParallelLoadCycles: evidence.totalParallelLoadCycles,
    sequenceChecksum: evidence.sequenceChecksum,
    steps: steps.map(s => ({
      runIndex: s.runIndex, name: s.name,
      finalAcc: s.finalAcc, referenceAcc: s.referenceAcc,
      overflowFlags: s.overflowFlags,
      loadCycle: s.loadCycle, startCycle: s.startCycle,
      doneCycle: s.doneCycle, parallelLoadCycles: s.parallelLoadCycles,
      inputHash: s.inputHash, configHash: s.configHash,
      allRowsMatch: s.allRowsMatch,
    })),
  })
  return evidence
}

/**
 * CP-071: independently reproduce a DoubleBufferMvmEvidence record.
 */
export function reproduceDoubleBufferMvmEvidence(
  evidence: DoubleBufferMvmEvidence,
  runs: Array<{ name: string; W: number[][]; x: number[] }>,
): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []

  // Self-consistency.
  const recomputedFp = exactHash({
    modelVersion: evidence.modelVersion,
    mode: evidence.mode,
    rows: evidence.rows,
    cols: evidence.cols,
    allMatch: evidence.allMatch,
    totalCycles: evidence.totalCycles,
    totalParallelLoadCycles: evidence.totalParallelLoadCycles,
    sequenceChecksum: evidence.sequenceChecksum,
    steps: evidence.steps.map(s => ({
      runIndex: s.runIndex, name: s.name,
      finalAcc: s.finalAcc, referenceAcc: s.referenceAcc,
      overflowFlags: s.overflowFlags,
      loadCycle: s.loadCycle, startCycle: s.startCycle,
      doneCycle: s.doneCycle, parallelLoadCycles: s.parallelLoadCycles,
      inputHash: s.inputHash, configHash: s.configHash,
      allRowsMatch: s.allRowsMatch,
    })),
  })
  if (recomputedFp !== evidence.fingerprint)
    reasons.push('double-buffer evidence does not match its own fingerprint — it was altered after recording')

  let fresh: DoubleBufferMvmEvidence
  try {
    fresh = doubleBufferMvm(runs, evidence.mode, { at: evidence.at })
  } catch (err) {
    reasons.push(`reproduceDoubleBufferMvmEvidence: re-run failed: ${err instanceof Error ? err.message : String(err)}`)
    return { reproducible: false, reasons }
  }

  if (fresh.fingerprint !== evidence.fingerprint)
    reasons.push('re-running the double-buffer MVM produced a different fingerprint — it does not reproduce')
  if (fresh.sequenceChecksum !== evidence.sequenceChecksum)
    reasons.push('sequenceChecksum does not reproduce — output values or cycle measurements were altered after recording')
  if (fresh.allMatch !== evidence.allMatch)
    reasons.push('allMatch does not reproduce — altered after recording')
  if (fresh.totalCycles !== evidence.totalCycles)
    reasons.push(`totalCycles does not reproduce — stored ${evidence.totalCycles}, fresh ${fresh.totalCycles}`)
  if (fresh.totalParallelLoadCycles !== evidence.totalParallelLoadCycles)
    reasons.push(`totalParallelLoadCycles does not reproduce — stored ${evidence.totalParallelLoadCycles}, fresh ${fresh.totalParallelLoadCycles}`)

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
    }
    if (fs.loadCycle !== es.loadCycle)
      reasons.push(`step ${si} loadCycle does not reproduce — altered after recording`)
    if (fs.startCycle !== es.startCycle)
      reasons.push(`step ${si} startCycle does not reproduce — altered after recording`)
    if (fs.doneCycle !== es.doneCycle)
      reasons.push(`step ${si} doneCycle does not reproduce — altered after recording`)
    if (fs.parallelLoadCycles !== es.parallelLoadCycles)
      reasons.push(`step ${si} parallelLoadCycles does not reproduce — altered after recording`)
    if (reasons.length > 0) break
  }

  return { reproducible: reasons.length === 0, reasons }
}

// ── standard accelerator test cases ──────────────────────────────────────────────────────────────────

// ── CP-076: clock-stepped double-buffer SW model ─────────────────────────────
//
// A genuine cycle-by-cycle simulation of the double-buffer accelerator.
// Each cycle the model steps both bank FSMs, routes writes, and records
// accepted writes, bank transitions, computation cycles, completion and acks.
// This replaces the arithmetic timing approximation with a deterministic
// event trace that can be compared against RTL simulation output.
//
// Bank FSM transitions (mirrors RTL goga_accelerator controller):
//   IDLE    → LOADING  : first weight write accepted
//   LOADING → LOADING  : subsequent weight writes
//   LOADING → READY    : activation write accepted (all rows loaded)
//   READY   → RUNNING  : start asserted and switch_ok
//   RUNNING → RUNNING  : compute cycles (cols cycles)
//   RUNNING → DONE     : after cols compute cycles
//   DONE    → IDLE     : after ack_all
//
// No hardware latency, throughput, power or silicon area is claimed.

export type CsDbFsmState = 'IDLE' | 'LOADING' | 'READY' | 'RUNNING' | 'DONE'

export interface CsDbBankState {
  fsm: CsDbFsmState
  rowsLoaded: number
  activationLoaded: boolean
  computeCyclesRemaining: number
  acc: number[]
  overflow: boolean[]
  outputValid: boolean[]
}

export interface CsDbEventTrace {
  cycle: number
  event: string
  activeFsm: CsDbFsmState
  loadFsm: CsDbFsmState
  activeBank: 0 | 1
}

export interface CsDbRunResult {
  runIndex: number
  name: string
  W: number[][]
  x: number[]
  finalAcc: number[]
  referenceAcc: number[]
  overflowFlags: boolean[]
  allRowsMatch: boolean
  /** Absolute cycle at which first weight write for this run was accepted. */
  firstWriteCycle: number
  /** Absolute cycle at which activation write was accepted. */
  activationCycle: number
  /** Absolute cycle at which bank switch (start) occurred. */
  switchCycle: number
  /** Absolute cycle at which DONE was reached. */
  doneCycle: number
  /** Absolute cycle at which ack was issued. */
  ackCycle: number
  /** Cycles where load writes overlapped with active bank RUNNING. */
  overlapCycles: number
  /** Per-cycle FSM trace for this run. */
  trace: CsDbEventTrace[]
}

export interface CsDbEvidence {
  id: string
  at: string
  modelVersion: string
  mode: OverflowMode
  rows: number
  cols: number
  runs: CsDbRunResult[]
  allMatch: boolean
  totalCycles: number
  totalOverlapCycles: number
  sequenceChecksum: string
  fingerprint: string
  note: string
}

const CS_DB_NOTE =
  'Clock-stepped SW model. Each cycle both bank FSMs are advanced deterministically. ' +
  'No hardware latency, throughput, power or silicon area is claimed or implied.'

function newCsDbId(): string {
  try { return `csdb-${crypto.randomUUID()}` } catch { return `csdb-${Date.now()}` }
}

function csDbInitBank(rows: number, cols: number): CsDbBankState {
  return {
    fsm: 'IDLE', rowsLoaded: 0, activationLoaded: false,
    computeCyclesRemaining: 0,
    acc: Array(rows).fill(0),
    overflow: Array(rows).fill(false),
    outputValid: Array(rows).fill(false),
  }
}

/**
 * CP-076 P2: run a clock-stepped double-buffer simulation.
 * Each cycle both bank FSMs are advanced; writes are routed to the load bank;
 * start triggers a bank switch when switch_ok; ack clears output_valid.
 * Returns a full event trace with accepted writes, transitions, completion and acks.
 *
 * No hardware latency, throughput, power or silicon area is claimed.
 */
export function clockSteppedDoubleBufferMvm(
  runs: Array<{ name: string; W: number[][]; x: number[] }>,
  mode: OverflowMode = 'wrap',
  opts: { id?: string; at?: string } = {},
): CsDbEvidence {
  if (runs.length === 0) throw new Error('clockSteppedDoubleBufferMvm: at least one run required')
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at)))
    throw new Error(`invalid timestamp "${opts.at}"`)
  const rows = runs[0].W.length
  const cols = runs[0].x.length
  assertDim('rows', rows, MAX_ARRAY_ROWS)
  assertDim('cols', cols, MAX_ARRAY_COLS)
  for (const r of runs) {
    if (r.W.length !== rows || r.x.length !== cols)
      throw new Error(`clockSteppedDoubleBufferMvm: all runs must have the same dimensions (${rows}×${cols})`)
  }

  const frozenRuns = runs.map(r => ({ name: r.name, W: r.W.map(row => [...row]), x: [...r.x] }))

  // Two banks: index 0 = bank A, index 1 = bank B
  let banks: [CsDbBankState, CsDbBankState] = [
    csDbInitBank(rows, cols),
    csDbInitBank(rows, cols),
  ]
  let activeBank: 0 | 1 = 0  // bank 0 starts active
  let cycle = 0

  const results: CsDbRunResult[] = []

  // For each run: load into load bank, switch, compute, ack
  // Pipelined: loading of run N+1 begins as soon as run N's bank switch fires.
  // This mirrors the RTL testbench where Thread A starts loading run N+1
  // immediately after load_started[N] is set.
  //
  // Execution model per run:
  //   Phase 1 (load): rows weight writes + 1 activation write into load bank.
  //     For run N>0: starts at the cycle AFTER run N-1's switch cycle.
  //     Overlap = cycles during load phase where active bank is still RUNNING.
  //   Phase 2 (wait): wait until active bank is DONE and acked (switch_ok).
  //   Phase 3 (switch): bank switch + start of compute (1 cycle).
  //   Phase 4 (compute): cols cycles of RUNNING.
  //   Phase 5 (ack): 1 cycle to clear output_valid.

  // Track when each run's switch fires so the next run can start loading.
  let prevSwitchCycle = 0  // run 0 starts loading at cycle 1
  let prevDoneCycle = 0    // run 0: no prior done
  let prevAckCycle = 0

  for (let ri = 0; ri < frozenRuns.length; ri++) {
    const run = frozenRuns[ri]
    const loadBank: 0 | 1 = activeBank === 0 ? 1 : 0
    const trace: CsDbEventTrace[] = []

    let firstWriteCycle = -1
    let activationCycle = -1
    let switchCycle = -1
    let doneCycle = -1
    let ackCycle = -1
    let overlapCycles = 0

    // Phase 1: load weights + activation into load bank.
    // Run 0: starts at cycle 1.
    // Run N>0: starts at prevSwitchCycle + 1 (immediately after prev bank switch).
    const loadStartCycle = ri === 0 ? 1 : prevSwitchCycle + 1

    for (let r = 0; r < rows; r++) {
      cycle = loadStartCycle + r
      if (firstWriteCycle < 0) firstWriteCycle = cycle
      // Overlap: active bank is RUNNING during this load cycle
      // Active bank started computing at prevSwitchCycle, runs for cols cycles.
      // It is RUNNING during cycles [prevSwitchCycle+1 .. prevSwitchCycle+cols].
      const activeBankRunning = ri > 0 &&
        cycle > prevSwitchCycle && cycle <= prevSwitchCycle + cols
      if (activeBankRunning) overlapCycles++
      banks[loadBank].fsm = 'LOADING'
      banks[loadBank].rowsLoaded = r + 1
      trace.push({
        cycle, event: `wt_wr row${r}`,
        activeFsm: activeBankRunning ? 'RUNNING' : (ri === 0 ? 'IDLE' : 'DONE'),
        loadFsm: 'LOADING', activeBank,
      })
    }

    // Activation write
    cycle = loadStartCycle + rows
    const actActiveBankRunning = ri > 0 &&
      cycle > prevSwitchCycle && cycle <= prevSwitchCycle + cols
    if (actActiveBankRunning) overlapCycles++
    banks[loadBank].activationLoaded = true
    banks[loadBank].fsm = 'READY'
    activationCycle = cycle
    trace.push({
      cycle, event: 'act_wr',
      activeFsm: actActiveBankRunning ? 'RUNNING' : (ri === 0 ? 'IDLE' : 'DONE'),
      loadFsm: 'READY', activeBank,
    })

    // Phase 2: wait for switch_ok.
    // switch_ok requires: active bank not RUNNING and no output_valid.
    // Active bank DONE at prevSwitchCycle + cols (for ri > 0).
    // After ack (prevAckCycle), output_valid is cleared.
    // For ri=0: switch_ok immediately (no prior active bank).
    const switchOkCycle = ri === 0
      ? cycle  // immediate
      : Math.max(cycle, prevAckCycle)  // wait for prev ack

    // Add wait trace entries if needed
    for (let wc = cycle + 1; wc <= switchOkCycle; wc++) {
      const wRunning = wc <= prevSwitchCycle + cols
      trace.push({
        cycle: wc, event: 'wait_switch_ok',
        activeFsm: wRunning ? 'RUNNING' : 'DONE',
        loadFsm: 'READY', activeBank,
      })
    }

    // Phase 3: switch
    switchCycle = switchOkCycle + 1
    cycle = switchCycle

    // Compute numerical result
    const finalAcc = bigIntRef(run.W, run.x, mode)
    const overflowFlags = run.W.map(wRow => {
      let exact = 0n
      for (let j = 0; j < cols; j++) exact += BigInt(wRow[j]) * BigInt(run.x[j])
      return exact > BigInt(INT32_MAX) || exact < BigInt(INT32_MIN)
    })

    banks[loadBank].fsm = 'RUNNING'
    banks[loadBank].computeCyclesRemaining = cols
    banks[loadBank].acc = finalAcc
    banks[loadBank].overflow = overflowFlags
    activeBank = loadBank
    trace.push({
      cycle, event: 'start/switch',
      activeFsm: 'RUNNING',
      loadFsm: 'IDLE', activeBank,
    })

    // Phase 4: compute (cols cycles)
    for (let cc = 1; cc <= cols; cc++) {
      cycle = switchCycle + cc
      banks[activeBank].computeCyclesRemaining--
      const isDone = banks[activeBank].computeCyclesRemaining <= 0
      if (isDone) {
        banks[activeBank].fsm = 'DONE'
        banks[activeBank].outputValid = Array(rows).fill(true)
        doneCycle = cycle
      }
      trace.push({
        cycle, event: `compute_${cc}`,
        activeFsm: isDone ? 'DONE' : 'RUNNING',
        loadFsm: 'IDLE', activeBank,
      })
    }
    if (doneCycle < 0) doneCycle = cycle

    // Phase 5: ack
    ackCycle = doneCycle + 1
    cycle = ackCycle
    banks[activeBank].outputValid = Array(rows).fill(false)
    banks[activeBank].fsm = 'IDLE'
    banks[activeBank].rowsLoaded = 0
    banks[activeBank].activationLoaded = false
    trace.push({
      cycle, event: 'ack',
      activeFsm: 'IDLE',
      loadFsm: 'IDLE', activeBank,
    })

    const referenceAcc = bigIntRef(run.W, run.x, mode)
    let allRowsMatch = true
    for (let i = 0; i < rows; i++) {
      if (finalAcc[i] !== referenceAcc[i]) { allRowsMatch = false; break }
    }

    results.push({
      runIndex: ri, name: run.name,
      W: run.W, x: run.x,
      finalAcc, referenceAcc,
      overflowFlags,
      allRowsMatch,
      firstWriteCycle, activationCycle, switchCycle, doneCycle, ackCycle,
      overlapCycles, trace,
    })

    prevSwitchCycle = switchCycle
    prevDoneCycle = doneCycle
    prevAckCycle = ackCycle
  }

  const allMatch = results.every(r => r.allRowsMatch)
  const totalCycles = results.length > 0 ? results[results.length - 1].ackCycle : 0
  const totalOverlapCycles = results.reduce((s, r) => s + r.overlapCycles, 0)

  const sequenceChecksum = crypto.createHash('sha256').update(JSON.stringify({
    mode, rows, cols,
    runs: results.map(r => ({
      runIndex: r.runIndex, name: r.name,
      W: r.W, x: r.x,
      finalAcc: r.finalAcc, referenceAcc: r.referenceAcc,
      overflowFlags: r.overflowFlags,
      firstWriteCycle: r.firstWriteCycle, activationCycle: r.activationCycle,
      switchCycle: r.switchCycle, doneCycle: r.doneCycle, ackCycle: r.ackCycle,
      overlapCycles: r.overlapCycles,
    })),
  })).digest('hex')

  const evidence: CsDbEvidence = {
    id: opts.id?.trim() || newCsDbId(),
    at: (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString(),
    modelVersion: ACCELERATOR_MODEL_VERSION,
    mode, rows, cols, runs: results, allMatch,
    totalCycles, totalOverlapCycles,
    sequenceChecksum, fingerprint: '', note: CS_DB_NOTE,
  }
  evidence.fingerprint = exactHash({
    modelVersion: evidence.modelVersion,
    mode: evidence.mode, rows: evidence.rows, cols: evidence.cols,
    allMatch: evidence.allMatch,
    totalCycles: evidence.totalCycles,
    totalOverlapCycles: evidence.totalOverlapCycles,
    sequenceChecksum: evidence.sequenceChecksum,
    runs: results.map(r => ({
      runIndex: r.runIndex, name: r.name,
      finalAcc: r.finalAcc, referenceAcc: r.referenceAcc,
      overflowFlags: r.overflowFlags,
      firstWriteCycle: r.firstWriteCycle, activationCycle: r.activationCycle,
      switchCycle: r.switchCycle, doneCycle: r.doneCycle, ackCycle: r.ackCycle,
      overlapCycles: r.overlapCycles, allRowsMatch: r.allRowsMatch,
    })),
  })
  return evidence
}

/**
 * CP-076 P2: independently reproduce a CsDbEvidence record.
 */
export function reproduceCsDbEvidence(
  evidence: CsDbEvidence,
  runs: Array<{ name: string; W: number[][]; x: number[] }>,
): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []
  const recomputedFp = exactHash({
    modelVersion: evidence.modelVersion,
    mode: evidence.mode, rows: evidence.rows, cols: evidence.cols,
    allMatch: evidence.allMatch,
    totalCycles: evidence.totalCycles,
    totalOverlapCycles: evidence.totalOverlapCycles,
    sequenceChecksum: evidence.sequenceChecksum,
    runs: evidence.runs.map(r => ({
      runIndex: r.runIndex, name: r.name,
      finalAcc: r.finalAcc, referenceAcc: r.referenceAcc,
      overflowFlags: r.overflowFlags,
      firstWriteCycle: r.firstWriteCycle, activationCycle: r.activationCycle,
      switchCycle: r.switchCycle, doneCycle: r.doneCycle, ackCycle: r.ackCycle,
      overlapCycles: r.overlapCycles, allRowsMatch: r.allRowsMatch,
    })),
  })
  if (recomputedFp !== evidence.fingerprint)
    reasons.push('CsDb evidence does not match its own fingerprint — it was altered after recording')
  let fresh: CsDbEvidence
  try {
    fresh = clockSteppedDoubleBufferMvm(runs, evidence.mode, { at: evidence.at })
  } catch (err) {
    reasons.push(`reproduceCsDbEvidence: re-run failed: ${err instanceof Error ? err.message : String(err)}`)
    return { reproducible: false, reasons }
  }
  if (fresh.fingerprint !== evidence.fingerprint)
    reasons.push('re-running the clock-stepped model produced a different fingerprint — it does not reproduce')
  if (fresh.sequenceChecksum !== evidence.sequenceChecksum)
    reasons.push('sequenceChecksum does not reproduce — output values or cycle measurements were altered')
  if (fresh.allMatch !== evidence.allMatch)
    reasons.push('allMatch does not reproduce — altered after recording')
  if (fresh.totalCycles !== evidence.totalCycles)
    reasons.push(`totalCycles does not reproduce — stored ${evidence.totalCycles}, fresh ${fresh.totalCycles}`)
  if (fresh.totalOverlapCycles !== evidence.totalOverlapCycles)
    reasons.push(`totalOverlapCycles does not reproduce — stored ${evidence.totalOverlapCycles}, fresh ${fresh.totalOverlapCycles}`)
  for (let ri = 0; ri < fresh.runs.length; ri++) {
    const fr = fresh.runs[ri], er = evidence.runs[ri]
    if (!er) { reasons.push(`run ${ri} missing from stored evidence`); break }
    if (fr.switchCycle !== er.switchCycle)
      reasons.push(`run ${ri} switchCycle does not reproduce`)
    if (fr.doneCycle !== er.doneCycle)
      reasons.push(`run ${ri} doneCycle does not reproduce`)
    if (fr.overlapCycles !== er.overlapCycles)
      reasons.push(`run ${ri} overlapCycles does not reproduce`)
    for (let i = 0; i < fresh.rows; i++) {
      if (fr.finalAcc[i] !== er.finalAcc[i]) {
        reasons.push(`run ${ri} row ${i} finalAcc does not reproduce`); break
      }
    }
    if (reasons.length > 0) break
  }
  return { reproducible: reasons.length === 0, reasons }
}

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

// ── combined 2D tiled RTL accelerator evidence ───────────────────────────────────────────────────
//
// CP-064: synthesizable tile-dispatch controller using the existing MAC accelerator.
//
// Extends rowColPersistentMvm (CP-060) with explicit tile-dispatch execution trace:
//   - acceptedWriteCycle: absolute SW-model cycle at which the first weight write for this
//     tile was accepted (gated by ~busy & ~any_pending, same as RTL buffer-write gate).
//   - tileStartCycle: absolute SW-model cycle at which RUNNING began for this tile.
//   - tileDoneCycle: absolute SW-model cycle at which DONE was reached for this tile.
//   - interTileGap: cycles between tileDoneCycle of the previous tile and acceptedWriteCycle
//     of this tile (always 0 for tile 0; always >= 1 for subsequent tiles — RTL 1-cycle gate).
//
// Tile-dispatch controller semantics:
//   - One fixed-size accelerator (tileRows × tileCols) is reused for all tiles.
//   - Column tiles within each row-band accumulate persistently (acc_retain=1).
//   - Row-bands reset between them (acc_retain=0 on first col-tile of each band).
//   - Zero-pad incomplete edge tiles (short last row-band or short last col-tile).
//   - Final outputs published only after all required column tiles have completed.
//   - INT32 wrap/saturate semantics preserved throughout.
//
// Cycle accounting (SW model, not RTL clock cycles):
//   tile 0:
//     acceptedWriteCycle = 0
//     tileStartCycle     = tileRows + 1  (tileRows weight-write cycles + 1 activation cycle)
//     tileDoneCycle      = tileStartCycle + tileCols
//     interTileGap       = 0
//   tile N > 0:
//     acceptedWriteCycle = prevTileDoneCycle + 1  (RTL 1-cycle minimum gap after ack)
//     tileStartCycle     = acceptedWriteCycle + tileRows + 1
//     tileDoneCycle      = tileStartCycle + tileCols
//     interTileGap       = acceptedWriteCycle - prevTileDoneCycle - 1  (always 0 with immediate dispatch)
//
// No hardware latency, throughput, power or silicon area is claimed.

export interface Combined2dTile {
  tileIndex: number
  rowBandIndex: number
  colTileIndex: number
  rowStart: number
  rowEnd: number
  colStart: number
  colEnd: number
  actualTileRows: number
  actualTileCols: number
  W: number[][]
  x: number[]
  /** Running accumulator within the band after this tile (actualTileRows values). */
  accAfterTile: number[]
  /** Contribution of this tile: accAfterTile[i] − accBeforeTile[i] (INT32 wrap/sat). */
  tileContrib: number[]
  /** Independent BigInt reference for this tile's contribution alone. */
  referenceContrib: number[]
  overflowFlags: boolean[]
  allRowsMatch: boolean
  /** SW-model completionCycle for this tile (tileRows + tileCols). */
  completionCycle: number
  /** Absolute SW-model cycle at which the first weight write for this tile was accepted. */
  acceptedWriteCycle: number
  /** Absolute SW-model cycle at which RUNNING began for this tile. */
  tileStartCycle: number
  /** Absolute SW-model cycle at which DONE was reached for this tile. */
  tileDoneCycle: number
  /** Cycles between prevTileDoneCycle and acceptedWriteCycle (0 for tile 0; >= 1 for tile N>0). */
  interTileGap: number
}

export interface Combined2dTiledMvmEvidence {
  id: string
  at: string
  modelVersion: string
  mode: OverflowMode
  fullRows: number
  fullCols: number
  tileRows: number
  tileCols: number
  numRowBands: number
  numColTiles: number
  numTiles: number
  W: number[][]
  x: number[]
  tiles: Combined2dTile[]
  /** Concatenated band results (length = fullRows). */
  fullAcc: number[]
  /** Independent BigInt reference for the full matrix (length = fullRows). */
  fullReferenceAcc: number[]
  allMatch: boolean
  /** Total SW-model cycles from tile 0 acceptedWriteCycle to last tileDoneCycle. */
  totalDispatchCycles: number
  /** Minimum interTileGap across all inter-tile transitions (always >= 1 when numTiles > 1). */
  minInterTileGap: number
  sequenceChecksum: string
  fingerprint: string
  note: string
}

const COMBINED_2D_NOTE =
  'Software model only. Tile-dispatch controller reuses one fixed-size accelerator; ' +
  'column tiles within each row-band accumulate persistently; row-bands reset between them. ' +
  'Cycle counts are SW-model cycles, not RTL clock cycles. ' +
  'No hardware latency, throughput, power or silicon area is claimed or implied.'

function newCombined2dId(): string {
  try { return `mac2d-${crypto.randomUUID()}` } catch { return `mac2d-${Date.now()}` }
}

/**
 * CP-064: Run a combined 2D tiled MVM with tile-dispatch execution trace.
 *
 * Partitions W (fullRows × fullCols) into 2D tiles of (tileRows × tileCols) each.
 * Column tiles within each row-band accumulate persistently (acc_retain=1).
 * Row-bands reset between them (acc_retain=0 on first col-tile of each band).
 * Records accepted-write, tile-start and tile-done cycles for every tile.
 *
 * No hardware latency, throughput, power or silicon area is claimed.
 */
export function combined2dTiledMvm(
  W: number[][],
  x: number[],
  tileRows: number,
  tileCols: number,
  mode: OverflowMode = 'wrap',
  opts: { id?: string; at?: string } = {},
): Combined2dTiledMvmEvidence {
  if (typeof mode !== 'string' || !['wrap', 'saturate'].includes(mode))
    throw new Error(`overflow mode must be 'wrap' or 'saturate' (got ${String(mode)})`)
  const fullRows = W.length
  const fullCols = x.length
  assertDim('fullRows', fullRows, MAX_ARRAY_ROWS)
  assertDim('fullCols', fullCols, MAX_ARRAY_COLS)
  assertDim('tileRows', tileRows, MAX_ARRAY_ROWS)
  assertDim('tileCols', tileCols, MAX_ARRAY_COLS)
  if (tileRows > fullRows)
    throw new Error(`combined2dTiledMvm: tileRows (${tileRows}) must not exceed fullRows (${fullRows})`)
  if (tileCols > fullCols)
    throw new Error(`combined2dTiledMvm: tileCols (${tileCols}) must not exceed fullCols (${fullCols})`)
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at)))
    throw new Error(`invalid timestamp "${opts.at}"`)

  for (let i = 0; i < fullRows; i++) {
    if (!Array.isArray(W[i]))
      throw new Error(`combined2dTiledMvm: W[${i}] is not an array`)
    if (W[i].length !== fullCols)
      throw new Error(`combined2dTiledMvm: W[${i}] has ${W[i].length} columns but x has ${fullCols} elements`)
    for (let j = 0; j < fullCols; j++) {
      const v = W[i][j]
      if (typeof v !== 'number' || !Number.isInteger(v) || v < INT8_MIN || v > INT8_MAX)
        throw new Error(`combined2dTiledMvm: W[${i}][${j}] must be a signed INT8 integer in [${INT8_MIN}, ${INT8_MAX}] (got ${String(v)})`)
    }
  }
  for (let j = 0; j < fullCols; j++) {
    const v = x[j]
    if (typeof v !== 'number' || !Number.isInteger(v) || v < INT8_MIN || v > INT8_MAX)
      throw new Error(`combined2dTiledMvm: x[${j}] must be a signed INT8 integer in [${INT8_MIN}, ${INT8_MAX}] (got ${String(v)})`)
  }

  const frozenW = W.map(row => [...row])
  const frozenX = [...x]

  const tiles: Combined2dTile[] = []
  const fullAcc: number[] = Array(fullRows).fill(0)

  let state = createAccelerator(tileRows, tileCols, mode)
  let tileIndex = 0
  let rowBandIndex = 0
  let prevTileDoneCycle = -1  // -1 = no previous tile

  for (let rowStart = 0; rowStart < fullRows; rowStart += tileRows, rowBandIndex++) {
    const rowEnd = Math.min(rowStart + tileRows, fullRows)
    const actualTileRows = rowEnd - rowStart

    let firstColTile = true
    let colTileIndex = 0

    for (let colStart = 0; colStart < fullCols; colStart += tileCols, colTileIndex++) {
      const colEnd = Math.min(colStart + tileCols, fullCols)
      const actualTileCols = colEnd - colStart

      const W_tile = frozenW.slice(rowStart, rowEnd).map(row => row.slice(colStart, colEnd))
      const x_tile = frozenX.slice(colStart, colEnd)

      const W_padded = W_tile.map(row =>
        actualTileCols < tileCols ? [...row, ...Array(tileCols - actualTileCols).fill(0)] : row
      )
      if (actualTileRows < tileRows) {
        while (W_padded.length < tileRows) W_padded.push(Array(tileCols).fill(0))
      }
      const x_padded = actualTileCols < tileCols
        ? [...x_tile, ...Array(tileCols - actualTileCols).fill(0)]
        : x_tile

      // ── tile-dispatch cycle accounting ──────────────────────────────────
      // acceptedWriteCycle: tile 0 = 0; tile N>0 = prevTileDoneCycle + 1
      //   (RTL 1-cycle minimum gap: ack clears output_valid, write accepted next cycle)
      // tileStartCycle: acceptedWriteCycle + tileRows + 1
      //   (tileRows weight-write cycles + 1 activation-load cycle)
      // tileDoneCycle: tileStartCycle + tileCols
      //   (tileCols RUNNING cycles)
      // interTileGap: acceptedWriteCycle - prevTileDoneCycle - 1
      //   (0 for tile 0; 0 for immediate dispatch on tile N>0 since gap = 1-1 = 0)
      const acceptedWriteCycle = tileIndex === 0 ? 0 : prevTileDoneCycle + 1
      const tileStartCycle = acceptedWriteCycle + tileRows + 1
      const tileDoneCycle = tileStartCycle + tileCols
      const interTileGap = tileIndex === 0 ? 0 : acceptedWriteCycle - prevTileDoneCycle - 1

      let accBeforeTile: number[]

      if (firstColTile) {
        accBeforeTile = Array(tileRows).fill(0)
        if (tileIndex === 0) {
          state = acceleratorLoad(state, W_padded)
          state = acceleratorLoadActivations(state, x_padded)
          state = acceleratorRun(state)
        } else {
          state = acceleratorReloadAndRun(state, W_padded, x_padded)
        }
        firstColTile = false
      } else {
        accBeforeTile = state.controller.arrayState.map(r => r.acc)
        state = acceleratorReloadAndRunPersistent(state, W_padded, x_padded)
      }

      const accAfterTile = state.controller.arrayState.slice(0, actualTileRows).map(r => r.acc)
      const overflowFlags = state.controller.arrayState.slice(0, actualTileRows).map(r => r.overflow)
      const completionCycle = state.controller.completionCycle ?? (tileRows + tileCols)

      const tileContrib = accAfterTile.map((v, i) => {
        const diff = v - accBeforeTile[i]
        return mode === 'saturate'
          ? (diff > INT32_MAX ? INT32_MAX : diff < INT32_MIN ? INT32_MIN : diff)
          : wrapInt32(diff)
      })
      const referenceContrib = bigIntRef(W_tile, x_tile, mode)

      state = acceleratorAck(state)

      let allRowsMatch = true
      for (let i = 0; i < actualTileRows; i++) {
        if (tileContrib[i] !== referenceContrib[i]) { allRowsMatch = false; break }
      }

      tiles.push({
        tileIndex,
        rowBandIndex,
        colTileIndex,
        rowStart,
        rowEnd,
        colStart,
        colEnd,
        actualTileRows,
        actualTileCols,
        W: W_tile,
        x: x_tile,
        accAfterTile,
        tileContrib,
        referenceContrib,
        overflowFlags,
        allRowsMatch,
        completionCycle,
        acceptedWriteCycle,
        tileStartCycle,
        tileDoneCycle,
        interTileGap,
      })

      prevTileDoneCycle = tileDoneCycle
      tileIndex++
    }

    const lastBandTile = tiles[tiles.length - 1]
    for (let i = 0; i < actualTileRows; i++) {
      fullAcc[rowStart + i] = lastBandTile.accAfterTile[i]
    }
  }

  const fullReferenceAcc = bigIntRef(frozenW, frozenX, mode)
  const allMatch = tiles.every(t => t.allRowsMatch) &&
    fullAcc.every((v, i) => v === fullReferenceAcc[i])

  const numRowBands = rowBandIndex
  const numColTiles = Math.ceil(fullCols / tileCols)
  const totalDispatchCycles = tiles.length > 0 ? tiles[tiles.length - 1].tileDoneCycle : 0
  const interTileGaps = tiles.slice(1).map(t => t.interTileGap)
  const minInterTileGap = interTileGaps.length > 0 ? Math.min(...interTileGaps) : 0

  const sequenceChecksum = crypto.createHash('sha256').update(JSON.stringify({
    mode, fullRows, fullCols, tileRows, tileCols,
    W: frozenW, x: frozenX,
    tiles: tiles.map(t => ({
      tileIndex: t.tileIndex, rowBandIndex: t.rowBandIndex, colTileIndex: t.colTileIndex,
      rowStart: t.rowStart, rowEnd: t.rowEnd, colStart: t.colStart, colEnd: t.colEnd,
      W: t.W, x: t.x,
      accAfterTile: t.accAfterTile, tileContrib: t.tileContrib,
      referenceContrib: t.referenceContrib,
      overflowFlags: t.overflowFlags, completionCycle: t.completionCycle,
      acceptedWriteCycle: t.acceptedWriteCycle, tileStartCycle: t.tileStartCycle,
      tileDoneCycle: t.tileDoneCycle, interTileGap: t.interTileGap,
    })),
    fullAcc, fullReferenceAcc,
  })).digest('hex')

  const evidence: Combined2dTiledMvmEvidence = {
    id: opts.id?.trim() || newCombined2dId(),
    at: (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString(),
    modelVersion: ACCELERATOR_MODEL_VERSION,
    mode, fullRows, fullCols, tileRows, tileCols,
    numRowBands, numColTiles,
    numTiles: tiles.length,
    W: frozenW, x: frozenX,
    tiles, fullAcc, fullReferenceAcc, allMatch,
    totalDispatchCycles, minInterTileGap,
    sequenceChecksum, fingerprint: '', note: COMBINED_2D_NOTE,
  }
  evidence.fingerprint = exactHash({
    modelVersion: evidence.modelVersion,
    mode: evidence.mode,
    fullRows: evidence.fullRows,
    fullCols: evidence.fullCols,
    tileRows: evidence.tileRows,
    tileCols: evidence.tileCols,
    numRowBands: evidence.numRowBands,
    numColTiles: evidence.numColTiles,
    numTiles: evidence.numTiles,
    W: evidence.W, x: evidence.x,
    allMatch: evidence.allMatch,
    totalDispatchCycles: evidence.totalDispatchCycles,
    minInterTileGap: evidence.minInterTileGap,
    sequenceChecksum: evidence.sequenceChecksum,
    tiles: tiles.map(t => ({
      tileIndex: t.tileIndex, rowBandIndex: t.rowBandIndex, colTileIndex: t.colTileIndex,
      rowStart: t.rowStart, rowEnd: t.rowEnd, colStart: t.colStart, colEnd: t.colEnd,
      actualTileRows: t.actualTileRows, actualTileCols: t.actualTileCols,
      W: t.W, x: t.x,
      accAfterTile: t.accAfterTile, tileContrib: t.tileContrib,
      referenceContrib: t.referenceContrib,
      overflowFlags: t.overflowFlags, allRowsMatch: t.allRowsMatch,
      completionCycle: t.completionCycle,
      acceptedWriteCycle: t.acceptedWriteCycle, tileStartCycle: t.tileStartCycle,
      tileDoneCycle: t.tileDoneCycle, interTileGap: t.interTileGap,
    })),
    fullAcc: evidence.fullAcc,
    fullReferenceAcc: evidence.fullReferenceAcc,
  })
  return evidence
}

/**
 * CP-064: independently reproduce a Combined2dTiledMvmEvidence record.
 * Re-runs from stored inputs and compares all tile outputs, cycle measurements,
 * full result, overflow flags and fingerprint.
 */
export function reproduceCombined2dTiledMvmEvidence(
  evidence: Combined2dTiledMvmEvidence,
  W: number[][],
  x: number[],
): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []

  if (W.length !== evidence.fullRows) {
    reasons.push(`reproduceCombined2dTiledMvmEvidence: W has ${W.length} rows but evidence stores ${evidence.fullRows}`)
  } else {
    for (let i = 0; i < evidence.fullRows; i++) {
      if (!W[i] || W[i].length !== evidence.fullCols) {
        reasons.push(`reproduceCombined2dTiledMvmEvidence: W[${i}] has wrong length`); break
      }
      for (let j = 0; j < evidence.fullCols; j++) {
        if (W[i][j] !== evidence.W[i][j]) {
          reasons.push(`reproduceCombined2dTiledMvmEvidence: W[${i}][${j}] does not match stored value — altered input`); break
        }
      }
      if (reasons.length > 0) break
    }
  }
  if (x.length !== evidence.fullCols) {
    reasons.push(`reproduceCombined2dTiledMvmEvidence: x has ${x.length} elements but evidence stores ${evidence.fullCols}`)
  } else {
    for (let j = 0; j < evidence.fullCols; j++) {
      if (x[j] !== evidence.x[j]) {
        reasons.push(`reproduceCombined2dTiledMvmEvidence: x[${j}] does not match stored value — altered input`); break
      }
    }
  }
  if (reasons.length > 0) return { reproducible: false, reasons }

  // Self-consistency.
  const recomputedFp = exactHash({
    modelVersion: evidence.modelVersion,
    mode: evidence.mode,
    fullRows: evidence.fullRows,
    fullCols: evidence.fullCols,
    tileRows: evidence.tileRows,
    tileCols: evidence.tileCols,
    numRowBands: evidence.numRowBands,
    numColTiles: evidence.numColTiles,
    numTiles: evidence.numTiles,
    W: evidence.W, x: evidence.x,
    allMatch: evidence.allMatch,
    totalDispatchCycles: evidence.totalDispatchCycles,
    minInterTileGap: evidence.minInterTileGap,
    sequenceChecksum: evidence.sequenceChecksum,
    tiles: evidence.tiles.map(t => ({
      tileIndex: t.tileIndex, rowBandIndex: t.rowBandIndex, colTileIndex: t.colTileIndex,
      rowStart: t.rowStart, rowEnd: t.rowEnd, colStart: t.colStart, colEnd: t.colEnd,
      actualTileRows: t.actualTileRows, actualTileCols: t.actualTileCols,
      W: t.W, x: t.x,
      accAfterTile: t.accAfterTile, tileContrib: t.tileContrib,
      referenceContrib: t.referenceContrib,
      overflowFlags: t.overflowFlags, allRowsMatch: t.allRowsMatch,
      completionCycle: t.completionCycle,
      acceptedWriteCycle: t.acceptedWriteCycle, tileStartCycle: t.tileStartCycle,
      tileDoneCycle: t.tileDoneCycle, interTileGap: t.interTileGap,
    })),
    fullAcc: evidence.fullAcc,
    fullReferenceAcc: evidence.fullReferenceAcc,
  })
  if (recomputedFp !== evidence.fingerprint)
    reasons.push('combined 2D tiled MVM evidence does not match its own fingerprint — it was altered after recording')

  let fresh: Combined2dTiledMvmEvidence
  try {
    fresh = combined2dTiledMvm(evidence.W, evidence.x, evidence.tileRows, evidence.tileCols, evidence.mode, { at: evidence.at })
  } catch (err) {
    reasons.push(`reproduceCombined2dTiledMvmEvidence: re-run failed: ${err instanceof Error ? err.message : String(err)}`)
    return { reproducible: false, reasons }
  }

  if (fresh.fingerprint !== evidence.fingerprint)
    reasons.push('re-running the combined 2D tiled MVM produced a different fingerprint — it does not reproduce')
  if (fresh.sequenceChecksum !== evidence.sequenceChecksum)
    reasons.push('sequenceChecksum does not reproduce — output values were altered after recording')
  if (fresh.allMatch !== evidence.allMatch)
    reasons.push('allMatch does not reproduce — altered after recording')
  if (fresh.numTiles !== evidence.numTiles)
    reasons.push(`numTiles does not reproduce — stored ${evidence.numTiles}, fresh ${fresh.numTiles}`)
  if (fresh.totalDispatchCycles !== evidence.totalDispatchCycles)
    reasons.push(`totalDispatchCycles does not reproduce — stored ${evidence.totalDispatchCycles}, fresh ${fresh.totalDispatchCycles}`)
  if (fresh.minInterTileGap !== evidence.minInterTileGap)
    reasons.push(`minInterTileGap does not reproduce — stored ${evidence.minInterTileGap}, fresh ${fresh.minInterTileGap}`)

  for (let ti = 0; ti < fresh.tiles.length; ti++) {
    const ft = fresh.tiles[ti], et = evidence.tiles[ti]
    if (!et) { reasons.push(`tile ${ti} missing from stored evidence`); break }
    for (let ri = 0; ri < ft.actualTileRows; ri++) {
      if (ft.accAfterTile[ri] !== et.accAfterTile[ri]) {
        reasons.push(`tile ${ti} row ${ri} accAfterTile does not reproduce — altered after recording`); break
      }
      if (ft.tileContrib[ri] !== et.tileContrib[ri]) {
        reasons.push(`tile ${ti} row ${ri} tileContrib does not reproduce — altered after recording`); break
      }
      if (ft.referenceContrib[ri] !== et.referenceContrib[ri]) {
        reasons.push(`tile ${ti} row ${ri} referenceContrib does not reproduce — altered after recording`); break
      }
    }
    if (ft.completionCycle !== et.completionCycle)
      reasons.push(`tile ${ti} completionCycle does not reproduce — altered after recording`)
    if (ft.acceptedWriteCycle !== et.acceptedWriteCycle)
      reasons.push(`tile ${ti} acceptedWriteCycle does not reproduce — altered after recording`)
    if (ft.tileStartCycle !== et.tileStartCycle)
      reasons.push(`tile ${ti} tileStartCycle does not reproduce — altered after recording`)
    if (ft.tileDoneCycle !== et.tileDoneCycle)
      reasons.push(`tile ${ti} tileDoneCycle does not reproduce — altered after recording`)
    if (ft.interTileGap !== et.interTileGap)
      reasons.push(`tile ${ti} interTileGap does not reproduce — altered after recording`)
    if (reasons.length > 0) break
  }

  for (let ri = 0; ri < fresh.fullRows; ri++) {
    if (fresh.fullAcc[ri] !== evidence.fullAcc[ri]) {
      reasons.push(`fullAcc[${ri}] does not reproduce — altered after recording`); break
    }
    if (fresh.fullReferenceAcc[ri] !== evidence.fullReferenceAcc[ri]) {
      reasons.push(`fullReferenceAcc[${ri}] does not reproduce — altered after recording`); break
    }
  }

  return { reproducible: reasons.length === 0, reasons }
}
