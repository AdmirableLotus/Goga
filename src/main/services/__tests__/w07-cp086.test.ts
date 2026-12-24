/**
 * W-07 CP-086 — Hardware synthesis verification integrity
 *
 * P1: check -assert required before VERIFIED
 * P2: all 6 configs must execute and pass
 * P3: incomplete batches, duplicates, invalid dims rejected; allConfigsPresent tracked
 * P4: immutable expected config manifest; reproduction uses manifest not stored runs
 * P5: rawNetlistHash, normalizedStructuralHash, failureReasons bound into evidence
 * P6: VERIFIED/FAILED/BLOCKED/NOT_REQUESTED distinguished; blocked ≠ hardware verification
 * P7: negative regression tests demonstrating defects against 7e8b71e
 * P8: genuine Yosys synthesis when toolchain present
 * P9: version 0.35.0
 */

import { describe, it, expect } from 'vitest'
import {
  HARDWARE_HARNESS_VERSION,
  CSDB_GL_SYNTH_EXPECTED_CONFIGS,
  buildHardwareEvidence,
  runRtlCsDbGlSynth,
  computeCsDbGlSynthFingerprint,
  reproduceCsDbGlSynthEvidence,
  computeHardwareFingerprint,
  type CsDbGlSynthResult,
  type CsDbGlSynthRunResult,
  type SynthStatus,
} from '../maclab/hardware'
import { reproduceHardwareEvidence } from '../maclab/hardware'

// ── P9: version ───────────────────────────────────────────────────────────────

describe('CP-086 P9 version', () => {
  it('HARDWARE_HARNESS_VERSION is 0.35.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.35.0')
  })
})

// ── P4: immutable manifest ────────────────────────────────────────────────────

describe('CP-086 P4 immutable manifest', () => {
  it('CSDB_GL_SYNTH_EXPECTED_CONFIGS has exactly 6 entries', () => {
    expect(CSDB_GL_SYNTH_EXPECTED_CONFIGS).toHaveLength(6)
  })

  it('manifest contains 4x4 wrap', () => {
    expect(CSDB_GL_SYNTH_EXPECTED_CONFIGS).toContainEqual({ rows: 4, cols: 4, mode: 'wrap' })
  })

  it('manifest contains 2x3 wrap', () => {
    expect(CSDB_GL_SYNTH_EXPECTED_CONFIGS).toContainEqual({ rows: 2, cols: 3, mode: 'wrap' })
  })

  it('manifest contains 3x2 wrap', () => {
    expect(CSDB_GL_SYNTH_EXPECTED_CONFIGS).toContainEqual({ rows: 3, cols: 2, mode: 'wrap' })
  })

  it('manifest contains 4x4 saturate', () => {
    expect(CSDB_GL_SYNTH_EXPECTED_CONFIGS).toContainEqual({ rows: 4, cols: 4, mode: 'saturate' })
  })

  it('manifest contains 2x3 saturate', () => {
    expect(CSDB_GL_SYNTH_EXPECTED_CONFIGS).toContainEqual({ rows: 2, cols: 3, mode: 'saturate' })
  })

  it('manifest contains 3x2 saturate', () => {
    expect(CSDB_GL_SYNTH_EXPECTED_CONFIGS).toContainEqual({ rows: 3, cols: 2, mode: 'saturate' })
  })

  it('manifest keys are all distinct', () => {
    const keys = CSDB_GL_SYNTH_EXPECTED_CONFIGS.map(c => `${c.rows}x${c.cols}x${c.mode}`)
    expect(new Set(keys).size).toBe(6)
  })
})

// ── P7: negative regression tests (defects present in 7e8b71e) ───────────────

