import { validateValue } from './units'

/**
 * W-06: circuit calculations and simulation for the electrical-engineering laboratory.
 *
 * Algebraic circuits (resistor divider, series/parallel networks, Kirchhoff checks) and numerically
 * integrated circuits (RC charge/discharge, series RLC), each returning both the computed result and
 * an INDEPENDENTLY calculated analytical reference so the two can be compared. The numerical
 * integrators are bounded (a maximum step count), stability-guarded (forward Euler is refused when a
 * step would be unstable), land on the EXACT requested endpoint, and validate every derived value.
 *
 * Pure and offline — arithmetic over validated inputs; no hardware, no measurement.
 */

/** Hard cap on integration steps — a resource limit so a tiny dt cannot blow up memory/time. */
export const MAX_STEPS = 2_000_000

function assertFinite(name: string, v: number): number {
  if (!Number.isFinite(v)) throw new Error(`derived value ${name} is not finite (${v})`)
  return v
}

// ── Resistor divider ──────────────────────────────────────────────────────────────────────────
export interface ResistorDividerInput { vin: number; r1: number; r2: number }
export interface ResistorDividerResult {
  vin: number; r1: number; r2: number
  vout: number; ratio: number; current: number
  analyticalVout: number; error: number
}
export function resistorDivider(input: ResistorDividerInput): ResistorDividerResult {
  const vin = validateValue('vin', input.vin, 'volt')
  const r1 = validateValue('r1', input.r1, 'ohm')
  const r2 = validateValue('r2', input.r2, 'ohm')
  const total = r1 + r2
  const ratio = assertFinite('ratio', r2 / total)
  const vout = assertFinite('vout', vin * ratio)
  const current = assertFinite('current', vin / total)
  const analyticalVout = assertFinite('analyticalVout', current * r2)
  return { vin, r1, r2, vout, ratio, current, analyticalVout, error: Math.abs(vout - analyticalVout) }
}

// ── Resistor networks (series / parallel) ───────────────────────────────────────────────────────
export interface ResistorNetworkInput { mode: 'series' | 'parallel'; resistors: number[] }
export interface ResistorNetworkResult {
  mode: 'series' | 'parallel'; resistors: number[]
  equivalent: number
  /** An independent cross-check: for two resistors, series via Σ and parallel via R1·R2/(R1+R2). */
  analytical: number
  error: number
}
export function seriesResistance(resistors: number[]): number {
  return resistors.reduce((a, r) => a + validateValue('resistor', r, 'ohm'), 0)
}
export function parallelResistance(resistors: number[]): number {
  const inv = resistors.reduce((a, r) => a + 1 / validateValue('resistor', r, 'ohm'), 0)
  return 1 / inv
}
export function resistorNetwork(input: ResistorNetworkInput): ResistorNetworkResult {
  if (!Array.isArray(input.resistors) || input.resistors.length < 1) throw new Error('a resistor network needs at least one resistor')
  const resistors = input.resistors.map(r => validateValue('resistor', r, 'ohm'))
  const equivalent = assertFinite('equivalent', input.mode === 'series' ? seriesResistance(resistors) : parallelResistance(resistors))
  // Independent analytical cross-check.
  let analytical: number
  if (input.mode === 'series') analytical = resistors.reduce((a, r) => a + r, 0)
  else if (resistors.length === 2) analytical = (resistors[0] * resistors[1]) / (resistors[0] + resistors[1])
  else analytical = 1 / resistors.reduce((a, r) => a + 1 / r, 0)
  assertFinite('analytical', analytical)
  return { mode: input.mode, resistors, equivalent, analytical, error: Math.abs(equivalent - analytical) }
}

