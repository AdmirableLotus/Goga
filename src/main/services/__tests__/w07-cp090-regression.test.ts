/**
 * W-07 CP-090 P6 — independent regression evidence (real toolchain).
 *
 * Written against 85a7b02 (CP-089) BEFORE the CP-090 corrections. Static imports use only
 * APIs that exist at 85a7b02; CP-090 APIs are reached through the module namespace so that
 * at 85a7b02 their tests fail on assertions instead of breaking the whole file. Every test
 * asserts the CORRECT behaviour and is kept unchanged after the fix.
 *
 * The RTL tests (R1–R3) do NOT use the software model: they drive the real RTL through
 * csdb_trace_tb.sv with a directed, open-loop stimulus written in this file and check the
 * port-level protocol inline. Toolchain tests skip without Icarus/Yosys.
 *
 * Defects demonstrated at 85a7b02:
 *   R1  P1  a start is accepted while the active bank is DONE and its output_valid has not
 *           registered: its results are never presented (lost), the bank is orphaned
 *   R2  P2  a bank whose loaded flags never clear accepts a start after NO reload, and after a
 *           PARTIAL reload (stale weights/activations computed again)
 *   R3  P3  an ACK while the bank computes (or in the DONE cycle before output_valid) sets
 *           row_acked and suppresses that row's output_valid — the result is never presented
 *   R4  P4  non-boolean execution flags (ran:"false", passed:"false") aggregate to PASSED
 *   R5  P4  physically impossible cycle measurements in a vec-testbench log are accepted
 *   R6  P4  stored synthesis measurements are trusted instead of derived from log + netlist
 *   R7  P4  trace acceptance is SW-model agreement only — no independent protocol assertions
 *   R8  P5  the overflow driver re-starts banks on stale, previously loaded inputs
 */

