import crypto from 'crypto'
import { exactHash } from '../seclab/evidence'
import {
  dotProduct, referenceDotProduct, macStepRef,
  int8Mul, accumulateInt32,
  INT8_MIN, INT8_MAX, MAX_DOT_LENGTH,
  type OverflowMode, type StepRef,
} from './mac'

/**
 * W-07: independent verification of the Goga-MAC reference model, with reproducible reports.
 *
 * CP-023 corrections:
 *   - Per-step BigInt saturation reference: each step's overflow AND saturation flags are verified
 *     independently, not just the final accumulated value.
 *   - Fingerprint now binds: exact input vectors, configuration (length, mode), arithmetic mode,
 *     model version, and per-step flag results — not just final values.
 *   - Invalid modes, non-integer operands and excessive vector sizes are rejected before any
 *     verification attempt.
 *   - RTL-supported wrap behaviour is clearly distinguished from software-only saturation in the
 *     report (rtlSupported field).
 */

/** Maximum total steps across all cases in a single stepVerify run (CP-026 P3 D6). */
export const MAX_STEP_VERIFY_TOTAL = 500_000

/**
 * CP-027 P3: maximum total elements across all cases in ANY verifyMac run — enforced WITH AND
 * WITHOUT step verification. The per-case MAX_DOT_LENGTH cap alone does not bound a run with a huge
 * NUMBER of cases, so a caller could enumerate an unbounded aggregate workload by passing many
 * max-length cases without ever asking for step verification. This aggregate bound closes that.
 * It is ≥ MAX_DOT_LENGTH so a single maximal case is still accepted.
 */
export const MAX_VERIFY_TOTAL = 2_000_000


export const MODEL_VERSION = '0.3.0'

export interface MacCase { name: string; a: number[]; b: number[] }

export interface MacStepResult {
  index: number
  a: number; b: number
  modelValue: number; modelOverflow: boolean; modelSaturated: boolean
  refValue: number; refOverflow: boolean; refSaturated: boolean
  valueMatch: boolean; overflowMatch: boolean; saturatedMatch: boolean
  /** CP-027 P3: CUMULATIVE (sticky) flags up to and including this step — once set they stay set, as
   *  the hardware latch does. Verified independently for model and reference so a stickiness defect
   *  (a flag that fails to latch, or latches spuriously) is caught at the step it occurs. */
  modelOverflowSticky: boolean; modelSaturatedSticky: boolean
  refOverflowSticky: boolean; refSaturatedSticky: boolean
  stickyMatch: boolean
}

export interface MacCaseResult {
  name: string; length: number; mode: OverflowMode
  /** True when this mode is directly implemented in the RTL (wrap only). */
  rtlSupported: boolean
  modelValue: number; modelOverflow: boolean; modelSaturated: boolean
  referenceValue: number; referenceOverflow: boolean; referenceSaturated: boolean
  valueMatch: boolean; overflowMatch: boolean; saturatedMatch: boolean
  /** Full per-step verification (populated when stepVerify is requested). */
  steps?: MacStepResult[]
  /** CP-027 P3: true when every per-step comparison (value, flags, sticky flags) matched AND the
   *  final cumulative sticky flags reconcile with the aggregate flags. Undefined when no step
   *  verification was requested. An intermediate step mismatch drives this — and `match` — false. */
  stepsMatch?: boolean
  match: boolean
}

export interface MacVerificationReport {
  id: string; at: string; mode: OverflowMode; modelVersion: string
  /** True when this mode is directly implemented in the RTL (wrap only). */
  rtlSupported: boolean
  /** Whether per-step verification was requested — a recorded SETTING, replayed on reproduction. */
  stepVerify: boolean
  cases: MacCaseResult[]
  allMatch: boolean
  /** Fingerprint binding: mode, modelVersion, stepVerify, input vectors, config, per-case AND
   *  per-STEP results (CP-025 P2 defect 4). */
  fingerprint: string
}

