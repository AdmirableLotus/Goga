/**
 * W-07 CP-037 — Goga-MAC Array v0: a parameterized N×M processing array.
 *
 * The scalar MAC unit (mac.ts / goga_mac.sv) is the atom. This module builds the first
 * compound structure: an N-row × M-column array of MAC units that computes one step of a
 * neural-network matrix-vector multiply:
 *
 *   y[i] = Σ_j  W[i][j] · x[j]   for i = 0..N-1
 *
 * where W is an N×M matrix of signed INT8 weights and x is an M-element vector of signed
 * INT8 activations. Each row i has its own INT32 accumulator with the same wrap/saturate
 * overflow semantics as the scalar MAC. All rows accumulate in parallel (one clock cycle
 * per column in the RTL; one call to arrayStep() in the software model).
 *
 * What this provides:
 *   1. A REFERENCE MODEL (arrayStep, arrayDotProduct) — pure integer arithmetic, no hardware.
 *   2. An INDEPENDENT BigInt reference (arrayDotProductBigInt) — verifies the model without
 *      sharing its overflow logic.
 *   3. A VERIFICATION REPORT (verifyMacArray) — fingerprinted, reproducible, honest about
 *      what was and was not executed.
 *   4. RTL DESIGN ARTIFACTS — goga_mac_array.sv (parameterized SystemVerilog) and a
 *      testbench goga_mac_array_tb.sv. Not simulated here (no toolchain); the blocker is
 *      reported honestly.
 *
 * Constraints (same discipline as the scalar MAC):
 *   - MAX_ARRAY_ROWS × MAX_ARRAY_COLS bounds the array size.
 *   - MAX_ARRAY_VECTORS bounds the number of input vectors per verification run.
 *   - No network, no hardware claimed without a real simulator pass.
 */

import crypto from 'crypto'
import { exactHash } from '../seclab/evidence'
import {
  int8Mul, wrapInt32, bigIntWrapInt32, bigIntSaturateInt32,
  INT8_MIN, INT8_MAX, INT32_MIN, INT32_MAX,
  type OverflowMode,
} from './mac'

export const ARRAY_MODEL_VERSION = '0.1.0'

/** Maximum array dimensions. */
export const MAX_ARRAY_ROWS = 256
export const MAX_ARRAY_COLS = 256
/** Maximum number of input vectors per verifyMacArray call. */
export const MAX_ARRAY_VECTORS = 1_000

// ── validation helpers ────────────────────────────────────────────────────────────────────────────

function assertDim(name: string, v: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max)
    throw new Error(`${name} must be an integer in [1, ${max}] (got ${String(v)})`)
  return v
}

function assertInt8Matrix(name: string, m: number[][]): void {
  for (let i = 0; i < m.length; i++)
    for (let j = 0; j < m[i].length; j++) {
      const v = m[i][j]
      if (typeof v !== 'number' || !Number.isInteger(v) || v < INT8_MIN || v > INT8_MAX)
        throw new Error(`${name}[${i}][${j}] must be a signed INT8 integer in [${INT8_MIN}, ${INT8_MAX}] (got ${String(v)})`)
    }
}

function assertInt8Vector(name: string, v: number[]): void {
  for (let i = 0; i < v.length; i++) {
    const x = v[i]
    if (typeof x !== 'number' || !Number.isInteger(x) || x < INT8_MIN || x > INT8_MAX)
      throw new Error(`${name}[${i}] must be a signed INT8 integer in [${INT8_MIN}, ${INT8_MAX}] (got ${String(x)})`)
  }
}

// ── reference model ───────────────────────────────────────────────────────────────────────────────

/** The state of one row's accumulator. */
export interface RowState { acc: number; overflow: boolean; saturated: boolean }

/** The state of the full N-row array. */
export type ArrayState = RowState[]

/** Create a zeroed array state for N rows. */
export function zeroArrayState(rows: number): ArrayState {
  assertDim('rows', rows, MAX_ARRAY_ROWS)
  return Array.from({ length: rows }, () => ({ acc: 0, overflow: false, saturated: false }))
}

/**
 * One array step: accumulate W[:,j] · x[j] into each row's accumulator.
 * This is one column of the matrix-vector multiply — the operation the RTL performs in one
 * clock cycle when en=1 and col_idx=j.
 *
 * @param state  Current per-row accumulator state (length = rows).
 * @param wCol   Column j of the weight matrix: W[0][j]..W[rows-1][j] (length = rows).
 * @param xj     Activation x[j] — the same scalar broadcast to all rows.
 * @param mode   Overflow mode ('wrap' or 'saturate').
 */
