import { describe, expect, it } from 'vitest'
import {
  simulateTran, evalWaveform, rcChargeAnalytical, rlStepAnalytical,
  type TranNetlist, type TranOptions, type SourceWaveform,
} from '../eelab/transient'
import { solveNodalDc, type Netlist } from '../eelab/nodal'

/**
 * W-08 CP-026 P2 regression tests.
 *
 * Every test here FAILS on the 01a1d22 baseline and PASSES after the corrections.
 *
 * Defects targeted:
 *   D1 — Waveform-event-aware stepping: a short pulse whose HIGH window falls entirely between
 *        two regular time samples must still be captured (an event step is inserted at tRise and
 *        tRise+tWidth so the pulse is not silently missed).
 *   D2 — Non-finite matrix entries must be rejected before Gaussian elimination.
 *   D3 — Separate voltage/current/power tolerances: the energy error must be checked against a
 *        power-appropriate tolerance, not the voltage residual tolerance.
 *   D4 — Caller-controlled bypass of DC acceptance: solveNodalDc must not accept a 'force' flag
 *        or any other mechanism that bypasses the ok verdict.
 *   D5 — Backward-Euler numerical dissipation: the energy error bound must account for BE
 *        dissipation (proportional to dt), not require near-zero error on a coarse grid.
 *   D6 — Fingerprint must bind initial conditions and branch currents.
 *   D7 — Voltage-clamped inductor with different initial currents: the final inductor current
 *        must depend on the initial condition, and the fingerprint must differ.
 *   D8 — Positive C and L values must be validated in both solvers.
 */

// ── helpers ──────────────────────────────────────────────────────────────────────────────────────

function makeRC(r = 1000, c = 1e-6, v = 5): TranNetlist {
  return { nodeCount: 1, elements: [
    { kind: 'V', n1: 1, n2: 0, value: v, label: 'Vs' },
    { kind: 'R', n1: 1, n2: 0, value: r, label: 'R' },
    { kind: 'C', n1: 1, n2: 0, value: c, label: 'C' },
  ] }
}

// ── D1: waveform-event-aware stepping ────────────────────────────────────────────────────────────

describe('W-08 CP-026 P2 — D1: short pulse between regular samples is captured', () => {
  it('a pulse whose HIGH window is entirely between two dt steps produces a non-zero peak', () => {
    // dt=1ms, pulse: tRise=0.1ms, tWidth=0.2ms, tPeriod=10ms — the HIGH window [0.1,0.3]ms
    // falls entirely between t=0 and t=1ms. Without event insertion the solver never sees the
    // HIGH level and the node voltage stays at vLow throughout.
    const nl: TranNetlist = { nodeCount: 1, elements: [
      { kind: 'V', n1: 1, n2: 0, value: 0,
        waveform: { kind: 'pulse', vLow: 0, vHigh: 5, tRise: 1e-4, tWidth: 2e-4, tPeriod: 1e-2 },
        label: 'Vpulse' },
      { kind: 'R', n1: 1, n2: 0, value: 1, label: 'R' },
    ] }
    const r = simulateTran(nl, { tEnd: 2e-3, dt: 1e-3 })
    // With event-aware stepping, at least one sample must capture the HIGH level (5 V).
    const maxV = Math.max(...r.samples.map(s => s.v[1]))
    expect(maxV).toBeGreaterThan(4)   // must have seen the HIGH level
  })

  it('the event samples land at the exact pulse edges', () => {
    const nl: TranNetlist = { nodeCount: 1, elements: [
      { kind: 'V', n1: 1, n2: 0, value: 0,
        waveform: { kind: 'pulse', vLow: 0, vHigh: 5, tRise: 5e-4, tWidth: 1e-4, tPeriod: 5e-3 },
        label: 'Vpulse' },
      { kind: 'R', n1: 1, n2: 0, value: 1, label: 'R' },
    ] }
    const r = simulateTran(nl, { tEnd: 1e-3, dt: 1e-3 })
    const times = r.samples.map(s => s.t)
    // tRise=5e-4 and tRise+tWidth=6e-4 must appear as sample times.
    expect(times.some(t => Math.abs(t - 5e-4) < 1e-15)).toBe(true)
    expect(times.some(t => Math.abs(t - 6e-4) < 1e-15)).toBe(true)
  })
})

// ── D2: non-finite matrix entries rejected ────────────────────────────────────────────────────────

