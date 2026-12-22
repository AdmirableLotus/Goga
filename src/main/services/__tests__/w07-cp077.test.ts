/**
 * w07-cp077.test.ts — CP-077: CsDbEvidence wired into HardwareEvidence
 *
 * P1 — csDbEvidence present and correct in HardwareEvidence.
 * P2 — Fingerprint binding: csDbEvidence fields change the hw fingerprint.
 * P3 — Reproduce: csDbEvidence reproduces independently.
 * P4 — Tamper detection: altering csDbEvidence breaks reproduce.
 * P5 — Version is 0.27.0.
 */

import {
  HARDWARE_HARNESS_VERSION,
  buildHardwareEvidence,
  reproduceHardwareEvidence,
  computeHardwareFingerprint,
} from '../maclab/hardware'
import {
  clockSteppedDoubleBufferMvm,
  reproduceCsDbEvidence,
  standardAcceleratorCases,
} from '../maclab/macaccelerator'
import type { CsDbEvidence } from '../maclab/macaccelerator'

const AT = '2026-01-01T00:00:00.000Z'
const FAST = { vectors: { includeOverflow: false, randomCount: 0 }, at: AT }

function fill2d(rows: number, cols: number, v: number): number[][] {
  return Array.from({ length: rows }, () => Array(cols).fill(v))
}

function makeRuns(n: number, rows = 4, cols = 4) {
  return Array.from({ length: n }, (_, i) => ({
    name: `run${i}`,
    W: fill2d(rows, cols, (i % 127) + 1),
    x: Array(cols).fill(2),
  }))
}

// ── P1: csDbEvidence present and correct ─────────────────────────────────────

describe('CP-077 P1 — csDbEvidence in HardwareEvidence', () => {
  it('P1-field-present: HardwareEvidence has csDbEvidence field', () => {
    const e = buildHardwareEvidence(FAST)
    expect('csDbEvidence' in e).toBe(true)
    expect(typeof e.csDbEvidence).toBe('object')
  })

  it('P1-allMatch-true: csDbEvidence.allMatch is true', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbEvidence.allMatch).toBe(true)
  })

  it('P1-runs-non-empty: csDbEvidence.runs is non-empty', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbEvidence.runs.length).toBeGreaterThan(0)
  })

  it('P1-totalCycles-positive: csDbEvidence.totalCycles > 0', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbEvidence.totalCycles).toBeGreaterThan(0)
  })

  it('P1-fingerprint-non-empty: csDbEvidence.fingerprint is a non-empty string', () => {
    const e = buildHardwareEvidence(FAST)
    expect(typeof e.csDbEvidence.fingerprint).toBe('string')
    expect(e.csDbEvidence.fingerprint.length).toBeGreaterThan(0)
  })

  it('P1-mode-matches-acceleratorMode: csDbEvidence.mode matches acceleratorMode', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbEvidence.mode).toBe(e.acceleratorMode)
  })

  it('P1-rows-cols-match-arrayCaseConfig: csDbEvidence dimensions match arrayCaseConfig', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbEvidence.rows).toBe(e.arrayCaseConfig.rows)
    expect(e.csDbEvidence.cols).toBe(e.arrayCaseConfig.cols)
  })

  it('P1-run-fields-present: each run has required cycle fields', () => {
    const e = buildHardwareEvidence(FAST)
    for (const r of e.csDbEvidence.runs) {
      expect(typeof r.firstWriteCycle).toBe('number')
      expect(typeof r.switchCycle).toBe('number')
      expect(typeof r.doneCycle).toBe('number')
      expect(typeof r.ackCycle).toBe('number')
      expect(typeof r.overlapCycles).toBe('number')
    }
  })

  it('P1-run0-no-overlap: run 0 overlapCycles = 0', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.csDbEvidence.runs[0].overlapCycles).toBe(0)
  })

  it('P1-saturate-mode: csDbEvidence works with saturate acceleratorMode', () => {
    const e = buildHardwareEvidence({ ...FAST, acceleratorMode: 'saturate' })
    expect(e.csDbEvidence.mode).toBe('saturate')
    expect(e.csDbEvidence.allMatch).toBe(true)
  })
})

// ── P2: Fingerprint binding ───────────────────────────────────────────────────

describe('CP-077 P2 — fingerprint binding', () => {
  it('P2-fingerprint-self-consistent: recomputed fingerprint matches stored', () => {
    const e = buildHardwareEvidence(FAST)
    expect(computeHardwareFingerprint(e)).toBe(e.fingerprint)
  })

  it('P2-csDb-allMatch-changes-fingerprint: changing csDbEvidence.allMatch changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbEvidence: { ...e.csDbEvidence, allMatch: !e.csDbEvidence.allMatch } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P2-csDb-totalCycles-changes-fingerprint: changing csDbEvidence.totalCycles changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbEvidence: { ...e.csDbEvidence, totalCycles: e.csDbEvidence.totalCycles + 1 } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P2-csDb-sequenceChecksum-changes-fingerprint: changing sequenceChecksum changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const e2 = { ...e, csDbEvidence: { ...e.csDbEvidence, sequenceChecksum: 'tampered' } }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(e2))
  })

  it('P2-csDb-run-finalAcc-changes-fingerprint: changing a run finalAcc changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = {
      ...e,
      csDbEvidence: {
        ...e.csDbEvidence,
        runs: e.csDbEvidence.runs.map((r, i) =>
          i === 0 ? { ...r, finalAcc: r.finalAcc.map(v => v + 1) } : r
        ),
      },
    }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })

  it('P2-csDb-overlapCycles-changes-fingerprint: changing overlapCycles changes hw fingerprint', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = {
      ...e,
      csDbEvidence: {
        ...e.csDbEvidence,
        totalOverlapCycles: e.csDbEvidence.totalOverlapCycles + 99,
      },
    }
    expect(computeHardwareFingerprint(e)).not.toBe(computeHardwareFingerprint(tampered))
  })
})

