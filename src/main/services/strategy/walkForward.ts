import { randomUUID } from 'crypto'
import type { BacktestConfig, Bar, StrategyId, StrategyParams, Trade } from '../../../shared/strategy'
import { DEFAULT_BACKTEST, resolveParams, warmupBars } from './engine'
import { exactHash, researchRecord, type ResearchRecord } from './research'
import { assertValidBars, resolveRiskLimits, type RiskLimits } from './experiment'
import { recordDecision, type DecisionRecord } from '../aitrader/decisionRecord'

/**
 * W-04: rolling walk-forward backtesting with strict train / validation / held-out separation.
 *
 * A single out-of-sample split (see experiment.ts) answers "is this one choice overfit?". A rolling
 * walk-forward answers the harder question — "does the WAY we choose a strategy hold up as the market
 * moves through time?" — by sliding three contiguous, non-overlapping windows across the series:
 *
 *   TRAIN      — candidates are evaluated and risk-gated here (in-sample reference).
 *   VALIDATION — the best eligible candidate is SELECTED here, by its validation return. The
 *                validation window is NOT the held-out test, so selection never sees the test.
 *   TEST       — the selected candidate is run ONCE here (held out), and that after-cost result is
 *                what is reported for the fold. The window then rolls forward by `step` and repeats.
 *
 * For every fold it records: the market REGIME of the test window (bull/bear/sideways), the result
 * against buy-and-hold, transaction costs / slippage / turnover / drawdown, and a SIMULATED
 * execution ledger (order / fill / rejection / cancellation records). Across folds it aggregates
 * per-regime performance, learns from REJECTED strategies, and binds the whole history to an exact
 * fingerprint so the experiment history is reproducible and tamper-evident.
 *
 * Everything is OFFLINE and SIMULATED: pure functions over the bars handed in, reusing the pure
 * backtest engine. No order is ever placed, nothing is wired to a broker, and all the research-
 * integrity safeguards from experiment.ts (bar validation, strict risk limits, immutable journal,
 * exact fingerprints) are preserved.
 */

export const WALK_FORWARD_ENGINE_VERSION = '1'
export const WF_STRATEGY_VERSION = `engine-1+walkforward-${WALK_FORWARD_ENGINE_VERSION}`

export type Regime = 'bull' | 'bear' | 'sideways'
export type ExecutionKind = 'order' | 'fill' | 'rejection' | 'cancellation'

export interface WalkForwardConfig {
  trainBars: number
  validationBars: number
  testBars: number
  /** How far the window rolls each fold. Default = testBars (non-overlapping test windows). */
  step?: number
  riskLimits?: Partial<RiskLimits>
  /** |buy-and-hold return| above this classifies a test window bull/bear; else sideways. Default 0.05. */
  regimeThreshold?: number
}

/** A half-open bar-index range [from, to). */
export interface Segment { from: number; to: number }
export interface Fold { index: number; train: Segment; validation: Segment; test: Segment }

export interface ExecutionRecord {
  kind: ExecutionKind
  foldIndex: number
  strategyId: StrategyId
  side: 'buy' | 'sell' | null
  qty: number
  price: number | null
  at: string
  reason: string
}

export interface CandidateFoldEval {
  strategyId: StrategyId
  params: StrategyParams
  eligible: boolean
  rejectedBy: string | null
  trainReturn: number
  validationReturn: number
  selected: boolean
}

export interface FoldOutcome {
  index: number
  trainFrom: string; trainTo: string
  validationFrom: string; validationTo: string
  testFrom: string; testTo: string
  regime: Regime
  buyHoldTestReturn: number
  candidates: CandidateFoldEval[]
  selected: {
    strategyId: StrategyId; params: StrategyParams
    validationReturn: number; testReturn: number; testDrawdown: number
    turnover: number; totalFees: number; totalSpreadCost: number
    beatBuyHold: boolean
    /** Reproducible hashes of the selected strategy's validation and test research records. */
    validationInputsFingerprint: string; testInputsFingerprint: string; testResultHash: string
  } | null
  executions: ExecutionRecord[]
}

export interface RegimeStats {
  regime: Regime
  folds: number
  avgTestReturn: number
  avgBuyHold: number
  beatBuyHoldRate: number
}

export interface RejectedStrategyLesson {
  key: string
  count: number
  /** descriptive, never a trading instruction */
  lesson: string
}