import { describe, it, expect, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import * as hw from '../maclab/hardware'
import * as cyc from '../maclab/csdbcycle'
import {
  runRtlDoubleBufferMultiDim,
  runRtlCsDbGlSynth,
  evaluateHardwareAcceptance,
  notRunMultiDimResult,
  notRunGlMultiDimResult,
} from '../maclab/hardware'
import {
  aggregateHwRuns, checkStoredAggregate, verifyVecTbOutput, referenceRowOutputs, manifestRunsFor,
  HW_REQUIRED_CONFIGS,
} from '../maclab/hwmanifest'
import { probeRtlToolchain, buildRtlEnv } from '../maclab/rtl/toolchain'

const RTL_DIR = path.join(__dirname, '..', 'maclab', 'rtl')
const tc = probeRtlToolchain()
const SIM = tc.simulatorAvailable
const SIM_SYNTH = tc.simulatorAvailable && tc.synthesisAvailable
const H = hw as unknown as Record<string, any>
const C = cyc as unknown as Record<string, any>

const RTL_SOURCES = [
  'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv', 'goga_activation_buffer.sv',
  'goga_mac_controller.sv', 'goga_mac_output.sv', 'goga_accelerator.sv', 'goga_double_buffer_accelerator.sv',
]

const tempDirs: string[] = []
function tempDir(tag: string): string { const d = fs.mkdtempSync(path.join(os.tmpdir(), `goga-cp090-${tag}-`)); tempDirs.push(d); return d }
afterAll(() => { for (const d of tempDirs) try { fs.rmSync(d, { recursive: true, force: true }) } catch { /* best effort */ } })

// ── Directed, open-loop stimulus (no software model) ─────────────────────────

interface In { rst_n: number; wt: number; row: number; act: number; start: number; ret: number; ack: number; w: number[]; x: number[] }
interface Post { c: number; ab: number; lr: number; sok: number; bz: number; dn: number; ov: number; of: number; fc: number; acc: number[] }

class Script {
  readonly cyc: In[] = []
  readonly marks = new Map<string, [number, number]>()
  constructor(readonly rows: number, readonly cols: number) {}
  idle(o: Partial<In> = {}): In { return { rst_n: 1, wt: 0, row: 0, act: 0, start: 0, ret: 0, ack: 0, w: Array(this.cols).fill(0), x: Array(this.cols).fill(0), ...o } }
  push(i: In, n = 1): void { for (let k = 0; k < n; k++) this.cyc.push({ ...i }) }
  reset(n = 2): void { this.push(this.idle({ rst_n: 0 }), n) }
  /** Write every weight row then the activation vector into the load bank. */
  load(W: number[][], x: number[], o: Partial<In> = {}): void {
    for (let r = 0; r < this.rows; r++) this.push(this.idle({ ...o, wt: 1, row: r, w: [...W[r]] }))
    this.push(this.idle({ ...o, act: 1, x: [...x] }))
  }
  mark(name: string, fn: () => void): void { const a = this.cyc.length; fn(); this.marks.set(name, [a, this.cyc.length - 1]) }
  text(): string {
    return [`${this.rows} ${this.cols} ${this.cyc.length}`,
      ...this.cyc.map(s => [s.rst_n, s.wt, s.row, s.act, s.start, s.ret, s.ack, ...s.w, ...s.x].join(' '))].join('\n') + '\n'
  }
}

const TRACE_RE = /^TRACE: c=(\d+) ab=([01]) lr=([01]) sok=([01]) bz=([01]) dn=([01]) ov=(\d+) of=(\d+) fc=(\d+) acc=(-?\d+(?:,-?\d+)*)/

function simulate(s: Script, sat: 0 | 1, rtlDir = RTL_DIR): Post[] {
  const tmp = tempDir(`r-${s.rows}x${s.cols}`)
  const stim = path.join(tmp, 'stim.txt')
  fs.writeFileSync(stim, s.text())
  const bin = path.join(tmp, 'tb.vvp')
  const env = buildRtlEnv()
  execFileSync('iverilog', ['-g2012', '-P', `csdb_trace_tb.ROWS=${s.rows}`, '-P', `csdb_trace_tb.COLS=${s.cols}`,
    '-P', `csdb_trace_tb.SATURATE=${sat}`, '-o', bin, ...[...RTL_SOURCES, 'csdb_trace_tb.sv'].map(f => path.join(rtlDir, f))],
    { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] })
  const out = execFileSync('vvp', [bin, `+stim=${stim}`], { encoding: 'utf8', env, maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'pipe'] })
  const posts: Post[] = []
  for (const l of out.split(/\r?\n/)) {
    const m = TRACE_RE.exec(l)
    if (m) posts.push({ c: +m[1], ab: +m[2], lr: +m[3], sok: +m[4], bz: +m[5], dn: +m[6], ov: +m[7], of: +m[8], fc: +m[9], acc: m[10].split(',').map(Number) })
  }
  if (posts.length !== s.cyc.length) throw new Error(`simulator printed ${posts.length} TRACE lines for ${s.cyc.length} cycles`)
  return posts
}

/** Independent BigInt MVM (column order, wrap or saturate). */
function mvm(W: number[][], x: number[], sat: boolean): { acc: number[]; ovf: number } {
  let mask = 0
  const acc = W.map((row, r) => {
    let a = 0n
    for (let c = 0; c < x.length; c++) {
      a += BigInt(row[c]) * BigInt(x[c])
      if (a > 2147483647n || a < -2147483648n) { mask |= 1 << r; a = sat ? (a > 0n ? 2147483647n : -2147483648n) : BigInt.asIntN(32, a) }
    }
    return Number(a)
  })
  return { acc, ovf: mask }
}

function tilesFor(rows: number, cols: number) {
  const t = manifestRunsFor({ rows, cols })
  return [t[0], t[1], t[2], t[3 % t.length]]
}

const ALL = (rows: number) => (1 << rows) - 1

