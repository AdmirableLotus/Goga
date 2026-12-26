/**
 * W-07 CP-088 — authoritative hardware configuration manifest, run-data validation,
 * aggregate derivation, and exact testbench-output verification.
 *
 * This module is deliberately free of any toolchain or filesystem access so that every
 * acceptance rule can be unit-tested without Icarus/Yosys and reused by every runner.
 *
 * Rules (CP-088 P1/P2/P3):
 *  - The six required configurations are a deep-frozen, versioned manifest.
 *  - `allPassed` is TRUE only when the run collection covers EXACTLY the manifest
 *    (no missing, duplicate, unexpected or rejected configs) and every run executed,
 *    passed, and is internally consistent. Anything else is diagnostic, never acceptance.
 *  - Aggregates are always derived from the run records — never assigned.
 *  - A testbench PASS line is never trusted on its own: every row's accumulator and
 *    overflow flag is checked against the independent reference, counts must be exact,
 *    and timing comes from clock edges measured during the simulation.
 */

import { standardAcceleratorCases } from './macaccelerator'

export type HwMode = 'wrap' | 'saturate'
export interface HwConfig { readonly rows: number; readonly cols: number; readonly mode: HwMode }
export interface HwRun { name: string; W: number[][]; x: number[] }
export interface HwConfigWithRuns { rows: number; cols: number; mode: HwMode; runs: HwRun[] }

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    for (const v of Object.values(o as Record<string, unknown>)) deepFreeze(v)
    Object.freeze(o)
  }
  return o
}

export const HW_MANIFEST_VERSION = 'cp088-1'
export const HW_MIN_DIM = 1
export const HW_MAX_DIM = 8
export const HW_MODES: ReadonlyArray<HwMode> = deepFreeze(['wrap', 'saturate'] as HwMode[])

/** The six required hardware configurations. Deep-frozen; never derived from evidence. */
export const HW_REQUIRED_CONFIGS: ReadonlyArray<HwConfig> = deepFreeze([
  { rows: 4, cols: 4, mode: 'wrap' },
  { rows: 2, cols: 3, mode: 'wrap' },
  { rows: 3, cols: 2, mode: 'wrap' },
  { rows: 4, cols: 4, mode: 'saturate' },
  { rows: 2, cols: 3, mode: 'saturate' },
  { rows: 3, cols: 2, mode: 'saturate' },
] as HwConfig[])

/** Deterministic stimulus for every manifest configuration (fixed seed, native dimensions). */
export const HW_MANIFEST_STIMULUS = deepFreeze({ randomCount: 2, seed: 0x0C0FFEE8 })

export function hwConfigKey(c: { rows: number; cols: number; mode: string }): string {
  return `${c.rows}x${c.cols}x${c.mode}`
}

export const HW_REQUIRED_KEYS: ReadonlyArray<string> = deepFreeze(HW_REQUIRED_CONFIGS.map(hwConfigKey))

/** Verify the manifest has not been altered at runtime (frozen, 6 distinct valid entries). */
export function verifyManifestIntegrity(): string[] {
  const reasons: string[] = []
  if (!Object.isFrozen(HW_REQUIRED_CONFIGS)) reasons.push('manifest array is not frozen')
  if (HW_REQUIRED_CONFIGS.length !== 6) reasons.push(`manifest has ${HW_REQUIRED_CONFIGS.length} entries, expected 6`)
  const keys = new Set<string>()
  for (const c of HW_REQUIRED_CONFIGS) {
    if (!Object.isFrozen(c)) reasons.push(`manifest entry ${hwConfigKey(c)} is not frozen`)
    const r = validateHwConfig(c)
    if (r) reasons.push(`manifest entry invalid: ${r}`)
    keys.add(hwConfigKey(c))
  }
  if (keys.size !== HW_REQUIRED_CONFIGS.length) reasons.push('manifest contains duplicate configurations')
  return reasons
}

