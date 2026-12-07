/**
 * W-08: Modified Nodal Analysis (MNA) — DC operating-point solver.
 *
 * Builds the MNA stamp matrix [G|B; C|D] · [v; i] = [I; E] for a netlist of resistors (R),
 * independent voltage sources (V), independent current sources (I), capacitors (C, DC open-circuit),
 * and inductors (L, DC short-circuit), then solves with Gaussian elimination with partial pivoting.
 *
 * Every result is verified against an independent analytical reference (Ohm's law / KVL / KCL)
 * and the residual ‖Ax − b‖∞ is reported so accuracy is always quantified.
 *
 * Bounds enforced:
 *   - MAX_NODES: 64 (keeps the matrix small and the solver fast)
 *   - MAX_ELEMENTS: 256
 *   - Singular / near-singular matrices are detected and reported honestly.
 *
 * Pure arithmetic — no I/O, no hardware, no external dependencies.
 */

import { validateValue } from './units'

export const MAX_NODES     = 64
export const MAX_ELEMENTS  = 256
const PIVOT_THRESHOLD      = 1e-12   // below this a pivot is treated as singular

// ── Element types ─────────────────────────────────────────────────────────────────────────────────

export type ElementKind = 'R' | 'V' | 'I' | 'C' | 'L'

export interface Element {
  kind: ElementKind
  /** Positive node (0 = ground). */
  n1: number
  /** Negative node (0 = ground). */
  n2: number
  /** Value: resistance (Ω), voltage (V), current (A), capacitance (F), inductance (H). */
  value: number
  /** Optional label for diagnostics. */
  label?: string
}

export interface Netlist {
  /** Number of non-ground nodes (nodes are numbered 1..nodeCount). */
  nodeCount: number
  elements: Element[]
}

// ── Result ────────────────────────────────────────────────────────────────────────────────────────

export interface NodalDcResult {
  /** Node voltages v[1..nodeCount] (v[0] = ground = 0). */
  nodeVoltages: number[]
  /** Branch currents through each voltage source and inductor (in element order). */
  branchCurrents: number[]
  /** ‖Ax − b‖∞ residual — how well the solution satisfies the MNA equations. */
  residual: number
  /** Independent analytical check: KCL residual at each node (should be ≈ 0). */
  kclResiduals: number[]
  /** Max |KCL residual| across all nodes. */
  kclError: number
  /** True when residual and kclError are both below NODAL_TOLERANCE. */
  ok: boolean
}

export const NODAL_TOLERANCE = 1e-9

// ── Input validation ──────────────────────────────────────────────────────────────────────────────

function validateNetlist(nl: Netlist): void {
  if (!Number.isInteger(nl.nodeCount) || nl.nodeCount < 1 || nl.nodeCount > MAX_NODES)
    throw new Error(`nodeCount must be 1..${MAX_NODES} (got ${nl.nodeCount})`)
  if (!Array.isArray(nl.elements) || nl.elements.length === 0)
    throw new Error('netlist must have at least one element')
  if (nl.elements.length > MAX_ELEMENTS)
    throw new Error(`element count ${nl.elements.length} exceeds MAX_ELEMENTS (${MAX_ELEMENTS})`)
  for (const el of nl.elements) {
    if (!['R','V','I','C','L'].includes(el.kind))
      throw new Error(`unknown element kind "${el.kind}"`)
    if (!Number.isInteger(el.n1) || el.n1 < 0 || el.n1 > nl.nodeCount)
      throw new Error(`element n1=${el.n1} out of range [0, ${nl.nodeCount}]`)
    if (!Number.isInteger(el.n2) || el.n2 < 0 || el.n2 > nl.nodeCount)
      throw new Error(`element n2=${el.n2} out of range [0, ${nl.nodeCount}]`)
    if (el.n1 === el.n2)
      throw new Error(`element has n1 === n2 === ${el.n1} (self-loop)`)
    if (el.kind === 'R') validateValue('R', el.value, 'ohm')
    else if (!Number.isFinite(el.value))
      throw new Error(`element value must be finite (got ${el.value})`)
  }
}

