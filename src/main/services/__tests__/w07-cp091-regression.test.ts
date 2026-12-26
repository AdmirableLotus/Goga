/**
 * W-07 CP-091 P5 — independent regression evidence (real toolchain).
 *
 * Written against f1b0bee (CP-090) BEFORE the CP-091 corrections. Static imports use only APIs
 * that exist at f1b0bee; CP-091 APIs are reached through the module namespace so that at f1b0bee
 * their tests fail on assertions instead of breaking the whole file. Every test asserts the
 * CORRECT behaviour and is kept unchanged after the fix. Toolchain tests skip without the tools.
 *
 * Gaps demonstrated at f1b0bee:
 *   Q1  P1  no stimulus writes weights and activations in the same cycle
 *   Q2  P1  the DONE-before-valid window is declared unreachable in the standard 2x3 shape and
 *           never exercised there (it is reachable: 2 rows + activation load in 2 cycles)
 *   Q3  P1  reset while results are pending/retained is never exercised
 *   Q4  P1  stress configurations have no gate-level trace evidence
 *   Q5  P2  the protocol checker does not check accumulators/overflow flags outside a run
 *           (idle, after a retention decision) nor while computing
 *   Q6  P2  malformed, out-of-domain trace and stimulus records are not rejected
 *   Q7  P2  coverage is "count > 0": a single occurrence of each scenario satisfies it
 *   Q8  P3  string dimensions and null records aggregate (or crash the aggregator)
 *   Q9  P3  synthesis evidence has no machine-readable netlist/statistics; port directions,
 *           connectivity and cell types are not derived; dependency hashes are not verified
 *   Q10 P3  failed or inconsistent gate-level overflow evidence does not block acceptance
 *   Q11 P3  quick diagnostic acceptance and full release acceptance are not separated
 *   Q12 P4  no formal verification exists; a formal run must also fail on a defective RTL
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import * as hw from '../maclab/hardware'
import * as cyc from '../maclab/csdbcycle'
import * as proto from '../maclab/csdbprotocol'
import { evaluateHardwareAcceptance, runRtlCsDbGlSynth, notRunMultiDimResult, notRunGlMultiDimResult } from '../maclab/hardware'
import { aggregateHwRuns, HW_REQUIRED_CONFIGS, manifestRunsFor } from '../maclab/hwmanifest'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'

const RTL_DIR = path.join(__dirname, '..', 'maclab', 'rtl')
const tc = probeRtlToolchain()
const SIM = tc.simulatorAvailable
const SIM_SYNTH = tc.simulatorAvailable && tc.synthesisAvailable
const H = hw as unknown as Record<string, any>
const C = cyc as unknown as Record<string, any>
const P = proto as unknown as Record<string, any>

const tempDirs: string[] = []
afterAll(() => { for (const d of tempDirs) try { fs.rmSync(d, { recursive: true, force: true }) } catch { /* best effort */ } })

const plan = (r: number, c: number, m: 'wrap' | 'saturate') => cyc.buildCsDbTracePlan(r, c, m, manifestRunsFor({ rows: r, cols: c }))
const check = (r: number, c: number, sat: boolean, stim: any[], posts: any[]) => cyc.checkCsDbProtocol({ rows: r, cols: c, saturate: sat }, stim, posts)
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x))

// ── Q1–Q3: protocol coverage of the stimulus ────────────────────────────────

describe('CP-091 regression — Q1 simultaneous weight and activation writes', () => {
  for (const mode of ['wrap', 'saturate'] as const) {
    it(`4x4 ${mode} and 2x3 ${mode}: the trace writes weights and activations in the same cycle`, () => {
      for (const [r, c] of [[4, 4], [2, 3]]) {
        const p = plan(r, c, mode)
        expect(p.modelProtocol.ok, p.modelProtocol.violations.join('; ')).toBe(true)
        expect((p.modelProtocol.counts as any).simultaneousWrites, `${r}x${c}`).toBeGreaterThan(0)
      }
    })
  }
})

