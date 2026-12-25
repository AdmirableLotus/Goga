/**
 * W-07 CP-090 P4 — independent, port-level protocol checker for goga_double_buffer_accelerator.
 *
 * This checker does NOT use the register-accurate software model (csdbcycle.ts) or any RTL
 * internal probe. It reads only the per-cycle input stimulus and the port values sampled after
 * every rising edge (exactly what a gate-level netlist also exposes) and asserts the documented
 * protocol contract directly, with its own BigInt functional reference for every result.
 * Agreement between the RTL and the software model is therefore NOT sufficient: a defect that
 * both reproduce identically is still reported here.
 *
 * Contract (CP-090):
 *   P1 switch safety   A bank switch happens exactly when start=1, load_ready=1 and switch_ok=1
 *                      in the previous cycle; switch_ok = !busy && !done && no valid row
 *                      (the previous transaction is fully acknowledged).
 *   P2 freshness       load_ready implies the load bank received every weight row and the
 *                      activation vector since its last accepted start; a fresh bank becomes
 *                      READY within two cycles. Writes go to the load bank and are accepted,
 *                      except in the cycle a start is accepted (they are not).
 *   P3 output protocol A run started at cycle s computes for COLS cycles (busy), enters DONE at
 *                      s+COLS and asserts output_valid on EVERY row at s+COLS+1 regardless of
 *                      any earlier acknowledgement. A row clears only when acknowledged while
 *                      valid; acknowledgements of non-valid rows are ignored. acc/ovf hold the
 *                      exact result while DONE. DONE exits in the cycle the last row clears.
 *   Retention          The clear decision is taken in exactly one cycle: the first IDLE cycle
 *                      of a bank, i.e. the cycle after its last row was acknowledged. If
 *                      acc_retain=0 in that cycle the accumulators and sticky overflow flags
 *                      clear; otherwise they carry into the bank's next run. The decision does
 *                      NOT depend on when (or whether) the bank is reloaded. Reset clears.
 *   Reset              rst_n=0 clears every port to its reset value and aborts a running MVM.
 *
 * No hardware latency, throughput, power or silicon area is claimed.
 */

/** Per-cycle inputs (structurally identical to csdbcycle.CycleInputs). */
export interface ProtocolInput {
  rst_n: 0 | 1; wt_wr_en: 0 | 1; wt_wr_row: number; wt_wr_data: number[]
  act_wr_en: 0 | 1; act_wr_data: number[]; start: 0 | 1; acc_retain: 0 | 1; ack: number
}

/** Port values sampled after the rising edge of a cycle. */
export interface ProtocolPost {
  ab: number; lr: number; sok: number; bz: number; dn: number; ov: number; of: number; fc: number; acc: number[]
}

export interface ProtocolCounts {
  cycles: number
  resetCycles: number
  startsRequested: number
  startsAccepted: number
  /** start=1 while the load bank had received nothing since its last start. */
  startsRejectedNoReload: number
  /** start=1 while the load bank had a partial (incomplete) reload. */
  startsRejectedPartial: number
  /** start=1, load bank READY, but the active transaction was not complete (switch_ok=0). */
  startsHeldBySwitchOk: number
  /** start=1, load bank READY, active bank DONE with no row valid yet (the CP-089 P1 window). */
  startsHeldInDoneWindow: number
  runsVerified: number
  runsAbortedByReset: number
  retainedRuns: number
  /** Cycles with acc_retain=0 while a bank holds a retained (not yet consumed) result. */
  retainLowWhileRetained: number
  clearedRuns: number
  writesAccepted: number
  writesDroppedInAcceptCycle: number
  acksAccepted: number
  /** Acknowledgement bits while the bank computed or before output_valid registered. */
  acksIgnoredEarly: number
  /** Acknowledgement bits for rows already acknowledged in the same DONE phase. */
  acksIgnoredRepeated: number
  /** Acknowledgement bits while no run was active. */
  acksIgnoredStray: number
  /** Cycles in which some rows were acknowledged while others stayed valid. */
  partialAckCycles: number
  /** Cycles in which rows were valid and nothing was acknowledged. */
  delayedAckCycles: number
}

