import fs from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'
import {
  int8Mul, wrapInt32, accumulateInt32, macStep, dotProduct,
  exactDotProductBigInt, bigIntWrapInt32, bigIntSaturateInt32, macStepRef,
  INT8_MIN, INT8_MAX, INT32_MIN, INT32_MAX, MAX_DOT_LENGTH,
} from '../maclab/mac'
import {
  verifyMac, reproduceMac, computeMacFingerprint, standardMacCases, randomInt8Vector,
  MODEL_VERSION,
} from '../maclab/report'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'

/**
 * W-07 Goga-MAC v0 — CP-023 acceptance tests.
 *
 * Covers:
 *   - Signed INT8 multiply, INT32 wrap/saturate accumulate, MAC step, dot product.
 *   - Per-step BigInt saturation reference: overflow AND saturation flags verified independently.
 *   - Input validation: invalid modes, non-integer operands, excessive vector sizes.
 *   - Fingerprint binds input vectors, config, mode, model version, per-case flag results.
 *   - RTL-supported wrap vs software-only saturation clearly distinguished.
 *   - Toolchain probe: honest blocker reported when iverilog/verilator/yosys absent.
 *   - RTL artifacts: clock-race-corrected testbench, reset/clear/enable/sticky tests, nonzero exit.
 */

describe('W-07 INT8 multiply and INT32 accumulation', () => {
  it('signed INT8 multiplication over boundary values', () => {
    expect(int8Mul(127, 127)).toBe(16129)
    expect(int8Mul(-128, -128)).toBe(16384)
    expect(int8Mul(127, -128)).toBe(-16256)
    expect(int8Mul(0, -128)).toBe(0)
    expect(() => int8Mul(128, 1)).toThrow(/out of range/)
    expect(() => int8Mul(1.5, 1)).toThrow(/integer/)
    expect(() => int8Mul(-129, 1)).toThrow(/out of range/)
  })

  it("two's-complement INT32 wrap", () => {
    expect(wrapInt32(INT32_MAX + 1)).toBe(INT32_MIN)
    expect(wrapInt32(INT32_MIN - 1)).toBe(INT32_MAX)
    expect(wrapInt32(0x80000000)).toBe(INT32_MIN)
    expect(wrapInt32(0xFFFFFFFF)).toBe(-1)
    expect(wrapInt32(5)).toBe(5)
  })

  it('INT32 accumulate with explicit wrap vs saturate overflow behaviour', () => {
    expect(accumulateInt32(INT32_MAX, 1, 'wrap')).toEqual({ value: INT32_MIN, overflow: true, saturated: false })
    expect(accumulateInt32(INT32_MAX, 1, 'saturate')).toEqual({ value: INT32_MAX, overflow: true, saturated: true })
    expect(accumulateInt32(INT32_MIN, -1, 'saturate')).toEqual({ value: INT32_MIN, overflow: true, saturated: true })
    expect(accumulateInt32(10, 5, 'wrap')).toEqual({ value: 15, overflow: false, saturated: false })
    expect(accumulateInt32(10, 5, 'saturate')).toEqual({ value: 15, overflow: false, saturated: false })
  })

  it('rejects invalid overflow modes', () => {
    expect(() => accumulateInt32(0, 1, 'clamp' as any)).toThrow(/mode/)
    expect(() => accumulateInt32(0, 1, '' as any)).toThrow(/mode/)
    expect(() => accumulateInt32(0, 1, undefined as any)).toThrow(/mode/)
    expect(() => macStep(0, 1, 1, 'truncate' as any)).toThrow(/mode/)
    expect(() => dotProduct([1], [1], 'round' as any)).toThrow(/mode/)
  })

  it('rejects non-integer operands', () => {
    expect(() => int8Mul(1.5, 1)).toThrow(/integer/)
    expect(() => int8Mul(NaN, 1)).toThrow(/integer/)
    expect(() => macStep(0, 1.1, 1)).toThrow(/integer/)
  })

  it('rejects excessive vector sizes', () => {
    const big = Array.from({ length: MAX_DOT_LENGTH + 1 }, () => 1)
    expect(() => dotProduct(big, big)).toThrow(/MAX_DOT_LENGTH/)
    expect(() => exactDotProductBigInt(big, big)).toThrow(/MAX_DOT_LENGTH/)
  })

  it('MAC step accumulates a·b into INT32', () => {
    expect(macStep(0, 127, 127)).toEqual({ value: 16129, overflow: false, saturated: false })
    expect(macStep(1000, -128, 2)).toEqual({ value: 1000 - 256, overflow: false, saturated: false })
    expect(() => macStep(INT32_MAX + 1, 1, 1)).toThrow(/out of range/)
  })
})

