import { describe, it, expect } from 'vitest'
import { simulateTran, rcChargeAnalytical, rlStepAnalytical, type TranNetlist } from '../eelab/transient'

// Delayed-step analytical references, inlined so this file loads against the base commit (which lacks
// the new exports) and each failure below is a genuine behavioural failure, not a module-load error.
const rcDelayedStep = (vHigh: number, r: number, c: number, tRise: number, t: number) =>
  t < tRise ? 0 : vHigh * (1 - Math.exp(-(t - tRise) / (r * c)))
const rlDelayedStep = (v: number, r: number, l: number, tRise: number, t: number) =>
  t < tRise ? 0 : (v / r) * (1 - Math.exp(-(t - tRise) * r / l))

/**
 * W-08 CP-028 P3 — delayed step transitions in the event grid, consistent discontinuity semantics,
 * and consistent final-state reporting (branch currents vs node voltages).
 * Base commit for the regression demonstration: b7eee56.
 *
 * DEFECT REPRODUCTIONS (each fails on b7eee56, passes on the fix):
 *  D1 grid     — a DELAYED STEP's transition instant must be a grid point. The base inserted only
 *                pulse edges, so a step whose tRise falls between regular samples was missed and the
 *                simulated voltage diverged from the analytical reference.
 *  D3 state    — the I-source branch current must be reported at the SAME instant the final node
 *                voltages were solved at (the last step's midpoint), not at tEnd. When a transition
 *                sits at tEnd, the base reported a current inconsistent with the node voltages.
 *
 * CONTROLS (pass on base too): pulse and plain RC/RL fixtures still match their analytical references.
 */

/** Series RC driven by a step source: V(step) — R — Cnode — gnd. Returns the cap-node voltage series. */
function rcDelayedStepCircuit(vHigh: number, tRise: number): TranNetlist {
  return {
    nodeCount: 2,
    elements: [
      { kind: 'V', n1: 1, n2: 0, value: 0, label: 'Vs', waveform: { kind: 'step', vLow: 0, vHigh, tRise } },
      { kind: 'R', n1: 1, n2: 2, value: 1, label: 'R' },
      { kind: 'C', n1: 2, n2: 0, value: 1, label: 'C' },
    ],
  }
}

describe('W-08 CP-028 P3 — delayed step transition is captured in the event grid (D1)', () => {
  it('[DEFECT REPRO] a delayed step whose tRise falls between regular samples matches the analytical RC', () => {
    // dt = 0.2, tEnd = 1.0 → regular grid 0.2,0.4,0.6,0.8,1.0. tRise = 0.95 falls in the LAST interval
    // and every regular midpoint is < 0.95, so on the base the step is missed entirely (v ≈ 0). The fix
    // inserts 0.95 as a grid point, so the cap charges over the final 0.05 s.
    const nl = rcDelayedStepCircuit(5, 0.95)
    const r = simulateTran(nl, { tEnd: 1, dt: 0.2 })
    const vFinal = r.samples[r.samples.length - 1].v[2]
    const analytical = rcDelayedStep(5, 1, 1, 0.95, 1.0)   // ≈ 0.2438 V
    expect(analytical).toBeGreaterThan(0.2)
    // Fix tracks the analytical to backward-Euler accuracy; base leaves the cap at ~0 V.
    expect(Math.abs(vFinal - analytical)).toBeLessThan(0.05)
    expect(vFinal).toBeGreaterThan(0.15)
  })

  it('[CONTROL] a delayed-step RL current matches the analytical reference (timing error within tolerance on both base and fix)', () => {
    // V(step) — R — L — gnd; the inductor current should rise only after tRise. A control: with this
    // tRise/dt the base's half-step timing error stays within tolerance, so it passes on base too.
    const nl: TranNetlist = {
      nodeCount: 2,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 0, label: 'Vs', waveform: { kind: 'step', vLow: 0, vHigh: 5, tRise: 0.35 } },
        { kind: 'R', n1: 1, n2: 2, value: 1, label: 'R' },
        { kind: 'L', n1: 2, n2: 0, value: 0.2, label: 'L' },
      ],
    }
    const r = simulateTran(nl, { tEnd: 1, dt: 0.1 })
    const iL = r.branchCurrents.find(b => b.kind === 'L')!
    const analytical = rlDelayedStep(5, 1, 0.2, 0.35, 1.0)
    expect(analytical).toBeGreaterThan(1)
    expect(Math.abs(iL.current - analytical)).toBeLessThan(0.2)
  })
})

