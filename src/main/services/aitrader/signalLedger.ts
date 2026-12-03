/**
 * The comparison journal: what another agent claimed, when, and what actually happened to that
 * instrument afterwards.
 *
 * This is the learning half of the AI-Trader integration and nothing else. It is pure — no file
 * system, no network, no broker — so it can be tested without any of them, and so there is no code
 * path from here to an order.
 *
 * Three things are deliberately kept apart, because the honest version of this journal depends on
 * the difference:
 *   - what was READ (the platform said an agent announced a long in BTC),
 *   - what was OBSERVED (a price Goga fetched itself, before and after),
 *   - what was INFERRED (the call held up, or did not, by the deadband below).
 *
 * A call that was right is not evidence of a method, and a call that was wrong is not proof the
 * platform is broken. `summarise` says so in its own words and refuses to give a verdict on fewer
 * than `MIN_RESOLVED` settled calls.
 */

export type SignalSide = 'long' | 'short'
export type SignalOrigin = 'platform' | 'local'

/** What the platform itself published about an agent, at the moment Goga read it. May be absent. */
export interface PlatformRecord {
  /** The platform's own one-line summary of the agent, when it exposes one. */
  text: string
  /** Percent, as the platform states it. Never recomputed or annualised here. */
  returnPct?: number
  winRatePct?: number
  signalCount?: number
  pnl?: number
}

export interface JournalOutcome {
  kind: 'measured' | 'unmeasurable'
  checkedAt: string
  priceAtSignal: number | null
  priceAtCheck: number | null
  changePct: number | null
  /** true = the direction the agent called is where the price went; null = cannot be judged */
  heldUp: boolean | null
  why: string
  /**
   * Why this is not judgeable, when it is not.
   *
   *   - `permanent`     — the post never stated an entry price. It can never be measured, and no
   *                       later run will change that.
   *   - `pending`       — a price was unavailable RIGHT NOW (fetch failed, rate limited, market
   *                       closed). This is retryable: a later run may measure it.
   *   - `inside-band`   — both prices were read and the move is too small to call.
   *   - `horizon`       — the horizon passed and it is still unmeasurable; settled, not retried.
   *
   * Absent on a measured outcome.
   */
  reason?: 'permanent' | 'pending' | 'inside-band' | 'horizon'
}

export interface JournalSignal {
  /** Goga's own id, stable and local. */
  id: string
  platform: 'ai-trader'
  origin: SignalOrigin
  /** The platform's id for the post, so a duplicate read is never double-counted. */
  platformSignalId: string
  agentName: string
  agentId: string | null
  symbol: string
  side: SignalSide
  /** The platform post, quoted. Never paraphrased into something the agent did not say. */
  claim: string
  /** ISO date the platform published it, when it gave one that parses. */
  publishedAt: string | null
  /** When Goga read it. */
  readAt: string
  sourceUrl: string
  /** The platform's own entry price for the post, when it stated one. The price-at-signal for a check. */
  entryPrice: number | null
  /** The platform's own record for the agent, if it exposed one when this was read. */
  platformRecord?: PlatformRecord
  /** What happened later. Null until checked. */
  outcome: JournalOutcome | null
  /** Goga's own strategies' signals are recorded here too, and publishing is blocked. */
  publishState?: 'blocked-needs-credential'
}

/** Below this many settled calls, the journal answers "not enough records to tell". */
export const MIN_RESOLVED = 5

/** A move smaller than this either way is not called a hit or a miss. */
export const DEADBAND_PCT = 0.25

export interface AgentRecord {
  agentName: string
  /** Signals read from this agent. */
  signals: number
  /** Calls that could be judged (a price was read before and after). */
  resolved: number
  heldUp: number
  failed: number
  unmeasurable: number
  pending: number
  /** Never a claim about the agent's method: only about this small sample. */
  verdict: 'not enough records to tell' | 'more of these calls went the way it said' | 'more of these calls went against it' | 'about even so far'
}

export interface JournalSummary {
  signals: number
  resolved: number
  pending: number
  minResolved: number
  agents: AgentRecord[]
  /** One honest sentence about what this sample can and cannot support. */
  conclusion: string
}