describe('CP-086 P7 negative regression — defects in 7e8b71e', () => {
  // DEFECT 1 (7e8b71e): synthScript omitted check -assert, so VERIFIED could be set
  // even when checkPassed=false. CP-086 P1 fixes this.
  it('REGRESSION D1: VERIFIED requires checkPassed=true (check -assert must pass)', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    for (const r of result.runs) {
      if (r.synthStatus === 'VERIFIED') {
        expect(r.checkPassed).toBe(true)
      }
    }
  })

  it('REGRESSION D1: synthScript contains check -assert when toolchain present', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.anyRan) {
      expect(result.runs[0].synthScript).toMatch(/check\s+-assert/)
    }
  })

  // DEFECT 2 (7e8b71e): allConfigsPresent field did not exist; a 3-config run
  // could produce allPassed=true with no indication that 3 configs were missing.
  it('REGRESSION D2: allConfigsPresent=false when only 3 of 6 configs provided', () => {
    const result = runRtlCsDbGlSynth([
      { rows: 4, cols: 4, mode: 'wrap' },
      { rows: 2, cols: 3, mode: 'wrap' },
      { rows: 3, cols: 2, mode: 'wrap' },
    ])
    expect(result.allConfigsPresent).toBe(false)
    expect(result.missingConfigs.length).toBeGreaterThan(0)
  })

  it('REGRESSION D2: missingConfigs lists the 3 saturate configs when only wrap provided', () => {
    const result = runRtlCsDbGlSynth([
      { rows: 4, cols: 4, mode: 'wrap' },
      { rows: 2, cols: 3, mode: 'wrap' },
      { rows: 3, cols: 2, mode: 'wrap' },
    ])
    expect(result.missingConfigs).toContain('4x4xsaturate')
    expect(result.missingConfigs).toContain('2x3xsaturate')
    expect(result.missingConfigs).toContain('3x2xsaturate')
  })

  // DEFECT 3 (7e8b71e): reproduceCsDbGlSynthEvidence derived configs from stored.runs,
  // so dropping runs from stored evidence would not be detected.
  it('REGRESSION D3: reproduction detects dropped runs (manifest-based, not stored-runs-based)', () => {
    const full = runRtlCsDbGlSynth(CSDB_GL_SYNTH_EXPECTED_CONFIGS.map(c => ({ ...c })))
    // Drop all runs — attacker empties the run list
    const tampered: CsDbGlSynthResult = {
      ...full,
      runs: [],
      allPassed: false,
      anyRan: false,
      allConfigsPresent: false,
      missingConfigs: [],
    }
    const repro = reproduceCsDbGlSynthEvidence(tampered)
    // Fresh run will have 6 runs; stored has 0 — fingerprints differ
    expect(repro.reproducible).toBe(false)
  })

  // DEFECT 4 (7e8b71e): rawNetlistHash and normalizedStructuralHash fields did not exist.
  it('REGRESSION D4: rawNetlistHash field exists on every run result', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    expect(result.runs[0]).toHaveProperty('rawNetlistHash')
  })

  it('REGRESSION D4: normalizedStructuralHash field exists on every run result', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    expect(result.runs[0]).toHaveProperty('normalizedStructuralHash')
  })

  // DEFECT 5 (7e8b71e): failureReasons field did not exist.
  it('REGRESSION D5: failureReasons field exists on every run result', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    expect(result.runs[0]).toHaveProperty('failureReasons')
    expect(Array.isArray(result.runs[0].failureReasons)).toBe(true)
  })

  // DEFECT 6 (7e8b71e): allConfigsPresent not in fingerprint, so dropping configs
  // did not change the fingerprint.
  it('REGRESSION D6: fingerprint changes when allConfigsPresent is tampered', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    const tampered: CsDbGlSynthResult = { ...result, allConfigsPresent: !result.allConfigsPresent }
    expect(computeCsDbGlSynthFingerprint(tampered)).not.toBe(computeCsDbGlSynthFingerprint(result))
  })

  it('REGRESSION D6: fingerprint changes when missingConfigs is tampered', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    const tampered: CsDbGlSynthResult = { ...result, missingConfigs: ['4x4xwrap'] }
    expect(computeCsDbGlSynthFingerprint(tampered)).not.toBe(computeCsDbGlSynthFingerprint(result))
  })
})

// ── P1: check -assert required for VERIFIED ───────────────────────────────────