/** Cycles inside [a,b] where active_bank toggled although the previous cycle was not idle. */
function unsafeSwitches(p: Post[], a: number, b: number): number[] {
  const bad: number[] = []
  for (let c = Math.max(a, 1); c <= b; c++) if (p[c].ab !== p[c - 1].ab && (p[c - 1].dn || p[c - 1].ov || p[c - 1].bz)) bad.push(c)
  return bad
}

/** Did bank `bank` ever present `expected` with every row valid inside [a,b]? */
function presented(p: Post[], a: number, b: number, bank: number, rows: number, expected: number[]): boolean {
  for (let c = a; c <= b; c++) if (p[c].ab === bank && p[c].ov === ALL(rows) && p[c].dn === 1 && p[c].acc.every((v, r) => v === expected[r])) return true
  return false
}

function toggles(p: Post[], a: number, b: number): number {
  let n = 0
  for (let c = Math.max(a, 1); c <= b; c++) if (p[c].ab !== p[c - 1].ab) n++
  return n
}

// ── R1–R3: real RTL, all six configurations ─────────────────────────────────

describe.skipIf(!SIM)('CP-090 regression — RTL protocol defects (directed stimulus, no SW model)', () => {
  for (const cfg of HW_REQUIRED_CONFIGS) {
    const key = `${cfg.rows}x${cfg.cols}x${cfg.mode}`
    const sat: 0 | 1 = cfg.mode === 'saturate' ? 1 : 0
    const [t0, t1, t2, t3] = tilesFor(cfg.rows, cfg.cols)
    const e0 = mvm(t0.W, t0.x, sat === 1).acc, e1 = mvm(t1.W, t1.x, sat === 1).acc
    const e2 = mvm(t2.W, t2.x, sat === 1).acc, e3 = mvm(t3.W, t3.x, sat === 1).acc

    it(`R1 ${key}: a held start must not switch banks before the active bank's results are acknowledged (stale-bank route)`, () => {
      // B runs t0 and is consumed; A runs t1 while B (still holding t0) is the load bank.
      // Holding start through A's DONE cycle must neither switch nor lose A's result.
      const s = new Script(cfg.rows, cfg.cols)
      s.reset(3)
      s.mark('r1', () => {
        s.load(t0.W, t0.x); s.push(s.idle(), 3); s.push(s.idle({ start: 1 }))
        s.load(t1.W, t1.x)
        s.push(s.idle(), cfg.cols + 2); s.push(s.idle({ ack: ALL(cfg.rows) })); s.push(s.idle(), 3)
        s.push(s.idle({ start: 1 }))                         // A becomes active (t1)
        s.push(s.idle({ start: 1 }), cfg.cols + 12)          // hold start, no acknowledgement
        s.push(s.idle({ ack: ALL(cfg.rows) }), 2)
        s.push(s.idle(), 4)
      })
      const p = simulate(s, sat)
      const [a, b] = s.marks.get('r1')!
      expect(unsafeSwitches(p, a, b), 'bank switched while the active bank was busy, DONE or holding valid outputs').toEqual([])
      expect(presented(p, a, b, 1, cfg.rows, e0), 'bank B result (tile 0) was never presented with every row valid').toBe(true)
      expect(presented(p, a, b, 0, cfg.rows, e1), 'bank A result (tile 1) was never presented with every row valid').toBe(true)
    })

    it(`R2 ${key}: a start after no reload or a partial reload must be rejected; a full reload is accepted`, () => {
      const s = new Script(cfg.rows, cfg.cols)
      s.reset(3)
      s.load(t0.W, t0.x); s.push(s.idle(), 3); s.push(s.idle({ start: 1 }))            // B runs t0
      s.push(s.idle(), cfg.cols + 3); s.push(s.idle({ ack: ALL(cfg.rows) })); s.push(s.idle(), 3)
      s.load(t1.W, t1.x); s.push(s.idle(), 3); s.push(s.idle({ start: 1 }))            // A runs t1
      s.push(s.idle(), cfg.cols + 3); s.push(s.idle({ ack: ALL(cfg.rows) })); s.push(s.idle(), 3)
      s.mark('noReload', () => s.push(s.idle({ start: 1 }), 8))                        // B: nothing reloaded
      s.mark('partial', () => {
        s.push(s.idle({ wt: 1, row: 0, w: [...t2.W[0]] }))                             // B: one weight row only
        s.push(s.idle(), 2)
        s.push(s.idle({ start: 1 }), 8)
      })
      s.mark('actOnly', () => {
        s.push(s.idle({ act: 1, x: [...t2.x] }))                                       // B: + activations, rows still missing
        s.push(s.idle(), 2)
        s.push(s.idle({ start: 1 }), 8)
      })
      s.mark('full', () => {
        for (let r = 1; r < cfg.rows; r++) s.push(s.idle({ wt: 1, row: r, w: [...t2.W[r]] }))
        s.push(s.idle(), 3)
        s.push(s.idle({ start: 1 }))
        s.push(s.idle(), cfg.cols + 4)
        s.push(s.idle({ ack: ALL(cfg.rows) }), 2)
        s.push(s.idle(), 2)
      })
      const p = simulate(s, sat)
      for (const m of ['noReload', 'partial', 'actOnly']) {
        const [a, b] = s.marks.get(m)!
        expect(toggles(p, a, b), `${m}: start accepted on a bank without a complete fresh reload`).toBe(0)
        expect(p.slice(a, b + 1).some(q => q.lr === 1), `${m}: load_ready asserted for stale data`).toBe(false)
      }
      const [fa, fb] = s.marks.get('full')!
      expect(toggles(p, fa, fb), 'start after a complete reload was not accepted').toBe(1)
      expect(presented(p, fa, fb, 1, cfg.rows, e2), 'bank B result of the complete reload (tile 2) not presented').toBe(true)
    })

    it(`R3 ${key}: acknowledgements outside valid rows must not suppress output_valid`, () => {
      const s = new Script(cfg.rows, cfg.cols)
      const run = (name: string, t: { W: number[][]; x: number[] }, during: (k: number) => number, after: () => void) => {
        s.reset(3)
        s.mark(name, () => {
          s.load(t.W, t.x); s.push(s.idle(), 3); s.push(s.idle({ start: 1 }))
          for (let k = 0; k < cfg.cols + 2; k++) s.push(s.idle({ ack: during(k) }))   // RUNNING … first DONE cycle
          after()
        })
      }
      const drain = () => { s.push(s.idle(), 6); s.push(s.idle({ ack: ALL(cfg.rows) }), 2); s.push(s.idle(), 2) }
      run('ackWhileRunning', t0, k => (k < cfg.cols ? ALL(cfg.rows) : 0), drain)
      run('ackFirstDoneCycle', t1, k => (k === cfg.cols ? ALL(cfg.rows) : 0), drain)
      run('partialEarlyAck', t2, k => (k === 0 ? 1 : 0), drain)
      run('repeatedAck', t3, () => 0, () => {
        s.push(s.idle(), 2)
        s.push(s.idle({ ack: 1 }), 4)                                                  // row 0 four times
        s.push(s.idle(), 4)
        s.push(s.idle({ ack: ALL(cfg.rows) & ~1 }))
        s.push(s.idle(), 3)
      })
      const p = simulate(s, sat)
      const exp: Record<string, number[]> = { ackWhileRunning: e0, ackFirstDoneCycle: e1, partialEarlyAck: e2, repeatedAck: e3 }
      for (const [name, e] of Object.entries(exp)) {
        const [a, b] = s.marks.get(name)!
        expect(presented(p, a, b, 1, cfg.rows, e), `${name}: result was never presented with every row valid`).toBe(true)
      }
      // Repeated row-0 acks: other rows stay valid and stable, row 0 never re-asserts.
      const [a, b] = s.marks.get('repeatedAck')!
      const first = p.findIndex((q, i) => i >= a && i <= b && q.ov === ALL(cfg.rows))
      expect(first).toBeGreaterThan(0)
      let rowZeroCleared = false
      for (let c = first; c <= b; c++) {
        if (!(p[c].ov & 1)) rowZeroCleared = true
        else if (rowZeroCleared) throw new Error(`row 0 output_valid re-asserted at cycle ${c}`)
        if (p[c].dn) expect(p[c].acc, `acc changed while unacknowledged at cycle ${c}`).toEqual(e3)
      }
      expect(rowZeroCleared).toBe(true)
    })
  }
})

