/**
 * W-08: Modified Nodal Analysis (MNA) — DC operating-point solver.
 *
 * CP-024 P1 corrections:
 *   D1 — Scale-aware pivot: relative threshold (|pivot|/max_row < 1e-10) replaces the old
 *        absolute 1e-12, so a 10 TΩ resistor (G=1e-13) is not falsely flagged as singular.
 *   D2 — units.ts ohm max raised to 1e15 (see units.ts); nodal.ts itself is unchanged for D2.
 *   D3 — KVL verification: kvlResiduals and kvlError added to NodalDcResult.
 *   D4 — Power-balance verification: powerDelivered, powerDissipated, powerError added.
 *   D6 — ok uses <= NODAL_TOLERANCE (consistent with SimulationReport.ok).
 *
 * Builds the MNA stamp matrix [G|B; C|D] · [v; i] = [I; E] for R, V, I, C (DC open), L (DC short),
 * solves with Gaussian elimination with partial pivoting, then verifies via:
 *   - ‖Ax − b‖∞ residual
 *   - KCL residual at each node
 *   - KVL residual around each voltage-source loop   (D3)
 *   - Power balance: P_delivered = P_dissipated      (D4)
 *
 * Bounds: MAX_NODES=64, MAX_ELEMENTS=256.
 * Pure arithmetic — no I/O, no hardware, no external dependencies.
 */

import { validateValue } from './units'

export const MAX_NODES    = 64
export const MAX_ELEMENTS = 256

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
  /** KCL residual at each non-ground node (should be ≈ 0). */
  kclResiduals: number[]
  /** Max |KCL residual| across all nodes. */
  kclError: number
  /** KVL residual for each voltage-source loop (V_source − ΔV_across_source ≈ 0). */
  kvlResiduals: number[]   // D3
  /** Max |KVL residual|. */
  kvlError: number         // D3
  /** Total power delivered by all independent sources (W). */
  powerDelivered: number   // D4
  /** Total power dissipated by all resistors (W). */
  powerDissipated: number  // D4
  /** |powerDelivered − powerDissipated| — conservation of energy check. */
  powerError: number       // D4
  /** The single normalised acceptance error: max over {residual, KCL, KVL, power} of
   *  err / (NODAL_ABSTOL + NODAL_RELTOL · scale). ≤ 1 means every check passed its abs+rel tolerance.
   *  The lab module uses THIS SAME metric, so solver.ok and lab acceptance always agree (CP-025 P1). */
  acceptanceError: number
  /** True when acceptanceError ≤ 1 — i.e. residual, KCL, KVL and power all within abs+rel tolerance. */
  ok: boolean
}

/** Legacy absolute tolerance (kept for callers); acceptance now uses abs+rel below. */
export const NODAL_TOLERANCE = 1e-9
/** Absolute and relative tolerances for acceptance — large circuits need a relative component (CP-025 P1). */
export const NODAL_ABSTOL = 1e-9
export const NODAL_RELTOL = 1e-6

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
    else if (el.kind === 'C') {
      if (!Number.isFinite(el.value) || el.value <= 0) throw new Error(`C value must be positive finite (got ${el.value})`)
    } else if (el.kind === 'L') {
      if (!Number.isFinite(el.value) || el.value <= 0) throw new Error(`L value must be positive finite (got ${el.value})`)
    } else if (!Number.isFinite(el.value))
      throw new Error(`element value must be finite (got ${el.value})`)
  }
}

// ── Gaussian elimination with partial pivoting (scale-aware, D1) ──────────────────────────────────

/**
 * Solve Ax = b. Returns x, or throws if the matrix is singular.
 * D1: uses a RELATIVE pivot threshold — |pivot| / max(|row|) < 1e-10 — so circuits with
 * very small conductances (e.g. TΩ resistors) are not falsely flagged as singular.
 */