/** Validate dimensions and arithmetic mode. Returns a rejection reason, or null when valid. */
export function validateHwConfig(c: { rows: unknown; cols: unknown; mode: unknown }): string | null {
  if (c === null || typeof c !== 'object') return 'config is not an object'
  if (typeof c.rows !== 'number' || !Number.isInteger(c.rows) || c.rows < HW_MIN_DIM || c.rows > HW_MAX_DIM)
    return `rows=${String(c.rows)} is not a supported integer in [${HW_MIN_DIM},${HW_MAX_DIM}]`
  if (typeof c.cols !== 'number' || !Number.isInteger(c.cols) || c.cols < HW_MIN_DIM || c.cols > HW_MAX_DIM)
    return `cols=${String(c.cols)} is not a supported integer in [${HW_MIN_DIM},${HW_MAX_DIM}]`
  if (c.mode !== 'wrap' && c.mode !== 'saturate')
    return `mode="${String(c.mode)}" is not 'wrap' or 'saturate'`
  return null
}

/** Validate that every run's data matches the declared dimensions. Returns a reason or null. */
export function validateRunData(rows: number, cols: number, runs: unknown): string | null {
  if (!Array.isArray(runs) || runs.length === 0) return `config ${rows}x${cols} has no runs`
  if (runs.length > 256) return `config ${rows}x${cols} has ${runs.length} runs (testbench limit 256)`
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i] as HwRun
    if (!r || !Array.isArray(r.W) || !Array.isArray(r.x)) return `run ${i} is malformed`
    if (r.W.length !== rows) return `run ${i} has ${r.W.length} weight rows, config declares rows=${rows}`
    if (r.x.length !== cols) return `run ${i} has ${r.x.length} activations, config declares cols=${cols}`
    for (let j = 0; j < rows; j++) {
      if (!Array.isArray(r.W[j]) || r.W[j].length !== cols)
        return `run ${i} weight row ${j} does not have cols=${cols} entries`
    }
  }
  return null
}

/** Validate a requested config list; returns accepted configs (first occurrence) and rejections. */
export function screenConfigs<T extends { rows: number; cols: number; mode: HwMode; runs?: HwRun[] }>(
  configs: T[], requireRuns: boolean,
): { accepted: T[]; rejectedDims: Array<{ rows: number; cols: number; reason: string }> } {
  const accepted: T[] = []
  const rejectedDims: Array<{ rows: number; cols: number; reason: string }> = []
  const seen = new Set<string>()
  if (!Array.isArray(configs)) return { accepted, rejectedDims: [{ rows: NaN, cols: NaN, reason: 'configs is not an array' }] }
  for (const cfg of configs) {
    const bad = validateHwConfig(cfg)
    if (bad) { rejectedDims.push({ rows: cfg?.rows, cols: cfg?.cols, reason: bad }); continue }
    const key = hwConfigKey(cfg)
    if (seen.has(key)) { rejectedDims.push({ rows: cfg.rows, cols: cfg.cols, reason: `duplicate config ${key}` }); continue }
    if (requireRuns) {
      const badRuns = validateRunData(cfg.rows, cfg.cols, cfg.runs)
      if (badRuns) { rejectedDims.push({ rows: cfg.rows, cols: cfg.cols, reason: badRuns }); continue }
    }
    seen.add(key)
    accepted.push(cfg)
  }
  return { accepted, rejectedDims }
}

/** Deterministic manifest stimulus for one config (native dimensions, fixed seed). */
export function manifestRunsFor(c: { rows: number; cols: number }): HwRun[] {
  return standardAcceleratorCases({
    rows: c.rows, cols: c.cols,
    randomCount: HW_MANIFEST_STIMULUS.randomCount, seed: HW_MANIFEST_STIMULUS.seed,
  }).map(t => ({ name: t.name, W: t.W.map(r => [...r]), x: [...t.x] }))
}

/** The complete authoritative manifest with its deterministic stimulus. Fresh copy each call. */
export function manifestConfigsWithRuns(): HwConfigWithRuns[] {
  return HW_REQUIRED_CONFIGS.map(c => ({ rows: c.rows, cols: c.cols, mode: c.mode, runs: manifestRunsFor(c) }))
}

