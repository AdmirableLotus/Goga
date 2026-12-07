import { randomUUID } from 'crypto'
import type { BacktestConfig, Bar, StrategyId, StrategyParams } from '../../../shared/strategy'
import { DEFAULT_BACKTEST, resolveParams, warmupBars } from './engine'
import { exactHash, fingerprintBars, researchRecord, type ResearchRecord } from './research'
import { recordDecision, type DecisionRecord } from '../aitrader/decisionRecord'

/**
 * W-04: autonomous trading research — reproducible, out-of-sample strategy experiments.
 *
 * The one thing a backtest cannot tell you is whether a strategy is OVERFIT: tuned to the very
 * history it was measured on. An experiment answers that honestly by splitting the bars in time:
 *
 *   - TRAIN (in-sample): the earlier bars. Candidates are evaluated and the best is SELECTED here.
 *     The held-out bars are never seen during selection — that is the guarantee, enforced by code:
 *     the selection function is handed only the training records.
 *   - HELD-OUT (out-of-sample): the later bars. The selected strategy is run ONCE on them, as its
 *     own fresh series (no training leakage into its capital or its indicator warmup), and that
 *     out-of-sample result — after transaction costs, slippage, spread and the ATR stop, all from
 *     the existing engine — is what is compared against the baselines.
 *
 * Integrity, enforced in code:
 *   - INPUT VALIDATION: bars must have valid, strictly increasing (unique, in-order) timestamps and
 *     finite, internally consistent OHLCV; risk limits must be finite and in range. Bad input is
 *     refused, not silently coerced.
 *   - RISK LIMITS gate candidates before selection on their in-sample behaviour.
 *   - BASELINES: the held-out return is compared against buy-and-hold on the same held-out bars and
 *     against cash (0%). The verdict reports whether the strategy beat them and the train→test gap.
 *   - An IMMUTABLE DECISION JOURNAL: every candidate considered is a complete, frozen DecisionRecord,
 *     and the whole journal array is frozen too — not merely the individual records.
 *   - A BINDING FINGERPRINT over the WHOLE experiment: both data segments (always, even when nothing
 *     qualifies), candidate configs, risk limits, selection, outcomes, baselines, verdict and the
 *     journal. `reproduceExperiment` re-runs from the bars AND checks the stored result against its
 *     own fingerprint, so any tampering after the fact is detected.
 *
 * It is OFFLINE and EXPERIMENTAL: pure functions over the bars handed in, no network, no broker, no
 * order ever placed, nothing wired to live trading.
 */

export const EXPERIMENT_ENGINE_VERSION = '1'
/** The version recorded on each decision: engine rules + experiment protocol, so a decision is traceable. */
export const STRATEGY_VERSION = `engine-1+experiment-${EXPERIMENT_ENGINE_VERSION}`

/** Risk limits an experiment enforces on a candidate's IN-SAMPLE behaviour before it may be selected. */
export interface RiskLimits {
  /** Reject a candidate whose in-sample max drawdown exceeds this fraction (0.5 = 50%). 0..1. */
  maxDrawdown: number
  /** Reject a candidate with fewer than this many in-sample trades (too few to judge). Integer ≥ 0. */
  minTrades: number
  /** Reject a candidate whose in-sample time-in-market exceeds this fraction (1 = always allowed). 0..1. */
  maxExposure: number
}

export const DEFAULT_RISK_LIMITS: RiskLimits = { maxDrawdown: 0.5, minTrades: 5, maxExposure: 1 }

/** Where to cut the bars into train and held-out. Exactly one is used (index > date > fraction). */
export interface SplitSpec {
  /** An explicit boundary index: bars[0..index) train, bars[index..] held out. Used for reproduction. */
  index?: number
  /** Fraction of bars used for training; the rest is held out. Must be strictly between 0 and 1. */
  trainFraction?: number
  /** Or an explicit ISO date: bars with t < splitDate train, bars with t >= splitDate are held out. */
  splitDate?: string
}