export interface ProtocolReport {
  ok: boolean
  violations: string[]
  counts: ProtocolCounts
}

const I32_MAX = 2147483647n
const I32_MIN = -2147483648n

interface BankState {
  W: number[][]; x: number[]
  fresh: Set<number>; freshAct: boolean
  /** Cycle in which the fresh load became complete (-1 = not complete). */
  completeAt: number
  acc: bigint[]; ovf: boolean[]
  /** IDLE window open (between the previous run's end and the reload trigger + 1). */
  idleOpen: boolean
  /** Cycle at which the IDLE window closes (inclusive); -1 = not yet triggered. */
  idleCloseAt: number
  /** acc_retain was 0 in the bank's retention-decision cycle since its previous run. */
  clearedInIdle: boolean
  /** Cycle of the bank's retention decision (first IDLE cycle after DONE); -1 = none pending. */
  decideAt: number
  /** The bank's last decision was to retain and its next run has not started yet. */
  retainedPending: boolean
  /** True while the bank has not completed a run since reset (accumulators are zero). */
  pristine: boolean
}

interface ActiveRun {
  bank: 0 | 1; s: number
  acc: number[]; ovfMask: number
  verified: boolean
}

function accumulate(base: { acc: bigint[]; ovf: boolean[] }, W: number[][], x: number[], saturate: boolean) {
  const acc = [...base.acc], ovf = [...base.ovf]
  for (let r = 0; r < W.length; r++) {
    for (let c = 0; c < x.length; c++) {
      let v = acc[r] + BigInt(W[r][c]) * BigInt(x[c])
      if (v > I32_MAX || v < I32_MIN) { ovf[r] = true; v = saturate ? (v > I32_MAX ? I32_MAX : I32_MIN) : BigInt.asIntN(32, v) }
      acc[r] = v
    }
  }
  return { acc, ovf }
}

function zeroCounts(): ProtocolCounts {
  return {
    cycles: 0, resetCycles: 0, startsRequested: 0, startsAccepted: 0, startsRejectedNoReload: 0,
    startsRejectedPartial: 0, startsHeldBySwitchOk: 0, startsHeldInDoneWindow: 0, runsVerified: 0,
    runsAbortedByReset: 0, retainedRuns: 0, retainLowWhileRetained: 0, clearedRuns: 0, writesAccepted: 0,
    writesDroppedInAcceptCycle: 0, acksAccepted: 0, acksIgnoredEarly: 0, acksIgnoredRepeated: 0,
    acksIgnoredStray: 0, partialAckCycles: 0, delayedAckCycles: 0,
  }
}

function popcount(v: number): number { let n = 0; while (v) { n += v & 1; v >>>= 1 } return n }

/**
 * Check a complete port-level trace against the CP-090 protocol contract.
 * `posts[c]` must be the port values sampled after the rising edge of cycle `c`.
 */
