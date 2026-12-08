import fs from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'
import {
  evalWaveform, simulateTran, rlcSeriesCapAnalytical, rcChargeAnalytical,
  MAX_TRAN_ELEMENTS, MAX_TRAN_MATRIX,
  type TranNetlist, type SourceWaveform,
} from '../eelab/transient'
import { solveNodalDc, type Netlist } from '../eelab/nodal'
import { transientModule, nodalDcModule, runSimulation, reproduceSimulation, isTrusted } from '../eelab/lab'

/**
 * W-08 CP-025 P1 corrections: delayed-pulse waveform, exact endpoint, parameter/derived validation,
 * zero/negative sources, bounds, nodal/lab tolerance agreement, RLC transient vs analytical, branch
 * currents + energy balance + reproducible evidence, and lab integration of transient.
 */

describe('W-08 CP-025 P1 — delayed pulse waveform (defect 1)', () => {
  const pulse: SourceWaveform = { kind: 'pulse', vLow: 0, vHigh: 5, tRise: 3, tWidth: 2, tPeriod: 4 }
  it('is LOW for the whole start delay, then periodic', () => {
    // Before the start delay tRise=3 the pulse MUST be low — the old periodic modulo wrongly
    // returned HIGH here (e.g. t=0.5 → 5).
    for (const t of [0, 0.5, 1, 2.9]) expect(evalWaveform(pulse, t)).toBe(0)
    // From tRise on: [3,5) high, [5,7) low, [7,9) high, …
    expect(evalWaveform(pulse, 3)).toBe(5)
    expect(evalWaveform(pulse, 4.9)).toBe(5)
    expect(evalWaveform(pulse, 5.1)).toBe(0)
    expect(evalWaveform(pulse, 7)).toBe(5)
  })
})

describe('W-08 CP-025 P1 — exact transient endpoint (defect 2)', () => {
  it('the final sample lands on exactly tEnd even when tEnd is not a multiple of dt', () => {
    const nl: TranNetlist = { nodeCount: 1, elements: [
      { kind: 'V', n1: 1, n2: 0, value: 5 }, { kind: 'R', n1: 1, n2: 0, value: 1000 },
    ] }
    const r = simulateTran(nl, { tEnd: 1e-3, dt: 3e-4 })   // 1e-3 / 3e-4 = 3.33…
    expect(r.samples[r.samples.length - 1].t).toBe(1e-3)
    expect(r.samples.every(s => s.t <= 1e-3 + 1e-18)).toBe(true)
  })
})

describe('W-08 CP-025 P1 — validation (defects 3, 4) ', () => {
  it('validates waveform parameters and initial conditions', () => {
    const bad: TranNetlist = { nodeCount: 1, elements: [
      { kind: 'V', n1: 1, n2: 0, value: 0, waveform: { kind: 'pulse', vLow: 0, vHigh: 5, tRise: 0, tWidth: 5, tPeriod: 2 } },
      { kind: 'R', n1: 1, n2: 0, value: 1000 },
    ] }
    expect(() => simulateTran(bad, { tEnd: 1, dt: 0.1 })).toThrow(/tWidth.*tPeriod/)
    const ok: TranNetlist = { nodeCount: 1, elements: [
      { kind: 'V', n1: 1, n2: 0, value: 5 }, { kind: 'R', n1: 1, n2: 0, value: 1000 },
    ] }
    expect(() => simulateTran(ok, { tEnd: 1e-3, dt: 1e-4, initialVoltages: [0, Number.NaN] })).toThrow(/initial voltage/)
    const badC: TranNetlist = { nodeCount: 1, elements: [
      { kind: 'V', n1: 1, n2: 0, value: 5 }, { kind: 'C', n1: 1, n2: 0, value: -1e-6 },
    ] }
    expect(() => simulateTran(badC, { tEnd: 1e-3, dt: 1e-4 })).toThrow(/C value must be positive/)
  })

  it('accepts ZERO and NEGATIVE voltage/current sources (defect 4)', () => {
    const neg: TranNetlist = { nodeCount: 1, elements: [
      { kind: 'V', n1: 1, n2: 0, value: -5 }, { kind: 'R', n1: 1, n2: 0, value: 1000 },
    ] }
    const r = simulateTran(neg, { tEnd: 1e-3, dt: 1e-4 })
    expect(r.samples[r.samples.length - 1].v[1]).toBeCloseTo(-5, 9)
    const zero: TranNetlist = { nodeCount: 1, elements: [
      { kind: 'I', n1: 0, n2: 1, value: 0 }, { kind: 'R', n1: 1, n2: 0, value: 1000 },
    ] }
    expect(() => simulateTran(zero, { tEnd: 1e-3, dt: 1e-4 })).not.toThrow()
    // DC solver likewise accepts a negative source.
    expect(solveNodalDc({ nodeCount: 1, elements: [{ kind: 'V', n1: 1, n2: 0, value: -12 }, { kind: 'R', n1: 1, n2: 0, value: 100 }] }).nodeVoltages[1]).toBeCloseTo(-12, 9)
  })
})