export interface ExperimentOptions {
  symbol?: string
  split?: SplitSpec
  riskLimits?: Partial<RiskLimits>
  id?: string
  at?: string
}

export interface CandidateEvaluation {
  strategyId: StrategyId
  params: StrategyParams
  config: BacktestConfig
  /** The reproducible in-sample (training) research record. */
  inSample: ResearchRecord
  /** True when the candidate passed every risk limit and so was eligible to be selected. */
  eligible: boolean
  /** The risk gate that rejected it, or null when eligible. */
  rejectedBy: string | null
  /** Whether this candidate was the one selected. */
  selected: boolean
}

export interface BaselineComparison {
  name: 'buy-and-hold' | 'cash'
  outOfSampleReturn: number
  /** Did the selected strategy's out-of-sample return beat this baseline? */
  beaten: boolean
}

export interface SelectedStrategy {
  strategyId: StrategyId
  params: StrategyParams
  config: BacktestConfig
  inSample: ResearchRecord
  outOfSample: ResearchRecord
  inSampleReturn: number
  outOfSampleReturn: number
  /** In-sample minus out-of-sample return: the overfitting gap (positive = worse out of sample). */
  degradation: number
}

export interface ExperimentResult {
  id: string
  at: string
  engineVersion: string
  symbol: string
  offline: boolean
  /** The exact fingerprints of BOTH data segments — always present, even when nothing qualifies. */
  dataFingerprints: { train: string; heldOut: string }
  split: {
    index: number
    trainBars: number
    testBars: number
    trainFrom: string; trainTo: string
    testFrom: string; testTo: string
  }
  riskLimits: RiskLimits
  candidates: CandidateEvaluation[]
  selected: SelectedStrategy | null
  baselines: BaselineComparison[]
  verdict: { beatBuyHold: boolean; beatCash: boolean; note: string }
  /** The complete, immutable decision journal: one record per candidate plus the final verdict. */
  decisions: ReadonlyArray<DecisionRecord>
  /** Exact fingerprint binding the WHOLE experiment; `reproduceExperiment` detects any tampering. */
  experimentFingerprint: string
  warnings: string[]
}

function newId(given?: string): string {
  if (given && given.trim()) return given.trim()
  try { return `exp-${randomUUID()}` } catch { return `exp-${Date.now()}` }
}

/** Recursively freeze a decision record (and its arrays) so a record cannot be altered once written. */
function freezeDecision(d: DecisionRecord): DecisionRecord {
  Object.freeze(d.dataSources)
  Object.freeze(d.provenanceIds)
  return Object.freeze(d)
}

const FINITE = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)

/**
 * Refuse bars that cannot be trusted as evidence: non-array/empty, an unparseable timestamp, a
 * timestamp that duplicates or precedes the previous one (out of order), or non-finite / internally
 * inconsistent OHLCV (non-positive price, negative volume, a high below a low/open/close, etc.).
 * Throws naming the offending bar; silent coercion is never allowed.
 */
export function assertValidBars(bars: Bar[]): void {
  if (!Array.isArray(bars) || bars.length === 0) throw new Error('bars must be a non-empty array')
  let prev = -Infinity
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]
    if (!b || typeof b !== 'object') throw new Error(`bar ${i} is not an object`)
    const t = Date.parse(b.t)
    if (Number.isNaN(t)) throw new Error(`bar ${i} has an invalid timestamp "${b.t}"`)
    if (t === prev) throw new Error(`bar ${i} has a duplicate timestamp "${b.t}"`)
    if (t < prev) throw new Error(`bar ${i} timestamp "${b.t}" is out of order (before the previous bar)`)
    prev = t
    for (const k of ['o', 'h', 'l', 'c', 'v'] as const) {
      if (!FINITE(b[k])) throw new Error(`bar ${i} has invalid ${k} (${String(b[k])})`)
    }
    if (b.o <= 0 || b.h <= 0 || b.l <= 0 || b.c <= 0) throw new Error(`bar ${i} has a non-positive price`)
    if (b.v < 0) throw new Error(`bar ${i} has negative volume`)
    if (b.h < b.l || b.h < b.o || b.h < b.c || b.l > b.o || b.l > b.c) throw new Error(`bar ${i} violates OHLC bounds (high ≥ open/close/low and low ≤ open/close)`)
  }
}