export function checkCsDbProtocol(
  p: { rows: number; cols: number; saturate: boolean },
  stimulus: ReadonlyArray<ProtocolInput>,
  posts: ReadonlyArray<ProtocolPost>,
): ProtocolReport {
  const violations: string[] = []
  const counts = zeroCounts()
  const MAX_REPORTED = 12
  const v = (c: number, msg: string) => { if (violations.length < MAX_REPORTED) violations.push(`cycle ${c}: ${msg}`); else if (violations.length === MAX_REPORTED) violations.push('… further violations suppressed') }
  const R = p.rows, C = p.cols, ALL = (1 << R) - 1
  if (!Number.isInteger(R) || !Number.isInteger(C) || R < 1 || C < 1 || R > 16) return { ok: false, violations: ['invalid dimensions'], counts }
  if (!Array.isArray(stimulus) || !Array.isArray(posts) || stimulus.length !== posts.length || stimulus.length === 0)
    return { ok: false, violations: [`stimulus (${stimulus?.length}) and trace (${posts?.length}) lengths differ or are empty`], counts }

  const freshBank = (): BankState => ({
    W: Array.from({ length: R }, () => Array(C).fill(0)), x: Array(C).fill(0),
    fresh: new Set(), freshAct: false, completeAt: -1,
    acc: Array(R).fill(0n), ovf: Array(R).fill(false), idleOpen: true, idleCloseAt: -1, clearedInIdle: false, decideAt: -1, retainedPending: false, pristine: true,
  })
  let bank: [BankState, BankState] = [freshBank(), freshBank()]
  let run: ActiveRun | null = null
  const isComplete = (b: BankState) => b.fresh.size === R && b.freshAct
  const accEq = (a: number[], b: number[]) => a.length === b.length && a.every((x, i) => x === b[i])

  if (stimulus[0].rst_n !== 0) v(0, 'trace must begin in reset (rst_n=0)')

  for (let c = 0; c < stimulus.length; c++) {
    const inp = stimulus[c], post = posts[c]
    counts.cycles++
    if (!post || !Array.isArray(post.acc) || post.acc.length !== R) { v(c, 'malformed port sample'); continue }

    // ── reset ──
    if (inp.rst_n === 0) {
      counts.resetCycles++
      if (run) { counts.runsAbortedByReset++; run = null }
      bank = [freshBank(), freshBank()]
      if (post.ab !== 0 || post.lr !== 0 || post.sok !== 1 || post.bz !== 0 || post.dn !== 0 || post.ov !== 0 || post.of !== 0 || post.fc !== 0 || post.acc.some((a: number) => a !== 0))
        v(c, `reset state violated: ab=${post.ab} lr=${post.lr} sok=${post.sok} bz=${post.bz} dn=${post.dn} ov=${post.ov} of=${post.of} fc=${post.fc} acc=[${post.acc}]`)
      continue
    }
    if (c === 0) continue
    const prev = posts[c - 1]

    if (post.fc !== ((prev.fc + 1) >>> 0)) v(c, `free_cyc ${post.fc} is not previous ${prev.fc} + 1`)

    const L = (prev.ab === 1 ? 0 : 1) as 0 | 1      // load bank during this cycle
    const switched = post.ab !== prev.ab
    const startOk = inp.start === 1 && prev.lr === 1 && prev.sok === 1

    // P1: switch_ok is exactly "previous transaction complete" at the ports.
    const sokExpected = post.bz === 0 && post.dn === 0 && post.ov === 0 ? 1 : 0
    if (post.sok !== sokExpected) v(c, `P1 switch_ok=${post.sok} but busy=${post.bz} done=${post.dn} output_valid=${post.ov}`)

    if (switched && !startOk) v(c, `P1/P2 bank switched without start=1, load_ready=1 and switch_ok=1 (start=${inp.start} lr=${prev.lr} sok=${prev.sok})`)
    if (!switched && startOk) v(c, 'start lost: start=1, load_ready=1 and switch_ok=1 but no bank switch')

    // Start-request classification.
    if (inp.start === 1) {
      counts.startsRequested++
      if (!switched) {
        const lb = bank[L]
        if (!isComplete(lb)) { if (lb.fresh.size === 0 && !lb.freshAct) counts.startsRejectedNoReload++; else counts.startsRejectedPartial++ }
        else if (prev.lr === 1 && prev.sok === 0) {
          counts.startsHeldBySwitchOk++
          if (prev.dn === 1 && prev.ov === 0) counts.startsHeldInDoneWindow++
        }
      }
    }

    // ── accepted start: a new run on bank L ──
    if (switched) {
      counts.startsAccepted++
      if (prev.bz || prev.dn || prev.ov) v(c, `P1 switch while the active bank was busy=${prev.bz} done=${prev.dn} valid=${prev.ov}`)
      if (run) { v(c, `P1 switch while the run started at cycle ${run.s} on bank ${run.bank} was not complete`); run = null }
      const lb = bank[L]
      if (!isComplete(lb)) v(c, `P2 start accepted on bank ${L} with ${lb.fresh.size}/${R} fresh weight rows and ${lb.freshAct ? 1 : 0}/1 activation writes`)
      if (lb.idleOpen) v(c, `start accepted on bank ${L} while its IDLE window was still open (bank cannot be READY)`)
      let base: { acc: bigint[]; ovf: boolean[] }
      if (lb.pristine || lb.clearedInIdle) { base = { acc: Array(R).fill(0n), ovf: Array(R).fill(false) }; if (!lb.pristine) counts.clearedRuns++ }
      else { base = { acc: [...lb.acc], ovf: [...lb.ovf] }; counts.retainedRuns++ }
      const res = accumulate(base, lb.W, lb.x, p.saturate)
      lb.acc = res.acc; lb.ovf = res.ovf; lb.pristine = false
      lb.fresh = new Set(); lb.freshAct = false; lb.completeAt = -1
      lb.idleOpen = false; lb.idleCloseAt = -1; lb.clearedInIdle = false; lb.retainedPending = false
      run = { bank: L, s: c, acc: res.acc.map(Number), ovfMask: res.ovf.reduce((m, b, r) => m | (b ? 1 << r : 0), 0), verified: false }
    }

    // ── writes (routed to the load bank of this cycle) ──
    if (inp.wt_wr_en || inp.act_wr_en) {
      const n = (inp.wt_wr_en ? 1 : 0) + (inp.act_wr_en ? 1 : 0)
      if (switched) counts.writesDroppedInAcceptCycle += n
      else {
        const lb = bank[L]
        if (inp.wt_wr_en) {
          if (!Number.isInteger(inp.wt_wr_row) || inp.wt_wr_row < 0 || inp.wt_wr_row >= R) v(c, `write to invalid row ${inp.wt_wr_row}`)
          else { lb.W[inp.wt_wr_row] = [...inp.wt_wr_data]; lb.fresh.add(inp.wt_wr_row) }
        }
        if (inp.act_wr_en) { lb.x = [...inp.act_wr_data]; lb.freshAct = true }
        if (lb.completeAt < 0 && isComplete(lb)) lb.completeAt = c
        counts.writesAccepted += n
      }
    }

    // ── retention: decided once, in the bank's first IDLE cycle after DONE ──
    for (const b of [0, 1] as const) {
      const k = bank[b]
      if (k.decideAt === c) {
        k.decideAt = -1
        if (inp.acc_retain === 0) { k.clearedInIdle = true; if (!k.pristine) { k.acc = Array(R).fill(0n); k.ovf = Array(R).fill(false) } }
        else if (!k.pristine) k.retainedPending = true
      } else if (k.retainedPending && inp.acc_retain === 0) counts.retainLowWhileRetained++
      if (!k.idleOpen) continue
      if (k.idleCloseAt >= 0 && c >= k.idleCloseAt) { k.idleOpen = false; continue }
      // The bank leaves IDLE one edge after it holds every weight row or the activation vector.
      if (k.idleCloseAt < 0 && (k.fresh.size === R || k.freshAct)) k.idleCloseAt = c + 1
    }

    // ── P2: load_ready ⇔ fresh (within two cycles) for the load bank after this edge ──
    const L2 = (post.ab === 1 ? 0 : 1) as 0 | 1
    const lb2 = bank[L2]
    if (post.lr === 1 && !isComplete(lb2)) v(c, `P2 load_ready=1 but load bank ${L2} has ${lb2.fresh.size}/${R} fresh rows and ${lb2.freshAct ? 1 : 0}/1 activation`)
    if (post.lr === 0 && isComplete(lb2) && lb2.completeAt >= 0 && c >= lb2.completeAt + 2) v(c, `P2 load bank ${L2} has a complete fresh load since cycle ${lb2.completeAt} but load_ready=0`)

    // ── P3: the active run's exact output protocol ──
    if (run) {
      const k = c - run.s
      const ackBits = inp.ack & ALL
      if (post.ab !== run.bank) v(c, `run on bank ${run.bank} (started ${run.s}) but active_bank=${post.ab}`)
      if (k >= 1 && k <= C + 1 && ackBits) counts.acksIgnoredEarly += popcount(ackBits)
      if (k < C) {
        if (post.bz !== 1 || post.dn !== 0 || post.ov !== 0) v(c, `P3 run cycle ${k}/${C}: expected busy=1 done=0 valid=0, saw busy=${post.bz} done=${post.dn} valid=${post.ov}`)
      } else if (k === C) {
        if (post.bz !== 0 || post.dn !== 1 || post.ov !== 0) v(c, `P3 run entered DONE: expected busy=0 done=1 valid=0, saw busy=${post.bz} done=${post.dn} valid=${post.ov}`)
        if (!accEq(post.acc, run.acc) || post.of !== run.ovfMask) v(c, `P3 result acc=[${post.acc}] ovf=${post.of}, functional reference acc=[${run.acc}] ovf=${run.ovfMask}`)
      } else if (k === C + 1) {
        if (post.ov !== ALL || post.dn !== 1) v(c, `P3 output_valid=${post.ov} done=${post.dn} one cycle after DONE — every row must be valid (earlier acknowledgements are ignored)`)
        if (!accEq(post.acc, run.acc) || post.of !== run.ovfMask) v(c, `P3 presented acc=[${post.acc}] ovf=${post.of}, functional reference acc=[${run.acc}] ovf=${run.ovfMask}`)
        else if (post.ov === ALL) { run.verified = true; counts.runsVerified++ }
      } else {
        const accepted = ackBits & prev.ov
        const ignored = ackBits & ~prev.ov
        counts.acksAccepted += popcount(accepted)
        counts.acksIgnoredRepeated += popcount(ignored)
        const expOv = prev.ov & ~ackBits
        if (prev.ov !== 0 && ackBits === 0) counts.delayedAckCycles++
        if (accepted !== 0 && expOv !== 0) counts.partialAckCycles++
        if (expOv !== 0) {
          if (post.ov !== expOv || post.dn !== 1) v(c, `P3 output_valid=${post.ov} done=${post.dn}, expected valid=${expOv} done=1 (rows clear only when acknowledged while valid)`)
          if (!accEq(post.acc, run.acc) || post.of !== run.ovfMask) v(c, `P3 unacknowledged result changed: acc=[${post.acc}] ovf=${post.of}, expected acc=[${run.acc}] ovf=${run.ovfMask}`)
        } else {
          if (post.ov !== 0 || post.dn !== 0) v(c, `P3 every row acknowledged but output_valid=${post.ov} done=${post.dn}`)
          if (!run.verified) v(c, `run started at cycle ${run.s} completed without presenting a verified result`)
          const b = bank[run.bank]
          b.idleOpen = true; b.idleCloseAt = -1; b.clearedInIdle = false   // IDLE from the next cycle
          b.decideAt = c + 1                                                 // retention decided there
          run = null
        }
      }
    } else if (!switched) {
      if (post.bz !== 0 || post.dn !== 0 || post.ov !== 0) v(c, `activity without an accepted start: busy=${post.bz} done=${post.dn} valid=${post.ov}`)
      if (inp.ack & ALL) counts.acksIgnoredStray += popcount(inp.ack & ALL)
    }
  }
  if (run) v(stimulus.length - 1, `run started at cycle ${run.s} on bank ${run.bank} never completed (result not consumed)`)
  return { ok: violations.length === 0, violations, counts }
}

/** Minimum coverage a manifest trace must reach for its protocol verdict to count. */
export const PROTOCOL_REQUIRED_COVERAGE: ReadonlyArray<keyof ProtocolCounts> = Object.freeze([
  'runsVerified', 'startsRejectedNoReload', 'startsRejectedPartial', 'startsHeldBySwitchOk',
  'runsAbortedByReset', 'retainedRuns', 'retainLowWhileRetained', 'writesDroppedInAcceptCycle', 'acksIgnoredEarly',
  'acksIgnoredRepeated', 'partialAckCycles', 'delayedAckCycles',
] as Array<keyof ProtocolCounts>)

/** Coverage reasons: required counters that are zero. */
export function protocolCoverageGaps(c: ProtocolCounts, extra: ReadonlyArray<keyof ProtocolCounts> = []): string[] {
  const out: string[] = []
  for (const k of [...PROTOCOL_REQUIRED_COVERAGE, ...extra]) if (!(Number(c?.[k]) > 0)) out.push(`protocol coverage ${k}=0`)
  return out
}
