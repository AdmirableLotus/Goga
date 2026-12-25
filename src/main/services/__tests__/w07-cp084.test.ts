/**
 * W-07 CP-084 — Corrective Hardening
 *
 * P1: Strict synthesis acceptance (SynthStatus enum, no vacuous allPassed=true)
 * P2: Complete 6-config matrix (4×4 wrap, 2×3 wrap, 3×2 wrap, 4×4 sat, 2×3 sat, 3×2 sat)
 *     + duplicate/invalid mode rejection
 * P3: Independent evidence binding (source hashes, script, params, tool versions, exit codes, logs)
 * P4: Fingerprint binding includes new CP-084 fields
 * P5: Version 0.38.0
 */

import { describe, it, expect } from 'vitest'
import {
  HARDWARE_HARNESS_VERSION,
  buildHardwareEvidence,
  runRtlCsDbGlSynth,
  computeHardwareFingerprint,
  type CsDbGlSynthResult,
  type SynthStatus,
} from '../maclab/hardware'

// ── P5: version ──────────────────────────────────────────────────────────────

describe('CP-084 P5 version', () => {
  it('HARDWARE_HARNESS_VERSION is 0.38.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.38.0')
  })
})

// ── P1: SynthStatus type and allPassed fix ───────────────────────────────────

describe('CP-084 P1 SynthStatus and allPassed', () => {
  it('SynthStatus values are the four expected literals', () => {
    const values: SynthStatus[] = ['NOT_REQUESTED', 'BLOCKED', 'FAILED', 'VERIFIED']
    expect(values).toHaveLength(4)
    expect(values).toContain('NOT_REQUESTED')
    expect(values).toContain('BLOCKED')
    expect(values).toContain('FAILED')
    expect(values).toContain('VERIFIED')
  })

  it('allPassed is false when no runs executed (toolchain absent)', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (!result.anyRan) {
      // Toolchain absent: allPassed must be false (not vacuously true)
      expect(result.allPassed).toBe(false)
    }
  })

  it('empty config list produces allPassed=false anyRan=false', () => {
    const result = runRtlCsDbGlSynth([])
    expect(result.allPassed).toBe(false)
    expect(result.anyRan).toBe(false)
    expect(result.runs).toHaveLength(0)
  })

  it('blocked run has synthStatus BLOCKED', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (!result.anyRan) {
      expect(result.runs[0].synthStatus).toBe('BLOCKED')
    }
  })

  it('blocked run has ran=false passed=false', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (!result.anyRan) {
      expect(result.runs[0].ran).toBe(false)
      expect(result.runs[0].passed).toBe(false)
    }
  })

  it('verified run has synthStatus VERIFIED when Yosys present', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.anyRan) {
      const r = result.runs.find(x => x.ran && x.passed)
      expect(r?.synthStatus).toBe('VERIFIED')
    }
  })

  it('allPassed is true only when >=1 ran AND all passed', () => {
    const result = runRtlCsDbGlSynth([
      { rows: 4, cols: 4, mode: 'wrap' },
      { rows: 2, cols: 3, mode: 'wrap' },
    ])
    if (result.anyRan) {
      // CP-088 P1: 2 of 6 manifest configs is diagnostic — never allPassed, even if both passed.
      expect(result.allPassed).toBe(false)
      expect(result.aggregate.scope).toBe('diagnostic')
    } else {
      expect(result.allPassed).toBe(false)
    }
  })
})

// ── P2: 6-config matrix and rejection ────────────────────────────────────────

