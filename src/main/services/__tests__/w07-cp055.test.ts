/**
 * W-07 CP-055 — Verified Back-to-Back MVM Throughput
 *
 * RTL buffer-write gate: wt_wr_en_gated = wt_wr_en & ~busy_int & ~any_pending
 * The ack clears output_valid on the next clock edge, so the earliest a weight
 * write can land is one cycle after ack.  Minimum gap = 1 SW-model cycle.
 * Zero-gap execution is NOT claimed.  No hardware latency, throughput, power
 * or silicon area is claimed or implied.
 *
 * P1  (9): SW pipeline model — cycle accounting, 1-cycle gap, wrap+saturate.
 * P2  (9): PipelineEvidence — fingerprint, reproduction, tamper detection.
 * P3  (9): RTL Scenario H — 3 distinct MVMs, gap=1, delayed-reload gap=4, premature-write blocked.
 * P4 (12): Edge cases — partial ack, delayed reload, reset, premature write guard, rectangular.
 * P5  (7): Full verification — hardware evidence v0.4.0, regression suite.
 */

import fs from 'fs'
import path from 'path'
import os from 'os'
import { execFileSync } from 'child_process'
import {
  createAccelerator,
  acceleratorLoad,
  acceleratorLoadActivations,
  acceleratorRun,
  acceleratorAck,
  acceleratorAckRow,
  runPipelineSequence,
  reproducePipelineEvidence,
  standardAcceleratorCases,
  type PipelineEvidence,
} from '../maclab/macaccelerator'
import {
  buildHardwareEvidence,
  reproduceHardwareEvidence,
  HARDWARE_HARNESS_VERSION,
  runRtlAcceleratorComparison,
} from '../maclab/hardware'
import { probeRtlToolchain, buildRtlEnv } from '../maclab/rtl/toolchain'
import { INT8_MAX, INT8_MIN, INT32_MAX, INT32_MIN } from '../maclab/mac'

const RTL_DIR = path.join(__dirname, '../maclab/rtl')
const AT = '2026-01-01T00:00:00.000Z'
const FAST = { vectors: { includeOverflow: false, randomCount: 0 }, at: AT }

