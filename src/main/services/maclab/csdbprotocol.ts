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
 * CP-091 additions:
 *   Records          Every stimulus and port record is validated before use: bits are 0/1,
 *                    ack/output_valid/ovf fit ROWS bits, write data are INT8 vectors of COLS
 *                    entries, accumulators are INT32 integers, free_cyc is a 32-bit count, and
 *                    busy/done and output_valid-without-done are contradictions. A malformed,
 *                    missing or contradictory record ends the check with a violation.
 *   Values           acc/ovf are checked on EVERY cycle out of reset: while computing they must
 *                    equal the exact partial sum after k columns; outside a run they must equal
 *                    the active bank's retained result, or zero after a clear decision or reset.
 *   Coverage         PROTOCOL_MIN_COVERAGE gives a minimum count for every mandatory scenario;
 *                    a single occurrence is not coverage.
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
  /** CP-091: cycles in which a weight row and the activation vector were both accepted. */
  simultaneousWrites: number
  /** CP-091: compute cycles whose partial sums were checked against the functional reference. */
  partialSumChecks: number
  /** CP-091: cycles outside a run whose acc/ovf were checked against the active bank's state. */
  idleAccChecks: number
  /** CP-091: retention decisions with acc_retain=0 that cleared a non-zero result. */
  clearsVerified: number
  /** CP-091: accepted starts that accumulated onto a non-zero retained result. */
  retainsVerified: number
  /** CP-091: resets asserted while a result was being presented (DONE / output_valid). */
  resetsWithPendingOutput: number
  /** CP-091: resets asserted while a bank held a retained, not yet consumed result. */
  resetsWhileRetained: number
  /** CP-091: verified runs per bank. */
  runsVerifiedBank0: number
  runsVerifiedBank1: number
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
  /** CP-091: exact port values after k = 0..COLS-1 compute columns. */
  partial: Array<{ acc: number[]; ovf: number }>
  verified: boolean
}

const maskOf = (ovf: boolean[]) => ovf.reduce((m, b, r) => m | (b ? 1 << r : 0), 0)

/** Column-by-column accumulation (one column per compute cycle, as the array does). */
function accumulate(base: { acc: bigint[]; ovf: boolean[] }, W: number[][], x: number[], saturate: boolean) {
  const acc = [...base.acc], ovf = [...base.ovf]
  const steps: Array<{ acc: number[]; ovf: number }> = [{ acc: acc.map(Number), ovf: maskOf(ovf) }]
  for (let c = 0; c < x.length; c++) {
    for (let r = 0; r < W.length; r++) {
      let v = acc[r] + BigInt(W[r][c]) * BigInt(x[c])
      if (v > I32_MAX || v < I32_MIN) { ovf[r] = true; v = saturate ? (v > I32_MAX ? I32_MAX : I32_MIN) : BigInt.asIntN(32, v) }
      acc[r] = v
    }
    steps.push({ acc: acc.map(Number), ovf: maskOf(ovf) })
  }
  return { acc, ovf, steps }
}

const isBit = (x: unknown): boolean => x === 0 || x === 1
const isIntIn = (x: unknown, lo: number, hi: number): boolean => typeof x === 'number' && Number.isInteger(x) && x >= lo && x <= hi
const isInt8Vec = (v: unknown, n: number): boolean => Array.isArray(v) && v.length === n && v.every(e => isIntIn(e, -128, 127))

/** CP-091: domain check of one stimulus record. Returns a reason, or null when well-formed. */
export function protocolStimulusIssue(inp: unknown, rows: number, cols: number): string | null {
  if (inp === null || typeof inp !== 'object') return 'stimulus record is missing'
  const i = inp as Record<string, unknown>
  for (const k of ['rst_n', 'wt_wr_en', 'act_wr_en', 'start', 'acc_retain']) if (!isBit(i[k])) return `${k}=${JSON.stringify(i[k])} is not 0 or 1`
  const rowBits = Math.max(1, Math.ceil(Math.log2(Math.max(rows, 2))))
  if (!isIntIn(i.ack, 0, (1 << rows) - 1)) return `ack=${JSON.stringify(i.ack)} is not a ${rows}-bit value`
  if (!isIntIn(i.wt_wr_row, 0, (1 << rowBits) - 1)) return `wt_wr_row=${JSON.stringify(i.wt_wr_row)} is not a ${rowBits}-bit row index`
  if (!isInt8Vec(i.wt_wr_data, cols)) return `wt_wr_data is not ${cols} INT8 values`
  if (!isInt8Vec(i.act_wr_data, cols)) return `act_wr_data is not ${cols} INT8 values`
  return null
}

