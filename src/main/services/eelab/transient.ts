/**
 * W-08 P2: Backward Euler transient MNA solver.
 *
 * Companion models (backward Euler Norton form):
 *   C: G_eq = C/dt,  I_eq = (C/dt)·v(t-dt)   — current injected from n1 to n2
 *   L: G_eq = dt/L,  I_eq = i_L(t-dt)         — current injected from n1 to n2
 *
 * Source waveforms: dc, step, pulse (a pulse is LOW before its start delay — CP-025 P1).
 * Bounds: steps, nodes, element count, matrix dimension and total work are all capped (CP-025 P1).
 * Records branch currents, an energy balance and a reproducible fingerprint (CP-025 P1).
 * Pure arithmetic — no I/O, no hardware, no external dependencies.
 */

import { exactHash } from '../seclab/evidence'
import { validateValue } from './units'

export const MAX_TRAN_STEPS = 100_000
export const MAX_TRAN_NODES = 32
export const MAX_TRAN_ELEMENTS = 256
export const MAX_TRAN_MATRIX = 96
/** Cap on total solver work ≈ steps · size³, so a large circuit × many steps cannot hang the lab. */
export const MAX_TRAN_WORK = 2e9
/** Absolute and relative tolerances for the per-step residual / derived-value checks. */
export const TRAN_ABSTOL = 1e-9
export const TRAN_RELTOL = 1e-6

// ── Source waveforms ──────────────────────────────────────────────────────────────────────────────

export type SourceWaveform =
  | { kind: 'dc';    value: number }
  | { kind: 'step';  vLow: number; vHigh: number; tRise?: number }
  | { kind: 'pulse'; vLow: number; vHigh: number; tRise: number; tWidth: number; tPeriod: number }

/**
 * Evaluate a source waveform at time t. A PULSE is LOW before its start delay `tRise` and only then
 * becomes periodic — the previous code used a periodic modulo that extended BACKWARD and could
 * return the high level before the start time (CP-025 P1 defect 1).
 */
export function evalWaveform(w: SourceWaveform, t: number): number {
  if (w.kind === 'dc') return w.value
  if (w.kind === 'step') return t >= (w.tRise ?? 0) ? w.vHigh : w.vLow
  if (t < w.tRise) return w.vLow                       // delayed start: strictly low before tRise
  const tMod = (t - w.tRise) % w.tPeriod               // t ≥ tRise ⇒ non-negative, no backward wrap
  return tMod < w.tWidth ? w.vHigh : w.vLow
}