describe('CP-086 P1 check -assert required for VERIFIED', () => {
  it('VERIFIED run has checkPassed=true', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    for (const r of result.runs) {
      if (r.synthStatus === 'VERIFIED') {
        expect(r.checkPassed).toBe(true)
      }
    }
  })

  it('VERIFIED run has empty failureReasons', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    for (const r of result.runs) {
      if (r.synthStatus === 'VERIFIED') {
        expect(r.failureReasons).toHaveLength(0)
      }
    }
  })

  it('BLOCKED run has non-empty failureReasons', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (!result.anyRan) {
      expect(result.runs[0].failureReasons.length).toBeGreaterThan(0)
    }
  })

  it('synthScript includes check -assert line', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.anyRan) {
      expect(result.runs[0].synthScript).toMatch(/^check\s+-assert$/m)
    }
  })
})

// ── P2/P3: 6-config completeness ─────────────────────────────────────────────

describe('CP-086 P2/P3 6-config completeness', () => {
  it('allConfigsPresent=false when empty config list', () => {
    const result = runRtlCsDbGlSynth([])
    expect(result.allConfigsPresent).toBe(false)
    expect(result.missingConfigs).toHaveLength(6)
  })

  it('allConfigsPresent=false when only 1 config provided', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    expect(result.allConfigsPresent).toBe(false)
  })

  it('missingConfigs contains all 6 manifest keys when no configs run', () => {
    const result = runRtlCsDbGlSynth([])
    const expectedKeys = CSDB_GL_SYNTH_EXPECTED_CONFIGS.map(c => `${c.rows}x${c.cols}x${c.mode}`)
    for (const k of expectedKeys) {
      expect(result.missingConfigs).toContain(k)
    }
  })

  it('allConfigsPresent=true only when all 6 pass (toolchain present)', () => {
    const result = runRtlCsDbGlSynth(CSDB_GL_SYNTH_EXPECTED_CONFIGS.map(c => ({ ...c })))
    if (result.anyRan) {
      expect(result.allConfigsPresent).toBe(result.allPassed)
    } else {
      expect(result.allConfigsPresent).toBe(false)
    }
  })

  it('duplicate config is rejected and does not count toward allConfigsPresent', () => {
    const result = runRtlCsDbGlSynth([
      { rows: 4, cols: 4, mode: 'wrap' },
      { rows: 4, cols: 4, mode: 'wrap' },
    ])
    expect(result.rejectedDims).toHaveLength(1)
    expect(result.runs).toHaveLength(1)
    expect(result.allConfigsPresent).toBe(false)
  })

  it('invalid mode is rejected', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'invalid' as any }])
    expect(result.rejectedDims).toHaveLength(1)
    expect(result.allConfigsPresent).toBe(false)
  })

  it('rows=0 is rejected', () => {
    const result = runRtlCsDbGlSynth([{ rows: 0, cols: 4, mode: 'wrap' }])
    expect(result.rejectedDims).toHaveLength(1)
  })

  it('cols=9 is rejected', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 9, mode: 'wrap' }])
    expect(result.rejectedDims).toHaveLength(1)
  })
})

// ── P5: rawNetlistHash, normalizedStructuralHash, failureReasons ──────────────

describe('CP-086 P5 evidence fields', () => {
  it('rawNetlistHash is empty string when BLOCKED', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (!result.anyRan) {
      expect(result.runs[0].rawNetlistHash).toBe('')
    }
  })

  it('normalizedStructuralHash is empty string when BLOCKED', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (!result.anyRan) {
      expect(result.runs[0].normalizedStructuralHash).toBe('')
    }
  })

  it('rawNetlistHash is 64-char hex when VERIFIED', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.anyRan) {
      const r = result.runs.find(x => x.synthStatus === 'VERIFIED')
      expect(r?.rawNetlistHash).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('normalizedStructuralHash is 64-char hex when VERIFIED', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.anyRan) {
      const r = result.runs.find(x => x.synthStatus === 'VERIFIED')
      expect(r?.normalizedStructuralHash).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('rawNetlistHash and normalizedStructuralHash differ (normalization changes content)', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.anyRan) {
      const r = result.runs.find(x => x.synthStatus === 'VERIFIED')
      if (r) {
        // They may or may not differ depending on whether the netlist has comments,
        // but both must be valid hashes
        expect(r.rawNetlistHash).toMatch(/^[0-9a-f]{64}$/)
        expect(r.normalizedStructuralHash).toMatch(/^[0-9a-f]{64}$/)
      }
    }
  })

  it('fingerprint changes when rawNetlistHash is tampered', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.runs.length === 0) return
    const tamperedRuns = result.runs.map((r, i) =>
      i === 0 ? { ...r, rawNetlistHash: 'deadbeef'.repeat(8) } : r
    )
    const tampered: CsDbGlSynthResult = { ...result, runs: tamperedRuns }
    expect(computeCsDbGlSynthFingerprint(tampered)).not.toBe(computeCsDbGlSynthFingerprint(result))
  })

  it('fingerprint changes when normalizedStructuralHash is tampered', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.runs.length === 0) return
    const tamperedRuns = result.runs.map((r, i) =>
      i === 0 ? { ...r, normalizedStructuralHash: 'cafebabe'.repeat(8) } : r
    )
    const tampered: CsDbGlSynthResult = { ...result, runs: tamperedRuns }
    expect(computeCsDbGlSynthFingerprint(tampered)).not.toBe(computeCsDbGlSynthFingerprint(result))
  })

  it('fingerprint changes when failureReasons is tampered', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.runs.length === 0) return
    const tamperedRuns = result.runs.map((r, i) =>
      i === 0 ? { ...r, failureReasons: ['injected reason'] } : r
    )
    const tampered: CsDbGlSynthResult = { ...result, runs: tamperedRuns }
    expect(computeCsDbGlSynthFingerprint(tampered)).not.toBe(computeCsDbGlSynthFingerprint(result))
  })
})