describe('W-08 CP-025 P1 — bounds (defect 5)', () => {
  it('bounds element count, matrix dimension and workload', () => {
    const many: TranNetlist = { nodeCount: 1, elements: Array.from({ length: MAX_TRAN_ELEMENTS + 1 }, () => ({ kind: 'R' as const, n1: 1, n2: 0, value: 1000 })) }
    expect(() => simulateTran(many, { tEnd: 1e-3, dt: 1e-4 })).toThrow(/MAX_TRAN_ELEMENTS/)
    // Too many voltage sources → matrix dimension cap (each V adds a row).
    const bigMatrix: TranNetlist = { nodeCount: 2, elements: Array.from({ length: MAX_TRAN_MATRIX }, (_, i) => ({ kind: 'V' as const, n1: 1, n2: 2, value: 1, label: `v${i}` })) }
    expect(() => simulateTran(bigMatrix, { tEnd: 1e-3, dt: 1e-4 })).toThrow(/MAX_TRAN_MATRIX/)
    // Workload cap: tiny dt over a modest circuit.
    const circuit: TranNetlist = { nodeCount: 1, elements: [{ kind: 'V', n1: 1, n2: 0, value: 5 }, { kind: 'R', n1: 1, n2: 0, value: 1000 }] }
    expect(() => simulateTran(circuit, { tEnd: 1, dt: 1e-7 })).toThrow(/MAX_TRAN_STEPS|MAX_TRAN_WORK/)
  })
})

describe('W-08 CP-025 P1 — RLC transient vs analytical (defect 8)', () => {
  it('a series V-R-L-C loop matches the analytical capacitor voltage', () => {
    // Nodes: 1 = source+, 2 = R/L junction, 3 = L/C junction (capacitor top).
    const nl: TranNetlist = { nodeCount: 3, elements: [
      { kind: 'V', n1: 1, n2: 0, value: 1, label: 'Vs' },
      { kind: 'R', n1: 1, n2: 2, value: 20, label: 'R' },
      { kind: 'L', n1: 2, n2: 3, value: 1e-3, label: 'L' },
      { kind: 'C', n1: 3, n2: 0, value: 1e-6, label: 'C' },
    ] }
    const r = simulateTran(nl, { tEnd: 5e-4, dt: 1e-7 })
    const vc = r.samples[r.samples.length - 1].v[3]
    const analytic = rlcSeriesCapAnalytical(1, 20, 1e-3, 1e-6, 5e-4)
    expect(Math.abs(vc - analytic)).toBeLessThan(0.1)
  })
})

