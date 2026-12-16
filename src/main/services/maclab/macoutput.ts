/**
 * W-07 CP-043 — Goga-MAC output-valid signaling.
 *
 * Models the output-valid interface that sits downstream of the MAC array.
 * In RTL this corresponds to a per-row `output_valid` register that is set
 * when the controller transitions to DONE and cleared on reset or clear.
 *
 * RTL interface (future SystemVerilog):
 *   output logic [ROWS-1:0] output_valid,   // one bit per row
 *   output logic [31:0]     valid_at_cycle,  // cycle counter snapshot
 *   input  logic            ack,             // consumer acknowledgment
 *   input  logic            rst_n            // async reset
 *
 * This is a SOFTWARE MODEL only.
 * No hardware latency, throughput, power efficiency or silicon area is claimed.
 * Cycle counts are model counts, not measured hardware timing.
 *
 * Integration plan (pending RTL toolchain):
 *   1. Add output_valid register to goga_mac_array.sv driven by controller DONE signal.
 *   2. Add ack input to clear output_valid after consumer reads results.
 *   3. Testbench verifies output_valid asserts exactly at completionCycle.
 *   4. Synthesis target: goga_mac_array with output_valid port.
 */

import crypto from 'crypto'
import { exactHash } from '../seclab/evidence'
import { type OverflowMode, INT8_MIN, INT8_MAX, bigIntWrapInt32, bigIntSaturateInt32, INT32_MAX, INT32_MIN } from './mac'
import { MAX_ARRAY_ROWS, MAX_ARRAY_COLS } from './macarray'
import {
  createController, controllerLoad, controllerLoadActivations,
  controllerStart, controllerStep,
  type ControllerState,
} from './maccontroller'

export const OUTPUT_MODEL_VERSION = '0.1.0'

// ── validation helpers ────────────────────────────────────────────────────────────────────────────

function assertDim(name: string, v: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max)
    throw new Error(`${name} must be an integer in [1, ${max}] (got ${String(v)})`)
  return v
}

function assertAddr(name: string, v: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v >= max)
    throw new Error(`${name} address ${String(v)} out of range [0, ${max - 1}]`)
  return v
}

// ── OutputSignal ──────────────────────────────────────────────────────────────────────────────────

export interface OutputSignal {
  readonly rows: number
  /** True for each row whose accumulator holds a valid result. */
  outputValid: boolean[]
  /** Model cycle at which each row's output became valid. Null when not yet valid. */
  validAtCycle: (number | null)[]
  /** True for each row whose result has been acknowledged by the consumer. */
  acknowledged: boolean[]
}

export function createOutputSignal(rows: number): OutputSignal {
  assertDim('rows', rows, MAX_ARRAY_ROWS)
  return {
    rows,
    outputValid: Array(rows).fill(false),
    validAtCycle: Array(rows).fill(null),
    acknowledged: Array(rows).fill(false),
  }
}

/**
 * Update the output signal from the current controller state.
 * Sets outputValid=true and validAtCycle=completionCycle for all rows when DONE,
 * EXCEPT rows that have already been acknowledged (prevents reassertion).
 * No-op for any other state — prevents premature validity.
 */
export function updateOutputSignal(sig: OutputSignal, ctrl: ControllerState): OutputSignal {
  if (sig.rows !== ctrl.rows)
    throw new Error(`updateOutputSignal: rows mismatch — signal has ${sig.rows}, controller has ${ctrl.rows}`)
  if (ctrl.status !== 'DONE') return { ...sig }
  // Do not reassert outputValid for rows that have already been acknowledged.
  const outputValid = sig.outputValid.map((v, i) => sig.acknowledged[i] ? false : true)
  const validAtCycle = sig.validAtCycle.map((v, i) => sig.acknowledged[i] ? null : ctrl.completionCycle)
  return { ...sig, outputValid, validAtCycle }
}

/**
 * Acknowledge result for one row.
 * Clears outputValid[row] and sets acknowledged[row]=true.
 * Rejects if outputValid[row] is false (no valid result to consume).
 * Mirrors RTL: ack[i] clears output_valid[i] in the same cycle.
 */
