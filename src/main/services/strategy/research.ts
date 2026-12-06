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
  /** sha256 of the deterministic result summary below. */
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
    trades: result.trades.map(t => [t.entryIndex, t.exitIndex, t.qty, round(t.pnl), t.exitReason]),
    equity: result.equityCurve.map(p => round(p.equity)),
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
  const resolvedConfig: BacktestConfig = { ...DEFAULT_BACKTEST, ...config, params: resolveParams(config.strategyId, config.params) }
  const result = runBacktest(bars, resolvedConfig, symbol)
  const record: ResearchRecord = {
    id: newId(opts.id),
    at: (opts.at && !Number.isNaN(Date.parse(opts.at)) ? new Date(opts.at) : new Date()).toISOString(),
    strategyId: result.strategyId,
    params: resolvedConfig.params,
    config: resolvedConfig,
    symbol,
    from: result.from,
    to: result.to,
    barCount: result.barCount,
    dataSource: result.dataSource,
    offline: result.dataSource !== 'alpaca',
    dataFingerprint: fingerprintBars(bars),
    engineVersion: RESEARCH_ENGINE_VERSION,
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
 * Re-run the engine from a record and prove it reproduces: the same engine version, the same bars
 * (by fingerprint) and the same result (by hash). Returns the reasons any of these diverged.
 */
export function reproduceResearch(record: ResearchRecord, bars: Bar[]): { reproducible: boolean; reasons: string[]; result: BacktestResult } {
  const reasons: string[] = []
  if (record.engineVersion !== RESEARCH_ENGINE_VERSION) reasons.push(`the record was made with engine version ${record.engineVersion}, but this is ${RESEARCH_ENGINE_VERSION}`)
  const fp = fingerprintBars(bars)
  if (fp !== record.dataFingerprint) reasons.push('the bars differ from the ones the record was made on (data fingerprint mismatch)')
  const result = runBacktest(bars, record.config, record.symbol)
  const rh = resultHash(result)
  if (rh !== record.resultHash) reasons.push('re-running the engine on these inputs produced a different result (result hash mismatch)')
  return { reproducible: reasons.length === 0, reasons, result }
}