/** Validate and resolve the risk limits strictly: finite numbers, in range, minTrades an integer. */
export function resolveRiskLimits(given: Partial<RiskLimits> = {}): RiskLimits {
  const limits: RiskLimits = { ...DEFAULT_RISK_LIMITS, ...given }
  const range = (name: keyof RiskLimits, min: number, max: number, integer = false): void => {
    const v = limits[name]
    if (!FINITE(v)) throw new Error(`risk limit ${name} must be a finite number (got ${String(v)})`)
    if (v < min || v > max) throw new Error(`risk limit ${name} must be between ${min} and ${max} (got ${v})`)
    if (integer && !Number.isInteger(v)) throw new Error(`risk limit ${name} must be a whole number (got ${v})`)
  }
  range('maxDrawdown', 0, 1)
  range('maxExposure', 0, 1)
  range('minTrades', 0, Number.MAX_SAFE_INTEGER, true)
  return limits
}

/**
 * The chronological split index: bars[0..index) are training, bars[index..] are held out. Bars are
 * assumed already validated and in time order. Precedence: explicit index > splitDate > fraction.
 * Throws if the spec is invalid or either side would be empty.
 */
export function splitIndex(bars: Bar[], split: SplitSpec = {}): number {
  const n = bars.length
  if (n < 2) throw new Error('an experiment needs at least two bars to split into train and held-out')
  if (split.index !== undefined) {
    if (!Number.isInteger(split.index) || split.index <= 0 || split.index >= n) throw new Error(`split index ${split.index} is out of range for ${n} bars`)
    return split.index
  }
  if (split.splitDate !== undefined) {
    if (Number.isNaN(Date.parse(split.splitDate))) throw new Error(`invalid split date "${split.splitDate}"`)
    const cut = Date.parse(split.splitDate)
    const idx = bars.findIndex(b => Date.parse(b.t) >= cut)
    if (idx <= 0 || idx >= n) throw new Error('the split date leaves the training or held-out set empty')
    return idx
  }
  const frac = split.trainFraction ?? 0.7
  if (!(frac > 0 && frac < 1)) throw new Error(`trainFraction must be strictly between 0 and 1 (got ${frac})`)
  const idx = Math.floor(n * frac)
  if (idx <= 0 || idx >= n) throw new Error('the split fraction leaves the training or held-out set empty')
  return idx
}

/** The resolved config a candidate actually runs with (engine defaults merged, params resolved). */
function resolveCandidate(config: BacktestConfig): BacktestConfig {
  return { ...DEFAULT_BACKTEST, ...config, params: resolveParams(config.strategyId, config.params) }
}

/** Which risk gate (if any) rejects this candidate given its in-sample record and the segment sizes. */
function riskGate(rec: ResearchRecord, trainBars: number, testBars: number, limits: RiskLimits): string | null {
  const warmup = warmupBars(rec.strategyId, rec.params)
  if (trainBars <= warmup) return 'data:insufficient-training-bars'
  if (testBars <= warmup) return 'data:insufficient-held-out-bars'
  if (rec.summary.maxDrawdown > limits.maxDrawdown) return 'risk:max-drawdown'
  if (rec.summary.exposure > limits.maxExposure) return 'risk:max-exposure'
  if (rec.summary.tradeCount < limits.minTrades) return 'risk:min-trades'
  return null
}