describe('W-08 CP-026 P2 — D2: non-finite element values rejected before solve', () => {
  it('a resistor with NaN value is rejected', () => {
    const nl: TranNetlist = { nodeCount: 1, elements: [
      { kind: 'V', n1: 1, n2: 0, value: 5 },
      { kind: 'R', n1: 1, n2: 0, value: NaN },
    ] }
    expect(() => simulateTran(nl, { tEnd: 1e-3, dt: 1e-4 })).toThrow()
  })

  it('a resistor with Infinity value is rejected', () => {
    const nl: TranNetlist = { nodeCount: 1, elements: [
      { kind: 'V', n1: 1, n2: 0, value: 5 },
      { kind: 'R', n1: 1, n2: 0, value: Infinity },
    ] }
    expect(() => simulateTran(nl, { tEnd: 1e-3, dt: 1e-4 })).toThrow()
  })

  it('a voltage source with NaN value is rejected', () => {
    const nl: TranNetlist = { nodeCount: 1, elements: [
      { kind: 'V', n1: 1, n2: 0, value: NaN },
      { kind: 'R', n1: 1, n2: 0, value: 1000 },
    ] }
    expect(() => simulateTran(nl, { tEnd: 1e-3, dt: 1e-4 })).toThrow()
  })
})

// ── D3: separate tolerances for voltage, current, power ──────────────────────────────────────────

describe('W-08 CP-026 P2 — D3: energy error uses power-appropriate tolerance', () => {
  it('a well-charged RC circuit has a finite, bounded energy error (not rejected as too large)', () => {
    // A series RC: V→R→C. Energy conservation: delivered = dissipated_R + stored_C.
    // With backward Euler the energy error is O(dt) — it must be accepted, not thrown.
    const nl: TranNetlist = { nodeCount: 2, elements: [
      { kind: 'V', n1: 1, n2: 0, value: 5, label: 'Vs' },
      { kind: 'R', n1: 1, n2: 2, value: 1000, label: 'R' },
      { kind: 'C', n1: 2, n2: 0, value: 1e-6, label: 'C' },
    ] }
    // This must NOT throw even though the energy error is larger than TRAN_ABSTOL.
    expect(() => simulateTran(nl, { tEnd: 5e-3, dt: 1e-5 })).not.toThrow()
    const r = simulateTran(nl, { tEnd: 5e-3, dt: 1e-5 })
    expect(r.energy.error).toBeGreaterThan(0)
    expect(Number.isFinite(r.energy.error)).toBe(true)
  })
})

// ── D4: no caller-controlled bypass of DC acceptance ─────────────────────────────────────────────

describe('W-08 CP-026 P2 — D4: solveNodalDc has no bypass of the ok verdict', () => {
  it('solveNodalDc signature has no force/bypass parameter', () => {
    // The function must accept exactly one argument (the netlist).
    // If a second argument were accepted it could be used to bypass the verdict.
    expect(solveNodalDc.length).toBe(1)
  })

  it('a valid circuit always returns ok=true without any extra argument', () => {
    const nl: Netlist = { nodeCount: 1, elements: [
      { kind: 'V', n1: 1, n2: 0, value: 5 }, { kind: 'R', n1: 1, n2: 0, value: 1000 },
    ] }
    const r = solveNodalDc(nl)
    expect(r.ok).toBe(true)
    expect(r.acceptanceError).toBeLessThanOrEqual(1)
  })
})

// ── D5: backward-Euler dissipation accounted for in energy verification ───────────────────────────

describe('W-08 CP-026 P2 — D5: BE numerical dissipation is accounted for (coarse dt is accepted)', () => {
  it('a coarse-dt RC simulation does not throw due to energy error', () => {
    // With dt=τ/10 the BE energy error is ~5% of delivered — must be accepted, not thrown.
    const nl: TranNetlist = { nodeCount: 2, elements: [
      { kind: 'V', n1: 1, n2: 0, value: 5, label: 'Vs' },
      { kind: 'R', n1: 1, n2: 2, value: 1000, label: 'R' },
      { kind: 'C', n1: 2, n2: 0, value: 1e-6, label: 'C' },
    ] }
    // τ=1ms, dt=100µs (τ/10) — coarse but valid
    expect(() => simulateTran(nl, { tEnd: 5e-3, dt: 1e-4 })).not.toThrow()
  })
})

// ── D6: fingerprint binds initial conditions and branch currents ──────────────────────────────────