function gaussianSolve(A: number[][], b: number[]): number[] {
  const n = b.length
  const M = A.map((row, i) => [...row, b[i]])
  for (let col = 0; col < n; col++) {
    // Partial pivot: find the row with the largest absolute value in this column.
    let maxRow = col
    for (let row = col + 1; row < n; row++)
      if (Math.abs(M[row][col]) > Math.abs(M[maxRow][col])) maxRow = row;
    [M[col], M[maxRow]] = [M[maxRow], M[col]]

    // D1: relative singularity check — compare pivot to the largest entry in its row.
    const pivot = M[col][col]
    const rowMax = M[col].slice(0, n).reduce((m, v) => Math.max(m, Math.abs(v)), 0)
    const relPivot = rowMax > 0 ? Math.abs(pivot) / rowMax : Math.abs(pivot)
    if (relPivot < 1e-10)
      throw new Error(
        `MNA matrix is singular or near-singular at column ${col} ` +
        `(pivot=${pivot.toExponential(3)}, row_max=${rowMax.toExponential(3)}); ` +
        `check for floating nodes or conflicting voltage sources`
      )

    for (let row = col + 1; row < n; row++) {
      const f = M[row][col] / pivot
      for (let k = col; k <= n; k++) M[row][k] -= f * M[col][k]
    }
  }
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
 * DC treatment: C = open circuit (no stamp); L = short circuit (0 V voltage source).
 */
export function solveNodalDc(nl: Netlist): NodalDcResult {
  validateNetlist(nl)

  const N = nl.nodeCount
  const vsElements = nl.elements.filter(e => e.kind === 'V' || e.kind === 'L')
  const M = vsElements.length
  const size = N + M

  const A: number[][] = Array.from({ length: size }, () => new Array<number>(size).fill(0))
  const b: number[] = new Array<number>(size).fill(0)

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
      if (el.n1 > 0) b[el.n1 - 1] -= el.value
      if (el.n2 > 0) b[el.n2 - 1] += el.value
    } else if (el.kind === 'C') {
      // DC open circuit: no stamp.
    } else if (el.kind === 'V' || el.kind === 'L') {
      const vVal = el.kind === 'L' ? 0 : el.value
      const row = N + vsIdx
      if (el.n1 > 0) { A[el.n1 - 1][row] += 1; A[row][el.n1 - 1] += 1 }
      if (el.n2 > 0) { A[el.n2 - 1][row] -= 1; A[row][el.n2 - 1] -= 1 }
      b[row] = vVal
      vsIdx++
    }
  }

  const x = gaussianSolve(A, b)

  const nodeVoltages = [0, ...x.slice(0, N)]
  const branchCurrents = x.slice(N)

  // ── Residual ‖Ax − b‖∞ ──────────────────────────────────────────────────────────────────────
  let residual = 0, residScale = 0
  for (let i = 0; i < size; i++) {
    let ax = 0, rowScale = Math.abs(b[i])
    for (let j = 0; j < size; j++) { const term = A[i][j] * x[j]; ax += term; rowScale = Math.max(rowScale, Math.abs(term)) }
    residual = Math.max(residual, Math.abs(ax - b[i]))
    residScale = Math.max(residScale, rowScale)
  }

  // ── KCL check ────────────────────────────────────────────────────────────────────────────────
  const kclResiduals = new Array<number>(N).fill(0)
  for (const el of nl.elements) {
    if (el.kind === 'I') {
      if (el.n2 > 0) kclResiduals[el.n2 - 1] += el.value
      if (el.n1 > 0) kclResiduals[el.n1 - 1] -= el.value
      continue
    }
    if (el.kind === 'C') continue
    let current: number
    if (el.kind === 'R') {
      current = (nodeVoltages[el.n1] - nodeVoltages[el.n2]) / el.value
    } else {
      current = branchCurrents[vsElements.indexOf(el)]
    }
    if (el.n1 > 0) kclResiduals[el.n1 - 1] -= current
    if (el.n2 > 0) kclResiduals[el.n2 - 1] += current
  }
  const kclError = kclResiduals.reduce((m, r) => Math.max(m, Math.abs(r)), 0)

  // ── KVL check (D3): for each V/L source, V_source − (V_n1 − V_n2) ≈ 0 ─────────────────────
  const kvlResiduals: number[] = []
  for (let i = 0; i < vsElements.length; i++) {
    const el = vsElements[i]
    const vVal = el.kind === 'L' ? 0 : el.value
    const vDrop = nodeVoltages[el.n1] - nodeVoltages[el.n2]
    kvlResiduals.push(vVal - vDrop)
  }
  const kvlError = kvlResiduals.reduce((m, r) => Math.max(m, Math.abs(r)), 0)

  // ── Power balance (D4) ────────────────────────────────────────────────────────────────────────
  // Power delivered by independent sources (V and I).
  let powerDelivered = 0
  for (let i = 0; i < vsElements.length; i++) {
    const el = vsElements[i]
    if (el.kind === 'V') {
      // P = V × I_branch (current flows from n1 to n2 through the source; sign convention).
      powerDelivered += el.value * (-branchCurrents[i])
    }
  }
  for (const el of nl.elements) {
    if (el.kind === 'I') {
      // P = V_node × I (current source delivers power = V_n2 × I, since current enters n2).
      const vNode = nodeVoltages[el.n2] - nodeVoltages[el.n1]
      powerDelivered += el.value * vNode
    }
  }
  // Power dissipated by resistors: P = (V_n1 − V_n2)² / R.
  let powerDissipated = 0
  for (const el of nl.elements) {
    if (el.kind === 'R') {
      const vDrop = nodeVoltages[el.n1] - nodeVoltages[el.n2]
      powerDissipated += (vDrop * vDrop) / el.value
    }
  }
  const powerError = Math.abs(powerDelivered - powerDissipated)

  // ── Single normalised acceptance error (abs + rel), shared with the lab (CP-025 P1 defects 6, 7) ──
  // Each check is normalised by (ABSTOL + RELTOL·scale); the worst normalised value is the acceptance
  // error, and ok ⇔ acceptanceError ≤ 1. The lab's nodal module returns this exact value against a
  // tolerance of 1, so the DC solver and the laboratory can never disagree.
  const kclScale = branchCurrents.reduce((m, i) => Math.max(m, Math.abs(i)), 0)
  const kvlScale = vsElements.reduce((m, el) => Math.max(m, Math.abs(el.kind === 'L' ? 0 : el.value)), 0)
  const powerScale = Math.max(Math.abs(powerDelivered), Math.abs(powerDissipated))
  const norm = (err: number, scale: number) => err / (NODAL_ABSTOL + NODAL_RELTOL * scale)
  const acceptanceError = Math.max(
    norm(residual, residScale),
    norm(kclError, kclScale),
    norm(kvlError, kvlScale),
    norm(powerError, powerScale),
  )

  return {
    nodeVoltages,
    branchCurrents,
    residual,
    kclResiduals,
    kclError,
    kvlResiduals,   // D3
    kvlError,       // D3
    powerDelivered, // D4
    powerDissipated,// D4
    powerError,     // D4
    acceptanceError,
    ok: acceptanceError <= 1,
  }
}

// ── Analytical reference helpers ──────────────────────────────────────────────────────────────────

/** Analytical: voltage divider V1 → R1 → node → R2 → GND. Returns node voltage. */
export function analyticalDivider(v1: number, r1: number, r2: number): number {
  return v1 * r2 / (r1 + r2)
}

/** Analytical: current source I into R1‖R2 → GND. Returns node voltage V = I·(R1‖R2). */
export function analyticalCurrentDivider(i: number, r1: number, r2: number): number {
  return i * (r1 * r2) / (r1 + r2)
}

/** Analytical: Thevenin equivalent. */
export function analyticalThevenin(vth: number, rth: number, rload: number): { vload: number; iload: number } {
  const iload = vth / (rth + rload)
  return { vload: iload * rload, iload }
}
