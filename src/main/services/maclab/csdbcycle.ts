/**
 * W-07 CP-089 / CP-090 — register-accurate, clock-stepped software model of
 * goga_double_buffer_accelerator, a closed-loop stimulus driver, and exact
 * software-versus-RTL event-trace verification.
 *
 * Unlike the CP-076 `clockSteppedDoubleBufferMvm` (whose cycle numbers are derived
 * from formulas and whose results come from the BigInt reference), this model holds
 * every architectural register of the RTL (both banks' FSM state, column counter,
 * weight/activation memories and loaded flags, MAC accumulators and sticky overflow
 * flags, output_valid/row_acked/done_prev/done_d1, the bank-select register and the
 * free-running counter) and advances them one rising edge at a time with the same
 * next-state equations as the RTL. Results are produced by stepping the MAC, never
 * copied from a reference.
 *
 * Verification flow (per configuration):
 *   1. A closed-loop driver runs scenario segments against the SW model, observing
 *      only port-level outputs (as a testbench would), and records the per-cycle
 *      input vector it applied (the stimulus).
 *   2. The RTL (or gate-level netlist) replays exactly that stimulus in
 *      csdb_trace_tb.sv, which prints one TRACE line per cycle.
 *   3. Every field of every cycle is compared with the SW model's trace.
 *   4. Every captured result is compared with an independent, timing-free BigInt
 *      functional model of what each bank holds.
 *
 * This module performs no file-system or toolchain access.
 * No hardware latency, throughput, power or silicon area is claimed.
 */

import crypto from 'crypto'
import { checkCsDbProtocol, PROTOCOL_REQUIRED_COVERAGE, protocolCoverageGaps, type ProtocolReport, type ProtocolCounts } from './csdbprotocol'

export { checkCsDbProtocol, PROTOCOL_REQUIRED_COVERAGE, PROTOCOL_MIN_COVERAGE, protocolCoverageGaps, protocolCounterIssues } from './csdbprotocol'
export type { ProtocolReport, ProtocolCounts, ProtocolInput, ProtocolPost } from './csdbprotocol'

export const CSDB_CYCLE_MODEL_VERSION = 'cp091-1'

/**
 * CP-090: optional re-enabling of the CP-089 RTL defects, for negative testing only.
 * Each fault restores one corrected behaviour exactly as goga_*.sv behaved at 85a7b02.
 * The verified model (no faults) is what the RTL is compared with.
 */
export interface CsDbModelFaults {
  /** P1: switch_ok omits DONE (a start is accepted in the DONE-before-output_valid cycle). */
  switchInDone?: boolean
  /** P2: loaded flags never clear (a bank stays READY on consumed data). */
  staleReady?: boolean
  /** P3: ack is accepted for any row in any state (premature ack suppresses output_valid). */
  ackAnyRow?: boolean
  /** Pre-CP-090-fix retention: clear on EVERY IDLE cycle with acc_retain=0 (depends on reload time). */
  idleWindowClear?: boolean
}

const I32_MIN = -2147483648
const I32_MAX = 2147483647
const I8_MIN = -128
const I8_MAX = 127

/** FSM encoding — identical to goga_mac_controller.state_t. */
export const CSDB_FSM_NAMES = ['IDLE', 'LOADING', 'READY', 'RUNNING', 'DONE'] as const
type Fsm = 0 | 1 | 2 | 3 | 4
const IDLE: Fsm = 0, LOADING: Fsm = 1, READY: Fsm = 2, RUNNING: Fsm = 3, DONE: Fsm = 4

/** Smallest and largest dimensions the trace model supports ($clog2 must be ≥ 1). */
export const CSDB_TRACE_MIN_DIM = 2
export const CSDB_TRACE_MAX_DIM = 8
/** Upper bound on stimulus length (csdb_trace_tb.sv MAX_CYCLES). */
export const CSDB_TRACE_MAX_CYCLES = 4096

export interface CycleInputs {
  rst_n: 0 | 1
  wt_wr_en: 0 | 1
  wt_wr_row: number
  wt_wr_data: number[]
  act_wr_en: 0 | 1
  act_wr_data: number[]
  start: 0 | 1
  acc_retain: 0 | 1
  /** Per-row acknowledge bit mask. */
  ack: number
}

/** Values sampled after inputs settle, before the rising edge (RTL-internal probes). */
export interface TracePre {
  /** Bank A / bank B controller state before the edge. */
  sa: number; sb: number
  /** Gated weight / activation write enables of bank A and bank B (what the edge will latch). */
  wa: 0 | 1; wb: 0 | 1; xa: 0 | 1; xb: 0 | 1
  /** do_switch: start accepted this cycle. */
  ds: 0 | 1
}

/** Port values sampled just after the rising edge. */
export interface TracePost {
  ab: 0 | 1; lr: 0 | 1; sok: 0 | 1; bz: 0 | 1; dn: 0 | 1
  ov: number; of: number; fc: number; acc: number[]
}

export interface TraceRecord extends TracePost { c: number; pre: TracePre }

interface Bank {
  state: Fsm; colCnt: number
  mem: number[][]; rowLoaded: boolean[]
  amem: number[]; actLoaded: boolean
  acc: number[]; ovf: boolean[]
  ov: boolean[]; rowAcked: boolean[]
  donePrev: boolean; doneD1: boolean
  /** CP-090: controller was IDLE on the previous cycle (retention decision only on IDLE entry). */
  idleD: boolean
}

function clog2(n: number): number { let b = 0; while ((1 << b) < n) b++; return b }

function isInt(v: unknown): v is number { return typeof v === 'number' && Number.isInteger(v) }

function assertInt8(label: string, v: unknown): void {
  if (!isInt(v) || v < I8_MIN || v > I8_MAX) throw new Error(`${label}=${String(v)} is not an INT8 integer`)
}

/** Signed INT8×INT8 multiply-accumulate step, exactly as goga_mac.sv (same overflow_now and clamp rule). */
export function rtlMacStep(acc: number, a: number, b: number, saturate: boolean): { acc: number; ovfNow: boolean } {
  const prod = a * b
  const sum = (acc + prod) | 0
  const ovfNow = ((acc < 0) === (prod < 0)) && ((sum < 0) !== (acc < 0))
  if (!ovfNow) return { acc: sum, ovfNow }
  return { acc: saturate ? (acc < 0 ? I32_MIN : I32_MAX) : sum, ovfNow }
}

function resetBank(rows: number, cols: number): Bank {
  return {
    state: IDLE, colCnt: 0,
    mem: Array.from({ length: rows }, () => Array(cols).fill(0)), rowLoaded: Array(rows).fill(false),
    amem: Array(cols).fill(0), actLoaded: false,
    acc: Array(rows).fill(0), ovf: Array(rows).fill(false),
    ov: Array(rows).fill(false), rowAcked: Array(rows).fill(false),
    donePrev: false, doneD1: false, idleD: true,
  }
}

interface BankIn { wt: boolean; act: boolean; start: boolean; retain: boolean; ack: number }

/**
 * Register-accurate SW model of goga_double_buffer_accelerator (two goga_accelerator banks).
 * `step()` applies one cycle's inputs and advances one rising edge.
 */
export class CsDbCycleModel {
  readonly rows: number
  readonly cols: number
  readonly saturate: boolean
  private a!: Bank
  private b!: Bank
  private ab: 0 | 1 = 0
  private fc = 0
  private readonly cntMask: number
  private readonly colsMinus1: number
  readonly faults: Readonly<CsDbModelFaults>

  constructor(rows: number, cols: number, saturate: boolean, faults: CsDbModelFaults = {}) {
    for (const [k, v] of [['rows', rows], ['cols', cols]] as const) {
      if (!isInt(v) || v < CSDB_TRACE_MIN_DIM || v > CSDB_TRACE_MAX_DIM)
        throw new Error(`CsDbCycleModel: ${k}=${String(v)} is not a supported integer in [${CSDB_TRACE_MIN_DIM},${CSDB_TRACE_MAX_DIM}]`)
    }
    if (typeof saturate !== 'boolean') throw new Error('CsDbCycleModel: saturate must be boolean')
    this.rows = rows; this.cols = cols; this.saturate = saturate
    this.faults = Object.freeze({ ...faults })
    this.cntMask = (1 << clog2(cols)) - 1
    this.colsMinus1 = (cols - 1) & this.cntMask
    this.resetRegs()
  }

  private resetRegs(): void {
    this.a = resetBank(this.rows, this.cols)
    this.b = resetBank(this.rows, this.cols)
    this.ab = 0
    this.fc = 0
  }

  validateInputs(i: CycleInputs): void {
    if (!i || typeof i !== 'object') throw new Error('cycle inputs must be an object')
    for (const k of ['rst_n', 'wt_wr_en', 'act_wr_en', 'start', 'acc_retain'] as const) {
      if (i[k] !== 0 && i[k] !== 1) throw new Error(`input ${k}=${String(i[k])} is not 0 or 1`)
    }
    if (!isInt(i.wt_wr_row) || i.wt_wr_row < 0 || i.wt_wr_row >= this.rows)
      throw new Error(`input wt_wr_row=${String(i.wt_wr_row)} is outside [0,${this.rows - 1}]`)
    if (!isInt(i.ack) || i.ack < 0 || i.ack >= (1 << this.rows))
      throw new Error(`input ack=${String(i.ack)} is not a ${this.rows}-bit mask`)
    for (const [label, arr] of [['wt_wr_data', i.wt_wr_data], ['act_wr_data', i.act_wr_data]] as const) {
      if (!Array.isArray(arr) || arr.length !== this.cols) throw new Error(`input ${label} must have ${this.cols} entries`)
      arr.forEach((v, j) => assertInt8(`${label}[${j}]`, v))
    }
  }

