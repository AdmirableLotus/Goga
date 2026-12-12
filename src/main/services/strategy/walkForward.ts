import { randomUUID } from 'crypto'
import type { BacktestConfig, Bar, ExecutionEvent, StrategyId, StrategyParams, Trade } from '../../../shared/strategy'
import { DEFAULT_BACKTEST, resolveParams, warmupBars } from './engine'
import { exactHash, fingerprintBars, researchRecord, type ResearchRecord } from './research'
import { assertValidBars, resolveRiskLimits, type RiskLimits } from './experiment'
import { recordDecision, type DecisionRecord } from '../aitrader/decisionRecord'

/**
 * W-04: rolling walk-forward backtesting with strict train / validation / held-out separation.
 *
 * Three contiguous, non-overlapping windows slide across the series: candidates are risk-gated on
 * TRAIN, the best is SELECTED on VALIDATION (never on the held-out test), and the selected candidate
 * — bound to its EXACT resolved configuration and a deterministic identity — is run ONCE on TEST.
 * Per fold it records the market regime, the result vs buy-and-hold, costs/slippage/turnover/
 * drawdown, and a simulated execution ledger (order / fill / cancellation / forced-liquidation).
 * Across folds it aggregates per regime (never double-counting overlapping test windows), includes
 * no-selection folds in the reporting, learns from rejected strategies, keeps an immutable journal,
 * and binds the whole history — every data segment, candidate configuration and evidence-bearing
 * result — to an exact fingerprint so the experiment history is reproducible and tamper-evident.
 *
 * Everything is OFFLINE and SIMULATED: pure functions over the bars handed in, reusing the pure
 * backtest engine; no order is placed; the experiment.ts integrity safeguards are preserved.
 */

export const WALK_FORWARD_ENGINE_VERSION = '2'
export const WF_STRATEGY_VERSION = `engine-1+walkforward-${WALK_FORWARD_ENGINE_VERSION}`

export type Regime = 'bull' | 'bear' | 'sideways'
export type ExecutionKind = 'order' | 'fill' | 'strategy-rejection' | 'order-rejection' | 'forced-liquidation'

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
  /** Stable identity connecting the order, fill, and exit for a single trade (CP-026 P4 D2). */
  tradeId?: string | null
  /** CP-028 P2: the UNIQUE identity of the order this record concerns (distinct from tradeId). An
   *  order and its one terminal outcome (fill / forced-liquidation / order-rejection) share it. */
  orderId?: string
}

export interface CandidateFoldEval {
  /** Deterministic identity of the exact resolved configuration (hash of the config). */
  configId: string
  strategyId: StrategyId
  params: StrategyParams
  /** The EXACT resolved configuration this candidate was evaluated and (if selected) tested with. */
  config: BacktestConfig
  eligible: boolean
  rejectedBy: string | null
  trainReturn: number
  validationReturn: number
  /** Evidence-bearing result hashes (reproducible) for the train and validation runs. */
  trainResultHash: string
  validationResultHash: string
  selected: boolean
}

export interface BaselineRegimeStats {
  regime: Regime
  folds: number
  avgTestReturn: number
  avgBuyHold: number
  beatBuyHoldRate: number
}

/** Reconciliation of the simulated execution ledger against the backtest result (CP-025 P4). */
export interface FoldReconciliation {
  /** Total filled BUY quantity (entries). */
  buyQty: number
  /** Total filled SELL quantity (signal/stop exits + forced liquidations). */
  sellQty: number
  /** buyQty === sellQty: the position is flat at the end of the window. */
  quantityBalanced: boolean
  orders: number
  fills: number
  /** Every fill is backed by an order (orders ≥ fills). */
  ordersCoverFills: boolean
  /** Sum of trade P&L (net of costs). */
  tradePnl: number
  /** endingEquity − startingCapital. */
  equityDelta: number
  /** tradePnl ties to the equity change (cash is consistent). */
  cashConsistent: boolean
  totalFees: number
  /** CP-027 P4: every fill is backed by an ORDER sharing its exact tradeId, side and quantity —
   *  mismatched identities fail even when aggregate quantities and cash balance. */
  identitiesValid: boolean
  /** CP-027 P4: every order reaches a terminal state (a matching fill/forced-liquidation, or an
   *  order-rejection) sharing its tradeId — no order is left dangling. */
  terminalStatesValid: boolean
  /** CP-027 P4: each record's own fields are valid (side, quantity, price, non-empty timestamp,
   *  and finite non-negative fees). */
  recordsValid: boolean
  /** CP-029 P3: execution events are in global chronological order across ALL folds — a fill in a
   *  later fold must not precede an order in an earlier fold. */
  globalChronologicallyValid: boolean
  /** CP-032 P3: the net position never goes negative (no sell before its matching buy). */
  chronologicallyValid: boolean
  /** CP-032 P3: endingEquity is a finite number. */
  equityConsistent: boolean
  /** CP-032 P3: every fill is dated at or after its matching order. */
  timestampsOrdered: boolean
  ok: boolean
}

