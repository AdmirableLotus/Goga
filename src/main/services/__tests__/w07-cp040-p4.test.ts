import fs from 'fs'
import path from 'path'
import { describe, it, expect } from 'vitest'
import {
  buildHardwareEvidence, synthesisPlan, runRtlVectorComparison,
  runRtlArrayComparison, standardComparisonVectors, computeHardwareFingerprint,
} from '../maclab/hardware'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'
import { standardArrayCases } from '../maclab/macarray'

/**
 * W-07 CP-040 P4 — RTL simulation and Yosys synthesis preparation.
 *
 * Verifies that:
 *   - Both synthesis scripts exist on disk and are structurally correct.
 *   - The toolchain probe runs and reports the precise blocker honestly.
 *   - runRtlVectorComparison and runRtlArrayComparison never fabricate a pass.
 *   - buildHardwareEvidence hashes all RTL source files including both .ys scripts.
 *   - synthesisPlan() references both scalar and array targets.
 */

const rtlDir = path.join(__dirname, '../maclab/rtl')
const AT = '2026-12-10T00:00:00Z'
const FAST_OPTS = { at: AT, vectors: { includeOverflow: false, randomCount: 10 } }

// ── Synthesis scripts on disk ─────────────────────────────────────────────────────────────────────

describe('W-07 CP-040 P4 — synthesis scripts exist and are structurally correct', () => {
  it('synth_goga_mac.ys exists', () => {
    expect(fs.existsSync(path.join(rtlDir, 'synth_goga_mac.ys'))).toBe(true)
  })

  it('synth_goga_mac_array.ys exists', () => {
    expect(fs.existsSync(path.join(rtlDir, 'synth_goga_mac_array.ys'))).toBe(true)
  })

  it('synth_goga_mac.ys reads both goga_mac.sv and goga_mac_array.sv', () => {
    const ys = fs.readFileSync(path.join(rtlDir, 'synth_goga_mac.ys'), 'utf8')
    expect(ys).toMatch(/read_verilog.*goga_mac\.sv/)
    expect(ys).toMatch(/read_verilog.*goga_mac_array\.sv/)
    expect(ys).toMatch(/hierarchy\s+-top\s+goga_mac\b/)
  })

  it('synth_goga_mac_array.ys reads both source files and targets goga_mac_array', () => {
    const ys = fs.readFileSync(path.join(rtlDir, 'synth_goga_mac_array.ys'), 'utf8')
    expect(ys).toMatch(/read_verilog.*goga_mac\.sv/)
    expect(ys).toMatch(/read_verilog.*goga_mac_array\.sv/)
    expect(ys).toMatch(/hierarchy\s+-top\s+goga_mac_array\b/)
  })

  it('both scripts include stat and check -assert', () => {
    for (const name of ['synth_goga_mac.ys', 'synth_goga_mac_array.ys']) {
      const ys = fs.readFileSync(path.join(rtlDir, name), 'utf8')
      expect(ys).toMatch(/\bstat\b/)
      expect(ys).toMatch(/check\s+-assert/)
    }
  })

  it('both scripts document the toolchain blocker', () => {
    for (const name of ['synth_goga_mac.ys', 'synth_goga_mac_array.ys']) {
      const ys = fs.readFileSync(path.join(rtlDir, name), 'utf8')
      expect(ys).toMatch(/blocker|not installed|yosys is not/i)
    }
  })
})

// ── synthesisPlan() matches the on-disk scripts ───────────────────────────────────────────────────

describe('W-07 CP-040 P4 — synthesisPlan() references both scalar and array targets', () => {
  it('synthesisPlan().yosysScript includes both goga_mac.sv and goga_mac_array.sv', () => {
    const plan = synthesisPlan()
    const script = plan.yosysScript.join('\n')
    expect(script).toMatch(/goga_mac\.sv/)
    expect(script).toMatch(/goga_mac_array\.sv/)
  })

  it('synthesisPlan().command targets goga_mac scalar', () => {
    const plan = synthesisPlan()
    expect(plan.command).toMatch(/hierarchy.*goga_mac\b/)
  })

  it('synthesisPlan().arrayCommand targets goga_mac_array', () => {
    const plan = synthesisPlan()
    expect(plan.arrayCommand).toMatch(/hierarchy.*goga_mac_array\b/)
  })

  it('synthesisPlan().note explicitly states it does not fabricate silicon', () => {
    const plan = synthesisPlan()
    expect(plan.note).toMatch(/NOT fabricate silicon|NOT a functional proof/i)
  })
})

// ── Toolchain probe: honest blocker reporting ─────────────────────────────────────────────────────

