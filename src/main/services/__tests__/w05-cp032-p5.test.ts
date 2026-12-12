import { describe, it, expect } from 'vitest'
import { buildEvidenceReport } from '../seclab/evidence'

/**
 * W-05 CP-032 P5 — buildEvidenceReport validates its inputs via validateLabInputs.
 * Base commit for the regression demonstration: a58c9f8.
 *
 * DEFECT REPRODUCTIONS (each fails on a58c9f8, passes on the fix):
 *  D1 empty-inputs  — buildEvidenceReport called directly with an empty inputs array produces
 *                     a report on the base (no throw). The fix calls validateLabInputs(inputs)
 *                     at the top of buildEvidenceReport so the same guard that protects
 *                     runInLab also protects direct callers.
 *  D2 whitespace    — buildEvidenceReport called with whitespace-only content produces a report
 *                     on the base. The fix rejects it via validateLabInputs.
 *
 * CONTROLS (pass on base too): valid inputs still produce a report.
 */

describe('W-05 CP-032 P5 — buildEvidenceReport rejects empty inputs array (D1)', () => {
  it('[DEFECT REPRO] an empty inputs array is rejected', () => {
    // On the base, buildEvidenceReport([]) succeeds and returns a report with an empty
    // inputsFingerprint. The fix calls validateLabInputs([]) which throws.
    expect(() => buildEvidenceReport('log-analysis', [], [])).toThrow(/at least one input/)
  })

  it('[CONTROL] a valid inputs array produces a report', () => {
    const r = buildEvidenceReport('log-analysis', [{ name: 'f', content: 'hello' }], [])
    expect(r.kind).toBe('log-analysis')
    expect(r.reportFingerprint).toBeTruthy()
  })
})

describe('W-05 CP-032 P5 — buildEvidenceReport rejects whitespace-only content (D2)', () => {
  it('[DEFECT REPRO] whitespace-only content is rejected', () => {
    // On the base, buildEvidenceReport with content='   ' succeeds. The fix rejects it.
    expect(() => buildEvidenceReport('log-analysis', [{ name: 'f', content: '   ' }], []))
      .toThrow(/must not be empty/)
  })

  it('[CONTROL] non-empty content is accepted', () => {
    const r = buildEvidenceReport('log-analysis', [{ name: 'f', content: 'data' }], [])
    expect(r.inputsFingerprint).toBeTruthy()
  })
})