  private comb(k: Bank, i: BankIn) {
    const busy = k.state === RUNNING, done = k.state === DONE, idle = k.state === IDLE
    const pend = k.ov.some(Boolean)
    // CP-090 P2: an accepted start (READY && start) consumes freshness; writes in that cycle are not accepted.
    const startAccept = i.start && k.state === READY
    const blockInAccept = startAccept && !this.faults.staleReady
    const wtG = i.wt && !busy && !pend && !blockInAccept
    const actG = i.act && !busy && !pend && !blockInAccept
    const wtLoaded = k.rowLoaded.every(Boolean)
    let ackAll = k.doneD1
    for (let r = 0; r < this.rows && ackAll; r++) if (k.ov[r] && !((i.ack >> r) & 1)) ackAll = false
    let next: Fsm = k.state
    switch (k.state) {
      case IDLE: if (wtLoaded || k.actLoaded) next = LOADING; break
      case LOADING: if (wtLoaded && k.actLoaded) next = READY; break
      case READY: if (i.start) next = RUNNING; break
      case RUNNING: if (k.colCnt === this.colsMinus1) next = DONE; break
      case DONE: if (ackAll) next = IDLE; break
    }
    // CP-090 P2: the clear decision is taken only in the first IDLE cycle after DONE.
    const clr = idle && !i.retain && (!k.idleD || !!this.faults.idleWindowClear)
    return { busy, done, idle, wtG, actG, next, clr, consume: startAccept && !this.faults.staleReady }
  }

  private advance(k: Bank, i: BankIn, c: ReturnType<CsDbCycleModel['comb']>, row: number, wd: number[], ad: number[]): Bank {
    const n: Bank = {
      state: c.next,
      colCnt: c.busy ? (k.colCnt + 1) & this.cntMask : 0,
      mem: k.mem.map(r => [...r]), rowLoaded: [...k.rowLoaded],
      amem: [...k.amem], actLoaded: k.actLoaded,
      acc: [...k.acc], ovf: [...k.ovf],
      ov: [...k.ov], rowAcked: (k.donePrev && !c.done) ? Array(this.rows).fill(false) : [...k.rowAcked],
      donePrev: c.done, doneD1: c.done, idleD: c.idle,
    }
    if (c.consume) { n.rowLoaded = Array(this.rows).fill(false); n.actLoaded = false }
    else {
      if (c.wtG) { n.mem[row] = [...wd]; n.rowLoaded[row] = true }
      if (c.actG) { n.amem = [...ad]; n.actLoaded = true }
    }
    for (let r = 0; r < this.rows; r++) {
      if (c.clr) { n.acc[r] = 0; n.ovf[r] = false }
      else if (c.busy) {
        const s = rtlMacStep(k.acc[r], k.mem[r][k.colCnt], k.amem[k.colCnt], this.saturate)
        n.acc[r] = s.acc; n.ovf[r] = k.ovf[r] || s.ovfNow
      }
      // CP-090 P3: an acknowledgement is accepted only for a valid row.
      if (((i.ack >> r) & 1) && (k.ov[r] || this.faults.ackAnyRow)) { n.ov[r] = false; n.rowAcked[r] = true }
      else if (c.done && !k.rowAcked[r]) n.ov[r] = true
    }
    return n
  }

  private mask(v: boolean[]): number { return v.reduce((m, b, r) => m | (b ? 1 << r : 0), 0) }

  /** Port values as seen now (post-edge). */
  post(): TracePost {
    const act = this.ab ? this.b : this.a
    const load = this.ab ? this.a : this.b
    const bz = act.state === RUNNING
    const pend = act.ov.some(Boolean)
    const dn = act.state === DONE && !this.faults.switchInDone
    return {
      ab: this.ab, lr: load.state === READY ? 1 : 0, sok: !bz && !dn && !pend ? 1 : 0,
      bz: bz ? 1 : 0, dn: act.state === DONE ? 1 : 0,
      ov: this.mask(act.ov), of: this.mask(act.ovf), fc: this.fc, acc: [...act.acc],
    }
  }

  /** Apply one cycle of inputs and advance one rising edge. */
  step(i: CycleInputs): { pre: TracePre; post: TracePost } {
    this.validateInputs(i)
    if (!i.rst_n) this.resetRegs()            // asynchronous, active-low reset
    const ab = this.ab
    const A = this.a, B = this.b
    const actBank = ab ? B : A
    // CP-090 P1: switch only when the active transaction is complete (not busy, not DONE, nothing pending).
    const sok = actBank.state !== RUNNING && (actBank.state !== DONE || !!this.faults.switchInDone) && !actBank.ov.some(Boolean)
    const lr = (ab ? A : B).state === READY
    const ds = !!i.start && lr && sok
    // CP-090: acc_retain reaches both banks.
    const retA = !!i.acc_retain
    const retB = !!i.acc_retain
    const ia: BankIn = { wt: !!i.wt_wr_en && ab === 1, act: !!i.act_wr_en && ab === 1, start: ds && ab === 1, retain: retA, ack: ab ? 0 : i.ack }
    const ib: BankIn = { wt: !!i.wt_wr_en && ab === 0, act: !!i.act_wr_en && ab === 0, start: ds && ab === 0, retain: retB, ack: ab ? i.ack : 0 }
    const ca = this.comb(A, ia), cb = this.comb(B, ib)
    const pre: TracePre = {
      sa: A.state, sb: B.state,
      wa: ca.wtG ? 1 : 0, wb: cb.wtG ? 1 : 0, xa: ca.actG ? 1 : 0, xb: cb.actG ? 1 : 0, ds: ds ? 1 : 0,
    }
    if (i.rst_n) {
      this.a = this.advance(A, ia, ca, i.wt_wr_row, i.wt_wr_data, i.act_wr_data)
      this.b = this.advance(B, ib, cb, i.wt_wr_row, i.wt_wr_data, i.act_wr_data)
      this.ab = ds ? (ab ? 0 : 1) : ab
      this.fc = (this.fc + 1) >>> 0
    }
    return { pre, post: this.post() }
  }
}

// ── Independent timing-free functional reference (BigInt) ────────────────────

const B_I32_MIN = -2147483648n, B_I32_MAX = 2147483647n

/** Step-wise BigInt accumulation of one tile onto {acc, ovf} — wrap or saturate, column order. */
export function bigAccumulate(
  state: { acc: bigint[]; ovf: boolean[] }, W: number[][], x: number[], saturate: boolean,
): { acc: bigint[]; ovf: boolean[] } {
  const acc = [...state.acc], ovf = [...state.ovf]
  for (let r = 0; r < W.length; r++) {
    for (let c = 0; c < x.length; c++) {
      let s = acc[r] + BigInt(W[r][c]) * BigInt(x[c])
      if (s > B_I32_MAX || s < B_I32_MIN) {
        ovf[r] = true
        s = saturate ? (s > B_I32_MAX ? B_I32_MAX : B_I32_MIN) : BigInt.asIntN(32, s)
      }
      acc[r] = s
    }
  }
  return { acc, ovf }
}

// ── Closed-loop driver and scenario segments ─────────────────────────────────

export interface TraceTile { name: string; W: number[][]; x: number[] }

export interface TraceCapture {
  segment: string
  /** Bank that produced the result (0 = A, 1 = B). */
  bank: 0 | 1
  /** Cycle at which output_valid was first observed. */
  cycle: number
  acc: number[]
  ovf: number
  expectedAcc: number[]
  expectedOvf: number
}

export interface SegmentEvents {
  segment: string
  firstCycle: number
  lastCycle: number
}

export interface CsDbTracePlan {
  modelVersion: string
  rows: number; cols: number; saturate: 0 | 1
  stimulus: CycleInputs[]
  trace: TraceRecord[]
  captures: TraceCapture[]
  segments: SegmentEvents[]
  /** Protocol hazards the model observed (CP-090: must be empty — the RTL is corrected). */
  hazards: string[]
  /** CP-090: the independent protocol checker's verdict on the SW model's own trace. */
  modelProtocol: ProtocolReport
  /** CP-090: protocol coverage counters the hardware trace must reach (non-zero). */
  requiredCoverage: Array<keyof ProtocolCounts>
}

interface SegmentOpts {
  name: string
  tiles: TraceTile[]
  retain?: 0 | 1
  ackDelay?: number
  partialAck?: boolean
  /** Acknowledge row 0 three times before the other rows (repeated acknowledgements). */
  repeatedAck?: boolean
  /** Hold start from load completion until the switch fires (exercises switch_ok backpressure). */
  aggressiveStart?: boolean
  /** Assert start during the first tile's load (bank not READY — must be ignored). */
  startDuringFirstLoad?: boolean
  /** Premature acknowledgements: every row while computing, every row in the DONE cycle before
   *  output_valid registers, or row 0 only while computing. All must be ignored. */
  earlyAck?: 'running' | 'firstDone' | 'partialRunning'
  /** Drive a (junk) weight write in the cycle the start is accepted — it must not be accepted. */
  writeInAcceptCycle?: boolean
  /** CP-091: write the activation vector in the same cycle as weight row 0 (ROWS-cycle reload). */
  simultaneous?: boolean
}