function validateWaveform(w: SourceWaveform, label: string): void {
  const fin = (name: string, v: number) => { if (!Number.isFinite(v)) throw new Error(`${label} waveform ${name} must be finite (got ${v})`) }
  if (w.kind === 'dc') { fin('value', w.value); return }
  fin('vLow', w.vLow); fin('vHigh', w.vHigh)
  if (w.kind === 'step') { if (w.tRise !== undefined) { fin('tRise', w.tRise); if (w.tRise < 0) throw new Error(`${label} step tRise must be ≥ 0`) } return }
  // pulse
  fin('tRise', w.tRise); fin('tWidth', w.tWidth); fin('tPeriod', w.tPeriod)
  if (w.tRise < 0) throw new Error(`${label} pulse tRise (start delay) must be ≥ 0 (got ${w.tRise})`)
  if (!(w.tWidth > 0)) throw new Error(`${label} pulse tWidth must be > 0 (got ${w.tWidth})`)
  if (!(w.tPeriod > 0)) throw new Error(`${label} pulse tPeriod must be > 0 (got ${w.tPeriod})`)
  if (w.tWidth > w.tPeriod) throw new Error(`${label} pulse tWidth (${w.tWidth}) must not exceed tPeriod (${w.tPeriod})`)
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

export interface BranchCurrent {
  index: number
  kind: TranElementKind
  label?: string
  /** Current from n1 to n2 at the final step (A). */
  current: number
}

export interface TranResult {
  samples: TranSample[]
  steps: number
  dt: number
  tEnd: number
  maxResidual: number
  /** Branch current (n1→n2) through every element at the final step. */
  branchCurrents: BranchCurrent[]
  /** Energy accounting over the run (J): source-delivered, resistor-dissipated, net stored, and the
   *  conservation error |delivered − dissipated − Δstored|. */
  energy: { delivered: number; dissipated: number; storedFinal: number; storedInitial: number; error: number }
  /** Exact fingerprint over the inputs and the sampled result — reproducible evidence. */
  fingerprint: string
}

// ── Validation ────────────────────────────────────────────────────────────────────────────────────

function validateTranNetlist(nl: TranNetlist): void {
  if (!Number.isInteger(nl.nodeCount) || nl.nodeCount < 1 || nl.nodeCount > MAX_TRAN_NODES)
    throw new Error(`nodeCount must be 1..${MAX_TRAN_NODES} (got ${nl.nodeCount})`)
  if (!Array.isArray(nl.elements) || nl.elements.length === 0)
    throw new Error('netlist must have at least one element')
  if (nl.elements.length > MAX_TRAN_ELEMENTS)
    throw new Error(`element count ${nl.elements.length} exceeds MAX_TRAN_ELEMENTS (${MAX_TRAN_ELEMENTS})`)
  let nVs = 0
  for (const el of nl.elements) {
    if (!['R','V','I','C','L'].includes(el.kind))
      throw new Error(`unknown element kind "${el.kind}"`)
    if (!Number.isInteger(el.n1) || el.n1 < 0 || el.n1 > nl.nodeCount)
      throw new Error(`element n1=${el.n1} out of range`)
    if (!Number.isInteger(el.n2) || el.n2 < 0 || el.n2 > nl.nodeCount)
      throw new Error(`element n2=${el.n2} out of range`)
    if (el.n1 === el.n2) throw new Error(`element self-loop at node ${el.n1}`)
    if (el.kind === 'R') validateValue('R', el.value, 'ohm')
    else if (el.kind === 'C' || el.kind === 'L') {
      if (!Number.isFinite(el.value) || el.value <= 0) throw new Error(`${el.kind} value must be positive finite (got ${el.value})`)
    } else {
      // V and I sources may be ZERO or NEGATIVE — only non-finite is rejected (CP-025 P1 defect 4).
      if (!Number.isFinite(el.value)) throw new Error(`${el.kind} value must be finite (got ${el.value})`)
    }
    if (el.waveform) {
      if (el.kind !== 'V' && el.kind !== 'I') throw new Error(`only V/I sources may carry a waveform (got ${el.kind})`)
      validateWaveform(el.waveform, el.label ?? el.kind)
    }
    if (el.kind === 'V') nVs++
  }
  const size = nl.nodeCount + nVs
  if (size > MAX_TRAN_MATRIX) throw new Error(`MNA matrix dimension ${size} exceeds MAX_TRAN_MATRIX (${MAX_TRAN_MATRIX})`)
}

function validateTranOptions(opts: TranOptions, nodeCount: number, size: number): void {
  if (!Number.isFinite(opts.tEnd) || opts.tEnd <= 0)
    throw new Error(`tEnd must be positive finite (got ${opts.tEnd})`)
  if (!Number.isFinite(opts.dt) || opts.dt <= 0)
    throw new Error(`dt must be positive finite (got ${opts.dt})`)
  if (opts.dt > opts.tEnd)
    throw new Error(`dt (${opts.dt}) must not exceed tEnd (${opts.tEnd})`)
  const nSteps = Math.ceil(opts.tEnd / opts.dt)
  if (nSteps > MAX_TRAN_STEPS)
    throw new Error(`tEnd/dt = ${nSteps} exceeds MAX_TRAN_STEPS (${MAX_TRAN_STEPS})`)
  const work = nSteps * size * size * size
  if (work > MAX_TRAN_WORK)
    throw new Error(`estimated solver work ${work.toExponential(2)} (steps·size³) exceeds MAX_TRAN_WORK (${MAX_TRAN_WORK.toExponential(2)})`)
  if (opts.initialVoltages) {
    if (opts.initialVoltages.length < nodeCount + 1)
      throw new Error(`initialVoltages must have at least ${nodeCount + 1} entries (indices 0..${nodeCount}) for nodeCount=${nodeCount}; got length ${opts.initialVoltages.length}`)
    for (let i = 1; i <= nodeCount; i++) {
      const v = opts.initialVoltages[i]
      if (v !== undefined && !Number.isFinite(v)) throw new Error(`initial voltage at node ${i} must be finite (got ${v})`)
    }
  }
  if (opts.initialCurrents) for (const [idx, v] of opts.initialCurrents) {
    if (!Number.isFinite(v)) throw new Error(`initial inductor current for element ${idx} must be finite (got ${v})`)
  }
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
    // CP-032 P2: align with nodal.ts gaussianSolve — use a unified relative check.
    // When rowMax === 0 (all-zero row), use |pivot| directly so a tiny non-zero pivot
    // in an all-zero row is caught (the old two-check approach left a gap there).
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

// ── Transient solver ──────────────────────────────────────────────────────────────────────────────

export function simulateTran(nl: TranNetlist, opts: TranOptions): TranResult {
  validateTranNetlist(nl)

  const N = nl.nodeCount
  const { tEnd } = opts
  const vsIndices: number[] = []
  nl.elements.forEach((el, idx) => { if (el.kind === 'V') vsIndices.push(idx) })
  const nVs = vsIndices.length
  const size = N + nVs
  validateTranOptions(opts, N, size)

  // CP-027 P2 D1: enforce the EVENT-EXPANDED step count and workload BEFORE building the grid, so a
  // high-frequency pulse cannot allocate millions of edge events. The expanded count is computed
  // ANALYTICALLY (ceil(tEnd/tPeriod) per pulse × 2 edges) — no event is allocated to count them.
  let expandedSteps = Math.ceil(tEnd / opts.dt)
  for (const el of nl.elements) {
    if (el.waveform?.kind === 'pulse') expandedSteps += 2 * Math.max(0, Math.ceil(tEnd / el.waveform.tPeriod))
    // CP-028 P3 D1: a delayed STEP contributes exactly one transition edge (at tRise > 0), which is
    // likewise inserted into the grid below. Count it so the workload bound covers step waveforms too.
    else if (el.waveform?.kind === 'step' && (el.waveform.tRise ?? 0) > 0) expandedSteps += 1
  }
  if (!Number.isFinite(expandedSteps) || expandedSteps > MAX_TRAN_STEPS)
    throw new Error(`event-expanded step count ${expandedSteps} exceeds MAX_TRAN_STEPS (${MAX_TRAN_STEPS}); reduce pulse frequency, raise dt, or shorten tEnd`)
  const expandedWork = expandedSteps * size * size * size
  if (!Number.isFinite(expandedWork) || expandedWork > MAX_TRAN_WORK)
    throw new Error(`event-expanded work ${expandedWork.toExponential(2)} (steps·size³) exceeds MAX_TRAN_WORK (${MAX_TRAN_WORK.toExponential(2)})`)

  // Waveform-event-aware time grid (CP-026 P2 D1, extended CP-028 P3 D1):
  // Build the regular grid 0, dt, 2dt, … tEnd, then INSERT the exact transition instants of every
  // waveform — a pulse's rising/falling edges AND a delayed step's single transition — so a
  // discontinuity that falls strictly between two regular samples is never missed. Duplicate times and
  // times outside (0, tEnd] are discarded; the grid is sorted.
  //
  // DISCONTINUITY SEMANTICS (consistent for every waveform): sources are RIGHT-CONTINUOUS — at a
  // transition instant t the source already holds its NEW (post-transition) value (evalWaveform uses
  // t >= tRise and tMod < tWidth). Because every transition instant is a grid point, each step's
  // interior is a single constant segment and the midpoint evaluation (below) samples the correct
  // side of every edge: the segment ending AT an edge is pre-transition, the segment starting at it
  // is post-transition.
  const nSteps = Math.ceil(tEnd / opts.dt)
  const timeSet = new Set<number>()
  for (let k = 1; k < nSteps; k++) { const tk = k * opts.dt; if (tk < tEnd) timeSet.add(tk) }
  timeSet.add(tEnd)
  for (const el of nl.elements) {
    if (!el.waveform) continue
    if (el.waveform.kind === 'pulse') {
      const { tRise, tWidth, tPeriod } = el.waveform
      // Each period: a rising edge at tRise+period·tPeriod and a falling edge tWidth later.
      for (let period = 0; ; period++) {
        const rise = tRise + period * tPeriod
        const fall = rise + tWidth
        if (rise > tEnd && fall > tEnd) break
        if (rise > 0 && rise <= tEnd) timeSet.add(rise)
        if (fall > 0 && fall <= tEnd) timeSet.add(fall)
      }
    } else if (el.waveform.kind === 'step') {
      // A delayed step has one transition at tRise (right-continuous); insert it when inside (0, tEnd].
      const tr = el.waveform.tRise ?? 0
      if (tr > 0 && tr <= tEnd) timeSet.add(tr)
    }
  }
  const times = [...timeSet].sort((a, b) => a - b)

  // Initial node voltages.
  const vPrev: number[] = new Array<number>(N + 1).fill(0)
  if (opts.initialVoltages) for (let i = 1; i <= N; i++) vPrev[i] = opts.initialVoltages[i] ?? 0

  // Initial inductor currents.
  const iL = new Map<number, number>()
  nl.elements.forEach((el, idx) => { if (el.kind === 'L') iL.set(idx, opts.initialCurrents?.get(idx) ?? 0) })

  // Energy: net stored at t=0 (capacitors ½Cv², inductors ½Li²).
  const storedEnergy = (volt: number[], ind: Map<number, number>): number => {
    let e = 0
    nl.elements.forEach((el, idx) => {
      if (el.kind === 'C') { const vv = volt[el.n1] - volt[el.n2]; e += 0.5 * el.value * vv * vv }
      else if (el.kind === 'L') { const ii = ind.get(idx) ?? 0; e += 0.5 * el.value * ii * ii }
    })
    return e
  }
  const storedInitial = storedEnergy(vPrev, iL)
  let delivered = 0, dissipated = 0

  const samples: TranSample[] = [{ t: 0, v: [...vPrev] }]
  let maxResidual = 0
  let tPrev = 0
  let lastX: number[] = []
  let lastVNext: number[] = [...vPrev]
  // CP-028 P3 D3: the MIDPOINT of the final step — the time at which the final solved state's sources
  // were evaluated. Branch currents must be reported at this SAME instant so currents, node voltages
  // and energy all refer to one consistent simulation state (not a mix of tEnd and tMid).
  let lastTMid = tEnd

  for (const tNext of times) {
    const dtStep = tNext - tPrev
    // CP-027 P2 D2: because the grid includes every waveform edge, the source is CONSTANT over each
    // step's interior. Evaluate waveforms at the step MIDPOINT — strictly inside one segment — so a
    // rising/falling discontinuity is integrated on the correct side (not smeared by an endpoint).
    const tMid = (tPrev + tNext) / 2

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
        const iVal = el.waveform ? evalWaveform(el.waveform, tMid) : el.value
        if (el.n1 > 0) b[el.n1 - 1] -= iVal
        if (el.n2 > 0) b[el.n2 - 1] += iVal
      } else if (el.kind === 'C') {
        const gEq = el.value / dtStep
        const iEq = gEq * (vPrev[el.n1] - vPrev[el.n2])
        stampG(el.n1, el.n2, gEq)
        if (el.n1 > 0) b[el.n1 - 1] += iEq
        if (el.n2 > 0) b[el.n2 - 1] -= iEq
      } else if (el.kind === 'L') {
        const gEq = dtStep / el.value
        const iEq = iL.get(idx) ?? 0
        stampG(el.n1, el.n2, gEq)
        if (el.n1 > 0) b[el.n1 - 1] -= iEq
        if (el.n2 > 0) b[el.n2 - 1] += iEq
      } else if (el.kind === 'V') {
        const vi = vsIndices.indexOf(idx)
        const vVal = el.waveform ? evalWaveform(el.waveform, tMid) : el.value
        const row = N + vi
        if (el.n1 > 0) { A[el.n1 - 1][row] += 1; A[row][el.n1 - 1] += 1 }
        if (el.n2 > 0) { A[el.n2 - 1][row] -= 1; A[row][el.n2 - 1] -= 1 }
        b[row] = vVal
      }
    })

    // CP-027 P2 D3: reject non-finite matrix/RHS entries BEFORE solving — a NaN/Inf stamp (e.g. from
    // a degenerate component value) must fail loudly, not silently poison the solution.
    for (let i = 0; i < size; i++) {
      if (!Number.isFinite(b[i])) throw new Error(`non-finite RHS entry b[${i}] at t=${tNext.toExponential(3)}`)
      for (let j = 0; j < size; j++) if (!Number.isFinite(A[i][j])) throw new Error(`non-finite matrix entry A[${i}][${j}] at t=${tNext.toExponential(3)}`)
    }

    let x: number[]
    try {
      x = gaussSolve(A, b)
    } catch (err) {
      throw new Error(`transient solver failed at t=${tNext.toExponential(3)}: ${err instanceof Error ? err.message : String(err)}`)
    }
    // Validate derived values: the solution must be finite (CP-025 P1 defect 3).
    for (let i = 0; i < size; i++) if (!Number.isFinite(x[i])) throw new Error(`non-finite solution component at t=${tNext.toExponential(3)}`)

    // Residual with an absolute+relative tolerance check.
    let res = 0, scale = 0
    for (let i = 0; i < size; i++) {
      let ax = 0, rowScale = Math.abs(b[i])
      for (let j = 0; j < size; j++) { ax += A[i][j] * x[j]; rowScale = Math.max(rowScale, Math.abs(A[i][j] * x[j])) }
      res = Math.max(res, Math.abs(ax - b[i]))
      scale = Math.max(scale, rowScale)
    }
    maxResidual = Math.max(maxResidual, res)
    if (res > TRAN_ABSTOL + TRAN_RELTOL * scale) throw new Error(`transient residual ${res.toExponential(3)} exceeds tolerance at t=${tNext.toExponential(3)}`)

    const vNext: number[] = [0, ...x.slice(0, N)]

    // Energy increments over this step (backward Euler: evaluate at the step's end point).
    nl.elements.forEach((el, idx) => {
      if (el.kind === 'R') { const vd = vNext[el.n1] - vNext[el.n2]; dissipated += (vd * vd / el.value) * dtStep }
      // MNA sign convention (matches nodal.ts): the V-source branch variable is the NEGATIVE of the
      // delivered current, and a current source delivers I·(v_n2 − v_n1).
      else if (el.kind === 'V') { const vi = vsIndices.indexOf(idx); const iBr = x[N + vi]; const vVal = el.waveform ? evalWaveform(el.waveform, tMid) : el.value; delivered += vVal * (-iBr) * dtStep }
      else if (el.kind === 'I') { const iVal = el.waveform ? evalWaveform(el.waveform, tMid) : el.value; delivered += (vNext[el.n2] - vNext[el.n1]) * iVal * dtStep }
    })

    // Update inductor currents.
    nl.elements.forEach((el, idx) => {
      if (el.kind === 'L') { const gEq = dtStep / el.value; iL.set(idx, gEq * (vNext[el.n1] - vNext[el.n2]) + (iL.get(idx) ?? 0)) }
    })

    for (let i = 0; i <= N; i++) vPrev[i] = vNext[i]
    lastX = x; lastVNext = vNext; lastTMid = tMid
    tPrev = tNext
    samples.push({ t: tNext, v: [...vNext] })
  }

  // Branch currents at the final step (n1→n2).
  const branchCurrents: BranchCurrent[] = nl.elements.map((el, idx) => {
    let current = 0
    if (el.kind === 'R') current = (lastVNext[el.n1] - lastVNext[el.n2]) / el.value
    // CP-028 P3 D3: evaluate the source at the final step's MIDPOINT — the state lastVNext was solved
    // at — so the I-source branch current is consistent with the reported node voltages and energy.
    else if (el.kind === 'I') current = el.waveform ? evalWaveform(el.waveform, lastTMid) : el.value
    else if (el.kind === 'V') current = lastX[N + vsIndices.indexOf(idx)]
    else if (el.kind === 'L') current = iL.get(idx) ?? 0
    else if (el.kind === 'C') {
      const prev = samples[samples.length - 2]
      const dtLast = samples[samples.length - 1].t - prev.t
      const dv = (lastVNext[el.n1] - lastVNext[el.n2]) - (prev.v[el.n1] - prev.v[el.n2])
      current = el.value * dv / dtLast
    }
    return { index: idx, kind: el.kind, label: el.label, current }
  })

  // CP-027 P2 D3: every reported branch current must be finite — a NaN/Inf here means the derived
  // output is not trustworthy and must be rejected, never returned or fingerprinted.
  for (const bc of branchCurrents) {
    if (!Number.isFinite(bc.current)) throw new Error(`non-finite branch current for element ${bc.index} (${bc.kind})`)
  }

  const storedFinalE = storedEnergy(lastVNext, iL)
  const energy = { delivered, dissipated, storedFinal: storedFinalE, storedInitial, error: Math.abs(delivered - dissipated - (storedFinalE - storedInitial)) }
  // CP-027 P2 D3: reject non-finite derived energy. An unbounded/NaN energy term is not a result.
  for (const [k, v] of Object.entries(energy)) {
    if (!Number.isFinite(v)) throw new Error(`non-finite derived energy (${k}=${v})`)
  }
  if (!Number.isFinite(maxResidual)) throw new Error(`non-finite maximum residual (${maxResidual})`)

  const fingerprint = exactHash({
    netlist: { nodeCount: nl.nodeCount, elements: nl.elements.map(e => ({ kind: e.kind, n1: e.n1, n2: e.n2, value: e.value, label: e.label ?? null, waveform: e.waveform ?? null })) },
    tEnd, dt: opts.dt, steps: samples.length - 1,
    // CP-026 P2 D6: bind initial conditions so different starting states produce different fingerprints.
    initialVoltages: opts.initialVoltages ?? null,
    initialCurrents: opts.initialCurrents ? [...opts.initialCurrents.entries()].sort((a, b) => a[0] - b[0]) : null,
    samples: samples.map(s => ({ t: s.t, v: s.v })),
    branchCurrents: branchCurrents.map(b => ({ index: b.index, kind: b.kind, label: b.label ?? null, current: b.current })),
    // CP-027 P2 D7: bind the derived energy balance and worst-case residual so a fingerprint match
    // certifies the full reproducible result, not just the sampled node voltages.
    energy, maxResidual,
  })

  return { samples, steps: samples.length - 1, dt: opts.dt, tEnd, maxResidual, branchCurrents, energy, fingerprint }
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

