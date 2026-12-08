import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * W-07 CP-027 P3 — harden the verification verdict and the aggregate workload bound.
 * Base commit for the regression demonstration: d0c36bd.
 *
 * DEFECT REPRODUCTIONS (each fails on d0c36bd, passes on the fix):
 *  #2 verdict   — an intermediate per-step mismatch must make allMatch=false, even when the case-level
 *                 AGGREGATE comparison happens to agree. The base folded only aggregate matches into
 *                 the verdict, so a wrong intermediate step was invisible. Injected here through the
 *                 REAL verifier by corrupting one model step.
 *  #4 sticky    — cumulative (sticky) overflow/saturation flags are verified per step and must
 *                 reconcile with the aggregate; a step-level sticky corruption fails the verdict.
 *  #5 workload  — the aggregate element budget is enforced WITH AND WITHOUT step verification.
 *  #6 binding   — the per-step verdict and sticky evidence are bound into the fingerprint.
 *
 * CONTROLS (pass on base too): an honest run still verifies clean; a within-budget run is accepted.
 */

// A hoisted control block so the mock factory (hoisted above imports) and the tests share state.
const ctl = vi.hoisted(() => ({ calls: 0, corruptValueAt: -1, forceOverflowAt: -1 }))

// Mock the mac module so report.ts's DIRECT calls to accumulateInt32 (made inside verifySteps) can be
// corrupted at a chosen step. dotProduct/referenceDotProduct call mac.ts's module-internal functions,
// so the AGGREGATE comparison is untouched — only the per-step model path is perturbed. That is
// exactly the condition the hardened verdict must catch: aggregate agrees, a step does not.
vi.mock('../maclab/mac', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../maclab/mac')>()
  return {
    ...actual,
    accumulateInt32: (acc: number, addend: number, mode?: 'wrap' | 'saturate') => {
      ctl.calls++
      const r = mode === undefined ? actual.accumulateInt32(acc, addend) : actual.accumulateInt32(acc, addend, mode)
      if (ctl.calls === ctl.corruptValueAt) return { ...r, value: r.value + 1 }
      if (ctl.calls === ctl.forceOverflowAt) return { ...r, overflow: true }
      return r
    },
  }
})

import { verifyMac, computeMacFingerprint, type MacCase } from '../maclab/report'

// The aggregate element budget (report.ts MAX_VERIFY_TOTAL). Hardcoded here, not imported, so this
// file still loads against the base commit (which lacks the export) and each test fails on its own
// behavioural merits rather than a module-load error.
const MAX_VERIFY_TOTAL = 2_000_000

beforeEach(() => { ctl.calls = 0; ctl.corruptValueAt = -1; ctl.forceOverflowAt = -1 })

describe('W-07 CP-027 P3 — an intermediate step mismatch invalidates the verdict (#2)', () => {
  it('[DEFECT REPRO] allMatch is false when a step model VALUE is wrong but the aggregate agrees', () => {
    // Single-element case: verifySteps makes exactly one direct accumulateInt32 call (ctl.calls===1).
    // dotProduct (aggregate model) uses mac.ts's internal accumulate, so it stays correct.
    const cases: MacCase[] = [{ name: 'c', a: [2], b: [3] }]
    ctl.corruptValueAt = 1
    const r = verifyMac(cases, 'wrap', { stepVerify: true, at: '2026-12-08T00:00:00Z' })

    // The aggregate comparison still matches (the corruption was only in the step path)...
    expect(r.cases[0].valueMatch).toBe(true)
    expect(r.cases[0].overflowMatch).toBe(true)
    expect(r.cases[0].saturatedMatch).toBe(true)
    // ...but the step mismatch must drive the verdict false. Base: allMatch=true (defect).
    expect(r.cases[0].steps![0].valueMatch).toBe(false)
    expect(r.cases[0].stepsMatch).toBe(false)
    expect(r.cases[0].match).toBe(false)
    expect(r.allMatch).toBe(false)
  })

  it('[DEFECT REPRO] allMatch is false when a step sticky OVERFLOW flag is wrong (#4)', () => {
    const cases: MacCase[] = [{ name: 'c', a: [2], b: [3] }]
    ctl.forceOverflowAt = 1   // step 0 model spuriously reports overflow; reference does not
    const r = verifyMac(cases, 'wrap', { stepVerify: true, at: '2026-12-08T00:00:00Z' })
    expect(r.cases[0].steps![0].overflowMatch).toBe(false)
    // Sticky model-overflow latches true while the reference's stays false → stickyMatch false too.
    expect(r.cases[0].steps![0].stickyMatch).toBe(false)
    expect(r.cases[0].stepsMatch).toBe(false)
    expect(r.allMatch).toBe(false)
  })

  it('[CONTROL] an honest step-verified run matches at every step and in aggregate', () => {
    // CONTROL — passes on the base too: it asserts only fields that exist on the base (allMatch and
    // the per-step value/flag matches). It proves the harness is sound, not the hardened verdict.
    const cases: MacCase[] = [{ name: 'c', a: [2, -4, 7], b: [3, 5, -1] }]
    const r = verifyMac(cases, 'wrap', { stepVerify: true, at: '2026-12-08T00:00:00Z' })
    expect(r.allMatch).toBe(true)
    expect(r.cases[0].steps!.every(s => s.valueMatch && s.overflowMatch && s.saturatedMatch)).toBe(true)
  })
})