// ── Aggregation ─────────────────────────────────────────────────────────────

export type HwAggregateStatus = 'EMPTY' | 'INCONSISTENT' | 'FAILED' | 'BLOCKED' | 'INCOMPLETE' | 'PASSED'
export type HwScope = 'acceptance' | 'diagnostic'

export interface HwAggregate {
  allPassed: boolean
  anyRan: boolean
  status: HwAggregateStatus
  /** 'acceptance' only when the collection is exactly the manifest; otherwise 'diagnostic'. */
  scope: HwScope
  missingConfigs: string[]
  duplicateConfigs: string[]
  unexpectedConfigs: string[]
  inconsistencies: string[]
  executedCount: number
  passedCount: number
}

export interface HwAggregatableRun {
  rows: number; cols: number; mode: string
  ran: boolean; passed: boolean
  blocker: string | null; failureKind: string | null
}

/** Derive the aggregate verdict from the actual run records. Never trusts stored aggregates. */
/**
 * CP-091 P3: shape of one run record before anything else is read from it. A record must be a
 * non-null object with integer numeric dimensions and a known mode; a string "4" is not 4.
 * Returns a reason, or null when the record can be keyed and inspected.
 */
export function hwRecordShapeIssue(r: unknown): string | null {
  if (r === null || typeof r !== 'object' || Array.isArray(r)) return `record is ${r === null ? 'null' : Array.isArray(r) ? 'an array' : typeof r}, not an object`
  const x = r as Record<string, unknown>
  for (const k of ['rows', 'cols']) {
    if (typeof x[k] !== 'number' || !Number.isInteger(x[k]) || (x[k] as number) < 1)
      return `${k}=${JSON.stringify(x[k])} is not a positive integer number`
  }
  if (x.mode !== 'wrap' && x.mode !== 'saturate') return `mode=${JSON.stringify(x.mode)} is not 'wrap' or 'saturate'`
  return null
}