/**
 * RC charging driven by a DELAYED step (CP-028 P3): the source is 0 before `tRise` and `vHigh`
 * from `tRise` on, so the capacitor stays at 0 until the step, then charges from that instant:
 *   v(t) = 0                               for t < tRise
 *   v(t) = vHigh·(1 − e^(−(t−tRise)/RC))   for t ≥ tRise
 * The INDEPENDENT reference for a delayed-step RC fixture (assumes the cap began at 0 and vLow = 0).
 */
export function rcDelayedStepAnalytical(vHigh: number, r: number, c: number, tRise: number, t: number): number {
  if (t < tRise) return 0
  return vHigh * (1 - Math.exp(-(t - tRise) / (r * c)))
}

/**
 * RL current driven by a DELAYED step (CP-028 P3): the source is 0 before `tRise` and `v` from
 * `tRise` on, so the inductor current stays at 0 until the step, then rises from that instant:
 *   i(t) = 0                              for t < tRise
 *   i(t) = (v/R)·(1 − e^(−(t−tRise)R/L))  for t ≥ tRise
 */
export function rlDelayedStepAnalytical(v: number, r: number, l: number, tRise: number, t: number): number {
  if (t < tRise) return 0
  return (v / r) * (1 - Math.exp(-(t - tRise) * r / l))
}

/**
 * Series-RLC step: capacitor voltage of a V–R–L–C series loop, any damping regime. INDEPENDENT
 * analytical reference for CP-025 P1 defect 8.
 */
export function rlcSeriesCapAnalytical(vin: number, r: number, l: number, c: number, t: number): number {
  const alpha = r / (2 * l)
  const omega0 = 1 / Math.sqrt(l * c)
  if (alpha < omega0) {
    const wd = Math.sqrt(omega0 * omega0 - alpha * alpha)
    return vin * (1 - Math.exp(-alpha * t) * (Math.cos(wd * t) + (alpha / wd) * Math.sin(wd * t)))
  }
  if (alpha > omega0) {
    const s = Math.sqrt(alpha * alpha - omega0 * omega0)
    const s1 = -alpha + s, s2 = -alpha - s
    return vin * (1 - (s2 * Math.exp(s1 * t) - s1 * Math.exp(s2 * t)) / (s2 - s1))
  }
  return vin * (1 - (1 + alpha * t) * Math.exp(-alpha * t))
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