export function acknowledgeOutput(sig: OutputSignal, row: number): OutputSignal {
  assertAddr('row', row, sig.rows)
  if (!sig.outputValid[row])
    throw new Error(`acknowledgeOutput: row ${row} outputValid is false — result not yet available`)
  const outputValid = [...sig.outputValid]
  const acknowledged = [...sig.acknowledged]
  outputValid[row] = false
  acknowledged[row] = true
  return { ...sig, outputValid, acknowledged }
}

/** Reset the output signal: clear all valid flags, validAtCycle, and acknowledged. */
export function resetOutputSignal(sig: OutputSignal): OutputSignal {
  return {
    ...sig,
    outputValid: Array(sig.rows).fill(false),
    validAtCycle: Array(sig.rows).fill(null),
    acknowledged: Array(sig.rows).fill(false),
  }
}

// ── verification report ───────────────────────────────────────────────────────────────────────────

export interface OutputCaseResult {
  name: string
  rows: number
  cols: number
  mode: OverflowMode
  /** Per-row output-valid flag after execution. */
  outputValid: boolean[]
  /** Per-row validAtCycle after execution. */
  validAtCycle: (number | null)[]
  /** completionCycle from the controller. */
  completionCycle: number | null
  /** Per-row final accumulator (for cross-check). */
  finalAcc: number[]
  /** Per-row BigInt reference. */
  referenceAcc: number[]
  allRowsMatch: boolean
}

export interface OutputReport {
  id: string
  at: string
  modelVersion: string
  mode: OverflowMode
  cases: OutputCaseResult[]
  allMatch: boolean
  /** Explicit disclaimer. */
  note: string
  fingerprint: string
}

export interface OutputTestCase {
  name: string
  W: number[][]
  x: number[]
}

function newId(): string {
  try { return `macout-${crypto.randomUUID()}` } catch { return `macout-${Date.now()}` }
}

function bigIntRef(W: number[][], x: number[], mode: OverflowMode): number[] {
  return W.map(wRow => {
    let exact = 0n
    for (let j = 0; j < x.length; j++) exact += BigInt(wRow[j]) * BigInt(x[j])
    if (mode === 'saturate') return bigIntSaturateInt32(exact)
    return bigIntWrapInt32(exact)
  })
}

export function verifyOutput(
  cases: OutputTestCase[],
  mode: OverflowMode = 'wrap',
  opts: { id?: string; at?: string } = {},
): OutputReport {
  if (typeof mode !== 'string' || !['wrap', 'saturate'].includes(mode))
    throw new Error(`overflow mode must be 'wrap' or 'saturate' (got ${String(mode)})`)
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at)))
    throw new Error(`invalid timestamp "${opts.at}"`)
  if (cases.length === 0)
    throw new Error('verifyOutput requires at least one test case')

  // Bound total work before allocating.
  const MAX_TOTAL_STEPS = 1_000_000
  let totalSteps = 0
  for (const c of cases) {
    totalSteps += c.W.length * c.x.length
    if (totalSteps > MAX_TOTAL_STEPS)
      throw new Error(`verifyOutput: aggregate workload ${totalSteps} steps exceeds bound (${MAX_TOTAL_STEPS})`)
  }

  const results: OutputCaseResult[] = cases.map(c => {
    const rows = c.W.length
    const cols = c.x.length
    assertDim('rows', rows, MAX_ARRAY_ROWS)
    assertDim('cols', cols, MAX_ARRAY_COLS)

    let ctrl = createController(rows, cols, mode)
    for (let i = 0; i < rows; i++) ctrl = controllerLoad(ctrl, i, c.W[i])
    ctrl = controllerLoadActivations(ctrl, c.x)
    ctrl = controllerStart(ctrl)
    for (let j = 0; j < cols; j++) ctrl = controllerStep(ctrl)

    let sig = createOutputSignal(rows)
    sig = updateOutputSignal(sig, ctrl)

    const finalAcc = ctrl.arrayState.map(r => r.acc)
    const referenceAcc = bigIntRef(c.W, c.x, mode)
    const allRowsMatch = finalAcc.every((v, i) => v === referenceAcc[i])
      && sig.outputValid.every(v => v === true)
      && sig.validAtCycle.every(v => v === ctrl.completionCycle)

    return {
      name: c.name, rows, cols, mode,
      outputValid: [...sig.outputValid],
      validAtCycle: [...sig.validAtCycle],
      completionCycle: ctrl.completionCycle,
      finalAcc, referenceAcc, allRowsMatch,
    }
  })

  const NOTE = 'Software model cycle counts only — no hardware latency, throughput, power efficiency or silicon area is claimed or implied.'
  const report: OutputReport = {
    id: opts.id?.trim() || newId(),
    at: (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString(),
    modelVersion: OUTPUT_MODEL_VERSION,
    mode,
    cases: results,
    allMatch: results.every(r => r.allRowsMatch),
    note: NOTE,
    fingerprint: '',
  }
  report.fingerprint = computeOutputFingerprint(report, cases)
  return report
}

