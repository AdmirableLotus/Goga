import fs from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'
import {
  int8Mul, wrapInt32, accumulateInt32, macStep, dotProduct, exactDotProductBigInt, bigIntWrapInt32,
  INT8_MIN, INT8_MAX, INT32_MIN, INT32_MAX,
} from '../maclab/mac'
import {
  verifyMac, reproduceMac, computeMacFingerprint, standardMacCases, randomInt8Vector,
} from '../maclab/report'

/**
 * W-07 Goga-MAC v0 acceptance. Signed INT8 multiply, INT32 accumulate with defined overflow, MAC and
 * dot product, verified against an independent BigInt computation over boundary and randomized
 * vectors; reproducible reports. Pure/offline; the RTL is a design artifact (no simulator present).
 */

describe('W-07 INT8 multiply and INT32 accumulation', () => {
  it('signed INT8 multiplication over boundary values', () => {
    expect(int8Mul(127, 127)).toBe(16129)
    expect(int8Mul(-128, -128)).toBe(16384)
    expect(int8Mul(127, -128)).toBe(-16256)
    expect(int8Mul(0, -128)).toBe(0)
    expect(() => int8Mul(128, 1)).toThrow(/out of range/)
    expect(() => int8Mul(1.5, 1)).toThrow(/integer/)
  })

  it('two'+"'"+'s-complement INT32 wrap', () => {
    expect(wrapInt32(INT32_MAX + 1)).toBe(INT32_MIN)
    expect(wrapInt32(INT32_MIN - 1)).toBe(INT32_MAX)
    expect(wrapInt32(0x80000000)).toBe(INT32_MIN)   // 2147483648 → -2147483648
    expect(wrapInt32(0xFFFFFFFF)).toBe(-1)
    expect(wrapInt32(5)).toBe(5)
  })

  it('INT32 accumulate with explicit wrap vs saturate overflow behaviour', () => {
    expect(accumulateInt32(INT32_MAX, 1, 'wrap')).toEqual({ value: INT32_MIN, overflow: true, saturated: false })
    expect(accumulateInt32(INT32_MAX, 1, 'saturate')).toEqual({ value: INT32_MAX, overflow: true, saturated: true })
    expect(accumulateInt32(INT32_MIN, -1, 'saturate')).toEqual({ value: INT32_MIN, overflow: true, saturated: true })
    expect(accumulateInt32(10, 5, 'wrap')).toEqual({ value: 15, overflow: false, saturated: false })
  })

  it('MAC step accumulates a·b into INT32', () => {
    expect(macStep(0, 127, 127)).toEqual({ value: 16129, overflow: false, saturated: false })
    expect(macStep(1000, -128, 2)).toEqual({ value: 1000 - 256, overflow: false, saturated: false })
    expect(() => macStep(INT32_MAX + 1, 1, 1)).toThrow(/out of range/)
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
    // 200000 terms of (-128)·(127) = -16256 each → well below INT32_MIN → overflow, wrapped.
    const a = Array.from({ length: 200000 }, () => INT8_MIN)
    const b = Array.from({ length: 200000 }, () => INT8_MAX)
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

describe('W-07 reproducible verification reports', () => {
  it('verifies the standard cases and all match the reference', () => {
    const report = verifyMac(standardMacCases({ randomCount: 8, seed: 1 }), 'wrap', { at: '2026-12-02T00:00:00Z' })
    expect(report.allMatch).toBe(true)
    expect(report.cases.every(c => c.match)).toBe(true)
    expect(report.cases.find(c => c.name === 'all -min·-min')!.modelValue).toBeGreaterThan(0)
  })

  it('is reproducible and tamper-evident, independent of time', () => {
    const cases = standardMacCases({ randomCount: 8, seed: 1 })
    const r1 = verifyMac(cases, 'wrap', { at: '2026-12-02T00:00:00Z' })
    const r2 = verifyMac(cases, 'wrap', { at: '2030-01-01T00:00:00Z' })
    expect(r2.fingerprint).toBe(r1.fingerprint)   // independent of id/time
    expect(reproduceMac(r1, cases).reproducible).toBe(true)
    const tampered = structuredClone(r1); tampered.cases[0].modelValue += 1
    expect(computeMacFingerprint(tampered)).not.toBe(tampered.fingerprint)
    expect(reproduceMac(tampered, cases).reproducible).toBe(false)
  })
})

describe('W-07 RTL design artifacts present (not simulated here)', () => {
  it('ships the SystemVerilog MAC module and a self-checking testbench', () => {
    const rtl = path.join(__dirname, '../maclab/rtl')
    const design = fs.readFileSync(path.join(rtl, 'goga_mac.sv'), 'utf8')
    const tb = fs.readFileSync(path.join(rtl, 'goga_mac_tb.sv'), 'utf8')
    expect(design).toMatch(/module goga_mac/)
    expect(design).toMatch(/ovf/)                 // sticky overflow flag
    expect(tb).toMatch(/module goga_mac_tb/)
    expect(tb).toMatch(/MISMATCH|PASS/)           // self-checking
  })
})