class TraceDriver {
  readonly model: CsDbCycleModel
  readonly stimulus: CycleInputs[] = []
  readonly trace: TraceRecord[] = []
  readonly captures: TraceCapture[] = []
  readonly segments: SegmentEvents[] = []
  readonly hazards: string[] = []
  private obs: TracePost
  private bankMem: Array<{ W: number[][]; x: number[] }> = []
  private bankAcc: Array<{ acc: bigint[]; ovf: boolean[] }> = []
  /** Rows / activation accepted into each bank since its last start (freshness of its data). */
  private fresh: Array<{ rows: Set<number>; act: boolean }> = []
  private segName = 'reset'
  private readonly all: number
  /** CP-090: bank whose retention decision falls in the next cycle (first IDLE cycle after DONE). */
  private decideNext: 0 | 1 | null = null

  constructor(readonly rows: number, readonly cols: number, readonly saturate: boolean) {
    this.model = new CsDbCycleModel(rows, cols, saturate)
    this.obs = this.model.post()
    this.all = (1 << rows) - 1
    this.clearIntent()
  }

  private clearIntent(): void {
    const zW = () => Array.from({ length: this.rows }, () => Array(this.cols).fill(0))
    this.bankMem = [{ W: zW(), x: Array(this.cols).fill(0) }, { W: zW(), x: Array(this.cols).fill(0) }]
    this.bankAcc = [0, 1].map(() => ({ acc: Array(this.rows).fill(0n), ovf: Array(this.rows).fill(false) }))
    this.fresh = [0, 1].map(() => ({ rows: new Set<number>(), act: false }))
    this.decideNext = null
  }

  idle(): CycleInputs {
    return {
      rst_n: 1, wt_wr_en: 0, wt_wr_row: 0, wt_wr_data: Array(this.cols).fill(0),
      act_wr_en: 0, act_wr_data: Array(this.cols).fill(0), start: 0, acc_retain: 0, ack: 0,
    }
  }

  /** Apply one cycle; maintain the timing-free intent model from the observed handshake. */
  cycle(inp: CycleInputs): TracePost {
    const before = this.obs
    const { pre, post } = this.model.step(inp)
    const c = this.stimulus.length
    this.stimulus.push(inp)
    this.trace.push({ c, ...post, pre })
    if (!inp.rst_n) this.clearIntent()
    else {
      // CP-090 P2: retention is decided in the bank's first IDLE cycle (seen at the ports as
      // the cycle after active_done fell); acc_retain at any other time does not matter.
      if (this.decideNext !== null) {
        if (!inp.acc_retain) this.bankAcc[this.decideNext] = { acc: Array(this.rows).fill(0n), ovf: Array(this.rows).fill(false) }
        this.decideNext = null
      }
      if (before.dn === 1 && post.dn === 0) this.decideNext = before.ab
      const loadBank = before.ab ? 0 : 1
      // Intent follows what each bank's buffer actually accepted (gated write enables).
      const wAcc = loadBank === 0 ? pre.wa : pre.wb
      const xAcc = loadBank === 0 ? pre.xa : pre.xb
      if (inp.wt_wr_en && wAcc) { this.bankMem[loadBank].W[inp.wt_wr_row] = [...inp.wt_wr_data]; this.fresh[loadBank].rows.add(inp.wt_wr_row) }
      if (inp.act_wr_en && xAcc) { this.bankMem[loadBank].x = [...inp.act_wr_data]; this.fresh[loadBank].act = true }
      if (pre.ds) {
        const activeState = before.ab ? pre.sb : pre.sa
        if (activeState === DONE) this.hazards.push(
          `${this.segName}: SWITCH-BEFORE-OUTPUT-VALID — start accepted at cycle ${c} while the active bank was DONE ` +
          `with results not yet acknowledged`)
        const f = this.fresh[loadBank]
        if (f.rows.size !== this.rows || !f.act) this.hazards.push(
          `${this.segName}: STALE-READY — start accepted at cycle ${c} on a bank that received ${f.rows.size}/${this.rows} weight rows ` +
          `and ${f.act ? 1 : 0}/1 activation writes since its last computation`)
        if ((inp.wt_wr_en && wAcc) || (inp.act_wr_en && xAcc)) this.hazards.push(
          `${this.segName}: WRITE-IN-ACCEPT-CYCLE — a buffer write was accepted at cycle ${c} as the start was accepted`)
        this.fresh[loadBank] = { rows: new Set<number>(), act: false }
        this.bankAcc[loadBank] = bigAccumulate(this.bankAcc[loadBank], this.bankMem[loadBank].W, this.bankMem[loadBank].x, this.saturate)
      }
    }
    this.obs = post
    if (this.stimulus.length > CSDB_TRACE_MAX_CYCLES)
      throw new Error(`trace stimulus exceeds ${CSDB_TRACE_MAX_CYCLES} cycles`)
    return post
  }

  reset(n: number, opts: { writes?: TraceTile; start?: boolean } = {}): void {
    for (let k = 0; k < n; k++) {
      const inp = { ...this.idle(), rst_n: 0 as const }
      if (opts.writes) {
        inp.wt_wr_en = 1; inp.wt_wr_row = k % this.rows; inp.wt_wr_data = [...opts.writes.W[k % this.rows]]
        inp.act_wr_en = 1; inp.act_wr_data = [...opts.writes.x]
      }
      if (opts.start) inp.start = 1
      this.cycle(inp)
    }
  }

  private capture(seg: string, bank: 0 | 1): void {
    const exp = this.bankAcc[bank]
    if (this.obs.ov !== this.all) this.hazards.push(`${seg}: OUTPUT-VALID-SUPPRESSED — output_valid=${this.obs.ov} when the result was presented`)
    this.captures.push({
      segment: seg, bank, cycle: this.stimulus.length - 1, acc: [...this.obs.acc], ovf: this.obs.of,
      expectedAcc: exp.acc.map(Number), expectedOvf: exp.ovf.reduce((m, b, r) => m | (b ? 1 << r : 0), 0),
    })
  }

  /** Run one closed-loop segment. Observes only port outputs, like a testbench. */
  segment(o: SegmentOpts): void {
    const first = this.stimulus.length
    this.segName = o.name
    const retain = o.retain ?? 0
    const ackDelay = o.ackDelay ?? 0
    const jobs = o.tiles
    let ji = 0                // next job to load/start
    let loadStep = -1         // -1 = not loading
    let awaitingStart = false
    let startedJobs = 0
    let firstLoad = true
    const pendingBanks: Array<0 | 1> = []
    let consumer: 'wait' | 'delay' | 'partial' | 'repeat' | 'drain' = 'wait'
    let delayLeft = 0
    let partialLeft = 0
    let captured = 0
    let guard = 0

    while (captured < jobs.length) {
      if (++guard > 3000) throw new Error(`segment ${o.name} did not complete (job ${ji}/${jobs.length}, started ${startedJobs}, captured ${captured}, consumer ${consumer}, awaitingStart ${awaitingStart}, pending ${pendingBanks.length}, obs ${JSON.stringify({ ...this.obs, acc: undefined })})`)
      const inp = { ...this.idle(), acc_retain: retain }
      const obs = this.obs

      // Loader.
      if (!awaitingStart && loadStep < 0 && ji < jobs.length && startedJobs === ji) loadStep = 0
      if (loadStep >= 0) {
        const tile = jobs[ji]
        if (loadStep < this.rows) {
          inp.wt_wr_en = 1; inp.wt_wr_row = loadStep; inp.wt_wr_data = [...tile.W[loadStep]]
          if (o.simultaneous && loadStep === 0) { inp.act_wr_en = 1; inp.act_wr_data = [...tile.x] }
          if (o.startDuringFirstLoad && firstLoad) inp.start = 1
          loadStep++
          if (o.simultaneous && loadStep === this.rows) { loadStep = -1; awaitingStart = true; firstLoad = false }
        } else {
          inp.act_wr_en = 1; inp.act_wr_data = [...tile.x]
          if (o.startDuringFirstLoad && firstLoad) inp.start = 1
          loadStep = -1; awaitingStart = true; firstLoad = false
        }
      } else if (awaitingStart) {
        if (o.aggressiveStart) inp.start = 1          // held through every switch_ok=0 cycle
        else if (obs.lr && obs.sok && consumer === 'wait' && pendingBanks.length === 0) {
          inp.start = 1
          if (o.writeInAcceptCycle) { inp.wt_wr_en = 1; inp.wt_wr_row = 0; inp.wt_wr_data = Array(this.cols).fill(I8_MAX) }
        }
      }

      // Premature acknowledgements (must be ignored by the hardware).
      if (consumer === 'wait' && pendingBanks.length > 0) {
        if (o.earlyAck === 'running' && obs.bz) inp.ack = this.all
        if (o.earlyAck === 'partialRunning' && obs.bz) inp.ack = 1
        if (o.earlyAck === 'firstDone' && obs.dn && obs.ov === 0) inp.ack = this.all
      }

      // Consumer.
      if (consumer === 'wait' && obs.ov !== 0) {
        const bank = pendingBanks.shift()
        if (bank === undefined) throw new Error(`segment ${o.name}: output_valid without a started job`)
        this.capture(o.name, bank)
        consumer = 'delay'; delayLeft = ackDelay
      }
      if (consumer === 'delay') {
        if (delayLeft > 0) delayLeft--
        else if (o.repeatedAck) { inp.ack = 1; consumer = 'repeat'; partialLeft = 2 }
        else if (o.partialAck) { inp.ack = 1; consumer = 'partial'; partialLeft = 2 }
        else { inp.ack = this.all; consumer = 'drain' }
      } else if (consumer === 'repeat') {
        if (partialLeft > 0) { inp.ack = 1; partialLeft-- }        // row 0 again: already acknowledged
        else { inp.ack = this.all & ~1; consumer = 'drain' }
      } else if (consumer === 'partial') {
        if (partialLeft > 0) partialLeft--
        else { inp.ack = this.all & ~1; consumer = 'drain' }
      } else if (consumer === 'drain' && obs.ov === 0) {
        consumer = 'wait'; captured++
      }

      const before = obs
      this.cycle(inp)
      if (this.trace[this.trace.length - 1].pre.ds) {
        if (!awaitingStart) throw new Error(`segment ${o.name}: start accepted at cycle ${this.stimulus.length - 1} while the driver was not requesting one`)
        pendingBanks.push(before.ab ? 0 : 1)
        awaitingStart = false; startedJobs++; ji++
      }
    }
    for (let k = 0; k < 2; k++) this.cycle({ ...this.idle(), acc_retain: retain })
    this.segments.push({ segment: o.name, firstCycle: first, lastCycle: this.stimulus.length - 1 })
  }