/** The independent per-case reference: STEPWISE fold (CP-025 P2), correct for wrap and saturate. */
function caseRef(a: number[], b: number[], mode: OverflowMode): { value: number; overflow: boolean; saturated: boolean } {
  return referenceDotProduct(a, b, mode)
}

/** Per-step verification: run the model step-by-step and compare each step against the independent
 *  reference, which folds from the PREVIOUS FOLDED value every step (not a never-folded exact sum). */
function verifySteps(a: number[], b: number[], mode: OverflowMode): MacStepResult[] {
  let modelAcc = 0
  let refAcc = 0
  // CP-027 P3: cumulative (sticky) flags — latched independently for model and reference.
  let modelOvfSticky = false, modelSatSticky = false
  let refOvfSticky = false, refSatSticky = false
  const steps: MacStepResult[] = []
  for (let i = 0; i < a.length; i++) {
    const modelR = accumulateInt32(modelAcc, int8Mul(a[i], b[i]), mode)
    const ref: StepRef = macStepRef(refAcc, a[i], b[i], mode)
    modelOvfSticky ||= modelR.overflow; modelSatSticky ||= modelR.saturated
    refOvfSticky ||= ref.expectedOverflow; refSatSticky ||= ref.expectedSaturated
    steps.push({
      index: i, a: a[i], b: b[i],
      modelValue: modelR.value, modelOverflow: modelR.overflow, modelSaturated: modelR.saturated,
      refValue: ref.expectedValue, refOverflow: ref.expectedOverflow, refSaturated: ref.expectedSaturated,
      valueMatch: modelR.value === ref.expectedValue,
      overflowMatch: modelR.overflow === ref.expectedOverflow,
      saturatedMatch: modelR.saturated === ref.expectedSaturated,
      modelOverflowSticky: modelOvfSticky, modelSaturatedSticky: modelSatSticky,
      refOverflowSticky: refOvfSticky, refSaturatedSticky: refSatSticky,
      stickyMatch: modelOvfSticky === refOvfSticky && modelSatSticky === refSatSticky,
    })
    modelAcc = modelR.value
    refAcc = ref.expectedValue
  }
  return steps
}

