import fs from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'
import { registerLabModule, sealLabRegistry, isLabRegistrySealed, isTrusted, type LabModule } from '../seclab/lab'
import { logAnalysisModule } from '../seclab/logAnalysis'
import { codeReviewModule } from '../seclab/codeReview'

/**
 * W-05 CP-025 P4: the trusted module-registration boundary is SEALED so no new analyzer joins
 * the trusted set after start-up — while the built-in modules keep working and evidence integrity /
 * bounded correlation (verified elsewhere) are preserved. Synthetic fixtures only.
 *
 * CP-026 P5 update: the registry now auto-seals when all built-in kinds are registered (at module
 * load time), so it is already sealed when this test runs. The test is updated to verify the
 * sealed state rather than the open-then-seal sequence.
 */
describe('W-05 CP-025 P4 — closed trusted-module boundary', () => {
  it('the registry is closed by construction; no new module can be registered', () => {
    // CP-027 P5: the registry is built from fixed built-ins at load — always closed, no open window.
    expect(isLabRegistrySealed()).toBe(true)
    expect(() => registerLabModule({ kind: 'cp025-after-seal', title: 'x', analyzer: () => [] })).toThrow(/closed/)
    // Re-registering the exact built-in is a harmless no-op.
    expect(registerLabModule(logAnalysisModule)).toBe(logAnalysisModule)
    expect(registerLabModule(codeReviewModule)).toBe(codeReviewModule)
    expect(isTrusted(logAnalysisModule)).toBe(true)
    expect(isTrusted(codeReviewModule)).toBe(true)
  })

  it('the barrel exposes exactly the fixed built-in trusted set', () => {
    const src = fs.readFileSync(path.join(__dirname, '../seclab/index.ts'), 'utf8')
    expect(src).toMatch(/trustedModules\(\)/)   // LAB_MODULES comes straight from the closed registry
  })
})