  private waitFor(cond: () => boolean, what: string, inp: () => CycleInputs = () => this.idle()): void {
    let g = 0
    while (!cond()) { this.cycle(inp()); if (++g > 80) throw new Error(`${this.segName}: ${what} never happened`) }
  }

  /** Hold start for n cycles; the hardware must not accept it (stale or partial load). */
  private holdStartRejected(n: number): void {
    for (let k = 0; k < n; k++) {
      this.cycle({ ...this.idle(), start: 1 })
      if (this.trace[this.trace.length - 1].pre.ds) this.hazards.push(`${this.segName}: STALE-START-ACCEPTED at cycle ${this.stimulus.length - 1}`)
    }
  }

  /**
   * CP-090 P2: after two consumed computations, the load bank holds consumed data. Starts after
   * no reload, after one weight row, and after one weight row + the activations must all be
   * rejected; completing the reload makes the bank READY and the start is accepted.
   */
  staleAndPartialReload(t0: TraceTile, t1: TraceTile, t2: TraceTile): void {
    this.segment({ name: 'stale-reload-setup', tiles: [t0, t1] })
    const first = this.stimulus.length
    this.segName = 'stale-and-partial-reload-rejected'
    this.holdStartRejected(6)                                                   // no reload at all
    this.cycle({ ...this.idle(), wt_wr_en: 1, wt_wr_row: 0, wt_wr_data: [...t2.W[0]] })
    this.cycle(this.idle()); this.cycle(this.idle())
    this.holdStartRejected(6)                                                   // one weight row
    this.cycle({ ...this.idle(), act_wr_en: 1, act_wr_data: [...t2.x] })
    this.cycle(this.idle()); this.cycle(this.idle())
    this.holdStartRejected(6)                                                   // row 0 + activations
    for (let r = 1; r < this.rows; r++) this.cycle({ ...this.idle(), wt_wr_en: 1, wt_wr_row: r, wt_wr_data: [...t2.W[r]] })
    this.waitFor(() => !!(this.obs.lr && this.obs.sok), 'complete reload READY')
    const bank: 0 | 1 = this.obs.ab ? 0 : 1
    this.cycle({ ...this.idle(), start: 1 })
    if (!this.trace[this.trace.length - 1].pre.ds) throw new Error(`${this.segName}: start after a complete reload was not accepted`)
    this.waitFor(() => this.obs.ov !== 0, 'output_valid')
    this.capture(this.segName, bank)
    this.cycle({ ...this.idle(), ack: this.all })
    this.waitFor(() => this.obs.dn === 0, 'DONE exit')
    this.cycle(this.idle()); this.cycle(this.idle())
    this.segments.push({ segment: this.segName, firstCycle: first, lastCycle: this.stimulus.length - 1 })
  }

  /**
   * CP-090 P2: retention is independent of buffer freshness. Bank B's run is acknowledged with
   * acc_retain=1 (retain decided), then acc_retain is held 0 for the rest of the segment while
   * bank A computes and bank B is reloaded slowly. B's next run must accumulate onto its
   * retained result; it is then acknowledged with acc_retain=0 and clears.
   */
  retainDecisionIndependentOfReload(t0: TraceTile, t1: TraceTile, t2: TraceTile): void {
    const first = this.stimulus.length
    this.segName = 'retain-decided-at-done-exit'
    const R = (ret: 0 | 1, o: Partial<CycleInputs> = {}): CycleInputs => ({ ...this.idle(), acc_retain: ret, ...o })
    const startNow = (ret: 0 | 1): 0 | 1 => {
      this.waitFor(() => !!(this.obs.lr && this.obs.sok), 'load bank READY', () => R(ret))
      const bank: 0 | 1 = this.obs.ab ? 0 : 1
      this.cycle(R(ret, { start: 1 }))
      if (!this.trace[this.trace.length - 1].pre.ds) throw new Error(`${this.segName}: start was not accepted`)
      return bank
    }
    for (let r = 0; r < this.rows; r++) this.cycle(R(1, { wt_wr_en: 1, wt_wr_row: r, wt_wr_data: [...t0.W[r]] }))
    this.cycle(R(1, { act_wr_en: 1, act_wr_data: [...t0.x] }))
    const bankB = startNow(1)
    for (let r = 0; r < this.rows; r++) this.cycle(R(1, { wt_wr_en: 1, wt_wr_row: r, wt_wr_data: [...t1.W[r]] }))
    this.cycle(R(1, { act_wr_en: 1, act_wr_data: [...t1.x] }))
    this.waitFor(() => this.obs.ov === this.all, 'output_valid', () => R(1))
    this.capture(this.segName, bankB)
    this.cycle(R(1, { ack: this.all }))
    this.cycle(R(1))                                     // B's first IDLE cycle: retain decided
    const bankA = startNow(0)                            // acc_retain=0 from here on
    for (let r = 0; r < this.rows; r++) { this.cycle(R(0, { wt_wr_en: 1, wt_wr_row: r, wt_wr_data: [...t2.W[r]] })); this.cycle(R(0)) }
    this.cycle(R(0, { act_wr_en: 1, act_wr_data: [...t2.x] }))
    this.waitFor(() => this.obs.ov === this.all, 'output_valid', () => R(0))
    this.capture(this.segName, bankA)
    this.cycle(R(0, { ack: this.all }))
    this.waitFor(() => this.obs.dn === 0, 'DONE exit', () => R(0))
    const again = startNow(0)
    if (again !== bankB) throw new Error(`${this.segName}: expected bank ${bankB} to run again, got ${again}`)
    this.waitFor(() => this.obs.ov === this.all, 'output_valid', () => R(0))
    this.capture(this.segName, bankB)                    // t0 retained + t2
    this.cycle(R(0, { ack: this.all }))
    this.waitFor(() => this.obs.dn === 0, 'DONE exit', () => R(0))
    this.cycle(R(0)); this.cycle(R(0))
    this.segments.push({ segment: this.segName, firstCycle: first, lastCycle: this.stimulus.length - 1 })
  }

  /**
   * CP-091 P1: reset isolation with results in flight. Both banks are left holding retained
   * results (acc_retain=1), a third run is computed and presented, and reset is asserted while
   * its output_valid rows are still unacknowledged. After reset every bank must start from zero
   * even though acc_retain stays 1, and nothing presented before reset may reappear.
   */
  resetWithPendingAndRetained(t0: TraceTile, t1: TraceTile, t2: TraceTile): void {
    this.segment({ name: 'retained-before-reset', tiles: [t0, t1], retain: 1 })
    const first = this.stimulus.length
    this.segName = 'reset-with-pending-and-retained'
    const R1 = (o: Partial<CycleInputs> = {}): CycleInputs => ({ ...this.idle(), acc_retain: 1, ...o })
    for (let r = 0; r < this.rows; r++) this.cycle(R1({ wt_wr_en: 1, wt_wr_row: r, wt_wr_data: [...t2.W[r]], ...(r === 0 ? { act_wr_en: 1, act_wr_data: [...t2.x] } : {}) }))
    this.waitFor(() => !!(this.obs.lr && this.obs.sok), 'load bank READY', () => R1())
    const bank: 0 | 1 = this.obs.ab ? 0 : 1
    this.cycle(R1({ start: 1 }))
    if (!this.trace[this.trace.length - 1].pre.ds) throw new Error(`${this.segName}: start was not accepted`)
    this.waitFor(() => this.obs.ov === this.all, 'output_valid', () => R1())
    this.capture(this.segName, bank)
    this.cycle(R1()); this.cycle(R1())                  // presented, not acknowledged
    this.reset(2)
    this.segments.push({ segment: this.segName, firstCycle: first, lastCycle: this.stimulus.length - 1 })
    this.segment({ name: 'after-reset-from-zero-retain-high', tiles: [t1, t2, t0], retain: 1 })
  }