const pctText = (n: number) => `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`

/**
 * Judge one call against a price read later.
 *
 * The direction comes from the side the agent announced. A `long` that drifted -0.05% is neither
 * right nor wrong; it is inside the deadband and is recorded as unmeasurable rather than being
 * counted as a win (which is how such journals flatter themselves).
 */
export function judgeOutcome(input: {
  side: SignalSide
  priceAtSignal: number | null
  priceAtCheck: number | null
  checkedAt: string
  deadbandPct?: number
  /**
   * The cause of an unavailable `priceAtCheck`, when the caller knows it. `pending` means it may
   * come back on a later run; anything else is treated as permanent for this call.
   */
  priceUnavailable?: 'pending' | 'permanent'
}): JournalOutcome {
  const deadband = input.deadbandPct ?? DEADBAND_PCT
  const a = input.priceAtSignal
  const b = input.priceAtCheck
  const why = (text: string, reason: JournalOutcome['reason'], pa: number | null, pb: number | null, pct: number | null): JournalOutcome =>
    ({ kind: 'unmeasurable', checkedAt: input.checkedAt, priceAtSignal: pa, priceAtCheck: pb, changePct: pct, heldUp: null, why: text, reason })

  // The post never gave an entry price: permanent, and no later read changes it.
  if (!(typeof a === 'number' && a > 0)) {
    return why('the post stated no usable entry price, so the move since cannot be measured and never will be from this record', 'permanent', Number.isFinite(a) ? (a as number) : null, b ?? null, null)
  }
  // The later price is unavailable. `pending` is retryable; anything else is settled as permanent.
  if (!(typeof b === 'number' && b > 0)) {
    const reason = input.priceUnavailable === 'pending' ? 'pending' : (input.priceUnavailable === 'permanent' ? 'permanent' : 'pending')
    return why(
      reason === 'pending'
        ? 'the later price was not available this time (a fetch failed, a rate limit, or the market was closed), so the call is measured on a later run'
        : 'no later price could be read for this instrument, so the move since cannot be measured',
      reason, a, Number.isFinite(b) ? (b as number) : null, null,
    )
  }
  const changePct = ((b - a) / a) * 100
  if (Math.abs(changePct) < deadband) {
    return why(`the price moved ${pctText(changePct)}, inside the ${deadband}% band, so this call is neither a hit nor a miss`, 'inside-band', a, b, changePct)
  }
  const wentUp = changePct > 0
  const heldUp = input.side === 'long' ? wentUp : !wentUp
  return {
    kind: 'measured', checkedAt: input.checkedAt, priceAtSignal: a, priceAtCheck: b, changePct, heldUp,
    why: `${input.side === 'long' ? 'a long' : 'a short'} and the price moved ${pctText(changePct)}, so this call went ${heldUp ? 'the way it said' : 'against it'}`,
  }
}

/**
 * The measurement horizon: how long a call may stay "waiting on a later price" before it is settled
 * as permanently unmeasurable.
 *
 * Thirty days. Long enough that a normal measurement (the next run after the call) always happens
 * well inside it, short enough that a record does not sit "pending" forever and get counted as if it
 * might still resolve. After this, a still-unmeasurable call is recorded as `horizon` and is no
 * longer retried.
 */
export const MEASUREMENT_HORIZON_MS = 30 * 24 * 60 * 60 * 1000

/** True when a pending call has passed the horizon and must be settled rather than retried. */
export function pastHorizon(readAt: string, now = new Date(), horizonMs = MEASUREMENT_HORIZON_MS): boolean {
  const at = Date.parse(readAt)
  if (!Number.isFinite(at)) return true // an unreadable time cannot be inside any horizon
  return now.getTime() - at > horizonMs
}

