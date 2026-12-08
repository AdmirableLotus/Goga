import { describe, expect, it } from 'vitest'
import {
  solveNodalDc, NODAL_TOLERANCE,
  type Netlist,
} from '../eelab/nodal'
import {
  nodalDcModule, runSimulation,
  registerSimModule, trustedSimModules,
} from '../eelab/lab'

/**
 * W-08 CP-024 P1 regression tests.
 *
 * Each describe block documents a defect that FAILS against eda8d3b and PASSES after the fix.
 *
 *   D1 — Absolute PIVOT_THRESHOLD=1e-12 falsely flags a 10 TΩ resistor (G=1e-13) as singular.
 *   D2 — units.ts ohm max=1e12 rejects a 2 TΩ resistor (value > max).
 *   D3 — NodalDcResult has no kvlResiduals / kvlError fields.
 *   D4 — NodalDcResult has no powerDelivered / powerDissipated / powerError fields.
 *   D5 — Registry not sealed: trustedSimModules() returns the live array (mutable).
 *   D6 — NodalDcResult.ok uses strict < NODAL_TOLERANCE; SimulationReport.ok uses <=.
 */

// ── D1: absolute pivot threshold rejects a 10 TΩ resistor (G = 1e-13 < 1e-12) ──────────────────
describe('W-08 CP-024 D1: scale-aware pivot — 10 TΩ resistor (G=1e-13) is not singular', () => {
  // After D2 fix raises the ohm max, a 10 TΩ resistor passes validation.
  // The 1×1 G-matrix has pivot = 1e-13 < old PIVOT_THRESHOLD (1e-12) → old code throws singular.
  // A relative threshold (|pivot| / max_row_entry < eps) correctly identifies it as non-singular.

  it('I=0.1pA into 10 TΩ: solves without throwing singular (D1)', () => {
    const nl: Netlist = {
      nodeCount: 1,
      elements: [
        { kind: 'I', n1: 0, n2: 1, value: 1e-13 },   // 0.1 pA
        { kind: 'R', n1: 1, n2: 0, value: 1e13 },     // 10 TΩ — G=1e-13 < old threshold
      ],
    }
    // Analytical: V = 1e-13 × 1e13 = 1 V.
    const r = solveNodalDc(nl)
    expect(r.ok).toBe(true)
    expect(r.nodeVoltages[1]).toBeCloseTo(1, 4)
    expect(r.kclError).toBeLessThan(NODAL_TOLERANCE)
  })
})

// ── D2: units.ts ohm max=1e12 rejects a 2 TΩ resistor ───────────────────────────────────────────
describe('W-08 CP-024 D2: extended resistance range — 2 TΩ resistor accepted after raising ohm max', () => {
  it('2 TΩ resistor (2e12 Ω) is accepted and solved correctly (D2)', () => {
    // Old max=1e12: validateValue throws "out of range" for value=2e12 > 1e12.
    // After fix (max raised to 1e15): accepted. V = 1e-12 × 2e12 = 2 V.
    const nl: Netlist = {
      nodeCount: 1,
      elements: [
        { kind: 'I', n1: 0, n2: 1, value: 1e-12 },
        { kind: 'R', n1: 1, n2: 0, value: 2e12 },   // 2 TΩ — rejected by old max=1e12
      ],
    }
    const r = solveNodalDc(nl)
    expect(r.ok).toBe(true)
    expect(r.nodeVoltages[1]).toBeCloseTo(2, 6)
  })
})

// ── D3: KVL verification missing from NodalDcResult ──────────────────────────────────────────────
describe('W-08 CP-024 D3: KVL loop verification in NodalDcResult', () => {
  it('result carries kvlResiduals and kvlError fields (D3)', () => {
    const nl: Netlist = {
      nodeCount: 2,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 10 },
        { kind: 'R', n1: 1, n2: 2, value: 1_000 },
        { kind: 'R', n1: 2, n2: 0, value: 1_000 },
      ],
    }
    const r = solveNodalDc(nl) as any
    expect(r).toHaveProperty('kvlResiduals')
    expect(r).toHaveProperty('kvlError')
    expect(typeof r.kvlError).toBe('number')
    expect(r.kvlError).toBeLessThan(NODAL_TOLERANCE)
  })

  it('KVL residual is near zero for a series loop (D3)', () => {
    const nl: Netlist = {
      nodeCount: 2,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 12 },
        { kind: 'R', n1: 1, n2: 2, value: 1_000 },
        { kind: 'R', n1: 2, n2: 0, value: 2_000 },
      ],
    }
    const r = solveNodalDc(nl) as any
    expect(r.kvlError).toBeLessThan(NODAL_TOLERANCE)
  })
})