  /** Assert reset while the active bank computes, then continue. */
  resetMidCompute(tile: TraceTile, after: TraceTile): void {
    const first = this.stimulus.length
    this.segName = 'reset-mid-compute'
    for (let r = 0; r < this.rows; r++) this.cycle({ ...this.idle(), wt_wr_en: 1, wt_wr_row: r, wt_wr_data: [...tile.W[r]] })
    this.cycle({ ...this.idle(), act_wr_en: 1, act_wr_data: [...tile.x] })
    this.waitFor(() => !!(this.obs.lr && this.obs.sok), 'bank READY')
    this.cycle({ ...this.idle(), start: 1 })
    if (this.obs.bz !== 1) this.cycle(this.idle())
    if (this.obs.bz !== 1) throw new Error('reset-mid-compute: bank did not enter RUNNING')
    this.reset(2)
    this.segments.push({ segment: 'reset-mid-compute', firstCycle: first, lastCycle: this.stimulus.length - 1 })
    this.segment({ name: 'post-reset-isolation', tiles: [after] })
  }
}

/** CP-090: protocol coverage every trace plan must exercise (P1 window only where reachable). */
export function requiredCoverageFor(rows: number, cols: number): Array<keyof ProtocolCounts> {
  const req = [...PROTOCOL_REQUIRED_COVERAGE]
  // CP-091: the DONE-before-output_valid cycle can coincide with a fresh READY load bank when
  // the reload — ROWS cycles with the activation written together with row 0, READY one edge
  // after the last write — completes within the COLS compute cycles: COLS >= ROWS + 1. (CP-090
  // assumed a separate activation cycle and required COLS >= ROWS + 2, missing 2x3.)
  if (cols >= rows + 1) req.push('startsHeldInDoneWindow')
  return req
}

/**
 * Build the complete trace plan for one configuration: stimulus, SW-model trace,
 * captured results with independent expectations, and the protocol verdict on the model.
 */
export function buildCsDbTracePlan(
  rows: number, cols: number, mode: 'wrap' | 'saturate', tiles: TraceTile[],
): CsDbTracePlan {
  if (mode !== 'wrap' && mode !== 'saturate') throw new Error(`mode="${String(mode)}" is not 'wrap' or 'saturate'`)
  if (!Array.isArray(tiles) || tiles.length < 3) throw new Error('buildCsDbTracePlan needs at least 3 tiles')
  for (const [i, t] of tiles.entries()) {
    if (!Array.isArray(t.W) || t.W.length !== rows || !Array.isArray(t.x) || t.x.length !== cols)
      throw new Error(`tile ${i} does not have ${rows}x${cols} dimensions`)
    t.W.forEach((r, ri) => { if (!Array.isArray(r) || r.length !== cols) throw new Error(`tile ${i} row ${ri} malformed`); r.forEach((v, ci) => assertInt8(`tile ${i} W[${ri}][${ci}]`, v)) })
    t.x.forEach((v, ci) => assertInt8(`tile ${i} x[${ci}]`, v))
  }
  const sat = mode === 'saturate'
  const d = new TraceDriver(rows, cols, sat)
  const t = (k: number) => tiles[k % tiles.length]

  d.reset(3)
  d.segment({ name: 'pipelined', tiles, writeInAcceptCycle: true })
  d.reset(2)
  d.segment({ name: 'backpressure-held-start-delayed-ack', tiles: [t(0), t(1), t(2)], aggressiveStart: true, ackDelay: 6 })
  d.reset(2)
  d.segment({ name: 'partial-ack', tiles: [t(1), t(2)], partialAck: true })
  d.reset(2)
  d.segment({ name: 'repeated-ack', tiles: [t(2), t(0)], repeatedAck: true, ackDelay: 2 })
  d.reset(2)
  d.segment({ name: 'early-ack-while-computing', tiles: [t(0), t(1)], earlyAck: 'running' })
  d.reset(2)
  d.segment({ name: 'early-ack-before-output-valid', tiles: [t(1), t(2)], earlyAck: 'firstDone' })
  d.reset(2)
  d.segment({ name: 'early-partial-ack', tiles: [t(2), t(0)], earlyAck: 'partialRunning', partialAck: true })
  d.reset(3, { writes: t(2), start: true })
  d.segment({ name: 'premature-start-and-reset-writes', tiles: [t(0), t(1)], startDuringFirstLoad: true })
  d.reset(2)
  d.resetMidCompute(t(1), t(2))
  d.reset(2)
  d.segment({ name: 'acc-retain-fresh-reload', tiles: [t(0), t(1), t(2), t(3)], retain: 1 })
  d.reset(2)
  d.staleAndPartialReload(t(0), t(1), t(2))
  d.reset(2)
  d.retainDecisionIndependentOfReload(t(1), t(2), t(3))
  d.reset(2)
  d.segment({ name: 'simultaneous-writes-done-window', tiles: [t(0), t(1), t(2), t(3)], simultaneous: true, aggressiveStart: true, ackDelay: 1 })
  d.reset(2)
  d.resetWithPendingAndRetained(t(2), t(3), t(0))
  d.reset(2)

  const modelProtocol = checkCsDbProtocol({ rows, cols, saturate: sat }, d.stimulus, d.trace)
  return {
    modelVersion: CSDB_CYCLE_MODEL_VERSION, rows, cols, saturate: sat ? 1 : 0,
    stimulus: d.stimulus, trace: d.trace, captures: d.captures, segments: d.segments, hazards: d.hazards,
    modelProtocol, requiredCoverage: requiredCoverageFor(rows, cols),
  }
}

/**
 * CP-090: replay a stimulus open-loop on the SW model (optionally with CP-089 faults
 * re-enabled) and return its trace. Used to show that agreement between a design and the
 * model is not sufficient: the independent protocol checker still rejects a faulty design.
 */
export function replayCsDbStimulus(
  rows: number, cols: number, saturate: boolean, stimulus: ReadonlyArray<CycleInputs>, faults: CsDbModelFaults = {},
): TraceRecord[] {
  const m = new CsDbCycleModel(rows, cols, saturate, faults)
  return stimulus.map((inp, c) => { const { pre, post } = m.step(inp); return { c, ...post, pre } })
}

/** Reasons the SW model's own captures disagree with the independent functional model. */
export function checkPlanCaptures(plan: CsDbTracePlan): string[] {
  const out: string[] = []
  for (const c of plan.captures) {
    if (c.acc.some((v, r) => v !== c.expectedAcc[r]) || c.ovf !== c.expectedOvf)
      out.push(`${c.segment} cycle ${c.cycle} bank ${c.bank}: model acc=[${c.acc}] ovf=${c.ovf}, functional reference acc=[${c.expectedAcc}] ovf=${c.expectedOvf}`)
  }
  return out
}

// ── Serialization ────────────────────────────────────────────────────────────

/** Stimulus file read by csdb_trace_tb.sv. */
export function emitTraceStimulus(rows: number, cols: number, stim: CycleInputs[]): string {
  const lines = [`${rows} ${cols} ${stim.length}`]
  for (const s of stim) {
    lines.push([s.rst_n, s.wt_wr_en, s.wt_wr_row, s.act_wr_en, s.start, s.acc_retain, s.ack, ...s.wt_wr_data, ...s.act_wr_data].join(' '))
  }
  return lines.join('\n') + '\n'
}

function fmtTrace(r: TraceRecord, probes: boolean): string {
  const base = `TRACE: c=${r.c} ab=${r.ab} lr=${r.lr} sok=${r.sok} bz=${r.bz} dn=${r.dn} ov=${r.ov} of=${r.of} fc=${r.fc} acc=${r.acc.join(',')}`
  if (!probes) return base
  const p = r.pre
  return `${base} sa=${p.sa} sb=${p.sb} wa=${p.wa} wb=${p.wb} xa=${p.xa} xb=${p.xb} ds=${p.ds}`
}

/** The SW model's expected TRACE lines (exactly what csdb_trace_tb.sv must print). */
export function expectedTraceLines(plan: CsDbTracePlan, probes: boolean): string[] {
  return plan.trace.map(r => fmtTrace(r, probes))
}

export function traceDigest(plan: CsDbTracePlan, probes: boolean): string {
  return crypto.createHash('sha256').update(expectedTraceLines(plan, probes).join('\n')).digest('hex')
}

// ── Exact RTL trace verification ─────────────────────────────────────────────

export interface TraceEventCounts {
  acceptedWeightWrites: number
  acceptedActivationWrites: number
  bankSwitches: number
  computeCycles: number
  completions: number
  acknowledgedRows: number
  overlapCycles: number
}

export interface TraceVerification {
  ok: boolean
  reasons: string[]
  cyclesCompared: number
  fieldsCompared: number
  mismatchedCycles: number
  firstMismatchCycle: number
  /** Events measured from the simulator's trace (ports, and RTL probes where available). */
  measuredEvents: TraceEventCounts
  /** The same events counted from the SW model's trace. */
  modelEvents: TraceEventCounts
  rtlTraceDigest: string
  tbParams: string
  /** CP-090: independent port-level protocol verdict on the HARDWARE trace (null if not parsed). */
  protocol: ProtocolReport | null
}

const TRACE_RE =
  /^TRACE: c=(\d+) ab=([01]) lr=([01]) sok=([01]) bz=([01]) dn=([01]) ov=(\d+) of=(\d+) fc=(\d+) acc=(-?\d+(?:,-?\d+)*)(?: sa=([0-4]) sb=([0-4]) wa=([01]) wb=([01]) xa=([01]) xb=([01]) ds=([01]))?$/