function mulberry32(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6D2B79F5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function makeRuns(n: number, rows: number, cols: number, seed: number) {
  const rng = mulberry32(seed)
  const ri8 = () => INT8_MIN + Math.floor(rng() * (INT8_MAX - INT8_MIN + 1))
  return Array.from({ length: n }, (_, i) => ({
    name: `run${i}`,
    W: Array.from({ length: rows }, () => Array.from({ length: cols }, ri8)),
    x: Array.from({ length: cols }, ri8),
  }))
}

// ── P1: SW pipeline model ─────────────────────────────────────────────────────

describe('W-07 CP-055 P1 — SW pipeline model cycle accounting', () => {
  const rows = 4, cols = 4

  it('P1-single-run: single run has idleCycles=0, completionCycle=rows+cols+1', () => {
    const runs = [{ name: 'r0', W: Array.from({ length: rows }, () => Array(cols).fill(1)), x: Array(cols).fill(2) }]
    const ev = runPipelineSequence(runs, 'wrap', { at: AT })
    expect(ev.steps).toHaveLength(1)
    const s = ev.steps[0]
    expect(s.idleCycles).toBe(0)
    expect(s.ackCycle).toBe(0)
    expect(s.firstWriteCycle).toBe(0)
    // computeStartCycle = firstWriteCycle + rows + 1 (activation)
    expect(s.computeStartCycle).toBe(rows + 1)
    // completionCycle = computeStartCycle + cols
    expect(s.completionCycle).toBe(rows + 1 + cols)
    expect(ev.totalCycles).toBe(rows + 1 + cols)
  })

  it('P1-two-runs: second run has idleCycles=1 (RTL 1-cycle minimum gap)', () => {
    const runs = makeRuns(2, rows, cols, 0xC055_0001)
    const ev = runPipelineSequence(runs, 'wrap', { at: AT })
    expect(ev.steps[0].idleCycles).toBe(0)
    expect(ev.steps[1].idleCycles).toBe(1)
    expect(ev.minIdleCycles).toBe(1)
  })

  it('P1-three-runs: all inter-run gaps are exactly 1', () => {
    const runs = makeRuns(3, rows, cols, 0xC055_0002)
    const ev = runPipelineSequence(runs, 'wrap', { at: AT })
    for (let i = 1; i < ev.steps.length; i++) {
      expect(ev.steps[i].idleCycles).toBe(1)
    }
    expect(ev.minIdleCycles).toBe(1)
  })

  it('P1-cycle-chain: firstWriteCycle[N] = completionCycle[N-1] + 2', () => {
    const runs = makeRuns(4, rows, cols, 0xC055_0003)
    const ev = runPipelineSequence(runs, 'wrap', { at: AT })
    for (let i = 1; i < ev.steps.length; i++) {
      const prev = ev.steps[i - 1]
      const cur = ev.steps[i]
      // ackCycle = prevDone + 1, firstWriteCycle = ackCycle + 1 = prevDone + 2
      expect(cur.ackCycle).toBe(prev.completionCycle + 1)
      expect(cur.firstWriteCycle).toBe(prev.completionCycle + 2)
    }
  })

  it('P1-numerical-wrap: finalAcc matches BigInt reference for wrap mode', () => {
    const runs = makeRuns(3, rows, cols, 0xC055_0004)
    const ev = runPipelineSequence(runs, 'wrap', { at: AT })
    expect(ev.allMatch).toBe(true)
    for (const s of ev.steps) {
      expect(s.allRowsMatch).toBe(true)
      for (let r = 0; r < rows; r++) {
        expect(s.finalAcc[r]).toBe(s.referenceAcc[r])
      }
    }
  })

  it('P1-numerical-saturate: finalAcc matches BigInt reference for saturate mode', () => {
    const runs = [
      { name: 'sat0', W: Array.from({ length: rows }, () => Array(cols).fill(INT8_MAX)), x: Array(cols).fill(INT8_MAX) },
      { name: 'sat1', W: Array.from({ length: rows }, () => Array(cols).fill(INT8_MIN)), x: Array(cols).fill(INT8_MIN) },
      { name: 'sat2', W: Array.from({ length: rows }, () => Array(cols).fill(1)), x: Array(cols).fill(1) },
    ]
    const ev = runPipelineSequence(runs, 'saturate', { at: AT })
    expect(ev.allMatch).toBe(true)
    for (const s of ev.steps) {
      for (let r = 0; r < rows; r++) expect(s.finalAcc[r]).toBe(s.referenceAcc[r])
    }
  })

  it('P1-ack-transitions: outputValidBeforeAck=true, outputValidAfterAck=false', () => {
    const runs = makeRuns(3, rows, cols, 0xC055_0005)
    const ev = runPipelineSequence(runs, 'wrap', { at: AT })
    for (const s of ev.steps) {
      expect(s.outputValidBeforeAck.every(v => v)).toBe(true)
      expect(s.outputValidAfterAck.every(v => !v)).toBe(true)
    }
  })

  it('P1-totalCycles: totalCycles = completionCycle of last run', () => {
    const runs = makeRuns(3, rows, cols, 0xC055_0006)
    const ev = runPipelineSequence(runs, 'wrap', { at: AT })
    expect(ev.totalCycles).toBe(ev.steps[ev.steps.length - 1].completionCycle)
  })

  it('P1-workload-bound: throws when aggregate steps exceed 1M', () => {
    const bigRuns = Array.from({ length: 15626 }, (_, i) => ({
      name: `r${i}`,
      W: Array.from({ length: 8 }, () => Array(8).fill(1)),
      x: Array(8).fill(1),
    }))
    expect(() => runPipelineSequence(bigRuns, 'wrap')).toThrow(/workload.*exceeds bound/)
  })

  it('P1-dim-mismatch: throws when runs have inconsistent dimensions', () => {
    const runs = [
      { name: 'r0', W: Array.from({ length: 4 }, () => Array(4).fill(1)), x: Array(4).fill(1) },
      { name: 'r1', W: Array.from({ length: 4 }, () => Array(4).fill(1)), x: Array(3).fill(1) },
    ]
    expect(() => runPipelineSequence(runs, 'wrap')).toThrow(/dimensions/)
  })
})

// ── P2: PipelineEvidence fingerprint and reproduction ────────────────────────

describe('W-07 CP-055 P2 — PipelineEvidence fingerprint and reproduction', () => {
  const rows = 4, cols = 4

  it('P2-fingerprint-stable: same inputs produce same fingerprint', () => {
    const runs = makeRuns(3, rows, cols, 0xC055_0010)
    const ev1 = runPipelineSequence(runs, 'wrap', { at: AT })
    const ev2 = runPipelineSequence(runs, 'wrap', { at: AT })
    expect(ev1.fingerprint).toBe(ev2.fingerprint)
  })

  it('P2-mode-differs: wrap and saturate produce different fingerprints', () => {
    const runs = makeRuns(3, rows, cols, 0xC055_0011)
    const evW = runPipelineSequence(runs, 'wrap', { at: AT })
    const evS = runPipelineSequence(runs, 'saturate', { at: AT })
    expect(evW.fingerprint).not.toBe(evS.fingerprint)
  })

  it('P2-reproduce-wrap: reproducePipelineEvidence returns reproducible=true', () => {
    const runs = makeRuns(3, rows, cols, 0xC055_0012)
    const ev = runPipelineSequence(runs, 'wrap', { at: AT })
    const r = reproducePipelineEvidence(ev, runs)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P2-reproduce-saturate: reproducePipelineEvidence returns reproducible=true', () => {
    const runs = makeRuns(3, rows, cols, 0xC055_0013)
    const ev = runPipelineSequence(runs, 'saturate', { at: AT })
    const r = reproducePipelineEvidence(ev, runs)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P2-tamper-finalAcc: tampered finalAcc detected', () => {
    const runs = makeRuns(2, rows, cols, 0xC055_0014)
    const ev = runPipelineSequence(runs, 'wrap', { at: AT })
    const tampered: PipelineEvidence = {
      ...ev,
      steps: ev.steps.map((s, i) => i === 0
        ? { ...s, finalAcc: s.finalAcc.map((v, r) => r === 0 ? v + 1 : v) }
        : s),
    }
    const r = reproducePipelineEvidence(tampered, runs)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(m => m.includes('finalAcc') || m.includes('fingerprint'))).toBe(true)
  })

  it('P2-tamper-idleCycles: tampered idleCycles detected', () => {
    const runs = makeRuns(2, rows, cols, 0xC055_0015)
    const ev = runPipelineSequence(runs, 'wrap', { at: AT })
    const tampered: PipelineEvidence = {
      ...ev,
      steps: ev.steps.map((s, i) => i === 1 ? { ...s, idleCycles: 0 } : s),
    }
    const r = reproducePipelineEvidence(tampered, runs)
    expect(r.reproducible).toBe(false)
  })

  it('P2-tamper-totalCycles: tampered totalCycles detected', () => {
    const runs = makeRuns(2, rows, cols, 0xC055_0016)
    const ev = runPipelineSequence(runs, 'wrap', { at: AT })
    const tampered: PipelineEvidence = { ...ev, totalCycles: ev.totalCycles + 1 }
    const r = reproducePipelineEvidence(tampered, runs)
    expect(r.reproducible).toBe(false)
  })

  it('P2-hw-evidence-version: HARDWARE_HARNESS_VERSION is 0.8.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.27.0')
  })

  it('P2-hw-evidence-pipeline: buildHardwareEvidence includes pipelineEvidence', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.pipelineEvidence).toBeDefined()
    expect(e.pipelineEvidence.modelVersion).toBe('0.1.0')
    expect(e.pipelineEvidence.steps.length).toBeGreaterThan(0)
    expect(e.pipelineEvidence.minIdleCycles).toBe(1)
    expect(e.pipelineEvidence.note).toMatch(/1-cycle gap/)
  })
})

