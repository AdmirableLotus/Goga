/**
 * W-07 CP-090 — safe bank switching, fresh-buffer validation, valid-row acknowledgement,
 * reload-independent retention, independent protocol assertions and evidence integrity.
 *
 * Complements w07-cp090-regression.test.ts (written against 85a7b02 before the fix). This file
 * shows that each CP-090 correction is load-bearing: reverting it in a copy of the RTL is
 * detected, re-enabling it as a fault in the SW model is rejected by the independent protocol
 * checker, and evidence that claims what it did not measure is not accepted.
 * Toolchain-dependent tests skip without Icarus (SIM) / Icarus+Yosys (SIM_SYNTH).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  buildCsDbTracePlan, replayCsDbStimulus, checkCsDbProtocol, requiredCoverageFor, protocolCoverageGaps,
  buildOverflowPlan, runOverflowOnCycleModel, CSDB_CYCLE_MODEL_VERSION, PROTOCOL_REQUIRED_COVERAGE,
  type CsDbTracePlan, type CsDbModelFaults,
} from '../maclab/csdbcycle'
import {
  HARDWARE_HARNESS_VERSION, runCsDbTraceVerification, evaluateHardwareAcceptance, aggregateTraceStress,
  CSDB_TRACE_STRESS_CONFIGS, FPGA_EVIDENCE_NOT_PRESENT, runRtlCsDbGlSynth, decodePreservedNetlist,
  notRunMultiDimResult, notRunGlMultiDimResult, type CsDbTraceResult, type CsDbGlSynthResult,
} from '../maclab/hardware'
import { crossCheckSynthEvidence, encodePreservedNetlist, analyzeNetlist } from '../maclab/synthevidence'
import { manifestRunsFor, HW_REQUIRED_CONFIGS } from '../maclab/hwmanifest'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'

const RTL_DIR = path.join(__dirname, '..', 'maclab', 'rtl')
const tc = probeRtlToolchain()
const SIM = tc.simulatorAvailable
const SIM_SYNTH = tc.simulatorAvailable && tc.synthesisAvailable

const tempDirs: string[] = []
afterAll(() => { for (const d of tempDirs) try { fs.rmSync(d, { recursive: true, force: true }) } catch { /* best effort */ } })
function mutatedRtlDir(file: string, from: string, to: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-cp090-mut-'))
  tempDirs.push(d)
  for (const f of fs.readdirSync(RTL_DIR)) if (fs.statSync(path.join(RTL_DIR, f)).isFile()) fs.copyFileSync(path.join(RTL_DIR, f), path.join(d, f))
  const src = fs.readFileSync(path.join(d, file), 'utf8')
  expect(src.split(from).length - 1, `mutation anchor must occur exactly once in ${file}`).toBe(1)
  fs.writeFileSync(path.join(d, file), src.replace(from, to))
  return d
}
const planFor = (rows: number, cols: number, mode: 'wrap' | 'saturate'): CsDbTracePlan =>
  buildCsDbTracePlan(rows, cols, mode, manifestRunsFor({ rows, cols }))
const noEvidence = () => ({
  multiDimRtlEvidence: notRunMultiDimResult(), csDbMultiDimRtlEvidence: notRunMultiDimResult(),
  csDbGlMultiDimEvidence: notRunGlMultiDimResult(), csDbGlSynthEvidence: { runs: [], rejectedDims: [] } as any,
})

describe('CP-090 versions', () => {
  it('harness 0.39.0, cycle model cp091-1', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.40.0')
    expect(CSDB_CYCLE_MODEL_VERSION).toBe('cp091-1')
  })
})

// ── Independent protocol checker (toolchain-free) ───────────────────────────

