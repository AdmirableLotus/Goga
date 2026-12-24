/**
 * W-07 CP-088 P5 — independent regression evidence (toolchain forced ABSENT).
 *
 * Written against 15535a2 BEFORE the CP-088 fix, using only APIs present there.
 * The RTL toolchain probe is mocked as absent so every configuration is BLOCKED.
 * A run collection in which nothing executed must never report allPassed=true.
 *
 * At 15535a2 runRtlDoubleBufferMultiDim / runRtlCsDbMultiDim computed
 *   allPassed = results.length > 0 && results.every(r => r.passed || !r.ran)
 * which is TRUE when every configuration is blocked (fabricated aggregate pass).
 */

import { describe, it, expect, vi } from 'vitest'

vi.mock('../maclab/rtl/toolchain', async (importOriginal) => {
  const real = await importOriginal<typeof import('../maclab/rtl/toolchain')>()
  return {
    ...real,
    probeRtlToolchain: () => ({
      ...real.probeRtlToolchain(),
      simulatorAvailable: false,
      synthesisAvailable: false,
      blockerMessage: 'CP-088 test: RTL toolchain forced absent',
    }),
  }
})

import {
  CSDB_GL_SYNTH_EXPECTED_CONFIGS,
  runRtlDoubleBufferMultiDim,
  runRtlCsDbMultiDim,
  runRtlCsDbGlMultiDim,
  runRtlCsDbGlSynth,
} from '../maclab/hardware'
import { standardAcceleratorCases } from '../maclab/macaccelerator'

const manifestWithRuns = () => CSDB_GL_SYNTH_EXPECTED_CONFIGS.map(c => ({
  rows: c.rows, cols: c.cols, mode: c.mode,
  runs: standardAcceleratorCases({ rows: c.rows, cols: c.cols, randomCount: 1 })
    .map(t => ({ name: t.name, W: t.W, x: t.x })),
}))

describe('CP-088 blocked toolchain: fabricated aggregate pass', () => {
  it('double-buffer RTL multi-dim: all 6 blocked → allPassed=false', () => {
    const r = runRtlDoubleBufferMultiDim(manifestWithRuns())
    expect(r.runs.every(x => !x.ran)).toBe(true)
    expect(r.anyRan).toBe(false)
    expect(r.allPassed).toBe(false)
  })
  it('CsDb RTL multi-dim: all 6 blocked → allPassed=false', () => {
    const r = runRtlCsDbMultiDim(manifestWithRuns())
    expect(r.runs.every(x => !x.ran)).toBe(true)
    expect(r.allPassed).toBe(false)
  })
  it('CsDb GL multi-dim: all 6 blocked → allPassed=false', () => {
    const r = runRtlCsDbGlMultiDim(manifestWithRuns())
    expect(r.allPassed).toBe(false)
  })
  it('CsDb GL synthesis: all 6 blocked → allPassed=false and no run passed', () => {
    const r = runRtlCsDbGlSynth(CSDB_GL_SYNTH_EXPECTED_CONFIGS.map(c => ({ ...c })))
    expect(r.allPassed).toBe(false)
    expect(r.runs.some(x => x.passed)).toBe(false)
  })
  it('a blocked run is never marked passed', () => {
    for (const r of [runRtlDoubleBufferMultiDim(manifestWithRuns()), runRtlCsDbMultiDim(manifestWithRuns())])
      for (const run of r.runs) { expect(run.ran).toBe(false); expect(run.passed).toBe(false) }
  })
})