/** A deterministic PRNG (mulberry32) so "randomized" vectors are reproducible from a seed. */
function mulberry32(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6D2B79F5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** A deterministic random INT8 vector of length n. */
export function randomInt8Vector(n: number, rng: () => number): number[] {
  return Array.from({ length: n }, () => INT8_MIN + Math.floor(rng() * (INT8_MAX - INT8_MIN + 1)))
}

/** Boundary cases (all-max, all-min, mixed extremes, zeros) plus a batch of randomized vectors.
 *  Vectors are capped at MAX_DOT_LENGTH; the overflow-push case uses a bounded length. */
export function standardMacCases(opts: { randomCount?: number; length?: number; seed?: number } = {}): MacCase[] {
  const length = opts.length ?? 64
  const rng = mulberry32(opts.seed ?? 0x9E3779B9)
  const fill = (v: number) => Array.from({ length }, () => v)
  // Overflow-push: large enough to overflow INT32 but within MAX_DOT_LENGTH.
  const ovfLen = Math.min(200_000, MAX_DOT_LENGTH)
  const cases: MacCase[] = [
    { name: 'all +max·+max', a: fill(INT8_MAX), b: fill(INT8_MAX) },
    { name: 'all -min·-min', a: fill(INT8_MIN), b: fill(INT8_MIN) },
    { name: 'all +max·-min', a: fill(INT8_MAX), b: fill(INT8_MIN) },
    { name: 'all zeros',     a: fill(0),        b: fill(0) },
    { name: 'ones and max',  a: fill(1),        b: fill(INT8_MAX) },
    { name: 'overflow push (wide, large)',
      a: Array.from({ length: ovfLen }, () => INT8_MIN),
      b: Array.from({ length: ovfLen }, () => INT8_MAX) },
  ]
  for (let i = 0; i < (opts.randomCount ?? 8); i++)
    cases.push({ name: `random#${i}`, a: randomInt8Vector(length, rng), b: randomInt8Vector(length, rng) })
  return cases
}

function newId(given?: string): string {
  if (given && given.trim()) return given.trim()
  try { return `mac-${crypto.randomUUID()}` } catch { return `mac-${Date.now()}` }
}

/** Run the verification and capture a reproducible, fingerprinted report.
 *  stepVerify=true runs per-step flag verification (slower but thorough). */
export function verifyMac(
  cases: MacCase[],
  mode: OverflowMode = 'wrap',
  opts: { id?: string; at?: string; stepVerify?: boolean } = {},
): MacVerificationReport {
  if (typeof mode !== 'string' || !['wrap', 'saturate'].includes(mode))
    throw new Error(`overflow mode must be 'wrap' or 'saturate' (got ${String(mode)})`)
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at)))
    throw new Error(`invalid timestamp "${opts.at}"`)
  // PASS 1 — cheap structural validation (array-ness, equal length, per-case MAX_DOT_LENGTH) and the
  // aggregate-workload bound. This runs BEFORE the O(total-elements) integer scan so an excessive
  // aggregate is rejected without first iterating millions of elements.
  let totalElements = 0
  for (const c of cases) {
    if (!Array.isArray(c.a) || !Array.isArray(c.b) || c.a.length !== c.b.length)
      throw new Error(`case "${c.name}": a and b must be equal-length arrays`)
    if (c.a.length > MAX_DOT_LENGTH)
      throw new Error(`case "${c.name}": vector length ${c.a.length} exceeds MAX_DOT_LENGTH (${MAX_DOT_LENGTH})`)
    totalElements += c.a.length
  }
  // CP-027 P3: bound the AGGREGATE workload across all cases — enforced WITH AND WITHOUT step
  // verification, so a run with many max-length cases cannot enumerate an unbounded total.
  if (totalElements > MAX_VERIFY_TOTAL)
    throw new Error(`total verification work ${totalElements} exceeds MAX_VERIFY_TOTAL (${MAX_VERIFY_TOTAL})`)
  // PASS 2 — per-element integer validation (bounded now that the aggregate is capped).
  for (const c of cases) {
    for (let i = 0; i < c.a.length; i++) {
      if (typeof c.a[i] !== 'number' || !Number.isInteger(c.a[i]))
        throw new Error(`case "${c.name}" a[${i}]: must be an integer (got ${String(c.a[i])})`)
      if (typeof c.b[i] !== 'number' || !Number.isInteger(c.b[i]))
        throw new Error(`case "${c.name}" b[${i}]: must be an integer (got ${String(c.b[i])})`)
    }
  }
  // CP-026 P3 D6: step verification is heavier, so it carries a stricter aggregate bound.
  if (opts.stepVerify && totalElements > MAX_STEP_VERIFY_TOTAL)
    throw new Error(`total step-verification work ${totalElements} exceeds MAX_STEP_VERIFY_TOTAL (${MAX_STEP_VERIFY_TOTAL})`)
  const rtlSupported = mode === 'wrap'
  const results: MacCaseResult[] = cases.map(c => {
    const m = dotProduct(c.a, c.b, mode)
    const ref = caseRef(c.a, c.b, mode)
    const steps = opts.stepVerify ? verifySteps(c.a, c.b, mode) : undefined
    const valueMatch = m.value === ref.value
    const overflowMatch = m.overflow === ref.overflow
    const saturatedMatch = m.saturated === ref.saturated
    // CP-027 P3: the verdict must fold in EVERY per-step result. An intermediate step mismatch —
    // value, instantaneous flag, OR cumulative sticky flag — makes the case (and so allMatch) fail,
    // even if the final aggregate happens to agree. When steps are present, the final cumulative
    // sticky flags must also reconcile with the aggregate flags (ties per-step evidence to the
    // aggregate verdict so neither can silently disagree with the other).
    let stepsMatch: boolean | undefined
    if (steps) {
      const perStep = steps.every(s => s.valueMatch && s.overflowMatch && s.saturatedMatch && s.stickyMatch)
      const last = steps[steps.length - 1]
      const reconciles = steps.length === 0 || (
        last.modelOverflowSticky === m.overflow && last.modelSaturatedSticky === m.saturated &&
        last.refOverflowSticky === ref.overflow && last.refSaturatedSticky === ref.saturated
      )
      stepsMatch = perStep && reconciles
    }
    return {
      name: c.name, length: c.a.length, mode, rtlSupported,
      modelValue: m.value, modelOverflow: m.overflow, modelSaturated: m.saturated,
      referenceValue: ref.value, referenceOverflow: ref.overflow, referenceSaturated: ref.saturated,
      valueMatch, overflowMatch, saturatedMatch,
      steps, stepsMatch,
      match: valueMatch && overflowMatch && saturatedMatch && (stepsMatch ?? true),
    }
  })
  const report: MacVerificationReport = {
    id: newId(opts.id),
    at: (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString(),
    mode, modelVersion: MODEL_VERSION, rtlSupported,
    stepVerify: !!opts.stepVerify,
    cases: results,
    allMatch: results.every(r => r.match),
    fingerprint: '',
  }
  report.fingerprint = computeMacFingerprint(report, cases)
  return report
}

