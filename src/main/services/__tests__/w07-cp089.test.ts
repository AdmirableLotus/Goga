/**
 * W-07 CP-089 — clock-stepped SW-model vs RTL event-trace verification, genuine INT32
 * overflow/saturation, strict evidence validation, packaged reproduction.
 * Toolchain-dependent tests skip without Icarus (SIM) / Icarus+Yosys (SIM_SYNTH).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  CsDbCycleModel, rtlMacStep, bigAccumulate, buildCsDbTracePlan, checkPlanCaptures,
  expectedTraceLines, verifyTraceOutput, countTraceEvents, buildOverflowPlan,
  runOverflowOnCycleModel, verifyOverflowOutput, defaultOverflowTiles, overflowPrinted,
  CSDB_CYCLE_MODEL_VERSION, type CsDbTracePlan,
} from '../maclab/csdbcycle'
import {
  HARDWARE_HARNESS_VERSION, buildHardwareEvidence, reproduceHardwareEvidence, evaluateHardwareAcceptance,
  runCsDbTraceVerification, runCsDbOverflowVerification, computeCsDbTraceFingerprint,
  computeCsDbOverflowFingerprint, notRunTraceResult, notRunOverflowResult, listRtlAssetFiles,
  CSDB_OVERFLOW_RUNS, type HardwareEvidence, type CsDbTraceResult, type CsDbOverflowResult,
} from '../maclab/hardware'
import { manifestRunsFor, HW_REQUIRED_CONFIGS } from '../maclab/hwmanifest'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'

const RTL_DIR = path.join(__dirname, '..', 'maclab', 'rtl')
const tc = probeRtlToolchain()
const SIM = tc.simulatorAvailable
const SIM_SYNTH = tc.simulatorAvailable && tc.synthesisAvailable
const I32_MAX = 2147483647, I32_MIN = -2147483648

const tempDirs: string[] = []
afterAll(() => { for (const d of tempDirs) try { fs.rmSync(d, { recursive: true, force: true }) } catch { /* best effort */ } })
function mutatedRtlDir(file: string, from: string, to: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-cp089-mut-'))
  tempDirs.push(d)
  for (const f of fs.readdirSync(RTL_DIR)) if (fs.statSync(path.join(RTL_DIR, f)).isFile()) fs.copyFileSync(path.join(RTL_DIR, f), path.join(d, f))
  const src = fs.readFileSync(path.join(d, file), 'utf8')
  expect(src.includes(from)).toBe(true)
  fs.writeFileSync(path.join(d, file), src.replace(from, to))
  return d
}

function planFor(rows: number, cols: number, mode: 'wrap' | 'saturate'): CsDbTracePlan {
  return buildCsDbTracePlan(rows, cols, mode, manifestRunsFor({ rows, cols }))
}
function perfectTraceLog(plan: CsDbTracePlan, probes: boolean): string {
  return [...expectedTraceLines(plan, probes), `TRACE_SUMMARY: cycles=${plan.stimulus.length}`,
    `TB_PARAMS: rows=${plan.rows} cols=${plan.cols} saturate=${plan.saturate} probes=${probes ? 1 : 0}`, 'CSDB_TRACE: complete'].join('\n')
}

// ── P1: the register-accurate SW model (toolchain-free) ─────────────────────