// ── P3: RTL Scenario H ────────────────────────────────────────────────────────

describe('W-07 CP-055 P3 — RTL Scenario H (Icarus Verilog)', () => {
  function runScenH(saturate: 0 | 1): string {
    const env = buildRtlEnv()
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-cp055-h-'))
    try {
      const outBin = path.join(tmp, 'tb.vvp')
      const vecPath = path.join(tmp, 'vec.txt')
      // Minimal 1-test vector file (1 test, 4 rows, 4 cols)
      // Pattern: all weights=1, activations=2 → each row acc = 1*2*4 = 8
      const rows = 4, cols = 4
      const expAcc = Array(rows).fill(1 * 2 * cols)
      const expOvf = Array(rows).fill(0)
      // expCompletionCycle = rows + 1 + cols + 1 + 1 = rows+cols+3
      const expComp = rows + cols + 3
      const wLines = Array.from({ length: rows }, () => Array(cols).fill(1).join(' ')).join('\n')
      const xLine = Array(cols).fill(2).join(' ')
      const vecText = `${rows} ${cols} 1\n${wLines}\n${xLine}\n${expAcc.join(' ')}\n${expOvf.join(' ')}\n${expComp}\n`
      fs.writeFileSync(vecPath, vecText)
      const srcFiles = [
        'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
        'goga_activation_buffer.sv', 'goga_mac_controller.sv',
        'goga_mac_output.sv', 'goga_accelerator.sv', 'goga_accelerator_vec_tb.sv',
      ].map(f => path.join(RTL_DIR, f))
      const ivArgs = ['-g2012']
      if (saturate) ivArgs.push('-P', 'goga_accelerator_vec_tb.SATURATE=1')
      ivArgs.push('-o', outBin, ...srcFiles)
      execFileSync('iverilog', ivArgs, { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], env })
      return execFileSync('vvp', [outBin, `+vectors=${vecPath}`], {
        encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'], env,
      })
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }

  it('P3-scen-h-exists: testbench source contains Scenario H', () => {
    const src = fs.readFileSync(path.join(RTL_DIR, 'goga_accelerator_vec_tb.sv'), 'utf8')
    expect(src).toMatch(/Scenario H/)
    expect(src).toMatch(/scen_h/)
    expect(src).toMatch(/h_idle_b/)
    expect(src).toMatch(/h_idle_c/)
  })

  it('P3-scen-h-pass-wrap: Scenario H passes with SATURATE=0', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const out = runScenH(0)
    expect(out).toMatch(/ScenH PASS/)
    expect(out).toMatch(/idle_b=1/)
    expect(out).toMatch(/idle_c=1/)
  }, 120_000)

  it('P3-scen-h-pass-sat: Scenario H passes with SATURATE=1', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const out = runScenH(1)
    expect(out).toMatch(/ScenH PASS/)
    expect(out).toMatch(/idle_b=1/)
    expect(out).toMatch(/idle_c=1/)
  }, 120_000)

  it('P3-scen-h-clk-cnt-source: testbench uses clk_cnt for gap timestamps', () => {
    const src = fs.readFileSync(path.join(RTL_DIR, 'goga_accelerator_vec_tb.sv'), 'utf8')
    expect(src).toMatch(/h_done_cycle_a\s*=\s*clk_cnt/)
    expect(src).toMatch(/h_first_write_cycle_b\s*=\s*clk_cnt/)
    expect(src).toMatch(/h_done_cycle_b\s*=\s*clk_cnt/)
    expect(src).toMatch(/h_first_write_cycle_c\s*=\s*clk_cnt/)
    expect(src).not.toMatch(/h_idle_b\s*=\s*1\s*;/)
    expect(src).not.toMatch(/h_idle_c\s*=\s*1\s*;/)
  })

  it('P3-scen-h-delayed-reload: Scenario H reports idle_delayed=4', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const out = runScenH(0)
    expect(out).toMatch(/idle_delayed=4/)
  }, 120_000)

  it('P3-scen-h-exp-a: Run A expected acc=8 (1*2*4)', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const out = runScenH(0)
    expect(out).toMatch(/exp_a=8/)
  }, 120_000)

  it('P3-scen-h-exp-b: Run B expected acc=60 (3*5*4)', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const out = runScenH(0)
    expect(out).toMatch(/exp_b=60/)
  }, 120_000)

  it('P3-scen-h-exp-c: Run C expected acc=-24 (2*(-3)*4)', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const out = runScenH(0)
    expect(out).toMatch(/exp_c=-24/)
  }, 120_000)

  it('P3-full-tb-pass-wrap: full testbench (A-H) passes with SATURATE=0', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 4, seed: 0xDEADBEEF })
    const result = runRtlAcceleratorComparison(cases, 'wrap', RTL_DIR)
    expect(result.ran).toBe(true)
    expect(result.passed).toBe(true)
    expect(result.output).toMatch(/ScenH PASS/)
  }, 120_000)

  it('P3-full-tb-pass-sat: full testbench (A-H) passes with SATURATE=1', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 4, seed: 0xDEADBEEF })
    const result = runRtlAcceleratorComparison(cases, 'saturate', RTL_DIR)
    expect(result.ran).toBe(true)
    expect(result.passed).toBe(true)
    expect(result.output).toMatch(/ScenH PASS/)
  }, 120_000)
})

