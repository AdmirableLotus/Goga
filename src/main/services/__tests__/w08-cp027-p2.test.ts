import { describe, it, expect } from 'vitest'
import { exactHash } from '../seclab/evidence'
import {
  simulateTran, type TranNetlist, type TranOptions,
} from '../eelab/transient'
import { runSimulation, transientModule, type TransientInput } from '../eelab/lab'

/**
 * W-08 CP-027 P2 — correct the transient energy/workload/finiteness defects.
 * Base commit for the regression demonstration: 93ef51d.
 *
 * DEFECT REPRODUCTIONS (each fails on 93ef51d, passes on the fix):
 *  D2/D3 energy  — the headline fixture: 5 V pulse across 1 Ω, tRise=0.125 s, tWidth=0.25 s, tEnd=1 s.
 *                  The base evaluated the waveform at the step ENDPOINT, so it integrated only the
 *                  0.125 s rising-edge step (3.125 J). Midpoint evaluation integrates the full 0.25 s
 *                  on-interval → exactly 6.25 J.
 *  D1 workload   — a high-frequency pulse must be rejected by the EVENT-EXPANDED count BEFORE the grid
 *                  is built; the base had no such pre-check.
 *  D3 finiteness — a derived energy that overflows to Infinity must be rejected, not returned.
 *  D5 bypass     — runSimulation no longer honours a caller-supplied tolerance override.
 *  D7 fingerprint— the fingerprint binds energy and maxResidual (base bound neither).
 */

/** The P2 fixture: a 5 V pulse source directly across a 1 Ω resistor. */
function pulseAcrossResistor(): { nl: TranNetlist; opts: TranOptions } {
  const nl: TranNetlist = {
    nodeCount: 1,
    elements: [
      { kind: 'V', n1: 1, n2: 0, value: 0, label: 'Vp',
        waveform: { kind: 'pulse', vLow: 0, vHigh: 5, tRise: 0.125, tWidth: 0.25, tPeriod: 10 } },
      { kind: 'R', n1: 1, n2: 0, value: 1, label: 'R1' },
    ],
  }
  // dt = tEnd = 1: the ONLY interior grid points come from the inserted pulse edges (0.125, 0.375),
  // so the on-interval is one exact step and the energy sum is exactly 6.25 J with no FP accumulation.
  const opts: TranOptions = { tEnd: 1, dt: 1 }
  return { nl, opts }
}

describe('W-08 CP-027 P2 — transient energy across waveform discontinuities', () => {
  it('[DEFECT REPRO] integrates a pulse across its rising AND falling edges to exactly 6.25 J', () => {
    const { nl, opts } = pulseAcrossResistor()
    const r = simulateTran(nl, opts)
    // 5 V across 1 Ω → 25 W, on for exactly 0.25 s → 6.25 J. Base (endpoint eval) gives 3.125 J.
    expect(r.energy.dissipated).toBeCloseTo(6.25, 9)
    expect(r.energy.delivered).toBeCloseTo(6.25, 9)
    // No reactive storage, so delivered must balance dissipated exactly.
    expect(r.energy.error).toBeLessThan(1e-9)
    // Exactness: these are single-step products, so the value is bit-exact 6.25.
    expect(r.energy.dissipated).toBe(6.25)
    expect(r.energy.delivered).toBe(6.25)
  })

  it('[CONTROL] a DC source over the same resistor has no discontinuity to get wrong', () => {
    // A control: a plain DC source is correct under either endpoint or midpoint evaluation, so it
    // passes on base too. It proves the test harness and energy accounting are sound; it is NOT a
    // reproduction of the discontinuity defect.
    const nl: TranNetlist = {
      nodeCount: 1,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 5, label: 'Vdc' },
        { kind: 'R', n1: 1, n2: 0, value: 1, label: 'R1' },
      ],
    }
    const r = simulateTran(nl, { tEnd: 1, dt: 0.25 })
    // 25 W for the full 1 s → 25 J.
    expect(r.energy.dissipated).toBeCloseTo(25, 9)
    expect(r.energy.delivered).toBeCloseTo(25, 9)
  })
})

