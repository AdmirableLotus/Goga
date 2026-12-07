import { randomUUID } from 'crypto'
import type { BacktestConfig, Bar, StrategyId, StrategyParams } from '../../../shared/strategy'
import { DEFAULT_BACKTEST, resolveParams, warmupBars } from './engine'
import { exactHash, researchRecord, reproduceResearch, type ResearchRecord } from './research'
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
 * On top of that:
 *   - RISK LIMITS gate candidates before selection: a candidate whose IN-SAMPLE max drawdown,
 *     exposure or trade count breaks a limit is rejected and can never be selected.
 *   - BASELINES: the held-out return is compared against buy-and-hold on the same held-out bars and
 *     against cash (0%). The verdict is whether the strategy actually beat them out-of-sample.
 *   - An IMMUTABLE DECISION JOURNAL records every candidate considered and why it was acted on or
 *     rejected (complete `DecisionRecord`s, frozen), so the experiment cannot flatter itself by
 *     hiding the candidates that lost.
 *   - REPRODUCIBLE: each segment is a reproducible research record, and the whole experiment carries
 *     an exact fingerprint; `reproduceExperiment` re-runs it and proves it lands bit-for-bit.
 *
 * It is OFFLINE and EXPERIMENTAL: pure functions over the bars handed in, no network, no broker, no
 * order ever placed, nothing wired to live trading. The strategy version string ties a decision to
 * the exact engine rules that made it.
 */

export const EXPERIMENT_ENGINE_VERSION = '1'
/** The version recorded on each decision: engine rules + experiment protocol, so a decision is traceable. */
export const STRATEGY_VERSION = `engine-1+experiment-${EXPERIMENT_ENGINE_VERSION}`

/** Risk limits an experiment enforces on a candidate's IN-SAMPLE behaviour before it may be selected. */
export interface RiskLimits {
  /** Reject a candidate whose in-sample max drawdown exceeds this fraction (0.5 = 50%). */
  maxDrawdown: number
  /** Reject a candidate with fewer than this many in-sample trades (too few to judge). */
  minTrades: number
  /** Reject a candidate whose in-sample time-in-market exceeds this fraction (1 = always allowed). */
  maxExposure: number
}

export const DEFAULT_RISK_LIMITS: RiskLimits = { maxDrawdown: 0.5, minTrades: 5, maxExposure: 1 }

/** Where to cut the bars into train and held-out. Exactly one of the two is used; trainFraction by default. */
export interface SplitSpec {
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
  decisions: DecisionRecord[]
  /** Exact fingerprint over every input and recorded result — reproducible to one ULP. */
  experimentFingerprint: string
  warnings: string[]
}

function newId(given?: string): string {
  if (given && given.trim()) return given.trim()
  try { return `exp-${randomUUID()}` } catch { return `exp-${Date.now()}` }
}

/** Recursively freeze a decision record (and its arrays) so the journal is immutable once written. */
function freezeDecision(d: DecisionRecord): DecisionRecord {
  Object.freeze(d.dataSources)
  Object.freeze(d.provenanceIds)
  return Object.freeze(d)
}

/**
 * The chronological split index: bars[0..index) are training, bars[index..] are held out. Bars are
 * assumed already in time order (the engine's contract). Throws if the spec is invalid or either
 * side would be empty.
 */
export function splitIndex(bars: Bar[], split: SplitSpec = {}): number {
  const n = bars.length
  if (n < 2) throw new Error('an experiment needs at least two bars to split into train and held-out')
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
 * Run an out-of-sample experiment: split the bars, evaluate each candidate IN-SAMPLE, reject those
 * that break a risk limit, SELECT the best eligible candidate on the training data alone, then run
 * that one ONCE on the held-out bars and compare it against buy-and-hold and cash. Returns the full
 * result with an immutable decision journal and an exact, reproducible fingerprint.
 *
 * Offline and order-free: it runs the pure engine over the bars it is handed and touches nothing else.
 */
export function runExperiment(bars: Bar[], candidates: BacktestConfig[], opts: ExperimentOptions = {}): ExperimentResult {
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at))) throw new Error(`invalid experiment timestamp "${opts.at}"`)
  if (!Array.isArray(candidates) || candidates.length === 0) throw new Error('an experiment needs at least one candidate strategy')
  const symbol = opts.symbol ?? ''
  const limits: RiskLimits = { ...DEFAULT_RISK_LIMITS, ...opts.riskLimits }
  const idx = splitIndex(bars, opts.split)
  const train = bars.slice(0, idx)
  const test = bars.slice(idx)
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

  const experimentFingerprint = exactHash({
    engineVersion: EXPERIMENT_ENGINE_VERSION,
    symbol, splitIndex: idx, riskLimits: limits,
    trainFingerprint: evals[0]?.inSample.dataFingerprint ?? '',
    testFingerprint: selected?.outOfSample.dataFingerprint ?? '',
    candidates: evals.map(e => e.inSample.inputsFingerprint),
    inSampleResults: evals.map(e => e.inSample.resultHash),
    selected: selected ? selected.outOfSample.inputsFingerprint : null,
    outOfSampleResult: selected ? selected.outOfSample.resultHash : null,
  })

  return {
    id: newId(opts.id), at, engineVersion: EXPERIMENT_ENGINE_VERSION, symbol,
    offline: evals.every(e => e.inSample.offline),
    split: {
      index: idx, trainBars: train.length, testBars: test.length,
      trainFrom: train[0]?.t ?? '', trainTo: train[train.length - 1]?.t ?? '',
      testFrom: test[0]?.t ?? '', testTo: test[test.length - 1]?.t ?? '',
    },
    riskLimits: limits, candidates: evals, selected, baselines, verdict,
    decisions, experimentFingerprint, warnings,
  }
}

/**
 * Re-run an experiment from its result and the ORIGINAL bars, and prove it reproduces: the same
 * split, the same per-candidate in-sample records (by hash), the same out-of-sample record, and the
 * same experiment fingerprint. Returns the reasons any of these diverged.
 */
export function reproduceExperiment(result: ExperimentResult, bars: Bar[]): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []
  if (result.engineVersion !== EXPERIMENT_ENGINE_VERSION) reasons.push(`the result was made with experiment engine version ${result.engineVersion}, but this is ${EXPERIMENT_ENGINE_VERSION}`)
  let idx: number
  try { idx = splitIndex(bars, { trainFraction: result.split.trainBars / bars.length }) } catch (err) { return { reproducible: false, reasons: [err instanceof Error ? err.message : String(err)] } }
  if (idx !== result.split.index) reasons.push(`the split moved: recomputed index ${idx} vs recorded ${result.split.index}`)
  const train = bars.slice(0, result.split.index)
  const test = bars.slice(result.split.index)
  for (const e of result.candidates) {
    const rep = reproduceResearch(e.inSample, train)
    if (!rep.reproducible) reasons.push(`candidate ${e.strategyId} in-sample did not reproduce: ${rep.reasons.join('; ')}`)
  }
  if (result.selected) {
    const rep = reproduceResearch(result.selected.outOfSample, test)
    if (!rep.reproducible) reasons.push(`the selected strategy's held-out result did not reproduce: ${rep.reasons.join('; ')}`)
  }
  return { reproducible: reasons.length === 0, reasons }
}
