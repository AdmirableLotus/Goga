/**
 * W-08 P2: Backward Euler transient MNA solver.
 *
 * Companion models (backward Euler Norton form):
 *   C: G_eq = C/dt,  I_eq = (C/dt)·v(t-dt)   — current injected from n1 to n2
 *   L: G_eq = dt/L,  I_eq = i_L(t-dt)         — current injected from n1 to n2
 *
 * Source waveforms: dc, step, pulse.
 * Bounds: MAX_TRAN_STEPS=100_000, MAX_TRAN_NODES=32.
 * Pure arithmetic — no I/O, no hardware, no external dependencies.
 */

import { validateValue } from './units'

export const MAX_TRAN_STEPS = 100_000
export const MAX_TRAN_NODES = 32

// ── Source waveforms ──────────────────────────────────────────────────────────────────────────────

export type SourceWaveform =
  | { kind: 'dc';    value: number }
  | { kind: 'step';  vLow: number; vHigh: number; tRise?: number }
  | { kind: 'pulse'; vLow: number; vHigh: number; tRise: number; tWidth: number; tPeriod: number }

export function evalWaveform(w: SourceWaveform, t: number): number {
  if (w.kind === 'dc') return w.value
  if (w.kind === 'step') return t >= (w.tRise ?? 0) ? w.vHigh : w.vLow
  const tMod = ((t - w.tRise) % w.tPeriod + w.tPeriod) % w.tPeriod
  return tMod < w.tWidth ? w.vHigh : w.vLow
}

// ── Element and netlist types ─────────────────────────────────────────────────────────────────────

export type TranElementKind = 'R' | 'V' | 'I' | 'C' | 'L'

export interface TranElement {
  kind: TranElementKind
  n1: number
  n2: number
  value: number
  waveform?: SourceWaveform
  label?: string
}

export interface TranNetlist {
  nodeCount: number
  elements: TranElement[]
}

export interface TranOptions {
  tEnd: number
  dt: number
  /** Initial node voltages v[1..nodeCount]. */
  initialVoltages?: number[]
  /** Initial inductor currents by element index. */
  initialCurrents?: Map<number, number>
}

export interface TranSample {
  t: number
  v: number[]   // v[0]=0=ground, v[1..N]=node voltages
}

export interface TranResult {
  samples: TranSample[]
  steps: number
  dt: number
  tEnd: number
  maxResidual: number
}

// ── Validation ────────────────────────────────────────────────────────────────────────────────────

function validateTranNetlist(nl: TranNetlist): void {
  if (!Number.isInteger(nl.nodeCount) || nl.nodeCount < 1 || nl.nodeCount > MAX_TRAN_NODES)
    throw new Error(`nodeCount must be 1..${MAX_TRAN_NODES} (got ${nl.nodeCount})`)
  if (!Array.isArray(nl.elements) || nl.elements.length === 0)
    throw new Error('netlist must have at least one element')
  for (const el of nl.elements) {
    if (!['R','V','I','C','L'].includes(el.kind))
      throw new Error(`unknown element kind "${el.kind}"`)
    if (!Number.isInteger(el.n1) || el.n1 < 0 || el.n1 > nl.nodeCount)
      throw new Error(`element n1=${el.n1} out of range`)
    if (!Number.isInteger(el.n2) || el.n2 < 0 || el.n2 > nl.nodeCount)
      throw new Error(`element n2=${el.n2} out of range`)
    if (el.n1 === el.n2) throw new Error(`element self-loop at node ${el.n1}`)
    if (el.kind === 'R') validateValue('R', el.value, 'ohm')
    else if (!Number.isFinite(el.value) || el.value <= 0)
      throw new Error(`${el.kind} value must be positive finite (got ${el.value})`)
  }
}

function validateTranOptions(opts: TranOptions): void {
  if (!Number.isFinite(opts.tEnd) || opts.tEnd <= 0)
    throw new Error(`tEnd must be positive finite (got ${opts.tEnd})`)
  if (!Number.isFinite(opts.dt) || opts.dt <= 0)
    throw new Error(`dt must be positive finite (got ${opts.dt})`)
  if (opts.dt > opts.tEnd)
    throw new Error(`dt (${opts.dt}) must not exceed tEnd (${opts.tEnd})`)
  const nSteps = Math.ceil(opts.tEnd / opts.dt)
  if (nSteps > MAX_TRAN_STEPS)
    throw new Error(`tEnd/dt = ${nSteps} exceeds MAX_TRAN_STEPS (${MAX_TRAN_STEPS})`)
}

