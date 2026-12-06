import crypto from 'crypto'
import type { Bar, BacktestConfig, BacktestResult, StrategyId, StrategyParams } from '../../../shared/strategy'
import { DEFAULT_BACKTEST, resolveParams, runBacktest } from './engine'

/**
 * W-02: reproducible, offline backtest research.
 *
 * A backtest number is only research if someone else can reproduce it. This module turns one
 * `runBacktest` into a RESEARCH RECORD that pins down everything the result depended on — the
 * strategy and its resolved parameters, the full resolved config, the exact bar series (by
 * fingerprint), the date range and data source, and the engine version — plus a hash of the
 * result. `reproduceResearch` re-runs the engine from the record and confirms the same inputs
 * produce the same result, bit for bit. If they do not, it says what diverged.
 *
 * It is OFFLINE: it works only on bars it is handed and never fetches anything (the engine is a
 * pure function of its bars). `offline` is false only when the record notes the bars came from a
 * live source, so a reader can tell a reproducible synthetic/cached study from a live-data one.
 * Nothing here places an order.
 */

export const RESEARCH_ENGINE_VERSION = '1'

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex')
const round = (n: number) => (Number.isFinite(n) ? Number(n.toFixed(10)) : (n === Infinity ? 'inf' : n === -Infinity ? '-inf' : 'nan'))

export interface ResearchRecord {
  id: string
  at: string
  strategyId: StrategyId
  /** The RESOLVED params actually used (defaults merged and clamped). */
  params: StrategyParams
  /** The RESOLVED config actually used (defaults merged). */
  config: BacktestConfig
  symbol: string
  from: string
  to: string
  barCount: number
  dataSource: BacktestResult['dataSource']
  /** False only when the bars came from a live source; a reproducible study is otherwise offline. */
  offline: boolean
  /** sha256 of the exact bar series, so a later run proves it used the same data. */
  dataFingerprint: string
  engineVersion: string
  /** sha256 over the COMPLETE, exact inputs: strategy, resolved params/config, symbol, bar count and data. */
  inputsFingerprint: string
  /** sha256 of the deterministic result summary below (metrics, trades, equity, assumptions, warnings). */
  resultHash: string
  summary: {
    startingCapital: number
    endingEquity: number
    totalReturn: number
    maxDrawdown: number
    winRate: number
    profitFactor: number
    tradeCount: number
    exposure: number
    totalFees: number
    totalSpreadCost: number
  }
}

/** A stable fingerprint of the exact bar series (time, O/H/L/C/V). */
export function fingerprintBars(bars: Bar[]): string {
  const body = (Array.isArray(bars) ? bars : []).map(b => `${b.t}|${round(b.o)}|${round(b.h)}|${round(b.l)}|${round(b.c)}|${round(b.v)}`).join('\n')
  return sha256(`${(bars ?? []).length}\n${body}`)
}

/** A deterministic hash of the parts of a result that a reproduction must match exactly. */
export function resultHash(result: BacktestResult): string {
  const stable = {
    strategyId: result.strategyId,
    symbol: result.symbol,
    barCount: result.barCount,
    from: result.from,
    to: result.to,
    startingCapital: round(result.startingCapital),
    endingEquity: round(result.endingEquity),
    totalReturn: round(result.totalReturn),
    maxDrawdown: round(result.maxDrawdown),
    winRate: round(result.winRate),
    profitFactor: round(result.profitFactor),
    tradeCount: result.tradeCount,
    exposure: round(result.exposure),
    totalFees: round(result.totalFees),
    totalSpreadCost: round(result.totalSpreadCost),
    spreadBps: result.spreadBps,
    trades: result.trades.map(t => [t.entryIndex, t.exitIndex, t.qty, round(t.entryPrice), round(t.exitPrice), round(t.pnl), round(t.pnlPct), t.barsHeld, t.exitReason]),
    equity: result.equityCurve.map(p => [p.t, round(p.equity)]),
    assumptions: result.assumptions,
    warnings: result.warnings,
    dataSource: result.dataSource,
  }
  return sha256(JSON.stringify(stable))
}

/**
 * A hash over the COMPLETE, exact inputs a backtest depends on: the strategy, its resolved params,
 * the full resolved config, the symbol, the bar count and the bar-series fingerprint, and the
 * engine version. If any input differs, this differs — so the record self-certifies its inputs.
 */
export function inputsFingerprint(parts: {
  strategyId: StrategyId; params: StrategyParams; config: BacktestConfig; symbol: string; barCount: number; dataFingerprint: string
}): string {
  const paramKeys = Object.keys(parts.params).sort()
  const cfgKeys = Object.keys(parts.config).sort() as (keyof BacktestConfig)[]
  const stable = {
    engineVersion: RESEARCH_ENGINE_VERSION,
    strategyId: parts.strategyId,
    symbol: parts.symbol,
    barCount: parts.barCount,
    dataFingerprint: parts.dataFingerprint,
    params: paramKeys.map(k => [k, round(parts.params[k])]),
    config: cfgKeys.map(k => [k, typeof parts.config[k] === 'number' ? round(parts.config[k] as number) : parts.config[k]]),
  }
  return sha256(JSON.stringify(stable))
}

