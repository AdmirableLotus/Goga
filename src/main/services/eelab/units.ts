/**
 * W-06: unit and component-value validation for the electrical-engineering laboratory.
 *
 * A circuit simulation is only trustworthy if its inputs are physically sane: a resistance is a
 * positive, finite number of ohms; a capacitance a positive, finite number of farads; a time step
 * positive and no larger than the span. These validators refuse NaN, infinity and out-of-range
 * values up front, so a bad input is a clear error rather than a silent NaN in the results.
 *
 * Pure and offline — no hardware, no measurement, just arithmetic over the values handed in.
 */

export type Unit = 'ohm' | 'farad' | 'volt' | 'second' | 'hertz' | 'ampere' | 'ratio'

interface UnitSpec { positive: boolean; min: number; max: number; label: string }
const SPECS: Record<Unit, UnitSpec> = {
  ohm: { positive: true, min: 1e-6, max: 1e15, label: 'resistance (Ω)' },   // D2: raised to 1 PΩ to support TΩ-range circuits
  farad: { positive: true, min: 1e-18, max: 1, label: 'capacitance (F)' },
  volt: { positive: false, min: -1e6, max: 1e6, label: 'voltage (V)' },
  second: { positive: false, min: 0, max: 1e6, label: 'time (s)' },
  hertz: { positive: true, min: 1e-6, max: 1e12, label: 'frequency (Hz)' },
  ampere: { positive: false, min: -1e6, max: 1e6, label: 'current (A)' },
  ratio: { positive: false, min: -1e9, max: 1e9, label: 'ratio' },
}

/** Validate a single value in a given unit, throwing a clear error if it is not physical. */
export function validateValue(name: string, value: number, unit: Unit): number {
  const spec = SPECS[unit]
  if (!spec) throw new Error(`unknown unit "${unit}"`)
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${name} must be a finite number of ${spec.label} (got ${String(value)})`)
  if (spec.positive && value <= 0) throw new Error(`${name} must be a positive ${spec.label} (got ${value})`)
  if (value < spec.min || value > spec.max) throw new Error(`${name} is out of range for ${spec.label} (got ${value}, allowed ${spec.min}..${spec.max})`)
  return value
}

const SI: Record<string, number> = { p: 1e-12, n: 1e-9, u: 1e-6, µ: 1e-6, m: 1e-3, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12 }

/**
 * Parse a number with an optional SI suffix: "4.7k" → 4700, "10u" → 1e-5, "100" → 100. The suffix
 * is case-sensitive where it matters (m = milli, M = mega). Throws on anything it cannot parse.
 */
export function parseSi(text: string | number): number {
  if (typeof text === 'number') { if (!Number.isFinite(text)) throw new Error(`not a finite number: ${text}`); return text }
  const m = String(text).trim().match(/^(-?\d+(?:\.\d+)?)\s*([pnuµmkKMGT]?)$/)
  if (!m) throw new Error(`cannot parse SI value "${text}"`)
  const base = Number(m[1])
  const mult = m[2] ? SI[m[2]] : 1
  const value = base * mult
  if (!Number.isFinite(value)) throw new Error(`SI value "${text}" is not finite`)
  return value
}
