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
 * CP-023 corrections:
 *   - Per-step BigInt saturation reference (bigIntSaturateInt32) for independent flag verification.
 *   - Overflow and saturation FLAGS verified per-step, not just final values.
 *   - Input validation: invalid modes, non-integer operands, excessive vector sizes all throw.
 *   - MAX_DOT_LENGTH cap enforced so a single call cannot enumerate an unbounded space.
 *
 * Pure and offline — integer arithmetic only. Nothing here touches hardware; the RTL is verified
 * separately (see maclab/report.ts and the blocker note in docs/engineering/W07-goga-mac.md).
 */

export const INT8_MIN  = -128
export const INT8_MAX  = 127
export const INT32_MIN = -2147483648
export const INT32_MAX = 2147483647

/** Maximum vector length accepted by dotProduct / exactDotProductBigInt. */
export const MAX_DOT_LENGTH = 1_000_000

export type OverflowMode = 'wrap' | 'saturate'

const VALID_MODES: ReadonlySet<string> = new Set(['wrap', 'saturate'])

function assertMode(mode: unknown): OverflowMode {
  // Explicitly reject undefined/null so callers that pass undefined don't silently get 'wrap'.
  if (mode === undefined || mode === null || typeof mode !== 'string' || !VALID_MODES.has(mode))
    throw new Error(`overflow mode must be 'wrap' or 'saturate' (got ${String(mode)})`)
  return mode as OverflowMode
}

function assertInt(name: string, v: number, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v))
    throw new Error(`${name} must be an integer (got ${String(v)})`)
  if (v < min || v > max)
    throw new Error(`${name} out of range [${min}, ${max}] (got ${v})`)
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

/** True when adding `addend` to `acc` overflows the signed INT32 range. */
export function addOverflowsInt32(acc: number, addend: number): boolean {
  const sum = acc + addend
  return sum < INT32_MIN || sum > INT32_MAX
}

export interface AccumResult { value: number; overflow: boolean; saturated: boolean }

/** INT32 accumulate with explicit overflow behaviour: WRAP (two's complement, flags overflow) or
 *  SATURATE (clamp to the INT32 range, flags saturation). */
export function accumulateInt32(acc: number, addend: number, mode: OverflowMode = 'wrap'): AccumResult {
  if (arguments.length >= 3) assertMode(arguments[2])
  // D4: validate acc is an integer in INT32 range (not just a/b in macStep).
  assertInt('acc', acc, INT32_MIN, INT32_MAX)
  // CP-025 P2: reject a fractional / non-finite addend.
  // CP-026 P3 D1: also reject an addend outside the INT32 range — a value like 2^53 is a valid
  // JS integer but is NOT a valid MAC addend (max product is 127*127=16129); accepting it would
  // silently produce wrong results due to IEEE 754 precision loss at that scale.
  if (typeof addend !== 'number' || !Number.isInteger(addend))
    throw new Error(`addend must be an integer (got ${String(addend)})`)
  if (addend < INT32_MIN || addend > INT32_MAX)
    throw new Error(`addend out of range [${INT32_MIN}, ${INT32_MAX}] (got ${addend})`)
  const exact = acc + addend
  if (exact >= INT32_MIN && exact <= INT32_MAX) return { value: exact, overflow: false, saturated: false }
  if (mode === 'saturate') return { value: exact > INT32_MAX ? INT32_MAX : INT32_MIN, overflow: true, saturated: true }
  return { value: wrapInt32(exact), overflow: true, saturated: false }
}

/** One MAC step: acc := acc + a·b, in INT32 with the chosen overflow behaviour. */
export function macStep(acc: number, a: number, b: number, mode: OverflowMode = 'wrap'): AccumResult {
  if (arguments.length >= 4) assertMode(arguments[3])
  return accumulateInt32(assertInt('acc', acc, INT32_MIN, INT32_MAX), int8Mul(a, b), mode)
}

export interface DotProductResult { value: number; overflow: boolean; saturated: boolean; length: number }

/** INT8 vector dot product with INT32 accumulation (the MAC's headline operation).
 *  Throws on invalid mode, non-equal lengths, or vectors exceeding MAX_DOT_LENGTH. */
