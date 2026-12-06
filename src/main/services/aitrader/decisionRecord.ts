import { randomUUID } from 'crypto'
import type { SignalSide } from './signalLedger'

/**
 * W-02: complete decision records.
 *
 * A trading decision is not only the orders that were placed — it is every opportunity that was
 * CONSIDERED, including the ones that were rejected, and WHY. A ledger of only the trades taken is a
 * survivorship-biased record that flatters the strategy. This module records each decision in full:
 * what was considered, the action (acted / rejected / deferred), the reasoning, the strategy and its
 * version, the data sources the decision rested on, and the structural provenance ids when the
 * opportunity came from a platform signal.
 *
 * It is pure — no filesystem, no network, no broker — and nothing here places an order. A record is
 * REFUSED at creation unless it is complete, so an incomplete decision can never be written.
 */

export type DecisionAction = 'acted' | 'rejected' | 'deferred'

export interface DecisionRecordInput {
  at?: string
  symbol: string
  side: SignalSide | null
  action: DecisionAction
  /** Why this decision was made. Required — especially for a rejection. */
  reasoning: string
  /** The strategy that produced or evaluated the opportunity. */
  strategyId: string
  /** Its version, so a decision can be tied to the exact rules that made it. */
  strategyVersion: string
  /** The data the decision rested on, e.g. ['alpaca:AAPL:1D:2026-01..2026-06', 'journal', 'platform-signal:5512']. */
  dataSources: string[]
  /** Structural provenance ids (see provenance.ts), when the opportunity came from platform signals. */
  provenanceIds?: string[]
  /** For a rejection: the named rule or gate that rejected it (e.g. 'risk:max-exposure', 'provenance:platform'). */
  rejectedBy?: string
  /** A stable id; generated when omitted. */
  id?: string
}

export interface DecisionRecord {
  id: string
  at: string
  symbol: string
  side: SignalSide | null
  action: DecisionAction
  reasoning: string
  strategyId: string
  strategyVersion: string
  dataSources: string[]
  provenanceIds: string[]
  rejectedBy: string | null
}

let seq = 0
function newId(given?: string): string {
  if (given && given.trim()) return given.trim()
  try { return `dec-${randomUUID()}` }
  catch { return `dec-${Date.now()}-${++seq}` }
}

/** The reasons a decision record is not complete. Empty means it may be written. */
export function incompleteReasons(input: Partial<DecisionRecordInput>): string[] {
  const out: string[] = []
  if (!String(input.symbol ?? '').trim()) out.push('a decision record must name the symbol it is about')
  if (!input.action || !['acted', 'rejected', 'deferred'].includes(input.action)) out.push('a decision record must state the action (acted, rejected or deferred)')
  if (!String(input.reasoning ?? '').trim()) out.push('a decision record must state its reasoning — above all for a rejection')
  if (!String(input.strategyId ?? '').trim()) out.push('a decision record must name the strategy that made it')
  if (!String(input.strategyVersion ?? '').trim()) out.push('a decision record must state the strategy version')
  if (!Array.isArray(input.dataSources) || !input.dataSources.filter(s => String(s ?? '').trim()).length) out.push('a decision record must list the data sources it rested on')
  if (input.action === 'rejected' && !String(input.rejectedBy ?? '').trim()) out.push('a rejection must name the rule or gate that rejected it')
  return out
}

export function isComplete(input: Partial<DecisionRecordInput>): boolean { return incompleteReasons(input).length === 0 }

/**
 * Build a complete decision record, or throw with the reasons it is incomplete. The throw is the
 * point: an opportunity that was considered cannot be recorded as a half-record, so the ledger
 * stays honest about what was decided and why.
 */