describe('CP-089 SW cycle model', () => {
  // CP-090: the model was revised with the RTL fixes (cp090-2).
  it('harness version is 0.38.0 and model version is cp090-2', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.38.0')
    expect(CSDB_CYCLE_MODEL_VERSION).toBe('cp090-2')
  })

  it('rtlMacStep wraps and saturates exactly like goga_mac.sv', () => {
    expect(rtlMacStep(I32_MAX, 1, 1, false)).toEqual({ acc: I32_MIN, ovfNow: true })
    expect(rtlMacStep(I32_MAX, 1, 1, true)).toEqual({ acc: I32_MAX, ovfNow: true })
    expect(rtlMacStep(I32_MIN, -1, 1, true)).toEqual({ acc: I32_MIN, ovfNow: true })
    expect(rtlMacStep(I32_MIN, -1, 1, false)).toEqual({ acc: I32_MAX, ovfNow: true })
    expect(rtlMacStep(100, -128, 127, true)).toEqual({ acc: 100 - 16256, ovfNow: false })
  })

  it('bigAccumulate clamps or wraps step-wise and keeps the flag sticky', () => {
    const s = bigAccumulate({ acc: [BigInt(I32_MAX - 10)], ovf: [false] }, [[127, -128]], [1, 1], true)
    expect(s.acc[0]).toBe(BigInt(I32_MAX - 128)) // clamped at step 1, then -128
    expect(s.ovf[0]).toBe(true)
    const w = bigAccumulate({ acc: [BigInt(I32_MAX - 10)], ovf: [false] }, [[127, -128]], [1, 1], false)
    expect(w.acc[0]).toBe(BigInt.asIntN(32, BigInt(I32_MAX - 10 + 127 - 128)))
  })

  it('rejects invalid dimensions and malformed inputs', () => {
    expect(() => new CsDbCycleModel(1, 4, false)).toThrow()
    expect(() => new CsDbCycleModel(4, 9, false)).toThrow()
    expect(() => new CsDbCycleModel(2.5, 4, false)).toThrow()
    expect(() => buildCsDbTracePlan(4, 4, 'clip' as any, manifestRunsFor({ rows: 4, cols: 4 }))).toThrow(/mode/)
    expect(() => buildCsDbTracePlan(4, 4, 'wrap', manifestRunsFor({ rows: 4, cols: 4 }).slice(0, 2))).toThrow(/3 tiles/)
    const bad = manifestRunsFor({ rows: 4, cols: 4 }).map(t => ({ ...t, W: t.W.map(r => [...r]) }))
    bad[0].W[0][0] = 200
    expect(() => buildCsDbTracePlan(4, 4, 'wrap', bad)).toThrow()
  })

  for (const c of HW_REQUIRED_CONFIGS) {
    // CP-090: the CP-089 hazards are fixed in the RTL — the plan must now exercise NONE.
    it(`${c.rows}x${c.cols}x${c.mode}: plan exercises every segment, no hazards, and agrees with the functional reference`, () => {
      const plan = planFor(c.rows, c.cols, c.mode)
      expect(checkPlanCaptures(plan)).toEqual([])
      expect(plan.captures.length).toBeGreaterThanOrEqual(20)
      const segs = plan.segments.map(s => s.segment)
      for (const s of ['pipelined', 'backpressure-held-start-delayed-ack', 'partial-ack', 'premature-start-and-reset-writes',
        'post-reset-isolation', 'acc-retain-fresh-reload', 'stale-and-partial-reload-rejected', 'retain-decided-at-done-exit'])
        expect(segs).toContain(s)
      expect(plan.hazards).toEqual([])
      expect(plan.modelProtocol.ok).toBe(true)
      const ev = countTraceEvents(plan.trace, plan.stimulus, true)
      expect(ev.bankSwitches).toBeGreaterThan(10)
      expect(ev.overlapCycles).toBeGreaterThan(0)
      expect(ev.acknowledgedRows).toBeGreaterThan(0)
      // deterministic
      expect(expectedTraceLines(planFor(c.rows, c.cols, c.mode), true)).toEqual(expectedTraceLines(plan, true))
    })
  }
})

describe('CP-089 strict trace-output verifier', () => {
  const plan = planFor(4, 4, 'wrap')
  const good = perfectTraceLog(plan, true)

  it('accepts the exact SW-model trace (control)', () => {
    const v = verifyTraceOutput(good, plan, true)
    expect(v.reasons).toEqual([])
    expect(v.ok).toBe(true)
    expect(v.cyclesCompared).toBe(plan.stimulus.length)
    expect(v.measuredEvents).toEqual(v.modelEvents)
  })

  const tamper: Array<[string, (s: string) => string]> = [
    ['one changed accumulator value', s => s.replace(/(TRACE: c=200 [^\n]*acc=)(-?\d+)/, (_, p, v) => `${p}${Number(v) + 1}`)],
    ['one changed FSM probe', s => s.replace(/(TRACE: c=50 [^\n]* sa=)(\d)/, (_, p, v) => `${p}${(Number(v) + 1) % 5}`)],
    ['a dropped cycle', s => s.replace(/TRACE: c=100 [^\n]*\n/, '')],
    ['a duplicated cycle', s => s.replace(/(TRACE: c=100 [^\n]*\n)/, '$1$1')],
    ['two swapped cycles', s => { const l = s.split('\n'); [l[10], l[11]] = [l[11], l[10]]; return l.join('\n') }],
    ['a malformed TRACE line', s => s + '\nTRACE: c=x'],
    ['a PASS verdict', s => s + '\nPASS: all cycles'],
    ['a duplicated completion marker', s => s + '\nCSDB_TRACE: complete'],
    ['a malformed duplicate TB_PARAMS', s => s + '\nTB_PARAMS: rows=4'],
    ['wrong TB_PARAMS saturate', s => s.replace('saturate=0 probes=1', 'saturate=1 probes=1')],
    ['ports-only lines for a probed run', s => s.replace(/ sa=\d sb=\d wa=\d wb=\d xa=\d xb=\d ds=\d/g, '')],
    ['an ERROR line', s => s + '\nTRACE_ERROR: stimulus read failed'],
  ]
  for (const [name, f] of tamper) {
    it(`rejects ${name}`, () => {
      const t = f(good)
      expect(t).not.toBe(good)
      expect(verifyTraceOutput(t, plan, true).ok).toBe(false)
    })
  }
})

