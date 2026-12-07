import { validateValue } from './units'

/**
 * W-06: circuit calculations and simulation for the electrical-engineering laboratory.
 *
 * Two foundational circuits, each returning both the computed result AND the closed-form analytical
 * result, so the two can be compared:
 *   - a resistor divider (a direct algebraic computation; the error vs the closed form is ~0, a
 *     numerical sanity check), and
 *   - an RC step response, integrated NUMERICALLY (forward Euler) and compared bar-for-bar against
 *     the analytical exponential v(t) = Vin·(1 − e^(−t/RC)). The integration error shrinks as the
 *     time step shrinks — the basis for the numerical-accuracy tests, and the foundation for the
 *     SPICE-style transient simulation planned later.
 *
 * Pure and offline — arithmetic over the validated inputs; no hardware, no measurement.
 */

export interface ResistorDividerInput { vin: number; r1: number; r2: number }
export interface ResistorDividerResult {
  vin: number; r1: number; r2: number
  /** Computed output voltage across R2. */
  vout: number
  /** Division ratio R2/(R1+R2). */
  ratio: number
  /** Loop current Vin/(R1+R2), amps. */
  current: number
  /** The closed-form output, computed independently, for comparison. */
  analyticalVout: number
  /** |vout − analyticalVout| — a numerical agreement check (≈ 0). */
  error: number
}

/** Resistor divider: Vout = Vin·R2/(R1+R2). Validates the components first. */
export function resistorDivider(input: ResistorDividerInput): ResistorDividerResult {
  const vin = validateValue('vin', input.vin, 'volt')
  const r1 = validateValue('r1', input.r1, 'ohm')
  const r2 = validateValue('r2', input.r2, 'ohm')
  const total = r1 + r2
  const ratio = r2 / total
  const vout = vin * ratio
  const current = vin / total
  // Independent closed form (via the loop current) for comparison.
  const analyticalVout = current * r2
  return { vin, r1, r2, vout, ratio, current, analyticalVout, error: Math.abs(vout - analyticalVout) }
}

export interface RcStepInput {
  vin: number
  r: number
  c: number
  /** How long to simulate, seconds. */
  tEnd: number
  /** Integration time step, seconds (smaller = more accurate). */
  dt: number
}
export interface RcSample { t: number; vNumeric: number; vAnalytic: number }
export interface RcStepResult {
  vin: number; r: number; c: number; tEnd: number; dt: number
  /** Time constant τ = R·C, seconds. */
  tau: number
  steps: number
  samples: RcSample[]
  finalNumeric: number
  finalAnalytic: number
  /** The largest |numeric − analytic| across all samples — the integration error. */
  maxError: number
}

/**
 * RC step response: a capacitor C charging through a resistor R from a step input Vin, starting at
 * v(0)=0. Integrated with forward Euler, dv = (Vin − v)/(R·C)·dt, and compared at each step against
 * the analytical v(t) = Vin·(1 − e^(−t/τ)). Validates inputs; requires 0 < dt ≤ tEnd.
 */
export function simulateRcStep(input: RcStepInput): RcStepResult {
  const vin = validateValue('vin', input.vin, 'volt')
  const r = validateValue('r', input.r, 'ohm')
  const c = validateValue('c', input.c, 'farad')
  const tEnd = validateValue('tEnd', input.tEnd, 'second')
  const dt = validateValue('dt', input.dt, 'second')
  if (tEnd <= 0) throw new Error('tEnd must be greater than 0')
  if (dt <= 0) throw new Error('dt must be greater than 0')
  if (dt > tEnd) throw new Error(`dt (${dt}) must be no larger than tEnd (${tEnd})`)
  const tau = r * c
  const steps = Math.floor(tEnd / dt)
  const samples: RcSample[] = []
  let v = 0
  let maxError = 0
  for (let i = 0; i <= steps; i++) {
    const t = i * dt
    const vAnalytic = vin * (1 - Math.exp(-t / tau))
    maxError = Math.max(maxError, Math.abs(v - vAnalytic))
    samples.push({ t, vNumeric: v, vAnalytic })
    // Advance (forward Euler) for the next sample.
    v = v + (vin - v) / tau * dt
  }
  const last = samples[samples.length - 1]
  return { vin, r, c, tEnd, dt, tau, steps, samples, finalNumeric: last.vNumeric, finalAnalytic: last.vAnalytic, maxError }
}
