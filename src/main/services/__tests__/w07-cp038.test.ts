import { describe, it, expect } from 'vitest'
import { buildHardwareEvidence, computeHardwareFingerprint } from '../maclab/hardware'
import { ARRAY_MODEL_VERSION } from '../maclab/macarray'

/**
 * W-07 CP-038 — macarray wired into buildHardwareEvidence.
 *
 * Regression guards:
 *   G1 — arrayEvidence is present and allMatch is true (model agrees with BigInt reference).
 *   G2 — arrayEvidence fingerprint is bound into the hardware fingerprint (changing the array
 *        result changes the top-level fingerprint).
 *   G3 — arrayEvidence.modelVersion matches ARRAY_MODEL_VERSION (version drift is caught).
 *   G4 — arrayEvidence.rtlSupported is true for wrap mode (the RTL implements wrap).
 *   G5 — hardware fingerprint is stable: same inputs → same fingerprint regardless of time.
 */

describe('W-07 CP-038 — arrayEvidence wired into buildHardwareEvidence', () => {
  const AT = '2026-12-10T00:00:00Z'
  const OPTS = { at: AT, vectors: { includeOverflow: false, randomCount: 10 } }

  it('G1 — arrayEvidence is present and allMatch is true', () => {
    const e = buildHardwareEvidence(OPTS)
    expect(e.arrayEvidence).toBeDefined()
    expect(e.arrayEvidence.allMatch).toBe(true)
    expect(e.arrayEvidence.cases.length).toBeGreaterThan(0)
    for (const c of e.arrayEvidence.cases) {
      expect(c.allRowsMatch).toBe(true)
      expect(c.firstMismatchRow).toBeNull()
    }
  })

  it('G2 — arrayEvidence fingerprint is bound into the hardware fingerprint', () => {
    const e = buildHardwareEvidence(OPTS)
    // Tamper with the array fingerprint and recompute the hardware fingerprint.
    const tampered = structuredClone(e)
    tampered.arrayEvidence.fingerprint = 'tampered'
    tampered.arrayEvidence.allMatch = false
    const recomputed = computeHardwareFingerprint(tampered)
    expect(recomputed).not.toBe(e.fingerprint)
  })

  it('G3 — arrayEvidence.modelVersion matches ARRAY_MODEL_VERSION', () => {
    const e = buildHardwareEvidence(OPTS)
    expect(e.arrayEvidence.modelVersion).toBe(ARRAY_MODEL_VERSION)
  })

  it('G4 — arrayEvidence.rtlSupported is true (wrap mode)', () => {
    const e = buildHardwareEvidence(OPTS)
    expect(e.arrayEvidence.rtlSupported).toBe(true)
    expect(e.arrayEvidence.mode).toBe('wrap')
  })

  it('G5 — hardware fingerprint is stable across time', () => {
    const e1 = buildHardwareEvidence(OPTS)
    const e2 = buildHardwareEvidence({ ...OPTS, at: '2030-06-01T12:00:00Z' })
    expect(e1.fingerprint).toBe(e2.fingerprint)
  })
})