function parseTraceLine(line: string, rows: number): TraceRecord | null {
  const m = TRACE_RE.exec(line)
  if (!m) return null
  const acc = m[10].split(',').map(Number)
  if (acc.length !== rows || acc.some(v => !Number.isInteger(v) || v < I32_MIN || v > I32_MAX)) return null
  const n = (k: number) => Number(m[k])
  const rec: TraceRecord = {
    c: n(1), ab: n(2) as 0 | 1, lr: n(3) as 0 | 1, sok: n(4) as 0 | 1, bz: n(5) as 0 | 1, dn: n(6) as 0 | 1,
    ov: n(7), of: n(8), fc: n(9), acc,
    pre: m[11] === undefined ? { sa: -1, sb: -1, wa: 0, wb: 0, xa: 0, xb: 0, ds: 0 }
      : { sa: n(11), sb: n(12), wa: n(13) as 0 | 1, wb: n(14) as 0 | 1, xa: n(15) as 0 | 1, xb: n(16) as 0 | 1, ds: n(17) as 0 | 1 },
  }
  if (rec.ov >= (1 << rows) || rec.of >= (1 << rows) || rec.fc > 0xFFFFFFFF) return null
  return rec
}

function popcount(v: number): number { let n = 0; while (v) { n += v & 1; v >>>= 1 } return n }

/** Count events from a trace. With probes=false only port-observable events are counted. */
export function countTraceEvents(trace: TraceRecord[], stim: CycleInputs[], probes: boolean): TraceEventCounts {
  const e: TraceEventCounts = { acceptedWeightWrites: 0, acceptedActivationWrites: 0, bankSwitches: 0, computeCycles: 0, completions: 0, acknowledgedRows: 0, overlapCycles: -1 }
  if (probes) e.overlapCycles = 0
  for (let c = 0; c < trace.length; c++) {
    const r = trace[c], prev = c > 0 ? trace[c - 1] : null, s = stim[c]
    const live = s?.rst_n === 1
    if (probes && live) {
      const w = r.pre.wa + r.pre.wb, x = r.pre.xa + r.pre.xb
      e.acceptedWeightWrites += w; e.acceptedActivationWrites += x
      if ((w || x) && prev && prev.bz) e.overlapCycles++
    }
    if (live && prev && r.ab !== prev.ab) e.bankSwitches++
    if (r.bz) e.computeCycles++
    if (r.dn && !(prev && prev.dn && prev.ab === r.ab)) e.completions++
    if (live && prev && s.ack) e.acknowledgedRows += popcount(prev.ov & s.ack)
  }
  return e
}

/**
 * Compare the simulator's TRACE output with the SW model, cycle by cycle and field by field.
 * Malformed, duplicated, missing, reordered or extra TRACE lines are rejected.
 */
export function verifyTraceOutput(
  sim: string, plan: CsDbTracePlan, probes: boolean,
): TraceVerification {
  const reasons: string[] = []
  const modelEvents = countTraceEvents(plan.trace, plan.stimulus, probes)
  const out: TraceVerification = {
    ok: false, reasons, cyclesCompared: 0, fieldsCompared: 0, mismatchedCycles: 0, firstMismatchCycle: -1,
    measuredEvents: { ...modelEvents, acceptedWeightWrites: -1, acceptedActivationWrites: -1, bankSwitches: -1, computeCycles: -1, completions: -1, acknowledgedRows: -1, overlapCycles: -1 },
    modelEvents, rtlTraceDigest: '', tbParams: '', protocol: null,
  }
  if (typeof sim !== 'string' || sim.length === 0) { reasons.push('empty simulator output'); return out }
  const lines = sim.split(/\r?\n/).map(l => l.trimEnd())
  if (lines.some(l => /(?:^|[^A-Za-z])(?:FAIL|MISMATCH|ERROR)(?![A-Za-z])/i.test(l))) reasons.push('simulator output contains FAIL/MISMATCH/ERROR')
  if (lines.some(l => /\bPASS\b/.test(l))) reasons.push('trace testbench must not print a PASS verdict — the verdict is derived, not reported')

  const complete = lines.filter(l => /^CSDB_TRACE: complete$/.test(l))
  if (complete.length !== 1) reasons.push(`expected exactly 1 CSDB_TRACE completion marker, found ${complete.length}`)
  const paramLines = lines.filter(l => l.startsWith('TB_PARAMS'))
  const params = paramLines.map(l => /^TB_PARAMS: rows=(\d+) cols=(\d+) saturate=([01]) probes=([01])$/.exec(l))
  if (paramLines.length !== 1 || !params[0]) reasons.push(`expected exactly 1 well-formed TB_PARAMS line, found ${paramLines.length}`)
  else {
    out.tbParams = paramLines[0]
    const p = params[0]
    if (Number(p[1]) !== plan.rows || Number(p[2]) !== plan.cols || Number(p[3]) !== plan.saturate || Number(p[4]) !== (probes ? 1 : 0))
      reasons.push(`TB_PARAMS "${paramLines[0]}" do not match rows=${plan.rows} cols=${plan.cols} saturate=${plan.saturate} probes=${probes ? 1 : 0}`)
  }
  const summary = lines.filter(l => l.startsWith('TRACE_SUMMARY'))
  if (summary.length !== 1 || summary[0] !== `TRACE_SUMMARY: cycles=${plan.stimulus.length}`)
    reasons.push(`expected exactly 1 "TRACE_SUMMARY: cycles=${plan.stimulus.length}" line, found ${JSON.stringify(summary.slice(0, 3))}`)

  const traceLines = lines.filter(l => l.startsWith('TRACE:'))
  const parsed: TraceRecord[] = []
  let malformed = 0
  for (const l of traceLines) {
    const r = parseTraceLine(l, plan.rows)
    if (!r || (probes && r.pre.sa < 0) || (!probes && r.pre.sa >= 0)) { malformed++; continue }
    parsed.push(r)
  }
  if (malformed > 0) reasons.push(`${malformed} malformed TRACE line(s)`)
  if (parsed.length !== plan.trace.length) reasons.push(`expected ${plan.trace.length} TRACE lines, found ${parsed.length}`)
  for (let i = 0; i < parsed.length; i++) {
    if (parsed[i].c !== i) { reasons.push(`TRACE line ${i} reports cycle ${parsed[i].c} — missing, duplicated or reordered cycles`); break }
  }

  const expected = expectedTraceLines(plan, probes)
  const n = Math.min(parsed.length, expected.length)
  const fieldsPerCycle = 9 + plan.rows + (probes ? 7 : 0)
  for (let i = 0; i < n; i++) {
    const got = fmtTrace(parsed[i], probes)
    if (got !== expected[i]) {
      out.mismatchedCycles++
      if (out.firstMismatchCycle < 0) out.firstMismatchCycle = i
      if (out.mismatchedCycles <= 3) reasons.push(`cycle ${i}: RTL "${got.slice(7)}" != SW model "${expected[i].slice(7)}"`)
    }
  }
  if (out.mismatchedCycles > 3) reasons.push(`… ${out.mismatchedCycles - 3} further mismatched cycles`)
  out.cyclesCompared = n
  out.fieldsCompared = n * fieldsPerCycle
  out.rtlTraceDigest = crypto.createHash('sha256').update(parsed.map(r => fmtTrace(r, probes)).join('\n')).digest('hex')
  if (parsed.length === plan.trace.length) {
    out.measuredEvents = countTraceEvents(parsed, plan.stimulus, probes)
    if (JSON.stringify(out.measuredEvents) !== JSON.stringify(modelEvents))
      reasons.push(`measured events ${JSON.stringify(out.measuredEvents)} differ from SW model events ${JSON.stringify(modelEvents)}`)
  }
  const capReasons = checkPlanCaptures(plan)
  if (capReasons.length) reasons.push(...capReasons.slice(0, 3).map(r => `SW model vs functional reference: ${r}`))
  if (plan.captures.length === 0) reasons.push('trace plan captured no results')

  // CP-090 P4: independent protocol assertions on the hardware's own port trace. Agreement
  // with the SW model is necessary but not sufficient — the contract is checked directly.
  if (Array.isArray(plan.hazards) && plan.hazards.length > 0) reasons.push(`SW model exercised protocol hazards: ${plan.hazards.slice(0, 2).join('; ')}`)
  if (!plan.modelProtocol?.ok) reasons.push(`SW model trace violates the protocol contract: ${(plan.modelProtocol?.violations ?? ['no verdict']).slice(0, 2).join('; ')}`)
  if (parsed.length === plan.trace.length) {
    const proto = checkCsDbProtocol({ rows: plan.rows, cols: plan.cols, saturate: plan.saturate === 1 }, plan.stimulus, parsed)
    out.protocol = proto
    if (!proto.ok) reasons.push(`hardware trace violates the protocol contract: ${proto.violations.slice(0, 3).join('; ')}`)
    const gaps = protocolCoverageGaps(proto.counts, (plan.requiredCoverage ?? []).filter(k => !PROTOCOL_REQUIRED_COVERAGE.includes(k)))
    if (gaps.length) reasons.push(`hardware trace does not reach the required protocol coverage: ${gaps.join(', ')}`)
  } else reasons.push('protocol contract not checked: the hardware trace is incomplete')

  out.ok = reasons.length === 0
  return out
}

// ── Genuine INT32 overflow (retained accumulation, fresh reload every run) ────

export interface OverflowCapture { run: number; bank: 0 | 1; acc: number[]; ovf: number }