/** Fingerprint binding: mode, modelVersion, input vectors (names+lengths), config, per-case flag results. */
export function computeMacFingerprint(report: MacVerificationReport, cases: MacCase[]): string {
  return exactHash({
    mode: report.mode,
    modelVersion: report.modelVersion,
    rtlSupported: report.rtlSupported,
    stepVerify: report.stepVerify,
    // Bind the FULL input vectors so any difference anywhere produces a different fingerprint (D1).
    inputs: cases.map(c => ({ name: c.name, length: c.a.length, a: c.a, b: c.b })),
    cases: report.cases.map(c => ({
      name: c.name, length: c.length, rtlSupported: c.rtlSupported, mode: c.mode,
      modelValue: c.modelValue, modelOverflow: c.modelOverflow, modelSaturated: c.modelSaturated,
      referenceValue: c.referenceValue, referenceOverflow: c.referenceOverflow, referenceSaturated: c.referenceSaturated,
      valueMatch: c.valueMatch, overflowMatch: c.overflowMatch, saturatedMatch: c.saturatedMatch,
      // CP-027 P3: bind the per-step verdict and the per-step sticky evidence too, so the fingerprint
      // certifies the FULL verification (value, flags, sticky flags, reconciliation), not just finals.
      stepsMatch: c.stepsMatch ?? null,
      match: c.match,
      // CP-025 P2 defect 4: ALL step-verification evidence is bound into the fingerprint.
      steps: (c.steps ?? []).map(s => ({
        index: s.index, a: s.a, b: s.b,
        modelValue: s.modelValue, modelOverflow: s.modelOverflow, modelSaturated: s.modelSaturated,
        refValue: s.refValue, refOverflow: s.refOverflow, refSaturated: s.refSaturated,
        valueMatch: s.valueMatch, overflowMatch: s.overflowMatch, saturatedMatch: s.saturatedMatch,
        modelOverflowSticky: s.modelOverflowSticky, modelSaturatedSticky: s.modelSaturatedSticky,
        refOverflowSticky: s.refOverflowSticky, refSaturatedSticky: s.refSaturatedSticky,
        stickyMatch: s.stickyMatch,
      })),
    })),
    allMatch: report.allMatch,
  })
}

/** Re-run verification over the same cases and confirm the report reproduces and was not tampered. */
export function reproduceMac(
  report: MacVerificationReport,
  cases: MacCase[],
): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []
  if (computeMacFingerprint(report, cases) !== report.fingerprint)
    reasons.push('the report does not match its own fingerprint — it was altered after it was recorded (tampering)')
  // CP-025 P2 defect 5: reproduce with the ORIGINAL verification settings (mode AND stepVerify).
  const fresh = verifyMac(cases, report.mode, { at: report.at, stepVerify: report.stepVerify })
  if (fresh.fingerprint !== report.fingerprint)
    reasons.push('re-running the verification produced a different fingerprint — it does not reproduce')
  return { reproducible: reasons.length === 0, reasons }
}
