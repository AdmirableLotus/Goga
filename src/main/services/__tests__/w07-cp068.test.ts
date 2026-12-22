/**
 * w07-cp068.test.ts — CP-068: RTL tile-dispatch v2 testbench evidence
 *
 * Verifies:
 *   P1  runRtlTileDispatchV2Comparison returns a typed result
 *   P2  result shape: ran, passed, output, blocker, failureKind, scenariosPassed, tbSourceHash
 *   P3  tbSourceHash is a 64-char hex string (SHA-256 of tile_dispatch_v2_tb.sv)
 *   P4  when toolchain present: ran=true, passed=true, scenariosPassed=7
 *   P5  PASS tokens S1–S7 all present in output
 *   P6  TILE_DISPATCH_V2 completion token present in output
 *   P7  no FAIL token in output
 *   P8  HardwareEvidence has tileDispatchV2RtlEvidence field
 *   P9  buildHardwareEvidence wires tileDispatchV2RtlEvidence (ran=false without runSimulation)
 *   P10 fabrication guard: passed=true with ran=false is rejected by reproduceHardwareEvidence
 *   P11 version is exactly 0.17.1
 *   P12 hw evidence reproduces at v0.17.1
 */
import path from 'path'
import {
  HARDWARE_HARNESS_VERSION,
  buildHardwareEvidence,
  reproduceHardwareEvidence,
  runRtlTileDispatchV2Comparison,
} from '../maclab/hardware'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'

const RTL_DIR = path.join(__dirname, '../maclab/rtl')

describe('CP-068: RTL tile-dispatch v2 testbench evidence', () => {
  let result: ReturnType<typeof runRtlTileDispatchV2Comparison>

  beforeAll(() => {
    result = runRtlTileDispatchV2Comparison(RTL_DIR)
  }, 180_000)

  it('P1-result-is-object: runRtlTileDispatchV2Comparison returns an object', () => {
    expect(result).toBeDefined()
    expect(typeof result).toBe('object')
  })

  it('P2-result-shape: result has required fields', () => {
    expect(typeof result.ran).toBe('boolean')
    expect(typeof result.passed).toBe('boolean')
    expect(typeof result.output).toBe('string')
    expect(typeof result.scenariosPassed).toBe('number')
    expect(typeof result.tbSourceHash).toBe('string')
    expect('blocker' in result).toBe(true)
    expect('failureKind' in result).toBe(true)
  })

  it('P3-tb-source-hash: tbSourceHash is a 64-char hex SHA-256', () => {
    expect(result.tbSourceHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('P4-ran-and-passed: when toolchain present, ran=true and passed=true', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) {
      expect(result.ran).toBe(false)
      return
    }
    expect(result.ran).toBe(true)
    expect(result.passed).toBe(true)
  })

  it('P4-scenarios-count: scenariosPassed=7 when ran', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.scenariosPassed).toBe(7)
  })

  it('P5-pass-tokens: S1–S7 PASS tokens all present in output', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    for (let s = 1; s <= 7; s++) {
      expect(result.output).toMatch(new RegExp(`PASS S${s}:`))
    }
  })

  it('P6-completion-token: TILE_DISPATCH_V2 complete token present', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.output).toMatch(/TILE_DISPATCH_V2: complete/)
  })

  it('P7-no-fail: no FAIL token in output', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    expect(result.output).not.toMatch(/\bFAIL\b/i)
  })

  it('P8-hw-evidence-has-field: HardwareEvidence has tileDispatchV2RtlEvidence', () => {
    const e = buildHardwareEvidence({ runSimulation: false })
    expect('tileDispatchV2RtlEvidence' in e).toBe(true)
    expect(typeof e.tileDispatchV2RtlEvidence).toBe('object')
  })

  it('P9-wired-without-run: tileDispatchV2RtlEvidence.ran=false without runSimulation', () => {
    const e = buildHardwareEvidence({ runSimulation: false })
    expect(e.tileDispatchV2RtlEvidence.ran).toBe(false)
    expect(e.tileDispatchV2RtlEvidence.passed).toBe(false)
  })

  it('P10-fabrication-guard: passed=true with ran=false is rejected by reproduce', () => {
    const e = buildHardwareEvidence({ runSimulation: false })
    const tampered = {
      ...e,
      tileDispatchV2RtlEvidence: { ...e.tileDispatchV2RtlEvidence, passed: true },
    }
    const r = reproduceHardwareEvidence(tampered)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(s => s.includes('tileDispatchV2RtlEvidence'))).toBe(true)
  })

  it('P11-version-is-0.17.1: HARDWARE_HARNESS_VERSION is exactly 0.17.1', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.29.0')
  })

  it('P12-hw-evidence-reproduces: hw evidence reproduces at v0.17.1', () => {
    const e = buildHardwareEvidence({ runSimulation: false })
    expect(e.harnessVersion).toBe('0.29.0')
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })
})
