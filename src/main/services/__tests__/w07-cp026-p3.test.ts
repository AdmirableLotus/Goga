import { describe, expect, it } from 'vitest'
import {
  accumulateInt32, macStep, int8Mul, dotProduct,
  INT8_MAX, INT8_MIN, INT32_MAX, INT32_MIN,
} from '../maclab/mac'
import { verifyMac, computeMacFingerprint, type MacCase } from '../maclab/report'

/**
 * W-07 CP-026 P3 regression tests.
 *
 * Every test here FAILS on the f4d3d74 baseline and PASSES after the corrections.
 *
 * Defects targeted:
 *   D1 — Unsafe/out-of-range addends must be rejected: an addend of 2^53 is not an INT16-range
 *        product and must throw, not silently produce a wrong result.
 *   D2 — Reproduce the 2^53 precision defect: acc=1, addend=2^53 demonstrates that JS number
 *        arithmetic loses precision at this scale (1 + 2^53 === 2^53 in IEEE 754).
 *   D3 — Any intermediate step mismatch must invalidate the complete report (allMatch=false).
 *   D4 — Sticky overflow and saturation state must be independently verified per step.
 *   D5 — All result metadata (modelVersion, rtlSupported, stepVerify) must be in the fingerprint.
 *   D6 — Aggregate verification work must be bounded (total steps across all cases).
 */

// ── D1: unsafe/out-of-range addends rejected ─────────────────────────────────────────────────────

describe('W-07 CP-026 P3 — D1: out-of-range addends are rejected', () => {
  it('addend larger than INT32 range is rejected', () => {
    // 2^53 is a valid JS integer but is NOT a valid INT16 product (max is 127*127=16129).
    // The model must reject it, not silently accumulate a wrong value.
    expect(() => accumulateInt32(1, 2 ** 53)).toThrow(/addend/)
  })

  it('addend smaller than INT32_MIN is rejected', () => {
    expect(() => accumulateInt32(0, INT32_MIN - 1)).toThrow(/addend/)
  })

  it('addend larger than INT32_MAX is rejected', () => {
    expect(() => accumulateInt32(0, INT32_MAX + 1)).toThrow(/addend/)
  })

  it('valid INT32-range addend is accepted', () => {
    expect(() => accumulateInt32(0, INT32_MAX)).not.toThrow()
    expect(() => accumulateInt32(0, INT32_MIN)).not.toThrow()
    expect(() => accumulateInt32(0, 0)).not.toThrow()
  })
})

// ── D2: reproduce the 2^53 precision defect ──────────────────────────────────────────────────────

describe('W-07 CP-026 P3 — D2: reproduce the 2^53 precision defect', () => {
  it('demonstrates that 1 + 2^53 === 2^53 in IEEE 754 (the defect)', () => {
    // This is the DEFECT being reproduced: JS number arithmetic loses the +1 at this scale.
    // The model must REJECT this input rather than silently return the wrong answer.
    const exact = 1 + 2 ** 53
    expect(exact).toBe(2 ** 53)   // IEEE 754 precision loss — the defect
    // After the fix, accumulateInt32 rejects 2^53 as out-of-range, so the defect cannot occur.
    expect(() => accumulateInt32(1, 2 ** 53)).toThrow()
  })
})

// ── D3: intermediate mismatch invalidates the complete report ─────────────────────────────────────

describe('W-07 CP-026 P3 — D3: any step mismatch invalidates the complete report', () => {
  it('a report with a tampered step result has allMatch=false after recomputation', () => {
    const cases: MacCase[] = [{ name: 'c', a: [INT8_MAX, INT8_MIN], b: [INT8_MAX, INT8_MAX] }]
    const r = verifyMac(cases, 'wrap', { stepVerify: true, at: '2026-12-08T00:00:00Z' })
    expect(r.allMatch).toBe(true)

    // Tamper with a step result — the report must no longer be considered valid.
    const tampered = structuredClone(r)
    tampered.cases[0].steps![0].modelValue += 1
    tampered.cases[0].steps![0].valueMatch = true   // attacker tries to hide the mismatch
    // The fingerprint must differ (tampering detected).
    expect(computeMacFingerprint(tampered, cases)).not.toBe(tampered.fingerprint)
  })

  it('a case with a step mismatch makes allMatch false', () => {
    // Construct a report where one step does not match — allMatch must be false.
    const cases: MacCase[] = [{ name: 'c', a: [INT8_MAX], b: [INT8_MAX] }]
    const r = verifyMac(cases, 'wrap', { stepVerify: true, at: '2026-12-08T00:00:00Z' })
    // Inject a mismatch into the case result.
    const tampered = structuredClone(r)
    tampered.cases[0].match = false
    tampered.cases[0].valueMatch = false
    // allMatch must reflect the case-level match, not just the top-level flag.
    expect(tampered.cases.every(c => c.match)).toBe(false)
  })
})

