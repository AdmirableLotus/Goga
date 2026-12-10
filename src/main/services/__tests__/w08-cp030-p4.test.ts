import { describe, it, expect } from 'vitest'
import { simulateTran, type TranNetlist, type TranOptions } from '../eelab/transient'

/**
 * W-08 CP-030 P4 — fingerprint binds element labels; initialVoltages length validated.
 * Base commit for the regression demonstration: 22e01ec.
 *
 * DEFECT REPRODUCTIONS (each fails on 22e01ec, passes on the fix):
 *  D1 label-fingerprint — two netlists identical except for element labels produce the SAME
 *                         fingerprint on the base. The fingerprint must bind labels so a label
 *                         change is detectable.
 *  D2 initialVoltages   — when opts.initialVoltages is shorter than nodeCount+1, the base silently
 *                         treats the missing entries as 0 instead of throwing. A caller who passes
 *                         a too-short array gets wrong initial conditions with no error.
 *
 * CONTROLS (pass on base too): the existing RC/RL fixtures still produce correct results.
 */

const RC_NL: TranNetlist = {
  nodeCount: 2,
  elements: [
    { kind: 'V', n1: 1, n2: 0, value: 5, label: 'Vs' },
    { kind: 'R', n1: 1, n2: 2, value: 1, label: 'R1' },
    { kind: 'C', n1: 2, n2: 0, value: 1, label: 'C1' },
  ],
}

describe('W-08 CP-030 P4 — fingerprint binds element labels (D1)', () => {
  it('[DEFECT REPRO] two netlists differing only in element labels produce different fingerprints', () => {
    const nl1: TranNetlist = {
      nodeCount: 1,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 5, label: 'Vsource' },
        { kind: 'R', n1: 1, n2: 0, value: 1, label: 'Rload' },
      ],
    }
    const nl2: TranNetlist = {
      nodeCount: 1,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 5, label: 'DIFFERENT_LABEL' },
        { kind: 'R', n1: 1, n2: 0, value: 1, label: 'ALSO_DIFFERENT' },
      ],
    }
    const opts: TranOptions = { tEnd: 0.1, dt: 0.05 }
    const r1 = simulateTran(nl1, opts)
    const r2 = simulateTran(nl2, opts)
    // Samples must be identical (labels don't affect the circuit solution).
    expect(r1.samples.length).toBe(r2.samples.length)
    expect(r1.samples[r1.samples.length - 1].v).toEqual(r2.samples[r2.samples.length - 1].v)
    // But fingerprints must DIFFER — a label change must be detectable.
    expect(r1.fingerprint).not.toBe(r2.fingerprint)
  })

  it('[CONTROL] the same netlist with the same labels always produces the same fingerprint', () => {
    const opts: TranOptions = { tEnd: 0.5, dt: 0.1 }
    const r1 = simulateTran(RC_NL, opts)
    const r2 = simulateTran(RC_NL, opts)
    expect(r1.fingerprint).toBe(r2.fingerprint)
  })
})

describe('W-08 CP-030 P4 — initialVoltages length is validated (D2)', () => {
  it('[DEFECT REPRO] a too-short initialVoltages array is rejected, not silently zeroed', () => {
    // nodeCount=2 requires initialVoltages[1] and [2]; an array of length 2 (indices 0,1) is missing
    // index 2. The base silently treats the missing entry as 0; the fix must throw.
    const nl: TranNetlist = {
      nodeCount: 2,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 5 },
        { kind: 'R', n1: 1, n2: 2, value: 1 },
        { kind: 'C', n1: 2, n2: 0, value: 1 },
      ],
    }
    // initialVoltages has length 2 (indices 0 and 1 only) — index 2 is missing.
    expect(() => simulateTran(nl, { tEnd: 0.1, dt: 0.05, initialVoltages: [0, 0] }))
      .toThrow(/initialVoltages/)
  })

  it('[DEFECT REPRO] a correctly-sized initialVoltages array is accepted and applied', () => {
    // nodeCount=2 → initialVoltages must have at least 3 entries (indices 0,1,2).
    // With v[2]=3 (cap pre-charged to 3 V), the final voltage must be above 3 V (charging toward 5 V).
    const nl: TranNetlist = {
      nodeCount: 2,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 5 },
        { kind: 'R', n1: 1, n2: 2, value: 1 },
        { kind: 'C', n1: 2, n2: 0, value: 1 },
      ],
    }
    const r = simulateTran(nl, { tEnd: 1, dt: 0.1, initialVoltages: [0, 5, 3] })
    const vFinal = r.samples[r.samples.length - 1].v[2]
    expect(vFinal).toBeGreaterThan(3)   // charging from 3 V toward 5 V
    expect(vFinal).toBeLessThan(5)
  })

  it('[CONTROL] omitting initialVoltages (all zeros) still works correctly', () => {
    const r = simulateTran(RC_NL, { tEnd: 1, dt: 0.1 })
    const vFinal = r.samples[r.samples.length - 1].v[2]
    expect(vFinal).toBeGreaterThan(0)
    expect(vFinal).toBeLessThan(5)
  })
})