// ── P3: Reproduce ─────────────────────────────────────────────────────────────

describe('CP-077 P3 — reproduce', () => {
  it('P3-hw-evidence-reproduces: reproduceHardwareEvidence passes at v0.27.0', () => {
    const e = buildHardwareEvidence(FAST)
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P3-csDb-self-reproduces: reproduceCsDbEvidence passes on fresh evidence', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0xC077_0001 })
    const ev = clockSteppedDoubleBufferMvm(cases, 'wrap', { at: AT })
    const r = reproduceCsDbEvidence(ev, cases)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P3-csDb-saturate-reproduces: saturate mode reproduces', () => {
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 2, seed: 0xC077_0002 })
    const ev = clockSteppedDoubleBufferMvm(cases, 'saturate', { at: AT })
    const r = reproduceCsDbEvidence(ev, cases)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P3-csDb-2x3-reproduces: 2x3 dimensions reproduce', () => {
    const runs = makeRuns(3, 2, 3)
    const ev = clockSteppedDoubleBufferMvm(runs, 'wrap', { at: AT })
    const r = reproduceCsDbEvidence(ev, runs)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P3-csDb-3x2-reproduces: 3x2 dimensions reproduce', () => {
    const runs = makeRuns(3, 3, 2)
    const ev = clockSteppedDoubleBufferMvm(runs, 'wrap', { at: AT })
    const r = reproduceCsDbEvidence(ev, runs)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })
})

// ── P4: Tamper detection ──────────────────────────────────────────────────────

describe('CP-077 P4 — tamper detection', () => {
  it('P4-tamper-finalAcc-detected: altering csDbEvidence finalAcc breaks hw reproduce', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = {
      ...e,
      csDbEvidence: {
        ...e.csDbEvidence,
        runs: e.csDbEvidence.runs.map((r, i) =>
          i === 0 ? { ...r, finalAcc: r.finalAcc.map(v => v + 1) } : r
        ),
      },
    }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('csDbEvidence'))).toBe(true)
  })

  it('P4-tamper-switchCycle-detected: altering switchCycle breaks hw reproduce', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = {
      ...e,
      csDbEvidence: {
        ...e.csDbEvidence,
        runs: e.csDbEvidence.runs.map((r, i) =>
          i === 0 ? { ...r, switchCycle: r.switchCycle + 99 } : r
        ),
      },
    }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('csDbEvidence'))).toBe(true)
  })

  it('P4-tamper-overlapCycles-detected: altering overlapCycles breaks hw reproduce', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = {
      ...e,
      csDbEvidence: {
        ...e.csDbEvidence,
        runs: e.csDbEvidence.runs.map((r, i) =>
          i === 1 ? { ...r, overlapCycles: r.overlapCycles + 99 } : r
        ),
      },
    }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('csDbEvidence'))).toBe(true)
  })

  it('P4-tamper-allMatch-detected: altering allMatch breaks hw reproduce', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = {
      ...e,
      csDbEvidence: { ...e.csDbEvidence, allMatch: !e.csDbEvidence.allMatch },
    }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('csDbEvidence'))).toBe(true)
  })

  it('P4-tamper-totalCycles-detected: altering totalCycles breaks hw reproduce', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = {
      ...e,
      csDbEvidence: { ...e.csDbEvidence, totalCycles: e.csDbEvidence.totalCycles + 1 },
    }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('csDbEvidence'))).toBe(true)
  })

  it('P4-tamper-fingerprint-recompute-still-caught: tampered csDb with recomputed hw fp still caught', () => {
    const e = buildHardwareEvidence(FAST)
    const tampered = {
      ...e,
      csDbEvidence: {
        ...e.csDbEvidence,
        totalCycles: e.csDbEvidence.totalCycles + 1,
      },
    }
    // Recompute hw fingerprint to simulate sophisticated tampering
    const newFp = computeHardwareFingerprint(tampered)
    const withNewFp = { ...tampered, fingerprint: newFp }
    // reproduce must still catch it via independent re-run
    const r = reproduceHardwareEvidence(withNewFp)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('csDbEvidence'))).toBe(true)
  })
})

// ── P5: Version ───────────────────────────────────────────────────────────────

describe('CP-077 P5 — version is 0.27.0', () => {
  it('P5-version-is-0.27.0: HARDWARE_HARNESS_VERSION is exactly 0.27.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.27.0')
  })

  it('P5-hw-evidence-version: buildHardwareEvidence harnessVersion is 0.27.0', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.harnessVersion).toBe('0.27.0')
  })

  it('P5-fingerprint-self-consistent: recomputed fingerprint matches stored', () => {
    const e = buildHardwareEvidence(FAST)
    expect(computeHardwareFingerprint(e)).toBe(e.fingerprint)
  })

  it('P5-hw-evidence-reproduces: reproduce passes at v0.27.0', () => {
    const e = buildHardwareEvidence(FAST)
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })
})