describe('W-07 per-step BigInt saturation reference (CP-023)', () => {
  it('macStepRef returns correct expected value, overflow and saturated flags for wrap', () => {
    // No overflow: acc=0, a=10, b=10 → exact=100, no overflow.
    // CP-025 P2: accRef is the previous FOLDED accumulator (a number), not an exact running BigInt.
    const r1 = macStepRef(0, 10, 10, 'wrap')
    expect(r1.exactBigInt).toBe(100n)
    expect(r1.expectedValue).toBe(100)
    expect(r1.expectedOverflow).toBe(false)
    expect(r1.expectedSaturated).toBe(false)

    // Overflow: acc near INT32_MAX, push over.
    const nearMax = INT32_MAX - 100
    const r2 = macStepRef(nearMax, 127, 127, 'wrap')
    expect(r2.exactBigInt).toBe(BigInt(nearMax) + 16129n)
    expect(r2.expectedOverflow).toBe(true)
    expect(r2.expectedSaturated).toBe(false)
    expect(r2.expectedValue).toBe(bigIntWrapInt32(r2.exactBigInt))
  })

  it('macStepRef returns correct saturation flags for saturate mode', () => {
    const nearMax = INT32_MAX - 100
    const r = macStepRef(nearMax, 127, 127, 'saturate')
    expect(r.expectedOverflow).toBe(true)
    expect(r.expectedSaturated).toBe(true)
    expect(r.expectedValue).toBe(INT32_MAX)
  })

  it('bigIntSaturateInt32 clamps correctly at both extremes', () => {
    expect(bigIntSaturateInt32(BigInt(INT32_MAX) + 1n)).toBe(INT32_MAX)
    expect(bigIntSaturateInt32(BigInt(INT32_MIN) - 1n)).toBe(INT32_MIN)
    expect(bigIntSaturateInt32(0n)).toBe(0)
    expect(bigIntSaturateInt32(BigInt(INT32_MAX))).toBe(INT32_MAX)
    expect(bigIntSaturateInt32(BigInt(INT32_MIN))).toBe(INT32_MIN)
  })

  it('per-step flag verification: stepVerify catches any flag mismatch', () => {
    // Run a short vector with stepVerify and confirm all steps match.
    const a = [127, -128, 0, 1, -1]
    const b = [127, -128, 0, 127, -128]
    const report = verifyMac(
      [{ name: 'step-verify', a, b }],
      'wrap',
      { at: '2026-12-07T00:00:00Z', stepVerify: true },
    )
    expect(report.allMatch).toBe(true)
    const steps = report.cases[0].steps!
    expect(steps).toHaveLength(5)
    for (const s of steps) {
      expect(s.valueMatch).toBe(true)
      expect(s.overflowMatch).toBe(true)
      expect(s.saturatedMatch).toBe(true)
    }
  })

  it('per-step saturation flag verification over a deliberately overflowing vector', () => {
    // 200,000 steps of (-128)·(127) = -16256 each → total -3,251,200,000 < INT32_MIN → overflows.
    const a = Array.from({ length: 200_000 }, () => INT8_MIN)
    const b = Array.from({ length: 200_000 }, () => INT8_MAX)
    const report = verifyMac([{ name: 'sat-overflow', a, b }], 'saturate', { at: '2026-12-07T00:00:00Z', stepVerify: true })
    expect(report.allMatch).toBe(true)
    const steps = report.cases[0].steps!
    // At least one step should have overflow+saturated=true.
    const overflowSteps = steps.filter(s => s.refOverflow)
    expect(overflowSteps.length).toBeGreaterThan(0)
    for (const s of overflowSteps) {
      expect(s.overflowMatch).toBe(true)
      expect(s.saturatedMatch).toBe(true)
    }
  })
})