export interface WalkForwardResult {
  id: string
  at: string
  engineVersion: string
  symbol: string
  offline: boolean
  config: Required<Omit<WalkForwardConfig, 'riskLimits'>> & { riskLimits: RiskLimits }
  folds: FoldOutcome[]
  regimes: RegimeStats[]
  aggregate: {
    foldCount: number
    avgTestReturn: number
    avgTurnover: number
    totalFees: number
    worstDrawdown: number
    beatBuyHoldRate: number
  }
  /** Learning from REJECTED strategies, aggregated across folds (descriptive only). */
  rejectedLessons: RejectedStrategyLesson[]
  /** The complete, immutable decision journal across all folds. */
  decisions: ReadonlyArray<DecisionRecord>
  /** Exact fingerprint binding the whole walk-forward history; reproduce/tamper-check compare to it. */
  fingerprint: string
  warnings: string[]
}

function newId(given?: string): string {
  if (given && given.trim()) return given.trim()
  try { return `wf-${randomUUID()}` } catch { return `wf-${Date.now()}` }
}

function freezeDecision(d: DecisionRecord): DecisionRecord {
  Object.freeze(d.dataSources); Object.freeze(d.provenanceIds)
  return Object.freeze(d)
}

/**
 * Plan the rolling folds. Each fold is three contiguous, non-overlapping windows
 * (train → validation → test); the window rolls forward by `step`. Throws if the sizes are invalid
 * or no whole fold fits in the series.
 */
export function planFolds(barCount: number, cfg: WalkForwardConfig): Fold[] {
  const { trainBars, validationBars, testBars } = cfg
  const step = cfg.step ?? testBars
  for (const [name, v] of [['trainBars', trainBars], ['validationBars', validationBars], ['testBars', testBars], ['step', step]] as const) {
    if (!Number.isInteger(v) || v < 1) throw new Error(`${name} must be a positive integer (got ${v})`)
  }
  const span = trainBars + validationBars + testBars
  const folds: Fold[] = []
  let start = 0, index = 0
  while (start + span <= barCount) {
    const tStart = start, vStart = start + trainBars, teStart = start + trainBars + validationBars, end = start + span
    folds.push({
      index: index++,
      train: { from: tStart, to: vStart },
      validation: { from: vStart, to: teStart },
      test: { from: teStart, to: end },
    })
    start += step
  }
  if (!folds.length) throw new Error(`no whole fold fits: need at least ${span} bars, have ${barCount}`)
  return folds
}

function resolveCandidate(config: BacktestConfig): BacktestConfig {
  return { ...DEFAULT_BACKTEST, ...config, params: resolveParams(config.strategyId, config.params) }
}

/** The risk gate on a fold's TRAIN record (test-size is guaranteed by fold planning). */
function foldRiskGate(rec: ResearchRecord, trainBars: number, limits: RiskLimits): string | null {
  if (trainBars <= warmupBars(rec.strategyId, rec.params)) return 'data:insufficient-training-bars'
  if (rec.summary.maxDrawdown > limits.maxDrawdown) return 'risk:max-drawdown'
  if (rec.summary.exposure > limits.maxExposure) return 'risk:max-exposure'
  if (rec.summary.tradeCount < limits.minTrades) return 'risk:min-trades'
  return null
}

function classifyRegime(buyHold: number, threshold: number): Regime {
  if (buyHold > threshold) return 'bull'
  if (buyHold < -threshold) return 'bear'
  return 'sideways'
}

/** Turnover: total entry notional traded over the test, as a multiple of starting capital. */
function turnoverOf(trades: Trade[], startingCapital: number): number {
  if (!(startingCapital > 0)) return 0
  const notional = trades.reduce((a, t) => a + t.qty * t.entryPrice, 0)
  return notional / startingCapital
}