describe('CP-089 genuine overflow plan', () => {
  it('needs an even run count of at least 8 and only prints first/last/changed runs', () => {
    expect(() => buildOverflowPlan('wrap', 7)).toThrow()
    expect(() => buildOverflowPlan('wrap', 9)).toThrow()
    expect(overflowPrinted(0, 100, false)).toBe(true)
    expect(overflowPrinted(50, 100, false)).toBe(false)
    expect(overflowPrinted(50, 100, true)).toBe(true)
    expect(overflowPrinted(99, 100, false)).toBe(true)
  })

  for (const mode of ['wrap', 'saturate'] as const) {
    it(`${mode}: the full plan genuinely crosses INT32 and the SW cycle model reproduces it`, () => {
      const plan = buildOverflowPlan(mode, CSDB_OVERFLOW_RUNS)
      const crossed = plan.firstOverflowRun.filter(f => f.run >= 0)
      expect(crossed.length).toBeGreaterThanOrEqual(4)
      for (const f of crossed) expect(f.run).toBeGreaterThan(60000) // genuinely retained, not a one-tile event
      const m = runOverflowOnCycleModel(plan)
      expect(m.printed).toEqual(plan.printed)
      expect(m.states).toEqual(plan.states)
      expect(m.loads).toEqual(plan.loads)
      const finals = [...plan.final.bank0.acc, ...plan.final.bank1.acc]
      if (mode === 'saturate') { expect(finals).toContain(I32_MAX); expect(finals).toContain(I32_MIN) }
      else { expect(finals).not.toContain(I32_MAX); expect(finals).not.toContain(I32_MIN) }
    }, 120_000)
  }

  it('the verifier rejects a forged overflow log', () => {
    const plan = buildOverflowPlan('saturate', 8, defaultOverflowTiles())
    expect(verifyOverflowOutput('PASS: overflow\nCSDB_OVERFLOW: complete', plan).ok).toBe(false)
    expect(verifyOverflowOutput('', plan).ok).toBe(false)
  })
})

// ── P2: real RTL / GL execution ─────────────────────────────────────────────

describe('CP-089 SW model vs RTL — every field of every cycle', () => {
  it.skipIf(!SIM)('all six manifest configurations match cycle-exactly with internal probes', () => {
    const res = runCsDbTraceVerification('rtl')
    expect(res.aggregate.status).toBe('PASSED')
    expect(res.allPassed).toBe(true)
    expect(res.runs).toHaveLength(6)
    for (const r of res.runs) {
      expect(r.passed).toBe(true)
      expect(r.mismatchedCycles).toBe(0)
      expect(r.cyclesCompared).toBe(r.cyclesSimulated)
      expect(r.measuredEvents).toEqual(r.modelEvents)
      expect(r.rtlTraceDigest).toBe(r.expectedTraceDigest)
      expect(r.tbParams).toMatch(/probes=1$/)
      expect(r.hazards).toEqual([])                 // CP-090: fixed
      expect(r.protocol?.ok).toBe(true)
    }
    expect(computeCsDbTraceFingerprint(runCsDbTraceVerification('rtl'))).toBe(computeCsDbTraceFingerprint(res))
  }, 300_000)

  // CP-090: the window is now closed in the RTL; re-opening it must be detected.
  it.skipIf(!SIM)('MUTATION: re-opening the switch-before-output_valid window changes the trace and is detected', () => {
    const dir = mutatedRtlDir('goga_double_buffer_accelerator.sv',
      'assign switch_ok = !active_busy_int && !active_done_int && !active_any_pending;',
      'assign switch_ok = !active_busy_int && !active_any_pending;')
    const res = runCsDbTraceVerification('rtl', [{ rows: 4, cols: 4, mode: 'wrap' }], dir)
    expect(res.runs[0].ran).toBe(true)
    expect(res.runs[0].passed).toBe(false)
    expect(res.runs[0].mismatchedCycles).toBeGreaterThan(0)
  }, 120_000)

  it.skipIf(!SIM)('rejects out-of-range dimensions without running them', () => {
    const res = runCsDbTraceVerification('rtl', [{ rows: 1, cols: 4, mode: 'wrap' }, { rows: 9, cols: 2, mode: 'wrap' }])
    expect(res.runs).toHaveLength(0)
    expect(res.rejectedDims).toHaveLength(2)
    expect(res.allPassed).toBe(false)
  })

  it.skipIf(!SIM_SYNTH)('gate-level: the synthesized netlist reproduces the port-level trace (4x4 wrap, 3x2 saturate)', () => {
    const res = runCsDbTraceVerification('gl', [{ rows: 4, cols: 4, mode: 'wrap' }, { rows: 3, cols: 2, mode: 'saturate' }])
    for (const r of res.runs) {
      expect(r.passed).toBe(true)
      expect(r.mismatchedCycles).toBe(0)
      expect(r.tbParams).toMatch(/probes=0$/)
      expect(r.gl.compiledNetlistHash).toMatch(/^[0-9a-f]{64}$/)
    }
  }, 300_000)
})

