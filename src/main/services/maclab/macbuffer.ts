/**
 * W-07 CP-041 — Goga-MAC weight and activation buffer model.
 *
 * Sits between the host (which loads weights and activations) and the MAC array
 * (which consumes one weight column + one activation scalar per cycle).
 *
 * What this provides:
 *   1. WEIGHT BUFFER  — parameterized rows×cols INT8 storage with explicit load/read/reset/clear.
 *   2. ACTIVATION BUFFER — cols-length INT8 vector with the same discipline.
 *   3. bufferStep — drives one column dispatch into arrayStep; stateful, deterministic.
 *   4. dispatchMvm — full matrix-vector multiply via buffer → array dispatch.
 *   5. verifyBuffer — fingerprinted evidence report with independent BigInt reference.
 *   6. CP-042/CP-043 interface stubs — types only, no implementation yet.
 *
 * Constraints:
 *   - Dimensions must be in [1, MAX_ARRAY_ROWS/COLS].
 *   - All values must be signed INT8.
 *   - Reads from uninitialized or partially-loaded buffers are rejected.
 *   - MAX_BUFFER_DISPATCH_STEPS bounds total work per verifyBuffer call.
 */

import crypto from 'crypto'
import { exactHash } from '../seclab/evidence'
import {
  INT8_MIN, INT8_MAX, INT32_MIN, INT32_MAX,
  bigIntWrapInt32, bigIntSaturateInt32,
  type OverflowMode,
} from './mac'
import {
  MAX_ARRAY_ROWS, MAX_ARRAY_COLS,
  arrayStep, zeroArrayState,
  type ArrayState,
} from './macarray'

export const BUFFER_MODEL_VERSION = '0.1.0'

/** Maximum total column-dispatch steps across all cases in one verifyBuffer call. */
export const MAX_BUFFER_DISPATCH_STEPS = 1_000_000

// ── validation helpers ────────────────────────────────────────────────────────────────────────────

function assertDim(name: string, v: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max)
    throw new Error(`${name} must be an integer in [1, ${max}] (got ${String(v)})`)
  return v
}

function assertInt8(name: string, v: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < INT8_MIN || v > INT8_MAX)
    throw new Error(`${name} must be a signed INT8 integer in [${INT8_MIN}, ${INT8_MAX}] (got ${String(v)})`)
  return v
}

function assertAddr(name: string, v: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v >= max)
    throw new Error(`${name} address ${String(v)} out of range [0, ${max - 1}]`)
  return v
}

// ── weight buffer ─────────────────────────────────────────────────────────────────────────────────

/**
 * Parameterized weight buffer: rows×cols INT8 cells.
 * Tracks which rows have been fully loaded to prevent partial-load reads.
 */
export interface WeightBuffer {
  readonly rows: number
  readonly cols: number
  /** Stored weights: data[row][col]. Undefined cells are uninitialized. */
  data: (number | undefined)[][]
  /** True for each row that has been fully loaded (all cols written). */
  rowLoaded: boolean[]
}

export function createWeightBuffer(rows: number, cols: number): WeightBuffer {
  assertDim('rows', rows, MAX_ARRAY_ROWS)
  assertDim('cols', cols, MAX_ARRAY_COLS)
  return {
    rows, cols,
    data: Array.from({ length: rows }, () => Array(cols).fill(undefined)),
    rowLoaded: Array(rows).fill(false),
  }
}

/**
 * Load one complete row into the weight buffer.
 * Rejects partial rows, out-of-range addresses, and non-INT8 values.
 */
export function loadWeightRow(buf: WeightBuffer, row: number, values: number[]): WeightBuffer {
  assertAddr('row', row, buf.rows)
  if (!Array.isArray(values) || values.length !== buf.cols)
    throw new Error(`loadWeightRow: expected ${buf.cols} values for row ${row}, got ${values.length}`)
  values.forEach((v, j) => assertInt8(`values[${j}]`, v))
  const data = buf.data.map(r => [...r])
  data[row] = [...values]
  const rowLoaded = [...buf.rowLoaded]
  rowLoaded[row] = true
  return { ...buf, data, rowLoaded }
}

/**
 * Load the full weight matrix at once (all rows).
 * Equivalent to calling loadWeightRow for each row.
 */
export function loadWeightMatrix(buf: WeightBuffer, W: number[][]): WeightBuffer {
  if (!Array.isArray(W) || W.length !== buf.rows)
    throw new Error(`loadWeightMatrix: expected ${buf.rows} rows, got ${W.length}`)
  let b = buf
  for (let i = 0; i < buf.rows; i++) b = loadWeightRow(b, i, W[i])
  return b
}

