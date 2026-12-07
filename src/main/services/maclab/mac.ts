/**
 * W-07: Goga-MAC v0 — the reference model for an educational INT8 multiply-accumulate (MAC) unit,
 * the first step toward Goga's FPGA / AI-accelerator research.
 *
 * It models, in exact integer arithmetic, what the SystemVerilog RTL (rtl/goga_mac.sv) does:
 *   - signed INT8 × INT8 → INT16 product,
 *   - INT32 accumulation with EXPLICITLY DEFINED overflow behaviour (two's-complement WRAP by
 *     default, with a sticky overflow flag; or SATURATE to the INT32 range),
 *   - a MAC step and a vector dot product built from those.
 *
 * Pure and offline — integer arithmetic only. Nothing here touches hardware; the RTL is verified
 * separately (see maclab/report.ts and the blocker note in docs/engineering/W07-goga-mac.md).
 */

export const INT8_MIN = -128
export const INT8_MAX = 127
export const INT32_MIN = -2147483648
export const INT32_MAX = 2147483647
export type OverflowMode = 'wrap' | 'saturate'

function assertInt(name: string, v: number, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v)) throw new Error(`${name} must be an integer (got ${String(v)})`)
  if (v < min || v > max) throw new Error(`${name} out of range [${min}, ${max}] (got ${v})`)
  return v
}

/** Signed INT8 × INT8 → exact INT16-range product (normalised so zero is +0, as in hardware). */
export function int8Mul(a: number, b: number): number {
  const p = assertInt('a', a, INT8_MIN, INT8_MAX) * assertInt('b', b, INT8_MIN, INT8_MAX)
  return p === 0 ? 0 : p
}

/** Two's-complement wrap of an integer into the signed INT32 range (what hardware does on overflow).
 *  `x` stays well within 2^53 for our step sizes, so the modulo is exact. */
export function wrapInt32(x: number): number {
  const u = ((x % 4294967296) + 4294967296) % 4294967296   // 0 .. 2^32-1
  return u >= 2147483648 ? u - 4294967296 : u
}

/** True when adding `addend` to `acc` overflows the signed INT32 range (both same sign, result flips). */
export function addOverflowsInt32(acc: number, addend: number): boolean {
  const sum = acc + addend
  return sum < INT32_MIN || sum > INT32_MAX
}

export interface AccumResult { value: number; overflow: boolean; saturated: boolean }

/** INT32 accumulate with explicit overflow behaviour: WRAP (two's complement, flags overflow) or
 *  SATURATE (clamp to the INT32 range, flags saturation). */
export function accumulateInt32(acc: number, addend: number, mode: OverflowMode = 'wrap'): AccumResult {
  const exact = acc + addend
  if (exact >= INT32_MIN && exact <= INT32_MAX) return { value: exact, overflow: false, saturated: false }
  if (mode === 'saturate') return { value: exact > INT32_MAX ? INT32_MAX : INT32_MIN, overflow: true, saturated: true }
  return { value: wrapInt32(exact), overflow: true, saturated: false }
}

/** One MAC step: acc := acc + a·b, in INT32 with the chosen overflow behaviour. */
export function macStep(acc: number, a: number, b: number, mode: OverflowMode = 'wrap'): AccumResult {
  return accumulateInt32(assertInt('acc', acc, INT32_MIN, INT32_MAX), int8Mul(a, b), mode)
}

export interface DotProductResult { value: number; overflow: boolean; saturated: boolean; length: number }

/** INT8 vector dot product with INT32 accumulation (the MAC's headline operation). */
export function dotProduct(a: number[], b: number[], mode: OverflowMode = 'wrap'): DotProductResult {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) throw new Error('dotProduct needs two equal-length vectors')
  let acc = 0, overflow = false, saturated = false
  for (let i = 0; i < a.length; i++) {
    const r = accumulateInt32(acc, int8Mul(a[i], b[i]), mode)
    acc = r.value; overflow ||= r.overflow; saturated ||= r.saturated
  }
  return { value: acc, overflow, saturated, length: a.length }
}

/** The INDEPENDENT reference: the EXACT integer dot product via BigInt (no overflow), for verification. */
export function exactDotProductBigInt(a: number[], b: number[]): bigint {
  let acc = 0n
  for (let i = 0; i < a.length; i++) acc += BigInt(assertInt('a', a[i], INT8_MIN, INT8_MAX)) * BigInt(assertInt('b', b[i], INT8_MIN, INT8_MAX))
  return acc
}

/** Fold an exact BigInt into the signed INT32 wrap value — the independent expectation for 'wrap'. */
export function bigIntWrapInt32(x: bigint): number {
  const m = ((x % 4294967296n) + 4294967296n) % 4294967296n
  return Number(m >= 2147483648n ? m - 4294967296n : m)
}