describe('CP-091 regression — Q2 DONE-before-valid window in the standard 2x3 shape', () => {
  it('2x3 is a shape where the window is reachable and required', () => {
    expect(cyc.requiredCoverageFor(2, 3)).toContain('startsHeldInDoneWindow')
  })
  for (const mode of ['wrap', 'saturate'] as const) {
    it(`2x3 ${mode}: the SW plan holds a start in the window`, () => {
      expect(plan(2, 3, mode).modelProtocol.counts.startsHeldInDoneWindow).toBeGreaterThan(0)
    })
  }
  it.skipIf(!SIM)('2x3 wrap: the RTL itself holds a start in the window and passes', () => {
    const r: any = hw.runCsDbTraceVerification('rtl', [{ rows: 2, cols: 3, mode: 'wrap' }], RTL_DIR).runs[0]
    expect(r.passed, r.blocker ?? '').toBe(true)
    expect(r.protocol?.counts?.startsHeldInDoneWindow).toBeGreaterThan(0)
  }, 120_000)
})

describe('CP-091 regression — Q3 reset isolation with pending and retained results', () => {
  it('the trace resets while results are pending and while a result is retained', () => {
    const k: any = plan(4, 4, 'wrap').modelProtocol.counts
    expect(k.resetsWithPendingOutput).toBeGreaterThan(0)
    expect(k.resetsWhileRetained).toBeGreaterThan(0)
  })
})

// ── Q5–Q7: the independent protocol checker ─────────────────────────────────

describe('CP-091 regression — Q5 accumulator and overflow values outside a run', () => {
  const p = plan(4, 4, 'wrap')
  const idleCycles = p.trace.map((t, c) => c).filter(c => c > 60 && p.stimulus[c].rst_n === 1 && p.stimulus[c - 1].rst_n === 1 &&
    p.trace[c].bz === 0 && p.trace[c].dn === 0 && p.trace[c].ov === 0 && p.trace[c - 1].dn === 0 && p.trace[c].ab === p.trace[c - 1].ab)
  const retainedIdle = idleCycles.find(c => p.trace[c].acc.some(a => a !== 0))
  it('control: the unmodified trace passes', () => {
    expect(check(4, 4, false, p.stimulus, p.trace).ok).toBe(true)
    expect(idleCycles.length).toBeGreaterThan(5)
    expect(retainedIdle).toBeDefined()
  })
  it('a corrupted idle accumulator is rejected', () => {
    const t = clone(p.trace); t[idleCycles[3]].acc[0] += 7
    expect(check(4, 4, false, p.stimulus, t).ok).toBe(false)
  })
  it('a corrupted retained accumulator is rejected', () => {
    const t = clone(p.trace); t[retainedIdle!].acc[1] ^= 1
    expect(check(4, 4, false, p.stimulus, t).ok).toBe(false)
  })
  it('a corrupted idle overflow flag is rejected', () => {
    const t = clone(p.trace); t[idleCycles[5]].of ^= 1
    expect(check(4, 4, false, p.stimulus, t).ok).toBe(false)
  })
  it('a corrupted partial sum while computing is rejected', () => {
    const c = p.trace.findIndex((t, i) => i > 60 && t.bz === 1 && p.trace[i - 1].bz === 1)
    const t = clone(p.trace); t[c].acc[0] += 1
    expect(check(4, 4, false, p.stimulus, t).ok).toBe(false)
  })
  it('a retention clear that does not happen at the ports is rejected', () => {
    // find a decision cycle with acc_retain=0 that clears a non-zero result, and keep the old value
    const c = p.trace.findIndex((t, i) => i > 2 && p.trace[i - 2].dn === 1 && p.trace[i - 1].dn === 0 && p.stimulus[i - 1].acc_retain === 0 &&
      p.trace[i - 1].acc.some(a => a !== 0) && t.acc.every(a => a === 0) && t.ab === p.trace[i - 1].ab)
    expect(c).toBeGreaterThan(0)
    const t = clone(p.trace); t[c].acc = [...p.trace[c - 1].acc]; t[c].of = p.trace[c - 1].of
    for (let k = c + 1; k < t.length && t[k].bz === 0 && t[k].ab === t[c].ab && p.stimulus[k].rst_n === 1; k++) { t[k].acc = [...t[c].acc]; t[k].of = t[c].of }
    expect(check(4, 4, false, p.stimulus, t).ok).toBe(false)
  })
})

