import fs from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'
import { registerLabModule, sealLabRegistry, isLabRegistrySealed, isTrusted, type LabModule } from '../seclab/lab'
import { logAnalysisModule } from '../seclab/logAnalysis'
import { codeReviewModule } from '../seclab/codeReview'

/**
 * W-05 CP-025 P4: the trusted module-registration boundary can be SEALED so no new analyzer joins
 * the trusted set after start-up — while the built-in modules keep working and evidence integrity /
 * bounded correlation (verified elsewhere) are preserved. Synthetic fixtures only.
 */
describe('W-05 CP-025 P4 — sealed trusted-module boundary', () => {
  it('registers while open, then seals so no NEW module can be added', () => {
    expect(isLabRegistrySealed()).toBe(false)
    const temp: LabModule = { kind: 'cp025-temp', title: 'temp', analyzer: () => [] }
    const reg = registerLabModule(temp)                 // allowed while open
    expect(isTrusted(reg)).toBe(true)

    sealLabRegistry()
    expect(isLabRegistrySealed()).toBe(true)
    expect(() => registerLabModule({ kind: 'cp025-after-seal', title: 'x', analyzer: () => [] })).toThrow(/sealed/)

    // Re-registering an already-registered module stays a harmless no-op, even when sealed.
    expect(registerLabModule(reg)).toBe(reg)
    expect(registerLabModule(logAnalysisModule)).toBe(logAnalysisModule)
    // The built-in trusted modules keep working.
    expect(isTrusted(logAnalysisModule)).toBe(true)
    expect(isTrusted(codeReviewModule)).toBe(true)
  })

  it('the public barrel seals the registry at start-up', () => {
    const src = fs.readFileSync(path.join(__dirname, '../seclab/index.ts'), 'utf8')
    expect(src).toMatch(/sealLabRegistry\(\)/)   // production registry is closed after the built-ins register
  })
})
