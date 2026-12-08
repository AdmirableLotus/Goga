import { describe, expect, it } from 'vitest'
import {
  dotProduct, referenceDotProduct, exactDotProductBigInt, bigIntSaturateInt32,
  accumulateInt32, macStep, int8Mul, INT8_MAX, INT8_MIN, INT32_MAX, INT32_MIN,
} from '../maclab/mac'
import { verifyMac, reproduceMac, computeMacFingerprint, type MacCase } from '../maclab/report'
import { probeRtlToolchain, runRtlSimulation } from '../maclab/rtl/toolchain'

/**
 * W-07 CP-025 P2: the independent MAC reference must saturate/wrap at EVERY step (not once at the
 * end); intermediate accumulators and sticky flags verified; fractional addends rejected; step
 * evidence in the fingerprint; reproduction uses the original settings; overflow/sign/reset
 * regressions; and no RTL-verification claim without a real simulator pass.
 */

// A vector that SATURATES positive, then is pushed back down by negatives. Stepwise saturation
// (clamp each step) gives a different answer than folding the exact total once at the end.
function saturateRecoverCase(): MacCase {
  const up = 133_150                    // 133150·16129 > INT32_MAX ⇒ saturates
  const a = [...Array(up).fill(INT8_MAX), ...Array(10).fill(INT8_MAX)]
  const b = [...Array(up).fill(INT8_MAX), ...Array(10).fill(INT8_MIN)]   // last 10 products are negative
  return { name: 'saturate-then-recover', a, b }
}

describe('W-07 CP-025 P2 — stepwise saturation reference (defect 1)', () => {
  it('the model and the independent reference both saturate at EVERY step, and that differs from end-fold', () => {
    const { a, b } = saturateRecoverCase()
    const model = dotProduct(a, b, 'saturate')
    const reference = referenceDotProduct(a, b, 'saturate')
    expect(model.value).toBe(reference.value)                 // model ≡ stepwise reference
    // The naive "accumulate exactly, saturate once at the end" answer is DIFFERENT (and wrong).
    const endFold = bigIntSaturateInt32(exactDotProductBigInt(a, b))
    expect(model.value).not.toBe(endFold)
    expect(model.value).toBe(INT32_MAX - 10 * 16256)          // clamped at MAX, then 10 negative steps
  })

  it('wrap is unaffected (modular arithmetic is associative)', () => {
    const { a, b } = saturateRecoverCase()
    expect(dotProduct(a, b, 'wrap').value).toBe(referenceDotProduct(a, b, 'wrap').value)
  })
})

describe('W-07 CP-025 P2 — per-step verification of intermediate accumulators and sticky flags (defect 2)', () => {
  it('every step of a saturate case matches the independent reference (value, overflow, saturated)', () => {
    const report = verifyMac([saturateRecoverCase()], 'saturate', { stepVerify: true, at: '2026-12-08T00:00:00Z' })
    expect(report.allMatch).toBe(true)
    const steps = report.cases[0].steps!
    expect(steps.length).toBe(133_160)
    expect(steps.every(s => s.valueMatch && s.overflowMatch && s.saturatedMatch)).toBe(true)
    // The saturation flag becomes (and stays) set once the running sum first clamps.
    expect(steps.some(s => s.modelSaturated)).toBe(true)
  })
})

describe('W-07 CP-025 P2 — reject fractional / invalid addends (defect 3)', () => {
  it('accumulateInt32 and macStep reject non-integer inputs', () => {
    expect(() => accumulateInt32(10, 1.5)).toThrow(/addend must be an integer/)
    expect(() => accumulateInt32(10, Number.NaN)).toThrow(/addend must be an integer/)
    expect(() => accumulateInt32(1.5, 10)).toThrow(/acc must be an integer/)
    expect(() => macStep(0, 1.5, 2)).toThrow(/integer/)
    expect(accumulateInt32(10, int8Mul(3, 4)).value).toBe(22)   // valid path still works
  })
})