// ── D4: power-balance verification missing from NodalDcResult ────────────────────────────────────
describe('W-08 CP-024 D4: power-balance verification in NodalDcResult', () => {
  it('result carries powerDelivered, powerDissipated and powerError fields (D4)', () => {
    const nl: Netlist = {
      nodeCount: 1,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 10 },
        { kind: 'R', n1: 1, n2: 0, value: 1_000 },
      ],
    }
    const r = solveNodalDc(nl) as any
    expect(r).toHaveProperty('powerDelivered')
    expect(r).toHaveProperty('powerDissipated')
    expect(r).toHaveProperty('powerError')
    expect(typeof r.powerError).toBe('number')
  })

  it('P_source = P_resistors for V=10V, R=1kΩ (D4)', () => {
    const nl: Netlist = {
      nodeCount: 1,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 10 },
        { kind: 'R', n1: 1, n2: 0, value: 1_000 },
      ],
    }
    const r = solveNodalDc(nl) as any
    expect(r.powerDelivered).toBeCloseTo(0.1, 9)
    expect(r.powerDissipated).toBeCloseTo(0.1, 9)
    expect(r.powerError).toBeLessThan(NODAL_TOLERANCE)
  })

  it('power balance holds for a voltage divider (D4)', () => {
    const nl: Netlist = {
      nodeCount: 2,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 12 },
        { kind: 'R', n1: 1, n2: 2, value: 1_000 },
        { kind: 'R', n1: 2, n2: 0, value: 2_000 },
      ],
    }
    const r = solveNodalDc(nl) as any
    // I=4mA; P=12×4mA=48mW
    expect(r.powerDelivered).toBeCloseTo(48e-3, 9)
    expect(r.powerDissipated).toBeCloseTo(48e-3, 9)
    expect(r.powerError).toBeLessThan(NODAL_TOLERANCE)
  })

  it('power balance holds for a current source circuit (D4)', () => {
    const nl: Netlist = {
      nodeCount: 1,
      elements: [
        { kind: 'I', n1: 0, n2: 1, value: 2e-3 },
        { kind: 'R', n1: 1, n2: 0, value: 5_000 },
      ],
    }
    const r = solveNodalDc(nl) as any
    expect(r.powerError).toBeLessThan(NODAL_TOLERANCE)
    expect(Math.abs(r.powerDelivered - r.powerDissipated)).toBeLessThan(NODAL_TOLERANCE)
  })
})

// ── D5: trustedSimModules() returns live array — mutating it grows the registry ──────────────────
describe('W-08 CP-024 D5: trustedSimModules snapshot is immutable', () => {
  it('mutating the trustedSimModules() result does not affect the registry (D5)', () => {
    const snap = trustedSimModules()
    const before = snap.length
    snap.push({ kind: 'injected', title: 'x', tolerance: 1, simulate: () => ({ payload: {}, error: 0 }) })
    expect(trustedSimModules().length).toBe(before)
  })
})

// ── D6: NodalDcResult.ok uses strict < while SimulationReport.ok uses <= ─────────────────────────
describe('W-08 CP-024 D6: ok consistency — NodalDcResult.ok and SimulationReport.ok agree', () => {
  it('both ok fields are true for a well-conditioned circuit (D6)', () => {
    const nl: Netlist = {
      nodeCount: 1,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 5 },
        { kind: 'R', n1: 1, n2: 0, value: 1_000 },
      ],
    }
    const raw = solveNodalDc(nl)
    const report = runSimulation(nodalDcModule, nl)
    expect(raw.ok).toBe(true)
    expect(report.ok).toBe(true)
    expect(report.ok).toBe(raw.ok)
  })

  it('CP-025: lab acceptance IS the solver acceptanceError, agreeing even on a large circuit', () => {
    // A high-voltage/high-current circuit: an absolute-only 1e-9 power tolerance would have made the
    // lab report and the DC solver disagree. The shared abs+rel acceptanceError keeps them identical.
    expect(NODAL_TOLERANCE).toBe(1e-9)                 // legacy constant still exported
    expect(nodalDcModule.tolerance).toBe(1)            // tolerance is now the normalised bound
    const big: Netlist = { nodeCount: 1, elements: [
      { kind: 'V', n1: 1, n2: 0, value: 100_000 },
      { kind: 'R', n1: 1, n2: 0, value: 10 },          // I = 10 kA, P = 1 GW
    ] }
    const raw = solveNodalDc(big)
    const report = runSimulation(nodalDcModule, big)
    expect(report.error).toBe(raw.acceptanceError)     // lab error IS the solver's acceptance error
    expect(report.ok).toBe(raw.ok)                     // they agree
    expect(raw.ok).toBe(true)
  })
})