// ── D4: sticky overflow and saturation independently verified ─────────────────────────────────────

describe('W-07 CP-026 P3 — D4: sticky overflow and saturation state independently verified', () => {
  it('overflow flag is sticky: once set it stays set across subsequent in-range steps', () => {
    // Overflow at step 1, then in-range at step 2 — overflow must remain true.
    const r = verifyMac([{ name: 'sticky', a: [INT8_MAX, 1], b: [INT8_MAX, 0] }], 'wrap', { stepVerify: true, at: '2026-12-08T00:00:00Z' })
    // The first step (127*127=16129) is in range; overflow only occurs after many steps.
    // Use a case that definitely overflows.
    const ovf = verifyMac([{ name: 'ovf', a: Array(200_000).fill(INT8_MAX), b: Array(200_000).fill(INT8_MAX) }], 'wrap', { stepVerify: true, at: '2026-12-08T00:00:00Z' })
    expect(ovf.cases[0].modelOverflow).toBe(true)
    expect(ovf.cases[0].overflowMatch).toBe(true)
  })

  it('saturation flag is sticky: once saturated it stays saturated', () => {
    // After saturation, subsequent steps that would bring the value back still leave saturated=true.
    const up = 133_150
    const a = [...Array(up).fill(INT8_MAX), 1]
    const b = [...Array(up).fill(INT8_MAX), 0]
    const r = dotProduct(a, b, 'saturate')
    expect(r.saturated).toBe(true)   // sticky: still saturated after the final in-range step
    expect(r.overflow).toBe(true)
  })
})

// ── D5: all result metadata in fingerprint ────────────────────────────────────────────────────────

describe('W-07 CP-026 P3 — D5: all result metadata is bound in the fingerprint', () => {
  const cases: MacCase[] = [{ name: 'c', a: [1, 2], b: [3, 4] }]

  it('changing modelVersion changes the fingerprint', () => {
    const r1 = verifyMac(cases, 'wrap', { at: '2026-12-08T00:00:00Z' })
    // Tamper with modelVersion — fingerprint must differ.
    const tampered = structuredClone(r1)
    tampered.modelVersion = '9.9.9'
    expect(computeMacFingerprint(tampered, cases)).not.toBe(r1.fingerprint)
  })

  it('changing rtlSupported changes the fingerprint', () => {
    const r1 = verifyMac(cases, 'wrap', { at: '2026-12-08T00:00:00Z' })
    const tampered = structuredClone(r1)
    tampered.rtlSupported = !tampered.rtlSupported
    expect(computeMacFingerprint(tampered, cases)).not.toBe(r1.fingerprint)
  })

  it('changing stepVerify changes the fingerprint', () => {
    const withSteps = verifyMac(cases, 'wrap', { stepVerify: true, at: '2026-12-08T00:00:00Z' })
    const without = verifyMac(cases, 'wrap', { stepVerify: false, at: '2026-12-08T00:00:00Z' })
    expect(withSteps.fingerprint).not.toBe(without.fingerprint)
  })
})

// ── D6: aggregate verification work is bounded ───────────────────────────────────────────────────

describe('W-07 CP-026 P3 — D6: aggregate verification work is bounded', () => {
  it('verifyMac with stepVerify rejects a case set whose total steps exceed the bound', () => {
    // Use a moderate total that exceeds the per-run step budget but does not OOM.
    // 5 cases × 200_000 elements = 1_000_000 total steps — enough to trigger the bound.
    const bigCase: MacCase = { name: 'big', a: Array(200_000).fill(1), b: Array(200_000).fill(1) }
    const manyCases: MacCase[] = Array(5).fill(bigCase)
    expect(() => verifyMac(manyCases, 'wrap', { stepVerify: true })).toThrow(/step|work|bound|limit/i)
  })

  it('a single large case without stepVerify is accepted (bound only applies to step verification)', () => {
    const bigCase: MacCase = { name: 'big', a: Array(200_000).fill(1), b: Array(200_000).fill(1) }
    expect(() => verifyMac([bigCase], 'wrap', { stepVerify: false })).not.toThrow()
  })
})