describe('CP-089 genuine INT32 overflow on the RTL', () => {
  let res: CsDbOverflowResult
  beforeAll(() => { if (SIM) res = runCsDbOverflowVerification('rtl') }, 300_000)

  it.skipIf(!SIM)('wrap and saturate both pass with genuine overflow', () => {
    expect(res.status).toBe('PASSED')
    for (const r of res.runs) {
      expect(r.passed).toBe(true)
      expect(r.runs).toBe(CSDB_OVERFLOW_RUNS)
      expect(r.genuineOverflowRows).toBeGreaterThanOrEqual(4)
      expect(r.overflowSemanticsVerified).toBe(true)
      expect(r.swModelAgrees).toBe(true)
      expect(r.clockEdges).toBe(r.freeCyc)
      expect(r.measured.some(c => c.ovf !== 0)).toBe(true)
    }
    const sat = res.runs.find(r => r.mode === 'saturate')!
    // CP-090: the driver now ends with post-reset runs; take the main phase's last two runs.
    const finals = sat.measured.filter(c => c.run >= sat.runs - 2 && c.run < sat.runs).flatMap(c => c.acc)
    expect(finals).toContain(I32_MAX)
    expect(finals).toContain(I32_MIN)
  })

  it.skipIf(!SIM)('MUTATION: a MAC that ignores SATURATE is detected', () => {
    const dir = mutatedRtlDir('goga_mac.sv', 'acc <= SATURATE ? sat_val : sum;', 'acc <= sum;')
    const m = runCsDbOverflowVerification('rtl', ['saturate'], dir)
    expect(m.runs[0].ran).toBe(true)
    expect(m.runs[0].passed).toBe(false)
  }, 300_000)

  it.skipIf(!SIM)('tampered overflow records are rejected by acceptance', () => {
    const t = structuredClone(res)
    t.runs[1].measured[t.runs[1].measured.length - 1].acc[0] = 0
    const fp = computeCsDbOverflowFingerprint(t)
    expect(fp).not.toBe(computeCsDbOverflowFingerprint(res))
    const a = evaluateHardwareAcceptance({ multiDimRtlEvidence: { runs: [], rejectedDims: [] } as any,
      csDbMultiDimRtlEvidence: { runs: [], rejectedDims: [] } as any, csDbGlMultiDimEvidence: { runs: [], rejectedDims: [] } as any,
      csDbGlSynthEvidence: { runs: [], rejectedDims: [] } as any, overflowRtlEvidence: t })
    expect(a.sections.overflowRtl.status).not.toBe('PASSED')
    const ok = evaluateHardwareAcceptance({ multiDimRtlEvidence: { runs: [], rejectedDims: [] } as any,
      csDbMultiDimRtlEvidence: { runs: [], rejectedDims: [] } as any, csDbGlMultiDimEvidence: { runs: [], rejectedDims: [] } as any,
      csDbGlSynthEvidence: { runs: [], rejectedDims: [] } as any, overflowRtlEvidence: res })
    expect(ok.sections.overflowRtl.status).toBe('PASSED')
  })
})

// ── P3: full evidence, acceptance, reproduction ─────────────────────────────