export function computeOutputFingerprint(report: OutputReport, cases: OutputTestCase[]): string {
  return exactHash({
    modelVersion: report.modelVersion,
    mode: report.mode,
    inputs: cases.map(c => ({ name: c.name, rows: c.W.length, cols: c.x.length, W: c.W, x: c.x })),
    cases: report.cases.map(c => ({
      name: c.name, rows: c.rows, cols: c.cols, mode: c.mode,
      outputValid: c.outputValid, validAtCycle: c.validAtCycle,
      completionCycle: c.completionCycle, finalAcc: c.finalAcc,
      referenceAcc: c.referenceAcc, allRowsMatch: c.allRowsMatch,
    })),
    allMatch: report.allMatch,
  })
}

export function reproduceOutput(
  report: OutputReport,
  cases: OutputTestCase[],
): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []
  if (computeOutputFingerprint(report, cases) !== report.fingerprint)
    reasons.push('the report does not match its own fingerprint — it was altered after recording')
  const fresh = verifyOutput(cases, report.mode, { at: report.at })
  if (fresh.fingerprint !== report.fingerprint) {
    reasons.push('re-running the verification produced a different fingerprint — it does not reproduce')
  } else {
    for (let ci = 0; ci < fresh.cases.length; ci++) {
      const fc = fresh.cases[ci], ec = report.cases[ci]
      if (!ec) { reasons.push(`case ${ci} missing`); break }
      for (let ri = 0; ri < fc.validAtCycle.length; ri++) {
        if (fc.validAtCycle[ri] !== ec.validAtCycle[ri]) {
          reasons.push(`case "${ec.name}" row ${ri} validAtCycle does not reproduce — altered after recording`)
          break
        }
        if (fc.outputValid[ri] !== ec.outputValid[ri]) {
          reasons.push(`case "${ec.name}" row ${ri} outputValid does not reproduce — altered after recording`)
          break
        }
        if (fc.finalAcc[ri] !== ec.finalAcc[ri]) {
          reasons.push(`case "${ec.name}" row ${ri} finalAcc does not reproduce — altered after recording`)
          break
        }
      }
      if (reasons.length > 0) break
    }
  }
  return { reproducible: reasons.length === 0, reasons }
}

// ── standard output test cases ────────────────────────────────────────────────────────────────────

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

export function standardOutputCases(opts: {
  rows?: number; cols?: number; randomCount?: number; seed?: number
} = {}): OutputTestCase[] {
  const rows = opts.rows ?? 4
  const cols = opts.cols ?? 4
  assertDim('rows', rows, MAX_ARRAY_ROWS)
  assertDim('cols', cols, MAX_ARRAY_COLS)
  const randomCount = opts.randomCount ?? 4
  const rng = mulberry32(opts.seed ?? 0xABCD1234)
  const fill2d = (v: number) => Array.from({ length: rows }, () => Array.from({ length: cols }, () => v))
  const cases: OutputTestCase[] = [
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