// ── Gaussian elimination (relative pivot) ────────────────────────────────────────────────────────

function gaussSolve(A: number[][], b: number[]): number[] {
  const n = b.length
  const M = A.map((row, i) => [...row, b[i]])
  for (let col = 0; col < n; col++) {
    let maxRow = col
    for (let row = col + 1; row < n; row++)
      if (Math.abs(M[row][col]) > Math.abs(M[maxRow][col])) maxRow = row;
    [M[col], M[maxRow]] = [M[maxRow], M[col]]
    const pivot = M[col][col]
    const rowMax = M[col].slice(0, n).reduce((m, v) => Math.max(m, Math.abs(v)), 0)
    if (rowMax > 0 && Math.abs(pivot) / rowMax < 1e-10)
      throw new Error(`singular at column ${col}`)
    if (pivot === 0) throw new Error(`zero pivot at column ${col}`)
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

// ── Transient solver ──────────────────────────────────────────────────────────────────────────────

/**
 * Backward Euler transient simulation.
 *
 * Companion models (Norton form):
 *   C: G_eq = C/dt,  I_eq = (C/dt)·v_prev  — Norton current from n1 to n2
 *   L: G_eq = dt/L,  I_eq = i_L_prev       — Norton current from n1 to n2
 *
 * After each step, inductor current is updated:
 *   i_L(t) = G_eq·(v_n1(t) − v_n2(t)) + i_L(t-dt)
 */
export function simulateTran(nl: TranNetlist, opts: TranOptions): TranResult {
  validateTranNetlist(nl)
  validateTranOptions(opts)

  const N = nl.nodeCount
  const { dt, tEnd } = opts

  // Initial node voltages.
  const vPrev: number[] = new Array<number>(N + 1).fill(0)
  if (opts.initialVoltages) {
    for (let i = 1; i <= N; i++) vPrev[i] = opts.initialVoltages[i] ?? 0
  }

  // Initial inductor currents.
  const iL = new Map<number, number>()
  nl.elements.forEach((el, idx) => {
    if (el.kind === 'L') iL.set(idx, opts.initialCurrents?.get(idx) ?? 0)
  })

  // Voltage sources add extra variables (branch currents).
  const vsIndices: number[] = []
  nl.elements.forEach((el, idx) => { if (el.kind === 'V') vsIndices.push(idx) })
  const nVs = vsIndices.length
  const size = N + nVs

  const samples: TranSample[] = [{ t: 0, v: [...vPrev] }]
  let maxResidual = 0
  let t = 0
  let stepCount = 0

  while (t < tEnd - dt * 1e-9) {
    const tNext = Math.min(t + dt, tEnd)
    const dtStep = tNext - t

    const A: number[][] = Array.from({ length: size }, () => new Array<number>(size).fill(0))
    const b: number[] = new Array<number>(size).fill(0)

    const stampG = (n1: number, n2: number, g: number) => {
      if (n1 > 0) A[n1 - 1][n1 - 1] += g
      if (n2 > 0) A[n2 - 1][n2 - 1] += g
      if (n1 > 0 && n2 > 0) { A[n1 - 1][n2 - 1] -= g; A[n2 - 1][n1 - 1] -= g }
    }

    nl.elements.forEach((el, idx) => {
      if (el.kind === 'R') {
        stampG(el.n1, el.n2, 1 / el.value)
      } else if (el.kind === 'I') {
        const iVal = el.waveform ? evalWaveform(el.waveform, tNext) : el.value
        if (el.n1 > 0) b[el.n1 - 1] -= iVal
        if (el.n2 > 0) b[el.n2 - 1] += iVal
      } else if (el.kind === 'C') {
        // Norton companion: G_eq = C/dt, I_eq = (C/dt)*v_prev (n1→n2 direction).
        const gEq = el.value / dtStep
        const iEq = gEq * (vPrev[el.n1] - vPrev[el.n2])
        stampG(el.n1, el.n2, gEq)
        if (el.n1 > 0) b[el.n1 - 1] += iEq
        if (el.n2 > 0) b[el.n2 - 1] -= iEq
      } else if (el.kind === 'L') {
        // Norton companion: G_eq = dt/L, I_eq = i_L_prev.
        // Current source direction: same as inductor current (n1→n2),
        // so inject into n2, extract from n1.
        const gEq = dtStep / el.value
        const iEq = iL.get(idx) ?? 0
        stampG(el.n1, el.n2, gEq)
        if (el.n1 > 0) b[el.n1 - 1] -= iEq
        if (el.n2 > 0) b[el.n2 - 1] += iEq
      } else if (el.kind === 'V') {
        const vi = vsIndices.indexOf(idx)
        const vVal = el.waveform ? evalWaveform(el.waveform, tNext) : el.value
        const row = N + vi
        if (el.n1 > 0) { A[el.n1 - 1][row] += 1; A[row][el.n1 - 1] += 1 }
        if (el.n2 > 0) { A[el.n2 - 1][row] -= 1; A[row][el.n2 - 1] -= 1 }
        b[row] = vVal
      }
    })

    let x: number[]
    try {
      x = gaussSolve(A, b)
    } catch (err) {
      throw new Error(`transient solver failed at t=${tNext.toExponential(3)}: ${err instanceof Error ? err.message : String(err)}`)
    }

    // Residual.
    let res = 0
    for (let i = 0; i < size; i++) {
      let ax = 0
      for (let j = 0; j < size; j++) ax += A[i][j] * x[j]
      res = Math.max(res, Math.abs(ax - b[i]))
    }
    maxResidual = Math.max(maxResidual, res)

    // Update state.
    const vNext: number[] = [0, ...x.slice(0, N)]

    // Update inductor currents: i_L(t) = G_eq*(v_n1(t)-v_n2(t)) + i_L(t-dt).
    nl.elements.forEach((el, idx) => {
      if (el.kind === 'L') {
        const gEq = dtStep / el.value
        const iNew = gEq * (vNext[el.n1] - vNext[el.n2]) + (iL.get(idx) ?? 0)
        iL.set(idx, iNew)
      }
    })

    for (let i = 0; i <= N; i++) vPrev[i] = vNext[i]
    t = tNext
    stepCount++
    samples.push({ t, v: [...vNext] })
  }

  return { samples, steps: stepCount, dt, tEnd, maxResidual }
}

// ── Analytical references ─────────────────────────────────────────────────────────────────────────

/** RC charging: v(t) = Vin·(1 − e^(−t/RC)). */
export function rcChargeAnalytical(vin: number, r: number, c: number, t: number): number {
  return vin * (1 - Math.exp(-t / (r * c)))
}

/** RC discharging: v(t) = V0·e^(−t/RC). */
export function rcDischargeAnalytical(v0: number, r: number, c: number, t: number): number {
  return v0 * Math.exp(-t / (r * c))
}

/** RL step: i(t) = (V/R)·(1 − e^(−tR/L)). */
export function rlStepAnalytical(v: number, r: number, l: number, t: number): number {
  return (v / r) * (1 - Math.exp(-t * r / l))
}

// ── Convergence helper ────────────────────────────────────────────────────────────────────────────

export interface TranConvergencePoint {
  dt: number
  finalNumeric: number
  analyticalFinal: number
  error: number
}

export function tranConvergence(
  nl: TranNetlist,
  opts: Omit<TranOptions, 'dt'>,
  dts: number[],
  analyticalFn: (t: number) => number,
  nodeIdx: number,
): TranConvergencePoint[] {
  return dts.map(dt => {
    const result = simulateTran(nl, { ...opts, dt })
    const last = result.samples[result.samples.length - 1]
    const finalNumeric = last.v[nodeIdx]
    const analyticalFinal = analyticalFn(opts.tEnd)
    return { dt, finalNumeric, analyticalFinal, error: Math.abs(finalNumeric - analyticalFinal) }
  })
}
