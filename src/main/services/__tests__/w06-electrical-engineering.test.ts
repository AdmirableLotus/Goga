import fs from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'
import { validateValue, parseSi } from '../eelab/units'
import { resistorDivider, simulateRcStep } from '../eelab/circuits'
import {
  runSimulation, reproduceSimulation, computeSimFingerprint, registerSimModule, isTrusted,
  resistorDividerModule, rcStepModule, type SimModule,
} from '../eelab/lab'

/**
 * W-06 acceptance: the electrical-engineering laboratory. Reuses the W-05 trusted-evidence
 * architecture (exactHash, trusted registry, reproducible + tamper-evident reports). Pure, offline
 * arithmetic — no hardware, no measurement. Covers resistor-divider and RC-step simulation, unit and
 * component-value validation, comparison against analytical results, reproducibility, and invalid
 * inputs / numerical accuracy.
 */

describe('W-06 unit & component-value validation', () => {
  it('accepts physical values and rejects NaN / infinity / out-of-range', () => {
    expect(validateValue('r', 10_000, 'ohm')).toBe(10_000)
    expect(validateValue('v', -5, 'volt')).toBe(-5)          // voltage may be negative
    expect(() => validateValue('r', 0, 'ohm')).toThrow(/positive/)
    expect(() => validateValue('r', -1, 'ohm')).toThrow(/positive/)
    expect(() => validateValue('c', NaN, 'farad')).toThrow(/finite/)
    expect(() => validateValue('c', Infinity, 'farad')).toThrow(/finite/)
    expect(() => validateValue('c', 1e9, 'farad')).toThrow(/out of range/)
    expect(() => validateValue('dt', -1, 'second')).toThrow(/out of range|finite/)
  })

  it('parses SI-suffixed values', () => {
    expect(parseSi('4.7k')).toBe(4700)
    expect(parseSi('10u')).toBeCloseTo(1e-5, 18)
    expect(parseSi('2.2M')).toBe(2_200_000)
    expect(parseSi('100')).toBe(100)
    expect(parseSi(3300)).toBe(3300)
    expect(() => parseSi('abc')).toThrow(/cannot parse/)
    expect(() => parseSi('10x')).toThrow(/cannot parse/)
  })
})

describe('W-06 resistor divider', () => {
  it('computes Vout = Vin·R2/(R1+R2) and agrees with the closed form', () => {
    const r = resistorDivider({ vin: 10, r1: 10_000, r2: 10_000 })
    expect(r.vout).toBeCloseTo(5, 12)
    expect(r.ratio).toBeCloseTo(0.5, 12)
    expect(r.current).toBeCloseTo(10 / 20_000, 15)
    expect(r.error).toBeLessThan(1e-9)
    const r2 = resistorDivider({ vin: 12, r1: 1_000, r2: 2_000 })
    expect(r2.vout).toBeCloseTo(8, 12)
  })

  it('validates its components', () => {
    expect(() => resistorDivider({ vin: 10, r1: 0, r2: 10 })).toThrow(/positive/)
    expect(() => resistorDivider({ vin: NaN, r1: 10, r2: 10 })).toThrow(/finite/)
  })
})

describe('W-06 RC step response — simulation vs analytical & numerical accuracy', () => {
  it('converges to the analytical exponential, and the error shrinks with the time step', () => {
    const base = { vin: 5, r: 1_000, c: 1e-6, tEnd: 5e-3 }   // tau = 1 ms, simulate 5 tau
    const coarse = simulateRcStep({ ...base, dt: 5e-4 })
    const fine = simulateRcStep({ ...base, dt: 1e-6 })
    expect(coarse.tau).toBeCloseTo(1e-3, 15)
    // After 5 tau the analytical response is ~99.3% of Vin.
    expect(fine.finalAnalytic).toBeCloseTo(5 * (1 - Math.exp(-5)), 9)
    // Finer integration is more accurate.
    expect(fine.maxError).toBeLessThan(coarse.maxError)
    expect(fine.maxError).toBeLessThan(0.02)
    // The fine numeric final value is close to the analytical one.
    expect(fine.finalNumeric).toBeCloseTo(fine.finalAnalytic, 2)
  })

  it('rejects invalid simulation inputs', () => {
    expect(() => simulateRcStep({ vin: 5, r: 1_000, c: 1e-6, tEnd: 1e-3, dt: 2e-3 })).toThrow(/no larger than tEnd/)
    expect(() => simulateRcStep({ vin: 5, r: 0, c: 1e-6, tEnd: 1e-3, dt: 1e-6 })).toThrow(/positive/)
    expect(() => simulateRcStep({ vin: 5, r: 1_000, c: NaN, tEnd: 1e-3, dt: 1e-6 })).toThrow(/finite/)
    expect(() => simulateRcStep({ vin: 5, r: 1_000, c: 1e-6, tEnd: 1e-3, dt: 0 })).toThrow(/positive|greater than 0|out of range/)
  })
})