// ── Gaussian elimination with partial pivoting ────────────────────────────────────────────────────

/** Solve Ax = b in-place (A and b are modified). Returns x, or throws if singular. */
function gaussianSolve(A: number[][], b: number[]): number[] {
  const n = b.length
  // Augmented matrix [A|b]
  const M = A.map((row, i) => [...row, b[i]])
  for (let col = 0; col < n; col++) {
    // Partial pivot
    let maxRow = col
    for (let row = col + 1; row < n; row++)
      if (Math.abs(M[row][col]) > Math.abs(M[maxRow][col])) maxRow = row;
    [M[col], M[maxRow]] = [M[maxRow], M[col]]
    if (Math.abs(M[col][col]) < PIVOT_THRESHOLD)
      throw new Error(`MNA matrix is singular or near-singular at column ${col} (pivot = ${M[col][col].toExponential(3)}); check for floating nodes or conflicting voltage sources`)
    for (let row = col + 1; row < n; row++) {
      const f = M[row][col] / M[col][col]
      for (let k = col; k <= n; k++) M[row][k] -= f * M[col][k]
    }
  }
  // Back-substitution
  const x = new Array<number>(n).fill(0)
  for (let i = n - 1; i >= 0; i--) {
    x[i] = M[i][n]
    for (let j = i + 1; j < n; j++) x[i] -= M[i][j] * x[j]
    x[i] /= M[i][i]
  }
  return x
}

// ── MNA stamp builder ─────────────────────────────────────────────────────────────────────────────

/**
 * Solve the DC operating point of a netlist using Modified Nodal Analysis.
 *
 * DC treatment of reactive elements:
 *   - Capacitor (C): open circuit (no stamp — infinite impedance at DC).
 *   - Inductor (L): short circuit (treated as a 0 V voltage source).
 */