describe('W-07 CP-025 P2 — step evidence in the fingerprint & faithful reproduction (defects 4, 5)', () => {
  const cases = [{ name: 'c', a: [INT8_MAX, INT8_MIN, 5], b: [INT8_MAX, INT8_MAX, -7] }]
  it('stepVerify changes the fingerprint and is reproduced with the original setting', () => {
    const withSteps = verifyMac(cases, 'wrap', { stepVerify: true, at: '2026-12-08T00:00:00Z' })
    const without = verifyMac(cases, 'wrap', { stepVerify: false, at: '2026-12-08T00:00:00Z' })
    expect(withSteps.stepVerify).toBe(true)
    expect(withSteps.fingerprint).not.toBe(without.fingerprint)   // step evidence is bound in
    // Reproduction replays stepVerify=true, so it matches (the old reproduceMac dropped it).
    expect(reproduceMac(withSteps, cases).reproducible).toBe(true)
    expect(reproduceMac(without, cases).reproducible).toBe(true)
  })

  it('tampering with a per-step result is detected', () => {
    const r = verifyMac(cases, 'wrap', { stepVerify: true, at: '2026-12-08T00:00:00Z' })
    const tampered = structuredClone(r)
    tampered.cases[0].steps![0].modelValue += 1
    expect(computeMacFingerprint(tampered, cases)).not.toBe(tampered.fingerprint)
    expect(reproduceMac(tampered, cases).reproducible).toBe(false)
  })
})

describe('W-07 CP-025 P2 — overflow / sign / reset regressions (defect 6)', () => {
  it('positive overflow (wrap & saturate)', () => {
    expect(accumulateInt32(INT32_MAX, 1, 'wrap')).toEqual({ value: INT32_MIN, overflow: true, saturated: false })
    expect(accumulateInt32(INT32_MAX, 1, 'saturate')).toEqual({ value: INT32_MAX, overflow: true, saturated: true })
  })
  it('negative overflow (wrap & saturate)', () => {
    expect(accumulateInt32(INT32_MIN, -1, 'wrap')).toEqual({ value: INT32_MAX, overflow: true, saturated: false })
    expect(accumulateInt32(INT32_MIN, -1, 'saturate')).toEqual({ value: INT32_MIN, overflow: true, saturated: true })
  })
  it('mixed-sign accumulation is exact when in range', () => {
    expect(dotProduct([127, -128, 100], [127, 127, -50], 'wrap')).toMatchObject({ overflow: false, saturated: false })
    expect(dotProduct([127, -128, 100], [127, 127, -50], 'wrap').value).toBe(127 * 127 + -128 * 127 + 100 * -50)
  })
  it('reset: each dotProduct starts from a cleared accumulator (independent of prior calls)', () => {
    const first = dotProduct([INT8_MAX], [INT8_MAX], 'wrap').value
    dotProduct([INT8_MAX, INT8_MAX], [INT8_MAX, INT8_MAX], 'wrap')
    expect(dotProduct([INT8_MAX], [INT8_MAX], 'wrap').value).toBe(first)
    expect(macStep(0, 10, 10).value).toBe(100)   // acc=0 is the reset state
  })
})

describe('W-07 CP-025 P2 — RTL simulation: prepared, never falsely claimed (defects 7, 8)', () => {
  it('reports the blocker honestly when no simulator is available, and never claims a pass', () => {
    const tc = probeRtlToolchain()
    const sim = runRtlSimulation()
    if (!tc.simulatorAvailable) {
      expect(sim.ran).toBe(false)
      expect(sim.passed).toBe(false)         // NEVER passed without a real run
      expect(sim.blocker).toBeTruthy()
    } else {
      // If a simulator IS present, a pass requires the testbench to actually report PASS.
      expect(sim.ran).toBe(true)
      expect(typeof sim.passed).toBe('boolean')
    }
  })
})