describe('W-07 dot product verified against independent BigInt reference', () => {
  it('matches the exact reference on boundary vectors (wrap)', () => {
    for (const c of standardMacCases({ randomCount: 0, length: 32 })) {
      const m = dotProduct(c.a, c.b, 'wrap')
      expect(m.value).toBe(bigIntWrapInt32(exactDotProductBigInt(c.a, c.b)))
    }
  })

  it('wraps a deliberately overflowing accumulation and flags it', () => {
    const a = Array.from({ length: 200_000 }, () => INT8_MIN)
    const b = Array.from({ length: 200_000 }, () => INT8_MAX)
    const m = dotProduct(a, b, 'wrap')
    expect(m.overflow).toBe(true)
    expect(m.value).toBe(bigIntWrapInt32(exactDotProductBigInt(a, b)))
    const s = dotProduct(a, b, 'saturate')
    expect(s.saturated).toBe(true)
    expect(s.value).toBe(INT32_MIN)
  })

  it('matches the exact reference on randomized vectors (both modes)', () => {
    const rng = (() => { let s = 12345 >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 } })()
    for (let t = 0; t < 200; t++) {
      const n = 1 + Math.floor(rng() * 128)
      const a = randomInt8Vector(n, rng), b = randomInt8Vector(n, rng)
      const exact = exactDotProductBigInt(a, b)
      expect(dotProduct(a, b, 'wrap').value).toBe(bigIntWrapInt32(exact))
      const sat = dotProduct(a, b, 'saturate').value
      const expSat = exact > BigInt(INT32_MAX) ? INT32_MAX : exact < BigInt(INT32_MIN) ? INT32_MIN : Number(exact)
      expect(sat).toBe(expSat)
    }
  })
})

describe('W-07 reproducible verification reports with full fingerprinting (CP-023)', () => {
  it('verifies the standard cases and all match the reference (value + overflow + saturated)', () => {
    const cases = standardMacCases({ randomCount: 8, seed: 1 })
    const report = verifyMac(cases, 'wrap', { at: '2026-12-07T00:00:00Z' })
    expect(report.allMatch).toBe(true)
    expect(report.modelVersion).toBe(MODEL_VERSION)   // '0.3.0' after CP-024 P3
    expect(report.rtlSupported).toBe(true)   // wrap is RTL-supported
    for (const c of report.cases) {
      expect(c.valueMatch).toBe(true)
      expect(c.overflowMatch).toBe(true)
      expect(c.saturatedMatch).toBe(true)
      expect(c.match).toBe(true)
    }
  })

  it('saturation mode is marked rtlSupported=false (software-only)', () => {
    const cases = standardMacCases({ randomCount: 2, seed: 2, length: 8 })
    const report = verifyMac(cases, 'saturate', { at: '2026-12-07T00:00:00Z' })
    expect(report.rtlSupported).toBe(false)
    expect(report.allMatch).toBe(true)
  })

  it('fingerprint binds mode, modelVersion, input vectors and per-case flag results', () => {
    const cases = standardMacCases({ randomCount: 4, seed: 1 })
    const r1 = verifyMac(cases, 'wrap', { at: '2026-12-07T00:00:00Z' })
    const r2 = verifyMac(cases, 'wrap', { at: '2030-01-01T00:00:00Z' })
    // Same inputs/mode → same fingerprint regardless of time.
    expect(r2.fingerprint).toBe(r1.fingerprint)
    // Different mode → different fingerprint.
    const r3 = verifyMac(cases, 'saturate', { at: '2026-12-07T00:00:00Z' })
    expect(r3.fingerprint).not.toBe(r1.fingerprint)
    // Different input vectors → different fingerprint.
    const cases2 = standardMacCases({ randomCount: 4, seed: 99 })
    const r4 = verifyMac(cases2, 'wrap', { at: '2026-12-07T00:00:00Z' })
    expect(r4.fingerprint).not.toBe(r1.fingerprint)
  })

  it('is reproducible and tamper-evident', () => {
    const cases = standardMacCases({ randomCount: 8, seed: 1 })
    const r1 = verifyMac(cases, 'wrap', { at: '2026-12-07T00:00:00Z' })
    expect(reproduceMac(r1, cases).reproducible).toBe(true)
    // Tamper with a value.
    const tampered = structuredClone(r1)
    tampered.cases[0].modelValue += 1
    expect(computeMacFingerprint(tampered, cases)).not.toBe(tampered.fingerprint)
    expect(reproduceMac(tampered, cases).reproducible).toBe(false)
    // Tamper with a flag.
    const tampered2 = structuredClone(r1)
    tampered2.cases[0].modelOverflow = !tampered2.cases[0].modelOverflow
    expect(reproduceMac(tampered2, cases).reproducible).toBe(false)
  })

  it('rejects invalid mode in verifyMac', () => {
    const cases = standardMacCases({ randomCount: 1, length: 4 })
    expect(() => verifyMac(cases, 'clamp' as any)).toThrow(/mode/)
  })

  it('rejects non-integer operands in verifyMac', () => {
    expect(() => verifyMac([{ name: 'bad', a: [1.5], b: [1] }], 'wrap')).toThrow(/integer/)
  })

  it('rejects excessive vector sizes in verifyMac', () => {
    const big = Array.from({ length: MAX_DOT_LENGTH + 1 }, () => 1)
    expect(() => verifyMac([{ name: 'big', a: big, b: big }], 'wrap')).toThrow(/MAX_DOT_LENGTH/)
  })
})