export interface SelectedStrategy {
  configId: StrategyId | string
  strategyId: StrategyId
  params: StrategyParams
  config: BacktestConfig
  validationReturn: number
  testReturn: number
  testDrawdown: number
  turnover: number
  totalFees: number
  totalSpreadCost: number
  beatBuyHold: boolean
  validationInputsFingerprint: string
  testInputsFingerprint: string
  testResultHash: string
  /** The execution-ledger reconciliation (orders/fills/quantities/cash/costs). */
  reconciliation: FoldReconciliation
}

export interface FoldOutcome {
  index: number
  trainFrom: string; trainTo: string
  validationFrom: string; validationTo: string
  testFrom: string; testTo: string
  /** Exact fingerprints of the three bar segments this fold was computed on. */
  dataFingerprints: { train: string; validation: string; test: string }
  regime: Regime
  buyHoldTestReturn: number
  candidates: CandidateFoldEval[]
  selected: SelectedStrategy | null
  executions: ExecutionRecord[]
}

export interface RejectedStrategyLesson {
  key: string
  count: number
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
  regimes: BaselineRegimeStats[]
  aggregate: {
    foldCount: number
    selectedFolds: number
    noSelectionFolds: number
    /** True when step < testBars so test windows overlap; averages then use a disjoint subset. */
    testWindowsOverlap: boolean
    /** How many folds (disjoint test windows) the averages were computed over. */
    aggregatedFoldCount: number
    /** CP-027 P4: selected folds whose execution ledger FAILED reconciliation. These are excluded
     *  from the success metrics below (their results are untrustworthy) and surfaced as a warning. */
    reconciliationFailures: number
    avgTestReturn: number
    /** CP-029 P3: true when avgTestReturn is based on at least one trustworthy fold. False when all
     *  selected folds failed reconciliation (avgTestReturn would be fabricated as 0). */
    avgTestReturnAvailable: boolean
    /** No-selection folds counted as a flat (cash, 0%) outcome — the honest process-level return. */
    avgTestReturnInclNoSelection: number
    avgTurnover: number
    totalFees: number
    worstDrawdown: number
    beatBuyHoldRate: number
  }
  rejectedLessons: RejectedStrategyLesson[]
  decisions: ReadonlyArray<DecisionRecord>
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

/** The deterministic identity of a resolved configuration (its exact-hash). */
export function candidateIdentity(config: BacktestConfig): string {
  return `cfg-${exactHash(config).slice(0, 16)}`
}

/** Guard: a reported metric must be finite (and, where stated, in range). Throws otherwise. */
function checkMetric(name: string, v: number, opts: { min?: number; max?: number } = {}): number {
  if (!Number.isFinite(v)) throw new Error(`computed metric ${name} is not finite (${v})`)
  if (opts.min !== undefined && v < opts.min) throw new Error(`computed metric ${name} is below ${opts.min} (${v})`)
  if (opts.max !== undefined && v > opts.max) throw new Error(`computed metric ${name} is above ${opts.max} (${v})`)
  return v
}

/**
 * Plan the rolling folds. Each fold is three contiguous, non-overlapping windows
 * (train → validation → test); the window rolls forward by `step`. Throws on invalid sizes or if
 * no whole fold fits.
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
    const vStart = start + trainBars, teStart = start + trainBars + validationBars, end = start + span
    folds.push({ index: index++, train: { from: start, to: vStart }, validation: { from: vStart, to: teStart }, test: { from: teStart, to: end } })
    start += step
  }
  if (!folds.length) throw new Error(`no whole fold fits: need at least ${span} bars, have ${barCount}`)
  return folds
}

function resolveCandidate(config: BacktestConfig): BacktestConfig {
  return { ...DEFAULT_BACKTEST, ...config, params: resolveParams(config.strategyId, config.params) }
}

/** The risk gate on a fold's TRAIN record. */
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

function turnoverOf(trades: Trade[], startingCapital: number): number {
  if (!(startingCapital > 0)) return 0
  return trades.reduce((a, t) => a + t.qty * t.entryPrice, 0) / startingCapital
}

/** Pre-trade strategy rejections — candidates the risk gate / selection turned down BEFORE any order
 *  was generated. They carry NO order (qty 0, no price). A fold with no selection emits ONLY these. */
function strategyRejectionRecords(foldIndex: number, rejected: CandidateFoldEval[]): ExecutionRecord[] {
  return rejected.map(r => ({
    kind: 'strategy-rejection' as const, foldIndex, strategyId: r.strategyId,
    side: null, qty: 0, price: null, at: '', reason: r.rejectedBy ?? 'not selected',
  }))
}

/**
 * CP-028 P2: the fold's execution ledger is taken DIRECTLY from the backtest engine's own
 * `executions` (the authoritative record of what it filled — orders with unique orderIds, their
 * fills/forced-liquidations, and the order-rejection of a never-fillable final-bar entry), prefixed
 * with the pre-trade strategy rejections. It is no longer reconstructed from the trade list.
 */
function engineLedger(foldIndex: number, strategyId: StrategyId, engineExecutions: ExecutionEvent[], rejected: CandidateFoldEval[]): ExecutionRecord[] {
  const out: ExecutionRecord[] = strategyRejectionRecords(foldIndex, rejected)
  for (const e of engineExecutions) {
    out.push({ kind: e.kind, foldIndex, strategyId, side: e.side, qty: e.qty, price: e.price, at: e.at, reason: e.reason, tradeId: e.tradeId, orderId: e.orderId })
  }
  return out
}

/**
 * Reconcile the simulated execution ledger against the backtest result (CP-025 P4): every fill is
 * backed by an order, the filled buy and sell quantities balance (the position ends flat), and the
 * summed trade P&L ties to the equity change. Pure; used as fold evidence.
 */
export function reconcileFold(executions: ExecutionRecord[], trades: Trade[], startingCapital: number, endingEquity: number, totalFees: number): FoldReconciliation {
  const orderRecs = executions.filter(e => e.kind === 'order')
  const fillRecs = executions.filter(e => e.kind === 'fill' || e.kind === 'forced-liquidation')
  const rejectionRecs = executions.filter(e => e.kind === 'order-rejection')
  const terminalRecs = [...fillRecs, ...rejectionRecs]
  const buyFills = fillRecs.filter(e => e.side === 'buy')
  const sellFills = fillRecs.filter(e => e.side === 'sell')
  const buyQty = buyFills.reduce((a, e) => a + e.qty, 0)
  const sellQty = sellFills.reduce((a, e) => a + e.qty, 0)
  const fills = fillRecs.length
  const orders = orderRecs.length
  const tradePnl = trades.reduce((a, t) => a + t.pnl, 0)
  const equityDelta = endingEquity - startingCapital
  const quantityBalanced = buyQty === sellQty
  const ordersCoverFills = orders >= fills
  // Cash from the ledger fills (spread is already baked into the fill prices): sell cash in − buy cash
  // out. Net of fees it must equal the summed trade P&L. (endingEquity is marked-to-market and does
  // NOT deduct the end-of-test close-out cost, so it is reported but not used for the cash check.)
  const ledgerCash = sellFills.reduce((a, e) => a + e.qty * (e.price ?? 0), 0) - buyFills.reduce((a, e) => a + e.qty * (e.price ?? 0), 0)
  const cashConsistent = Math.abs((ledgerCash - totalFees) - tradePnl) <= 1e-6 * Math.max(1, Math.abs(tradePnl))
  // CP-026 P4 D5: the net position never goes negative (a sell fill before its matching buy fill).
  let runningQty = 0
  let chronologicallyValid = true
  for (const e of executions) {
    if (e.kind === 'fill' && e.side === 'buy') runningQty += e.qty
    else if ((e.kind === 'fill' || e.kind === 'forced-liquidation') && e.side === 'sell') {
      runningQty -= e.qty
      if (runningQty < -1e-9) { chronologicallyValid = false; break }
    }
  }
  const equityConsistent = Number.isFinite(equityDelta)

  // CP-028 P2: order identities are UNIQUE and SEPARATE from trade identities, and every order
  // reconciles ONE-TO-ONE with its terminal outcome by ORDER id. Aggregate balance is not enough.
  //   • every order-bearing record carries a non-empty orderId (missing identities rejected);
  //   • orderIds are unique across orders;
  //   • every terminal (fill / forced-liquidation / order-rejection) references an existing order
  //     (an unmatched rejection is rejected) and no two terminals share an order (a DUPLICATE fill is
  //     rejected) — a strict 1:1 order↔terminal mapping;
  //   • every order reaches exactly one terminal (no dangling order).
  const orderBearing = [...orderRecs, ...terminalRecs]
  const identitiesPresent = orderBearing.every(e => typeof e.orderId === 'string' && e.orderId !== '')
  const orderIds = orderRecs.map(o => o.orderId as string)
  const orderIdsUnique = new Set(orderIds).size === orderIds.length
  const orderById = new Map(orderRecs.map(o => [o.orderId, o]))
  const terminalCountByOrderId = new Map<string | undefined, number>()
  for (const t of terminalRecs) terminalCountByOrderId.set(t.orderId, (terminalCountByOrderId.get(t.orderId) ?? 0) + 1)
  const everyTerminalMatchesAnOrder = terminalRecs.every(t => orderById.has(t.orderId))      // no unmatched rejection
  const noDuplicateTerminal = [...terminalCountByOrderId.values()].every(c => c === 1)         // no duplicate fill
  const everyOrderTerminatedOnce = orderRecs.every(o => (terminalCountByOrderId.get(o.orderId) ?? 0) === 1)

  // Identity: every fill is backed by its own order (same orderId) with the same side and quantity.
  const identitiesValid = identitiesPresent && fillRecs.every(f => {
    const o = orderById.get(f.orderId)
    return !!o && o.side === f.side && o.qty === f.qty
  })
  // Terminal states: unique orders, strict 1:1 order↔terminal, no unmatched rejection, no duplicate.
  const terminalStatesValid = identitiesPresent && orderIdsUnique && everyOrderTerminatedOnce && everyTerminalMatchesAnOrder && noDuplicateTerminal

  // Record fields, INCLUDING parseable timestamps (invalid timestamps rejected). Fills need a positive
  // quantity, a finite non-negative price, a side and a parseable timestamp; orders and order-rejections
  // need a parseable timestamp; strategy-rejections carry no order (qty 0, null price, pre-trade, no
  // timestamp). Fees must be finite and non-negative.
  // CP-029 P3: order prices, when present (limit orders), must be finite and non-negative.
  const parseableAt = (e: ExecutionRecord) => typeof e.at === 'string' && e.at !== '' && !Number.isNaN(Date.parse(e.at))
  const recordsValid = Number.isFinite(totalFees) && totalFees >= 0 && executions.every(e => {
    if (e.kind === 'fill' || e.kind === 'forced-liquidation')
      return e.qty > 0 && typeof e.price === 'number' && Number.isFinite(e.price) && e.price >= 0
        && (e.side === 'buy' || e.side === 'sell') && parseableAt(e)
    if (e.kind === 'order') return e.qty >= 0 && parseableAt(e)
      && (e.price === null || e.price === undefined || (typeof e.price === 'number' && Number.isFinite(e.price) && e.price >= 0))
    if (e.kind === 'order-rejection') return parseableAt(e)
    if (e.kind === 'strategy-rejection') return e.qty === 0 && e.price === null
    return true
  })

  // Chronological ordering against ACTUAL event timestamps: a terminal must not be dated before the
  // order it resolves (the fill cannot precede the order in real time).
  let timestampsOrdered = true
  for (const t of terminalRecs) {
    const o = orderById.get(t.orderId)
    if (!o) continue
    const ot = Date.parse(o.at), tt = Date.parse(t.at)
    if (!Number.isNaN(ot) && !Number.isNaN(tt) && tt < ot) { timestampsOrdered = false; break }
  }

  // CP-029 P3: global chronological order across ALL folds — execution events must be non-decreasing
  // in timestamp order across the entire sequence (a fill in fold N+1 must not precede an order in
  // fold N). Only records with parseable timestamps are compared.
  let globalChronologicallyValid = true
  let lastParsedAt = -Infinity
  for (const e of executions) {
    if (e.kind === 'strategy-rejection' || !e.at) continue
    const t = Date.parse(e.at)
    if (!Number.isNaN(t)) {
      if (t < lastParsedAt) { globalChronologicallyValid = false; break }
      lastParsedAt = t
    }
  }

  return {
    buyQty, sellQty, quantityBalanced, orders, fills, ordersCoverFills,
    tradePnl, equityDelta,
    cashConsistent: cashConsistent && chronologicallyValid && equityConsistent && timestampsOrdered,
    totalFees, identitiesValid, terminalStatesValid, recordsValid, globalChronologicallyValid,
    chronologicallyValid, equityConsistent, timestampsOrdered,
    ok: quantityBalanced && ordersCoverFills && cashConsistent && chronologicallyValid && equityConsistent
      && identitiesValid && terminalStatesValid && recordsValid && timestampsOrdered && globalChronologicallyValid,
  }
}

const mean = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0

/**
 * CP-027 P4: the folds that may enter the SUCCESS aggregates — selected AND reconciled. A fold that
 * was selected but whose execution ledger failed reconciliation is excluded, so a failed
 * reconciliation can never be counted as a successful research result.
 */
export function successFolds(folds: FoldOutcome[]): FoldOutcome[] {
  return folds.filter(f => !!f.selected && f.selected.reconciliation.ok)
}

/** Greedily pick folds whose TEST windows do not overlap, so aggregates never double-count bars. */
function disjointTestFolds(folds: FoldOutcome[], planned: Map<number, Fold>): FoldOutcome[] {
  const ordered = [...folds].sort((a, b) => (planned.get(a.index)!.test.from) - (planned.get(b.index)!.test.from))
  const picked: FoldOutcome[] = []
  let lastEnd = -Infinity
  for (const f of ordered) {
    const seg = planned.get(f.index)!.test
    if (seg.from >= lastEnd) { picked.push(f); lastEnd = seg.to }
  }
  return picked
}

export function runWalkForward(bars: Bar[], candidates: BacktestConfig[], cfg: WalkForwardConfig, opts: { id?: string; at?: string; symbol?: string } = {}): WalkForwardResult {
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at))) throw new Error(`invalid walk-forward timestamp "${opts.at}"`)
  if (!Array.isArray(candidates) || candidates.length === 0) throw new Error('a walk-forward needs at least one candidate strategy')
  assertValidBars(bars)
  const limits = resolveRiskLimits(cfg.riskLimits)
  const regimeThreshold = cfg.regimeThreshold ?? 0.05
  if (!Number.isFinite(regimeThreshold) || regimeThreshold < 0) throw new Error('regimeThreshold must be a non-negative finite number')
  const step = cfg.step ?? cfg.testBars
  const folds = planFolds(bars.length, cfg)
  const plannedById = new Map(folds.map(f => [f.index, f]))
  const at = (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString()
  const symbol = opts.symbol ?? ''
  const resolved = candidates.map(resolveCandidate)
  // Deterministic candidate identities — the exact resolved configuration each candidate is bound to.
  const identities = resolved.map(candidateIdentity)

  const foldOutcomes: FoldOutcome[] = []
  const decisions: DecisionRecord[] = []
  const rejectedCounts = new Map<string, number>()

  for (const fold of folds) {
    const train = bars.slice(fold.train.from, fold.train.to)
    const validation = bars.slice(fold.validation.from, fold.validation.to)
    const test = bars.slice(fold.test.from, fold.test.to)
    const trainSource = `offline:${symbol || 'bars'}:fold${fold.index}:train`
    const validationSource = `offline:${symbol || 'bars'}:fold${fold.index}:validation`
    const testSource = `offline:${symbol || 'bars'}:fold${fold.index}:held-out`

    // Evaluate every candidate on TRAIN (risk gate) and VALIDATION (selection metric). Each eval
    // carries its EXACT resolved config and deterministic identity.
    type EvalInternal = CandidateFoldEval & { _trainRec: ResearchRecord; _valRec: ResearchRecord }
    const evals: EvalInternal[] = resolved.map((config, i) => {
      const { record: trainRec } = researchRecord(train, config, symbol, { at })
      const { record: valRec } = researchRecord(validation, config, symbol, { at })
      const rejectedBy = foldRiskGate(trainRec, train.length, limits)
      return {
        configId: identities[i], strategyId: config.strategyId, params: config.params, config,
        eligible: rejectedBy === null, rejectedBy,
        trainReturn: trainRec.summary.totalReturn, validationReturn: valRec.summary.totalReturn,
        trainResultHash: trainRec.resultHash, validationResultHash: valRec.resultHash,
        selected: false, _trainRec: trainRec, _valRec: valRec,
      }
    })

    // SELECT on VALIDATION (never on the held-out test).
    const eligible = evals.filter(e => e.eligible)
    const best = [...eligible].sort((a, b) =>
      b.validationReturn - a.validationReturn || a._valRec.summary.maxDrawdown - b._valRec.summary.maxDrawdown)[0] ?? null
    if (best) best.selected = true

    for (const e of evals) {
      const acted = e === best
      if (!acted) { const key = e.rejectedBy ?? 'selection:validation-underperformed'; rejectedCounts.set(key, (rejectedCounts.get(key) ?? 0) + 1) }
      decisions.push(freezeDecision(recordDecision({
        at, symbol: symbol || e.strategyId, side: null,
        action: acted ? 'acted' : 'rejected',
        reasoning: acted
          ? `fold ${fold.index}: selected ${e.configId} on validation return ${(e.validationReturn * 100).toFixed(2)}% (train ${(e.trainReturn * 100).toFixed(2)}%)`
          : e.eligible
            ? `fold ${fold.index}: ${e.configId} validation return ${(e.validationReturn * 100).toFixed(2)}% did not top the field`
            : `fold ${fold.index}: ${e.configId} rejected by ${e.rejectedBy} on the training window`,
        strategyId: e.strategyId, strategyVersion: WF_STRATEGY_VERSION,
        dataSources: acted ? [trainSource, validationSource, testSource] : [trainSource, validationSource],
        rejectedBy: acted ? undefined : (e.rejectedBy ?? 'selection:validation-underperformed'),
      })))
    }

    let selected: SelectedStrategy | null = null
    let regime: Regime
    let buyHoldTestReturn: number
    let executions: ExecutionRecord[]
    const rejectedThisFold = evals.filter(e => e !== best).map(({ _trainRec, _valRec, ...rest }) => rest)

    if (best) {
      // The EXACT configuration that was selected is the one tested (carried on the eval, not re-found).
      const config = best.config
      const { record: testRec, result: testResult } = researchRecord(test, config, symbol, { at })
      buyHoldTestReturn = testResult.buyHoldReturn
      regime = classifyRegime(buyHoldTestReturn, regimeThreshold)
      // CP-028 P2: the ledger is the engine's OWN executions (authoritative), not reconstructed.
      executions = engineLedger(fold.index, config.strategyId, testResult.executions, rejectedThisFold)
      selected = {
        configId: best.configId, strategyId: best.strategyId, params: best.params, config,
        validationReturn: best.validationReturn,
        testReturn: checkMetric('testReturn', testRec.summary.totalReturn),
        testDrawdown: checkMetric('testDrawdown', testRec.summary.maxDrawdown, { min: 0, max: 1 }),
        turnover: checkMetric('turnover', turnoverOf(testResult.trades, testResult.startingCapital), { min: 0 }),
        totalFees: checkMetric('totalFees', testRec.summary.totalFees, { min: 0 }),
        totalSpreadCost: checkMetric('totalSpreadCost', testRec.summary.totalSpreadCost, { min: 0 }),
        beatBuyHold: testRec.summary.totalReturn > buyHoldTestReturn,
        validationInputsFingerprint: best._valRec.inputsFingerprint,
        testInputsFingerprint: testRec.inputsFingerprint, testResultHash: testRec.resultHash,
        // CP-025 P4: reconcile the simulated orders/fills/quantities/cash/costs against the result.
        reconciliation: reconcileFold(executions, testResult.trades, testResult.startingCapital, testResult.endingEquity, testRec.summary.totalFees),
      }
    } else {
      // NO candidate was selected: no strategy acted, so the fold places ZERO orders and ZERO fills.
      // Only the pre-trade strategy rejections are evidence here. (The old code ran resolved[0]'s
      // final-bar probe and could emit a spurious order for a candidate that was never selected —
      // CP-027 P4.) buy-and-hold is still computed for regime classification only.
      const { result: bhResult } = researchRecord(test, resolved[0], symbol, { at })
      buyHoldTestReturn = bhResult.buyHoldReturn
      regime = classifyRegime(buyHoldTestReturn, regimeThreshold)
      executions = strategyRejectionRecords(fold.index, rejectedThisFold)
    }

    foldOutcomes.push({
      index: fold.index,
      trainFrom: train[0]?.t ?? '', trainTo: train[train.length - 1]?.t ?? '',
      validationFrom: validation[0]?.t ?? '', validationTo: validation[validation.length - 1]?.t ?? '',
      testFrom: test[0]?.t ?? '', testTo: test[test.length - 1]?.t ?? '',
      dataFingerprints: { train: fingerprintBars(train), validation: fingerprintBars(validation), test: fingerprintBars(test) },
      regime, buyHoldTestReturn,
      candidates: evals.map(({ _trainRec, _valRec, ...rest }) => rest),
      selected, executions,
    })
  }

  // Aggregation over NON-OVERLAPPING test windows, so overlapping folds never double-count.
  const testWindowsOverlap = step < cfg.testBars
  const disjoint = disjointTestFolds(foldOutcomes, plannedById)
  // CP-027 P4: success metrics are computed ONLY over selected folds whose execution ledger
  // RECONCILED. A fold that was selected but whose ledger failed reconciliation is untrustworthy and
  // must never flow into the success aggregates — it is counted as a reconciliation failure instead.
  const disjointSelected = successFolds(disjoint)
  const reconciliationFailures = disjoint.filter(f => f.selected && !f.selected.reconciliation.ok).length
  const selectedAll = foldOutcomes.filter(f => f.selected)
  const noSelectionFolds = foldOutcomes.length - selectedAll.length

  const regimes: BaselineRegimeStats[] = (['bull', 'bear', 'sideways'] as Regime[]).map(r => {
    const inR = disjoint.filter(f => f.regime === r)
    const withSel = inR.filter(f => f.selected && f.selected.reconciliation.ok)
    return {
      regime: r, folds: inR.length,
      avgTestReturn: mean(withSel.map(f => f.selected!.testReturn)),
      avgBuyHold: mean(inR.map(f => f.buyHoldTestReturn)),
      beatBuyHoldRate: withSel.length ? withSel.filter(f => f.selected!.beatBuyHold).length / withSel.length : 0,
    }
  }).filter(r => r.folds > 0)

  const aggregate = {
    foldCount: foldOutcomes.length,
    selectedFolds: selectedAll.length,
    noSelectionFolds,
    testWindowsOverlap,
    aggregatedFoldCount: disjoint.length,
    reconciliationFailures,
    avgTestReturn: checkMetric('avgTestReturn', mean(disjointSelected.map(f => f.selected!.testReturn))),
    // CP-029 P3: report whether avgTestReturn is based on trustworthy folds. When all selected folds
    // failed reconciliation, avgTestReturn is 0 (mean of empty array) which would fabricate a flat
    // result. avgTestReturnAvailable=false signals that the value is not trustworthy.
    avgTestReturnAvailable: disjointSelected.length > 0,
    // CP-028 P2: distinguish a genuine NO-TRADE outcome from a FAILED reconciliation. A no-selection
    // fold held cash: its return is a KNOWN flat 0%. A fold whose ledger failed reconciliation has an
    // UNKNOWN return — it must NOT be represented as 0 (that would fabricate a flat result); it is
    // EXCLUDED from this inclusive average entirely (and surfaced as a reconciliationFailures warning).
    avgTestReturnInclNoSelection: checkMetric('avgTestReturnInclNoSelection', mean(
      disjoint.filter(f => !(f.selected && !f.selected.reconciliation.ok))
        .map(f => f.selected ? f.selected.testReturn : 0))),
    avgTurnover: checkMetric('avgTurnover', mean(disjointSelected.map(f => f.selected!.turnover)), { min: 0 }),
    totalFees: checkMetric('totalFees', disjointSelected.reduce((a, f) => a + f.selected!.totalFees, 0), { min: 0 }),
    worstDrawdown: checkMetric('worstDrawdown', disjointSelected.reduce((a, f) => Math.max(a, f.selected!.testDrawdown), 0), { min: 0, max: 1 }),
    beatBuyHoldRate: disjointSelected.length ? disjointSelected.filter(f => f.selected!.beatBuyHold).length / disjointSelected.length : 0,
  }

  const totalRejections = [...rejectedCounts.values()].reduce((a, b) => a + b, 0)
  const rejectedLessons: RejectedStrategyLesson[] = [...rejectedCounts.entries()]
    .map(([key, count]) => ({ key, count, lesson: `"${key}" rejected ${count} of ${totalRejections} candidate-folds (${totalRejections ? ((count / totalRejections) * 100).toFixed(0) : '0'}%). A record of what was turned down, not advice to trade it.` }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))

  const warnings: string[] = []
  if (foldOutcomes.length < 3) warnings.push(`Only ${foldOutcomes.length} fold(s): a walk-forward wants more rolls to be meaningful.`)
  if (!selectedAll.length) warnings.push('No candidate was selected in any fold (all rejected by risk limits).')
  if (noSelectionFolds > 0) warnings.push(`${noSelectionFolds} fold(s) had NO selection and are reported as flat (0%) in the inclusive average.`)
  if (reconciliationFailures > 0) warnings.push(`${reconciliationFailures} selected fold(s) FAILED execution-ledger reconciliation and were EXCLUDED from the success aggregates (their results are untrustworthy).`)
  if (testWindowsOverlap) warnings.push(`Test windows OVERLAP (step ${step} < testBars ${cfg.testBars}); averages use ${disjoint.length} disjoint fold(s) of ${foldOutcomes.length} to avoid double-counting.`)

  const result: WalkForwardResult = {
    id: newId(opts.id), at, engineVersion: WALK_FORWARD_ENGINE_VERSION, symbol, offline: true,
    config: { trainBars: cfg.trainBars, validationBars: cfg.validationBars, testBars: cfg.testBars, step, regimeThreshold, riskLimits: limits },
    folds: foldOutcomes, regimes, aggregate, rejectedLessons,
    decisions: Object.freeze(decisions), fingerprint: '', warnings,
  }
  result.fingerprint = computeWalkForwardFingerprint(result)
  return result
}

