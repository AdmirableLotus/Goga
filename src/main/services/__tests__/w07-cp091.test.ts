/**
 * W-07 CP-091 — formal verification, machine-readable synthesis evidence, record-shape hardening and
 * the quick/release acceptance split.
 *
 *   F1  each protocol defect class is caught by the formal proof (one RTL mutation per class)
 *   F2  formal run records are re-derived from their preserved logs and inputs (tamper rejected)
 *   F3  a missing formal toolchain is an exact blocker, never a pass
 *   J1  machine-readable synthesis evidence (write_json / stat -json) is cross-checked
 *   A1  null / string / unknown records never crash or pass an aggregator
 *   A2  quick acceptance vs release acceptance
 *
 * Formal runs use SymbiYosys from the OSS CAD Suite; they are skipped (not passed) without it.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'
import * as H from '../maclab/hardware'
import {
  HARDWARE_HARNESS_VERSION, runCsDbFormalVerification, formalRunInconsistencies, aggregateFormal,
  csDbFormalExpectedCovers, buildCsDbFormalSby, probeFormalToolchain, notRunFormalResult, parseFormalTaskLog,
  CSDB_FORMAL_CONFIGS, CSDB_FORMAL_TASKS, CSDB_FORMAL_DEP_FILES, runRtlCsDbGlSynth, evaluateHardwareAcceptance,
  notRunMultiDimResult, notRunGlMultiDimResult, encodePreservedNetlist, decodePreservedNetlist, aggregateTraceStress,
  type FormalRunRecord, type CsDbFormalResult,
} from '../maclab/hardware'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'

const RTL_DIR = path.join(__dirname, '..', 'maclab', 'rtl')
const TC = probeRtlToolchain()
const FORMAL = probeFormalToolchain().available
const SYNTH = TC.synthesisAvailable && TC.simulatorAvailable
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x))
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex')
const tempDirs: string[] = []
afterAll(() => { for (const d of tempDirs) try { fs.rmSync(d, { recursive: true, force: true }) } catch { /* */ } })

function mutatedRtl(file: string, from: string, to: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-cp091-mut-')); tempDirs.push(d)
  for (const f of fs.readdirSync(RTL_DIR)) if (/\.(sv|v)$/.test(f)) fs.copyFileSync(path.join(RTL_DIR, f), path.join(d, f))
  const p = path.join(d, file)
  const src = fs.readFileSync(p, 'utf8')
  const mut = src.replace(from, to)
  if (mut === src) throw new Error(`mutation anchor not found in ${file}: ${from}`)
  fs.writeFileSync(p, mut)
  return d
}