export function arrayStep(
  state: ArrayState,
  wCol: number[],
  xj: number,
  mode: OverflowMode = 'wrap',
): ArrayState {
  if (!Array.isArray(wCol) || wCol.length !== state.length)
    throw new Error(`wCol length ${wCol.length} must equal state length ${state.length}`)
  assertInt8Vector('wCol', wCol)
  if (typeof xj !== 'number' || !Number.isInteger(xj) || xj < INT8_MIN || xj > INT8_MAX)
    throw new Error(`xj must be a signed INT8 integer (got ${String(xj)})`)
  return state.map((row, i) => {
    const prod = int8Mul(wCol[i], xj)
    const exact = row.acc + prod
    if (exact >= INT32_MIN && exact <= INT32_MAX)
      return { acc: exact, overflow: row.overflow, saturated: row.saturated }
    if (mode === 'saturate') {
      const clamped = exact > INT32_MAX ? INT32_MAX : INT32_MIN
      return { acc: clamped, overflow: true, saturated: true }
    }
    return { acc: wrapInt32(exact), overflow: true, saturated: row.saturated }
  })
}

/**
 * Full matrix-vector dot product: y[i] = Σ_j W[i][j] · x[j] for i = 0..rows-1.
 * Iterates over all M columns, calling arrayStep for each.
 *
 * @param W     N×M weight matrix (N rows, M cols), all INT8.
 * @param x     M-element activation vector, all INT8.
 * @param mode  Overflow mode.
 */
export function arrayDotProduct(
  W: number[][],
  x: number[],
  mode: OverflowMode = 'wrap',
): ArrayState {
  if (typeof mode !== 'string' || !['wrap', 'saturate'].includes(mode))
    throw new Error(`overflow mode must be 'wrap' or 'saturate' (got ${String(mode)})`)
  const rows = W.length
  const cols = x.length
  assertDim('rows', rows, MAX_ARRAY_ROWS)
  assertDim('cols', cols, MAX_ARRAY_COLS)
  if (W.some(row => row.length !== cols))
    throw new Error(`all rows of W must have length ${cols} (cols = x.length)`)
  assertInt8Matrix('W', W)
  assertInt8Vector('x', x)
  let state = zeroArrayState(rows)
  for (let j = 0; j < cols; j++) {
    const wCol = W.map(row => row[j])
    state = arrayStep(state, wCol, x[j], mode)
  }
  return state
}

// ── independent BigInt reference ──────────────────────────────────────────────────────────────────

/**
 * INDEPENDENT reference: compute y[i] = Σ_j W[i][j] · x[j] exactly in BigInt (no overflow),
 * then fold to the chosen mode. This does NOT share the model's per-step accumulation logic,
 * so agreement between this and arrayDotProduct validates the design.
 */
export function arrayDotProductBigInt(
  W: number[][],
  x: number[],
  mode: OverflowMode = 'wrap',
): { value: number; overflow: boolean; saturated: boolean }[] {
  const rows = W.length
  const cols = x.length
  assertDim('rows', rows, MAX_ARRAY_ROWS)
  assertDim('cols', cols, MAX_ARRAY_COLS)
  assertInt8Matrix('W', W)
  assertInt8Vector('x', x)
  return W.map(wRow => {
    let exact = 0n
    for (let j = 0; j < cols; j++)
      exact += BigInt(wRow[j]) * BigInt(x[j])
    const overflows = exact > BigInt(INT32_MAX) || exact < BigInt(INT32_MIN)
    if (mode === 'saturate') {
      return { value: bigIntSaturateInt32(exact), overflow: overflows, saturated: overflows }
    }
    return { value: bigIntWrapInt32(exact), overflow: overflows, saturated: false }
  })
}

// ── deterministic test vectors ────────────────────────────────────────────────────────────────────

/** A deterministic PRNG (mulberry32). */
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

function randMatrix(rows: number, cols: number, rng: () => number): number[][] {
  return Array.from({ length: rows }, () => Array.from({ length: cols }, () => randInt8(rng)))
}

function randVector(cols: number, rng: () => number): number[] {
  return Array.from({ length: cols }, () => randInt8(rng))
}

export interface ArrayTestCase {
  name: string
  W: number[][]
  x: number[]
}

/**
 * Standard test cases for an N×M array:
 *   - all-max weights, all-max activations (positive overflow push)
 *   - all-min weights, all-min activations (positive overflow push, -128×-128=16384)
 *   - all-max weights, all-min activations (negative accumulation)
 *   - identity-like: W=I (diagonal 1s), x=all-max → y[i]=127 for i<min(N,M)
 *   - zero activations → y=0 regardless of weights
 *   - deterministic random cases
 */