/**
 * The exact fingerprint that binds the WHOLE experiment to a single hash: both data segments, the
 * split, the risk limits, every candidate (config, eligibility, rejecting gate, in-sample inputs and
 * result), the selection, its out-of-sample outcome and overfitting gap, the baselines, the verdict,
 * and the journal — by their deterministic CONTENT, not their random ids or timestamps. Recomputing
 * this from a stored result and comparing to its recorded fingerprint detects any tampering.
 */
export function computeExperimentFingerprint(result: ExperimentResult): string {
  return exactHash({
    engineVersion: EXPERIMENT_ENGINE_VERSION,
    symbol: result.symbol,
    split: {
      index: result.split.index, trainBars: result.split.trainBars, testBars: result.split.testBars,
      trainFrom: result.split.trainFrom, trainTo: result.split.trainTo, testFrom: result.split.testFrom, testTo: result.split.testTo,
    },
    dataFingerprints: result.dataFingerprints,
    riskLimits: result.riskLimits,
    candidates: result.candidates.map(c => ({
      strategyId: c.strategyId, params: c.params, config: c.config,
      eligible: c.eligible, rejectedBy: c.rejectedBy, selected: c.selected,
      inInputs: c.inSample.inputsFingerprint, inResult: c.inSample.resultHash,
    })),
    selected: result.selected ? {
      strategyId: result.selected.strategyId, params: result.selected.params, config: result.selected.config,
      inInputs: result.selected.inSample.inputsFingerprint, inResult: result.selected.inSample.resultHash,
      outInputs: result.selected.outOfSample.inputsFingerprint, outResult: result.selected.outOfSample.resultHash,
      inSampleReturn: result.selected.inSampleReturn, outOfSampleReturn: result.selected.outOfSampleReturn, degradation: result.selected.degradation,
    } : null,
    baselines: result.baselines.map(b => ({ name: b.name, outOfSampleReturn: b.outOfSampleReturn, beaten: b.beaten })),
    verdict: result.verdict,
    journal: result.decisions.map(d => ({
      symbol: d.symbol, side: d.side, action: d.action, reasoning: d.reasoning,
      strategyId: d.strategyId, strategyVersion: d.strategyVersion, dataSources: d.dataSources, rejectedBy: d.rejectedBy,
    })),
  })
}

/**
 * Run an out-of-sample experiment: validate the bars and limits, split, evaluate each candidate
 * IN-SAMPLE, reject those that break a risk limit, SELECT the best eligible candidate on the training
 * data alone, then run that one ONCE on the held-out bars and compare it against buy-and-hold and
 * cash. Returns the full result with an immutable decision journal and a binding fingerprint.
 *
 * Offline and order-free: it runs the pure engine over the bars it is handed and touches nothing else.
 */