/**
 * Read one column from the weight buffer.
 * Rejects if any row in the column has not been fully loaded.
 */
export function readWeightColumn(buf: WeightBuffer, col: number): number[] {
  assertAddr('col', col, buf.cols)
  for (let i = 0; i < buf.rows; i++) {
    if (!buf.rowLoaded[i])
      throw new Error(`readWeightColumn: row ${i} has not been loaded — partial load detected`)
  }
  return buf.data.map(row => {
    const v = row[col]
    if (v === undefined) throw new Error(`readWeightColumn: cell [${buf.data.indexOf(row)}][${col}] is uninitialized`)
    return v
  })
}

/** Reset the weight buffer: clear all data and mark all rows unloaded. */
export function resetWeightBuffer(buf: WeightBuffer): WeightBuffer {
  return {
    ...buf,
    data: Array.from({ length: buf.rows }, () => Array(buf.cols).fill(undefined)),
    rowLoaded: Array(buf.rows).fill(false),
  }
}

/** Clear one row: mark it unloaded and zero its cells. */
export function clearWeightRow(buf: WeightBuffer, row: number): WeightBuffer {
  assertAddr('row', row, buf.rows)
  const data = buf.data.map(r => [...r])
  data[row] = Array(buf.cols).fill(undefined)
  const rowLoaded = [...buf.rowLoaded]
  rowLoaded[row] = false
  return { ...buf, data, rowLoaded }
}

// ── activation buffer ─────────────────────────────────────────────────────────────────────────────

/**
 * Activation input buffer: a cols-length INT8 vector.
 * Tracks whether it has been fully loaded.
 */
export interface ActivationBuffer {
  readonly cols: number
  data: (number | undefined)[]
  loaded: boolean
}

export function createActivationBuffer(cols: number): ActivationBuffer {
  assertDim('cols', cols, MAX_ARRAY_COLS)
  return { cols, data: Array(cols).fill(undefined), loaded: false }
}

/**
 * Load the full activation vector.
 * Rejects partial vectors, out-of-range values.
 */
export function loadActivationVector(buf: ActivationBuffer, x: number[]): ActivationBuffer {
  if (!Array.isArray(x) || x.length !== buf.cols)
    throw new Error(`loadActivationVector: expected ${buf.cols} values, got ${x.length}`)
  x.forEach((v, i) => assertInt8(`x[${i}]`, v))
  return { ...buf, data: [...x], loaded: true }
}

/**
 * Read one activation scalar from the buffer.
 * Rejects if the buffer has not been fully loaded.
 */
export function readActivation(buf: ActivationBuffer, col: number): number {
  assertAddr('col', col, buf.cols)
  if (!buf.loaded)
    throw new Error(`readActivation: activation buffer has not been loaded — uninitialized data`)
  const v = buf.data[col]
  if (v === undefined) throw new Error(`readActivation: activation[${col}] is uninitialized`)
  return v
}

/** Reset the activation buffer: clear data and mark unloaded. */
export function resetActivationBuffer(buf: ActivationBuffer): ActivationBuffer {
  return { ...buf, data: Array(buf.cols).fill(undefined), loaded: false }
}

// ── buffer step and dispatch ──────────────────────────────────────────────────────────────────────

export interface BufferStepResult {
  /** Array state after this column dispatch. */
  arrayState: ArrayState
  /** Column index dispatched. */
  col: number
  /** Weight column read from the buffer. */
  wCol: number[]
  /** Activation scalar read from the buffer. */
  xj: number
}

/**
 * Dispatch one column from the weight and activation buffers into the MAC array.
 * Reads wCol[col] from weightBuf and x[col] from activationBuf, then calls arrayStep.
 */
export function bufferStep(
  arrayState: ArrayState,
  weightBuf: WeightBuffer,
  activationBuf: ActivationBuffer,
  col: number,
  mode: OverflowMode = 'wrap',
): BufferStepResult {
  if (weightBuf.rows !== arrayState.length)
    throw new Error(`bufferStep: weightBuf.rows ${weightBuf.rows} != arrayState.length ${arrayState.length}`)
  if (weightBuf.cols !== activationBuf.cols)
    throw new Error(`bufferStep: weightBuf.cols ${weightBuf.cols} != activationBuf.cols ${activationBuf.cols}`)
  const wCol = readWeightColumn(weightBuf, col)
  const xj = readActivation(activationBuf, col)
  const newState = arrayStep(arrayState, wCol, xj, mode)
  return { arrayState: newState, col, wCol, xj }
}

