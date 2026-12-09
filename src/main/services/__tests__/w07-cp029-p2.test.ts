import { describe, it, expect } from 'vitest'
import {
  buildHardwareEvidence, computeHardwareFingerprint, reproduceHardwareEvidence,
  runRtlVectorComparison, standardComparisonVectors,
} from '../maclab/hardware'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'

/**
 * W-07 CP-029 P2 — RTL simulator/compiler pair validation, exact cycle counts, tool versions,
 * RTL source hashes, vector fingerprints, simulation failure vs missing-toolchain distinction,
 * and Yosys synthesis report preparation.
 * Base commit for the regression demonstration: d54ea80.
 *
 * DEFECT REPRODUCTIONS (each fails on d54ea80, passes on the fix):
 *  D1 tool-versions — buildHardwareEvidence does not bind tool version strings into the fingerprint.
 *     Two reports with different tool versions (or one with tools present, one absent) produce the
 *     same fingerprint on base. The fix binds the version strings.
 *  D2 source-hashes — buildHardwareEvidence does not bind RTL source file hashes into the evidence
 *     or fingerprint. The fix adds rtlSourceHashes to the evidence and fingerprint.
 *  D3 sim-vs-missing — runRtlVectorComparison does not distinguish "simulation ran but failed" from
 *     "toolchain missing". On base both return { ran:false, passed:false }. The fix adds a
 *     `failureKind` field: 'toolchain-missing' | 'compile-error' | 'runtime-error' | null.
 *
 * CONTROLS (pass on base too): software equivalence holds; an absent simulator is a BLOCKER;
 * the evidence reproduces deterministically.
 */

describe('W-07 CP-029 P2 — tool versions are bound into the fingerprint (D1)', () => {
  it('[DEFECT REPRO] two evidence reports with different toolchain states produce different fingerprints', () => {
    // Build two reports with the same vectors but different simulated toolchain states.
    // On base, computeHardwareFingerprint does not include tool versions, so both fingerprints match.
    const e1 = buildHardwareEvidence({ at: '2026-12-09T00:00:00Z', vectors: { includeOverflow: false, randomCount: 10 } })
    // Mutate a structural copy to simulate a different toolchain (different version strings).
    const e2 = structuredClone(e1)
    e2.toolchain = {
      ...e2.toolchain,
      probes: e2.toolchain.probes.map(p => ({ ...p, version: p.version ? p.version + '-alt' : 'alt-version' })),
    }
    // The fix binds tool versions into the fingerprint, so different versions → different fingerprints.
    expect(computeHardwareFingerprint(e1)).not.toBe(computeHardwareFingerprint(e2))
  })
})

describe('W-07 CP-029 P2 — RTL source hashes are bound into the evidence (D2)', () => {
  it('[DEFECT REPRO] buildHardwareEvidence includes rtlSourceHashes in the evidence', () => {
    const e = buildHardwareEvidence({ at: '2026-12-09T00:00:00Z', vectors: { includeOverflow: false, randomCount: 10 } })
    // On base, rtlSourceHashes does not exist on the evidence object.
    expect(e).toHaveProperty('rtlSourceHashes')
    expect(typeof (e as any).rtlSourceHashes).toBe('object')
  })

  it('[DEFECT REPRO] rtlSourceHashes are bound into the fingerprint', () => {
    const e = buildHardwareEvidence({ at: '2026-12-09T00:00:00Z', vectors: { includeOverflow: false, randomCount: 10 } })
    // Mutate a structural copy to simulate different RTL source content.
    const e2 = structuredClone(e)
    ;(e2 as any).rtlSourceHashes = { 'goga_mac.sv': 'different-hash', 'goga_mac_vec_tb.sv': 'different-hash-2' }
    // The fix binds rtlSourceHashes into the fingerprint.
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })
})

describe('W-07 CP-029 P2 — simulation failure vs missing toolchain are distinguished (D3)', () => {
  it('[DEFECT REPRO] runRtlVectorComparison returns a failureKind field', () => {
    const ops = standardComparisonVectors({ includeOverflow: false, randomCount: 10 })
    const result = runRtlVectorComparison(ops)
    // On base, the result has no failureKind field.
    expect(result).toHaveProperty('failureKind')
    // On this host (no simulator): failureKind must be 'toolchain-missing', not null or 'runtime-error'.
    if (!result.ran) {
      expect((result as any).failureKind).toBe('toolchain-missing')
    }
  })

  it('[DEFECT REPRO] a missing toolchain is reported as toolchain-missing, not a simulation failure', () => {
    const tc = probeRtlToolchain()
    if (tc.simulatorAvailable) return  // skip on a host that has a simulator
    const ops = standardComparisonVectors({ includeOverflow: false, randomCount: 5 })
    const result = runRtlVectorComparison(ops)
    expect(result.ran).toBe(false)
    expect(result.passed).toBe(false)
    expect((result as any).failureKind).toBe('toolchain-missing')
    expect(result.blocker).toBeTruthy()
  })
})

describe('W-07 CP-029 P2 — controls: honest evidence, deterministic reproduction', () => {
  it('[CONTROL] software equivalence holds; absent simulator is a BLOCKER, never a claimed RTL pass', () => {
    const e = buildHardwareEvidence({ at: '2026-12-09T00:00:00Z', vectors: { randomCount: 50 } })
    expect(e.softwareEquivalent).toBe(true)
    expect(e.firstSoftwareMismatch).toBeNull()
    if (!e.toolchain.simulatorAvailable) {
      expect(e.rtlRan).toBe(false)
      expect(e.rtlVerified).toBe(false)
      expect(e.rtlBlocker).toBeTruthy()
    }
    expect(e.rtlVerified && !e.rtlRan).toBe(false)
  })

  it('[CONTROL] evidence reproduces deterministically and matches its fingerprint', () => {
    const e = buildHardwareEvidence({ at: '2026-12-09T00:00:00Z', vectors: { includeOverflow: false, randomCount: 100 } })
    expect(computeHardwareFingerprint(e)).toBe(e.fingerprint)
    const rep = reproduceHardwareEvidence(e)
    expect(rep.reproducible).toBe(true)
  })
})