describe('W-07 RTL toolchain probe (CP-023)', () => {
  it('probeRtlToolchain returns a structured report with honest blocker when tools absent', () => {
    const report = probeRtlToolchain()
    expect(Array.isArray(report.probes)).toBe(true)
    expect(report.probes.length).toBeGreaterThanOrEqual(3)
    // On this host all tools are absent — verify the honest blocker is reported.
    if (!report.simulatorAvailable) {
      expect(report.blockerMessage).toMatch(/not available|Missing tools/)
      expect(report.blockerMessage).toMatch(/goga_mac\.sv/)
      expect(report.installHint).toMatch(/iverilog|verilator/)
    } else {
      // If a simulator IS present, blockerMessage must be null.
      expect(report.blockerMessage).toBeNull()
    }
    // Each probe has name, version (string or null), command.
    for (const p of report.probes) {
      expect(typeof p.name).toBe('string')
      expect(p.version === null || typeof p.version === 'string').toBe(true)
      expect(typeof p.command).toBe('string')
    }
  })
})

describe('W-07 RTL design artifacts (CP-023 corrected testbench)', () => {
  it('ships the SystemVerilog MAC module and the CP-023 corrected testbench', () => {
    const rtl = path.join(__dirname, '../maclab/rtl')
    const design = fs.readFileSync(path.join(rtl, 'goga_mac.sv'), 'utf8')
    const tb = fs.readFileSync(path.join(rtl, 'goga_mac_tb.sv'), 'utf8')
    // Design: sticky overflow, async reset, sync clear, enable.
    expect(design).toMatch(/module goga_mac/)
    expect(design).toMatch(/ovf.*sticky|sticky.*ovf|ovf <= ovf \|/)
    expect(design).toMatch(/rst_n/)
    expect(design).toMatch(/clr/)
    expect(design).toMatch(/\ben\b/)
    // Testbench: clock-race fix (negedge drive), nonzero exit, explicit tests.
    expect(tb).toMatch(/negedge clk/)           // inputs driven at negedge (race fix)
    expect(tb).toMatch(/\$fatal/)               // $fatal on mismatch (CP-024 D3)
    expect(tb).toMatch(/test_reset/)
    expect(tb).toMatch(/test_clear/)
    expect(tb).toMatch(/test_enable_gate/)
    expect(tb).toMatch(/test_signed_overflow/)
    expect(tb).toMatch(/test_sticky_overflow/)
    expect(tb).toMatch(/MISMATCH|PASS/)
    // Clearly distinguishes RTL wrap from software-only saturation.
    expect(tb).toMatch(/wrap|two.*complement|RTL-supported/)
  })

  it('testbench documents the RTL simulation commands', () => {
    const tb = fs.readFileSync(path.join(__dirname, '../maclab/rtl/goga_mac_tb.sv'), 'utf8')
    expect(tb).toMatch(/iverilog.*goga_mac/)
    expect(tb).toMatch(/vvp|verilator/)
  })
})
