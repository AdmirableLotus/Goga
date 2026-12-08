import fs from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'
import {
  accumulateInt32, macStep,
  exactDotProductBigInt,
  INT32_MIN, INT32_MAX,
} from '../maclab/mac'
import {
  verifyMac, randomInt8Vector,
} from '../maclab/report'

/**
 * W-07 CP-024 P3 regression tests.
 *
 * Each describe block documents a defect that FAILS against fa484a3 and PASSES after the fix.
 *
 *   D1 — computeMacFingerprint only binds aHead/bHead (first 4 elements).
 *        Two vectors with identical first 4 elements AND identical dot product
 *        produce the same fingerprint even though the vectors are different.
 *
 *   D2 — RTL testbench overflow stimulus uses 130,000 steps of 127×127=16,129.
 *        130,000 × 16,129 = 2,096,770,000 < INT32_MAX (2,147,483,647).
 *        Overflow is never triggered. Correct count: ceil(INT32_MAX/16129)+1 = 133,149.
 *
 *   D3 — Testbench uses $display + errors++ but not $fatal on mismatch.
 *
 *   D4 — accumulateInt32 does not validate that acc is an integer.
 *        A fractional acc silently produces a fractional result.
 */

// ── D1: fingerprint must bind full vectors, not just first 4 elements ────────────────────────────
describe('W-07 CP-024 D1: fingerprint binds complete input vectors', () => {
  it('same first-4 elements + same dot product but different vectors must produce different fingerprints (D1)', () => {
    // a1=[1,1,1,1, 2,-2,0,0], b1=[1,1,1,1, 1,1,0,0]  -> dot = 4+2-2+0 = 4
    // a2=[1,1,1,1, 0,0,2,-2], b2=[1,1,1,1, 0,0,1,1]  -> dot = 4+0+2-2 = 4
    // First 4 elements of a and b are identical; dot products are equal.
    // Old fingerprint (aHead=slice(0,4), bHead=slice(0,4)) is identical for both.
    const a1 = [1,1,1,1, 2,-2, 0, 0]
    const b1 = [1,1,1,1, 1, 1, 0, 0]
    const a2 = [1,1,1,1, 0, 0, 2,-2]
    const b2 = [1,1,1,1, 0, 0, 1, 1]

    expect(a1.slice(0,4)).toEqual(a2.slice(0,4))
    expect(b1.slice(0,4)).toEqual(b2.slice(0,4))
    expect(exactDotProductBigInt(a1, b1)).toBe(exactDotProductBigInt(a2, b2))

    const r1 = verifyMac([{ name: 'c', a: a1, b: b1 }], 'wrap', { at: '2026-12-10T00:00:00Z' })
    const r2 = verifyMac([{ name: 'c', a: a2, b: b2 }], 'wrap', { at: '2026-12-10T00:00:00Z' })

    // Before fix: r1.fingerprint === r2.fingerprint (only first 4 elements bound).
    // After fix:  r1.fingerprint !== r2.fingerprint (full vectors bound).
    expect(r1.fingerprint).not.toBe(r2.fingerprint)
  })
})

// ── D2: RTL testbench overflow stimulus count ─────────────────────────────────────────────────────
describe('W-07 CP-024 D2: RTL testbench overflow stimulus uses correct step count', () => {
  it('130,000 steps of 127x127 do NOT overflow INT32 (D2 — old count is insufficient)', () => {
    const total = 130_000 * (127 * 127)
    expect(total).toBeLessThan(INT32_MAX)
  })

  it('133,145 steps of 127x127 DO overflow INT32 (D2 — correct count)', () => {
    // ceil(INT32_MAX / 16129) = 133,145; 133,145 × 16,129 = 2,147,495,705 > INT32_MAX.
    const correctSteps = Math.ceil(INT32_MAX / (127 * 127))
    expect(correctSteps).toBe(133_145)
    expect(correctSteps * (127 * 127)).toBeGreaterThan(INT32_MAX)
  })

  it('RTL testbench uses the corrected step count (D2)', () => {
    const tb = fs.readFileSync(path.join(__dirname, '../maclab/rtl/goga_mac_tb.sv'), 'utf8')
    expect(tb).not.toMatch(/130[,_]?000/)
    expect(tb).toMatch(/133[,_]?145|133145/)
  })
})

// ── D3: RTL testbench uses $fatal on mismatch ─────────────────────────────────────────────────────
describe('W-07 CP-024 D3: RTL testbench uses $fatal on mismatch', () => {
  it('testbench uses $fatal on any mismatch (D3)', () => {
    const tb = fs.readFileSync(path.join(__dirname, '../maclab/rtl/goga_mac_tb.sv'), 'utf8')
    expect(tb).toMatch(/\$fatal/)
  })
})

// ── D4: accumulateInt32 rejects fractional acc ────────────────────────────────────────────────────
describe('W-07 CP-024 D4: accumulateInt32 rejects fractional acc', () => {
  it('throws on fractional acc (D4)', () => {
    expect(() => accumulateInt32(0.5, 1, 'wrap')).toThrow(/integer|acc/)
    expect(() => accumulateInt32(1.1, 0, 'wrap')).toThrow(/integer|acc/)
    expect(() => accumulateInt32(NaN, 0, 'wrap')).toThrow(/integer|acc/)
  })

  it('macStep throws on fractional acc (D4)', () => {
    expect(() => macStep(0.5, 1, 1, 'wrap')).toThrow(/integer|acc/)
  })

  it('still accepts valid integer acc values (D4)', () => {
    expect(accumulateInt32(0, 1, 'wrap')).toEqual({ value: 1, overflow: false, saturated: false })
    expect(accumulateInt32(INT32_MAX, 1, 'wrap')).toEqual({ value: INT32_MIN, overflow: true, saturated: false })
    expect(accumulateInt32(INT32_MIN, -1, 'saturate')).toEqual({ value: INT32_MIN, overflow: true, saturated: true })
  })
})