describe('W-08 CP-027 P2 — event-expanded workload is enforced before the grid is built (D1)', () => {
  it('[DEFECT REPRO] rejects an excessive pulse frequency up front instead of allocating edges', () => {
    // dt = tEnd = 1 ⇒ a trivial REGULAR step count (1) that passes the old nSteps check. But the pulse
    // period is tiny, so the EVENT-EXPANDED count (2·ceil(tEnd/tPeriod)) is enormous. The fix computes
    // this analytically and throws before building the grid; the base would try to allocate it.
    const nl: TranNetlist = {
      nodeCount: 1,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 0, label: 'Vfast',
          waveform: { kind: 'pulse', vLow: 0, vHigh: 5, tRise: 0, tWidth: 1e-7, tPeriod: 2e-7 } },
        { kind: 'R', n1: 1, n2: 0, value: 1 },
      ],
    }
    // 2·ceil(1 / 2e-7) = 1e7 ≫ MAX_TRAN_STEPS (1e5).
    expect(() => simulateTran(nl, { tEnd: 1, dt: 1 })).toThrow(/event-expanded step count/)
  })

  it('[CONTROL] a reasonable pulse frequency is accepted', () => {
    const nl: TranNetlist = {
      nodeCount: 1,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 0,
          waveform: { kind: 'pulse', vLow: 0, vHigh: 5, tRise: 0, tWidth: 0.05, tPeriod: 0.1 } },
        { kind: 'R', n1: 1, n2: 0, value: 1 },
      ],
    }
    expect(() => simulateTran(nl, { tEnd: 1, dt: 0.01 })).not.toThrow()
  })
})

describe('W-08 CP-027 P2 — non-finite derived values are rejected (D3)', () => {
  it('[DEFECT REPRO] rejects a result whose derived energy overflows to Infinity', () => {
    // A finite but enormous source: v = 1e308 across 1 Ω ⇒ dissipated power (1e308)² overflows to
    // Infinity. The base returned that Infinity in the energy block; the fix rejects it.
    const nl: TranNetlist = {
      nodeCount: 1,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 1e308, label: 'Vbig' },
        { kind: 'R', n1: 1, n2: 0, value: 1 },
      ],
    }
    expect(() => simulateTran(nl, { tEnd: 1, dt: 1 })).toThrow(/non-finite/)
  })
})

describe('W-08 CP-027 P2 — caller-controlled acceptance bypass removed (D5)', () => {
  it('[DEFECT REPRO] runSimulation ignores a caller-supplied tolerance override', () => {
    const { nl, opts } = pulseAcrossResistor()
    const input: TransientInput = { netlist: nl, options: opts }
    // A malicious/careless caller tries to widen the acceptance band. The field no longer exists on
    // the options type (hence the cast); the fix pins the report tolerance to the MODULE's tolerance.
    const r = runSimulation(transientModule, input, { tolerance: 123456 } as unknown as { id?: string })
    expect(r.tolerance).toBe(transientModule.tolerance)
    expect(r.tolerance).not.toBe(123456)
  })
})

describe('W-08 CP-027 P2 — fingerprint binds energy and residuals (D7)', () => {
  it('[DEFECT REPRO] the fingerprint includes energy and maxResidual', () => {
    const { nl, opts } = pulseAcrossResistor()
    const r = simulateTran(nl, opts)
    // Recompute the fingerprint over the full documented payload INCLUDING energy + maxResidual. On
    // the base (which bound neither) this recomputation does not match r.fingerprint.
    const expected = exactHash({
      netlist: { nodeCount: nl.nodeCount, elements: nl.elements.map(e => ({ kind: e.kind, n1: e.n1, n2: e.n2, value: e.value, label: e.label ?? null, waveform: e.waveform ?? null })) },
      tEnd: opts.tEnd, dt: opts.dt, steps: r.samples.length - 1,
      initialVoltages: opts.initialVoltages ?? null,
      initialCurrents: opts.initialCurrents ? [...opts.initialCurrents.entries()].sort((a, b) => a[0] - b[0]) : null,
      samples: r.samples.map(s => ({ t: s.t, v: s.v })),
      branchCurrents: r.branchCurrents.map(b => ({ index: b.index, kind: b.kind, label: b.label ?? null, current: b.current })),
      energy: r.energy, maxResidual: r.maxResidual,
    })
    expect(r.fingerprint).toBe(expected)
  })

  it('[CONTROL] the fingerprint is deterministic across identical runs', () => {
    const a = simulateTran(...Object.values(pulseAcrossResistor()) as [TranNetlist, TranOptions])
    const b = simulateTran(...Object.values(pulseAcrossResistor()) as [TranNetlist, TranOptions])
    expect(a.fingerprint).toBe(b.fingerprint)
  })
})