export function aggregateHwRuns(
  runs: ReadonlyArray<HwAggregatableRun>,
  rejectedDims: ReadonlyArray<unknown> = [],
  perRunInconsistency: (r: any) => string[] = () => [],
): HwAggregate {
  const list = Array.isArray(runs) ? runs : []
  const inconsistencies: string[] = []
  const counts = new Map<string, number>()
  for (const [i, r] of list.entries()) {
    const shape = hwRecordShapeIssue(r)
    if (shape) {
      // CP-091 P3: never keyed, never counted as executed or passed; the collection is INCONSISTENT.
      const key = `invalid-record-${i}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
      inconsistencies.push(`${key}: ${shape}`)
      continue
    }
    const key = hwConfigKey(r)
    counts.set(key, (counts.get(key) ?? 0) + 1)
    // CP-090 P4: execution flags are booleans. A string such as "false" is truthy and must
    // never count as a run or a pass; any non-boolean flag makes the collection INCONSISTENT.
    if (typeof r.ran !== 'boolean' || typeof r.passed !== 'boolean')
      inconsistencies.push(`${key}: execution flags must be boolean (ran=${JSON.stringify(r.ran)} passed=${JSON.stringify(r.passed)})`)
    if (r.passed && !r.ran) inconsistencies.push(`${key}: passed=true but ran=false`)
    if (r.passed && r.blocker !== null) inconsistencies.push(`${key}: passed=true but blocker is set`)
    if (r.passed && r.failureKind !== null) inconsistencies.push(`${key}: passed=true but failureKind=${r.failureKind}`)
    if (!r.passed && r.blocker === null) inconsistencies.push(`${key}: passed=false without a blocker`)
    for (const x of perRunInconsistency(r)) inconsistencies.push(`${key}: ${x}`)
  }
  const duplicateConfigs = [...counts].filter(([, n]) => n > 1).map(([k]) => k)
  const present = new Set(counts.keys())
  const missingConfigs = HW_REQUIRED_KEYS.filter(k => !present.has(k))
  const unexpectedConfigs = [...present].filter(k => !HW_REQUIRED_KEYS.includes(k))
  const valid = list.filter(r => hwRecordShapeIssue(r) === null)
  const executedCount = valid.filter(r => r.ran === true).length
  const passedCount = valid.filter(r => r.ran === true && r.passed === true).length
  const rejected = Array.isArray(rejectedDims) ? rejectedDims.length : 1
  const scope: HwScope =
    missingConfigs.length === 0 && duplicateConfigs.length === 0 && unexpectedConfigs.length === 0 &&
    rejected === 0 && list.length === HW_REQUIRED_KEYS.length ? 'acceptance' : 'diagnostic'

  let status: HwAggregateStatus
  if (list.length === 0) status = 'EMPTY'
  else if (inconsistencies.length > 0 || duplicateConfigs.length > 0) status = 'INCONSISTENT'
  else if (valid.some(r => (r.ran === true && r.passed !== true) ||
    (r.passed !== true && r.failureKind !== null && r.failureKind !== 'toolchain-missing'))) status = 'FAILED'
  else if (valid.some(r => r.ran !== true)) status = 'BLOCKED'
  else if (scope !== 'acceptance') status = 'INCOMPLETE'
  else status = 'PASSED'

  return {
    allPassed: status === 'PASSED',
    anyRan: executedCount > 0,
    status, scope, missingConfigs, duplicateConfigs, unexpectedConfigs, inconsistencies,
    executedCount, passedCount,
  }
}

/** Compare a stored aggregate with one re-derived from its runs. Returns reasons for mismatch. */
export function checkStoredAggregate(label: string, stored: Partial<HwAggregate>, derived: HwAggregate): string[] {
  const reasons: string[] = []
  const fields: Array<keyof HwAggregate> = [
    'allPassed', 'anyRan', 'status', 'scope', 'missingConfigs', 'duplicateConfigs',
    'unexpectedConfigs', 'inconsistencies', 'executedCount', 'passedCount',
  ]
  for (const f of fields) {
    if (JSON.stringify(stored[f]) !== JSON.stringify(derived[f]))
      reasons.push(`${label}.${f} does not derive from its run records (stored=${JSON.stringify(stored[f])} derived=${JSON.stringify(derived[f])})`)
  }
  if (derived.inconsistencies.length > 0)
    reasons.push(`${label} run records are inconsistent: ${derived.inconsistencies.join('; ')}`)
  return reasons
}

// ── Independent reference (BigInt) ──────────────────────────────────────────

const I32_MAX = 2147483647n
const I32_MIN = -2147483648n

/** Expected {acc, ovf} per run/row, computed independently of any emitted vector file. */
export function referenceRowOutputs(runs: HwRun[], mode: HwMode): Array<Array<{ acc: number; ovf: number }>> {
  return runs.map(run => run.W.map(wRow => {
    let exact = 0n
    for (let j = 0; j < run.x.length; j++) exact += BigInt(wRow[j]) * BigInt(run.x[j])
    const ovf = exact > I32_MAX || exact < I32_MIN ? 1 : 0
    let acc: bigint
    if (mode === 'saturate') acc = exact > I32_MAX ? I32_MAX : exact < I32_MIN ? I32_MIN : exact
    else acc = BigInt.asIntN(32, exact)
    return { acc: Number(acc), ovf }
  }))
}

// ── Exact testbench output verification (CP-088 P3) ─────────────────────────

export interface RowResult { run: number; row: number; acc: number; ovf: number }
export interface RunTiming { run: number; startEdge: number; captureEdge: number; latency: number }

export interface VecTbVerification {
  ok: boolean
  reasons: string[]
  reportedRuns: number
  reportedRowComparisons: number
  rowResults: RowResult[]
  runTiming: RunTiming[]
  /** Rising clock edges after reset release, counted by the testbench. */
  clockEdges: number
  /** DUT free-running cycle counter sampled at the same instant (independent of the TB count). */
  freeCyc: number
  overlapCycles: number
  tbParams: string
}

function allMatches(text: string, re: RegExp): RegExpMatchArray[] {
  return [...text.matchAll(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g'))]
}

/**
 * Verify DOUBLE_BUFFER_VEC testbench output exactly. `expected[run][row]` holds the
 * independent reference's {acc, ovf}. Nothing is defaulted: a missing measurement fails.
 */
export function verifyVecTbOutput(
  sim: string,
  p: { rows: number; cols: number; saturate: 0 | 1; expected: Array<Array<{ acc: number; ovf: number }>> },
): VecTbVerification {
  const reasons: string[] = []
  const nRuns = p.expected.length
  const out: VecTbVerification = {
    ok: false, reasons, reportedRuns: -1, reportedRowComparisons: -1, rowResults: [], runTiming: [],
    clockEdges: -1, freeCyc: -1, overlapCycles: -1, tbParams: '',
  }
  if (typeof sim !== 'string' || sim.length === 0) { reasons.push('empty simulator output'); return out }

  if (/(?:^|[^A-Za-z])(?:FAIL|MISMATCH|ERROR)(?![A-Za-z])/i.test(sim)) reasons.push('simulator output contains FAIL/MISMATCH/ERROR')

  const complete = allMatches(sim, /^DOUBLE_BUFFER_VEC: complete\s*$/im)
  if (complete.length !== 1) reasons.push(`expected exactly 1 completion marker, found ${complete.length}`)

  const pass = allMatches(sim, /^PASS:\s*DOUBLE_BUFFER_VEC\s+(\d+)\s+runs,\s*(\d+)\s+row-comparisons\s*$/im)
  const anyPassToken = allMatches(sim, /PASS/g).length
  if (pass.length !== 1) reasons.push(`expected exactly 1 well-formed PASS summary, found ${pass.length}`)
  if (anyPassToken !== pass.length) reasons.push(`found ${anyPassToken} PASS tokens but ${pass.length} well-formed PASS summaries (misleading PASS text)`)
  if (pass.length === 1) {
    out.reportedRuns = Number(pass[0][1])
    out.reportedRowComparisons = Number(pass[0][2])
    if (out.reportedRuns !== nRuns) reasons.push(`PASS reports ${out.reportedRuns} runs, expected ${nRuns}`)
    if (out.reportedRowComparisons !== nRuns * p.rows)
      reasons.push(`PASS reports ${out.reportedRowComparisons} row-comparisons, expected ${nRuns * p.rows}`)
  }

  const params = allMatches(sim, /^TB_PARAMS:\s*rows=(\d+)\s+cols=(\d+)\s+saturate=(\d+)\s*$/im)
  if (params.length !== 1) reasons.push(`expected exactly 1 TB_PARAMS line, found ${params.length}`)
  else {
    out.tbParams = params[0][0].trim()
    const [r, c, s] = [Number(params[0][1]), Number(params[0][2]), Number(params[0][3])]
    if (r !== p.rows || c !== p.cols || s !== p.saturate)
      reasons.push(`TB_PARAMS rows=${r} cols=${c} saturate=${s} do not match expected rows=${p.rows} cols=${p.cols} saturate=${p.saturate}`)
  }

  // Row-level numerical verification against the independent reference.
  const rowLines = allMatches(sim, /^ROW_RESULT:\s*run=(\d+)\s+row=(\d+)\s+acc=(-?\d+)\s+ovf=([01])\s*$/im)
  if (rowLines.length !== nRuns * p.rows)
    reasons.push(`expected ${nRuns * p.rows} ROW_RESULT lines, found ${rowLines.length}`)
  const seenRow = new Set<string>()
  let mismatches = 0
  for (const m of rowLines) {
    const rr: RowResult = { run: Number(m[1]), row: Number(m[2]), acc: Number(m[3]), ovf: Number(m[4]) }
    const k = `${rr.run}:${rr.row}`
    if (seenRow.has(k)) { reasons.push(`duplicate ROW_RESULT for run ${rr.run} row ${rr.row}`); continue }
    seenRow.add(k)
    if (rr.run >= nRuns || rr.row >= p.rows) { reasons.push(`ROW_RESULT run ${rr.run} row ${rr.row} out of range`); continue }
    if (!Number.isSafeInteger(rr.acc) || rr.acc < -2147483648 || rr.acc > 2147483647) { reasons.push(`ROW_RESULT run ${rr.run} row ${rr.row} acc=${m[3]} is outside the INT32 range`); continue }
    const exp = p.expected[rr.run][rr.row]
    if (rr.acc !== exp.acc || rr.ovf !== exp.ovf) {
      mismatches++
      if (mismatches <= 5) reasons.push(`run ${rr.run} row ${rr.row}: RTL acc=${rr.acc} ovf=${rr.ovf}, reference acc=${exp.acc} ovf=${exp.ovf}`)
    }
    out.rowResults.push(rr)
  }
  if (mismatches > 5) reasons.push(`… ${mismatches - 5} further row mismatches`)
  out.rowResults.sort((a, b) => a.run - b.run || a.row - b.row)

  // Measured timing (clock edges counted during simulation).
  const edges = allMatches(sim, /^CLOCK_EDGES:\s*(\d+)\s*$/im)
  const free = allMatches(sim, /^FREE_CYC:\s*(\d+)\s*$/im)
  const overlap = allMatches(sim, /^OVERLAP_CYCLES:\s*(\d+)\s*$/im)
  if (edges.length !== 1) reasons.push(`expected exactly 1 CLOCK_EDGES measurement, found ${edges.length}`)
  else out.clockEdges = Number(edges[0][1])
  if (free.length !== 1) reasons.push(`expected exactly 1 FREE_CYC measurement, found ${free.length}`)
  else out.freeCyc = Number(free[0][1])
  if (overlap.length !== 1) reasons.push(`expected exactly 1 OVERLAP_CYCLES measurement, found ${overlap.length}`)
  else out.overlapCycles = Number(overlap[0][1])
  if (edges.length === 1 && out.clockEdges <= 0) reasons.push('CLOCK_EDGES is zero — no clock activity measured')
  if (edges.length === 1 && free.length === 1 && out.freeCyc !== out.clockEdges)
    reasons.push(`DUT free_cyc=${out.freeCyc} disagrees with testbench clock-edge count ${out.clockEdges}`)
  if (overlap.length === 1 && edges.length === 1 && out.overlapCycles > out.clockEdges)
    reasons.push(`OVERLAP_CYCLES ${out.overlapCycles} exceeds measured clock edges ${out.clockEdges}`)

  const timing = allMatches(sim, /^RUN_TIMING:\s*run=(\d+)\s+start_edge=(\d+)\s+capture_edge=(\d+)\s*$/im)
  if (timing.length !== nRuns) reasons.push(`expected ${nRuns} RUN_TIMING lines, found ${timing.length}`)
  const seenRun = new Set<number>()
  for (const m of timing) {
    const t = { run: Number(m[1]), startEdge: Number(m[2]), captureEdge: Number(m[3]) }
    if (seenRun.has(t.run) || t.run >= nRuns) { reasons.push(`RUN_TIMING run ${t.run} duplicate or out of range`); continue }
    seenRun.add(t.run)
    if (!(t.captureEdge > t.startEdge)) reasons.push(`run ${t.run}: capture edge ${t.captureEdge} not after start edge ${t.startEdge}`)
    if (out.clockEdges >= 0 && t.captureEdge > out.clockEdges) reasons.push(`run ${t.run}: capture edge ${t.captureEdge} beyond total ${out.clockEdges}`)
    out.runTiming.push({ ...t, latency: t.captureEdge - t.startEdge })
  }
  out.runTiming.sort((a, b) => a.run - b.run)
  for (let i = 1; i < out.runTiming.length; i++)
    if (out.runTiming[i].startEdge <= out.runTiming[i - 1].startEdge)
      reasons.push(`run ${out.runTiming[i].run} started at edge ${out.runTiming[i].startEdge}, not after run ${out.runTiming[i - 1].run}`)

  // CP-090 P4: physical bounds from the RTL timing contract. A start is sampled one edge after
  // it is driven, the bank is busy COLS cycles, and output_valid follows DONE by one cycle, so a
  // capture can never come less than COLS+1 edges after its start (one edge of sampling
  // tolerance). The testbench starts a run only after the previous result was captured, a bank
  // must be completely loaded (ROWS weight rows + 1 activation write) before its first start,
  // and writes overlap computation for at most COLS cycles per run.
  const minLatency = p.cols + 1
  for (const t of out.runTiming)
    if (t.latency < minLatency) reasons.push(`run ${t.run}: latency ${t.latency} is below the minimum ${minLatency} edges the compute pipeline needs (impossible measurement)`)
  for (let i = 1; i < out.runTiming.length; i++)
    if (out.runTiming[i].startEdge <= out.runTiming[i - 1].captureEdge)
      reasons.push(`run ${out.runTiming[i].run} started at edge ${out.runTiming[i].startEdge}, before run ${out.runTiming[i - 1].run} was captured at edge ${out.runTiming[i - 1].captureEdge} (impossible measurement)`)
  if (out.runTiming.length > 0 && out.runTiming[0].run === 0 && out.runTiming[0].startEdge < p.rows + 1)
    reasons.push(`run 0 started at edge ${out.runTiming[0].startEdge}, before one complete load of ${p.rows + 1} writes was possible (impossible measurement)`)
  if (overlap.length === 1 && nRuns > 0 && out.overlapCycles > nRuns * p.cols)
    reasons.push(`OVERLAP_CYCLES ${out.overlapCycles} exceeds the ${nRuns * p.cols} compute cycles of ${nRuns} runs (impossible measurement)`)
  const minEdges = nRuns * (p.cols + 1) + p.rows + 1
  if (edges.length === 1 && nRuns > 0 && out.clockEdges < minEdges)
    reasons.push(`CLOCK_EDGES ${out.clockEdges} is below the ${minEdges} edges ${nRuns} runs need (impossible measurement)`)

  // CP-089: every recognised key line must be well-formed. A malformed duplicate next to a
  // well-formed line (e.g. a second "TB_PARAMS: rows=x") is rejected, never silently ignored.
  const strictKeys: Array<[RegExp, number, string]> = [
    [/^\s*TB_PARAMS\b.*$/im, params.length, 'TB_PARAMS'],
    [/^\s*ROW_RESULT\b.*$/im, rowLines.length, 'ROW_RESULT'],
    [/^\s*RUN_TIMING\b.*$/im, timing.length, 'RUN_TIMING'],
    [/^\s*CLOCK_EDGES\b.*$/im, edges.length, 'CLOCK_EDGES'],
    [/^\s*FREE_CYC\b.*$/im, free.length, 'FREE_CYC'],
    [/^\s*OVERLAP_CYCLES\b.*$/im, overlap.length, 'OVERLAP_CYCLES'],
    [/^\s*DOUBLE_BUFFER_VEC\b.*$/im, complete.length, 'DOUBLE_BUFFER_VEC completion'],
  ]
  for (const [re, wellFormed, label] of strictKeys) {
    const n = allMatches(sim, re).length
    if (n !== wellFormed) reasons.push(`${n - wellFormed} malformed ${label} line(s)`)
  }
  for (const [label, v] of [['CLOCK_EDGES', out.clockEdges], ['FREE_CYC', out.freeCyc], ['OVERLAP_CYCLES', out.overlapCycles]] as const) {
    if (v !== -1 && (!Number.isSafeInteger(v) || v > 0xFFFFFFFF)) reasons.push(`${label}=${v} is not a 32-bit count`)
  }

  out.ok = reasons.length === 0
  return out
}
