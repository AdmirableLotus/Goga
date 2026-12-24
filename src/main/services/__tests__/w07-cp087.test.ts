/**
 * W-07 CP-087 — Multi-dim not-run stub fabrication hardening
 *
 * P1: multiDimRtlEvidence not-run stub has allPassed=false
 * P2: csDbMultiDimRtlEvidence not-run stub has allPassed=false
 * P3: csDbGlMultiDimEvidence not-run stub has allPassed=false
 * P4: reproduceHardwareEvidence detects allPassed=true anyRan=false for multiDimRtlEvidence
 * P5: reproduceHardwareEvidence detects allPassed=true anyRan=false for csDbMultiDimRtlEvidence
 * P6: reproduceHardwareEvidence detects allPassed=true anyRan=false for csDbGlMultiDimEvidence
 * P7: negative regression — defects present before this fix
 * P8: genuine buildHardwareEvidence has no multi-dim fabrication errors in reproduce
 * P9: version 0.37.0
 */

import { describe, it, expect } from 'vitest'
import {
  HARDWARE_HARNESS_VERSION,
  buildHardwareEvidence,
  computeHardwareFingerprint,
  reproduceHardwareEvidence,
} from '../maclab/hardware'

// ── P9: version ───────────────────────────────────────────────────────────────

describe('CP-087 P9 version', () => {
  it('HARDWARE_HARNESS_VERSION is 0.37.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.37.0')
  })
})

// ── P1–P3: not-run stubs have allPassed=false ─────────────────────────────────

describe('CP-087 P1 multiDimRtlEvidence not-run stub', () => {
  it('allPassed=false when anyRan=false', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    if (!e.multiDimRtlEvidence.anyRan) {
      expect(e.multiDimRtlEvidence.allPassed).toBe(false)
    }
  })

  it('anyRan=false in not-run stub', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    expect(e.multiDimRtlEvidence.anyRan).toBe(false)
  })

  it('runs is empty in not-run stub', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    if (!e.multiDimRtlEvidence.anyRan) {
      expect(e.multiDimRtlEvidence.runs).toHaveLength(0)
    }
  })
})

describe('CP-087 P2 csDbMultiDimRtlEvidence not-run stub', () => {
  it('allPassed=false when anyRan=false', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    if (!e.csDbMultiDimRtlEvidence.anyRan) {
      expect(e.csDbMultiDimRtlEvidence.allPassed).toBe(false)
    }
  })

  it('anyRan=false in not-run stub', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    expect(e.csDbMultiDimRtlEvidence.anyRan).toBe(false)
  })

  it('runs is empty in not-run stub', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    if (!e.csDbMultiDimRtlEvidence.anyRan) {
      expect(e.csDbMultiDimRtlEvidence.runs).toHaveLength(0)
    }
  })
})

describe('CP-087 P3 csDbGlMultiDimEvidence not-run stub', () => {
  it('allPassed=false when anyRan=false', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    if (!e.csDbGlMultiDimEvidence.anyRan) {
      expect(e.csDbGlMultiDimEvidence.allPassed).toBe(false)
    }
  })

  it('anyRan=false in not-run stub', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    expect(e.csDbGlMultiDimEvidence.anyRan).toBe(false)
  })

  it('runs is empty in not-run stub', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    if (!e.csDbGlMultiDimEvidence.anyRan) {
      expect(e.csDbGlMultiDimEvidence.runs).toHaveLength(0)
    }
  })
})

// ── P4–P6: reproduceHardwareEvidence detects allPassed=true anyRan=false ──────

describe('CP-087 P4 reproduceHardwareEvidence detects multiDimRtlEvidence fabrication', () => {
  it('tampered allPassed=true anyRan=false is detected', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    const tampered = {
      ...e,
      multiDimRtlEvidence: { ...e.multiDimRtlEvidence, allPassed: true, anyRan: false },
    }
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    const result = reproduceHardwareEvidence(tampered)
    expect(result.reproducible).toBe(false)
    expect(result.reasons.some(r => r.includes('multiDimRtlEvidence'))).toBe(true)
  })
})

describe('CP-087 P5 reproduceHardwareEvidence detects csDbMultiDimRtlEvidence fabrication', () => {
  it('tampered allPassed=true anyRan=false is detected', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    const tampered = {
      ...e,
      csDbMultiDimRtlEvidence: { ...e.csDbMultiDimRtlEvidence, allPassed: true, anyRan: false },
    }
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    const result = reproduceHardwareEvidence(tampered)
    expect(result.reproducible).toBe(false)
    expect(result.reasons.some(r => r.includes('csDbMultiDimRtlEvidence'))).toBe(true)
  })
})