/**
 * Full matrix-vector multiply via buffer dispatch.
 * Loads W and x into fresh buffers, then dispatches all cols in order.
 * Returns the final array state and per-step trace.
 */
export function dispatchMvm(
  W: number[][],
  x: number[],
  mode: OverflowMode = 'wrap',
): { finalState: ArrayState; steps: BufferStepResult[] } {
  const rows = W.length
  const cols = x.length
  assertDim('rows', rows, MAX_ARRAY_ROWS)
  assertDim('cols', cols, MAX_ARRAY_COLS)
  if (W.some(r => r.length !== cols))
    throw new Error('dispatchMvm: all rows of W must have length equal to x.length')

  let wBuf = createWeightBuffer(rows, cols)
  wBuf = loadWeightMatrix(wBuf, W)
  let aBuf = createActivationBuffer(cols)
  aBuf = loadActivationVector(aBuf, x)

  let state = zeroArrayState(rows)
  const steps: BufferStepResult[] = []
  for (let j = 0; j < cols; j++) {
    const result = bufferStep(state, wBuf, aBuf, j, mode)
    state = result.arrayState
    steps.push(result)
  }
  return { finalState: state, steps }
}

// ── independent BigInt reference ──────────────────────────────────────────────────────────────────

/**
 * Independent BigInt reference for a full MVM dispatch.
 * Computes y[i] = Σ_j W[i][j] · x[j] exactly in BigInt, then folds to the chosen mode.
 * Does NOT share dispatchMvm's per-step accumulation logic.
 */
export function dispatchMvmBigInt(
  W: number[][],
  x: number[],
  mode: OverflowMode = 'wrap',
): { value: number; overflow: boolean; saturated: boolean }[] {
  const rows = W.length
  const cols = x.length
  return W.map(wRow => {
    let exact = 0n
    for (let j = 0; j < cols; j++)
      exact += BigInt(wRow[j]) * BigInt(x[j])
    const overflows = exact > BigInt(INT32_MAX) || exact < BigInt(INT32_MIN)
    if (mode === 'saturate')
      return { value: bigIntSaturateInt32(exact), overflow: overflows, saturated: overflows }
    return { value: bigIntWrapInt32(exact), overflow: overflows, saturated: false }
  })
}

// ── verification report ───────────────────────────────────────────────────────────────────────────

export interface BufferCaseResult {
  name: string
  rows: number
  cols: number
  mode: OverflowMode
  /** Per-row final accumulator from dispatchMvm. */
  model: { acc: number; overflow: boolean; saturated: boolean }[]
  /** Per-row independent BigInt reference. */
  reference: { value: number; overflow: boolean; saturated: boolean }[]
  allRowsMatch: boolean
  firstMismatchRow: number | null
  /** Per-column dispatch trace. */
  steps: { col: number; wCol: number[]; xj: number; accAfter: number[] }[]
}

export interface BufferReport {
  id: string
  at: string
  modelVersion: string
  mode: OverflowMode
  cases: BufferCaseResult[]
  allMatch: boolean
  fingerprint: string
}

export interface BufferTestCase {
  name: string
  W: number[][]
  x: number[]
}

function newId(): string {
  try { return `macbuf-${crypto.randomUUID()}` } catch { return `macbuf-${Date.now()}` }
}