/** A SIMULATED execution ledger for one fold: orders, fills, cancellations and pre-trade rejections. */
function executionLedger(foldIndex: number, strategyId: StrategyId, trades: Trade[], rejected: CandidateFoldEval[]): ExecutionRecord[] {
  const out: ExecutionRecord[] = []
  for (const r of rejected) {
    out.push({ kind: 'rejection', foldIndex, strategyId: r.strategyId, side: null, qty: 0, price: null, at: '', reason: r.rejectedBy ?? 'not selected' })
  }
  for (const t of trades) {
    out.push({ kind: 'order', foldIndex, strategyId, side: 'buy', qty: t.qty, price: t.entryPrice, at: t.entryTime, reason: 'entry signal' })
    out.push({ kind: 'fill', foldIndex, strategyId, side: 'buy', qty: t.qty, price: t.entryPrice, at: t.entryTime, reason: 'filled at next open' })
    out.push({ kind: 'order', foldIndex, strategyId, side: 'sell', qty: t.qty, price: t.exitPrice, at: t.exitTime, reason: `exit (${t.exitReason})` })
    // An end-of-test forced close is a CANCELLATION (the strategy did not choose to exit); a stop or
    // a signal exit is a genuine FILL.
    out.push({
      kind: t.exitReason === 'end-of-test' ? 'cancellation' : 'fill',
      foldIndex, strategyId, side: 'sell', qty: t.qty, price: t.exitPrice, at: t.exitTime,
      reason: t.exitReason === 'end-of-test' ? 'position force-closed at end of window (cancelled, not a strategy exit)' : `filled on ${t.exitReason}`,
    })
  }
  return out
}

const mean = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0

/**
 * Run a rolling walk-forward over the bars with the candidate strategies. Returns the full history:
 * per-fold selection and test results, per-regime aggregates, a simulated execution ledger, learning
 * from rejected strategies, an immutable journal, and a binding fingerprint.
 */