describe('W-08 CP-026 P2 — D6: fingerprint binds initial conditions and branch currents', () => {
  const nl: TranNetlist = { nodeCount: 1, elements: [
    { kind: 'V', n1: 1, n2: 0, value: 5, label: 'Vs' },
    { kind: 'R', n1: 1, n2: 0, value: 1000, label: 'R' },
  ] }

  it('different initial voltages produce different fingerprints', () => {
    const r1 = simulateTran(nl, { tEnd: 1e-3, dt: 1e-4 })
    const r2 = simulateTran(nl, { tEnd: 1e-3, dt: 1e-4, initialVoltages: [0, 2.5] })
    expect(r1.fingerprint).not.toBe(r2.fingerprint)
  })

  it('branch currents are present in the result', () => {
    const r = simulateTran(nl, { tEnd: 1e-3, dt: 1e-4 })
    expect(r.branchCurrents.length).toBe(nl.elements.length)
    expect(r.branchCurrents.every(b => Number.isFinite(b.current))).toBe(true)
  })
})

// ── D7: voltage-clamped inductor with different initial currents ──────────────────────────────────

describe('W-08 CP-026 P2 — D7: voltage-clamped inductor with different initial currents', () => {
  // A voltage source V directly across an inductor L (with a small series R to avoid singularity).
  // The inductor current ramps: i(t) = i0 + (V/L)·t (approximately, for small R).
  // Different i0 must produce different final currents and different fingerprints.
  const makeRL = (i0: number): [TranNetlist, TranOptions] => {
    const nl: TranNetlist = { nodeCount: 1, elements: [
      { kind: 'V', n1: 1, n2: 0, value: 5, label: 'Vs' },
      { kind: 'R', n1: 1, n2: 0, value: 0.1, label: 'R' },   // small series R
      { kind: 'L', n1: 1, n2: 0, value: 1e-3, label: 'L' },
    ] }
    const opts: TranOptions = {
      tEnd: 1e-4, dt: 1e-6,
      initialCurrents: new Map([[2, i0]]),   // element index 2 = L
    }
    return [nl, opts]
  }

  it('different initial inductor currents produce different final currents', () => {
    const [nl0, opts0] = makeRL(0)
    const [nl1, opts1] = makeRL(5)
    const r0 = simulateTran(nl0, opts0)
    const r1 = simulateTran(nl1, opts1)
    const iL0 = r0.branchCurrents.find(b => b.label === 'L')!.current
    const iL1 = r1.branchCurrents.find(b => b.label === 'L')!.current
    expect(Math.abs(iL1 - iL0)).toBeGreaterThan(1)   // 5 A difference in initial current
  })

  it('different initial currents produce different fingerprints', () => {
    const [nl0, opts0] = makeRL(0)
    const [nl1, opts1] = makeRL(5)
    const r0 = simulateTran(nl0, opts0)
    const r1 = simulateTran(nl1, opts1)
    expect(r0.fingerprint).not.toBe(r1.fingerprint)
  })
})

// ── D8: positive C and L values validated in both solvers ────────────────────────────────────────

describe('W-08 CP-026 P2 — D8: positive C and L values validated in both solvers', () => {
  it('transient solver rejects zero capacitance', () => {
    const nl: TranNetlist = { nodeCount: 1, elements: [
      { kind: 'V', n1: 1, n2: 0, value: 5 }, { kind: 'C', n1: 1, n2: 0, value: 0 },
    ] }
    expect(() => simulateTran(nl, { tEnd: 1e-3, dt: 1e-4 })).toThrow(/C value must be positive/)
  })

  it('transient solver rejects zero inductance', () => {
    const nl: TranNetlist = { nodeCount: 1, elements: [
      { kind: 'V', n1: 1, n2: 0, value: 5 }, { kind: 'L', n1: 1, n2: 0, value: 0 },
    ] }
    expect(() => simulateTran(nl, { tEnd: 1e-3, dt: 1e-4 })).toThrow(/L value must be positive/)
  })

  it('transient solver rejects negative inductance', () => {
    const nl: TranNetlist = { nodeCount: 1, elements: [
      { kind: 'V', n1: 1, n2: 0, value: 5 }, { kind: 'L', n1: 1, n2: 0, value: -1e-3 },
    ] }
    expect(() => simulateTran(nl, { tEnd: 1e-3, dt: 1e-4 })).toThrow(/L value must be positive/)
  })

  it('DC solver rejects zero inductance (L is a short in DC, but value must be positive)', () => {
    const nl: Netlist = { nodeCount: 1, elements: [
      { kind: 'V', n1: 1, n2: 0, value: 5 }, { kind: 'L', n1: 1, n2: 0, value: 0 },
    ] }
    expect(() => solveNodalDc(nl)).toThrow(/L value must be positive|finite/)
  })

  it('DC solver rejects negative capacitance', () => {
    const nl: Netlist = { nodeCount: 1, elements: [
      { kind: 'V', n1: 1, n2: 0, value: 5 }, { kind: 'C', n1: 1, n2: 0, value: -1e-6 },
    ] }
    expect(() => solveNodalDc(nl)).toThrow(/C value must be positive|finite/)
  })
})