describe('W-08 CP-025 P1 — branch currents, energy balance, reproducible evidence (defect 9)', () => {
  // SERIES R-C (the cap charges THROUGH the resistor), so energy is conserved:
  // delivered = dissipated_R + stored_C. (An ideal source directly across a cap loses half by the
  // capacitor paradox — not an accounting bug.)
  const nl: TranNetlist = { nodeCount: 2, elements: [
    { kind: 'V', n1: 1, n2: 0, value: 5, label: 'Vs' },
    { kind: 'R', n1: 1, n2: 2, value: 1000, label: 'R' },
    { kind: 'C', n1: 2, n2: 0, value: 1e-6, label: 'C' },   // τ = RC = 1 ms
  ] }
  it('records branch currents and an energy balance, and is reproducible', () => {
    const r = simulateTran(nl, { tEnd: 8e-3, dt: 1e-6 })    // 8τ — well charged
    // The capacitor is near the supply and the resistor current has decayed toward zero.
    expect(r.samples[r.samples.length - 1].v[2]).toBeCloseTo(5, 1)
    const rc = r.branchCurrents.find(b => b.label === 'R')!
    expect(Math.abs(rc.current)).toBeLessThan(1e-3)
    // Energy conservation: delivered = dissipated + Δstored (within integration error).
    expect(r.energy.delivered).toBeGreaterThan(1e-5)
    expect(r.energy.error).toBeLessThan(0.02 * r.energy.delivered)
    // Reproducible, tamper-evident fingerprint.
    const r2 = simulateTran(nl, { tEnd: 8e-3, dt: 1e-6 })
    expect(r2.fingerprint).toBe(r.fingerprint)
    const other = simulateTran({ ...nl, elements: nl.elements.map(e => e.label === 'Vs' ? { ...e, value: 6 } : e) }, { tEnd: 8e-3, dt: 1e-6 })
    expect(other.fingerprint).not.toBe(r.fingerprint)
  })
})

describe('W-08 CP-025 P1 — transient integrated into the trusted lab (defect 10)', () => {
  it('runs through the trusted registry and reproduces', () => {
    expect(isTrusted(transientModule)).toBe(true)
    const input = { netlist: { nodeCount: 1, elements: [
      { kind: 'V' as const, n1: 1, n2: 0, value: 5 }, { kind: 'R' as const, n1: 1, n2: 0, value: 1000 }, { kind: 'C' as const, n1: 1, n2: 0, value: 1e-6 },
    ] }, options: { tEnd: 5e-3, dt: 1e-5 } }
    const report = runSimulation(transientModule, input, { at: '2026-12-08T00:00:00Z' })
    expect(report.kind).toBe('transient')
    expect(report.ok).toBe(true)
    expect(reproduceSimulation(report, transientModule, input).reproducible).toBe(true)
  })

  it('transient.ts performs no I/O', () => {
    const src = fs.readFileSync(path.join(__dirname, '../eelab/transient.ts'), 'utf8')
    const imports = [...src.matchAll(/from ['"]([^'"]+)['"]/g)].map(m => m[1])
    for (const spec of imports) expect(spec, spec).not.toMatch(/^(node:)?(net|http|https|dns|child_process|dgram|tls|fs)$/)
    expect(/\bfetch\s*\(|\bexecSync\s*\(|\bspawn\s*\(/.test(src.replace(/\/\/.*$/gm, ''))).toBe(false)
  })
})

describe('W-08 CP-025 P1 — nodal/lab acceptance agree with abs+rel tolerance (defects 6,7)', () => {
  it('a large circuit: lab error equals the solver acceptanceError and both ok agree', () => {
    const nl: Netlist = { nodeCount: 1, elements: [
      { kind: 'V', n1: 1, n2: 0, value: 50_000 }, { kind: 'R', n1: 1, n2: 0, value: 5 },   // 10 kA, 500 MW
    ] }
    const raw = solveNodalDc(nl)
    const report = runSimulation(nodalDcModule, nl)
    expect(report.error).toBe(raw.acceptanceError)
    expect(report.ok).toBe(raw.ok)
    expect(raw.ok).toBe(true)
  })
})