export function runWalkForward(bars: Bar[], candidates: BacktestConfig[], cfg: WalkForwardConfig, opts: { id?: string; at?: string; symbol?: string } = {}): WalkForwardResult {
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at))) throw new Error(`invalid walk-forward timestamp "${opts.at}"`)
  if (!Array.isArray(candidates) || candidates.length === 0) throw new Error('a walk-forward needs at least one candidate strategy')
  assertValidBars(bars)
  const limits = resolveRiskLimits(cfg.riskLimits)
  const regimeThreshold = cfg.regimeThreshold ?? 0.05
  if (!Number.isFinite(regimeThreshold) || regimeThreshold < 0) throw new Error('regimeThreshold must be a non-negative finite number')
  const step = cfg.step ?? cfg.testBars
  const folds = planFolds(bars.length, cfg)
  const at = (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString()
  const symbol = opts.symbol ?? ''
  const resolvedCandidates = candidates.map(resolveCandidate)

  const foldOutcomes: FoldOutcome[] = []
  const decisions: DecisionRecord[] = []
  const rejectedCounts = new Map<string, number>()

  for (const fold of folds) {
    const train = bars.slice(fold.train.from, fold.train.to)
    const validation = bars.slice(fold.validation.from, fold.validation.to)
    const test = bars.slice(fold.test.from, fold.test.to)
    const trainSource = `offline:${symbol || 'bars'}:fold${fold.index}:train:${train[0]?.t ?? ''}..${train[train.length - 1]?.t ?? ''}`
    const validationSource = `offline:${symbol || 'bars'}:fold${fold.index}:validation`
    const testSource = `offline:${symbol || 'bars'}:fold${fold.index}:held-out`

    // Evaluate every candidate on TRAIN (risk gate) and VALIDATION (selection metric).
    const evals: (CandidateFoldEval & { _trainRec: ResearchRecord; _valRec: ResearchRecord })[] = resolvedCandidates.map(config => {
      const { record: trainRec } = researchRecord(train, config, symbol, { at })
      const { record: valRec } = researchRecord(validation, config, symbol, { at })
      const rejectedBy = foldRiskGate(trainRec, train.length, limits)
      return {
        strategyId: config.strategyId, params: config.params,
        eligible: rejectedBy === null, rejectedBy,
        trainReturn: trainRec.summary.totalReturn, validationReturn: valRec.summary.totalReturn,
        selected: false, _trainRec: trainRec, _valRec: valRec,
      }
    })

    // SELECT on VALIDATION (never on the held-out test): best validation return among eligible,
    // tie-break on the smaller validation drawdown.
    const eligible = evals.filter(e => e.eligible)
    const best = [...eligible].sort((a, b) =>
      b.validationReturn - a.validationReturn || a._valRec.summary.maxDrawdown - b._valRec.summary.maxDrawdown)[0] ?? null
    if (best) best.selected = true

    // Journal every candidate on this fold (immutable). Learning from rejections accrues here.
    for (const e of evals) {
      const acted = e === best
      if (!acted) { const key = e.rejectedBy ?? 'selection:validation-underperformed'; rejectedCounts.set(key, (rejectedCounts.get(key) ?? 0) + 1) }
      decisions.push(freezeDecision(recordDecision({
        at, symbol: symbol || e.strategyId, side: null,
        action: acted ? 'acted' : 'rejected',
        reasoning: acted
          ? `fold ${fold.index}: selected on validation return ${(e.validationReturn * 100).toFixed(2)}% (train ${(e.trainReturn * 100).toFixed(2)}%)`
          : e.eligible
            ? `fold ${fold.index}: validation return ${(e.validationReturn * 100).toFixed(2)}% did not top the field`
            : `fold ${fold.index}: rejected by ${e.rejectedBy} on the training window`,
        strategyId: e.strategyId, strategyVersion: WF_STRATEGY_VERSION,
        dataSources: acted ? [trainSource, validationSource, testSource] : [trainSource, validationSource],
        rejectedBy: acted ? undefined : (e.rejectedBy ?? 'selection:validation-underperformed'),
      })))
    }

    // Run the selected candidate ONCE on the held-out TEST window.
    let selected: FoldOutcome['selected'] = null
    let regime: Regime = 'sideways'
    let buyHoldTestReturn = 0
    let executions: ExecutionRecord[] = []
    const rejectedThisFold = evals.filter(e => e !== best)
    if (best) {
      const config = resolvedCandidates.find(c => c.strategyId === best.strategyId && JSON.stringify(c.params) === JSON.stringify(best.params))!
      const valRec = best._valRec
      const { record: testRec, result: testResult } = researchRecord(test, config, symbol, { at })
      buyHoldTestReturn = testResult.buyHoldReturn
      regime = classifyRegime(buyHoldTestReturn, regimeThreshold)
      selected = {
        strategyId: best.strategyId, params: best.params,
        validationReturn: best.validationReturn, testReturn: testRec.summary.totalReturn,
        testDrawdown: testRec.summary.maxDrawdown,
        turnover: turnoverOf(testResult.trades, testResult.startingCapital),
        totalFees: testRec.summary.totalFees, totalSpreadCost: testRec.summary.totalSpreadCost,
        beatBuyHold: testRec.summary.totalReturn > buyHoldTestReturn,
        validationInputsFingerprint: valRec.inputsFingerprint,
        testInputsFingerprint: testRec.inputsFingerprint, testResultHash: testRec.resultHash,
      }
      executions = executionLedger(fold.index, best.strategyId, testResult.trades, rejectedThisFold)
    } else {
      // No eligible candidate this fold — still classify the regime from buy-and-hold on the test bars.
      const { result: bhResult } = researchRecord(test, resolvedCandidates[0], symbol, { at })
      buyHoldTestReturn = bhResult.buyHoldReturn
      regime = classifyRegime(buyHoldTestReturn, regimeThreshold)
      executions = executionLedger(fold.index, resolvedCandidates[0].strategyId, [], rejectedThisFold)
    }

    foldOutcomes.push({
      index: fold.index,
      trainFrom: train[0]?.t ?? '', trainTo: train[train.length - 1]?.t ?? '',
      validationFrom: validation[0]?.t ?? '', validationTo: validation[validation.length - 1]?.t ?? '',
      testFrom: test[0]?.t ?? '', testTo: test[test.length - 1]?.t ?? '',
      regime, buyHoldTestReturn,
      candidates: evals.map(({ _trainRec, _valRec, ...rest }) => rest),
      selected, executions,
    })
  }

  // Per-regime aggregation.
  const regimes: RegimeStats[] = (['bull', 'bear', 'sideways'] as Regime[]).map(r => {
    const inR = foldOutcomes.filter(f => f.regime === r)
    const withSel = inR.filter(f => f.selected)
    return {
      regime: r, folds: inR.length,
      avgTestReturn: mean(withSel.map(f => f.selected!.testReturn)),
      avgBuyHold: mean(inR.map(f => f.buyHoldTestReturn)),
      beatBuyHoldRate: withSel.length ? withSel.filter(f => f.selected!.beatBuyHold).length / withSel.length : 0,
    }
  }).filter(r => r.folds > 0)

  const selectedFolds = foldOutcomes.filter(f => f.selected)
  const aggregate = {
    foldCount: foldOutcomes.length,
    avgTestReturn: mean(selectedFolds.map(f => f.selected!.testReturn)),
    avgTurnover: mean(selectedFolds.map(f => f.selected!.turnover)),
    totalFees: selectedFolds.reduce((a, f) => a + f.selected!.totalFees, 0),
    worstDrawdown: selectedFolds.reduce((a, f) => Math.max(a, f.selected!.testDrawdown), 0),
    beatBuyHoldRate: selectedFolds.length ? selectedFolds.filter(f => f.selected!.beatBuyHold).length / selectedFolds.length : 0,
  }

  const totalRejections = [...rejectedCounts.values()].reduce((a, b) => a + b, 0)
  const rejectedLessons: RejectedStrategyLesson[] = [...rejectedCounts.entries()]
    .map(([key, count]) => ({ key, count, lesson: `"${key}" rejected ${count} of ${totalRejections} candidate-folds (${totalRejections ? ((count / totalRejections) * 100).toFixed(0) : '0'}%). A record of what was turned down, not advice to trade it.` }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))

  const warnings: string[] = []
  if (foldOutcomes.length < 3) warnings.push(`Only ${foldOutcomes.length} fold(s): a walk-forward wants more rolls to be meaningful.`)
  if (!selectedFolds.length) warnings.push('No candidate was selected in any fold (all rejected by risk limits).')

  const resolvedConfig = {
    trainBars: cfg.trainBars, validationBars: cfg.validationBars, testBars: cfg.testBars,
    step, regimeThreshold, riskLimits: limits,
  }
  const result: WalkForwardResult = {
    id: newId(opts.id), at, engineVersion: WALK_FORWARD_ENGINE_VERSION, symbol,
    offline: true,
    config: resolvedConfig,
    folds: foldOutcomes, regimes, aggregate, rejectedLessons,
    decisions: Object.freeze(decisions),
    fingerprint: '', warnings,
  }
  result.fingerprint = computeWalkForwardFingerprint(result)
  return result
}

