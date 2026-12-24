/**
 * W-07 CP-089 — extended evidence: genuine INT32 overflow on the synthesized gate-level netlist.
 * ~2 minutes per mode, so it only runs with GOGA_SLOW_HW=1 (and Icarus + Yosys present).
 *   GOGA_SLOW_HW=1 npx vitest run src/main/services/__tests__/w07-cp089-gl-overflow.slow.test.ts
 */

import { describe, it, expect } from 'vitest'
import { runCsDbOverflowVerification, CSDB_OVERFLOW_RUNS } from '../maclab/hardware'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'

const tc = probeRtlToolchain()
const RUN = process.env.GOGA_SLOW_HW === '1' && tc.simulatorAvailable && tc.synthesisAvailable

describe('CP-089 gate-level genuine overflow (extended, opt-in)', () => {
  it.skipIf(!RUN)('wrap and saturate netlists overflow exactly like the BigInt reference', () => {
    const res = runCsDbOverflowVerification('gl')
    expect(res.status).toBe('PASSED')
    for (const r of res.runs) {
      expect(r.passed).toBe(true)
      expect(r.runs).toBe(CSDB_OVERFLOW_RUNS)
      expect(r.genuineOverflowRows).toBeGreaterThanOrEqual(4)
      expect(r.overflowSemanticsVerified).toBe(true)
      expect(r.clockEdges).toBe(r.freeCyc)
    }
  }, 900_000)
})