export function recordDecision(input: DecisionRecordInput): DecisionRecord {
  const problems = incompleteReasons(input)
  if (problems.length) throw new Error(`incomplete decision record: ${problems.join('; ')}`)
  // Strict timestamp: a provided `at` must parse — an invalid one is NEVER silently replaced with
  // now(); it is rejected, so the record cannot carry fabricated evidence. Omitting `at` stamps now.
  if (input.at !== undefined && Number.isNaN(Date.parse(String(input.at)))) throw new Error(`invalid decision timestamp "${input.at}" — a decision record must carry a real time, not a substituted one`)
  // Strict source records: every data source must be a non-empty string, not a blank or non-string.
  if (input.dataSources.some(s => typeof s !== 'string' || !s.trim())) throw new Error('a decision record data source must be a non-empty string')
  return {
    id: newId(input.id),
    at: (input.at !== undefined ? new Date(input.at) : new Date()).toISOString(),
    symbol: input.symbol.trim(),
    side: input.side ?? null,
    action: input.action,
    reasoning: input.reasoning.trim(),
    strategyId: input.strategyId.trim(),
    strategyVersion: input.strategyVersion.trim(),
    dataSources: input.dataSources.map(s => String(s).trim()).filter(Boolean),
    provenanceIds: (input.provenanceIds ?? []).map(s => String(s).trim()).filter(Boolean),
    rejectedBy: input.rejectedBy ? input.rejectedBy.trim() : null,
  }
}

export interface DecisionSummary {
  total: number
  acted: number
  rejected: number
  deferred: number
  /** For rejections: how many each named gate accounted for, most first. */
  rejectionsByGate: { gate: string; count: number }[]
  /** How many decisions rested on platform-signal provenance. */
  platformDerived: number
}

/** A count-only summary over decision records; never a verdict about the strategy. */
export function summariseDecisions(records: DecisionRecord[]): DecisionSummary {
  const list = Array.isArray(records) ? records : []
  const gates = new Map<string, number>()
  let acted = 0, rejected = 0, deferred = 0, platformDerived = 0
  for (const r of list) {
    if (r.action === 'acted') acted++
    else if (r.action === 'rejected') { rejected++; if (r.rejectedBy) gates.set(r.rejectedBy, (gates.get(r.rejectedBy) ?? 0) + 1) }
    else if (r.action === 'deferred') deferred++
    if (r.provenanceIds.length) platformDerived++
  }
  const rejectionsByGate = [...gates.entries()].map(([gate, count]) => ({ gate, count })).sort((a, b) => b.count - a.count)
  return { total: list.length, acted, rejected, deferred, rejectionsByGate, platformDerived }
}

export interface RejectionLesson {
  gate: string
  count: number
  /** The distinct symbols this gate rejected, so a pattern by instrument is visible. */
  symbols: string[]
  /** This gate's share of all rejections (0..1). */
  share: number
  /** One plain, honest sentence — a description of the pattern, never a trading instruction. */
  lesson: string
}

/**
 * Learn from REJECTED opportunities (offline, over recorded decisions only). Groups rejections by
 * the gate that stopped them and surfaces the pattern — which gate rejects most, and on which
 * symbols. It is descriptive: it never proposes trading differently, only reports what was rejected
 * and why, so the owner can decide. Nothing here touches a strategy, an order or live data.
 */
export function learnFromRejections(records: DecisionRecord[]): RejectionLesson[] {
  const rejections = (Array.isArray(records) ? records : []).filter(r => r.action === 'rejected')
  const byGate = new Map<string, { count: number; symbols: Set<string> }>()
  for (const r of rejections) {
    const gate = r.rejectedBy ?? 'unnamed'
    const g = byGate.get(gate) ?? { count: 0, symbols: new Set<string>() }
    g.count++; if (r.symbol) g.symbols.add(r.symbol)
    byGate.set(gate, g)
  }
  const total = rejections.length
  return [...byGate.entries()]
    .map(([gate, g]) => {
      const symbols = [...g.symbols].sort()
      const share = total ? g.count / total : 0
      return {
        gate, count: g.count, symbols, share,
        lesson: `"${gate}" accounted for ${g.count} of ${total} rejection(s) (${(share * 100).toFixed(0)}%)${symbols.length ? `, on ${symbols.join(', ')}` : ''}. This is a record of what was turned down, not advice to trade it.`,
      }
    })
    .sort((a, b) => b.count - a.count)
}