describe('CP-089 hardware evidence acceptance and reproduction', () => {
  let e: HardwareEvidence
  beforeAll(() => { if (SIM_SYNTH) e = buildHardwareEvidence({ runSimulation: true, vectors: { randomCount: 20 }, at: '2026-12-24T00:00:00.000Z' }) }, 600_000)

  it('without simulation, trace and overflow are recorded as not run and nothing is accepted', () => {
    const n = buildHardwareEvidence({ runSimulation: false, vectors: { randomCount: 20 } })
    expect(n.csDbTraceRtlEvidence.anyRan).toBe(false)
    expect(n.overflowRtlEvidence.anyRan).toBe(false)
    expect(n.overflowGlEvidence.note).toMatch(/not requested/)
    expect(n.hardwareAcceptance.accepted).toBe(false)
    expect(n.hardwareAcceptance.fpgaReadiness.ready).toBe(false)
    expect(computeCsDbTraceFingerprint(notRunTraceResult('rtl'))).toBe(computeCsDbTraceFingerprint(n.csDbTraceRtlEvidence))
    expect(notRunOverflowResult('rtl').allPassed).toBe(false)
  }, 300_000)

  // CP-090: the CP-089 design findings are fixed; FPGA stays blocked because no FPGA evidence exists.
  it.skipIf(!SIM_SYNTH)('full evidence is accepted, the GL trace is bound to the GL netlist, and FPGA stays blocked', () => {
    const a = e.hardwareAcceptance
    expect(a.blockers).toEqual([])
    expect(a.accepted).toBe(true)
    for (const s of Object.values(a.sections)) expect(s.status).toBe('PASSED')
    expect(a.traceNetlistBinding.every(b => b.bound)).toBe(true)
    expect(a.extended.overflowGl.status).not.toBe('PASSED') // opt-in, not run by default
    expect(a.designFindings).toEqual([])
    expect(a.fpgaReadiness.ready).toBe(false)
    expect(a.fpgaReadiness.reasons.join(' ')).toMatch(/FPGA-target synthesis/)
    expect(a.fpgaReadiness.reasons.join(' ')).not.toMatch(/SWITCH-BEFORE-OUTPUT-VALID|STALE-READY/)
  })

  it.skipIf(!SIM_SYNTH)('genuine evidence reproduces', () => {
    const r = reproduceHardwareEvidence(e)
    expect(r.reasons).toEqual([])
    expect(r.reproducible).toBe(true)
  }, 600_000)

  const tamper: Array<[string, (t: HardwareEvidence) => void]> = [
    ['a trace record claiming a pass it did not earn', t => { t.csDbTraceRtlEvidence.runs[0].simLog = t.csDbTraceRtlEvidence.runs[0].simLog.replace(/acc=(-?\d+)/, (_, v) => `acc=${Number(v) + 1}`) }],
    ['altered trace event counts', t => { const r = t.csDbTraceRtlEvidence.runs[2]; r.measuredEvents!.bankSwitches++; r.modelEvents.bankSwitches++ }],
    ['an injected hazard', t => { t.csDbTraceRtlEvidence.runs[0].hazards = ['pipelined: STALE-READY — injected'] }],
    ['a GL trace run relabelled as RTL', t => { (t.csDbTraceGlEvidence as CsDbTraceResult).level = 'rtl' }],
    ['an overflow record with a forged first-overflow run', t => { t.overflowRtlEvidence.runs[0].firstOverflowRun[0].run = 1 }],
  ]
  for (const [name, f] of tamper) {
    it.skipIf(!SIM_SYNTH)(`rejects ${name}`, () => {
      const t = structuredClone(e)
      f(t)
      const a = evaluateHardwareAcceptance(t)
      expect(a.accepted).toBe(false)
      expect(a.blockers.length).toBeGreaterThan(0)
    })
  }

  it('the RTL asset list contains every source reproduction needs', () => {
    const files = listRtlAssetFiles(RTL_DIR)
    for (const f of ['csdb_trace_tb.sv', 'csdb_overflow_tb.sv', 'goga_double_buffer_accelerator.sv', 'double_buffer_vec_tb.sv', 'double_buffer_gl_tb.sv', 'goga_mac.sv'])
      expect(files).toContain(f)
  })
})

describe('CP-089 error tokens with a prefix are detected', () => {
  it('TRACE_ERROR / OVF_ERROR / VEC_MISMATCH lines are rejected (\\b treats "_" as a word char)', () => {
    const plan = planFor(2, 3, 'saturate')
    expect(verifyTraceOutput(perfectTraceLog(plan, false), plan, false).ok).toBe(true)
    expect(verifyTraceOutput(perfectTraceLog(plan, false) + '\nTRACE_ERROR: x', plan, false).ok).toBe(false)
    const op = buildOverflowPlan('wrap', 8)
    expect(verifyOverflowOutput('OVF_ERROR: x', op).reasons.join(' ')).toMatch(/FAIL\/MISMATCH\/ERROR/)
  })
})