describe('CP-090 independent protocol checker on the SW model', () => {
  for (const c of [...HW_REQUIRED_CONFIGS, ...CSDB_TRACE_STRESS_CONFIGS]) {
    const key = `${c.rows}x${c.cols}x${c.mode}`
    it(`${key}: the model trace satisfies the contract and reaches the required coverage, with no hazards`, () => {
      const p = planFor(c.rows, c.cols, c.mode)
      expect(p.hazards).toEqual([])
      expect(p.modelProtocol.violations).toEqual([])
      expect(p.modelProtocol.ok).toBe(true)
      expect(protocolCoverageGaps(p.modelProtocol.counts, p.requiredCoverage.filter(k => !PROTOCOL_REQUIRED_COVERAGE.includes(k)))).toEqual([])
      expect(p.modelProtocol.counts.retainLowWhileRetained).toBeGreaterThan(0)
    })
  }

  // CP-091: corrected — the window is reachable when COLS >= ROWS+1 (activation written with weight
  // row 0), so the standard 2x3 shape reaches it; 4x4 and 3x2 cannot (proved unreachable formally).
  it('the DONE-before-output_valid window is required only where it is reachable (COLS >= ROWS+1)', () => {
    expect(requiredCoverageFor(4, 4)).not.toContain('startsHeldInDoneWindow')
    expect(requiredCoverageFor(3, 2)).not.toContain('startsHeldInDoneWindow')
    expect(requiredCoverageFor(2, 3)).toContain('startsHeldInDoneWindow')
    expect(requiredCoverageFor(2, 8)).toContain('startsHeldInDoneWindow')
    expect(requiredCoverageFor(3, 6)).toContain('startsHeldInDoneWindow')
    expect(planFor(2, 8, 'wrap').modelProtocol.counts.startsHeldInDoneWindow).toBeGreaterThan(0)
  })

  const faults: Array<[keyof CsDbModelFaults, RegExp]> = [
    ['switchInDone', /P1|switch/],
    ['staleReady', /P2|load_ready|fresh/],
    ['ackAnyRow', /P3|output_valid/],
    ['idleWindowClear', /result|acc=/],
  ]
  for (const [fault, re] of faults) {
    for (const [r, c, m] of [[4, 4, 'wrap'], [2, 8, 'saturate']] as const) {
      it(`a model with the ${fault} defect re-enabled is rejected on the ${r}x${c}x${m} stimulus`, () => {
        const p = planFor(r, c, m)
        const tr = replayCsDbStimulus(r, c, m === 'saturate', p.stimulus, { [fault]: true })
        const v = checkCsDbProtocol({ rows: r, cols: c, saturate: m === 'saturate' }, p.stimulus, tr)
        expect(v.ok).toBe(false)
        expect(v.violations.join(' ')).toMatch(re)
      })
    }
  }

  it('the fixed model replayed open-loop satisfies the checker (control)', () => {
    const p = planFor(4, 4, 'wrap')
    const tr = replayCsDbStimulus(4, 4, false, p.stimulus, {})
    expect(checkCsDbProtocol({ rows: 4, cols: 4, saturate: false }, p.stimulus, tr).ok).toBe(true)
  })

  const tamper: Array<[string, (posts: any[], plan: CsDbTracePlan) => void]> = [
    ['an output_valid bit dropped one cycle after DONE', posts => { const i = posts.findIndex((q, k) => k > 0 && q.ov !== 0 && posts[k - 1].ov === 0); posts[i] = { ...posts[i], ov: posts[i].ov & ~1 } }],
    ['a presented result changed by one', posts => { const i = posts.findIndex(q => q.ov !== 0); posts[i] = { ...posts[i], acc: [posts[i].acc[0] + 1, ...posts[i].acc.slice(1)] } }],
    ['switch_ok raised while DONE', posts => { const i = posts.findIndex(q => q.dn === 1); posts[i] = { ...posts[i], sok: 1 } }],
    ['load_ready raised on an empty bank', posts => { const i = posts.findIndex((q, k) => k > 4 && q.lr === 0 && q.bz === 0); posts[i] = { ...posts[i], lr: 1 } }],
    ['a sticky overflow flag set without overflow', posts => { const i = posts.findIndex(q => q.ov !== 0); posts[i] = { ...posts[i], of: posts[i].of | 1 } }],
  ]
  for (const [name, f] of tamper) {
    it(`rejects a port trace with ${name}`, () => {
      const p = planFor(4, 4, 'wrap')
      const posts = p.trace.map(t => ({ ab: t.ab, lr: t.lr, sok: t.sok, bz: t.bz, dn: t.dn, ov: t.ov, of: t.of, fc: t.fc, acc: [...t.acc] }))
      f(posts, p)
      expect(checkCsDbProtocol({ rows: 4, cols: 4, saturate: false }, p.stimulus, posts).ok).toBe(false)
    })
  }

  it('rejects a trace whose last run is never consumed and a trace not starting in reset', () => {
    const p = planFor(2, 3, 'wrap')
    const posts = p.trace.map(t => ({ ab: t.ab, lr: t.lr, sok: t.sok, bz: t.bz, dn: t.dn, ov: t.ov, of: t.of, fc: t.fc, acc: [...t.acc] }))
    const cut = p.captures[p.captures.length - 1].cycle + 1
    expect(checkCsDbProtocol({ rows: 2, cols: 3, saturate: false }, p.stimulus.slice(0, cut), posts.slice(0, cut)).ok).toBe(false)
    expect(checkCsDbProtocol({ rows: 2, cols: 3, saturate: false }, p.stimulus.slice(5), posts.slice(5)).ok).toBe(false)
  })
})

// ── P5 overflow plan (toolchain-free) ───────────────────────────────────────

