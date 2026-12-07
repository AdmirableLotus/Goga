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
  rcStepConvergence, rlcStepConvergence, rlcStabilityBound, MAX_STEPS,
} from '../eelab/circuits'
import { registerSimModule, APPROVED_SIM_KINDS } from '../eelab/lab'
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
    expect(() => simulateRlcStep({ vin: 1, r: 5_000, l: 1e-3, c: 1e-6, tEnd: 5e-3, dt: 1e-6 })).toThrow(/stability bound|forward-Euler-stable/)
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

// ── CP-022 engineering corrections ────────────────────────────────────────────────────────────────
describe('W-06 CP-022 unsigned 32-bit arithmetic', () => {
  it('converts the full unsigned 32-bit range correctly (bit 31 and all-ones)', () => {
    expect(bitsToUint(uintToBits(0x80000000, 32))).toBe(0x80000000)   // 2147483648 (bit 31)
    expect(bitsToUint(uintToBits(0xFFFFFFFF, 32))).toBe(0xFFFFFFFF)   // 4294967295
    expect(uintToBits(0x80000000, 32)[31]).toBe(1)
    expect(uintToBits(0x80000000, 32).slice(0, 31).every(b => b === 0)).toBe(true)
    for (const v of [0, 1, 255, 0x7FFFFFFF, 0x80000000, 0xFFFFFFFE, 0xFFFFFFFF]) {
      expect(bitsToUint(uintToBits(v, 32))).toBe(v)
    }
  })

  it('maximum-width addition: carry, overflow and wraparound', () => {
    const a = binaryAdd(0x80000000, 0x80000000, 32)   // 2^31 + 2^31 = 2^32 → wraps to 0
    expect(a.sum).toBe(0)
    expect(a.carryOut).toBe(1)
    expect(a.overflow).toBe(true)
    expect(a.analyticalSum).toBe(0)
    expect(a.error).toBe(0)
    const b = binaryAdd(0xFFFFFFFF, 1, 32)            // all-ones + 1 → 0, carry out
    expect(b.sum).toBe(0)
    expect(b.overflow).toBe(true)
    const c = binaryAdd(0xFFFFFFFF, 0xFFFFFFFF, 32)   // → 0xFFFFFFFE, carry out
    expect(c.sum).toBe(0xFFFFFFFE)
    expect(c.carryOut).toBe(1)
    expect(c.error).toBe(0)
    const d = binaryAdd(0x12345678, 0x00000001, 32)   // no overflow
    expect(d.sum).toBe(0x12345679)
    expect(d.overflow).toBe(false)
    // Ripple-carry at full width agrees with integer arithmetic.
    expect(bitsToUint(rippleAdd(uintToBits(0xFFFFFFFF, 32), uintToBits(0xFFFFFFFF, 32)).sum)).toBe(0xFFFFFFFE)
  })
})

describe('W-06 CP-022 RLC stability (actual eigenvalues, incl. lightly damped) & convergence', () => {
  it('computes the eigenvalue stability bound and refuses an unstable lightly-damped dt', () => {
    // Underdamped bound = 2α/ω0². R=2, L=1e-3, C=1e-6 → α=1000, ω0≈31623 → bound ≈ 2e-6 s.
    const alpha = 2 / (2 * 1e-3), omega0 = 1 / Math.sqrt(1e-3 * 1e-6)
    const bound = rlcStabilityBound(alpha, omega0)
    expect(bound).toBeCloseTo((2 * alpha) / (omega0 * omega0), 12)
    // dt = 5e-6 would pass the old ω0·dt<0.2 heuristic (ω0·dt≈0.16) but is UNSTABLE here → refused.
    expect(() => simulateRlcStep({ vin: 1, r: 2, l: 1e-3, c: 1e-6, tEnd: 1e-3, dt: 5e-6 })).toThrow(/stability bound|forward-Euler-stable/)
    // A dt below the bound runs and stays accurate.
    const ok = simulateRlcStep({ vin: 1, r: 2, l: 1e-3, c: 1e-6, tEnd: 1e-3, dt: 2e-7 })
    expect(ok.damping).toBe('underdamped')
    expect(ok.maxError).toBeLessThan(0.1)
  })

  it('the overdamped bound uses the fast real pole', () => {
    const alpha = 5000 / (2 * 1e-3), omega0 = 1 / Math.sqrt(1e-3 * 1e-6)   // α≈2.5e6 > ω0
    expect(rlcStabilityBound(alpha, omega0)).toBeCloseTo(2 / (alpha + Math.sqrt(alpha * alpha - omega0 * omega0)), 18)
  })

  it('converges against the analytical RLC reference as dt decreases', () => {
    const conv = rlcStepConvergence({ vin: 1, r: 20, l: 1e-3, c: 1e-6, tEnd: 5e-4 }, [1e-6, 5e-7, 2e-7, 1e-7])
    const errs = conv.map(c => c.maxError).filter((e): e is number => e !== null)
    expect(errs.length).toBeGreaterThanOrEqual(3)
    for (let i = 1; i < errs.length; i++) expect(errs[i]).toBeLessThanOrEqual(errs[i - 1])
  })
})