describe('CP-091 regression — Q6 malformed and impossible records are rejected', () => {
  const p = plan(2, 3, 'wrap')
  const idle = p.trace.findIndex((t, c) => c > 40 && t.bz === 0 && t.dn === 0 && t.ov === 0 && p.stimulus[c].rst_n === 1)
  const cases: Array<[string, (s: any[], t: any[]) => void]> = [
    ['a non-integer accumulator', (_s, t) => { t[idle].acc[0] = t[idle].acc[0] + 0.5 }],
    ['an accumulator outside INT32', (_s, t) => { t[idle].acc[1] = 2 ** 40 }],
    ['a string-valued port field', (_s, t) => { t[idle].lr = String(t[idle].lr) }],
    ['output_valid bits beyond ROWS', (_s, t) => { t[idle].ov = 4 }],
    ['a reset value outside {0,1}', (s) => { s[idle].rst_n = 2 }],
    ['a non-integer acknowledgement', (s) => { s[idle].ack = 0.5 }],
    ['acknowledgement bits beyond ROWS', (s) => { s[idle].ack = 8 }],
    ['write data of the wrong length', (s) => { s[idle].wt_wr_data = [1, 2]; s[idle].wt_wr_en = 0 }],
    ['write data outside INT8', (s) => { s[idle].act_wr_data = [300, 0, 0] }],
    ['a missing trace record', (_s, t) => { t[idle] = undefined }],
    ['a null stimulus record', (s) => { s[idle] = null }],
  ]
  for (const [name, mut] of cases) {
    it(`${name} is rejected`, () => {
      const s = clone(p.stimulus) as any[], t = clone(p.trace) as any[]
      mut(s, t)
      let ok = true
      try { ok = check(2, 3, false, s, t).ok } catch { ok = false }
      expect(ok).toBe(false)
    })
  }
})

describe('CP-091 regression — Q7 coverage must be meaningful', () => {
  it('a single occurrence of every scenario is not sufficient coverage', () => {
    expect(P.PROTOCOL_MIN_COVERAGE).toBeDefined()
    const ones: any = Object.fromEntries(Object.keys(plan(2, 3, 'wrap').modelProtocol.counts).map(k => [k, 1]))
    expect(cyc.protocolCoverageGaps(ones).length).toBeGreaterThan(0)
  })
  it('the manifest plans reach the minimum coverage', () => {
    for (const c of HW_REQUIRED_CONFIGS) {
      const pl = plan(c.rows, c.cols, c.mode)
      expect(cyc.protocolCoverageGaps(pl.modelProtocol.counts, pl.requiredCoverage.filter(k => !cyc.PROTOCOL_REQUIRED_COVERAGE.includes(k)))).toEqual([])
    }
  })
})

// ── Q8: string dimensions, null records, duplicates ─────────────────────────

describe('CP-091 regression — Q8 record shape', () => {
  const good = () => HW_REQUIRED_CONFIGS.map(c => ({ ...c, ran: true, passed: true, blocker: null, failureKind: null }))
  it('control: six genuine records PASS', () => { expect(aggregateHwRuns(good() as any).status).toBe('PASSED') })
  it('string-valued dimensions are not PASSED', () => {
    const recs = good().map(r => ({ ...r, rows: String(r.rows), cols: String(r.cols) }))
    expect(aggregateHwRuns(recs as any).status).not.toBe('PASSED')
  })
  it('a null record does not crash the aggregator and is not PASSED', () => {
    let st = 'THREW'
    try { st = aggregateHwRuns([...good(), null] as any).status } catch { st = 'THREW' }
    expect(st).not.toBe('THREW')
    expect(st).not.toBe('PASSED')
  })
  it('an unknown mode string is not PASSED', () => {
    const recs = good(); (recs[0] as any).mode = 'Wrap'
    expect(aggregateHwRuns(recs as any).status).not.toBe('PASSED')
  })
  it('duplicate configurations are not PASSED', () => {
    expect(aggregateHwRuns([...good(), good()[0]] as any).status).not.toBe('PASSED')
  })
  it('null overflow and stress records do not crash acceptance and are not PASSED', () => {
    let a: any = null
    try {
      a = evaluateHardwareAcceptance({
        multiDimRtlEvidence: notRunMultiDimResult(), csDbMultiDimRtlEvidence: notRunMultiDimResult(),
        csDbGlMultiDimEvidence: notRunGlMultiDimResult(), csDbGlSynthEvidence: { runs: [], rejectedDims: [] } as any,
        overflowRtlEvidence: { level: 'rtl', runs: [null, { mode: 'wrap', ran: 'true', passed: 'true' }] } as any,
        csDbTraceStressRtlEvidence: { level: 'rtl', runs: [null, { rows: '2', cols: '8', mode: 'wrap', ran: true, passed: true, level: 'rtl' }] } as any,
      })
    } catch { a = null }
    expect(a).not.toBeNull()
    expect(a.sections.overflowRtl.status).not.toBe('PASSED')
    expect(a.sections.csDbTraceStressRtl.status).not.toBe('PASSED')
  })
})