export function standardArrayCases(opts: {
  rows?: number; cols?: number; randomCount?: number; seed?: number
} = {}): ArrayTestCase[] {
  const rows = opts.rows ?? 4
  const cols = opts.cols ?? 4
  assertDim('rows', rows, MAX_ARRAY_ROWS)
  assertDim('cols', cols, MAX_ARRAY_COLS)
  // CP-039 P2-B: bound total cases before generating them.
  const fixedCount = 6  // all+max, all-min, all+max·-min, zero-act, zero-wt, identity
  const randomCount = opts.randomCount ?? 4
  if (fixedCount + randomCount > MAX_ARRAY_VECTORS)
    throw new Error(`standardArrayCases: total cases ${fixedCount + randomCount} would exceed MAX_ARRAY_VECTORS (${MAX_ARRAY_VECTORS})`)
  const rng = mulberry32(opts.seed ?? 0xDEADBEEF)
  const fill2d = (v: number) => Array.from({ length: rows }, () => Array.from({ length: cols }, () => v))
  const cases: ArrayTestCase[] = [
    { name: 'all +max·+max', W: fill2d(INT8_MAX), x: Array(cols).fill(INT8_MAX) },
    { name: 'all -min·-min', W: fill2d(INT8_MIN), x: Array(cols).fill(INT8_MIN) },
    { name: 'all +max·-min', W: fill2d(INT8_MAX), x: Array(cols).fill(INT8_MIN) },
    { name: 'zero activations', W: fill2d(INT8_MAX), x: Array(cols).fill(0) },
    { name: 'zero weights', W: fill2d(0), x: Array(cols).fill(INT8_MAX) },
  ]
  // Identity-like: W[i][j] = (i===j ? 1 : 0), x = all INT8_MAX → y[i] = INT8_MAX for i < min(N,M).
  const identity: number[][] = Array.from({ length: rows }, (_, i) =>
    Array.from({ length: cols }, (_, j) => (i === j ? 1 : 0))
  )
  cases.push({ name: 'identity weights', W: identity, x: Array(cols).fill(INT8_MAX) })
  for (let i = 0; i < (opts.randomCount ?? 4); i++)
    cases.push({ name: `random#${i}`, W: randMatrix(rows, cols, rng), x: randVector(cols, rng) })
  return cases
}

// ── verification report ───────────────────────────────────────────────────────────────────────────

export interface ArrayRowStep {
  col: number
  wij: number
  xj: number
  /** Model accumulator after this step (from production arrayStep). */
  modelAcc: number
  /** Model overflow flag after this step (from production arrayStep). */
  overflow: boolean
  /** Model saturated flag after this step (from production arrayStep). */
  saturated: boolean
  /** Independent BigInt reference accumulator after this step (per-step fold). */
  refAcc: number
  match: boolean
}

export interface ArrayCaseResult {
  name: string
  rows: number
  cols: number
  mode: OverflowMode
  /** Per-row model output. */
  model: { acc: number; overflow: boolean; saturated: boolean }[]
  /** Per-row independent BigInt reference output. */
  reference: { value: number; overflow: boolean; saturated: boolean }[]
  /** True when every row's acc/overflow/saturated matches the reference. */
  allRowsMatch: boolean
  /** Index of the first mismatching row, or null. */
  firstMismatchRow: number | null
  /** CP-039 P2-A: per-row cycle-by-cycle step evidence. rowSteps[i][j] is the state after
   *  accumulating column j into row i. Enables detection of intermediate mismatches. */
  rowSteps: ArrayRowStep[][]
}

export interface MacArrayReport {
  id: string
  at: string
  modelVersion: string
  mode: OverflowMode
  /** True when this mode is directly implemented in the RTL (wrap only). */
  rtlSupported: boolean
  cases: ArrayCaseResult[]
  allMatch: boolean
  fingerprint: string
}

function newId(given?: string): string {
  if (given && given.trim()) return given.trim()
  try { return `macarray-${crypto.randomUUID()}` } catch { return `macarray-${Date.now()}` }
}