describe('W-06 CP-022 immutable EE modules + approved registration', () => {
  it('freezes registered modules and restricts registration to approved kinds', () => {
    expect(Object.isFrozen(resistorDividerModule)).toBe(true)
    expect(Object.isFrozen(rcStepModule)).toBe(true)
    expect(() => { (resistorDividerModule as { simulate: unknown }).simulate = () => ({ payload: {}, error: 0 }) }).toThrow()
    expect(APPROVED_SIM_KINDS.has('resistor-divider')).toBe(true)
    expect(APPROVED_SIM_KINDS.has('malware-sim')).toBe(false)
    expect(() => registerSimModule({ kind: 'malware-sim', title: 'x', tolerance: 1, simulate: () => ({ payload: {}, error: 0 }) })).toThrow(/not an approved kind/)
    expect(() => registerSimModule({ kind: 'resistor-divider', title: 'impostor', tolerance: 1, simulate: () => ({ payload: {}, error: 0 }) })).toThrow(/already registered/)
  })
})

// ── CP-023 W-06 engineering corrections ──────────────────────────────────────────────────────────
import {
  dffNext, makeDff, counterNext, makeCounter, counterReference,
  mux, muxReference, MAX_MUX_SEL_BITS,
  makeFsm, fsmNext, fsmOutput, fsmTrace, seqDetectorFsm,
} from '../eelab/hardware'
import { EE_MODULES } from '../eelab/lab'
import { bitsToUint, uintToBits } from '../eelab/digital'

describe('W-06 CP-023 EE_MODULES is immutable (sealed allowlist)', () => {
  it('EE_MODULES is a frozen ReadonlyArray — push/splice are absent or throw', () => {
    expect(Object.isFrozen(EE_MODULES)).toBe(true)
    // TypeScript type is ReadonlyArray so push is not callable; at runtime the array is frozen.
    expect(() => { (EE_MODULES as any).push({ kind: 'injected', simulate: () => ({}) }) }).toThrow()
  })

  it('EE_MODULES contains exactly the six approved modules (W-06); W-08 adds nodal-dc', () => {
    const kinds = EE_MODULES.map(m => m.kind).sort()
    expect(kinds).toContain('rc-discharge')
    expect(kinds).toContain('rc-step')
    expect(kinds).toContain('resistor-divider')
    expect(kinds).toContain('resistor-network')
    expect(kinds).toContain('rlc-step')
    expect(kinds).toContain('series-kirchhoff')
  })
})

describe('W-06 CP-023 digital hardware lab — D flip-flop register', () => {
  it('captures D on clock edge when en=1, holds when en=0', () => {
    const s0 = makeDff(4)
    const d: [0,1,0,1] = [0,1,0,1]
    const s1 = dffNext(s0, d, 0, 1)   // en=1: capture D
    expect(s1.q).toEqual([0,1,0,1])
    const s2 = dffNext(s1, [1,1,1,1] as any, 0, 0)   // en=0: hold
    expect(s2.q).toEqual([0,1,0,1])
  })

  it('synchronous reset clears all bits regardless of D and en', () => {
    const s = makeDff(8)
    const loaded = dffNext(s, Array(8).fill(1) as any, 0, 1)
    expect(loaded.q.every(b => b === 1)).toBe(true)
    const reset = dffNext(loaded, Array(8).fill(1) as any, 1, 1)
    expect(reset.q.every(b => b === 0)).toBe(true)
  })

  it('rejects D width mismatch', () => {
    const s = makeDff(4)
    expect(() => dffNext(s, [0,1] as any, 0, 1)).toThrow(/width/)
  })

  it('rejects invalid widths', () => {
    expect(() => makeDff(0)).toThrow()
    expect(() => makeDff(33)).toThrow()
  })
})

