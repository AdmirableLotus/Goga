import crypto from 'crypto'
import { exactHash } from '../seclab/evidence'
import {
  dotProduct, exactDotProductBigInt, bigIntWrapInt32, INT8_MIN, INT8_MAX, INT32_MIN, INT32_MAX, type OverflowMode,
} from './mac'

/**
 * W-07: independent verification of the Goga-MAC reference model, with reproducible reports.
 *
 * Each case runs the reference model's INT8 dot product and compares it against an INDEPENDENT
 * computation (exact BigInt, then folded to the chosen overflow behaviour). Cases cover boundary
 * values and deterministic randomized vectors. The report is fingerprinted (reusing the W-05
 * evidence core's exactHash) so a verification run is reproducible and tamper-evident.
 */

export interface MacCase { name: string; a: number[]; b: number[] }
export interface MacCaseResult {
  name: string; length: number
  modelValue: number; modelOverflow: boolean; modelSaturated: boolean
  referenceValue: number; match: boolean
}
export interface MacVerificationReport {
  id: string; at: string; mode: OverflowMode
  cases: MacCaseResult[]
  allMatch: boolean
  fingerprint: string
}

/** The independent expectation for a case under a given overflow mode (exact BigInt → mode fold). */
function referenceValue(a: number[], b: number[], mode: OverflowMode): number {
  const exact = exactDotProductBigInt(a, b)
  if (mode === 'saturate') return exact > BigInt(INT32_MAX) ? INT32_MAX : exact < BigInt(INT32_MIN) ? INT32_MIN : Number(exact)
  return bigIntWrapInt32(exact)
}

/** A deterministic PRNG (mulberry32) so "randomized" vectors are reproducible from a seed. */
function mulberry32(seed: number): () => number {
  let s = seed >>> 0
  return () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}

/** A deterministic random INT8 vector of length n. */
export function randomInt8Vector(n: number, rng: () => number): number[] {
  return Array.from({ length: n }, () => INT8_MIN + Math.floor(rng() * (INT8_MAX - INT8_MIN + 1)))
}

/** Boundary cases (all-max, all-min, mixed extremes, zeros) plus a batch of randomized vectors. */
export function standardMacCases(opts: { randomCount?: number; length?: number; seed?: number } = {}): MacCase[] {
  const length = opts.length ?? 64
  const rng = mulberry32(opts.seed ?? 0x9E3779B9)
  const fill = (v: number) => Array.from({ length }, () => v)
  const cases: MacCase[] = [
    { name: 'all +max·+max', a: fill(INT8_MAX), b: fill(INT8_MAX) },
    { name: 'all -min·-min', a: fill(INT8_MIN), b: fill(INT8_MIN) },     // -128·-128 = +16384 each → large positive
    { name: 'all +max·-min', a: fill(INT8_MAX), b: fill(INT8_MIN) },     // large negative
    { name: 'all zeros', a: fill(0), b: fill(0) },
    { name: 'ones and max', a: fill(1), b: fill(INT8_MAX) },
    { name: 'overflow push (wide, large)', a: Array.from({ length: 200000 }, () => INT8_MIN), b: Array.from({ length: 200000 }, () => INT8_MAX) },
  ]
  for (let i = 0; i < (opts.randomCount ?? 8); i++) cases.push({ name: `random#${i}`, a: randomInt8Vector(length, rng), b: randomInt8Vector(length, rng) })
  return cases
}

function newId(given?: string): string {
  if (given && given.trim()) return given.trim()
  try { return `mac-${crypto.randomUUID()}` } catch { return `mac-${Date.now()}` }
}

/** Run the verification and capture a reproducible report. */
export function verifyMac(cases: MacCase[], mode: OverflowMode = 'wrap', opts: { id?: string; at?: string } = {}): MacVerificationReport {
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at))) throw new Error(`invalid timestamp "${opts.at}"`)
  const results: MacCaseResult[] = cases.map(c => {
    const m = dotProduct(c.a, c.b, mode)
    const reference = referenceValue(c.a, c.b, mode)
    return { name: c.name, length: c.a.length, modelValue: m.value, modelOverflow: m.overflow, modelSaturated: m.saturated, referenceValue: reference, match: m.value === reference }
  })
  const report: MacVerificationReport = {
    id: newId(opts.id), at: (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString(),
    mode, cases: results, allMatch: results.every(r => r.match), fingerprint: '',
  }
  report.fingerprint = computeMacFingerprint(report)
  return report
}

/** Fingerprint binding the mode and every case's identity/model/reference/match (id/time excluded). */
export function computeMacFingerprint(report: MacVerificationReport): string {
  return exactHash({
    mode: report.mode,
    cases: report.cases.map(c => ({ name: c.name, length: c.length, modelValue: c.modelValue, modelOverflow: c.modelOverflow, modelSaturated: c.modelSaturated, referenceValue: c.referenceValue, match: c.match })),
    allMatch: report.allMatch,
  })
}

/** Re-run verification over the same cases and confirm the report reproduces and was not tampered. */
export function reproduceMac(report: MacVerificationReport, cases: MacCase[]): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []
  if (computeMacFingerprint(report) !== report.fingerprint) reasons.push('the report does not match its own fingerprint — it was altered after it was recorded (tampering)')
  const fresh = verifyMac(cases, report.mode)
  if (fresh.fingerprint !== report.fingerprint) reasons.push('re-running the verification produced a different fingerprint — it does not reproduce')
  return { reproducible: reasons.length === 0, reasons }
}