/** Port state sampled by csdb_overflow_tb.sv between phases (OVF_STATE lines). */
export interface OverflowState { phase: 'held' | 'cleared' | 'reset'; ab: 0 | 1; ov: number; of: number; lr: 0 | 1; acc: number[] }

/** Load accounting printed by the testbench (OVF_LOADS). */
export interface OverflowLoads { starts: number; weightRows: number; act: number; incompleteStarts: number }

export interface OverflowPlan {
  rows: number; cols: number; saturate: 0 | 1
  /** Retained-accumulation runs in the main phase (N). */
  runs: number
  /** Every computation the testbench performs: N main + 1 pending + 2 after reset. */
  totalRuns: number
  /** Tile loaded into bank B (runs 0, 2, 4, …) and bank A (runs 1, 3, 5, …). */
  tileB: TraceTile; tileA: TraceTile
  /** Captures the testbench prints: runs < 4, runs ≥ N-4 (every phase-2 run) and every overflow-mask change. */
  printed: OverflowCapture[]
  /** First main-phase run at which each (bank,row) overflow flag became set; -1 if never. */
  firstOverflowRun: Array<{ bank: 0 | 1; row: number; run: number }>
  /** Main-phase final captures per bank (the overflowed accumulators). */
  final: { bank0: OverflowCapture; bank1: OverflowCapture }
  /** held / cleared / reset port states. */
  states: OverflowState[]
  /** Run N (bank B, retained; acknowledged with acc_retain=0 to demonstrate the clear). */
  pending: OverflowCapture
  /** Runs N+1 (B) and N+2 (A) after reset: single-tile results. */
  afterReset: OverflowCapture[]
  /** Expected testbench load accounting: one complete fresh reload per start. */
  loads: OverflowLoads
}

/** Default overflow tiles: x = −128; rows give +65536/run, −65024/run, and two small controls. */
export function defaultOverflowTiles(): { tileB: TraceTile; tileA: TraceTile } {
  return {
    tileB: { name: 'ovf-b', W: [[127, 127, 127, 127], [0, 0, 0, 0], [-128, -128, -128, -128], [5, -3, 2, -1]], x: [-128, -128, -128, -128] },
    tileA: { name: 'ovf-a', W: [[-128, -128, -128, -128], [127, 127, 127, 127], [-1, -1, -1, -1], [0, 0, 0, 0]], x: [-128, -128, -128, -128] },
  }
}

/** Shared print rule (identical to csdb_overflow_tb.sv). */
export function overflowPrinted(run: number, runs: number, ovfChanged: boolean): boolean {
  return run < 4 || run >= runs - 4 || ovfChanged
}

const maskOf = (ovf: boolean[]) => ovf.reduce((m, b, r) => m | (b ? 1 << r : 0), 0)

/** Independent BigInt prediction of every value the overflow testbench prints. */
export function buildOverflowPlan(mode: 'wrap' | 'saturate', runs: number, tiles = defaultOverflowTiles()): OverflowPlan {
  if (!isInt(runs) || runs < 8 || runs % 2 !== 0) throw new Error('overflow runs must be an even integer ≥ 8')
  const sat = mode === 'saturate'
  const rows = tiles.tileB.W.length, cols = tiles.tileB.x.length
  const zero = () => ({ acc: Array(rows).fill(0n) as bigint[], ovf: Array(rows).fill(false) as boolean[] })
  const st = [zero(), zero()]
  const lastMask = [0, 0]
  const printed: OverflowCapture[] = []
  const firstOverflowRun: OverflowPlan['firstOverflowRun'] = []
  for (const bank of [0, 1] as const) for (let r = 0; r < rows; r++) firstOverflowRun.push({ bank, row: r, run: -1 })
  const finals: OverflowCapture[] = []
  const tileOf = (bank: 0 | 1) => (bank === 1 ? tiles.tileB : tiles.tileA)
  const runOn = (k: number, bank: 0 | 1, base: { acc: bigint[]; ovf: boolean[] }) => {
    st[bank] = bigAccumulate(base, tileOf(bank).W, tileOf(bank).x, sat)
    const mask = maskOf(st[bank].ovf)
    const cap: OverflowCapture = { run: k, bank, acc: st[bank].acc.map(Number), ovf: mask }
    if (overflowPrinted(k, runs, mask !== lastMask[bank])) printed.push(cap)
    lastMask[bank] = mask
    return cap
  }
  // main: runs alternate B (bank index 1) then A (bank index 0), starting with B, retained.
  for (let k = 0; k < runs; k++) {
    const bank: 0 | 1 = k % 2 === 0 ? 1 : 0
    const cap = runOn(k, bank, st[bank])
    for (let r = 0; r < rows; r++) {
      const f = firstOverflowRun.find(e => e.bank === bank && e.row === r)!
      if (f.run < 0 && ((cap.ovf >> r) & 1)) f.run = k
    }
    finals[bank] = cap
  }
  const states: OverflowState[] = []
  // held: bank A (active, idle, acc_retain=1) keeps its overflowed accumulators and sticky flags.
  states.push({ phase: 'held', ab: 0, ov: 0, of: maskOf(st[0].ovf), lr: 1, acc: st[0].acc.map(Number) })
  // retained: run N on bank B accumulates onto its retained state (sticky flags carry).
  const pending = runOn(runs, 1, st[1])
  // cleared: run N acknowledged with acc_retain=0 — bank B clears in its first IDLE cycle.
  // Bank A (IDLE since run N-1, not reloaded) leaves load_ready low.
  st[1] = zero()
  states.push({ phase: 'cleared', ab: 1, ov: 0, of: 0, lr: 0, acc: Array(rows).fill(0) })
  // reset clears everything.
  states.push({ phase: 'reset', ab: 0, ov: 0, of: 0, lr: 0, acc: Array(rows).fill(0) })
  st[0] = zero(); st[1] = zero()
  const afterReset = [runOn(runs + 1, 1, st[1]), runOn(runs + 2, 0, st[0])]
  const totalRuns = runs + 3
  return {
    rows, cols, saturate: sat ? 1 : 0, runs, totalRuns, tileB: tiles.tileB, tileA: tiles.tileA, printed, firstOverflowRun,
    final: { bank0: finals[0], bank1: finals[1] }, states, pending, afterReset,
    loads: { starts: totalRuns, weightRows: totalRuns * rows, act: totalRuns, incompleteStarts: 0 },
  }
}

export interface OverflowModelRun { printed: OverflowCapture[]; states: OverflowState[]; loads: OverflowLoads }

/**
 * Run the same procedure as csdb_overflow_tb.sv on the register-accurate SW model, one clock
 * cycle per step, with a fresh reload before every computation (values and load accounting
 * are compared; the exact cycle schedule of this TS driver is not claimed to match the TB).
 */
export function runOverflowOnCycleModel(plan: OverflowPlan, faults: CsDbModelFaults = {}): OverflowModelRun {
  const m = new CsDbCycleModel(plan.rows, plan.cols, plan.saturate === 1, faults)
  let retain: 0 | 1 = 1
  const idle = (): CycleInputs => ({ rst_n: 1, wt_wr_en: 0, wt_wr_row: 0, wt_wr_data: Array(plan.cols).fill(0), act_wr_en: 0, act_wr_data: Array(plan.cols).fill(0), start: 0, acc_retain: retain, ack: 0 })
  const wr = [0, 0], wa = [0, 0]
  const loads: OverflowLoads = { starts: 0, weightRows: 0, act: 0, incompleteStarts: 0 }
  for (let k = 0; k < 3; k++) m.step({ ...idle(), rst_n: 0 })
  const load = (t: TraceTile) => {
    for (let r = 0; r < plan.rows; r++) {
      const lb = m.post().ab ? 0 : 1
      m.step({ ...idle(), wt_wr_en: 1, wt_wr_row: r, wt_wr_data: [...t.W[r]] }); wr[lb]++; loads.weightRows++
    }
    const lb = m.post().ab ? 0 : 1
    m.step({ ...idle(), act_wr_en: 1, act_wr_data: [...t.x] }); wa[lb]++; loads.act++
  }
  const startWhenReady = () => {
    let g = 0
    for (;;) {
      const p = m.post()
      if (p.lr && p.sok) {
        const ab = p.ab
        m.step({ ...idle(), start: 1 })
        const nb = m.post().ab
        if (nb !== ab) { loads.starts++; if (wr[nb] < plan.rows || wa[nb] < 1) loads.incompleteStarts++; wr[nb] = 0; wa[nb] = 0; return }
      } else m.step(idle())
      if (++g > 100) throw new Error('overflow model: start never accepted')
    }
  }
  const waitValid = () => { let g = 0; while (m.post().ov === 0) { m.step(idle()); if (++g > 100) throw new Error('overflow model: output_valid never asserted') } }
  const ackAll = () => m.step({ ...idle(), ack: (1 << plan.rows) - 1 })
  const lastMask = [0, 0]
  const printed: OverflowCapture[] = []
  const capture = (k: number) => {
    const p = m.post()
    if (overflowPrinted(k, plan.runs, p.of !== lastMask[p.ab])) printed.push({ run: k, bank: p.ab, acc: [...p.acc], ovf: p.of })
    lastMask[p.ab] = p.of
  }
  const state = (phase: OverflowState['phase']): OverflowState => { const p = m.post(); return { phase, ab: p.ab, ov: p.ov, of: p.of, lr: p.lr, acc: [...p.acc] } }
  const states: OverflowState[] = []

  load(plan.tileB)
  startWhenReady()
  load(plan.tileA)
  for (let k = 0; k < plan.runs; k++) {
    waitValid(); capture(k); ackAll()
    if (k + 1 < plan.runs) { startWhenReady(); load(k % 2 === 0 ? plan.tileB : plan.tileA) }
  }
  m.step(idle()); m.step(idle())
  states.push(state('held'))
  startWhenReady(); waitValid(); capture(plan.runs)
  retain = 0
  ackAll()
  m.step(idle()); m.step(idle())
  states.push(state('cleared'))
  m.step({ ...idle(), rst_n: 0 }); m.step({ ...idle(), rst_n: 0 })
  wr[0] = wr[1] = wa[0] = wa[1] = 0
  states.push({ ...state('reset'), lr: 0 })
  load(plan.tileB); startWhenReady(); load(plan.tileA)
  waitValid(); capture(plan.runs + 1); ackAll()
  startWhenReady(); waitValid(); capture(plan.runs + 2); ackAll()
  return { printed, states, loads }
}

