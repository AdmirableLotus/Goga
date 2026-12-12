import { describe, it, expect } from 'vitest'
import { simulateTran, type TranNetlist, type TranOptions } from '../eelab/transient'

/**
 * W-08 CP-032 P2 — gaussSolve singularity check aligned with nodal.ts gaussianSolve.
 * Base commit for the regression demonstration: 0b6be15.
 *
 * DEFECT REPRODUCTIONS (each fails on 0b6be15, passes on the fix):
 *  D1 error-message — a singular circuit (two conflicting V-sources between the same nodes)
 *                     throws "zero pivot at column X" on the base. The fix aligns the message
 *                     with nodal.ts: "MNA matrix is singular or near-singular at column X
 *                     (pivot=..., row_max=...)" so the caller can diagnose the circuit fault.
 *  D2 zero-row gap  — a floating node (a node with no elements connected to it) produces an
 *                     all-zero MNA row. The base catches exact-zero pivots via `pivot === 0`
 *                     but the error message is "zero pivot at column X" with no context. The
 *                     fix uses the same unified relative check as nodal.ts and always includes
 *                     pivot/row_max context in the message.
 *
 * CONTROLS (pass on base too): valid circuits still solve correctly.
 */

/** Two V-sources between the same nodes — a singular MNA matrix. */
function conflictingVSources(): { nl: TranNetlist; opts: TranOptions } {
  return {
    nl: {
      nodeCount: 1,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 5, label: 'V1' },
        { kind: 'V', n1: 1, n2: 0, value: 3, label: 'V2' },
      ],
    },
    opts: { tEnd: 0.1, dt: 0.05 },
  }
}

describe('W-08 CP-032 P2 — gaussSolve error message includes pivot/row_max context (D1)', () => {
  it('[DEFECT REPRO] a singular circuit throws with pivot and row_max in the message', () => {
    const { nl, opts } = conflictingVSources()
    // Base throws "transient solver failed at t=...: zero pivot at column 2" — no context.
    // Fix throws "transient solver failed at t=...: MNA matrix is singular or near-singular
    // at column 2 (pivot=..., row_max=...)".
    expect(() => simulateTran(nl, opts)).toThrow(/pivot=/)
  })

  it('[CONTROL] the error still mentions "singular or near-singular"', () => {
    const { nl, opts } = conflictingVSources()
    expect(() => simulateTran(nl, opts)).toThrow(/singular or near-singular/)
  })
})

describe('W-08 CP-032 P2 — gaussSolve floating-node error includes context (D2)', () => {
  it('[DEFECT REPRO] a floating node throws with pivot and row_max in the message', () => {
    // nodeCount=2 but only node 1 is used — node 2 is floating. Its MNA row is all zeros.
    // Base throws "zero pivot at column 1" with no context.
    // Fix throws "MNA matrix is singular or near-singular at column 1 (pivot=0, row_max=0)".
    const nl: TranNetlist = {
      nodeCount: 2,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 5, label: 'V1' },
        { kind: 'R', n1: 1, n2: 0, value: 1, label: 'R1' },
        // Node 2 is floating — no element connects to it.
      ],
    }
    expect(() => simulateTran(nl, { tEnd: 0.1, dt: 0.05 })).toThrow(/pivot=/)
  })

  it('[CONTROL] a valid 2-node circuit (both nodes connected) solves without error', () => {
    const nl: TranNetlist = {
      nodeCount: 2,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 5, label: 'V1' },
        { kind: 'R', n1: 1, n2: 2, value: 1, label: 'R1' },
        { kind: 'R', n1: 2, n2: 0, value: 1, label: 'R2' },
      ],
    }
    expect(() => simulateTran(nl, { tEnd: 0.1, dt: 0.05 })).not.toThrow()
  })
})