describe('W-07 CP-027 P3 — aggregate workload bound with AND without step verification (#5)', () => {
  it('[DEFECT REPRO] rejects an excessive aggregate element count WITHOUT step verification', () => {
    // Three max-ish cases totalling > MAX_VERIFY_TOTAL. The base only bounded the step-verify path, so
    // this non-step run was unbounded and would attempt the full aggregate workload.
    const big = Array(700_000).fill(1)
    const cases: MacCase[] = [
      { name: 'c0', a: big, b: big },
      { name: 'c1', a: big, b: big },
      { name: 'c2', a: big, b: big },
    ]
    expect(cases.reduce((n, c) => n + c.a.length, 0)).toBeGreaterThan(MAX_VERIFY_TOTAL)
    expect(() => verifyMac(cases, 'wrap', { stepVerify: false })).toThrow(/MAX_VERIFY_TOTAL|total verification work/)
  })

  it('[CONTROL] a single maximal-but-within-budget case is still accepted without step verification', () => {
    const big = Array(200_000).fill(1)
    expect(() => verifyMac([{ name: 'big', a: big, b: big }], 'wrap', { stepVerify: false })).not.toThrow()
  })
})

describe('W-07 CP-027 P3 — fingerprint binds the per-step verdict and sticky evidence (#6)', () => {
  it('[DEFECT REPRO] the fingerprint changes when the step sticky evidence changes', () => {
    // A clean step-verified report. Recompute its fingerprint, then mutate a per-step sticky field in
    // a structural copy: because the sticky evidence is now bound, the recomputed fingerprint differs.
    const cases: MacCase[] = [{ name: 'c', a: [INT8_pair()[0]], b: [INT8_pair()[1]] }]
    const r = verifyMac(cases, 'wrap', { stepVerify: true, at: '2026-12-08T00:00:00Z' })
    expect(computeMacFingerprint(r, cases)).toBe(r.fingerprint)   // self-consistent

    const tampered = structuredClone(r)
    tampered.cases[0].steps![0].modelOverflowSticky = !tampered.cases[0].steps![0].modelOverflowSticky
    // Base did not bind sticky flags → the mutation would NOT change the recomputed fingerprint there.
    expect(computeMacFingerprint(tampered, cases)).not.toBe(r.fingerprint)
  })

  it('[DEFECT REPRO] the fingerprint changes when stepsMatch changes', () => {
    const cases: MacCase[] = [{ name: 'c', a: [5], b: [5] }]
    const r = verifyMac(cases, 'wrap', { stepVerify: true, at: '2026-12-08T00:00:00Z' })
    const tampered = structuredClone(r)
    tampered.cases[0].stepsMatch = false
    expect(computeMacFingerprint(tampered, cases)).not.toBe(r.fingerprint)
  })
})

/** Two small valid INT8 operands (kept trivial; the value is immaterial to the binding test). */
function INT8_pair(): [number, number] { return [6, 7] }