// ── R1 (fresh data): the DONE-before-output_valid window is reachable when COLS >= ROWS + 2 ──

describe.skipIf(!SIM)('CP-090 regression — R1 fresh-data switch window (COLS >= ROWS + 2)', () => {
  for (const cfg of [{ rows: 2, cols: 8, mode: 'wrap' }, { rows: 2, cols: 8, mode: 'saturate' }, { rows: 3, cols: 6, mode: 'wrap' }] as const) {
    const key = `${cfg.rows}x${cfg.cols}x${cfg.mode}`
    const sat: 0 | 1 = cfg.mode === 'saturate' ? 1 : 0
    it(`R1 ${key}: a freshly loaded bank held at start must wait for the active bank's acknowledgement`, () => {
      const [t0, t1] = tilesFor(cfg.rows, cfg.cols)
      const e0 = mvm(t0.W, t0.x, sat === 1).acc, e1 = mvm(t1.W, t1.x, sat === 1).acc
      const s = new Script(cfg.rows, cfg.cols)
      s.reset(3)
      s.mark('r1', () => {
        s.load(t0.W, t0.x); s.push(s.idle(), 3); s.push(s.idle({ start: 1 }))   // B active
        s.load(t1.W, t1.x)                                                      // A ready long before B is DONE
        s.push(s.idle({ start: 1 }), cfg.cols + 10)                             // hold start through B's DONE
        s.push(s.idle({ ack: ALL(cfg.rows) }), 2)
        s.push(s.idle({ start: 1 }), 2)
        s.push(s.idle(), cfg.cols + 4)
        s.push(s.idle({ ack: ALL(cfg.rows) }), 2)
        s.push(s.idle(), 3)
      })
      const p = simulate(s, sat)
      const [a, b] = s.marks.get('r1')!
      expect(unsafeSwitches(p, a, b), 'bank switched while the active bank was busy, DONE or holding valid outputs').toEqual([])
      expect(presented(p, a, b, 1, cfg.rows, e0), 'bank B result (tile 0) lost').toBe(true)
      expect(presented(p, a, b, 0, cfg.rows, e1), 'bank A result (tile 1) lost').toBe(true)
    })
  }
})