describe('CP-091 — version and configuration', () => {
  it('harness version is 0.39.0', () => { expect(HARDWARE_HARNESS_VERSION).toBe('0.39.0') })
  it('formal covers the six manifest shapes and the three stress shapes', () => {
    expect(CSDB_FORMAL_CONFIGS.map(c => `${c.rows}x${c.cols}x${c.mode}`).sort()).toEqual([
      '2x3xsaturate', '2x3xwrap', '2x8xsaturate', '2x8xwrap', '3x2xsaturate', '3x2xwrap', '3x6xwrap', '4x4xsaturate', '4x4xwrap',
    ])
  })
  it('prove is unbounded; bmc and cover are bounded with explicit depths', () => {
    expect(CSDB_FORMAL_TASKS.map(t => [t.task, t.bounded, t.depth])).toEqual([['prove', false, null], ['bmc', true, 24], ['cover', true, 40]])
  })
  it('the DONE-before-valid window cover is required exactly where the window is reachable', () => {
    expect(csDbFormalExpectedCovers(2, 3)).toContain('C_start_held_done_window')
    expect(csDbFormalExpectedCovers(2, 8)).toContain('C_start_held_done_window')
    expect(csDbFormalExpectedCovers(4, 4)).not.toContain('C_start_held_done_window')
    expect(csDbFormalExpectedCovers(3, 2)).not.toContain('C_start_held_done_window')
  })
  it('the formal job depends on every RTL source and the wrapper, which ship with the RTL', () => {
    expect(CSDB_FORMAL_DEP_FILES).toContain('csdb_formal.sv')
    for (const f of CSDB_FORMAL_DEP_FILES) expect(fs.existsSync(path.join(RTL_DIR, f)), f).toBe(true)
    const sby = buildCsDbFormalSby(2, 3, 0)
    expect(sby).toMatch(/prove: abc pdr/)
    expect(sby).toMatch(/chparam -set ROWS 2 -set COLS 3 -set SATURATE 0 csdb_formal/)
  })
  it('FORMAL assertion blocks are present in the RTL but excluded from synthesis and simulation', () => {
    for (const f of ['goga_accelerator.sv', 'goga_double_buffer_accelerator.sv', 'goga_weight_buffer.sv', 'goga_activation_buffer.sv']) {
      const src = fs.readFileSync(path.join(RTL_DIR, f), 'utf8')
      expect(src, f).toMatch(/`ifdef FORMAL/)
    }
  })
})

describe('CP-091 F2/F3 — log parsing and toolchain blocker', () => {
  it('parses the status, failed assertions and every reached cover (not only the truncated summary)', () => {
    const log = [
      'SBY [x_cover] engine_0: ##   0:00:01  Reached cover statement in step 3 at csdb_formal: C_bank_switch',
      'SBY [x_cover] summary:   reached cover statement csdb_formal.C_ack_while_busy at csdb_formal.sv:1 step 5',
      'SBY [x_cover] summary: and 9 further traces',
      'SBY [x_prove] summary:   failed assertion csdb_formal.dut.P1_switch_ok_def at csdb_formal.sv:9',
      'SBY [x] DONE (FAIL, rc=2)',
    ].join('\n')
    const p = parseFormalTaskLog(log)
    expect(p.status).toBe('FAIL')
    expect(p.failed).toEqual(['P1_switch_ok_def'])
    expect(p.reached).toEqual(['C_ack_while_busy', 'C_bank_switch'])
    expect(parseFormalTaskLog('no summary at all').status).toBe('ERROR')
  })
  it('a missing formal toolchain is reported as an exact blocker', () => {
    const p = probeFormalToolchain({ ...process.env, PATH: '', Path: '' })
    expect(p.available).toBe(false)
    expect(p.blocker).toMatch(/sby/)
    expect(p.blocker).toMatch(/No formal result is claimed/)
  })
  it('formal evidence that did not run is EMPTY, never PASSED', () => {
    const r = notRunFormalResult()
    expect(r.status).toBe('EMPTY')
    expect(aggregateFormal(r).status).toBe('EMPTY')
  })
})

describe.skipIf(!FORMAL)('CP-091 F2 — formal run records re-derive from their logs', () => {
  let res: CsDbFormalResult
  let run: FormalRunRecord
  beforeAll(() => { res = runCsDbFormalVerification([{ rows: 2, cols: 3, mode: 'saturate' }], RTL_DIR); run = res.runs[0] }, 900_000)
  const bad = (mut: (r: FormalRunRecord) => void) => { const r = clone(run); mut(r); return formalRunInconsistencies(r) }
  it('control: 2x3 saturate is proved (unbounded), bounded-checked, and every cover is reached', () => {
    expect(run.passed, run.blocker ?? '').toBe(true)
    expect(run.tasks.map(t => t.status)).toEqual(['PASS', 'PASS', 'PASS'])
    expect(run.coversUnreached).toEqual([])
    expect(run.coversReached).toEqual(csDbFormalExpectedCovers(2, 3))
    expect(formalRunInconsistencies(run)).toEqual([])
    expect(run.sbyVersion).toMatch(/SBY/)
  })
  it('an edited proof log is rejected (hash)', () => {
    expect(bad(r => { r.tasks[0].log = r.tasks[0].log.replace('DONE (PASS', 'DONE (FAIL') }).join(' ')).toMatch(/logHash/)
  })
  it('a FAIL log re-hashed but still marked passed is rejected', () => {
    const x = bad(r => { r.tasks[1].log = r.tasks[1].log.replace('DONE (PASS', 'DONE (FAIL'); r.tasks[1].logHash = sha(r.tasks[1].log) })
    expect(x.join(' ')).toMatch(/status PASS does not derive/)
  })
  it('a cover removed from the log is rejected', () => {
    const x = bad(r => {
      const t = r.tasks[2]
      t.log = t.log.split(/\r?\n/).filter(l => !/C_bank_switch/.test(l)).join('\n'); t.logHash = sha(t.log)
    })
    expect(x.join(' ')).toMatch(/coversReached/)
  })
  it('claiming the bounded check is an unbounded proof is rejected', () => {
    expect(bad(r => { r.tasks[1].bounded = false }).join(' ')).toMatch(/does not match bmc/)
  })
  it('a shallower job script is rejected', () => {
    expect(bad(r => { r.sbyScript = r.sbyScript.replace('bmc: depth 24', 'bmc: depth 2'); r.sbyScriptHash = sha(r.sbyScript) }).join(' ')).toMatch(/sbyScript/)
  })
  it('a forged or missing dependency hash is rejected', () => {
    expect(bad(r => { r.depHashes['goga_mac_controller.sv'] = 'f'.repeat(63) }).join(' ')).toMatch(/not a SHA-256/)
    expect(bad(r => { delete r.depHashes['csdb_formal.sv'] }).join(' ')).toMatch(/csdb_formal\.sv has no recorded hash/)
  })
  it('a stored section status that does not derive from its runs is INCONSISTENT', () => {
    const r2 = clone(res); r2.status = 'PASSED'; r2.allPassed = true
    expect(aggregateFormal(r2).status).toBe('INCONSISTENT')
  })
  it('one proved shape is INCOMPLETE, and release acceptance names the formal gap', () => {
    expect(aggregateFormal(res).status).toBe('INCOMPLETE')
    const a = evaluateHardwareAcceptance({
      multiDimRtlEvidence: notRunMultiDimResult(), csDbMultiDimRtlEvidence: notRunMultiDimResult(),
      csDbGlMultiDimEvidence: notRunGlMultiDimResult(), csDbGlSynthEvidence: { runs: [], rejectedDims: [] } as any,
      formalEvidence: res,
    })
    expect(a.extended.formal.status).toBe('INCOMPLETE')
    expect(a.release.accepted).toBe(false)
    expect(a.release.blockers.join(' ')).toMatch(/formal verification: INCOMPLETE \(1\/9/)
  })
})

describe.skipIf(!FORMAL)('CP-091 F1 — every protocol defect class is caught formally', () => {
  const cases: Array<[string, string, string, string, RegExp]> = [
    ['unauthorized write to the active bank', 'goga_double_buffer_accelerator.sv',
      "assign a_wt_wr_en  = wt_wr_en  & (active_bank_r == 1'b1);", 'assign a_wt_wr_en  = wt_wr_en;', /S_writes_only_to_load_bank|S_wbuf|P2_/],
    ['ACK delivered to the load bank', 'goga_double_buffer_accelerator.sv',
      "assign a_ack = active_bank_r ? '0 : ack;", 'assign a_ack = ack;', /S_ack_only_to_active_bank|P3_/],
    ['accumulator retention ignored', 'goga_accelerator.sv',
      'assign array_clr = idle_out & rst_n & ~acc_retain & ~idle_d;', 'assign array_clr = idle_out & rst_n & ~idle_d;', /R_retain|S_clear_only_at_idle_entry/],
    ['bank switch without a fresh, READY load bank', 'goga_double_buffer_accelerator.sv',
      'assign do_switch = start && load_bank_ready_int && switch_ok;', 'assign do_switch = start && switch_ok;', /P1_|P2_|S_start_needs_fresh_buffers/],
  ]
  for (const [name, file, from, to, prop] of cases) {
    it(`${name} FAILS the proof`, () => {
      const d = mutatedRtl(file, from, to)
      const r = runCsDbFormalVerification([{ rows: 2, cols: 3, mode: 'wrap' }], d).runs[0]
      expect(r.ran).toBe(true)
      expect(r.passed).toBe(false)
      expect(r.failedProperties.join(' ')).toMatch(prop)
      expect(formalRunInconsistencies(r)).toEqual([])
    }, 900_000)
  }
})

describe.skipIf(!SYNTH)('CP-091 J1 — machine-readable synthesis evidence', () => {
  let synth: any
  beforeAll(() => { synth = runRtlCsDbGlSynth([{ rows: 2, cols: 3, mode: 'wrap' }], RTL_DIR) }, 600_000)
  const st = (s: any) => evaluateHardwareAcceptance({
    multiDimRtlEvidence: notRunMultiDimResult(), csDbMultiDimRtlEvidence: notRunMultiDimResult(),
    csDbGlMultiDimEvidence: notRunGlMultiDimResult(), csDbGlSynthEvidence: s,
  }).sections.csDbGlSynth.status
  const editJson = (s: any, f: (j: any) => void) => {
    const r = s.runs[0]; const j = JSON.parse(decodePreservedNetlist(r.jsonNetlist)); f(j)
    const t = JSON.stringify(j); r.jsonNetlist = encodePreservedNetlist(t); r.jsonNetlistHash = sha(t)
  }
  it('control: the run passes and is INCOMPLETE only because one shape was synthesized', () => {
    expect(synth.runs[0].passed, synth.runs[0].blocker ?? '').toBe(true)
    expect(st(synth)).toBe('INCOMPLETE')
    expect(synth.runs[0].filesRead).toEqual([...CSDB_FORMAL_DEP_FILES.filter(f => f !== 'csdb_formal.sv')].sort())
  })
  it('an unknown cell type in the JSON netlist is rejected', () => {
    const s = clone(synth)
    editJson(s, j => {
      const c: any = Object.values(j.modules).flatMap((m: any) => Object.values(m.cells ?? {})).find((x: any) => /^\$_/.test(x.type))
      c.type = '$fake_gate'
    })
    expect(st(s)).toBe('INCONSISTENT')
  })
  it('a second driver on a net is rejected', () => {
    const s = clone(synth)
    editJson(s, j => {
      const m = j.modules.goga_double_buffer_accelerator
      const bit = m.ports.acc.bits[0]
      m.cells.forged_driver = { type: '$_BUF_', port_directions: { A: 'input', Y: 'output' }, connections: { A: [m.ports.start.bits[0]], Y: [bit] } }
    })
    expect(st(s)).toBe('INCONSISTENT')
  })
  it('a stat -json cell count that disagrees with the netlist is rejected', () => {
    const s = clone(synth); const r = s.runs[0]
    const j = JSON.parse(r.statJson); j.design.num_cells += 1
    r.statJson = JSON.stringify(j); r.statJsonHash = sha(r.statJson)
    expect(st(s)).toBe('INCONSISTENT')
  })
  it('filesRead that does not derive from the log is rejected', () => {
    const s = clone(synth); s.runs[0].filesRead = s.runs[0].filesRead.slice(1)
    expect(st(s)).toBe('INCONSISTENT')
  })
  it('a dependency hash that disagrees with another section blocks acceptance', () => {
    const s = clone(synth)
    const a = evaluateHardwareAcceptance({
      multiDimRtlEvidence: notRunMultiDimResult(), csDbMultiDimRtlEvidence: notRunMultiDimResult(),
      csDbGlMultiDimEvidence: notRunGlMultiDimResult(), csDbGlSynthEvidence: s,
      overflowRtlEvidence: { level: 'rtl', runs: [{ mode: 'wrap', ran: true, depHashes: { 'goga_mac.sv': 'e'.repeat(64) } }] } as any,
    })
    expect(a.blockers.join(' ')).toMatch(/dependencies: goga_mac\.sv has 2 different hashes/)
  })
})

describe('CP-091 A1 — malformed records never crash or pass an aggregator', () => {
  it('stress aggregation rejects null, string-dimension and wrong-level records', () => {
    expect(aggregateTraceStress({ level: 'rtl', runs: [null] } as any).status).toBe('INCONSISTENT')
    expect(aggregateTraceStress({ level: 'gl', runs: [{ rows: '2', cols: 8, mode: 'wrap', ran: true, passed: true }] } as any, 'gl').status).toBe('INCONSISTENT')
    expect(aggregateTraceStress({ level: 'rtl', runs: [{ rows: 2, cols: 8, mode: 'wrap', level: 'rtl', ran: true, passed: true, blocker: null }] } as any, 'gl').inconsistencies.join(' '))
      .toMatch(/not a gate-level run/)
  })
  it('formal aggregation rejects null and malformed records', () => {
    expect(aggregateFormal({ level: 'formal', runs: [null, 7, { rows: 2, cols: 3, mode: 'WRAP' }] } as any).status).toBe('INCONSISTENT')
    expect(aggregateFormal({ level: 'formal', runs: [{ rows: 2, cols: 3, mode: 'wrap', ran: 'true', passed: true }] } as any).status).toBe('INCONSISTENT')
  })
  it('a null GL overflow record blocks quick acceptance', () => {
    const a = evaluateHardwareAcceptance({
      multiDimRtlEvidence: notRunMultiDimResult(), csDbMultiDimRtlEvidence: notRunMultiDimResult(),
      csDbGlMultiDimEvidence: notRunGlMultiDimResult(), csDbGlSynthEvidence: { runs: [], rejectedDims: [] } as any,
      overflowGlEvidence: { level: 'gl', runs: [null], note: '' } as any,
    })
    expect(a.blockers.join(' ')).toMatch(/overflowGl: INCONSISTENT/)
  })
})

describe('CP-091 A2 — quick vs release acceptance', () => {
  it('acceptance always carries both verdicts; release is never accepted without quick acceptance', () => {
    const a = evaluateHardwareAcceptance({
      multiDimRtlEvidence: notRunMultiDimResult(), csDbMultiDimRtlEvidence: notRunMultiDimResult(),
      csDbGlMultiDimEvidence: notRunGlMultiDimResult(), csDbGlSynthEvidence: { runs: [], rejectedDims: [] } as any,
    })
    expect(a.quick.accepted).toBe(a.accepted)
    expect(a.quick.accepted).toBe(false)
    expect(a.release.accepted).toBe(false)
    expect(a.release.blockers.join(' ')).toMatch(/formal verification: EMPTY/)
    expect(a.release.blockers.join(' ')).toMatch(/overflowGl: gate-level overflow EMPTY/)
    expect(a.fpgaReadiness.ready).toBe(false)
  })
  it('H exposes the formal runner on the public module', () => {
    expect(typeof H.runCsDbFormalVerification).toBe('function')
  })
})