describe('W-06 CP-023 digital hardware lab — synchronous counter', () => {
  it('counts up and wraps at 2^width, verified against independent reference', () => {
    let s = makeCounter(4)
    for (let i = 0; i < 20; i++) {
      expect(s.count).toBe(counterReference(4, i))
      s = counterNext(s, 0, 1)
    }
    // After 16 steps (full wrap), count should be 4 (20 mod 16).
    expect(s.count).toBe(4)
  })

  it('overflow flag is set exactly when the counter wraps from max to 0', () => {
    let s = makeCounter(3)   // max = 7
    for (let i = 0; i < 7; i++) { s = counterNext(s, 0, 1); expect(s.overflow).toBe(false) }
    s = counterNext(s, 0, 1)   // 7 → 0: overflow
    expect(s.overflow).toBe(true)
    expect(s.count).toBe(0)
    s = counterNext(s, 0, 1)   // 0 → 1: no overflow
    expect(s.overflow).toBe(false)
  })

  it('reset clears count and overflow; en=0 holds count', () => {
    let s = makeCounter(4)
    for (let i = 0; i < 5; i++) s = counterNext(s, 0, 1)
    expect(s.count).toBe(5)
    s = counterNext(s, 1, 1)   // reset
    expect(s.count).toBe(0)
    expect(s.overflow).toBe(false)
    s = counterNext(s, 0, 1)   // count to 1
    const held = counterNext(s, 0, 0)   // en=0: hold
    expect(held.count).toBe(1)
  })

  it('counterReference matches the model over 1000 cycles', () => {
    let s = makeCounter(8)
    for (let i = 0; i < 1000; i++) {
      expect(s.count).toBe(counterReference(8, i))
      s = counterNext(s, 0, 1)
    }
  })
})

describe('W-06 CP-023 digital hardware lab — multiplexer', () => {
  it('selects the correct input for every sel value (2-to-1 and 4-to-1)', () => {
    // 2-to-1: sel=[0] → inputs[0], sel=[1] → inputs[1]
    expect(mux([10, 20], [0])).toBe(10)
    expect(mux([10, 20], [1])).toBe(20)
    // 4-to-1: sel is 2-bit LSB-first
    const inputs4 = [100, 200, 300, 400]
    for (let i = 0; i < 4; i++) {
      const sel = uintToBits(i, 2)
      expect(mux(inputs4, sel)).toBe(muxReference(inputs4, i))
    }
  })

  it('matches the independent reference for all sel values of an 8-to-1 mux', () => {
    const inputs8 = Array.from({ length: 8 }, (_, i) => i * 11)
    for (let i = 0; i < 8; i++) {
      const sel = uintToBits(i, 3)
      expect(mux(inputs8, sel)).toBe(muxReference(inputs8, i))
    }
  })

  it('rejects wrong input count and out-of-range sel width', () => {
    expect(() => mux([1, 2, 3], [0])).toThrow(/inputs/)
    expect(() => mux([1], [])).toThrow(/sel width/)
    expect(() => mux(Array(512).fill(0), Array(9).fill(0) as any)).toThrow(/sel width/)
  })
})

describe('W-06 CP-023 digital hardware lab — Moore FSM (sequence detector)', () => {
  it('detects "11" in a serial bit stream (seqDetectorFsm)', () => {
    // Input "0110011" → output should be 1 after the second "1" in each "11" run.
    const trace = fsmTrace(seqDetectorFsm, ['0','1','1','0','0','1','1'])
    // States: S0→S0→S1→S11→S0→S0→S1→S11
    expect(trace.map(t => t.state)).toEqual(['S0','S0','S1','S11','S0','S0','S1','S11'])
    expect(trace.map(t => t.output)).toEqual([0, 0, 0, 1, 0, 0, 0, 1])
  })

  it('fsmNext and fsmOutput match fsmTrace step by step', () => {
    const inputs: Array<'0'|'1'> = ['1','1','0','1','1','1']
    const trace = fsmTrace(seqDetectorFsm, inputs)
    let state = makeFsm(seqDetectorFsm)
    expect(fsmOutput(seqDetectorFsm, state)).toBe(trace[0].output)
    for (let i = 0; i < inputs.length; i++) {
      state = fsmNext(seqDetectorFsm, state, inputs[i])
      expect(state.current).toBe(trace[i + 1].state)
      expect(fsmOutput(seqDetectorFsm, state)).toBe(trace[i + 1].output)
    }
  })

  it('rejects unknown inputs and enforces MAX_FSM_STATES', () => {
    const state = makeFsm(seqDetectorFsm)
    expect(() => fsmNext(seqDetectorFsm, state, 'X' as any)).toThrow(/unknown input/)
    // FSM with too many states is rejected.
    const tooMany = Array.from({ length: 257 }, (_, i) => `S${i}`) as string[]
    expect(() => makeFsm({ states: tooMany as any, inputs: ['0'], initial: 'S0' as any, transitions: {} as any, outputs: {} as any })).toThrow(/MAX_FSM_STATES/)
  })
})