export function verifyBuffer(
  cases: BufferTestCase[],
  mode: OverflowMode = 'wrap',
  opts: { id?: string; at?: string } = {},
): BufferReport {
  if (typeof mode !== 'string' || !['wrap', 'saturate'].includes(mode))
    throw new Error(`overflow mode must be 'wrap' or 'saturate' (got ${String(mode)})`)
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at)))
    throw new Error(`invalid timestamp "${opts.at}"`)
  if (cases.length === 0)
    throw new Error('verifyBuffer requires at least one test case')

  // Bound total work before allocating.
  let totalSteps = 0
  for (const c of cases) {
    totalSteps += c.W.length * c.x.length
    if (totalSteps > MAX_BUFFER_DISPATCH_STEPS)
      throw new Error(`verifyBuffer: aggregate workload ${totalSteps} steps exceeds MAX_BUFFER_DISPATCH_STEPS (${MAX_BUFFER_DISPATCH_STEPS})`)
  }

  const results: BufferCaseResult[] = cases.map(c => {
    const rows = c.W.length
    const cols = c.x.length
    assertDim('rows', rows, MAX_ARRAY_ROWS)
    assertDim('cols', cols, MAX_ARRAY_COLS)

    const { finalState, steps } = dispatchMvm(c.W, c.x, mode)
    const reference = dispatchMvmBigInt(c.W, c.x, mode)

    const model = finalState.map(r => ({ acc: r.acc, overflow: r.overflow, saturated: r.saturated }))

    let firstMismatchRow: number | null = null
    for (let i = 0; i < rows; i++) {
      if (model[i].acc !== reference[i].value ||
          model[i].overflow !== reference[i].overflow ||
          model[i].saturated !== reference[i].saturated) {
        firstMismatchRow = i
        break
      }
    }

    return {
      name: c.name, rows, cols, mode,
      model, reference,
      allRowsMatch: firstMismatchRow === null,
      firstMismatchRow,
      steps: steps.map(s => ({
        col: s.col, wCol: s.wCol, xj: s.xj,
        accAfter: s.arrayState.map(r => r.acc),
      })),
    }
  })

  const report: BufferReport = {
    id: opts.id?.trim() || newId(),
    at: (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString(),
    modelVersion: BUFFER_MODEL_VERSION,
    mode,
    cases: results,
    allMatch: results.every(r => r.allRowsMatch),
    fingerprint: '',
  }
  report.fingerprint = computeBufferFingerprint(report, cases)
  return report
}

export function computeBufferFingerprint(report: BufferReport, cases: BufferTestCase[]): string {
  return exactHash({
    modelVersion: report.modelVersion,
    mode: report.mode,
    inputs: cases.map(c => ({ name: c.name, rows: c.W.length, cols: c.x.length, W: c.W, x: c.x })),
    cases: report.cases.map(c => ({
      name: c.name, rows: c.rows, cols: c.cols, mode: c.mode,
      model: c.model, reference: c.reference,
      allRowsMatch: c.allRowsMatch, firstMismatchRow: c.firstMismatchRow,
      steps: c.steps,
    })),
    allMatch: report.allMatch,
  })
}

export function reproduceBuffer(
  report: BufferReport,
  cases: BufferTestCase[],
): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []
  if (computeBufferFingerprint(report, cases) !== report.fingerprint)
    reasons.push('the report does not match its own fingerprint — it was altered after recording')
  const fresh = verifyBuffer(cases, report.mode, { at: report.at })
  if (fresh.fingerprint !== report.fingerprint)
    reasons.push('re-running the verification produced a different fingerprint — it does not reproduce')
  return { reproducible: reasons.length === 0, reasons }
}

// ── standard buffer test cases ────────────────────────────────────────────────────────────────────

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

export function standardBufferCases(opts: {
  rows?: number; cols?: number; randomCount?: number; seed?: number
} = {}): BufferTestCase[] {
  const rows = opts.rows ?? 4
  const cols = opts.cols ?? 4
  assertDim('rows', rows, MAX_ARRAY_ROWS)
  assertDim('cols', cols, MAX_ARRAY_COLS)
  const randomCount = opts.randomCount ?? 4
  const rng = mulberry32(opts.seed ?? 0xC0FFEE42)
  const fill2d = (v: number) => Array.from({ length: rows }, () => Array.from({ length: cols }, () => v))
  const cases: BufferTestCase[] = [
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

// ── CP-042/CP-043 interface stubs ─────────────────────────────────────────────────────────────────
// Types only — no implementation. These will be filled in CP-042 (control sequencer) and
// CP-043 (output-valid signaling).

/**
 * CP-042 stub: interface for a control sequencer that tiles matrix-vector multiplies
 * across the weight and activation buffers. Not implemented in CP-041.
 */
export interface ControlSequencerInterface {
  /** Load a weight tile into the weight buffer. */
  loadTile(W: number[][], tileRow: number, tileCol: number): void
  /** Dispatch one full MVM for the loaded tile. */
  dispatchTile(activations: number[]): ArrayState
  /** Report cycle count for the last dispatch. */
  cycleCount(): number
}

/**
 * CP-043 stub: interface for output-valid signaling.
 * outputValid[i] is true when row i's accumulator holds a valid result.
 * Not implemented in CP-041.
 */
export interface OutputValidInterface {
  /** True for each row whose accumulator is valid after the last dispatch. */
  outputValid: boolean[]
  /** Cycle at which each row's output became valid (latency model). */
  validAtCycle: number[]
}