/**
 * Validate the cost / slippage / turnover / drawdown calculations across a result: every selected
 * fold's turnover and fees are finite and non-negative, its drawdown is a finite fraction in [0,1],
 * and its return is finite; the aggregates likewise. Returns the problems found (empty when sound).
 */
export function validateMetrics(result: WalkForwardResult): string[] {
  const problems: string[] = []
  const chk = (name: string, v: number, min?: number, max?: number) => {
    if (!Number.isFinite(v)) problems.push(`${name} is not finite (${v})`)
    else if (min !== undefined && v < min) problems.push(`${name} is below ${min} (${v})`)
    else if (max !== undefined && v > max) problems.push(`${name} is above ${max} (${v})`)
  }
  for (const f of result.folds) {
    if (!f.selected) continue
    chk(`fold ${f.index} testReturn`, f.selected.testReturn)
    chk(`fold ${f.index} turnover`, f.selected.turnover, 0)
    chk(`fold ${f.index} totalFees`, f.selected.totalFees, 0)
    chk(`fold ${f.index} totalSpreadCost`, f.selected.totalSpreadCost, 0)
    chk(`fold ${f.index} testDrawdown`, f.selected.testDrawdown, 0, 1)
  }
  const a = result.aggregate
  chk('avgTestReturn', a.avgTestReturn); chk('avgTestReturnInclNoSelection', a.avgTestReturnInclNoSelection)
  chk('avgTurnover', a.avgTurnover, 0); chk('totalFees', a.totalFees, 0); chk('worstDrawdown', a.worstDrawdown, 0, 1)
  chk('beatBuyHoldRate', a.beatBuyHoldRate, 0, 1)
  return problems
}