describe('CP-090 P5 overflow plan under the fresh-buffer contract', () => {
  for (const mode of ['wrap', 'saturate'] as const) {
    it(`${mode}: one complete reload per computation; sticky, cleared and reset states; positive and negative overflow`, () => {
      const p = buildOverflowPlan(mode, 66200)
      expect(p.loads).toEqual({ starts: 66203, weightRows: 66203 * 4, act: 66203, incompleteStarts: 0 })
      const m = runOverflowOnCycleModel(p)
      expect(m.loads).toEqual(p.loads)
      expect(m.states).toEqual(p.states)
      expect(m.printed).toEqual(p.printed)
      expect(p.states.map(s => s.phase)).toEqual(['held', 'cleared', 'reset'])
      expect(p.states[0].of).toBe(p.final.bank0.ovf)
      expect(p.states[0].of).not.toBe(0)
      expect(p.pending.ovf & p.final.bank1.ovf).toBe(p.final.bank1.ovf)      // sticky through a retained run
      expect(p.states[1]).toEqual({ phase: 'cleared', ab: 1, ov: 0, of: 0, lr: 0, acc: [0, 0, 0, 0] })
      expect(p.states[2]).toEqual({ phase: 'reset', ab: 0, ov: 0, of: 0, lr: 0, acc: [0, 0, 0, 0] })
      expect(p.afterReset.every(c => c.ovf === 0)).toBe(true)
      // row 0 of bank B grows positive, row 2 of bank B negative — both cross INT32
      const crossed = p.firstOverflowRun.filter(f => f.run >= 0).map(f => `${f.bank}:${f.row}`).sort()
      expect(crossed).toEqual(['0:0', '0:1', '1:0', '1:2'])
    }, 120_000)
  }
})

// ── Acceptance rules (toolchain-free) ───────────────────────────────────────

describe('CP-090 acceptance', () => {
  it('FPGA readiness is never granted: no FPGA-target evidence exists', () => {
    const a = evaluateHardwareAcceptance(noEvidence())
    expect(a.fpgaReadiness.ready).toBe(false)
    for (const r of FPGA_EVIDENCE_NOT_PRESENT) expect(a.fpgaReadiness.reasons).toContain(r)
  })

  it('a missing stress section blocks acceptance', () => {
    const a = evaluateHardwareAcceptance(noEvidence())
    expect(a.sections.csDbTraceStressRtl.status).toBe('EMPTY')
    expect(a.blockers.join(' ')).toMatch(/csDbTraceStressRtl/)
  })

  it('string execution flags in the overflow and stress sections are not PASSED', () => {
    const fakeOvf = { level: 'rtl', runs: [{ mode: 'wrap', ran: 'true', passed: 'true', blocker: null, failureKind: null }, { mode: 'saturate', ran: 'true', passed: 'true', blocker: null, failureKind: null }] }
    const fakeStress = { level: 'rtl', runs: CSDB_TRACE_STRESS_CONFIGS.map(c => ({ ...c, level: 'rtl', ran: 'true', passed: 'true', blocker: null, failureKind: null })), rejectedDims: [] }
    const a = evaluateHardwareAcceptance({ ...noEvidence(), overflowRtlEvidence: fakeOvf as any, csDbTraceStressRtlEvidence: fakeStress as any })
    expect(a.sections.overflowRtl.status).not.toBe('PASSED')
    expect(a.sections.csDbTraceStressRtl.status).not.toBe('PASSED')
    expect(aggregateTraceStress(fakeStress as any).inconsistencies.join(' ')).toMatch(/boolean/)
  })
})

// ── Real RTL: each correction is load-bearing ───────────────────────────────

