/**
 * W-07 CP-085 — CsDb GL Synthesis Reproduction
 *
 * P1: computeCsDbGlSynthFingerprint — deterministic hash over CsDbGlSynthResult
 * P2: reproduceCsDbGlSynthEvidence — re-runs synthesis and compares fingerprints
 * P3: reproduceHardwareEvidence uses reproduceCsDbGlSynthEvidence (not bare fabrication guard)
 * P4: Version 0.36.0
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
  type SynthStatus,
} from '../maclab/hardware'
import { reproduceHardwareEvidence } from '../maclab/hardware'

// ── P4: version ───────────────────────────────────────────────────────────────

describe('CP-085 P4 version', () => {
  it('HARDWARE_HARNESS_VERSION is 0.36.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.36.0')
  })
})

// ── P1: computeCsDbGlSynthFingerprint ─────────────────────────────────────────

describe('CP-085 P1 computeCsDbGlSynthFingerprint', () => {
  it('returns a non-empty string', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    const fp = computeCsDbGlSynthFingerprint(result)
    expect(typeof fp).toBe('string')
    expect(fp.length).toBeGreaterThan(0)
  })

  it('is deterministic — same result produces same fingerprint', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    expect(computeCsDbGlSynthFingerprint(result)).toBe(computeCsDbGlSynthFingerprint(result))
  })

  it('changes when allPassed is tampered', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    const tampered: CsDbGlSynthResult = { ...result, allPassed: !result.allPassed }
    expect(computeCsDbGlSynthFingerprint(tampered)).not.toBe(computeCsDbGlSynthFingerprint(result))
  })

  it('changes when anyRan is tampered', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    const tampered: CsDbGlSynthResult = { ...result, anyRan: !result.anyRan }
    expect(computeCsDbGlSynthFingerprint(tampered)).not.toBe(computeCsDbGlSynthFingerprint(result))
  })

  it('changes when a run synthStatus is tampered', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.runs.length === 0) return
    const tamperedRuns = result.runs.map((r, i) =>
      i === 0 ? { ...r, synthStatus: 'FAILED' as SynthStatus } : r
    )
    const tampered: CsDbGlSynthResult = { ...result, runs: tamperedRuns }
    expect(computeCsDbGlSynthFingerprint(tampered)).not.toBe(computeCsDbGlSynthFingerprint(result))
  })

  it('changes when a run passed is tampered', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.runs.length === 0) return
    const tamperedRuns = result.runs.map((r, i) =>
      i === 0 ? { ...r, passed: !r.passed } : r
    )
    const tampered: CsDbGlSynthResult = { ...result, runs: tamperedRuns }
    expect(computeCsDbGlSynthFingerprint(tampered)).not.toBe(computeCsDbGlSynthFingerprint(result))
  })

  it('changes when a run totalCells is tampered', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.runs.length === 0) return
    const tamperedRuns = result.runs.map((r, i) =>
      i === 0 ? { ...r, totalCells: r.totalCells + 999 } : r
    )
    const tampered: CsDbGlSynthResult = { ...result, runs: tamperedRuns }
    expect(computeCsDbGlSynthFingerprint(tampered)).not.toBe(computeCsDbGlSynthFingerprint(result))
  })

  it('changes when a run synthParams is tampered', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.runs.length === 0) return
    const tamperedRuns = result.runs.map((r, i) =>
      i === 0 ? { ...r, synthParams: { ...r.synthParams, ROWS: 99 } } : r
    )
    const tampered: CsDbGlSynthResult = { ...result, runs: tamperedRuns }
    expect(computeCsDbGlSynthFingerprint(tampered)).not.toBe(computeCsDbGlSynthFingerprint(result))
  })

  it('changes when a run sourceHashes is tampered', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.runs.length === 0) return
    const tamperedRuns = result.runs.map((r, i) =>
      i === 0 ? { ...r, sourceHashes: { ...r.sourceHashes, 'goga_mac.sv': 'deadbeef' } } : r
    )
    const tampered: CsDbGlSynthResult = { ...result, runs: tamperedRuns }
    expect(computeCsDbGlSynthFingerprint(tampered)).not.toBe(computeCsDbGlSynthFingerprint(result))
  })

  it('changes when a run exitCode is tampered', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.runs.length === 0) return
    const tamperedRuns = result.runs.map((r, i) =>
      i === 0 ? { ...r, exitCode: 42 } : r
    )
    const tampered: CsDbGlSynthResult = { ...result, runs: tamperedRuns }
    expect(computeCsDbGlSynthFingerprint(tampered)).not.toBe(computeCsDbGlSynthFingerprint(result))
  })

  it('does NOT change when synthLog is tampered (volatile field excluded)', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.runs.length === 0) return
    const tamperedRuns = result.runs.map((r, i) =>
      i === 0 ? { ...r, synthLog: 'tampered log output' } : r
    )
    const tampered: CsDbGlSynthResult = { ...result, runs: tamperedRuns }
    // synthLog is intentionally excluded from the fingerprint (volatile tool output)
    expect(computeCsDbGlSynthFingerprint(tampered)).toBe(computeCsDbGlSynthFingerprint(result))
  })

  it('two different configs produce different fingerprints', () => {
    const r1 = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    const r2 = runRtlCsDbGlSynth([{ rows: 2, cols: 3, mode: 'wrap' }])
    expect(computeCsDbGlSynthFingerprint(r1)).not.toBe(computeCsDbGlSynthFingerprint(r2))
  })
})

// ── P2: reproduceCsDbGlSynthEvidence ─────────────────────────────────────────

describe('CP-085 P2 reproduceCsDbGlSynthEvidence', () => {
  it('returns an object with reproducible, reasons, storedFingerprint, freshFingerprint', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    const repro = reproduceCsDbGlSynthEvidence(result)
    expect(repro).toHaveProperty('reproducible')
    expect(repro).toHaveProperty('reasons')
    expect(repro).toHaveProperty('storedFingerprint')
    expect(repro).toHaveProperty('freshFingerprint')
  })

  it('storedFingerprint matches computeCsDbGlSynthFingerprint of the stored result', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    const repro = reproduceCsDbGlSynthEvidence(result)
    expect(repro.storedFingerprint).toBe(computeCsDbGlSynthFingerprint(result))
  })

  it('genuine result reproduces (storedFingerprint === freshFingerprint)', () => {
    // CP-088 P2: reproduction re-runs the complete authoritative manifest, so the genuine
    // stored result must itself cover the full manifest.
    const result = runRtlCsDbGlSynth(CSDB_GL_SYNTH_EXPECTED_CONFIGS.map(c => ({ ...c })))
    const repro = reproduceCsDbGlSynthEvidence(result)
    expect(repro.storedFingerprint).toBe(repro.freshFingerprint)
    expect(repro.reproducible).toBe(true)
    expect(repro.reasons).toHaveLength(0)
  })

  it('detects tampered allPassed=true when anyRan=false', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    const tampered: CsDbGlSynthResult = { ...result, allPassed: true, anyRan: false }
    const repro = reproduceCsDbGlSynthEvidence(tampered)
    expect(repro.reproducible).toBe(false)
    expect(repro.reasons.length).toBeGreaterThan(0)
  })

  it('detects tampered run passed=true when ran=false', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.runs.length === 0) return
    const tamperedRuns = result.runs.map((r, i) =>
      i === 0 ? { ...r, passed: true, ran: false } : r
    )
    const tampered: CsDbGlSynthResult = { ...result, runs: tamperedRuns }
    const repro = reproduceCsDbGlSynthEvidence(tampered)
    expect(repro.reproducible).toBe(false)
  })

  it('detects tampered synthStatus VERIFIED when toolchain absent', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.anyRan) return // only meaningful when toolchain absent
    const tamperedRuns = result.runs.map((r, i) =>
      i === 0 ? { ...r, synthStatus: 'VERIFIED' as SynthStatus } : r
    )
    const tampered: CsDbGlSynthResult = { ...result, runs: tamperedRuns }
    const repro = reproduceCsDbGlSynthEvidence(tampered)
    expect(repro.reproducible).toBe(false)
  })

  it('detects tampered totalCells', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    if (result.runs.length === 0) return
    const tamperedRuns = result.runs.map((r, i) =>
      i === 0 ? { ...r, totalCells: r.totalCells + 1 } : r
    )
    const tampered: CsDbGlSynthResult = { ...result, runs: tamperedRuns }
    const repro = reproduceCsDbGlSynthEvidence(tampered)
    expect(repro.reproducible).toBe(false)
  })

  it('reasons array is empty when reproducible', () => {
    const result = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }])
    const repro = reproduceCsDbGlSynthEvidence(result)
    if (repro.reproducible) {
      expect(repro.reasons).toHaveLength(0)
    }
  })

  it('6-config result reproduces', () => {
    const result = runRtlCsDbGlSynth([
      { rows: 4, cols: 4, mode: 'wrap' },
      { rows: 2, cols: 3, mode: 'wrap' },
      { rows: 3, cols: 2, mode: 'wrap' },
      { rows: 4, cols: 4, mode: 'saturate' },
      { rows: 2, cols: 3, mode: 'saturate' },
      { rows: 3, cols: 2, mode: 'saturate' },
    ])
    const repro = reproduceCsDbGlSynthEvidence(result)
    expect(repro.reproducible).toBe(true)
    expect(repro.storedFingerprint).toBe(repro.freshFingerprint)
  })

  it('empty config list is NOT reproducible as acceptance (CP-088 P2: full manifest required)', () => {
    const result = runRtlCsDbGlSynth([])
    const repro = reproduceCsDbGlSynthEvidence(result)
    expect(repro.reproducible).toBe(false)
    expect(repro.reasons.join('\n')).toMatch(/complete authoritative manifest/)
  })
})

// ── P3: reproduceHardwareEvidence uses reproduceCsDbGlSynthEvidence ───────────

describe('CP-085 P3 reproduceHardwareEvidence integration', () => {
  it('tampered csDbGlSynthEvidence allPassed=true anyRan=false is detected', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    const tampered = {
      ...e,
      csDbGlSynthEvidence: { ...e.csDbGlSynthEvidence, allPassed: true, anyRan: false },
    }
    // Recompute fingerprint so the outer fingerprint check passes — only the reproduction check catches it
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    const result = reproduceHardwareEvidence(tampered)
    expect(result.reproducible).toBe(false)
    expect(result.reasons.some(r => r.includes('csDbGlSynthEvidence'))).toBe(true)
  })

  it('tampered run passed=true ran=false is detected by reproduceHardwareEvidence', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    if (e.csDbGlSynthEvidence.runs.length === 0) return
    const tamperedRuns = e.csDbGlSynthEvidence.runs.map((r, i) =>
      i === 0 ? { ...r, passed: true, ran: false, synthStatus: 'VERIFIED' as SynthStatus } : r
    )
    const tampered = {
      ...e,
      csDbGlSynthEvidence: { ...e.csDbGlSynthEvidence, runs: tamperedRuns, allPassed: true },
    }
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    const result = reproduceHardwareEvidence(tampered)
    expect(result.reproducible).toBe(false)
    expect(result.reasons.some(r => r.includes('csDbGlSynthEvidence'))).toBe(true)
  })

  it('genuine buildHardwareEvidence reproduces without csDbGlSynth errors', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    const result = reproduceHardwareEvidence(e)
    const synthReasons = result.reasons.filter(r => r.includes('csDbGlSynthEvidence'))
    expect(synthReasons).toHaveLength(0)
  })
})