export function runExperiment(bars: Bar[], candidates: BacktestConfig[], opts: ExperimentOptions = {}): ExperimentResult {
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at))) throw new Error(`invalid experiment timestamp "${opts.at}"`)
  if (!Array.isArray(candidates) || candidates.length === 0) throw new Error('an experiment needs at least one candidate strategy')
  assertValidBars(bars)
  const symbol = opts.symbol ?? ''
  const limits = resolveRiskLimits(opts.riskLimits)
  const idx = splitIndex(bars, opts.split)
  const train = bars.slice(0, idx)
  const test = bars.slice(idx)
  // ALWAYS fingerprint both segments — even if no candidate qualifies, the held-out data is pinned.
  const dataFingerprints = { train: fingerprintBars(train), heldOut: fingerprintBars(test) }
  const at = (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString()
  const trainSource = `offline:${symbol || 'bars'}:train:${train[0]?.t ?? ''}..${train[train.length - 1]?.t ?? ''}`
  const testSource = `offline:${symbol || 'bars'}:held-out:${test[0]?.t ?? ''}..${test[test.length - 1]?.t ?? ''}`
  const warnings: string[] = []
  const decisions: DecisionRecord[] = []

  // 1. IN-SAMPLE evaluation of every candidate (training bars only). The held-out bars are NOT used
  //    here — selection can never see them.
  const evals: CandidateEvaluation[] = candidates.map(raw => {
    const config = resolveCandidate(raw)
    const { record } = researchRecord(train, config, symbol, { at })
    const rejectedBy = riskGate(record, train.length, test.length, limits)
    return { strategyId: config.strategyId, params: config.params, config, inSample: record, eligible: rejectedBy === null, rejectedBy, selected: false }
  })

  // 2. SELECT the best ELIGIBLE candidate on the in-sample result: higher total return, breaking ties
  //    on the smaller max drawdown. A transparent default, not a claim about the future.
  const eligible = evals.filter(e => e.eligible)
  const best = [...eligible].sort((a, b) =>
    b.inSample.summary.totalReturn - a.inSample.summary.totalReturn || a.inSample.summary.maxDrawdown - b.inSample.summary.maxDrawdown,
  )[0] ?? null
  if (best) best.selected = true

  // Journal: one complete, immutable decision per candidate.
  for (const e of evals) {
    const acted = e === best
    decisions.push(freezeDecision(recordDecision({
      at, symbol: symbol || e.strategyId, side: null,
      action: acted ? 'acted' : 'rejected',
      reasoning: acted
        ? `selected: best in-sample total return ${(e.inSample.summary.totalReturn * 100).toFixed(2)}% among ${eligible.length} eligible candidate(s), max drawdown ${(e.inSample.summary.maxDrawdown * 100).toFixed(2)}%`
        : e.eligible
          ? `not selected: in-sample total return ${(e.inSample.summary.totalReturn * 100).toFixed(2)}% did not top the field`
          : `rejected by ${e.rejectedBy}: in-sample drawdown ${(e.inSample.summary.maxDrawdown * 100).toFixed(2)}%, exposure ${(e.inSample.summary.exposure * 100).toFixed(0)}%, ${e.inSample.summary.tradeCount} trade(s)`,
      strategyId: e.strategyId, strategyVersion: STRATEGY_VERSION,
      dataSources: [trainSource],
      rejectedBy: acted ? undefined : (e.rejectedBy ?? 'selection:underperformed-in-sample'),
    })))
  }

  // 3. OUT-OF-SAMPLE: run the selected strategy ONCE on the held-out bars (its own fresh series), and
  //    compare after costs against buy-and-hold and cash on those same bars.
  let selected: SelectedStrategy | null = null
  const baselines: BaselineComparison[] = []
  let verdict = { beatBuyHold: false, beatCash: false, note: 'no eligible candidate: every candidate broke a risk limit, so none was selected.' }

  if (best) {
    const { record: oos, result: oosResult } = researchRecord(test, best.config, symbol, { at })
    const inR = best.inSample.summary.totalReturn
    const outR = oos.summary.totalReturn
    const buyHold = oosResult.buyHoldReturn
    selected = {
      strategyId: best.strategyId, params: best.params, config: best.config,
      inSample: best.inSample, outOfSample: oos,
      inSampleReturn: inR, outOfSampleReturn: outR, degradation: inR - outR,
    }
    const beatBuyHold = outR > buyHold
    const beatCash = outR > 0
    baselines.push({ name: 'buy-and-hold', outOfSampleReturn: buyHold, beaten: beatBuyHold })
    baselines.push({ name: 'cash', outOfSampleReturn: 0, beaten: beatCash })
    verdict = {
      beatBuyHold, beatCash,
      note: `Out of sample, ${best.strategyId} returned ${(outR * 100).toFixed(2)}% vs buy-and-hold ${(buyHold * 100).toFixed(2)}% and cash 0.00%`
        + ` (in-sample was ${(inR * 100).toFixed(2)}%, a ${((inR - outR) * 100).toFixed(2)}pp train→test gap).`
        + ` This describes this history only — it is not a prediction and no order was placed.`,
    }
    // The final verdict is itself journalled, immutably, with both segments as data sources.
    decisions.push(freezeDecision(recordDecision({
      at, symbol: symbol || best.strategyId, side: null,
      action: beatBuyHold && beatCash ? 'acted' : 'rejected',
      reasoning: verdict.note,
      strategyId: best.strategyId, strategyVersion: STRATEGY_VERSION,
      dataSources: [trainSource, testSource],
      rejectedBy: beatBuyHold && beatCash ? undefined : 'held-out:did-not-beat-baselines',
    })))

    if (selected.degradation > 0.2) warnings.push(`Large train→test gap (${(selected.degradation * 100).toFixed(1)}pp): the in-sample result may be overfit.`)
    if (!beatBuyHold) warnings.push('The selected strategy did NOT beat buy-and-hold out of sample.')
  } else {
    warnings.push('No candidate passed the risk limits, so nothing was selected or tested out of sample.')
  }
  if (test.length < 60) warnings.push(`Held-out set is only ${test.length} bars — a short out-of-sample test.`)
  if (candidates.length < 2) warnings.push('Only one candidate: an experiment with a field of candidates gives selection something to do.')

  const result: ExperimentResult = {
    id: newId(opts.id), at, engineVersion: EXPERIMENT_ENGINE_VERSION, symbol,
    offline: evals.every(e => e.inSample.offline),
    dataFingerprints,
    split: {
      index: idx, trainBars: train.length, testBars: test.length,
      trainFrom: train[0]?.t ?? '', trainTo: train[train.length - 1]?.t ?? '',
      testFrom: test[0]?.t ?? '', testTo: test[test.length - 1]?.t ?? '',
    },
    riskLimits: limits, candidates: evals, selected, baselines, verdict,
    // Freeze the WHOLE journal array, not just each record — the journal is immutable once written.
    decisions: Object.freeze(decisions),
    experimentFingerprint: '', warnings,
  }
  result.experimentFingerprint = computeExperimentFingerprint(result)
  return result
}