describe('CP-084 P2 6-config matrix and rejection', () => {
  it('accepts all 6 standard configs without rejection', () => {
    const result = runRtlCsDbGlSynth([
      { rows: 4, cols: 4, mode: 'wrap' },
      { rows: 2, cols: 3, mode: 'wrap' },
      { rows: 3, cols: 2, mode: 'wrap' },
      { rows: 4, cols: 4, mode: 'saturate' },
      { rows: 2, cols: 3, mode: 'saturate' },
      { rows: 3, cols: 2, mode: 'saturate' },
    ])
    expect(result.rejectedDims).toHaveLength(0)
    expect(result.runs).toHaveLength(6)
  })

  it('rejects duplicate config', () => {
    const result = runRtlCsDbGlSynth([
      { rows: 4, cols: 4, mode: 'wrap' },
      { rows: 4, cols: 4, mode: 'wrap' },
    ])
    expect(result.rejectedDims).toHaveLength(1)
    expect(result.rejectedDims[0].reason).toMatch(/duplicate/)
    expect(result.runs).toHaveLength(1)
  })

  it('rejects invalid mode', () => {
    const result = runRtlCsDbGlSynth([
      { rows: 4, cols: 4, mode: 'invalid' as any },
    ])
    expect(result.rejectedDims).toHaveLength(1)
    expect(result.rejectedDims[0].reason).toMatch(/mode/)
  })

  it('rejects rows out of range', () => {
    const result = runRtlCsDbGlSynth([{ rows: 0, cols: 4, mode: 'wrap' }])
    expect(result.rejectedDims).toHaveLength(1)
    expect(result.rejectedDims[0].reason).toMatch(/rows/)
  })

  it('rejects cols out of range', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 9, mode: 'wrap' }])
    expect(result.rejectedDims).toHaveLength(1)
    expect(result.rejectedDims[0].reason).toMatch(/cols/)
  })

  it('wrap and saturate for same dims are distinct (not duplicates)', () => {
    const result = runRtlCsDbGlSynth([
      { rows: 4, cols: 4, mode: 'wrap' },
      { rows: 4, cols: 4, mode: 'saturate' },
    ])
    expect(result.rejectedDims).toHaveLength(0)
    expect(result.runs).toHaveLength(2)
  })

  it('2x3 sat and 3x2 sat are accepted as distinct configs', () => {
    const result = runRtlCsDbGlSynth([
      { rows: 2, cols: 3, mode: 'saturate' },
      { rows: 3, cols: 2, mode: 'saturate' },
    ])
    expect(result.rejectedDims).toHaveLength(0)
    expect(result.runs).toHaveLength(2)
  })

  it('when Yosys present, 6-config run produces 6 results', () => {
    const result = runRtlCsDbGlSynth([
      { rows: 4, cols: 4, mode: 'wrap' },
      { rows: 2, cols: 3, mode: 'wrap' },
      { rows: 3, cols: 2, mode: 'wrap' },
      { rows: 4, cols: 4, mode: 'saturate' },
      { rows: 2, cols: 3, mode: 'saturate' },
      { rows: 3, cols: 2, mode: 'saturate' },
    ])
    expect(result.runs).toHaveLength(6)
    if (result.anyRan) {
      expect(result.runs.every(r => r.ran)).toBe(true)
      expect(result.allPassed).toBe(true)
    }
  })
})

// ── P3: Independent evidence binding ─────────────────────────────────────────

describe('CP-084 P3 independent evidence binding', () => {
  it('each run result has sourceHashes record', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    expect(result.runs[0]).toHaveProperty('sourceHashes')
    expect(typeof result.runs[0].sourceHashes).toBe('object')
  })

  it('sourceHashes contains expected RTL file keys', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    const keys = Object.keys(result.runs[0].sourceHashes)
    expect(keys).toContain('goga_double_buffer_accelerator.sv')
    expect(keys).toContain('goga_mac.sv')
  })

  it('each run result has synthScript string', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    expect(typeof result.runs[0].synthScript).toBe('string')
  })

  it('synthScript is non-empty for VERIFIED run', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.anyRan) {
      expect(result.runs[0].synthScript.length).toBeGreaterThan(0)
    }
  })

  it('synthScript contains chparam for VERIFIED run', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.anyRan) {
      expect(result.runs[0].synthScript).toMatch(/chparam/)
    }
  })

  it('synthParams contains ROWS, COLS, SATURATE', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    const p = result.runs[0].synthParams
    expect(p).toHaveProperty('ROWS', 4)
    expect(p).toHaveProperty('COLS', 4)
    expect(p).toHaveProperty('SATURATE', 0)
  })

  it('synthParams SATURATE=1 for saturate mode', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'saturate' }])
    expect(result.runs[0].synthParams.SATURATE).toBe(1)
  })

  it('exitCode is -1 when toolchain absent', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (!result.anyRan) {
      expect(result.runs[0].exitCode).toBe(-1)
    }
  })

  it('exitCode is 0 for VERIFIED run', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.anyRan) {
      expect(result.runs[0].exitCode).toBe(0)
    }
  })

  it('synthLog is empty string when toolchain absent', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (!result.anyRan) {
      expect(result.runs[0].synthLog).toBe('')
    }
  })

  it('synthLog is non-empty for VERIFIED run', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.anyRan) {
      expect(result.runs[0].synthLog.length).toBeGreaterThan(0)
    }
  })

  it('yosysVersion is empty string when toolchain absent', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (!result.anyRan) {
      expect(result.runs[0].yosysVersion).toBe('')
    }
  })

  it('yosysVersion is non-empty for VERIFIED run', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.anyRan) {
      expect(result.runs[0].yosysVersion.length).toBeGreaterThan(0)
    }
  })
})