// ── Q9: synthesis evidence derived from the netlist and machine-readable output ─

describe.skipIf(!SIM_SYNTH)('CP-091 regression — Q9 structural synthesis evidence', () => {
  let synth: any
  beforeAll(() => { synth = runRtlCsDbGlSynth([...HW_REQUIRED_CONFIGS], RTL_DIR) }, 600_000)
  const status = (s: any) => evaluateHardwareAcceptance({
    multiDimRtlEvidence: notRunMultiDimResult(), csDbMultiDimRtlEvidence: notRunMultiDimResult(),
    csDbGlMultiDimEvidence: notRunGlMultiDimResult(), csDbGlSynthEvidence: s,
  }).sections.csDbGlSynth.status
  it('control: genuine synthesis PASSES', () => { expect(status(synth)).toBe('PASSED') })
  it('the machine-readable netlist and statistics are preserved and derived', () => {
    const r = synth.runs.find((x: any) => x.rows === 2 && x.cols === 3)
    expect(typeof r.jsonNetlist).toBe('string')
    expect(typeof r.statJson).toBe('string')
    const d = r.derivedFromJson
    expect(d?.totalCells).toBe(r.totalCells)
    expect(d?.topPorts?.acc).toEqual({ direction: 'output', width: 64 })
    expect(d?.topPorts?.ack).toEqual({ direction: 'input', width: 2 })
    expect(d?.undrivenBits).toBe(0)
    expect(d?.multiplyDrivenBits).toBe(0)
    expect(d?.unknownCellTypes).toEqual([])
  })
  it('a source dependency missing from the recorded hashes is rejected', () => {
    const s = clone(synth); delete s.runs[0].sourceHashes['goga_mac_output.sv']
    expect(status(s)).not.toBe('PASSED')
  })
  it('a forged dependency hash is rejected', () => {
    const s = clone(synth); s.runs[2].sourceHashes['goga_mac.sv'] = 'a'.repeat(64)
    expect(status(s)).not.toBe('PASSED')
  })
  it('a port direction altered in the preserved machine-readable netlist is rejected', () => {
    const s = clone(synth)
    const r = s.runs[0]
    expect(typeof H.decodePreservedNetlist).toBe('function')
    const j = JSON.parse(H.decodePreservedNetlist(r.jsonNetlist))
    j.modules.goga_double_buffer_accelerator.ports.ack.direction = 'output'
    const text = JSON.stringify(j)
    r.jsonNetlist = H.encodePreservedNetlist(text)
    r.jsonNetlistHash = require('crypto').createHash('sha256').update(text).digest('hex')
    expect(status(s)).not.toBe('PASSED')
  })
})

// ── Q4, Q10, Q11: acceptance on the real evidence ───────────────────────────