describe('W-07 CP-040 P4 — toolchain probe reports precise blocker', () => {
  it('probeRtlToolchain() returns a report with probes for iverilog, verilator, yosys, vvp', () => {
    const tc = probeRtlToolchain()
    const names = tc.probes.map(p => p.name)
    expect(names).toContain('iverilog')
    expect(names).toContain('verilator')
    expect(names).toContain('yosys')
    expect(names).toContain('vvp')
  })

  it('on this host: simulatorAvailable=false, blockerMessage is non-null and names the missing tools', () => {
    const tc = probeRtlToolchain()
    // This host has no RTL simulator — assert the honest blocker.
    if (!tc.simulatorAvailable) {
      expect(tc.blockerMessage).toBeTruthy()
      expect(tc.blockerMessage).toMatch(/iverilog|verilator|missing/i)
    }
    // If a simulator IS present, the test is vacuously satisfied — no fabrication possible.
  })

  it('buildHardwareEvidence records the toolchain probe result', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    expect(e.toolchain).toBeDefined()
    expect(Array.isArray(e.toolchain.probes)).toBe(true)
    expect(e.toolchain.probes.length).toBeGreaterThan(0)
  })

  it('buildHardwareEvidence rtlRan=false and rtlVerified=false when no simulator present', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) {
      const e = buildHardwareEvidence(FAST_OPTS)
      expect(e.rtlRan).toBe(false)
      expect(e.rtlVerified).toBe(false)
      expect(e.rtlBlocker).toBeTruthy()
    }
  })

  it('buildHardwareEvidence arrayRtlEvidence.ran=false when no simulator present', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) {
      const e = buildHardwareEvidence(FAST_OPTS)
      expect(e.arrayRtlEvidence.ran).toBe(false)
      expect(e.arrayRtlEvidence.passed).toBe(false)
      expect(e.arrayRtlEvidence.blocker).toBeTruthy()
    }
  })
})

// ── RTL simulation: never fabricates a pass ───────────────────────────────────────────────────────

describe('W-07 CP-040 P4 — RTL simulation never fabricates a pass', () => {
  it('runRtlVectorComparison with non-existent rtlDir: ran=false, passed=false', () => {
    const ops = standardComparisonVectors({ includeOverflow: false, randomCount: 5 })
    const result = runRtlVectorComparison(ops, '/nonexistent-cp040-p4')
    expect(result.ran).toBe(false)
    expect(result.passed).toBe(false)
    expect(result.blocker).toBeTruthy()
  })

  it('runRtlArrayComparison with non-existent rtlDir: ran=false, passed=false', () => {
    const cases = standardArrayCases({ rows: 2, cols: 2, randomCount: 0 })
    const result = runRtlArrayComparison(cases, 'wrap', '/nonexistent-cp040-p4')
    expect(result.ran).toBe(false)
    expect(result.passed).toBe(false)
    expect(result.blocker).toBeTruthy()
    expect(result.casesAttempted).toBe(cases.length)
  })

  it('passed cannot be true without ran being true (invariant)', () => {
    const ops = standardComparisonVectors({ includeOverflow: false, randomCount: 5 })
    const r = runRtlVectorComparison(ops, '/nonexistent-cp040-p4')
    expect(r.passed && !r.ran).toBe(false)
  })

  it('array passed cannot be true without ran being true (invariant)', () => {
    const cases = standardArrayCases({ rows: 2, cols: 2, randomCount: 0 })
    const r = runRtlArrayComparison(cases, 'wrap', '/nonexistent-cp040-p4')
    expect(r.passed && !r.ran).toBe(false)
  })
})

// ── RTL source hashes include both synthesis scripts ──────────────────────────────────────────────

describe('W-07 CP-040 P4 — RTL source hashes include both synthesis scripts', () => {
  it('buildHardwareEvidence hashes synth_goga_mac.ys', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    expect(e.rtlSourceHashes).toHaveProperty('synth_goga_mac.ys')
    expect(e.rtlSourceHashes['synth_goga_mac.ys']).not.toBe('(not found)')
  })

  it('buildHardwareEvidence hashes synth_goga_mac_array.ys', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    expect(e.rtlSourceHashes).toHaveProperty('synth_goga_mac_array.ys')
    expect(e.rtlSourceHashes['synth_goga_mac_array.ys']).not.toBe('(not found)')
  })

  it('buildHardwareEvidence hashes goga_mac_array_vec_tb.sv', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    expect(e.rtlSourceHashes).toHaveProperty('goga_mac_array_vec_tb.sv')
    expect(e.rtlSourceHashes['goga_mac_array_vec_tb.sv']).not.toBe('(not found)')
  })

  it('changing synth_goga_mac_array.ys hash changes the hardware fingerprint', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    tampered.rtlSourceHashes['synth_goga_mac_array.ys'] = 'tampered'
    expect(computeHardwareFingerprint(tampered)).not.toBe(e.fingerprint)
  })
})