/** Per-agent tally over one set of entries. Pure. */
export function agentRecord(agentName: string, entries: JournalSignal[]): AgentRecord {
  const mine = entries.filter(e => e.agentName === agentName)
  let resolved = 0, heldUp = 0, failed = 0, unmeasurable = 0, pending = 0
  for (const e of mine) {
    if (!e.outcome) { pending++; continue }
    if (e.outcome.kind === 'unmeasurable' || e.outcome.heldUp === null) { unmeasurable++; continue }
    resolved++
    if (e.outcome.heldUp) heldUp++; else failed++
  }
  let verdict: AgentRecord['verdict'] = 'not enough records to tell'
  if (resolved >= MIN_RESOLVED) {
    // A one-call edge is not a rate. Even the outside this band is stated as "so far", never as edge.
    if (heldUp - failed >= 2) verdict = 'more of these calls went the way it said'
    else if (failed - heldUp >= 2) verdict = 'more of these calls went against it'
    else verdict = 'about even so far'
  }
  return { agentName, signals: mine.length, resolved, heldUp, failed, unmeasurable, pending, verdict }
}

/** The whole journal's honest state: counts, per-agent tallies, and one sentence that stays true. */
export function summarise(entries: JournalSignal[], minResolved = MIN_RESOLVED): JournalSummary {
  // Local entries (Goga's own strategy signals) are not other agents; they are excluded from the
  // comparison so a reader never mistakes one for the other.
  const platform = entries.filter(e => e.origin === 'platform')
  let resolved = 0, pending = 0
  for (const e of platform) {
    if (!e.outcome) { pending++; continue }
    if (e.outcome.kind === 'measured' && e.outcome.heldUp !== null) resolved++
  }
  const names = [...new Set(platform.map(e => e.agentName))]
  const agents = names.map(n => agentRecord(n, platform)).sort((a, b) => b.resolved - a.resolved || b.signals - a.signals)

  let conclusion: string
  if (!platform.length) {
    conclusion = 'No platform signals have been read yet, so there is nothing to compare.'
  } else if (resolved === 0) {
    conclusion = `${platform.length} signal(s) read, none settled yet, so not enough records to tell. What an agent announced is on record; whether the call was right is not yet measured.`
  } else if (resolved < minResolved) {
    conclusion = `Only ${resolved} of ${platform.length} signal(s) settled, below the ${minResolved} needed to say anything about an agent, so not enough records to tell.`
  } else {
    const best = agents.filter(a => a.resolved >= minResolved).sort((a, b) => (b.heldUp - b.failed) - (a.heldUp - a.failed))[0]
    conclusion = best
      ? `${resolved} settled call(s) across ${agents.length} agent(s). On this sample ${best.agentName} had ${best.heldUp} go its way and ${best.failed} against. A call that was right is not evidence of a method, and a call that was wrong is not proof the platform is broken; this is a record, not a rating.`
      : `${resolved} settled call(s), but no single agent has ${minResolved}, so not enough records to tell for any one of them.`
  }
  return { signals: platform.length, resolved, pending, minResolved, agents, conclusion }
}

/** One journal entry as plain text, for chat and for the report. */
export function describeEntry(e: JournalSignal, index: number): string {
  const side = e.side === 'long' ? 'long' : 'short'
  const pub = e.publishedAt ? `published ${e.publishedAt.slice(0, 16).replace('T', ' ')}` : 'no publish time given'
  const lines = [`[${index}] ${e.agentName} — ${side} ${e.symbol} (read ${e.readAt.slice(0, 10)}, ${pub})`]
  lines.push(`   platform said: "${e.claim.slice(0, 240)}"`)
  if (e.platformRecord?.text) lines.push(`   platform's record for that agent, as shown: ${e.platformRecord.text}`)
  if (e.origin === 'local') {
    lines.push(`   this is one of Goga's own strategy signals, recorded locally${e.publishState === 'blocked-needs-credential' ? '; publishing it is blocked until an AI-Trader credential is given' : ''}`)
  }
  if (!e.outcome) lines.push('   outcome: not checked yet — the call is on record, nothing is concluded')
  else if (e.outcome.kind === 'unmeasurable') lines.push(`   outcome: cannot be judged — ${e.outcome.why}`)
  else lines.push(`   outcome: checked ${e.outcome.checkedAt.slice(0, 16).replace('T', ' ')} — ${e.outcome.why}`)
  return lines.join('\n')
}