describe('W-06 the lab — trusted, reproducible, tamper-evident (reuses the W-05 evidence core)', () => {
  const dividerIn = { vin: 10, r1: 4_700, r2: 10_000 }
  const rcIn = { vin: 5, r: 1_000, c: 1e-6, tEnd: 5e-3, dt: 1e-6 }

  it('runs a registered module to a reproducible report with an analytical verdict', () => {
    const report = runSimulation(resistorDividerModule, dividerIn, { at: '2026-12-02T00:00:00Z' })
    expect(report.kind).toBe('resistor-divider')
    expect(report.payload.vout).toBeCloseTo(10 * 10_000 / 14_700, 10)
    expect(report.ok).toBe(true)                      // error within tolerance
    expect(computeSimFingerprint(report, dividerIn)).toBe(report.reportFingerprint)
    expect(reproduceSimulation(report, resistorDividerModule, dividerIn).reproducible).toBe(true)
    // Independent of id/time.
    const later = runSimulation(resistorDividerModule, dividerIn, { at: '2027-06-06T00:00:00Z' })
    expect(later.reportFingerprint).toBe(report.reportFingerprint)
  })

  it('flags ok=false when the simulation does not meet the tolerance', () => {
    const coarse = runSimulation(rcStepModule, { ...rcIn, dt: 1e-3 })   // coarse → large error
    expect(coarse.error).toBeGreaterThan(coarse.tolerance)
    expect(coarse.ok).toBe(false)
    const fine = runSimulation(rcStepModule, rcIn)
    expect(fine.ok).toBe(true)
  })

  it('detects tampering with a stored report', () => {
    const report = runSimulation(resistorDividerModule, dividerIn)
    const tampered = structuredClone(report)
    tampered.payload.vout = 999
    expect(computeSimFingerprint(tampered, dividerIn)).not.toBe(tampered.reportFingerprint)
    expect(reproduceSimulation(tampered, resistorDividerModule, dividerIn).reasons.join(' ')).toMatch(/tamper|altered/i)
    const t2 = structuredClone(report); t2.ok = !t2.ok
    expect(reproduceSimulation(t2, resistorDividerModule, dividerIn).reproducible).toBe(false)
  })

  it('runs ONLY registered modules and refuses an unregistered one', () => {
    expect(isTrusted(resistorDividerModule)).toBe(true)
    expect(isTrusted(rcStepModule)).toBe(true)
    const rogue: SimModule = { kind: 'rogue', title: 'x', tolerance: 1, simulate: () => ({ payload: {}, error: 0 }) }
    expect(isTrusted(rogue)).toBe(false)
    expect(() => runSimulation(rogue, {})).toThrow(/not a registered, trusted module/)
    expect(() => registerSimModule({ kind: 'resistor-divider', title: 'impostor', tolerance: 1, simulate: () => ({ payload: {}, error: 0 }) })).toThrow(/already registered/)
  })

  it('does not reproduce against a different input', () => {
    const report = runSimulation(resistorDividerModule, dividerIn)
    expect(reproduceSimulation(report, resistorDividerModule, { ...dividerIn, r2: 20_000 }).reproducible).toBe(false)
  })

  it('reuses the W-05 evidence core and performs no IO (offline, a guard not containment)', () => {
    const dir = path.join(__dirname, '../eelab')
    const labSrc = fs.readFileSync(path.join(dir, 'lab.ts'), 'utf8')
    expect(labSrc).toMatch(/from '\.\.\/seclab\/evidence'/)   // genuinely reuses the W-05 core
    for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.ts'))) {
      const src = fs.readFileSync(path.join(dir, file), 'utf8')
      const imports = [...src.matchAll(/from ['"]([^'"]+)['"]/g)].map(m => m[1])
      for (const spec of imports) {
        expect(spec, `${file} imports ${spec}`).not.toMatch(/^(node:)?(net|http|https|dns|child_process|dgram|tls)$|node-fetch|axios|undici|\.\.\/broker|\.\.\/trading|alpaca/i)
      }
      expect(/\bfetch\s*\(|\bexecSync\s*\(|\bspawn\s*\(/.test(src.replace(/\/\/.*$/gm, '')), `${file} performs IO`).toBe(false)
    }
  })
})

import {
  simulateRcStep as rcStep, simulateRcDischarge, simulateRlcStep, resistorNetwork, seriesKirchhoff,
  rcStepConvergence, MAX_STEPS,
} from '../eelab/circuits'
import {
  gates, truthTable, halfAdder, fullAdder, rippleAdd, binaryAdd, bitsToUint, uintToBits,
  MAX_TT_INPUTS, MAX_BITS, type Bit,
} from '../eelab/digital'

// ── CP-021 circuit robustness (defects 1–5) ───────────────────────────────────────────────────────
describe('W-06 CP-021 circuit robustness', () => {
  it('enforces a maximum step count (resource limit)', () => {
    // tau = 1e6 s (so dt is stable), tEnd/dt = 1e9 steps > MAX_STEPS → refused.
    expect(() => rcStep({ vin: 5, r: 1e6, c: 1, tEnd: 1, dt: 1e-9 })).toThrow(/over the limit/)
    expect(MAX_STEPS).toBeGreaterThan(0)
  })

  it('refuses an unstable forward-Euler step (dt >= 2·RC)', () => {
    // tau = 1e-3; dt = 3e-3 >= 2·tau and < tEnd → unstable → refused.
    expect(() => rcStep({ vin: 5, r: 1_000, c: 1e-6, tEnd: 1e-2, dt: 3e-3 })).toThrow(/unstable/)
  })

  it('reaches the EXACT requested endpoint even when tEnd is not a multiple of dt', () => {
    const r = rcStep({ vin: 5, r: 1e4, c: 1e-6, tEnd: 1e-2, dt: 3e-3 })   // tau=1e-2, stable; 1e-2/3e-3 not integer
    expect(r.samples[r.samples.length - 1].t).toBeCloseTo(1e-2, 15)
    expect(r.finalNumeric).toBe(r.samples[r.samples.length - 1].vNumeric)
  })

  it('validates derived values (all finite)', () => {
    const r = rcStep({ vin: 5, r: 1_000, c: 1e-6, tEnd: 5e-3, dt: 1e-5 })
    expect(Number.isFinite(r.tau)).toBe(true)
    expect(r.samples.every(s => Number.isFinite(s.vNumeric) && Number.isFinite(s.vAnalytic))).toBe(true)
    expect(Number.isFinite(r.maxError)).toBe(true)
  })

  it('converges as the time step decreases', () => {
    const conv = rcStepConvergence({ vin: 5, r: 1_000, c: 1e-6, tEnd: 5e-3 }, [1e-3, 5e-4, 1e-4, 1e-5])
    for (let i = 1; i < conv.length; i++) expect(conv[i].maxError).toBeLessThan(conv[i - 1].maxError)
  })
})

// ── CP-021 new circuits (defects 6–7) vs analytical references ────────────────────────────────────
describe('W-06 CP-021 resistor networks, Kirchhoff, RC discharge, RLC', () => {
  it('resistor networks (series & parallel) match the analytical reference', () => {
    const s = resistorNetwork({ mode: 'series', resistors: [100, 220, 330] })
    expect(s.equivalent).toBeCloseTo(650, 9)
    expect(s.error).toBeLessThan(1e-9)
    const p = resistorNetwork({ mode: 'parallel', resistors: [1_000, 1_000] })
    expect(p.equivalent).toBeCloseTo(500, 9)
    expect(p.error).toBeLessThan(1e-9)
  })

  it("Kirchhoff's voltage law holds for a series loop (KVL residual ~ 0)", () => {
    const k = seriesKirchhoff({ vin: 12, resistors: [1_000, 2_000, 3_000] })
    expect(k.current).toBeCloseTo(12 / 6_000, 15)
    expect(Math.abs(k.kvlResidual)).toBeLessThan(1e-9)
    expect(k.drops.reduce((a, d) => a + d, 0)).toBeCloseTo(12, 9)
  })

  it('RC discharge decays toward 0 and matches the analytical exponential', () => {
    const d = simulateRcDischarge({ v0: 5, r: 1_000, c: 1e-6, tEnd: 5e-3, dt: 1e-6 })   // tau=1ms
    expect(d.finalAnalytic).toBeCloseTo(5 * Math.exp(-5), 6)
    expect(d.finalNumeric).toBeCloseTo(d.finalAnalytic, 2)
    expect(d.maxError).toBeLessThan(0.02)
  })

  it('series RLC step (underdamped & overdamped) matches the analytical reference', () => {
    const under = simulateRlcStep({ vin: 1, r: 20, l: 1e-3, c: 1e-6, tEnd: 5e-4, dt: 1e-7 })
    expect(under.damping).toBe('underdamped')
    expect(under.maxError).toBeLessThan(0.1)
    // Overdamped: the fast pole ≈ 2α is large, so a small, eigenvalue-stable dt is required.
    const over = simulateRlcStep({ vin: 1, r: 5_000, l: 1e-3, c: 1e-6, tEnd: 5e-3, dt: 2e-8 })
    expect(over.damping).toBe('overdamped')
    expect(over.maxError).toBeLessThan(0.1)
    // An eigenvalue-unstable dt for the same overdamped circuit is refused.
    expect(() => simulateRlcStep({ vin: 1, r: 5_000, l: 1e-3, c: 1e-6, tEnd: 5e-3, dt: 1e-6 })).toThrow(/stable RLC/)
  })
})

// ── Bounded digital-logic laboratory ──────────────────────────────────────────────────────────────
describe('W-06 digital logic — gates, truth tables, adders, binary arithmetic', () => {
  it('Boolean gates compute correctly', () => {
    expect([gates.and(1, 1), gates.and(1, 0)]).toEqual([1, 0])
    expect([gates.or(0, 0), gates.or(0, 1)]).toEqual([0, 1])
    expect([gates.xor(1, 1), gates.xor(1, 0)]).toEqual([0, 1])
    expect([gates.nand(1, 1), gates.nor(0, 0), gates.xnor(1, 1), gates.not(0)]).toEqual([0, 1, 1, 1])
  })

  it('truth tables enumerate all input combinations and are bounded', () => {
    const tt = truthTable((a, b) => gates.and(a, b), 2)
    expect(tt).toHaveLength(4)
    expect(tt.find(r => r.inputs.join('') === '11')!.output).toBe(1)
    expect(tt.filter(r => r.output === 1)).toHaveLength(1)
    expect(() => truthTable(a => a, MAX_TT_INPUTS + 1)).toThrow(/arity/)
  })

  it('half and full adders are correct', () => {
    expect(halfAdder(1, 1)).toEqual({ sum: 0, carry: 1 })
    expect(halfAdder(1, 0)).toEqual({ sum: 1, carry: 0 })
    expect(fullAdder(1, 1, 1)).toEqual({ sum: 1, carry: 1 })
    expect(fullAdder(1, 0, 1)).toEqual({ sum: 0, carry: 1 })
  })

  it('ripple-carry / binary addition matches integer arithmetic, with overflow and bounds', () => {
    const r = binaryAdd(5, 6, 4)   // 0101 + 0110 = 1011 = 11
    expect(r.sum).toBe(11)
    expect(r.analyticalSum).toBe(11)
    expect(r.error).toBe(0)
    expect(r.overflow).toBe(false)
    const ov = binaryAdd(15, 1, 4)  // 1111 + 0001 → wraps to 0, carry out
    expect(ov.sum).toBe(0)
    expect(ov.overflow).toBe(true)
    expect(ov.analyticalSum).toBe(0)
    // bits round-trip and bounds.
    const bits: Bit[] = uintToBits(13, 4)
    expect(bitsToUint(bits)).toBe(13)
    expect(rippleAdd(uintToBits(3, 4), uintToBits(4, 4)).sum).toEqual(uintToBits(7, 4))
    expect(() => uintToBits(16, 4)).toThrow(/does not fit/)
    expect(() => uintToBits(1, MAX_BITS + 1)).toThrow(/width/)
  })
})