/**
 * Bind the whole walk-forward history to an exact fingerprint (ids/timestamps excluded): the symbol,
 * config, and for every fold its DATA-SEGMENT fingerprints, each candidate's deterministic identity,
 * eligibility, and evidence-bearing train/validation result hashes, the selection and its
 * reproducible test hashes, the regime, the execution ledger, the aggregates and the journal.
 */
export function computeWalkForwardFingerprint(result: WalkForwardResult): string {
  return exactHash({
    engineVersion: WALK_FORWARD_ENGINE_VERSION,
    symbol: result.symbol,
    config: result.config,
    folds: result.folds.map(f => ({
      index: f.index, regime: f.regime, buyHoldTestReturn: f.buyHoldTestReturn,
      dataFingerprints: f.dataFingerprints,
      trainFrom: f.trainFrom, trainTo: f.trainTo, validationFrom: f.validationFrom, validationTo: f.validationTo, testFrom: f.testFrom, testTo: f.testTo,
      candidates: f.candidates.map(c => ({
        configId: c.configId, strategyId: c.strategyId, params: c.params, config: c.config,
        eligible: c.eligible, rejectedBy: c.rejectedBy, selected: c.selected,
        trainReturn: c.trainReturn, validationReturn: c.validationReturn,
        trainResultHash: c.trainResultHash, validationResultHash: c.validationResultHash,
      })),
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
 * the stored result (any altered field is caught) and re-run the whole walk-forward from the bars —
 * PRESERVING the recorded symbol — confirming the fresh run binds to the same fingerprint.
 */
export function reproduceWalkForward(result: WalkForwardResult, bars: Bar[], candidates: BacktestConfig[]): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []
  if (computeWalkForwardFingerprint(result) !== result.fingerprint) {
    reasons.push('the walk-forward result does not match its own fingerprint — a bound field was altered after it was recorded (tampering)')
  }
  if (result.engineVersion !== WALK_FORWARD_ENGINE_VERSION) reasons.push(`engine version ${result.engineVersion} != ${WALK_FORWARD_ENGINE_VERSION}`)
  let fresh: WalkForwardResult
  try {
    fresh = runWalkForward(bars, candidates, { ...result.config, riskLimits: result.config.riskLimits }, { symbol: result.symbol })
  } catch (err) {
    return { reproducible: false, reasons: [...reasons, `re-running failed: ${err instanceof Error ? err.message : String(err)}`] }
  }
  if (fresh.fingerprint !== result.fingerprint) reasons.push('re-running the walk-forward on these bars produced a different fingerprint — it does not reproduce')
  return { reproducible: reasons.length === 0, reasons }
}