/**
 * Independently reproduce the whole experiment and detect any tampering. It does two things:
 *   1. TAMPER CHECK — recompute the fingerprint from the stored result's OWN contents and compare to
 *      its recorded `experimentFingerprint`. A mismatch means a bound field (a baseline, the verdict,
 *      the selection, a candidate, …) was altered after the result was recorded.
 *   2. REPRODUCTION — re-run the entire experiment from the ORIGINAL bars at the recorded split and
 *      risk limits, and confirm the fresh run lands on the same fingerprint.
 * Returns the reasons any of these diverged.
 */
export function reproduceExperiment(result: ExperimentResult, bars: Bar[]): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []
  if (computeExperimentFingerprint(result) !== result.experimentFingerprint) {
    reasons.push('the experiment result does not match its own fingerprint — a bound field was altered after it was recorded (tampering)')
  }
  if (result.engineVersion !== EXPERIMENT_ENGINE_VERSION) {
    reasons.push(`the result was made with experiment engine version ${result.engineVersion}, but this is ${EXPERIMENT_ENGINE_VERSION}`)
  }
  let fresh: ExperimentResult
  try {
    fresh = runExperiment(bars, result.candidates.map(c => c.config), {
      symbol: result.symbol, split: { index: result.split.index }, riskLimits: result.riskLimits,
    })
  } catch (err) {
    return { reproducible: false, reasons: [...reasons, `re-running the experiment failed: ${err instanceof Error ? err.message : String(err)}`] }
  }
  if (fresh.experimentFingerprint !== result.experimentFingerprint) {
    reasons.push('re-running the experiment on these bars produced a different fingerprint — it does not reproduce')
  }
  return { reproducible: reasons.length === 0, reasons }
}