describe('W-08 CP-028 P3 — branch currents are consistent with the final solved state (D3)', () => {
  it('[DEFECT REPRO] an I-source whose step transition sits at tEnd reports a current consistent with node voltages', () => {
    // I(step turning on exactly at tEnd) ∥ R to ground. Every step's midpoint is < tEnd, so the final
    // solved state has the source at vLow (0) → node voltage 0 → resistor current 0. The I-source
    // branch current must therefore also be 0. The base evaluated the source at tEnd (vHigh = 3) and
    // reported a current of 3 A that contradicts the 0 V node and the 0 A resistor current.
    const nl: TranNetlist = {
      nodeCount: 1,
      elements: [
        { kind: 'I', n1: 1, n2: 0, value: 0, label: 'Is', waveform: { kind: 'step', vLow: 0, vHigh: 3, tRise: 1.0 } },
        { kind: 'R', n1: 1, n2: 0, value: 2, label: 'R' },
      ],
    }
    const r = simulateTran(nl, { tEnd: 1, dt: 0.5 })
    const vFinal = r.samples[r.samples.length - 1].v[1]
    const iSrc = r.branchCurrents.find(b => b.kind === 'I')!
    const iRes = r.branchCurrents.find(b => b.kind === 'R')!
    expect(Math.abs(vFinal)).toBeLessThan(1e-9)           // source still off at the final solved state
    expect(Math.abs(iRes.current)).toBeLessThan(1e-9)
    expect(Math.abs(iSrc.current)).toBeLessThan(1e-9)     // base reported 3 A here (inconsistent)
  })
})

describe('W-08 CP-028 P3 — independent analytical fixtures (controls)', () => {
  it('[CONTROL] a plain (undelayed) RC charge still matches the analytical reference', () => {
    const nl = rcDelayedStepCircuit(5, 0)   // tRise = 0 → an ordinary step at t=0
    const r = simulateTran(nl, { tEnd: 1, dt: 0.02 })
    const vFinal = r.samples[r.samples.length - 1].v[2]
    expect(Math.abs(vFinal - rcChargeAnalytical(5, 1, 1, 1.0))).toBeLessThan(0.05)
  })

  it('[CONTROL] a plain RL step still matches the analytical reference', () => {
    const nl: TranNetlist = {
      nodeCount: 2,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 5, label: 'Vs' },
        { kind: 'R', n1: 1, n2: 2, value: 1, label: 'R' },
        { kind: 'L', n1: 2, n2: 0, value: 0.2, label: 'L' },
      ],
    }
    const r = simulateTran(nl, { tEnd: 1, dt: 0.02 })
    const iL = r.branchCurrents.find(b => b.kind === 'L')!
    expect(Math.abs(iL.current - rlStepAnalytical(5, 1, 0.2, 1.0))).toBeLessThan(0.1)
  })

  it('[CONTROL] the workload and finite-value guards are preserved', () => {
    const nl: TranNetlist = {
      nodeCount: 1,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 0, waveform: { kind: 'pulse', vLow: 0, vHigh: 5, tRise: 0, tWidth: 1e-7, tPeriod: 2e-7 } },
        { kind: 'R', n1: 1, n2: 0, value: 1 },
      ],
    }
    expect(() => simulateTran(nl, { tEnd: 1, dt: 1 })).toThrow(/event-expanded step count/)
  })
})