// ── P4: Fingerprint binding includes CP-084 fields ───────────────────────────

describe('CP-084 P4 fingerprint binding', () => {
  it('buildHardwareEvidence fingerprint is stable (deterministic)', () => {
    const e1 = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    const e2 = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    expect(e1.fingerprint).toBe(e2.fingerprint)
  })

  it('fingerprint changes when csDbGlSynthEvidence allPassed changes', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    const tampered = {
      ...e,
      csDbGlSynthEvidence: { ...e.csDbGlSynthEvidence, allPassed: !e.csDbGlSynthEvidence.allPassed },
    }
    expect(computeHardwareFingerprint(tampered)).not.toBe(e.fingerprint)
  })

  it('fingerprint changes when csDbGlSynthEvidence anyRan changes', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    const tampered = {
      ...e,
      csDbGlSynthEvidence: { ...e.csDbGlSynthEvidence, anyRan: !e.csDbGlSynthEvidence.anyRan },
    }
    expect(computeHardwareFingerprint(tampered)).not.toBe(e.fingerprint)
  })

  it('fingerprint changes when synthStatus is tampered', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    if (e.csDbGlSynthEvidence.runs.length === 0) return
    const tamperedRuns = e.csDbGlSynthEvidence.runs.map((r, i) =>
      i === 0 ? { ...r, synthStatus: 'FAILED' as SynthStatus } : r
    )
    const tampered = {
      ...e,
      csDbGlSynthEvidence: { ...e.csDbGlSynthEvidence, runs: tamperedRuns },
    }
    expect(computeHardwareFingerprint(tampered)).not.toBe(e.fingerprint)
  })

  it('fingerprint changes when sourceHashes is tampered', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    if (e.csDbGlSynthEvidence.runs.length === 0) return
    const tamperedRuns = e.csDbGlSynthEvidence.runs.map((r, i) =>
      i === 0 ? { ...r, sourceHashes: { ...r.sourceHashes, 'goga_mac.sv': 'deadbeef' } } : r
    )
    const tampered = {
      ...e,
      csDbGlSynthEvidence: { ...e.csDbGlSynthEvidence, runs: tamperedRuns },
    }
    expect(computeHardwareFingerprint(tampered)).not.toBe(e.fingerprint)
  })

  it('fingerprint changes when synthParams is tampered', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    if (e.csDbGlSynthEvidence.runs.length === 0) return
    const tamperedRuns = e.csDbGlSynthEvidence.runs.map((r, i) =>
      i === 0 ? { ...r, synthParams: { ...r.synthParams, ROWS: 99 } } : r
    )
    const tampered = {
      ...e,
      csDbGlSynthEvidence: { ...e.csDbGlSynthEvidence, runs: tamperedRuns },
    }
    expect(computeHardwareFingerprint(tampered)).not.toBe(e.fingerprint)
  })

  it('fingerprint changes when yosysVersion is tampered', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    if (e.csDbGlSynthEvidence.runs.length === 0) return
    const tamperedRuns = e.csDbGlSynthEvidence.runs.map((r, i) =>
      i === 0 ? { ...r, yosysVersion: 'tampered-version' } : r
    )
    const tampered = {
      ...e,
      csDbGlSynthEvidence: { ...e.csDbGlSynthEvidence, runs: tamperedRuns },
    }
    expect(computeHardwareFingerprint(tampered)).not.toBe(e.fingerprint)
  })

  it('fingerprint changes when exitCode is tampered', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    if (e.csDbGlSynthEvidence.runs.length === 0) return
    const tamperedRuns = e.csDbGlSynthEvidence.runs.map((r, i) =>
      i === 0 ? { ...r, exitCode: 99 } : r
    )
    const tampered = {
      ...e,
      csDbGlSynthEvidence: { ...e.csDbGlSynthEvidence, runs: tamperedRuns },
    }
    expect(computeHardwareFingerprint(tampered)).not.toBe(e.fingerprint)
  })

  it('not-run evidence has allPassed=false in fingerprint', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    // When toolchain absent, not-run evidence has allPassed=false
    if (!e.csDbGlSynthEvidence.anyRan) {
      expect(e.csDbGlSynthEvidence.allPassed).toBe(false)
    }
  })
})