export function dotProduct(a: number[], b: number[], mode: OverflowMode = 'wrap'): DotProductResult {
  if (arguments.length >= 3) assertMode(arguments[2])
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
    throw new Error('dotProduct needs two equal-length arrays')
  if (a.length > MAX_DOT_LENGTH)
    throw new Error(`dotProduct vector length ${a.length} exceeds MAX_DOT_LENGTH (${MAX_DOT_LENGTH})`)
  let acc = 0, overflow = false, saturated = false
  for (let i = 0; i < a.length; i++) {
    const r = accumulateInt32(acc, int8Mul(a[i], b[i]), mode)
    acc = r.value; overflow ||= r.overflow; saturated ||= r.saturated
  }
  return { value: acc, overflow, saturated, length: a.length }
}

/** The INDEPENDENT reference: the EXACT integer dot product via BigInt (no overflow), for verification. */
export function exactDotProductBigInt(a: number[], b: number[]): bigint {
  if (a.length > MAX_DOT_LENGTH)
    throw new Error(`vector length ${a.length} exceeds MAX_DOT_LENGTH (${MAX_DOT_LENGTH})`)
  let acc = 0n
  for (let i = 0; i < a.length; i++)
    acc += BigInt(assertInt('a', a[i], INT8_MIN, INT8_MAX)) * BigInt(assertInt('b', b[i], INT8_MIN, INT8_MAX))
  return acc
}

/** Fold an exact BigInt into the signed INT32 wrap value — the independent expectation for 'wrap'. */
export function bigIntWrapInt32(x: bigint): number {
  const m = ((x % 4294967296n) + 4294967296n) % 4294967296n
  return Number(m >= 2147483648n ? m - 4294967296n : m)
}

/** Fold an exact BigInt into the signed INT32 saturate value — the independent expectation for 'saturate'. */
export function bigIntSaturateInt32(x: bigint): number {
  if (x > BigInt(INT32_MAX)) return INT32_MAX
  if (x < BigInt(INT32_MIN)) return INT32_MIN
  return Number(x)
}

/** Per-step independent reference for a single MAC accumulation step (BigInt).
 *
 * CP-025 P2: the reference folds (wraps/saturates) at EVERY step, starting from the PREVIOUS FOLDED
 * accumulator — exactly as the hardware/model does — not from a never-folded exact running sum.
 * Saturation is not associative, so the old "accumulate exactly, fold once at the end" reference was
 * wrong for saturate; this is correct for both modes while staying independent (BigInt product + an
 * independent fold). `accRef` is the previous step's folded reference accumulator (INT32).
 */
export interface StepRef {
  /** This step's exact BigInt sum: (previous FOLDED acc) + product. */
  exactBigInt: bigint
  expectedValue: number
  expectedOverflow: boolean
  expectedSaturated: boolean
}
export function macStepRef(accRef: number, a: number, b: number, mode: OverflowMode): StepRef {
  assertMode(mode)
  assertInt('accRef', accRef, INT32_MIN, INT32_MAX)
  const prod = BigInt(assertInt('a', a, INT8_MIN, INT8_MAX)) * BigInt(assertInt('b', b, INT8_MIN, INT8_MAX))
  const exactBigInt = BigInt(accRef) + prod
  const overflows = exactBigInt > BigInt(INT32_MAX) || exactBigInt < BigInt(INT32_MIN)
  if (mode === 'saturate') {
    return { exactBigInt, expectedValue: bigIntSaturateInt32(exactBigInt), expectedOverflow: overflows, expectedSaturated: overflows }
  }
  return { exactBigInt, expectedValue: bigIntWrapInt32(exactBigInt), expectedOverflow: overflows, expectedSaturated: false }
}

/** The INDEPENDENT stepwise dot-product reference: fold at EVERY step from the previous folded value
 *  (CP-025 P2). Correct for both wrap and saturate; flags are sticky across steps. */
export function referenceDotProduct(a: number[], b: number[], mode: OverflowMode): { value: number; overflow: boolean; saturated: boolean } {
  assertMode(mode)
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) throw new Error('referenceDotProduct needs two equal-length arrays')
  if (a.length > MAX_DOT_LENGTH) throw new Error(`vector length ${a.length} exceeds MAX_DOT_LENGTH (${MAX_DOT_LENGTH})`)
  let acc = 0, overflow = false, saturated = false
  for (let i = 0; i < a.length; i++) {
    const r = macStepRef(acc, a[i], b[i], mode)
    acc = r.expectedValue; overflow ||= r.expectedOverflow; saturated ||= r.expectedSaturated
  }
  return { value: acc, overflow, saturated }
}
