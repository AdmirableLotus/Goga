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