// ── R4: non-boolean execution flags ─────────────────────────────────────────

describe('CP-090 regression — R4 execution flags must be booleans', () => {
  const records = (ran: unknown, passed: unknown) => HW_REQUIRED_CONFIGS.map(c => ({ ...c, ran, passed, blocker: null, failureKind: null }))
  for (const [label, ran, passed] of [
    ['ran:"false" passed:"false"', 'false', 'false'],
    ['ran:"true" passed:"true"', 'true', 'true'],
    ['ran:1 passed:1', 1, 1],
    ['ran:true passed:"false"', true, 'false'],
  ] as const) {
    it(`six records with ${label} are not PASSED`, () => {
      const a = aggregateHwRuns(records(ran, passed) as any)
      expect(a.status).not.toBe('PASSED')
      expect(a.allPassed).toBe(false)
      expect(a.inconsistencies.join(' ')).toMatch(/boolean/)
      expect(checkStoredAggregate('x', { ...a, status: 'PASSED', allPassed: true }, a).length).toBeGreaterThan(0)
    })
  }
  it('control: six genuine boolean records still PASS', () => {
    expect(aggregateHwRuns(records(true, true) as any).status).toBe('PASSED')
  })
  it('acceptance does not report PASSED for string-flag evidence sections', () => {
    const fake = { runs: records('false', 'false'), rejectedDims: [] }
    const acc = evaluateHardwareAcceptance({
      multiDimRtlEvidence: fake as any, csDbMultiDimRtlEvidence: fake as any,
      csDbGlMultiDimEvidence: fake as any, csDbGlSynthEvidence: fake as any,
    })
    for (const s of ['multiDimRtl', 'csDbMultiDimRtl', 'csDbGlMultiDim', 'csDbGlSynth'] as const)
      expect(acc.sections[s].status, s).not.toBe('PASSED')
    expect(acc.accepted).toBe(false)
  })
})