/** Bind the whole walk-forward history to an exact fingerprint (ids/timestamps excluded). */
export function computeWalkForwardFingerprint(result: WalkForwardResult): string {
  return exactHash({
    engineVersion: WALK_FORWARD_ENGINE_VERSION,
    symbol: result.symbol,
    config: result.config,
    folds: result.folds.map(f => ({
      index: f.index, regime: f.regime, buyHoldTestReturn: f.buyHoldTestReturn,
      trainFrom: f.trainFrom, trainTo: f.trainTo, validationFrom: f.validationFrom, validationTo: f.validationTo, testFrom: f.testFrom, testTo: f.testTo,
      candidates: f.candidates,
      selected: f.selected,
      executions: f.executions,
    })),
    regimes: result.regimes,
    aggregate: result.aggregate,
    rejectedLessons: result.rejectedLessons,
    journal: result.decisions.map(d => ({ symbol: d.symbol, action: d.action, reasoning: d.reasoning, strategyId: d.strategyId, strategyVersion: d.strategyVersion, dataSources: d.dataSources, rejectedBy: d.rejectedBy })),
  })
}

/**
 * Independently reproduce a walk-forward history and detect tampering: recompute the fingerprint from
 * the stored result's own fields (any altered fold/selection/aggregate/journal is caught), and re-run
 * the whole walk-forward from the bars and confirm the fresh run binds to the same fingerprint.
 */
export function reproduceWalkForward(result: WalkForwardResult, bars: Bar[], candidates: BacktestConfig[]): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []
  if (computeWalkForwardFingerprint(result) !== result.fingerprint) {
    reasons.push('the walk-forward result does not match its own fingerprint — a bound field was altered after it was recorded (tampering)')
  }
  if (result.engineVersion !== WALK_FORWARD_ENGINE_VERSION) reasons.push(`engine version ${result.engineVersion} != ${WALK_FORWARD_ENGINE_VERSION}`)
  let fresh: WalkForwardResult
  try {
    fresh = runWalkForward(bars, candidates, { ...result.config, riskLimits: result.config.riskLimits })
  } catch (err) {
    return { reproducible: false, reasons: [...reasons, `re-running failed: ${err instanceof Error ? err.message : String(err)}`] }
  }
  if (fresh.fingerprint !== result.fingerprint) reasons.push('re-running the walk-forward on these bars produced a different fingerprint — it does not reproduce')
  return { reproducible: reasons.length === 0, reasons }
}
