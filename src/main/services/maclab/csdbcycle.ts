/**
 * W-07 CP-089 — register-accurate, clock-stepped software model of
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

export const CSDB_CYCLE_MODEL_VERSION = 'cp089-1'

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
    donePrev: false, doneD1: false,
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

  constructor(rows: number, cols: number, saturate: boolean) {
    for (const [k, v] of [['rows', rows], ['cols', cols]] as const) {
      if (!isInt(v) || v < CSDB_TRACE_MIN_DIM || v > CSDB_TRACE_MAX_DIM)
        throw new Error(`CsDbCycleModel: ${k}=${String(v)} is not a supported integer in [${CSDB_TRACE_MIN_DIM},${CSDB_TRACE_MAX_DIM}]`)
    }
    if (typeof saturate !== 'boolean') throw new Error('CsDbCycleModel: saturate must be boolean')
    this.rows = rows; this.cols = cols; this.saturate = saturate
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
    const wtG = i.wt && !busy && !pend
    const actG = i.act && !busy && !pend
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
    return { busy, done, idle, wtG, actG, next, clr: idle && !i.retain }
  }

  private advance(k: Bank, i: BankIn, c: ReturnType<CsDbCycleModel['comb']>, row: number, wd: number[], ad: number[]): Bank {
    const n: Bank = {
      state: c.next,
      colCnt: c.busy ? (k.colCnt + 1) & this.cntMask : 0,
      mem: k.mem.map(r => [...r]), rowLoaded: [...k.rowLoaded],
      amem: [...k.amem], actLoaded: k.actLoaded,
      acc: [...k.acc], ovf: [...k.ovf],
      ov: [...k.ov], rowAcked: (k.donePrev && !c.done) ? Array(this.rows).fill(false) : [...k.rowAcked],
      donePrev: c.done, doneD1: c.done,
    }
    if (c.wtG) { n.mem[row] = [...wd]; n.rowLoaded[row] = true }
    if (c.actG) { n.amem = [...ad]; n.actLoaded = true }
    for (let r = 0; r < this.rows; r++) {
      if (c.clr) { n.acc[r] = 0; n.ovf[r] = false }
      else if (c.busy) {
        const s = rtlMacStep(k.acc[r], k.mem[r][k.colCnt], k.amem[k.colCnt], this.saturate)
        n.acc[r] = s.acc; n.ovf[r] = k.ovf[r] || s.ovfNow
      }
      if ((i.ack >> r) & 1) { n.ov[r] = false; n.rowAcked[r] = true }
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
    return {
      ab: this.ab, lr: load.state === READY ? 1 : 0, sok: !bz && !pend ? 1 : 0,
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
    const sok = actBank.state !== RUNNING && !actBank.ov.some(Boolean)
    const lr = (ab ? A : B).state === READY
    const ds = !!i.start && lr && sok
    const ia: BankIn = { wt: !!i.wt_wr_en && ab === 1, act: !!i.act_wr_en && ab === 1, start: ds && ab === 1, retain: !!i.acc_retain && ab === 0, ack: ab ? 0 : i.ack }
    const ib: BankIn = { wt: !!i.wt_wr_en && ab === 0, act: !!i.act_wr_en && ab === 0, start: ds && ab === 0, retain: !!i.acc_retain && ab === 1, ack: ab ? i.ack : 0 }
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
  /** Hazards the model observed and the RTL is expected to reproduce. */
  hazards: string[]
}

interface SegmentOpts {
  name: string
  tiles: TraceTile[]
  retain?: 0 | 1
  ackDelay?: number
  partialAck?: boolean
  /** Hold start from load completion until the switch fires (exercises backpressure). */
  aggressiveStart?: boolean
  /** Assert start during the first tile's load (bank not READY — must be ignored). */
  startDuringFirstLoad?: boolean
  /** After the tiles, start the stale-READY load bank this many times without reloading. */
  reuseStarts?: number
  /** After the tiles, rewrite only row 0 of this tile into the load bank and start it. */
  partialReload?: TraceTile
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
  /** Rows / activation written into each bank since its last start (freshness of its data). */
  private fresh: Array<{ rows: Set<number>; act: boolean }> = []
  private segName = 'reset'