// ── R5: impossible cycle measurements ───────────────────────────────────────

describe.skipIf(!SIM)('CP-090 regression — R5 impossible cycle measurements are rejected', () => {
  const cfg = { rows: 4, cols: 4, mode: 'wrap' as const }
  let log = ''
  let expected: Array<Array<{ acc: number; ovf: number }>> = []
  const verify = (s: string) => verifyVecTbOutput(s, { rows: 4, cols: 4, saturate: 0, expected })
  const timing = (s: string) => [...s.matchAll(/^RUN_TIMING: run=(\d+) start_edge=(\d+) capture_edge=(\d+)$/gm)].map(m => ({ run: +m[1], s: +m[2], c: +m[3] }))
  const setTiming = (s: string, run: number, start: number, cap: number) =>
    s.replace(new RegExp(`^RUN_TIMING: run=${run} start_edge=\\d+ capture_edge=\\d+$`, 'm'), `RUN_TIMING: run=${run} start_edge=${start} capture_edge=${cap}`)

  it('real 4x4 wrap log verifies (control)', () => {
    const res = runRtlDoubleBufferMultiDim([{ ...cfg, runs: manifestRunsFor(cfg) }])
    const r = res.runs[0]
    expect(r.passed, r.blocker ?? '').toBe(true)
    log = r.simLog
    expected = referenceRowOutputs(manifestRunsFor(cfg), 'wrap')
    expect(verify(log).ok, verify(log).reasons.join('; ')).toBe(true)
  }, 120_000)

  it('a run latency shorter than the compute pipeline is rejected', () => {
    const t = timing(log)[1]
    const v = verify(setTiming(log, 1, t.s, t.s + 1))
    expect(v.ok).toBe(false)
    expect(v.reasons.join(' ')).toMatch(/latency|impossible|minimum/i)
  })
  it('a start before the previous result was captured is rejected', () => {
    const [t0, t1] = timing(log)
    const v = verify(setTiming(log, 1, t0.c - 1, t1.c))
    expect(v.ok).toBe(false)
  })
  it('more overlap cycles than compute cycles is rejected', () => {
    const runs = timing(log).length
    const v = verify(log.replace(/^OVERLAP_CYCLES: \d+$/m, `OVERLAP_CYCLES: ${runs * 4 + 1}`))
    expect(v.ok).toBe(false)
    expect(v.reasons.join(' ')).toMatch(/OVERLAP/)
  })
  it('a first start earlier than one complete load is rejected', () => {
    const t = timing(log)[0]
    const v = verify(setTiming(log, 0, 1, t.c))
    expect(v.ok).toBe(false)
  })
  it('clock edges fewer than the runs could possibly need are rejected', () => {
    const runs = timing(log).length
    const tiny = log.replace(/^CLOCK_EDGES: \d+$/m, `CLOCK_EDGES: ${runs}`).replace(/^FREE_CYC: \d+$/m, `FREE_CYC: ${runs}`)
    expect(verify(tiny).ok).toBe(false)
  })
})

// ── R6: synthesis measurements derived from preserved log + netlist ─────────