describe.skipIf(!SIM)('CP-090 RTL mutations — reverting any correction is detected', () => {
  const cfg = [{ rows: 4, cols: 4, mode: 'wrap' as const }]
  it('control: the unmodified RTL passes with a clean protocol verdict', () => {
    const r = runCsDbTraceVerification('rtl', cfg).runs[0]
    expect(r.passed, r.blocker ?? '').toBe(true)
    expect(r.protocol?.ok).toBe(true)
  }, 120_000)

  const mutations: Array<[string, string, string, string]> = [
    ['P1 switch during DONE', 'goga_double_buffer_accelerator.sv',
      'assign switch_ok = !active_busy_int && !active_done_int && !active_any_pending;', 'assign switch_ok = !active_busy_int && !active_any_pending;'],
    ['P2 weight freshness never consumed', 'goga_accelerator.sv', '.consume   (start_accept),', ".consume   (1'b0),"],
    ['P2 activation freshness never consumed', 'goga_accelerator.sv', '.consume (start_accept),', ".consume (1'b0),"],
    ['P2 writes accepted in the start-accept cycle', 'goga_accelerator.sv',
      'assign wt_wr_en_gated  = wt_wr_en  & ~busy_int & ~any_pending & ~start_accept;', 'assign wt_wr_en_gated  = wt_wr_en  & ~busy_int & ~any_pending;'],
    ['P3 acknowledgement of non-valid rows', 'goga_mac_output.sv', 'if (ack[i] && output_valid[i]) begin', 'if (ack[i]) begin'],
    ['P2 retention decided over the whole IDLE window', 'goga_accelerator.sv',
      'assign array_clr = idle_out & rst_n & ~acc_retain & ~idle_d;', 'assign array_clr = idle_out & rst_n & ~acc_retain;'],
  ]
  for (const [name, file, from, to] of mutations) {
    it(`MUTATION: ${name}`, () => {
      const dir = mutatedRtlDir(file, from, to)
      const r = runCsDbTraceVerification('rtl', cfg, dir).runs[0]
      expect(r.ran).toBe(true)
      expect(r.passed).toBe(false)
    }, 120_000)
  }

  it('MUTATION (stress shape): P1 switch during DONE is caught by the independent checker on 2x8', () => {
    const dir = mutatedRtlDir('goga_double_buffer_accelerator.sv',
      'assign switch_ok = !active_busy_int && !active_done_int && !active_any_pending;', 'assign switch_ok = !active_busy_int && !active_any_pending;')
    const r = runCsDbTraceVerification('rtl', [{ rows: 2, cols: 8, mode: 'wrap' }], dir).runs[0]
    expect(r.passed).toBe(false)
    expect(r.protocol?.ok).toBe(false)
  }, 120_000)
})

describe.skipIf(!SIM)('CP-090 stress traces (DONE-before-output_valid window)', () => {
  let stress: CsDbTraceResult
  beforeAll(() => { stress = runCsDbTraceVerification('rtl', CSDB_TRACE_STRESS_CONFIGS) }, 300_000)

  it('all three stress shapes pass and observe held starts in the window', () => {
    expect(aggregateTraceStress(stress).status).toBe('PASSED')
    for (const r of stress.runs) {
      expect(r.passed, r.blocker ?? '').toBe(true)
      expect(r.protocol?.counts.startsHeldInDoneWindow).toBeGreaterThan(0)
    }
  })
  it('a stress record whose protocol counts were edited is rejected', () => {
    const t = structuredClone(stress)
    t.runs[0].protocol!.counts.startsHeldInDoneWindow = 0
    expect(aggregateTraceStress(t).status).not.toBe('PASSED')
  })
  it('a stress record whose protocol verdict was forged is rejected', () => {
    const t = structuredClone(stress)
    t.runs[1].protocol!.violations = ['forged']
    expect(aggregateTraceStress(t).status).not.toBe('PASSED')
  })
})

// ── Synthesis evidence derived from the preserved netlist ───────────────────

describe.skipIf(!SIM_SYNTH)('CP-090 synthesis evidence is derived from the preserved log and netlist', () => {
  let synth: CsDbGlSynthResult
  beforeAll(() => { synth = runRtlCsDbGlSynth([...HW_REQUIRED_CONFIGS]) }, 300_000)
  const status = (s: CsDbGlSynthResult) => evaluateHardwareAcceptance({ ...noEvidence(), csDbGlSynthEvidence: s }).sections.csDbGlSynth

  it('control: genuine six-config synthesis evidence PASSES', () => {
    expect(status(synth).status).toBe('PASSED')
  })

  it('the preserved log and netlist agree and match the declared dimensions', () => {
    for (const r of synth.runs) {
      expect(r.passed, r.blocker ?? '').toBe(true)
      const net = decodePreservedNetlist(r.netlist)
      expect(crossCheckSynthEvidence(r.synthLog, net, r.rows, r.cols)).toEqual([])
      expect(crossCheckSynthEvidence(r.synthLog, net, r.rows + 1, r.cols).length).toBeGreaterThan(0)
      expect(r.derivedFromNetlist?.flopBits).toBe(analyzeNetlist(net).flopBits)
    }
  })
  it('a netlist with one flop removed (re-hashed) no longer agrees with the log', () => {
    const t = structuredClone(synth)
    const r = t.runs[0]
    const net = decodePreservedNetlist(r.netlist)
    const cut = net.replace(/\r?\n\s*always @\(posedge clk, negedge rst_n\)\r?\n\s*if \(!rst_n\) done_d1 <= 1'h0;\r?\n\s*else done_d1 <= done_pulse;/, '')
    expect(cut).not.toBe(net)
    r.netlist = encodePreservedNetlist(cut)
    r.rawNetlistHash = require('crypto').createHash('sha256').update(cut).digest('hex')
    r.glNetlistHash = r.rawNetlistHash
    expect(status(t).status).not.toBe('PASSED')
  })
  it('a missing preserved netlist is rejected', () => {
    const t = structuredClone(synth)
    t.runs[1].netlist = ''
    expect(status(t).status).not.toBe('PASSED')
  })
})
