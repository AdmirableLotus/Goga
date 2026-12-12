import { describe, it, expect } from 'vitest'
import type { RtlSimResult } from '../maclab/rtl/toolchain'

/**
 * W-07 CP-032 P4 — runRtlSimulation exposes failureKind to distinguish compile vs runtime errors.
 * Base commit for the regression demonstration: 6400315.
 *
 * DEFECT REPRODUCTIONS (each fails on 6400315, passes on the fix):
 *  D1 failureKind field — RtlSimResult on the base has no failureKind field. The fix adds
 *                         failureKind: 'toolchain-missing' | 'compile-error' | 'runtime-error' | null
 *                         (mirroring the RtlVectorSimResult in hardware.ts) so callers can
 *                         distinguish WHY a simulation did not run.
 *  D2 toolchain-missing — when no simulator is installed, runRtlSimulation returns
 *                         failureKind='toolchain-missing' (not null).
 *
 * CONTROLS (pass on base too): the toolchain-missing path still returns ran=false, passed=false.
 */

// Import the type only — we check the shape, not the runtime value (toolchain absent on this host).
// The actual runRtlSimulation is not called here to avoid a real toolchain dependency.

describe('W-07 CP-032 P4 — RtlSimResult has failureKind field (D1)', () => {
  it('[DEFECT REPRO] RtlSimResult type includes failureKind', async () => {
    // Import the module and check the return type shape via a runtime probe.
    // runRtlSimulation is called with a non-existent rtlDir so it either hits toolchain-missing
    // (no iverilog) or compile-error (iverilog present but bad dir). Either way failureKind must
    // be present on the result.
    const { runRtlSimulation } = await import('../maclab/rtl/toolchain')
    const result: RtlSimResult = runRtlSimulation('/nonexistent-rtl-dir')
    // The fix adds failureKind to RtlSimResult. On the base this property is absent (undefined).
    expect(result).toHaveProperty('failureKind')
    expect(result.ran).toBe(false)
    expect(result.passed).toBe(false)
  })

  it('[CONTROL] ran=false and passed=false when toolchain is absent', async () => {
    const { runRtlSimulation } = await import('../maclab/rtl/toolchain')
    const result = runRtlSimulation('/nonexistent-rtl-dir')
    expect(result.ran).toBe(false)
    expect(result.passed).toBe(false)
    expect(result.blocker).toBeTruthy()
  })
})

describe('W-07 CP-032 P4 — toolchain-missing sets failureKind correctly (D2)', () => {
  it('[DEFECT REPRO] when no simulator is installed, failureKind is toolchain-missing', async () => {
    const { runRtlSimulation, probeRtlToolchain } = await import('../maclab/rtl/toolchain')
    const tc = probeRtlToolchain()
    if (tc.simulatorAvailable) {
      // Simulator present — skip this specific assertion (can't test toolchain-missing path).
      return
    }
    const result: RtlSimResult = runRtlSimulation('/nonexistent-rtl-dir')
    // On the base, failureKind is absent. The fix sets it to 'toolchain-missing'.
    expect(result).toHaveProperty('failureKind')
    expect((result as any).failureKind).toBe('toolchain-missing')
  })
})