describe.skipIf(!SIM_SYNTH)('CP-090 regression — R6 synthesis measurements are derived, not trusted', () => {
  let synth: any = null
  const accept = (s: any) => evaluateHardwareAcceptance({
    multiDimRtlEvidence: notRunMultiDimResult(), csDbMultiDimRtlEvidence: notRunMultiDimResult(),
    csDbGlMultiDimEvidence: notRunGlMultiDimResult(), csDbGlSynthEvidence: s,
  }).sections.csDbGlSynth.status
  const clone = () => JSON.parse(JSON.stringify(synth))
  const sha = (t: string) => require('crypto').createHash('sha256').update(t).digest('hex')

  it('genuine synthesis of all six configurations PASSES (control)', () => {
    synth = runRtlCsDbGlSynth([...HW_REQUIRED_CONFIGS])
    expect(synth.aggregate.status).toBe('PASSED')
    expect(accept(synth)).toBe('PASSED')
  }, 300_000)

  it('a stored cell count that the preserved log does not report is rejected', () => {
    const s = clone(); s.runs[0].totalCells += 1
    expect(accept(s)).not.toBe('PASSED')
  })
  it('a stored Yosys version that the preserved log does not report is rejected', () => {
    const s = clone(); s.runs[1].yosysVersion = 'Yosys 0.0 (forged)'
    expect(accept(s)).not.toBe('PASSED')
  })
  it('a rewritten log whose cell count disagrees with the preserved netlist is rejected', () => {
    const s = clone()
    const r = s.runs[0]
    const forged = String(r.synthLog).replace(new RegExp(`\\b${r.totalCells} cells\\b`, 'g'), `${r.totalCells + 100} cells`)
    expect(forged).not.toBe(r.synthLog)
    r.synthLog = forged; r.synthLogHash = sha(forged); r.totalCells += 100
    expect(accept(s)).not.toBe('PASSED')
  })
  it('the netlist itself is preserved and re-hashes to rawNetlistHash', () => {
    const r = synth.runs[0]
    expect(typeof H.decodePreservedNetlist).toBe('function')
    const text: string = H.decodePreservedNetlist(r.netlist)
    expect(sha(text)).toBe(r.rawNetlistHash)
    expect(r.derivedFromNetlist?.flopBits).toBeGreaterThan(0)
  })
})

// ── R7: independent protocol assertions ─────────────────────────────────────

describe.skipIf(!SIM)('CP-090 regression — R7 protocol correctness is asserted independently', () => {
  it('an independent port-level protocol checker exists', () => {
    expect(typeof C.checkCsDbProtocol).toBe('function')
  })
  it('RTL trace evidence carries a passing independent protocol verdict and no design hazards', () => {
    const res = hw.runCsDbTraceVerification('rtl', [{ rows: 4, cols: 4, mode: 'wrap' }])
    const r: any = res.runs[0]
    expect(r.passed, r.blocker ?? '').toBe(true)
    expect(r.hazards).toEqual([])
    expect(r.protocol?.ok).toBe(true)
    expect(r.protocol?.violations).toEqual([])
    expect(r.protocol?.counts?.runsVerified).toBeGreaterThan(5)
  }, 120_000)
})

// ── R8: overflow under the fresh-buffer contract ────────────────────────────

describe.skipIf(!SIM)('CP-090 regression — R8 overflow reloads every run', () => {
  it('every computation of the overflow run is preceded by a complete fresh reload', () => {
    const res = hw.runCsDbOverflowVerification('rtl', ['wrap'], RTL_DIR, 8)
    const r: any = res.runs[0]
    expect(r.ran).toBe(true)
    expect(r.measuredLoads?.starts).toBeGreaterThanOrEqual(8)
    expect(r.measuredLoads?.completeReloads).toBe(r.measuredLoads?.starts)
    expect(r.measuredLoads?.startsWithoutReload).toBe(0)
  }, 120_000)
})