/** Run the array verification and produce a fingerprinted, reproducible report. */
export function verifyMacArray(
  cases: ArrayTestCase[],
  mode: OverflowMode = 'wrap',
  opts: { id?: string; at?: string } = {},
): MacArrayReport {
  if (typeof mode !== 'string' || !['wrap', 'saturate'].includes(mode))
    throw new Error(`overflow mode must be 'wrap' or 'saturate' (got ${String(mode)})`)
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at)))
    throw new Error(`invalid timestamp "${opts.at}"`)
  if (cases.length === 0)
    throw new Error('verifyMacArray requires at least one test case (empty suite rejected)')
  if (cases.length > MAX_ARRAY_VECTORS)
    throw new Error(`too many test cases (${cases.length} > MAX_ARRAY_VECTORS ${MAX_ARRAY_VECTORS})`)
  // CP-040 P3-B: bound total work (rows × cols × cases) before allocating row traces.
  const MAX_TOTAL_STEPS = 1_000_000
  let totalSteps = 0
  for (const c of cases) {
    const r = c.W.length, cl = c.x.length
    totalSteps += r * cl
    if (totalSteps > MAX_TOTAL_STEPS)
      throw new Error(`verifyMacArray: aggregate workload ${totalSteps} steps exceeds bound (${MAX_TOTAL_STEPS})`)
  }
  const results: ArrayCaseResult[] = cases.map(c => {
    const rows = c.W.length
    const cols = c.x.length
    assertDim('rows', rows, MAX_ARRAY_ROWS)
    assertDim('cols', cols, MAX_ARRAY_COLS)
    const model = arrayDotProduct(c.W, c.x, mode)
    const reference = arrayDotProductBigInt(c.W, c.x, mode)
    // CP-040 P3-A: build per-row cycle-by-cycle step evidence using the PRODUCTION arrayStep.
    // Each row is stepped independently through all columns so a bug in arrayStep is caught here.
    const rowSteps: ArrayRowStep[][] = Array.from({ length: rows }, (_, i) => {
      let rowState = zeroArrayState(1)  // single-row state for row i
      let refAcc = 0n
      return Array.from({ length: cols }, (_, j) => {
        const wij = c.W[i][j]
        const xj = c.x[j]
        // Drive production arrayStep for this single row.
        rowState = arrayStep(rowState, [wij], xj, mode)
        // Independent BigInt reference: per-step fold (not exact running sum).
        refAcc += BigInt(wij) * BigInt(xj)
        const refFolded = mode === 'saturate'
          ? bigIntSaturateInt32(refAcc)
          : bigIntWrapInt32(refAcc)
        return {
          col: j, wij, xj,
          modelAcc: rowState[0].acc,
          overflow: rowState[0].overflow,
          saturated: rowState[0].saturated,
          refAcc: refFolded,
          match: rowState[0].acc === refFolded,
        }
      })
    })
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
      model: model.map(r => ({ acc: r.acc, overflow: r.overflow, saturated: r.saturated })),
      reference,
      allRowsMatch: firstMismatchRow === null,
      firstMismatchRow,
      rowSteps,
    }
  })
  const report: MacArrayReport = {
    id: newId(opts.id),
    at: (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString(),
    modelVersion: ARRAY_MODEL_VERSION,
    mode,
    rtlSupported: mode === 'wrap',
    cases: results,
    allMatch: results.every(r => r.allRowsMatch),
    fingerprint: '',
  }
  report.fingerprint = computeArrayFingerprint(report, cases)
  return report
}

/** Fingerprint binding: mode, modelVersion, input matrices/vectors, per-case per-row results
 *  including cycle-by-cycle step evidence (CP-039 P2-A). */
export function computeArrayFingerprint(report: MacArrayReport, cases: ArrayTestCase[]): string {
  return exactHash({
    modelVersion: report.modelVersion,
    mode: report.mode,
    rtlSupported: report.rtlSupported,
    inputs: cases.map(c => ({ name: c.name, rows: c.W.length, cols: c.x.length, W: c.W, x: c.x })),
    cases: report.cases.map(c => ({
      name: c.name, rows: c.rows, cols: c.cols, mode: c.mode,
      model: c.model, reference: c.reference,
      allRowsMatch: c.allRowsMatch, firstMismatchRow: c.firstMismatchRow,
      rowSteps: c.rowSteps,
    })),
    allMatch: report.allMatch,
  })
}

/** Re-run and confirm the report reproduces. */
export function reproduceMacArray(
  report: MacArrayReport,
  cases: ArrayTestCase[],
): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []
  if (computeArrayFingerprint(report, cases) !== report.fingerprint)
    reasons.push('the report does not match its own fingerprint — it was altered after recording')
  const fresh = verifyMacArray(cases, report.mode, { at: report.at })
  if (fresh.fingerprint !== report.fingerprint)
    reasons.push('re-running the verification produced a different fingerprint — it does not reproduce')
  return { reproducible: reasons.length === 0, reasons }
}