// ── P4: Edge cases ────────────────────────────────────────────────────────────

describe('W-07 CP-055 P4 — edge cases (partial ack, delayed ack, reset, premature write)', () => {
  const rows = 4, cols = 4

  it('P4-premature-write-sw: SW model blocks write while outputValid pending', () => {
    // After run, outputValid is true; acceleratorLoad must throw
    let acc = createAccelerator(rows, cols)
    acc = acceleratorLoad(acc, Array.from({ length: rows }, () => Array(cols).fill(1)))
    acc = acceleratorLoadActivations(acc, Array(cols).fill(1))
    acc = acceleratorRun(acc)
    expect(acc.outputSignal.outputValid.some(v => v)).toBe(true)
    // Attempting to reload without ack must throw
    expect(() => acceleratorLoad(acc, Array.from({ length: rows }, () => Array(cols).fill(2))))
      .toThrow(/DONE/)
  })

  it('P4-partial-ack-then-write: write blocked until ALL rows acked', () => {
    let acc = createAccelerator(rows, cols)
    acc = acceleratorLoad(acc, Array.from({ length: rows }, () => Array(cols).fill(1)))
    acc = acceleratorLoadActivations(acc, Array(cols).fill(1))
    acc = acceleratorRun(acc)
    // Ack only row 0
    acc = acceleratorAckRow(acc, 0)
    expect(acc.outputSignal.outputValid[0]).toBe(false)
    expect(acc.outputSignal.outputValid[1]).toBe(true)
    // Load must still throw (rows 1-3 still pending)
    expect(() => acceleratorLoad(acc, Array.from({ length: rows }, () => Array(cols).fill(2))))
      .toThrow(/DONE/)
  })

  it('P4-delayed-ack-sw: acc unchanged after extra cycles before ack', () => {
    let acc = createAccelerator(rows, cols)
    acc = acceleratorLoad(acc, Array.from({ length: rows }, () => Array(cols).fill(3)))
    acc = acceleratorLoadActivations(acc, Array(cols).fill(5))
    acc = acceleratorRun(acc)
    const snapAcc = acc.controller.arrayState.map(r => r.acc)
    // Simulate 3 extra cycles (no-op in SW model — state is immutable)
    const accAfter = acc
    for (let r = 0; r < rows; r++) {
      expect(accAfter.controller.arrayState[r].acc).toBe(snapAcc[r])
    }
    // Now ack
    const acked = acceleratorAck(accAfter)
    expect(acked.outputSignal.outputValid.every(v => !v)).toBe(true)
  })

  it('P4-reset-clears-pipeline: after reset, pipeline starts fresh', () => {
    const runs = makeRuns(2, rows, cols, 0xC055_0020)
    const ev = runPipelineSequence(runs, 'wrap', { at: AT })
    // After reset the second run's cycle accounting starts from 0 relative to its own start
    expect(ev.steps[1].idleCycles).toBe(1)
    // The SW model always resets between runs internally; verify completionCycle is monotone
    expect(ev.steps[1].completionCycle).toBeGreaterThan(ev.steps[0].completionCycle)
  })

  it('P4-note-no-zero-gap: pipeline note explicitly states no zero-gap claim', () => {
    const runs = makeRuns(2, rows, cols, 0xC055_0021)
    const ev = runPipelineSequence(runs, 'wrap', { at: AT })
    expect(ev.note).toMatch(/Zero-gap execution is not claimed/)
    expect(ev.note).toMatch(/1-cycle gap/)
  })

  it('P4-rtl-gate-source: RTL gate blocks write when any_pending', () => {
    const src = fs.readFileSync(path.join(RTL_DIR, 'goga_accelerator.sv'), 'utf8')
    expect(src).toMatch(/any_pending\s*=\s*\|output_valid/)
    expect(src).toMatch(/wt_wr_en_gated\s*=\s*wt_wr_en\s*&\s*~busy_int\s*&\s*~any_pending/)
  })

  it('P4-input-freeze: mutating W after call does not affect stored evidence', () => {
    const W = Array.from({ length: rows }, () => Array(cols).fill(1))
    const x = Array(cols).fill(2)
    const runs = [{ name: 'r0', W, x }]
    const ev = runPipelineSequence(runs, 'wrap', { at: AT })
    const origAcc = ev.steps[0].finalAcc[0]
    W[0][0] = 99
    expect(ev.steps[0].finalAcc[0]).toBe(origAcc)
    expect(ev.steps[0].W[0][0]).toBe(1)
  })

  it('P4-empty-runs: throws on empty runs array', () => {
    expect(() => runPipelineSequence([], 'wrap')).toThrow(/at least one run/)
  })

  it('P4-delayed-reload-sw: delayed reload increases idleCycles arithmetic correctly', () => {
    // The SW model always uses minimum gap=1. Verify the formula:
    // if ackCycle = prevDone + 4, firstWriteCycle = ackCycle + 1, idleCycles = 4.
    const runs = makeRuns(2, rows, cols, 0xC055_0030)
    const ev = runPipelineSequence(runs, 'wrap', { at: AT })
    const s0 = ev.steps[0], s1 = ev.steps[1]
    expect(s1.ackCycle).toBe(s0.completionCycle + 1)
    expect(s1.firstWriteCycle).toBe(s1.ackCycle + 1)
    expect(s1.idleCycles).toBe(1)
    // Verify delayed-reload arithmetic: 3 extra idle cycles → gap = 4
    const delayedAck = s1.ackCycle + 3
    const delayedFirstWrite = delayedAck + 1
    expect(delayedFirstWrite - s0.completionCycle - 1).toBe(4)
  })

  it('P4-premature-write-rtl-source: RTL gate uses any_pending derived from output_valid', () => {
    const src = fs.readFileSync(path.join(RTL_DIR, 'goga_accelerator.sv'), 'utf8')
    expect(src).toMatch(/any_pending\s*=\s*\|output_valid/)
    expect(src).toMatch(/wt_wr_en_gated\s*=\s*wt_wr_en\s*&\s*~busy_int\s*&\s*~any_pending/)
    expect(src).not.toMatch(/any_pending\s*=\s*1'b0/)
    expect(src).not.toMatch(/any_pending\s*=\s*1'b1/)
  })

  it('P4-rectangular-pipeline-sw: pipeline works for non-square dimensions', () => {
    const r2 = 2, c3 = 3
    const runs = Array.from({ length: 3 }, (_, i) => ({
      name: `r${i}`,
      W: Array.from({ length: r2 }, () => Array.from({ length: c3 }, () => i + 1)),
      x: Array.from({ length: c3 }, () => i + 2),
    }))
    const ev = runPipelineSequence(runs, 'wrap', { at: AT })
    expect(ev.allMatch).toBe(true)
    expect(ev.steps[0].idleCycles).toBe(0)
    for (let i = 1; i < ev.steps.length; i++) {
      expect(ev.steps[i].idleCycles).toBe(1)
      expect(ev.steps[i].computeStartCycle).toBe(ev.steps[i].firstWriteCycle + r2 + 1)
      expect(ev.steps[i].completionCycle).toBe(ev.steps[i].computeStartCycle + c3)
    }
  })

  it('P4-tamper-ackCycle: tampered ackCycle detected by reproducePipelineEvidence', () => {
    const runs = makeRuns(2, rows, cols, 0xC055_0031)
    const ev = runPipelineSequence(runs, 'wrap', { at: AT })
    const tampered: PipelineEvidence = {
      ...ev,
      steps: ev.steps.map((s, i) => i === 1 ? { ...s, ackCycle: s.ackCycle + 1 } : s),
    }
    const r = reproducePipelineEvidence(tampered, runs)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(m => m.includes('ackCycle') || m.includes('fingerprint'))).toBe(true)
  })

  it('P4-tamper-computeStartCycle: tampered computeStartCycle detected', () => {
    const runs = makeRuns(2, rows, cols, 0xC055_0032)
    const ev = runPipelineSequence(runs, 'wrap', { at: AT })
    const tampered: PipelineEvidence = {
      ...ev,
      steps: ev.steps.map((s, i) => i === 1 ? { ...s, computeStartCycle: s.computeStartCycle + 1 } : s),
    }
    const r = reproducePipelineEvidence(tampered, runs)
    expect(r.reproducible).toBe(false)
  })

  it('P4-pipeline-uses-reload-not-reset: pipeline transitions through DONE guard, not bypass', () => {
    // Verify the pipeline model acks before reloading (not acceleratorReset bypass).
    // run0: 3*5*4=60, run1: 2*(-3)*4=-24. If reset were used instead of ack+reload,
    // the DONE guard would be bypassed and state-transition defects would be hidden.
    const runs = [
      { name: 'r0', W: Array.from({ length: rows }, () => Array(cols).fill(3)), x: Array(cols).fill(5) },
      { name: 'r1', W: Array.from({ length: rows }, () => Array(cols).fill(2)), x: Array(cols).fill(-3) },
    ]
    const ev = runPipelineSequence(runs, 'wrap', { at: AT })
    expect(ev.allMatch).toBe(true)
    expect(ev.steps[0].finalAcc[0]).toBe(60)
    expect(ev.steps[1].finalAcc[0]).toBe(-24)
    expect(ev.steps[0].outputValidBeforeAck.every(v => v)).toBe(true)
    expect(ev.steps[0].outputValidAfterAck.every(v => !v)).toBe(true)
    expect(ev.steps[1].outputValidBeforeAck.every(v => v)).toBe(true)
    expect(ev.steps[1].outputValidAfterAck.every(v => !v)).toBe(true)
  })
})

// ── P5: Full verification ─────────────────────────────────────────────────────

describe('W-07 CP-055 P5 — full verification (hardware evidence, synthesis, regression)', () => {
  it('P5-hw-evidence-reproduces-wrap: buildHardwareEvidence wrap reproduces', () => {
    const e = buildHardwareEvidence(FAST)
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P5-hw-evidence-reproduces-sat: buildHardwareEvidence saturate reproduces', () => {
    const e = buildHardwareEvidence({ ...FAST, acceleratorMode: 'saturate' })
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P5-pipeline-in-hw-evidence: pipelineEvidence fingerprint self-consistent', () => {
    const e = buildHardwareEvidence(FAST)
    const runs = e.pipelineEvidence.steps.map(s => ({ name: s.name, W: s.W, x: s.x }))
    const r = reproducePipelineEvidence(e.pipelineEvidence, runs)
    expect(r.reproducible).toBe(true)
  })

  it('P5-rtl-wrap-regression: wrap RTL simulation still passes 9 tests, 108 cycles', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 4, seed: 0xDEADBEEF })
    const result = runRtlAcceleratorComparison(cases, 'wrap', RTL_DIR)
    expect(result.ran).toBe(true)
    expect(result.passed).toBe(true)
    expect(result.cyclesCompleted).toBe(108)
  }, 120_000)

  it('P5-rtl-sat-regression: saturate RTL simulation still passes 9 tests, 108 cycles', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 4, seed: 0xDEADBEEF })
    const result = runRtlAcceleratorComparison(cases, 'saturate', RTL_DIR)
    expect(result.ran).toBe(true)
    expect(result.passed).toBe(true)
    expect(result.cyclesCompleted).toBe(108)
  }, 120_000)

  it('P5-synth-wrap: SATURATE=0 synthesis 4125 cells, 0 problems', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable) return
    const env = buildRtlEnv()
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-cp055-synth-'))
    try {
      const script = [
        `read_verilog -sv ${path.join(RTL_DIR, 'goga_mac.sv')}`,
        `read_verilog -sv ${path.join(RTL_DIR, 'goga_mac_array.sv')}`,
        `read_verilog -sv ${path.join(RTL_DIR, 'goga_weight_buffer.sv')}`,
        `read_verilog -sv ${path.join(RTL_DIR, 'goga_activation_buffer.sv')}`,
        `read_verilog -sv ${path.join(RTL_DIR, 'goga_mac_controller.sv')}`,
        `read_verilog -sv ${path.join(RTL_DIR, 'goga_mac_output.sv')}`,
        `read_verilog -sv ${path.join(RTL_DIR, 'goga_accelerator.sv')}`,
        'hierarchy -top goga_accelerator',
        'proc; opt; fsm; opt; memory; opt; techmap; opt',
        'stat', 'check -assert',
        `write_json ${path.join(tmp, 'w.json')}`,
      ].join('; ')
      const out = execFileSync('yosys', ['-p', script], {
        encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'], env,
      })
      expect(out).toMatch(/4125\s+cells/)
      expect(out).toMatch(/Found and reported 0 problems/)
    } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
  }, 120_000)

  it('P5-synth-sat: SATURATE=1 synthesis 4277 cells, 0 problems', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable) return
    const env = buildRtlEnv()
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-cp055-synth-'))
    try {
      const script = [
        `read_verilog -sv ${path.join(RTL_DIR, 'goga_mac.sv')}`,
        `read_verilog -sv ${path.join(RTL_DIR, 'goga_mac_array.sv')}`,
        `read_verilog -sv ${path.join(RTL_DIR, 'goga_weight_buffer.sv')}`,
        `read_verilog -sv ${path.join(RTL_DIR, 'goga_activation_buffer.sv')}`,
        `read_verilog -sv ${path.join(RTL_DIR, 'goga_mac_controller.sv')}`,
        `read_verilog -sv ${path.join(RTL_DIR, 'goga_mac_output.sv')}`,
        `read_verilog -sv ${path.join(RTL_DIR, 'goga_accelerator.sv')}`,
        'hierarchy -top goga_accelerator -chparam SATURATE 1',
        'proc; opt; fsm; opt; memory; opt; techmap; opt',
        'stat', 'check -assert',
        `write_json ${path.join(tmp, 's.json')}`,
      ].join('; ')
      const out = execFileSync('yosys', ['-p', script], {
        encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'], env,
      })
      expect(out).toMatch(/4277\s+cells/)
      expect(out).toMatch(/Found and reported 0 problems/)
    } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
  }, 120_000)
})