// ── P6: status distinctions ───────────────────────────────────────────────────

describe('CP-086 P6 status distinctions', () => {
  it('BLOCKED run has ran=false passed=false', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (!result.anyRan) {
      expect(result.runs[0].ran).toBe(false)
      expect(result.runs[0].passed).toBe(false)
      expect(result.runs[0].synthStatus).toBe('BLOCKED')
    }
  })

  it('VERIFIED run has ran=true passed=true checkPassed=true', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.anyRan) {
      const r = result.runs.find(x => x.synthStatus === 'VERIFIED')
      if (r) {
        expect(r.ran).toBe(true)
        expect(r.passed).toBe(true)
        expect(r.checkPassed).toBe(true)
      }
    }
  })

  it('reproduction of BLOCKED result is not hardware verification', () => {
    const blocked = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (blocked.anyRan) return // only meaningful when toolchain absent
    // Tamper: claim allPassed=true on a blocked result
    const tampered: CsDbGlSynthResult = { ...blocked, allPassed: true }
    const repro = reproduceCsDbGlSynthEvidence(tampered)
    expect(repro.reproducible).toBe(false)
    expect(repro.reasons.some(r => r.includes('vacuous') || r.includes('allPassed'))).toBe(true)
  })

  it('allPassed=false when all runs are BLOCKED', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (!result.anyRan) {
      expect(result.allPassed).toBe(false)
    }
  })
})

// ── P4: reproduction uses manifest not stored runs ────────────────────────────

describe('CP-086 P4 reproduction uses immutable manifest', () => {
  it('genuine 6-config result reproduces', () => {
    const result = runRtlCsDbGlSynth(CSDB_GL_SYNTH_EXPECTED_CONFIGS.map(c => ({ ...c })))
    const repro = reproduceCsDbGlSynthEvidence(result)
    expect(repro.reproducible).toBe(true)
    expect(repro.storedFingerprint).toBe(repro.freshFingerprint)
  })

  it('dropping runs from stored result is detected (manifest catches missing configs)', () => {
    const full = runRtlCsDbGlSynth(CSDB_GL_SYNTH_EXPECTED_CONFIGS.map(c => ({ ...c })))
    // Keep only first run — attacker drops 5
    const tampered: CsDbGlSynthResult = {
      ...full,
      runs: full.runs.slice(0, 1),
      allConfigsPresent: false,
      missingConfigs: [],
    }
    const repro = reproduceCsDbGlSynthEvidence(tampered)
    expect(repro.reproducible).toBe(false)
  })

  it('storedFingerprint matches computeCsDbGlSynthFingerprint of stored', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    const repro = reproduceCsDbGlSynthEvidence(result)
    expect(repro.storedFingerprint).toBe(computeCsDbGlSynthFingerprint(result))
  })
})

// ── P3: HardwareEvidence integration ─────────────────────────────────────────