/** CP-091: domain and consistency check of one port record. Returns a reason, or null. */
export function protocolPostIssue(post: unknown, rows: number): string | null {
  if (post === null || typeof post !== 'object') return 'port record is missing'
  const p = post as Record<string, unknown>
  for (const k of ['ab', 'lr', 'sok', 'bz', 'dn']) if (!isBit(p[k])) return `${k}=${JSON.stringify(p[k])} is not 0 or 1`
  const all = (1 << rows) - 1
  for (const k of ['ov', 'of']) if (!isIntIn(p[k], 0, all)) return `${k}=${JSON.stringify(p[k])} is not a ${rows}-bit value`
  if (!isIntIn(p.fc, 0, 0xFFFFFFFF)) return `fc=${JSON.stringify(p.fc)} is not a 32-bit count`
  if (!Array.isArray(p.acc) || p.acc.length !== rows || !p.acc.every(a => isIntIn(a, -2147483648, 2147483647)))
    return `acc is not ${rows} INT32 values`
  if (p.bz === 1 && p.dn === 1) return 'contradictory record: busy=1 and done=1'
  if (p.ov !== 0 && p.dn !== 1) return `contradictory record: output_valid=${p.ov} while done=0`
  return null
}

function zeroCounts(): ProtocolCounts {
  return {
    cycles: 0, resetCycles: 0, startsRequested: 0, startsAccepted: 0, startsRejectedNoReload: 0,
    startsRejectedPartial: 0, startsHeldBySwitchOk: 0, startsHeldInDoneWindow: 0, runsVerified: 0,
    runsAbortedByReset: 0, retainedRuns: 0, retainLowWhileRetained: 0, clearedRuns: 0, writesAccepted: 0,
    writesDroppedInAcceptCycle: 0, acksAccepted: 0, acksIgnoredEarly: 0, acksIgnoredRepeated: 0,
    acksIgnoredStray: 0, partialAckCycles: 0, delayedAckCycles: 0,
    simultaneousWrites: 0, partialSumChecks: 0, idleAccChecks: 0, clearsVerified: 0, retainsVerified: 0,
    resetsWithPendingOutput: 0, resetsWhileRetained: 0, runsVerifiedBank0: 0, runsVerifiedBank1: 0,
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

  // CP-091: every record is validated before it is used; a malformed record ends the check.
  for (let c = 0; c < stimulus.length; c++) {
    const si = protocolStimulusIssue(stimulus[c], R, C)
    if (si) { v(c, `malformed stimulus record: ${si}`); return { ok: false, violations, counts } }
    const pi = protocolPostIssue(posts[c], R)
    if (pi) { v(c, `malformed port record: ${pi}`); return { ok: false, violations, counts } }
  }
  if (stimulus[0].rst_n !== 0) v(0, 'trace must begin in reset (rst_n=0)')
  const accMatches = (post: ProtocolPost, acc: ReadonlyArray<number>, ovf: number) => accEq(post.acc, [...acc]) && post.of === ovf

  for (let c = 0; c < stimulus.length; c++) {
    const inp = stimulus[c], post = posts[c]
    counts.cycles++

    // ── reset ──
    if (inp.rst_n === 0) {
      counts.resetCycles++
      if (c > 0 && stimulus[c - 1].rst_n === 1) {
        const pp = posts[c - 1]
        if (pp.dn === 1 || pp.ov !== 0) counts.resetsWithPendingOutput++
        if (bank.some(b => b.retainedPending && b.acc.some(a => a !== 0n))) counts.resetsWhileRetained++
      }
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
      else {
        base = { acc: [...lb.acc], ovf: [...lb.ovf] }; counts.retainedRuns++
        if (base.acc.some(a => a !== 0n)) counts.retainsVerified++
      }
      const res = accumulate(base, lb.W, lb.x, p.saturate)
      lb.acc = res.acc; lb.ovf = res.ovf; lb.pristine = false
      lb.fresh = new Set(); lb.freshAct = false; lb.completeAt = -1
      lb.idleOpen = false; lb.idleCloseAt = -1; lb.clearedInIdle = false; lb.retainedPending = false
      run = { bank: L, s: c, acc: res.acc.map(Number), ovfMask: maskOf(res.ovf), partial: res.steps.slice(0, C), verified: false }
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
        if (inp.wt_wr_en && inp.act_wr_en) counts.simultaneousWrites++
        if (lb.completeAt < 0 && isComplete(lb)) lb.completeAt = c
        counts.writesAccepted += n
      }
    }

    // ── retention: decided once, in the bank's first IDLE cycle after DONE ──
    for (const b of [0, 1] as const) {
      const k = bank[b]
      if (k.decideAt === c) {
        k.decideAt = -1
        if (inp.acc_retain === 0) {
          k.clearedInIdle = true
          if (!k.pristine) { if (k.acc.some(a => a !== 0n)) counts.clearsVerified++; k.acc = Array(R).fill(0n); k.ovf = Array(R).fill(false) }
        }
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
        const ps = run.partial[k]
        if (!accMatches(post, ps.acc, ps.ovf)) v(c, `partial sum after ${k}/${C} columns acc=[${post.acc}] ovf=${post.of}, functional reference acc=[${ps.acc}] ovf=${ps.ovf}`)
        counts.partialSumChecks++
      } else if (k === C) {
        if (post.bz !== 0 || post.dn !== 1 || post.ov !== 0) v(c, `P3 run entered DONE: expected busy=0 done=1 valid=0, saw busy=${post.bz} done=${post.dn} valid=${post.ov}`)
        if (!accEq(post.acc, run.acc) || post.of !== run.ovfMask) v(c, `P3 result acc=[${post.acc}] ovf=${post.of}, functional reference acc=[${run.acc}] ovf=${run.ovfMask}`)
      } else if (k === C + 1) {
        if (post.ov !== ALL || post.dn !== 1) v(c, `P3 output_valid=${post.ov} done=${post.dn} one cycle after DONE — every row must be valid (earlier acknowledgements are ignored)`)
        if (!accEq(post.acc, run.acc) || post.of !== run.ovfMask) v(c, `P3 presented acc=[${post.acc}] ovf=${post.of}, functional reference acc=[${run.acc}] ovf=${run.ovfMask}`)
        else if (post.ov === ALL) { run.verified = true; counts.runsVerified++; if (run.bank === 0) counts.runsVerifiedBank0++; else counts.runsVerifiedBank1++ }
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
      // CP-091: outside a run the ports show the active bank's retained result, or zero after
      // its clear decision (or reset) — never anything else.
      const kb = bank[post.ab as 0 | 1]
      const expAcc = kb.acc.map(Number), expOvf = maskOf(kb.ovf)
      if (!accMatches(post, expAcc, expOvf)) v(c, `idle bank ${post.ab} shows acc=[${post.acc}] ovf=${post.of}, expected acc=[${expAcc}] ovf=${expOvf} (retained result or cleared)`)
      counts.idleAccChecks++
    }
  }
  if (run) v(stimulus.length - 1, `run started at cycle ${run.s} on bank ${run.bank} never completed (result not consumed)`)
  return { ok: violations.length === 0, violations, counts }
}

/** Mandatory protocol scenarios every manifest trace must exercise. */
export const PROTOCOL_REQUIRED_COVERAGE: ReadonlyArray<keyof ProtocolCounts> = Object.freeze([
  'runsVerified', 'startsRejectedNoReload', 'startsRejectedPartial', 'startsHeldBySwitchOk',
  'runsAbortedByReset', 'retainedRuns', 'retainLowWhileRetained', 'writesDroppedInAcceptCycle', 'acksIgnoredEarly',
  'acksIgnoredRepeated', 'partialAckCycles', 'delayedAckCycles',
  'simultaneousWrites', 'partialSumChecks', 'idleAccChecks', 'clearsVerified', 'retainsVerified',
  'resetsWithPendingOutput', 'resetsWhileRetained', 'runsVerifiedBank0', 'runsVerifiedBank1',
] as Array<keyof ProtocolCounts>)

/**
 * CP-091 P2: minimum count for each scenario. "Covered" means exercised this many times in one
 * trace, not merely once. Keys not listed need at least 1.
 */
export const PROTOCOL_MIN_COVERAGE: Readonly<Partial<Record<keyof ProtocolCounts, number>>> = Object.freeze({
  runsVerified: 20, runsVerifiedBank0: 8, runsVerifiedBank1: 8,
  startsRejectedNoReload: 3, startsRejectedPartial: 3, startsHeldBySwitchOk: 3, startsHeldInDoneWindow: 2,
  runsAbortedByReset: 1, retainedRuns: 3, retainsVerified: 2, retainLowWhileRetained: 3, clearsVerified: 3,
  writesDroppedInAcceptCycle: 3, acksIgnoredEarly: 4, acksIgnoredRepeated: 2, partialAckCycles: 3, delayedAckCycles: 10,
  simultaneousWrites: 4, partialSumChecks: 40, idleAccChecks: 40, resetsWithPendingOutput: 1, resetsWhileRetained: 1,
})

/** Coverage reasons: required counters below their minimum. */
export function protocolCoverageGaps(c: ProtocolCounts, extra: ReadonlyArray<keyof ProtocolCounts> = []): string[] {
  const out: string[] = []
  for (const k of new Set([...PROTOCOL_REQUIRED_COVERAGE, ...extra])) {
    const n = Number(c?.[k]), min = PROTOCOL_MIN_COVERAGE[k] ?? 1
    if (!(Number.isInteger(n) && n >= min)) out.push(`protocol coverage ${k}=${Number.isFinite(n) ? n : 'missing'} (minimum ${min})`)
  }
  return out
}

/**
 * CP-092 C6: strict counter validation — rejects missing, string-valued, negative, fractional,
 * NaN, infinite and unsafe-integer protocol counters. Does NOT use numeric coercion.
 * Returns an array of issue strings (empty when all counters are valid).
 */
export function protocolCounterIssues(c: unknown): string[] {
  const out: string[] = []
  if (c === null || typeof c !== 'object' || Array.isArray(c)) return ['counts is not an object']
  const obj = c as Record<string, unknown>
  const keys: ReadonlyArray<keyof ProtocolCounts> = [
    'cycles', 'resetCycles', 'startsRequested', 'startsAccepted', 'startsRejectedNoReload',
    'startsRejectedPartial', 'startsHeldBySwitchOk', 'startsHeldInDoneWindow', 'runsVerified',
    'runsAbortedByReset', 'retainedRuns', 'retainLowWhileRetained', 'clearedRuns', 'writesAccepted',
    'writesDroppedInAcceptCycle', 'acksAccepted', 'acksIgnoredEarly', 'acksIgnoredRepeated',
    'acksIgnoredStray', 'partialAckCycles', 'delayedAckCycles', 'simultaneousWrites',
    'partialSumChecks', 'idleAccChecks', 'clearsVerified', 'retainsVerified',
    'resetsWithPendingOutput', 'resetsWhileRetained', 'runsVerifiedBank0', 'runsVerifiedBank1',
  ]
  for (const k of keys) {
    const v = obj[k]
    if (v === undefined || v === null) { out.push(`${k} is missing`); continue }
    if (typeof v !== 'number') { out.push(`${k}=${JSON.stringify(v)} is not a number`); continue }
    if (!Number.isFinite(v)) { out.push(`${k}=${v} is not finite`); continue }
    if (!Number.isInteger(v)) { out.push(`${k}=${v} is not an integer`); continue }
    if (!Number.isSafeInteger(v)) { out.push(`${k}=${v} is not a safe integer`); continue }
    if (v < 0) out.push(`${k}=${v} is negative`)
  }
  return out
}