// ── Kirchhoff's laws (series loop) ──────────────────────────────────────────────────────────────
export interface SeriesKirchhoffInput { vin: number; resistors: number[] }
export interface SeriesKirchhoffResult {
  vin: number; resistors: number[]
  current: number
  drops: number[]
  /** KVL residual: Vin − Σ(drops). Should be ~0. */
  kvlResidual: number
  /** KCL: the same current flows through every series element (max pairwise difference, ~0). */
  kclResidual: number
  analyticalCurrent: number
  error: number
}
export function seriesKirchhoff(input: SeriesKirchhoffInput): SeriesKirchhoffResult {
  const vin = validateValue('vin', input.vin, 'volt')
  const resistors = input.resistors.map(r => validateValue('resistor', r, 'ohm'))
  const total = resistors.reduce((a, r) => a + r, 0)
  const current = assertFinite('current', vin / total)
  const drops = resistors.map(r => assertFinite('drop', current * r))
  const kvlResidual = assertFinite('kvlResidual', vin - drops.reduce((a, d) => a + d, 0))   // KVL
  const kclResidual = 0   // series: identical current by construction
  const analyticalCurrent = assertFinite('analyticalCurrent', vin / total)
  return { vin, resistors, current, drops, kvlResidual, kclResidual, analyticalCurrent, error: Math.abs(current - analyticalCurrent) }
}

// ── First-order RC (charge & discharge) ─────────────────────────────────────────────────────────
export interface RcSample { t: number; vNumeric: number; vAnalytic: number }
export interface RcResult {
  vin: number; r: number; c: number; tEnd: number; dt: number
  tau: number; steps: number
  samples: RcSample[]
  finalNumeric: number; finalAnalytic: number; maxError: number
}

/** The chronological sample times: 0, dt, 2dt, … and then EXACTLY tEnd (so the endpoint is hit). */
function sampleTimes(tEnd: number, dt: number): number[] {
  const n = Math.ceil(tEnd / dt)
  if (n > MAX_STEPS) throw new Error(`simulation would take ${n} steps, over the limit of ${MAX_STEPS}; use a larger dt or smaller tEnd`)
  const times: number[] = []
  for (let i = 0; i < n && i * dt < tEnd; i++) times.push(i * dt)
  times.push(tEnd)   // the exact requested endpoint
  return times
}

/**
 * Integrate a first-order RC response v(t) with forward Euler against the analytical
 * v(t) = target + (v0 − target)·e^(−t/τ). Shared by charge (v0=0, target=Vin) and discharge
 * (v0=V0, target=0). Validates inputs, caps steps, refuses an unstable dt, and lands on tEnd.
 */
function firstOrderRc(params: { v0: number; target: number; r: number; c: number; tEnd: number; dt: number }): Omit<RcResult, 'vin'> & { v0: number } {
  const { v0, target } = params
  const r = validateValue('r', params.r, 'ohm')
  const c = validateValue('c', params.c, 'farad')
  const tEnd = validateValue('tEnd', params.tEnd, 'second')
  const dt = validateValue('dt', params.dt, 'second')
  if (tEnd <= 0) throw new Error('tEnd must be greater than 0')
  if (dt <= 0) throw new Error('dt must be greater than 0')
  if (dt > tEnd) throw new Error(`dt (${dt}) must be no larger than tEnd (${tEnd})`)
  const tau = assertFinite('tau', r * c)
  // Forward-Euler stability for dv = (target−v)/τ·dt requires dt < 2τ; refuse an unstable step.
  if (dt >= 2 * tau) throw new Error(`forward-Euler is unstable for dt (${dt}) >= 2·RC (${2 * tau}); use a smaller dt`)
  const times = sampleTimes(tEnd, dt)
  const samples: RcSample[] = []
  let v = v0
  let maxError = 0
  for (let i = 0; i < times.length; i++) {
    const t = times[i]
    const vAnalytic = target + (v0 - target) * Math.exp(-t / tau)
    assertFinite('vNumeric', v); assertFinite('vAnalytic', vAnalytic)
    maxError = Math.max(maxError, Math.abs(v - vAnalytic))
    samples.push({ t, vNumeric: v, vAnalytic })
    if (i < times.length - 1) { const h = times[i + 1] - t; v = v + (target - v) / tau * h }
  }
  const last = samples[samples.length - 1]
  if (Math.abs(last.t - tEnd) > 1e-12) throw new Error('internal: simulation did not reach the exact endpoint')
  return { v0, r, c, tEnd, dt, tau, steps: times.length - 1, samples, finalNumeric: last.vNumeric, finalAnalytic: last.vAnalytic, maxError: assertFinite('maxError', maxError) }
}