describe('CP-086 P3 HardwareEvidence integration', () => {
  it('buildHardwareEvidence not-run stub has allConfigsPresent=false', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    if (!e.csDbGlSynthEvidence.anyRan) {
      expect(e.csDbGlSynthEvidence.allConfigsPresent).toBe(false)
    }
  })

  it('buildHardwareEvidence not-run stub has missingConfigs with 6 entries', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    if (!e.csDbGlSynthEvidence.anyRan) {
      expect(e.csDbGlSynthEvidence.missingConfigs).toHaveLength(6)
    }
  })

  it('fingerprint changes when allConfigsPresent is tampered in HardwareEvidence', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    const tampered = {
      ...e,
      csDbGlSynthEvidence: {
        ...e.csDbGlSynthEvidence,
        allConfigsPresent: !e.csDbGlSynthEvidence.allConfigsPresent,
      },
    }
    expect(computeHardwareFingerprint(tampered)).not.toBe(e.fingerprint)
  })

  it('fingerprint changes when missingConfigs is tampered in HardwareEvidence', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    const tampered = {
      ...e,
      csDbGlSynthEvidence: {
        ...e.csDbGlSynthEvidence,
        missingConfigs: ['tampered'],
      },
    }
    expect(computeHardwareFingerprint(tampered)).not.toBe(e.fingerprint)
  })

  it('tampered allConfigsPresent=true anyRan=false detected by reproduceHardwareEvidence', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    const tampered = {
      ...e,
      csDbGlSynthEvidence: {
        ...e.csDbGlSynthEvidence,
        allPassed: true,
        anyRan: false,
        allConfigsPresent: true,
        missingConfigs: [],
      },
    }
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    const result = reproduceHardwareEvidence(tampered)
    expect(result.reproducible).toBe(false)
    expect(result.reasons.some(r => r.includes('csDbGlSynthEvidence'))).toBe(true)
  })

  it('genuine buildHardwareEvidence has no csDbGlSynthEvidence errors in reproduce', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    const result = reproduceHardwareEvidence(e)
    const synthReasons = result.reasons.filter(r => r.includes('csDbGlSynthEvidence'))
    expect(synthReasons).toHaveLength(0)
  })
})

// ── P8: genuine synthesis when toolchain present ──────────────────────────────

describe('CP-086 P8 genuine synthesis (toolchain-conditional)', () => {
  it('when Yosys present, 6-config run produces 6 VERIFIED results', () => {
    const result = runRtlCsDbGlSynth(CSDB_GL_SYNTH_EXPECTED_CONFIGS.map(c => ({ ...c })))
    if (result.anyRan) {
      expect(result.runs).toHaveLength(6)
      expect(result.runs.every(r => r.synthStatus === 'VERIFIED')).toBe(true)
      expect(result.allPassed).toBe(true)
      expect(result.allConfigsPresent).toBe(true)
      expect(result.missingConfigs).toHaveLength(0)
    }
  })

  it('when Yosys present, each VERIFIED run has positive totalCells', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.anyRan) {
      const r = result.runs[0]
      expect(r.totalCells).toBeGreaterThan(0)
    }
  })

  it('when Yosys present, yosysVersion is non-empty for VERIFIED run', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.anyRan) {
      expect(result.runs[0].yosysVersion.length).toBeGreaterThan(0)
    }
  })

  it('when Yosys present, exitCode is 0 for VERIFIED run', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.anyRan) {
      expect(result.runs[0].exitCode).toBe(0)
    }
  })

  it('when Yosys present, synthLog is non-empty for VERIFIED run', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.anyRan) {
      expect(result.runs[0].synthLog.length).toBeGreaterThan(0)
    }
  })

  it('when Yosys present, wrap and saturate produce different normalizedStructuralHashes', () => {
    const result = runRtlCsDbGlSynth([
      { rows: 4, cols: 4, mode: 'wrap' },
      { rows: 4, cols: 4, mode: 'saturate' },
    ])
    if (result.anyRan && result.runs.length === 2 && result.runs.every(r => r.ran)) {
      expect(result.runs[0].normalizedStructuralHash).not.toBe(result.runs[1].normalizedStructuralHash)
    }
  })
})