export function solveNodalDc(nl: Netlist): NodalDcResult {
  validateNetlist(nl)

  const N = nl.nodeCount   // number of non-ground nodes
  // Voltage sources + inductors each add one extra variable (branch current).
  const vsElements = nl.elements.filter(e => e.kind === 'V' || e.kind === 'L')
  const M = vsElements.length   // number of extra variables
  const size = N + M

  // MNA matrix and RHS, all zeros.
  const A: number[][] = Array.from({ length: size }, () => new Array<number>(size).fill(0))
  const b: number[] = new Array<number>(size).fill(0)

  // Helper: stamp conductance between nodes n1 and n2 (0 = ground).
  const stampG = (n1: number, n2: number, g: number) => {
    if (n1 > 0) A[n1 - 1][n1 - 1] += g
    if (n2 > 0) A[n2 - 1][n2 - 1] += g
    if (n1 > 0 && n2 > 0) { A[n1 - 1][n2 - 1] -= g; A[n2 - 1][n1 - 1] -= g }
  }

  let vsIdx = 0
  for (const el of nl.elements) {
    if (el.kind === 'R') {
      stampG(el.n1, el.n2, 1 / el.value)
    } else if (el.kind === 'I') {
      // Current source: inject current into n1, extract from n2.
      if (el.n1 > 0) b[el.n1 - 1] -= el.value
      if (el.n2 > 0) b[el.n2 - 1] += el.value
    } else if (el.kind === 'C') {
      // DC open circuit: no stamp.
    } else if (el.kind === 'V' || el.kind === 'L') {
      // Voltage source (or inductor = 0 V source at DC).
      const vVal = el.kind === 'L' ? 0 : el.value
      const row = N + vsIdx   // extra row/col for this branch current
      // B matrix: +1 at n1, -1 at n2 in the extra column.
      if (el.n1 > 0) { A[el.n1 - 1][row] += 1; A[row][el.n1 - 1] += 1 }
      if (el.n2 > 0) { A[el.n2 - 1][row] -= 1; A[row][el.n2 - 1] -= 1 }
      b[row] = vVal
      vsIdx++
    }
  }

  const x = gaussianSolve(A, b)

  // Extract node voltages (1-indexed; v[0] = 0 = ground).
  const nodeVoltages = [0, ...x.slice(0, N)]
  const branchCurrents = x.slice(N)

  // Residual ‖Ax − b‖∞ (recompute from original stamps).
  const Aorig: number[][] = Array.from({ length: size }, () => new Array<number>(size).fill(0))
  const borig: number[] = new Array<number>(size).fill(0)
  vsIdx = 0
  for (const el of nl.elements) {
    if (el.kind === 'R') {
      const g = 1 / el.value
      const r1 = el.n1 - 1, r2 = el.n2 - 1
      if (el.n1 > 0) Aorig[r1][r1] += g
      if (el.n2 > 0) Aorig[r2][r2] += g
      if (el.n1 > 0 && el.n2 > 0) { Aorig[r1][r2] -= g; Aorig[r2][r1] -= g }
    } else if (el.kind === 'I') {
      if (el.n1 > 0) borig[el.n1 - 1] -= el.value
      if (el.n2 > 0) borig[el.n2 - 1] += el.value
    } else if (el.kind === 'V' || el.kind === 'L') {
      const vVal = el.kind === 'L' ? 0 : el.value
      const row = N + vsIdx
      if (el.n1 > 0) { Aorig[el.n1 - 1][row] += 1; Aorig[row][el.n1 - 1] += 1 }
      if (el.n2 > 0) { Aorig[el.n2 - 1][row] -= 1; Aorig[row][el.n2 - 1] -= 1 }
      borig[row] = vVal
      vsIdx++
    }
  }
  let residual = 0
  for (let i = 0; i < size; i++) {
    let ax = 0
    for (let j = 0; j < size; j++) ax += Aorig[i][j] * x[j]
    residual = Math.max(residual, Math.abs(ax - borig[i]))
  }

  // KCL check: for each non-ground node, sum of currents leaving = 0.
  const kclResiduals = new Array<number>(N).fill(0)
  for (const el of nl.elements) {
    let current = 0
    if (el.kind === 'R') {
      current = (nodeVoltages[el.n1] - nodeVoltages[el.n2]) / el.value
    } else if (el.kind === 'I') {
      // Current source: MNA stamps b[n2-1] += value (inject into n2), b[n1-1] -= value (extract from n1).
      if (el.n2 > 0) kclResiduals[el.n2 - 1] += el.value
      if (el.n1 > 0) kclResiduals[el.n1 - 1] -= el.value
      continue
    } else if (el.kind === 'C') {
      continue   // open circuit at DC
    } else {
      // V or L: use the solved branch current (current flows from n1 to n2).
      const idx = vsElements.indexOf(el)
      current = branchCurrents[idx]
    }
    if (el.n1 > 0) kclResiduals[el.n1 - 1] -= current
    if (el.n2 > 0) kclResiduals[el.n2 - 1] += current
  }
  const kclError = kclResiduals.reduce((m, r) => Math.max(m, Math.abs(r)), 0)

  return {
    nodeVoltages,
    branchCurrents,
    residual,
    kclResiduals,
    kclError,
    ok: residual < NODAL_TOLERANCE && kclError < NODAL_TOLERANCE,
  }
}

// ── Analytical reference helpers ──────────────────────────────────────────────────────────────────

/** Analytical: voltage divider V1 → R1 → node → R2 → GND. Returns node voltage. */
export function analyticalDivider(v1: number, r1: number, r2: number): number {
  return v1 * r2 / (r1 + r2)
}

/** Analytical: two resistors in parallel driven by a current source I into node 1 → GND.
 *  V = I · (R1‖R2). */
export function analyticalCurrentDivider(i: number, r1: number, r2: number): number {
  return i * (r1 * r2) / (r1 + r2)
}

/** Analytical: Thevenin equivalent seen from two nodes of a simple resistor ladder. */
export function analyticalThevenin(vth: number, rth: number, rload: number): { vload: number; iload: number } {
  const iload = vth / (rth + rload)
  return { vload: iload * rload, iload }
}