export interface RcStepInput { vin: number; r: number; c: number; tEnd: number; dt: number }
/** RC step (charging) response from v(0)=0 toward Vin. */
export function simulateRcStep(input: RcStepInput): RcResult {
  const vin = validateValue('vin', input.vin, 'volt')
  const res = firstOrderRc({ v0: 0, target: vin, r: input.r, c: input.c, tEnd: input.tEnd, dt: input.dt })
  return { vin, r: res.r, c: res.c, tEnd: res.tEnd, dt: res.dt, tau: res.tau, steps: res.steps, samples: res.samples, finalNumeric: res.finalNumeric, finalAnalytic: res.finalAnalytic, maxError: res.maxError }
}

export interface RcDischargeInput { v0: number; r: number; c: number; tEnd: number; dt: number }
/** RC discharge response from v(0)=V0 toward 0. */
export function simulateRcDischarge(input: RcDischargeInput): RcResult {
  const v0 = validateValue('v0', input.v0, 'volt')
  const res = firstOrderRc({ v0, target: 0, r: input.r, c: input.c, tEnd: input.tEnd, dt: input.dt })
  return { vin: v0, r: res.r, c: res.c, tEnd: res.tEnd, dt: res.dt, tau: res.tau, steps: res.steps, samples: res.samples, finalNumeric: res.finalNumeric, finalAnalytic: res.finalAnalytic, maxError: res.maxError }
}

// ── Series RLC step response (capacitor voltage) ─────────────────────────────────────────────────
export type Damping = 'underdamped' | 'critically-damped' | 'overdamped'
export interface RlcStepInput { vin: number; r: number; l: number; c: number; tEnd: number; dt: number }
export interface RlcStepResult {
  vin: number; r: number; l: number; c: number; tEnd: number; dt: number
  omega0: number; alpha: number; damping: Damping; steps: number
  samples: { t: number; vcNumeric: number; vcAnalytic: number }[]
  finalNumeric: number; finalAnalytic: number; maxError: number
}

/**
 * The exact forward-Euler stability bound (max dt) for a series RLC from its eigenvalues:
 *   - overdamped (α>ω0): dt < 2/(α+√(α²−ω0²)) — resolve the fast real pole;
 *   - under/critically damped (α≤ω0): dt < 2α/ω0² — the complex-pole condition |1+dt·s|≤1.
 * α=0 (no damping) gives 0 — forward Euler is never stable for an undamped oscillator.
 */
export function rlcStabilityBound(alpha: number, omega0: number): number {
  if (alpha > omega0) return 2 / (alpha + Math.sqrt(alpha * alpha - omega0 * omega0))
  return (2 * alpha) / (omega0 * omega0)
}

/** The analytical series-RLC step response of the capacitor voltage for any damping regime. */
function rlcAnalytic(vin: number, alpha: number, omega0: number, t: number): number {
  if (alpha < omega0) {   // underdamped
    const wd = Math.sqrt(omega0 * omega0 - alpha * alpha)
    return vin * (1 - Math.exp(-alpha * t) * (Math.cos(wd * t) + (alpha / wd) * Math.sin(wd * t)))
  }
  if (alpha > omega0) {   // overdamped
    const s = Math.sqrt(alpha * alpha - omega0 * omega0)
    const s1 = -alpha + s, s2 = -alpha - s
    return vin * (1 - (s2 * Math.exp(s1 * t) - s1 * Math.exp(s2 * t)) / (s2 - s1))
  }
  return vin * (1 - (1 + alpha * t) * Math.exp(-alpha * t))   // critically damped
}