  constructor(readonly rows: number, readonly cols: number, readonly saturate: boolean) {
    this.model = new CsDbCycleModel(rows, cols, saturate)
    this.obs = this.model.post()
    this.clearIntent()
  }

  private clearIntent(): void {
    const zW = () => Array.from({ length: this.rows }, () => Array(this.cols).fill(0))
    this.bankMem = [{ W: zW(), x: Array(this.cols).fill(0) }, { W: zW(), x: Array(this.cols).fill(0) }]
    this.bankAcc = [0, 1].map(() => ({ acc: Array(this.rows).fill(0n), ovf: Array(this.rows).fill(false) }))
    this.fresh = [0, 1].map(() => ({ rows: new Set<number>(), act: false }))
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
      const loadBank = before.ab ? 0 : 1
      if (inp.wt_wr_en) { this.bankMem[loadBank].W[inp.wt_wr_row] = [...inp.wt_wr_data]; this.fresh[loadBank].rows.add(inp.wt_wr_row) }
      if (inp.act_wr_en) { this.bankMem[loadBank].x = [...inp.act_wr_data]; this.fresh[loadBank].act = true }
      if (pre.ds) {
        const activeState = before.ab ? pre.sb : pre.sa
        if (activeState === DONE) this.hazards.push(
          `${this.segName}: SWITCH-BEFORE-OUTPUT-VALID — start accepted at cycle ${c} while the active bank was DONE ` +
          `with results not yet acknowledged (switch_ok is 1 for the cycle before output_valid registers); ` +
          `the results are orphaned and that bank can never be acknowledged`)
        const f = this.fresh[loadBank]
        if (f.rows.size !== this.rows || !f.act) this.hazards.push(
          `${this.segName}: STALE-READY — start accepted at cycle ${c} on a bank that received ${f.rows.size}/${this.rows} weight rows ` +
          `and ${f.act ? 1 : 0}/1 activation writes since its last computation (loaded flags never clear, so the bank stays READY)`)
        this.fresh[loadBank] = { rows: new Set<number>(), act: false }
        const st = inp.acc_retain ? this.bankAcc[loadBank]
          : { acc: Array(this.rows).fill(0n), ovf: Array(this.rows).fill(false) }
        this.bankAcc[loadBank] = bigAccumulate(st, this.bankMem[loadBank].W, this.bankMem[loadBank].x, this.saturate)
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

  /** Run one closed-loop segment. Observes only port outputs, like a testbench. */
  segment(o: SegmentOpts): void {
    const first = this.stimulus.length
    this.segName = o.name
    const retain = o.retain ?? 0
    const ackDelay = o.ackDelay ?? 0
    // Work list: normal tiles, then reuse starts, then a partial reload.
    type Job = { kind: 'load'; tile: TraceTile } | { kind: 'reuse' } | { kind: 'partial'; tile: TraceTile }
    const jobs: Job[] = o.tiles.map(tile => ({ kind: 'load' as const, tile }))
    for (let k = 0; k < (o.reuseStarts ?? 0); k++) jobs.push({ kind: 'reuse' })
    if (o.partialReload) jobs.push({ kind: 'partial', tile: o.partialReload })

    let ji = 0                // next job to load/start
    let loadStep = -1         // -1 = not loading
    let awaitingStart = false
    let startedJobs = 0
    let firstLoad = true
    const pendingBanks: Array<0 | 1> = []
    let consumer: 'wait' | 'delay' | 'partial' | 'drain' = 'wait'
    let delayLeft = 0
    let partialLeft = 0
    let captured = 0
    let guard = 0

    while (captured < jobs.length) {
      if (++guard > 3000) throw new Error(`segment ${o.name} did not complete (job ${ji}/${jobs.length}, started ${startedJobs}, captured ${captured}, consumer ${consumer}, awaitingStart ${awaitingStart}, pending ${pendingBanks.length}, obs ${JSON.stringify({ ...this.obs, acc: undefined })})`)
      const inp = { ...this.idle(), acc_retain: retain }
      const obs = this.obs

      // Loader.
      if (!awaitingStart && loadStep < 0 && ji < jobs.length && startedJobs === ji) {
        const j = jobs[ji]
        if (j.kind === 'reuse') awaitingStart = true
        else loadStep = 0
      }
      if (loadStep >= 0) {
        const j = jobs[ji] as { kind: 'load' | 'partial'; tile: TraceTile }
        const lastRow = j.kind === 'partial' ? 0 : this.rows - 1
        if (loadStep <= lastRow) {
          inp.wt_wr_en = 1; inp.wt_wr_row = loadStep; inp.wt_wr_data = [...j.tile.W[loadStep]]
          if (o.startDuringFirstLoad && firstLoad) inp.start = 1
          loadStep++
          if (j.kind === 'partial' && loadStep > lastRow) { loadStep = -1; awaitingStart = true }
        } else {
          inp.act_wr_en = 1; inp.act_wr_data = [...j.tile.x]
          if (o.startDuringFirstLoad && firstLoad) inp.start = 1
          loadStep = -1; awaitingStart = true; firstLoad = false
        }
      } else if (awaitingStart) {
        // Safe protocol: never start while a started result is still uncaptured (see the
        // SWITCH-BEFORE-OUTPUT-VALID hazard). Aggressive mode then HOLDS start through the
        // unacknowledged-result window, so switch_ok backpressure must suppress it.
        const uncaptured = pendingBanks.length > 0
        inp.start = o.aggressiveStart ? (uncaptured ? 0 : 1) : (obs.lr && obs.sok && !uncaptured && consumer === 'wait' ? 1 : 0)
      }

      // Consumer.
      if (consumer === 'wait' && obs.ov !== 0) {
        const bank = pendingBanks.shift()
        if (bank === undefined) throw new Error(`segment ${o.name}: output_valid without a started job`)
        const exp = this.bankAcc[bank]
        this.captures.push({
          segment: o.name, bank, cycle: this.stimulus.length - 1, acc: [...obs.acc], ovf: obs.of,
          expectedAcc: exp.acc.map(Number), expectedOvf: exp.ovf.reduce((m, b, r) => m | (b ? 1 << r : 0), 0),
        })
        consumer = 'delay'; delayLeft = ackDelay
      }
      if (consumer === 'delay') {
        if (delayLeft > 0) delayLeft--
        else if (o.partialAck) { inp.ack = 1; consumer = 'partial'; partialLeft = 2 }
        else { inp.ack = (1 << this.rows) - 1; consumer = 'drain' }
      } else if (consumer === 'partial') {
        if (partialLeft > 0) partialLeft--
        else { inp.ack = ((1 << this.rows) - 1) & ~1; consumer = 'drain' }
      } else if (consumer === 'drain' && obs.ov === 0) {
        consumer = 'wait'; captured++
      }

      const before = obs
      const p = this.cycle(inp)
      if (this.trace[this.trace.length - 1].pre.ds) {
        if (!awaitingStart) throw new Error(`segment ${o.name}: start accepted at cycle ${this.stimulus.length - 1} while the driver was not requesting one`)
        pendingBanks.push(before.ab ? 0 : 1)
        awaitingStart = false; startedJobs++; ji++
      }
      void p
    }
    for (let k = 0; k < 2; k++) this.cycle({ ...this.idle(), acc_retain: retain })
    this.segments.push({ segment: o.name, firstCycle: first, lastCycle: this.stimulus.length - 1 })
  }

  /**
   * Deliberately hold start through the cycle in which the active bank is DONE but its
   * output_valid has not registered yet. The SW model predicts the switch is accepted and
   * the results are orphaned; the RTL must reproduce this cycle-exactly.
   */
  switchBeforeOutputValid(t1: TraceTile, t2: TraceTile): void {
    const first = this.stimulus.length
    this.segName = 'hazard-switch-before-output-valid'
    const load = (t: TraceTile) => {
      for (let r = 0; r < this.rows; r++) this.cycle({ ...this.idle(), wt_wr_en: 1, wt_wr_row: r, wt_wr_data: [...t.W[r]] })
      this.cycle({ ...this.idle(), act_wr_en: 1, act_wr_data: [...t.x] })
    }
    load(t1)
    let g = 0
    while (!(this.obs.lr && this.obs.sok)) { this.cycle(this.idle()); if (++g > 50) throw new Error('hazard segment: bank never READY') }
    this.cycle({ ...this.idle(), start: 1 })
    load(t2)
    // Consume t1 normally, then start t2: bank B (holding t1) is left stale-READY.
    g = 0
    while (this.obs.ov === 0) { this.cycle(this.idle()); if (++g > 50) throw new Error('hazard segment: no output_valid') }
    this.cycle({ ...this.idle(), ack: (1 << this.rows) - 1 })
    g = 0
    while (!(this.obs.lr && this.obs.sok)) { this.cycle(this.idle()); if (++g > 50) throw new Error('hazard segment: bank A never READY') }
    this.cycle({ ...this.idle(), start: 1 })
    // Hold start while bank A computes: it is accepted in the DONE-before-output_valid cycle.
    g = 0
    for (;;) {
      this.cycle({ ...this.idle(), start: 1 })
      if (this.trace[this.trace.length - 1].pre.ds) break
      if (++g > 50) throw new Error('hazard segment: held start never accepted')
    }
    // Acknowledge every row every cycle: acks reach only the (new) active bank.
    for (let k = 0; k < this.cols + 10; k++) this.cycle({ ...this.idle(), ack: (1 << this.rows) - 1 })
    this.segments.push({ segment: this.segName, firstCycle: first, lastCycle: this.stimulus.length - 1 })
  }

  /** Assert reset while the active bank computes, then continue. */
  resetMidCompute(tile: TraceTile, after: TraceTile): void {
    const first = this.stimulus.length
    this.segName = 'reset-mid-compute'
    for (let r = 0; r < this.rows; r++) this.cycle({ ...this.idle(), wt_wr_en: 1, wt_wr_row: r, wt_wr_data: [...tile.W[r]] })
    this.cycle({ ...this.idle(), act_wr_en: 1, act_wr_data: [...tile.x] })
    let guard = 0
    while (!(this.obs.lr && this.obs.sok)) { this.cycle(this.idle()); if (++guard > 50) throw new Error('reset-mid-compute: bank never READY') }
    this.cycle({ ...this.idle(), start: 1 })
    if (this.obs.bz !== 1) this.cycle(this.idle())
    if (this.obs.bz !== 1) throw new Error('reset-mid-compute: bank did not enter RUNNING')
    this.reset(2)
    this.segments.push({ segment: 'reset-mid-compute', firstCycle: first, lastCycle: this.stimulus.length - 1 })
    this.segment({ name: 'post-reset-isolation', tiles: [after] })
  }
}

/**
 * Build the complete trace plan for one configuration: stimulus, SW-model trace,
 * captured results with independent expectations, and observed hazards.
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
  d.segment({ name: 'pipelined', tiles })
  d.reset(2)
  d.segment({ name: 'backpressure-delayed-ack', tiles: [t(0), t(1), t(2)], aggressiveStart: true, ackDelay: 6 })
  d.reset(2)
  d.segment({ name: 'partial-ack', tiles: [t(1), t(2)], partialAck: true })
  d.reset(3, { writes: t(2), start: true })
  d.segment({ name: 'premature-start-and-reset-writes', tiles: [t(0), t(1)], startDuringFirstLoad: true })
  d.reset(2)
  d.resetMidCompute(t(1), t(2))
  d.reset(2)
  d.segment({ name: 'acc-retain-and-reuse', tiles: [t(0), t(1), t(2), t(3)], retain: 1, reuseStarts: 2 })
  d.reset(2)
  d.segment({ name: 'stale-ready-partial-reload', tiles: [t(0), t(1)], partialReload: t(2) })
  d.reset(2)
  d.switchBeforeOutputValid(t(0), t(1))
  d.reset(2)

  return {
    modelVersion: CSDB_CYCLE_MODEL_VERSION, rows, cols, saturate: sat ? 1 : 0,
    stimulus: d.stimulus, trace: d.trace, captures: d.captures, segments: d.segments, hazards: d.hazards,
  }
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
    modelEvents, rtlTraceDigest: '', tbParams: '',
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

  out.ok = reasons.length === 0
  return out
}

// ── Genuine INT32 overflow (retained accumulation) ───────────────────────────

export interface OverflowCapture { run: number; bank: 0 | 1; acc: number[]; ovf: number }

export interface OverflowPlan {
  rows: number; cols: number; saturate: 0 | 1
  runs: number
  /** Tile loaded into bank B (runs 0, 2, 4, …) and bank A (runs 1, 3, 5, …). */
  tileB: TraceTile; tileA: TraceTile
  /** Captures the testbench prints: first/last 4 runs and every run whose overflow mask changed for its bank. */
  printed: OverflowCapture[]
  /** First run at which each (bank,row) overflow flag became set; -1 if never. */
  firstOverflowRun: Array<{ bank: 0 | 1; row: number; run: number }>
  final: { bank0: OverflowCapture; bank1: OverflowCapture }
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

/** Independent BigInt prediction of the overflow testbench's captures. */
export function buildOverflowPlan(mode: 'wrap' | 'saturate', runs: number, tiles = defaultOverflowTiles()): OverflowPlan {
  if (!isInt(runs) || runs < 8 || runs % 2 !== 0) throw new Error('overflow runs must be an even integer ≥ 8')
  const sat = mode === 'saturate'
  const rows = tiles.tileB.W.length, cols = tiles.tileB.x.length
  const st = [0, 1].map(() => ({ acc: Array(rows).fill(0n) as bigint[], ovf: Array(rows).fill(false) as boolean[] }))
  const lastMask = [0, 0]
  const printed: OverflowCapture[] = []
  const firstOverflowRun: OverflowPlan['firstOverflowRun'] = []
  for (const bank of [0, 1] as const) for (let r = 0; r < rows; r++) firstOverflowRun.push({ bank, row: r, run: -1 })
  const finals: OverflowCapture[] = []
  for (let k = 0; k < runs; k++) {
    // Runs alternate B (bank index 1) then A (bank index 0), starting with B.
    const bank: 0 | 1 = k % 2 === 0 ? 1 : 0
    const tile = bank === 1 ? tiles.tileB : tiles.tileA
    st[bank] = bigAccumulate(st[bank], tile.W, tile.x, sat)
    const mask = st[bank].ovf.reduce((m, b, r) => m | (b ? 1 << r : 0), 0)
    const cap: OverflowCapture = { run: k, bank, acc: st[bank].acc.map(Number), ovf: mask }
    for (let r = 0; r < rows; r++) {
      const f = firstOverflowRun.find(e => e.bank === bank && e.row === r)!
      if (f.run < 0 && ((mask >> r) & 1)) f.run = k
    }
    if (overflowPrinted(k, runs, mask !== lastMask[bank])) printed.push(cap)
    lastMask[bank] = mask
    finals[bank] = cap
  }
  return { rows, cols, saturate: sat ? 1 : 0, runs, tileB: tiles.tileB, tileA: tiles.tileA, printed, firstOverflowRun, final: { bank0: finals[0], bank1: finals[1] } }
}

/**
 * Run the same retained-accumulation procedure on the register-accurate SW model
 * (values only — the cycle schedule of this TS driver is not claimed to match the TB).
 */
export function runOverflowOnCycleModel(plan: OverflowPlan): OverflowCapture[] {
  const m = new CsDbCycleModel(plan.rows, plan.cols, plan.saturate === 1)
  const idle = (): CycleInputs => ({ rst_n: 1, wt_wr_en: 0, wt_wr_row: 0, wt_wr_data: Array(plan.cols).fill(0), act_wr_en: 0, act_wr_data: Array(plan.cols).fill(0), start: 0, acc_retain: 1, ack: 0 })
  m.step({ ...idle(), rst_n: 0 })
  const load = (t: TraceTile) => {
    for (let r = 0; r < plan.rows; r++) m.step({ ...idle(), wt_wr_en: 1, wt_wr_row: r, wt_wr_data: [...t.W[r]] })
    m.step({ ...idle(), act_wr_en: 1, act_wr_data: [...t.x] })
  }
  const startWhenReady = () => {
    let g = 0
    for (;;) {
      const p = m.post()
      if (p.lr && p.sok) { const ab = p.ab; m.step({ ...idle(), start: 1 }); if (m.post().ab !== ab) return }
      else m.step(idle())
      if (++g > 100) throw new Error('overflow model: start never accepted')
    }
  }
  load(plan.tileB)
  startWhenReady()
  load(plan.tileA)
  const lastMask = [0, 0]
  const printed: OverflowCapture[] = []
  for (let k = 0; k < plan.runs; k++) {
    let g = 0
    while (m.post().ov === 0) { m.step(idle()); if (++g > 100) throw new Error('overflow model: output_valid never asserted') }
    const p = m.post()
    const cap: OverflowCapture = { run: k, bank: p.ab, acc: [...p.acc], ovf: p.of }
    if (overflowPrinted(k, plan.runs, p.of !== lastMask[p.ab])) printed.push(cap)
    lastMask[p.ab] = p.of
    m.step({ ...idle(), ack: (1 << plan.rows) - 1 })
    if (k + 1 < plan.runs) startWhenReady()
  }
  return printed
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
  clockEdges: number
  freeCyc: number
  tbParams: string
}

/** Verify csdb_overflow_tb.sv output exactly against the BigInt plan. */
export function verifyOverflowOutput(sim: string, plan: OverflowPlan): OverflowVerification {
  const reasons: string[] = []
  const out: OverflowVerification = { ok: false, reasons, printedCompared: 0, measured: [], clockEdges: -1, freeCyc: -1, tbParams: '' }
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
  const s = one('OVF_SUMMARY', /^OVF_SUMMARY: runs=(\d+) captures=(\d+)$/)
  if (s && (Number(s[1]) !== plan.runs || Number(s[2]) !== plan.runs)) reasons.push(`OVF_SUMMARY "${s[0]}" does not report ${plan.runs} runs and captures`)
  const e = one('CLOCK_EDGES', /^CLOCK_EDGES: (\d+)$/)
  const f = one('FREE_CYC', /^FREE_CYC: (\d+)$/)
  if (e) out.clockEdges = Number(e[1])
  if (f) out.freeCyc = Number(f[1])
  if (e && f && out.clockEdges !== out.freeCyc) reasons.push(`DUT free_cyc=${out.freeCyc} disagrees with testbench clock-edge count ${out.clockEdges}`)
  if (e && out.clockEdges < plan.runs * (plan.cols + 2)) reasons.push(`only ${out.clockEdges} clock edges for ${plan.runs} runs — too few to have computed them`)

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