export function emitOverflowVectors(plan: OverflowPlan): string {
  const t = (x: TraceTile) => [...x.W.map(r => r.join(' ')), x.x.join(' ')].join('\n')
  return `${plan.rows} ${plan.cols} ${plan.runs}\n${t(plan.tileB)}\n${t(plan.tileA)}\n`
}

export interface OverflowVerification {
  ok: boolean
  reasons: string[]
  printedCompared: number
  measured: OverflowCapture[]
  states: OverflowState[]
  loads: OverflowLoads | null
  /** Rising edges since the last reset release (= DUT free_cyc). */
  clockEdges: number
  /** Rising edges with rst_n=1 over the whole simulation. */
  totalEdges: number
  freeCyc: number
  tbParams: string
}

/** Verify csdb_overflow_tb.sv output exactly against the BigInt plan. */
export function verifyOverflowOutput(sim: string, plan: OverflowPlan): OverflowVerification {
  const reasons: string[] = []
  const out: OverflowVerification = { ok: false, reasons, printedCompared: 0, measured: [], states: [], loads: null, clockEdges: -1, totalEdges: -1, freeCyc: -1, tbParams: '' }
  if (typeof sim !== 'string' || sim.length === 0) { reasons.push('empty simulator output'); return out }
  const lines = sim.split(/\r?\n/).map(l => l.trimEnd())
  if (lines.some(l => /(?:^|[^A-Za-z])(?:FAIL|MISMATCH|ERROR)(?![A-Za-z])/i.test(l))) reasons.push('simulator output contains FAIL/MISMATCH/ERROR')
  if (lines.some(l => /\bPASS\b/.test(l))) reasons.push('overflow testbench must not print a PASS verdict')
  if (lines.filter(l => l === 'CSDB_OVERFLOW: complete').length !== 1) reasons.push('expected exactly 1 CSDB_OVERFLOW completion marker')
  const one = (prefix: string, re: RegExp): RegExpExecArray | null => {
    const ls = lines.filter(l => l.startsWith(prefix))
    const m = ls.length === 1 ? re.exec(ls[0]) : null
    if (!m) reasons.push(`expected exactly 1 well-formed ${prefix} line, found ${ls.length}`)
    return m
  }
  const p = one('TB_PARAMS', /^TB_PARAMS: rows=(\d+) cols=(\d+) saturate=([01]) mode=overflow$/)
  if (p) {
    out.tbParams = p[0]
    if (Number(p[1]) !== plan.rows || Number(p[2]) !== plan.cols || Number(p[3]) !== plan.saturate) reasons.push(`TB_PARAMS "${p[0]}" do not match the plan`)
  }
  const s = one('OVF_SUMMARY', /^OVF_SUMMARY: runs=(\d+) total=(\d+) captures=(\d+)$/)
  if (s && (Number(s[1]) !== plan.runs || Number(s[2]) !== plan.totalRuns || Number(s[3]) !== plan.totalRuns))
    reasons.push(`OVF_SUMMARY "${s[0]}" does not report runs=${plan.runs} total=${plan.totalRuns} captures=${plan.totalRuns}`)
  const ld = one('OVF_LOADS', /^OVF_LOADS: starts=(\d+) weight_rows=(\d+) act=(\d+) incomplete_starts=(\d+)$/)
  if (ld) {
    out.loads = { starts: Number(ld[1]), weightRows: Number(ld[2]), act: Number(ld[3]), incompleteStarts: Number(ld[4]) }
    if (JSON.stringify(out.loads) !== JSON.stringify(plan.loads))
      reasons.push(`OVF_LOADS ${JSON.stringify(out.loads)} differ from one complete fresh reload per start ${JSON.stringify(plan.loads)}`)
  }
  const te = one('TOTAL_EDGES', /^TOTAL_EDGES: (\d+)$/)
  const e = one('CLOCK_EDGES', /^CLOCK_EDGES: (\d+)$/)
  const f = one('FREE_CYC', /^FREE_CYC: (\d+)$/)
  if (te) out.totalEdges = Number(te[1])
  if (e) out.clockEdges = Number(e[1])
  if (f) out.freeCyc = Number(f[1])
  if (e && f && out.clockEdges !== out.freeCyc) reasons.push(`DUT free_cyc=${out.freeCyc} disagrees with testbench clock-edge count ${out.clockEdges} since reset`)
  if (te && e && out.clockEdges >= out.totalEdges) reasons.push(`edges since reset (${out.clockEdges}) not fewer than total edges (${out.totalEdges}) although reset was asserted mid-run`)
  // A computation needs COLS busy edges plus DONE and output_valid edges; loads overlap compute.
  if (te && out.totalEdges < plan.totalRuns * (plan.cols + 2)) reasons.push(`only ${out.totalEdges} clock edges for ${plan.totalRuns} computations — too few to have computed them`)
  if (e && out.clockEdges < 2 * (plan.rows + 1 + plan.cols + 2)) reasons.push(`only ${out.clockEdges} edges after the final reset for two reloaded computations`)

  const stLines = lines.filter(l => l.startsWith('OVF_STATE'))
  let stMalformed = 0
  for (const l of stLines) {
    const m = /^OVF_STATE: phase=(held|cleared|reset) ab=([01]) ov=(\d+) of=(\d+) lr=([01]) acc=(-?\d+(?:,-?\d+)*)$/.exec(l)
    if (!m) { stMalformed++; continue }
    const acc = m[6].split(',').map(Number)
    if (acc.length !== plan.rows || acc.some(v => v < I32_MIN || v > I32_MAX)) { stMalformed++; continue }
    out.states.push({ phase: m[1] as OverflowState['phase'], ab: Number(m[2]) as 0 | 1, ov: Number(m[3]), of: Number(m[4]), lr: Number(m[5]) as 0 | 1, acc })
  }
  if (stMalformed) reasons.push(`${stMalformed} malformed OVF_STATE line(s)`)
  if (JSON.stringify(out.states) !== JSON.stringify(plan.states))
    reasons.push(`OVF_STATE ${JSON.stringify(out.states)} differ from the reference ${JSON.stringify(plan.states)}`)

  const rowLines = lines.filter(l => l.startsWith('OVF_ROW'))
  const byRun = new Map<string, OverflowCapture>()
  let malformed = 0
  for (const l of rowLines) {
    const m = /^OVF_ROW: run=(\d+) bank=([01]) row=(\d+) acc=(-?\d+) ovf=([01])$/.exec(l)
    if (!m) { malformed++; continue }
    const [run, bank, row, acc, ovf] = [Number(m[1]), Number(m[2]) as 0 | 1, Number(m[3]), Number(m[4]), Number(m[5])]
    if (row >= plan.rows || acc < I32_MIN || acc > I32_MAX) { malformed++; continue }
    const k = `${run}`
    const cap = byRun.get(k) ?? { run, bank, acc: Array(plan.rows).fill(NaN), ovf: 0 }
    if (cap.bank !== bank || !Number.isNaN(cap.acc[row])) { reasons.push(`duplicate or inconsistent OVF_ROW for run ${run} row ${row}`); continue }
    cap.acc[row] = acc
    cap.ovf |= ovf << row
    byRun.set(k, cap)
  }
  if (malformed) reasons.push(`${malformed} malformed OVF_ROW line(s)`)
  out.measured = [...byRun.values()].sort((a, b) => a.run - b.run)
  if (out.measured.length !== plan.printed.length)
    reasons.push(`testbench printed ${out.measured.length} captures, the BigInt plan predicts ${plan.printed.length}`)
  let mism = 0
  for (let i = 0; i < Math.min(out.measured.length, plan.printed.length); i++) {
    const g = out.measured[i], x = plan.printed[i]
    if (g.run !== x.run || g.bank !== x.bank || g.ovf !== x.ovf || g.acc.some((v, r) => v !== x.acc[r])) {
      if (++mism <= 3) reasons.push(`capture ${i}: RTL run=${g.run} bank=${g.bank} acc=[${g.acc}] ovf=${g.ovf}, reference run=${x.run} bank=${x.bank} acc=[${x.acc}] ovf=${x.ovf}`)
    }
  }
  if (mism > 3) reasons.push(`… ${mism - 3} further capture mismatches`)
  out.printedCompared = Math.min(out.measured.length, plan.printed.length)
  if (!plan.firstOverflowRun.some(f => f.run >= 0)) reasons.push('plan contains no genuine overflow')
  out.ok = reasons.length === 0
  return out
}