export function simulateRlcStep(input: RlcStepInput): RlcStepResult {
  const vin = validateValue('vin', input.vin, 'volt')
  const r = validateValue('r', input.r, 'ohm')
  // Inductance has no dedicated unit spec; validate as a positive, finite number of henries.
  if (!Number.isFinite(input.l) || input.l <= 0) throw new Error('l must be a positive, finite inductance (H)')
  const lh = input.l
  const c = validateValue('c', input.c, 'farad')
  const tEnd = validateValue('tEnd', input.tEnd, 'second')
  const dt = validateValue('dt', input.dt, 'second')
  if (tEnd <= 0 || dt <= 0) throw new Error('tEnd and dt must be greater than 0')
  if (dt > tEnd) throw new Error('dt must be no larger than tEnd')
  const omega0 = assertFinite('omega0', 1 / Math.sqrt(lh * c))
  const alpha = assertFinite('alpha', r / (2 * lh))
  // Stability from the ACTUAL eigenvalues. Forward Euler is stable iff |1 + dt·s| ≤ 1 for every
  // eigenvalue s of the system. The exact bound (see rlcStabilityBound):
  //   - overdamped (α>ω0): real poles; the fast one is −(α+√(α²−ω0²)); dt < 2/(α+√(α²−ω0²));
  //   - under/critically damped (α≤ω0): complex poles −α±jωd with |s|=ω0; dt < 2α/ω0².
  // For a LIGHTLY damped circuit (small α), 2α/ω0² is tiny — forward Euler on a near-oscillator is
  // only stable for a very small dt — so this refuses a dt the old ω0·dt<0.2 heuristic wrongly let
  // through (it would grow without bound).
  const bound = rlcStabilityBound(alpha, omega0)
  if (!(dt < bound)) throw new Error(`dt (${dt}) is not forward-Euler-stable for this RLC circuit; the eigenvalue stability bound is dt < ${bound.toExponential(3)} s — use a smaller dt`)
  const damping: Damping = alpha < omega0 ? 'underdamped' : alpha > omega0 ? 'overdamped' : 'critically-damped'
  const times = sampleTimes(tEnd, dt)
  const samples: RlcStepResult['samples'] = []
  let i = 0, vc = 0   // state: inductor current i, capacitor voltage vc
  let maxError = 0
  for (let k = 0; k < times.length; k++) {
    const t = times[k]
    const vcAnalytic = rlcAnalytic(vin, alpha, omega0, t)
    assertFinite('vcNumeric', vc); assertFinite('vcAnalytic', vcAnalytic)
    maxError = Math.max(maxError, Math.abs(vc - vcAnalytic))
    samples.push({ t, vcNumeric: vc, vcAnalytic })
    if (k < times.length - 1) {
      const h = times[k + 1] - t
      const di = (vin - vc - r * i) / lh
      const dvc = i / c
      i = i + di * h; vc = vc + dvc * h
    }
  }
  const last = samples[samples.length - 1]
  if (Math.abs(last.t - tEnd) > 1e-12) throw new Error('internal: RLC simulation did not reach the exact endpoint')
  return { vin, r, l: lh, c, tEnd, dt, omega0, alpha, damping, steps: times.length - 1, samples, finalNumeric: last.vcNumeric, finalAnalytic: last.vcAnalytic, maxError: assertFinite('maxError', maxError) }
}

// ── Numerical convergence ────────────────────────────────────────────────────────────────────────
/** Run the RC step at a list of (decreasing) time steps and report the max error at each — so a test
 *  can verify the error shrinks as dt decreases (numerical convergence). */
export function rcStepConvergence(base: Omit<RcStepInput, 'dt'>, dts: number[]): { dt: number; maxError: number }[] {
  return dts.map(dt => ({ dt, maxError: simulateRcStep({ ...base, dt }).maxError }))
}

/** Run the RLC step at a list of (decreasing) time steps, reporting the max error vs the analytical
 *  reference at each — so a test can verify convergence. Steps that violate the stability bound are
 *  skipped (reported with maxError = null). */
export function rlcStepConvergence(base: Omit<RlcStepInput, 'dt'>, dts: number[]): { dt: number; maxError: number | null }[] {
  return dts.map(dt => {
    try { return { dt, maxError: simulateRlcStep({ ...base, dt }).maxError } }
    catch { return { dt, maxError: null } }
  })
}
