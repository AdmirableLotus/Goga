import { describe, it, expect } from 'vitest'
import { validateLabInputs, buildEvidenceReport, type LabInput } from '../seclab/evidence'
import { runInLab, trustedModules } from '../seclab/lab'

/**
 * W-05 CP-030 P5 — validateLabInputs rejects empty content; buildEvidenceReport rejects empty kind.
 * Base commit for the regression demonstration: 8b4cc9d.
 *
 * DEFECT REPRODUCTIONS (each fails on 8b4cc9d, passes on the fix):
 *  D1 empty-content — validateLabInputs accepts { name: 'f', content: '' }. An empty fixture
 *                     silently passes validation and reaches the analyzer as an empty string, giving
 *                     the analyzer no signal to work with and no indication that the input was blank.
 *  D2 empty-kind    — buildEvidenceReport accepts kind=''. A report with an empty kind is malformed:
 *                     reproduceInLab's kind-match check passes trivially ('' === ''), and the report
 *                     cannot be meaningfully identified or routed.
 *
 * CONTROLS (pass on base too): valid inputs and kinds are accepted; runInLab still works end-to-end.
 */

describe('W-05 CP-030 P5 — validateLabInputs rejects empty content (D1)', () => {
  it('[DEFECT REPRO] a fixture with empty-string content is rejected', () => {
    const inputs: LabInput[] = [{ name: 'fixture.log', content: '' }]
    expect(() => validateLabInputs(inputs)).toThrow(/content/)
  })

  it('[DEFECT REPRO] a fixture with whitespace-only content is rejected', () => {
    const inputs: LabInput[] = [{ name: 'fixture.log', content: '   \n  ' }]
    expect(() => validateLabInputs(inputs)).toThrow(/content/)
  })

  it('[CONTROL] a fixture with non-empty content is accepted', () => {
    const inputs: LabInput[] = [{ name: 'fixture.log', content: '2026-01-01T00:00:00Z ip=1.2.3.4 action=login outcome=success' }]
    expect(() => validateLabInputs(inputs)).not.toThrow()
  })

  it('[CONTROL] runInLab still works end-to-end with valid inputs', () => {
    const mod = trustedModules().find(m => m.kind === 'log-analysis')!
    const inputs: LabInput[] = [{ name: 'test.log', content: '2026-01-01T00:00:00Z ip=1.2.3.4 action=login outcome=success' }]
    expect(() => runInLab(mod, inputs)).not.toThrow()
  })
})

describe('W-05 CP-030 P5 — buildEvidenceReport rejects empty kind (D2)', () => {
  it('[DEFECT REPRO] an empty-string kind is rejected', () => {
    const inputs: LabInput[] = [{ name: 'f', content: 'x' }]
    expect(() => buildEvidenceReport('', inputs, [])).toThrow(/kind/)
  })

  it('[CONTROL] a non-empty kind is accepted', () => {
    const inputs: LabInput[] = [{ name: 'f', content: 'x' }]
    expect(() => buildEvidenceReport('log-analysis', inputs, [])).not.toThrow()
  })
})
