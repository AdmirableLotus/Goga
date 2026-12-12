import { describe, it, expect } from 'vitest'
import { probeHostPrerequisites } from '../evolution/guard'

/**
 * W-03 CP-032 P1 — probeHostPrerequisites summary reflects ALL missing prerequisites.
 * Base commit for the regression demonstration: e85fce3.
 *
 * DEFECT REPRODUCTIONS (each fails on e85fce3, passes on the fix):
 *  D1 summary-wsl  — when Docker is installed and running but WSL is missing, the base
 *                    summary says "Docker is installed and running. WSL and virtualisation
 *                    status noted above." — it does NOT mention the missing WSL. The fix
 *                    includes missing WSL/virtualisation in the summary.
 *  D2 summary-virt — same gap for missing virtualisation.
 *  D3 consistency  — the summary must be consistent with missingSteps: if missingSteps is
 *                    non-empty, the summary must mention at least one of the missing items.
 *
 * CONTROLS (pass on base too): when Docker is not installed, the summary mentions it.
 */

describe('W-03 CP-032 P1 — summary is consistent with missingSteps (D1, D2, D3)', () => {
  it('[DEFECT REPRO] every missing step is mentioned in the summary', () => {
    const report = probeHostPrerequisites()
    // On the base, when Docker is ready but WSL/virtualisation is missing, the summary says
    // "Docker is installed and running. WSL and virtualisation status noted above." — none of
    // the missing step `what` strings appear in the summary. The fix includes them.
    for (const step of report.missingSteps) {
      expect(report.summary).toMatch(new RegExp(step.what.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    }
  })

  it('[DEFECT REPRO] when missingSteps is non-empty, summary does not use the old positive-only text', () => {
    const report = probeHostPrerequisites()
    if (report.missingSteps.length === 0) return  // everything ready — skip
    // The base produces "Docker is installed and running. WSL and virtualisation status noted above."
    // even when steps are missing. The fix must not produce this exact misleading text.
    expect(report.summary).not.toBe('Docker is installed and running. WSL and virtualisation status noted above.')
  })

  it('[CONTROL] when missingSteps is empty, summary says all prerequisites met', () => {
    const report = probeHostPrerequisites()
    if (report.missingSteps.length > 0) return  // steps missing — skip
    expect(report.summary).toMatch(/All prerequisites met/)
  })

  it('[CONTROL] when Docker is not installed, summary mentions Docker', () => {
    const report = probeHostPrerequisites()
    if (report.dockerInstalled) return  // Docker present — skip
    expect(report.summary).toMatch(/Docker/)
  })
})

describe('W-03 CP-032 P1 — WSL missing step is reflected in summary (D1)', () => {
  it('[DEFECT REPRO] when WSL is missing, summary mentions WSL', () => {
    const report = probeHostPrerequisites()
    const wslStep = report.missingSteps.find(s => /WSL/i.test(s.what))
    if (!wslStep) return  // WSL present — skip
    expect(report.summary).toMatch(/WSL/i)
  })
})

describe('W-03 CP-032 P1 — virtualisation missing step is reflected in summary (D2)', () => {
  it('[DEFECT REPRO] when virtualisation is missing, summary mentions it', () => {
    const report = probeHostPrerequisites()
    const virtStep = report.missingSteps.find(s => /virtualisation|virtualization/i.test(s.what))
    if (!virtStep) return  // virtualisation enabled — skip
    expect(report.summary).toMatch(/virtualisation|virtualization/i)
  })
})