describe.skipIf(!SIM_SYNTH)('CP-091 regression — Q4/Q10/Q11 acceptance', () => {
  let e: any
  beforeAll(() => { e = hw.buildHardwareEvidence({ runSimulation: true, rtlDir: RTL_DIR }) }, 1_800_000)
  it('control: the quick evidence is accepted', () => { expect(e.hardwareAcceptance.accepted, JSON.stringify(e.hardwareAcceptance.blockers)).toBe(true) })
  it('Q4 stress configurations carry gate-level trace evidence', () => {
    const g = e.csDbTraceStressGlEvidence
    expect(g?.level).toBe('gl')
    expect(g?.runs?.length).toBe(3)
    for (const r of g?.runs ?? []) expect(r.passed, r.blocker ?? '').toBe(true)
    expect(e.hardwareAcceptance.sections.csDbTraceStressGl?.status).toBe('PASSED')
  })
  it('Q10 failed gate-level overflow evidence blocks acceptance', () => {
    const bad = { level: 'gl', note: '', runs: [{ mode: 'wrap', ran: true, passed: false, blocker: 'GL overflow mismatch', failureKind: 'runtime-error', runs: hw.CSDB_OVERFLOW_RUNS }] }
    const a = evaluateHardwareAcceptance({ ...e, overflowGlEvidence: bad })
    expect(a.accepted).toBe(false)
    expect(a.blockers.join(' ')).toMatch(/overflowGl/)
  })
  it('Q10 inconsistent gate-level overflow evidence (claims a pass with no log) blocks acceptance', () => {
    const bad = { level: 'gl', note: '', runs: hw.CSDB_OVERFLOW_REQUIRED_MODES.map(m => ({ mode: m, ran: true, passed: true, blocker: null, failureKind: null, runs: hw.CSDB_OVERFLOW_RUNS })) }
    const a = evaluateHardwareAcceptance({ ...e, overflowGlEvidence: bad })
    expect(a.accepted).toBe(false)
  })
  it('Q11 quick acceptance is separate from release acceptance', () => {
    const a: any = e.hardwareAcceptance
    expect(a.quick?.accepted).toBe(true)
    expect(a.release?.accepted).toBe(false)
    expect((a.release?.blockers ?? []).join(' ')).toMatch(/formal/)
    expect((a.release?.blockers ?? []).join(' ')).toMatch(/overflowGl|gate-level overflow/)
  })
})

// ── Q12: formal verification ────────────────────────────────────────────────

describe.skipIf(!SIM_SYNTH)('CP-091 regression — Q12 formal verification', () => {
  it('bank-switch safety, freshness, ACK validity, stability, reset and retention are proved (unbounded) on 2x3 wrap', () => {
    expect(typeof H.runCsDbFormalVerification).toBe('function')
    const res = H.runCsDbFormalVerification([{ rows: 2, cols: 3, mode: 'wrap' }], RTL_DIR)
    const r = res.runs[0]
    expect(r.passed, r.blocker ?? '').toBe(true)
    const prove = r.tasks.find((t: any) => t.task === 'prove')
    expect(prove.status).toBe('PASS')
    expect(prove.bounded).toBe(false)
    expect(r.coversUnreached).toEqual([])
    expect(r.coversReached.length).toBeGreaterThanOrEqual(10)
  }, 900_000)
  it('the same formal run FAILS on an RTL whose bank switch ignores DONE', () => {
    expect(typeof H.runCsDbFormalVerification).toBe('function')
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-cp091-fmut-')); tempDirs.push(d)
    for (const f of fs.readdirSync(RTL_DIR)) if (/\.(sv|v)$/.test(f)) fs.copyFileSync(path.join(RTL_DIR, f), path.join(d, f))
    const top = path.join(d, 'goga_double_buffer_accelerator.sv')
    const src = fs.readFileSync(top, 'utf8')
    const mut = src.replace('assign switch_ok = !active_busy_int && !active_done_int && !active_any_pending;', 'assign switch_ok = !active_busy_int && !active_any_pending;')
    expect(mut).not.toBe(src)
    fs.writeFileSync(top, mut)
    const r = H.runCsDbFormalVerification([{ rows: 2, cols: 3, mode: 'wrap' }], d).runs[0]
    expect(r.passed).toBe(false)
    expect(r.failedProperties.join(' ')).toMatch(/P1_/)
  }, 900_000)
})