let seq = 0
function newId(given?: string): string {
  if (given && given.trim()) return given.trim()
  try { return `rsrch-${crypto.randomUUID()}` }
  catch { return `rsrch-${Date.now()}-${++seq}` }
}

/** Run a backtest and capture it as a reproducible research record. */
export function researchRecord(bars: Bar[], config: BacktestConfig, symbol = '', opts: { id?: string; at?: string } = {}): { record: ResearchRecord; result: BacktestResult } {
  // Strict timestamp: a provided `at` must parse — never silently replaced with now().
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at))) throw new Error(`invalid research timestamp "${opts.at}"`)
  const resolvedConfig: BacktestConfig = { ...DEFAULT_BACKTEST, ...config, params: resolveParams(config.strategyId, config.params) }
  const result = runBacktest(bars, resolvedConfig, symbol)
  const dataFingerprint = fingerprintBars(bars)
  const record: ResearchRecord = {
    id: newId(opts.id),
    at: (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString(),
    strategyId: result.strategyId,
    params: resolvedConfig.params,
    config: resolvedConfig,
    symbol,
    from: result.from,
    to: result.to,
    barCount: result.barCount,
    dataSource: result.dataSource,
    offline: result.dataSource !== 'alpaca',
    dataFingerprint,
    engineVersion: RESEARCH_ENGINE_VERSION,
    inputsFingerprint: inputsFingerprint({ strategyId: result.strategyId, params: resolvedConfig.params, config: resolvedConfig, symbol, barCount: result.barCount, dataFingerprint }),
    resultHash: resultHash(result),
    summary: {
      startingCapital: result.startingCapital, endingEquity: result.endingEquity, totalReturn: result.totalReturn,
      maxDrawdown: result.maxDrawdown, winRate: result.winRate, profitFactor: result.profitFactor,
      tradeCount: result.tradeCount, exposure: result.exposure, totalFees: result.totalFees, totalSpreadCost: result.totalSpreadCost,
    },
  }
  return { record, result }
}

/**
 * Re-run the engine from a record and prove it reproduces: the same engine version, the same exact
 * inputs (by inputs fingerprint), the same bars (by data fingerprint) and the same result (by hash).
 * Returns the reasons any of these diverged.
 */
export function reproduceResearch(record: ResearchRecord, bars: Bar[]): { reproducible: boolean; reasons: string[]; result: BacktestResult } {
  const reasons: string[] = []
  if (record.engineVersion !== RESEARCH_ENGINE_VERSION) reasons.push(`the record was made with engine version ${record.engineVersion}, but this is ${RESEARCH_ENGINE_VERSION}`)
  const fp = fingerprintBars(bars)
  if (fp !== record.dataFingerprint) reasons.push('the bars differ from the ones the record was made on (data fingerprint mismatch)')
  const inputs = inputsFingerprint({ strategyId: record.strategyId, params: record.params, config: record.config, symbol: record.symbol, barCount: bars.length, dataFingerprint: fp })
  if (inputs !== record.inputsFingerprint) reasons.push('the inputs differ from the ones the record was made on (inputs fingerprint mismatch)')
  const result = runBacktest(bars, record.config, record.symbol)
  const rh = resultHash(result)
  if (rh !== record.resultHash) reasons.push('re-running the engine on these inputs produced a different result (result hash mismatch)')
  return { reproducible: reasons.length === 0, reasons, result }
}

/**
 * Compare strategies on the SAME offline bars and rank them. Each candidate is captured as a full
 * research record, so every row is independently reproducible. Ranking is by total return, breaking
 * ties by the smaller max drawdown — a transparent default, not a claim about the future. Offline
 * only: it runs the pure engine over the bars it is handed and fetches nothing.
 */
export interface StrategyComparisonRow {
  strategyId: StrategyId
  params: StrategyParams
  totalReturn: number
  maxDrawdown: number
  profitFactor: number
  tradeCount: number
  winRate: number
  resultHash: string
  recordId: string
}
export function compareStrategies(bars: Bar[], configs: BacktestConfig[], symbol = ''): { ranked: StrategyComparisonRow[]; records: ResearchRecord[] } {
  const records: ResearchRecord[] = []
  const rows: StrategyComparisonRow[] = []
  for (const cfg of configs) {
    const { record } = researchRecord(bars, cfg, symbol)
    records.push(record)
    rows.push({
      strategyId: record.strategyId, params: record.params,
      totalReturn: record.summary.totalReturn, maxDrawdown: record.summary.maxDrawdown,
      profitFactor: record.summary.profitFactor, tradeCount: record.summary.tradeCount,
      winRate: record.summary.winRate, resultHash: record.resultHash, recordId: record.id,
    })
  }
  const ranked = [...rows].sort((a, b) => b.totalReturn - a.totalReturn || a.maxDrawdown - b.maxDrawdown)
  return { ranked, records }
}