describe('CP-087 P6 reproduceHardwareEvidence detects csDbGlMultiDimEvidence fabrication', () => {
  it('tampered allPassed=true anyRan=false is detected', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    const tampered = {
      ...e,
      csDbGlMultiDimEvidence: { ...e.csDbGlMultiDimEvidence, allPassed: true, anyRan: false },
    }
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    const result = reproduceHardwareEvidence(tampered)
    expect(result.reproducible).toBe(false)
    expect(result.reasons.some(r => r.includes('csDbGlMultiDimEvidence'))).toBe(true)
  })
})

// ── P7: negative regression — defects present before this fix ─────────────────

describe('CP-087 P7 negative regression — defects before this fix', () => {
  // DEFECT 1 (pre-CP-087): multiDimRtlEvidence not-run stub had allPassed=true,
  // so an attacker could claim all multi-dim RTL runs passed without running any.
  it('REGRESSION D1: multiDimRtlEvidence not-run stub no longer has allPassed=true', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    // Before fix: allPassed was true even when anyRan=false
    if (!e.multiDimRtlEvidence.anyRan) {
      expect(e.multiDimRtlEvidence.allPassed).not.toBe(true)
    }
  })

  // DEFECT 2 (pre-CP-087): csDbMultiDimRtlEvidence not-run stub had allPassed=true.
  it('REGRESSION D2: csDbMultiDimRtlEvidence not-run stub no longer has allPassed=true', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    if (!e.csDbMultiDimRtlEvidence.anyRan) {
      expect(e.csDbMultiDimRtlEvidence.allPassed).not.toBe(true)
    }
  })

  // DEFECT 3 (pre-CP-087): csDbGlMultiDimEvidence not-run stub had allPassed=true.
  it('REGRESSION D3: csDbGlMultiDimEvidence not-run stub no longer has allPassed=true', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    if (!e.csDbGlMultiDimEvidence.anyRan) {
      expect(e.csDbGlMultiDimEvidence.allPassed).not.toBe(true)
    }
  })

  // DEFECT 4 (pre-CP-087): reproduceHardwareEvidence CP-076 guard did not check
  // allPassed=true anyRan=false — only per-run passed=true ran=false.
  it('REGRESSION D4: reproduceHardwareEvidence CP-076 guard catches allPassed=true anyRan=false', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    const tampered = {
      ...e,
      multiDimRtlEvidence: { ...e.multiDimRtlEvidence, allPassed: true, anyRan: false, runs: [] },
    }
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    const result = reproduceHardwareEvidence(tampered)
    expect(result.reproducible).toBe(false)
  })

  // DEFECT 5 (pre-CP-087): reproduceHardwareEvidence CP-079 guard did not check
  // allPassed=true anyRan=false.
  it('REGRESSION D5: reproduceHardwareEvidence CP-079 guard catches allPassed=true anyRan=false', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    const tampered = {
      ...e,
      csDbMultiDimRtlEvidence: { ...e.csDbMultiDimRtlEvidence, allPassed: true, anyRan: false, runs: [] },
    }
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    const result = reproduceHardwareEvidence(tampered)
    expect(result.reproducible).toBe(false)
  })

  // DEFECT 6 (pre-CP-087): reproduceHardwareEvidence CP-082 guard did not check
  // allPassed=true anyRan=false.
  it('REGRESSION D6: reproduceHardwareEvidence CP-082 guard catches allPassed=true anyRan=false', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    const tampered = {
      ...e,
      csDbGlMultiDimEvidence: { ...e.csDbGlMultiDimEvidence, allPassed: true, anyRan: false, runs: [] },
    }
    tampered.fingerprint = computeHardwareFingerprint(tampered)
    const result = reproduceHardwareEvidence(tampered)
    expect(result.reproducible).toBe(false)
  })
})

// ── P8: genuine buildHardwareEvidence has no multi-dim fabrication errors ─────

describe('CP-087 P8 genuine buildHardwareEvidence has no multi-dim errors in reproduce', () => {
  it('no multiDimRtlEvidence errors in reproduceHardwareEvidence', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    const result = reproduceHardwareEvidence(e)
    const reasons = result.reasons.filter(r => r.includes('multiDimRtlEvidence'))
    expect(reasons).toHaveLength(0)
  })

  it('no csDbMultiDimRtlEvidence errors in reproduceHardwareEvidence', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    const result = reproduceHardwareEvidence(e)
    const reasons = result.reasons.filter(r => r.includes('csDbMultiDimRtlEvidence'))
    expect(reasons).toHaveLength(0)
  })

  it('no csDbGlMultiDimEvidence errors in reproduceHardwareEvidence', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    const result = reproduceHardwareEvidence(e)
    const reasons = result.reasons.filter(r => r.includes('csDbGlMultiDimEvidence'))
    expect(reasons).toHaveLength(0)
  })

  it('genuine evidence is fully reproducible', () => {
    const e = buildHardwareEvidence({ at: '2025-01-01T00:00:00.000Z' })
    const result = reproduceHardwareEvidence(e)
    expect(result.reproducible).toBe(true)
    expect(result.reasons).toHaveLength(0)
  })
})
