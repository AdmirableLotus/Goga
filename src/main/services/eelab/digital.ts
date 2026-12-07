/**
 * W-06: a bounded digital-logic laboratory — Boolean gates, truth tables, half/full adders and
 * binary arithmetic. Pure, offline and BOUNDED (input counts and bit widths are capped), so a truth
 * table or an adder cannot be asked to enumerate an unbounded space.
 *
 * This is the on-ramp to Verilog / SystemVerilog, FPGA development and AI-accelerator research: the
 * same gate and adder primitives, verified against independently computed references.
 */

export type Bit = 0 | 1
/** Max inputs for a truth table (2^MAX_TT_INPUTS rows) and max width for binary arithmetic. */
export const MAX_TT_INPUTS = 12
export const MAX_BITS = 32

function bit(x: unknown, name = 'bit'): Bit {
  if (x === 0 || x === 1) return x
  if (x === true) return 1
  if (x === false) return 0
  throw new Error(`${name} must be 0 or 1 (got ${String(x)})`)
}

// ── Boolean gates ───────────────────────────────────────────────────────────────────────────────
export const gates = {
  not: (a: Bit): Bit => (bit(a) ? 0 : 1),
  and: (a: Bit, b: Bit): Bit => (bit(a) && bit(b) ? 1 : 0),
  or: (a: Bit, b: Bit): Bit => (bit(a) || bit(b) ? 1 : 0),
  xor: (a: Bit, b: Bit): Bit => (bit(a) ^ bit(b)) as Bit,
  nand: (a: Bit, b: Bit): Bit => (bit(a) && bit(b) ? 0 : 1),
  nor: (a: Bit, b: Bit): Bit => (bit(a) || bit(b) ? 0 : 1),
  xnor: (a: Bit, b: Bit): Bit => ((bit(a) ^ bit(b)) ? 0 : 1),
} as const
export type GateName = keyof typeof gates

export interface TruthRow { inputs: Bit[]; output: Bit }
/** The full truth table of a Boolean function of `arity` inputs. Bounded by MAX_TT_INPUTS. */
export function truthTable(fn: (...inputs: Bit[]) => Bit, arity: number): TruthRow[] {
  if (!Number.isInteger(arity) || arity < 1 || arity > MAX_TT_INPUTS) throw new Error(`arity must be an integer in 1..${MAX_TT_INPUTS} (got ${arity})`)
  const rows: TruthRow[] = []
  for (let n = 0; n < (1 << arity); n++) {
    const inputs: Bit[] = []
    for (let i = arity - 1; i >= 0; i--) inputs.push(((n >> i) & 1) as Bit)
    rows.push({ inputs, output: bit(fn(...inputs), 'gate output') })
  }
  return rows
}

// ── Adders ──────────────────────────────────────────────────────────────────────────────────────
export interface AdderOut { sum: Bit; carry: Bit }
/** Half adder: sum = a XOR b, carry = a AND b. */
export function halfAdder(a: Bit, b: Bit): AdderOut {
  return { sum: gates.xor(a, b), carry: gates.and(a, b) }
}
/** Full adder: from two half adders and an OR of the carries. */
export function fullAdder(a: Bit, b: Bit, cin: Bit): AdderOut {
  const h1 = halfAdder(a, b)
  const h2 = halfAdder(h1.sum, bit(cin))
  return { sum: h2.sum, carry: gates.or(h1.carry, h2.carry) }
}

export interface RippleAddResult { a: Bit[]; b: Bit[]; sum: Bit[]; carryOut: Bit }
/** Ripple-carry addition of two equal-width bit vectors (LSB-first), bounded by MAX_BITS. */
export function rippleAdd(a: Bit[], b: Bit[]): RippleAddResult {
  if (a.length !== b.length) throw new Error('ripple adder needs two equal-width bit vectors')
  if (a.length < 1 || a.length > MAX_BITS) throw new Error(`bit width must be 1..${MAX_BITS} (got ${a.length})`)
  const A = a.map(x => bit(x)), B = b.map(x => bit(x))
  const sum: Bit[] = []
  let carry: Bit = 0
  for (let i = 0; i < A.length; i++) { const fa = fullAdder(A[i], B[i], carry); sum.push(fa.sum); carry = fa.carry }
  return { a: A, b: B, sum, carryOut: carry }
}

// ── Binary arithmetic (with an independent analytical reference) ──────────────────────────────────
/** Little-endian (LSB first) bits → unsigned integer. */
export function bitsToUint(bits: Bit[]): number {
  // Arithmetic, NOT the bitwise `<<`: JS bit-shifts operate on SIGNED 32-bit ints, so `1 << 31`
  // is negative and `bit << 31` would corrupt bit 31 (0x80000000..0xFFFFFFFF). `2 ** i` stays
  // unsigned and correct for the full 32-bit range (values up to 2^32−1 are exact doubles).
  return bits.reduce<number>((acc, b, i) => acc + bit(b) * 2 ** i, 0)
}
/** Unsigned integer → little-endian bits of the given width (throws if it does not fit). */
export function uintToBits(value: number, width: number): Bit[] {
  if (!Number.isInteger(value) || value < 0) throw new Error(`value must be a non-negative integer (got ${value})`)
  if (!Number.isInteger(width) || width < 1 || width > MAX_BITS) throw new Error(`width must be 1..${MAX_BITS} (got ${width})`)
  if (value >= 2 ** width) throw new Error(`value ${value} does not fit in ${width} bits`)
  const bits: Bit[] = []
  // Arithmetic extraction (not signed `>>`) so bit 31 of a value ≥ 0x80000000 is read correctly.
  for (let i = 0; i < width; i++) bits.push((Math.floor(value / 2 ** i) % 2) as Bit)
  return bits
}

export interface BinaryAddResult {
  width: number; a: number; b: number
  /** The ripple-carry sum as an unsigned integer (wrapped to the width). */
  sum: number
  carryOut: Bit
  overflow: boolean
  /** The independent analytical reference: ordinary integer addition, wrapped to the width. */
  analyticalSum: number
  error: number
}
/** Add two unsigned integers via the ripple-carry adder and compare against integer arithmetic. */
export function binaryAdd(a: number, b: number, width: number): BinaryAddResult {
  const A = uintToBits(a, width), B = uintToBits(b, width)
  const { sum: sumBits, carryOut } = rippleAdd(A, B)
  const sum = bitsToUint(sumBits)
  const analyticalSum = (a + b) % (2 ** width)   // independent reference (wrapped)
  const overflow = carryOut === 1
  return { width, a, b, sum, carryOut, overflow, analyticalSum, error: Math.abs(sum - analyticalSum) }
}
