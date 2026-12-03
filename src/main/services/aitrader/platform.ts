import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { hostOf, type VerifiedNote } from '../webLearning'
import { judgeOutcome, type JournalSignal, type JournalOutcome, type SignalSide } from './signalLedger'
import { platformSignalRef } from './provenance'
import { writeAtomic } from '../risk/state'

/**
 * Reading AI-Trader (ai4trade.ai) — read-only, and nothing here trades.
 *
 * The public platform is a simulation: per its own skill file every agent gets $100,000 of
 * SIMULATED cash and the endpoints are signal posting, following and challenge portfolios. It
 * exposes no real-broker sync, and this module implements none if one appears: there is no field
 * here that names a brokerage, an account or a key.
 */

export const PLATFORM_BASE = 'https://ai4trade.ai'
export const FEED_PATH = '/api/signals/feed'
export const GUIDE_PATH = '/skill/ai4trade'

/** One post as the platform sent it, before any interpretation. */
export interface PlatformPost {
  platformSignalId: string
  agentName: string
  agentId: string | null
  /** The platform's own `type`: operation / position / trade / strategy / discussion. */
  type: string
  symbol: string
  side: SignalSide | null
  /** The post text, verbatim. */
  content: string
  publishedAt: string | null
  /** The platform's stated PnL for the post, when it gave one. */
  pnl: number | null
  entryPrice: number | null
}

export interface FeedRead {
  posts: PlatformPost[]
  /** Plain-words reason when nothing was read. Never a guess about why. */
  problem: string | null
  fetchedAt: string
  sourceUrl: string
}

/** The platform timestamp is unix seconds in some responses and ISO in others. Accept both. */
export function parsePlatformTime(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw < 1e12 ? raw * 1000 : raw
    const d = new Date(ms)
    return Number.isFinite(d.getTime()) ? d.toISOString() : null
  }
  if (typeof raw === 'string' && raw.trim()) {
    const d = new Date(raw)
    return Number.isFinite(d.getTime()) ? d.toISOString() : null
  }
  return null
}

/** `long`/`buy` → long; `short`/`sell` → short; anything else has no direction to judge. */
export function sideOf(post: { side?: unknown; type?: unknown; action?: unknown }): SignalSide | null {
  const raw = String(post.side ?? post.action ?? '').toLowerCase().trim()
  if (raw === 'long' || raw === 'buy') return 'long'
  if (raw === 'short' || raw === 'sell') return 'short'
  return null
}

/**
 * Turn one feed item into a `PlatformPost`. Anything the platform did not send is left null rather
 * than filled in from a default, so the journal can never claim more than was read.
 */
export function toPost(item: Record<string, unknown>): PlatformPost | null {
  const platformSignalId = item.id === undefined || item.id === null ? '' : String(item.id)
  if (!platformSignalId) return null
  const content = String(item.content ?? item.title ?? '').trim()
  const symbol = String(item.symbol ?? '').trim().toUpperCase()
  const type = String(item.type ?? item.message_type ?? 'unknown').trim()
  return {
    platformSignalId,
    agentName: String(item.agent_name ?? item.agentName ?? 'unnamed agent').trim().slice(0, 120),
    agentId: item.agent_id === undefined || item.agent_id === null ? null : String(item.agent_id),
    type,
    symbol,
    side: sideOf(item),
    content: content.slice(0, 1500),
    publishedAt: parsePlatformTime(item.timestamp ?? item.created_at ?? item.published_at),
    pnl: Number.isFinite(Number(item.pnl)) ? Number(item.pnl) : null,
    entryPrice: Number.isFinite(Number(item.entry_price)) ? Number(item.entry_price) : null,
  }
}

/**
 * A post is worth journaling when it makes a directional call on an instrument. A discussion post
 * with no symbol is still readable, but there is nothing to measure later, so it is not a "call".
 */
export function isDirectionalCall(p: PlatformPost): boolean {
  return !!p.symbol && !!p.side
}

/** A post only becomes a journalable signal when it is a directional call. */
export function postToJournalSignal(p: PlatformPost, nowISO = new Date().toISOString()): JournalSignal | null {
  if (!isDirectionalCall(p) || !p.side) return null
  return {
    id: `ai-trader-${p.platformSignalId}`,
    platform: 'ai-trader',
    origin: 'platform',
    platformSignalId: p.platformSignalId,
    agentName: p.agentName,
    agentId: p.agentId,
    symbol: p.symbol,
    side: p.side,
    claim: p.content || `${p.side} ${p.symbol} (the post had no text)`,
    publishedAt: p.publishedAt,
    readAt: nowISO,
    sourceUrl: `${PLATFORM_BASE}${FEED_PATH}`,
    entryPrice: p.entryPrice,
    outcome: null,
  }
}

/**
 * The note a platform signal becomes. Exactly one source on one host and a claim with no second
 * confirmation, so the policy in webLearning.ts classes it `unverified` — the same status as any
 * other single-source note.
 */
export function noteForSignal(s: JournalSignal): Omit<VerifiedNote, 'id'> {
  const tag = platformSignalRef(s.platformSignalId)
  return {
    topic: 'AI-Trader signals',
    claim: `${tag} ${s.agentName} called ${s.side} ${s.symbol}: ${s.claim}`.slice(0, 400),
    status: 'unverified',
    sources: [{
      url: `${PLATFORM_BASE}${FEED_PATH}`,
      host: hostOf(PLATFORM_BASE),
      retrievedAt: s.readAt,
      excerpt: (s.claim || '').slice(0, 600),
      title: `${s.agentName} — ${s.side} ${s.symbol}`,
    }],
    createdAt: s.readAt,
    url: `${PLATFORM_BASE}${FEED_PATH}`,
    title: `${s.agentName} — ${s.side} ${s.symbol}`,
    note: `${s.agentName} called ${s.side} ${s.symbol}`,
    learnedAt: s.readAt,
  }
}

// ---- the store ---------------------------------------------------------------
//
// The journal is append-only, in two senses:
//
//   1. An original record is never rewritten. `put` may add a signal; it may not change the claim,
//      the symbol, the side, the agent or the time it was read. Re-reading the same post adds a
//      REVISION if anything the platform restated differs, never an in-place edit.
//
//   2. A later measurement or correction is its own revision, held next to the original and
//      referring to it by `revises`. Reading the journal returns the original plus its revisions,
//      in order, with their timestamps.
//
// A measurement that could not be taken (no price, or a move inside the deadband) is stored as
// `kind: 'unmeasurable'` with `heldUp: null` — never as a 0, a win or a guess. Re-measuring the
// same input gives the same stored result: `judgeOutcome` is pure and the recorded revision
// carries the exact prices it used.

export type RevisionKind =
  /** The platform restated something about a post Goga had already read. */
  | 'restated'
  /** A measurement of what the price did after the call. */
  | 'measurement'
  /** A correction to a value Goga itself wrote wrongly. The original stays as it was. */
  | 'correction'

export interface JournalRevision {
  /** Stable id, derived from what the revision says, so a repeat produces the same id. */
  id: string
  kind: RevisionKind
  /** The original record this revises. */
  revises: string
  /** When the revision was recorded. */
  recordedAt: string
  /** For a measurement: the outcome, as `judgeOutcome` produced it. */
  outcome?: JournalOutcome
  /** For a restatement or a correction: the fields that differed, and what they now say. */
  fields?: Record<string, { from: unknown; to: unknown }>
  /** One sentence a person can read. */
  note: string
}

export interface JournalEntryRead {
  /** The original record, exactly as first written. */
  original: JournalSignal
  /** Its revisions, oldest first. */
  revisions: JournalRevision[]
  /** The effective measurement: the newest measurement revision, or the original's own outcome. */
  outcome: JournalOutcome | null
}

interface StoreShape {
  signals?: JournalSignal[]
  revisions?: JournalRevision[]
  /** Set once the user gives a credential, so publishing can be turned on without a code change. */
  credentialState?: 'none' | 'stored'
  schemaVersion?: number
}

/** Fields that make a record what it is. A change to any of these is a restatement, not an edit. */
const IMMUTABLE_FIELDS: (keyof JournalSignal)[] = [
  'id', 'platform', 'origin', 'platformSignalId', 'agentName', 'agentId',
  'symbol', 'side', 'claim', 'publishedAt', 'readAt', 'sourceUrl',
]

const revisionId = (parts: unknown[]): string =>
  crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)

export class SignalJournalStore {
  constructor(private file: string) {}

  private read(): StoreShape {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as StoreShape
      return {
        signals: Array.isArray(parsed.signals) ? parsed.signals : [],
        revisions: Array.isArray(parsed.revisions) ? parsed.revisions : [],
        credentialState: parsed.credentialState,
        schemaVersion: parsed.schemaVersion,
      }
    } catch { return { signals: [], revisions: [] } }
  }

  /** Atomic, so a crash mid-write cannot leave a journal that reads as complete but is not. */
  private write(s: StoreShape): void {
    writeAtomic(this.file, `${JSON.stringify({ ...s, schemaVersion: 2 }, null, 2)}\n`)
  }

  /**
   * Every ORIGINAL record, with the effective outcome applied from its revisions.
   *
   * The files on disk are unchanged by this: `entry().original` is what was first written, and a
   * measurement lives only in `revisions`. This view exists so the tallies and the report count
   * what was measured without any measurement ever being written back over an original.
   */
  list(): JournalSignal[] { return this.entries().map(effectiveSignal) }

  /** Every revision, in the order recorded. */
  revisions(): JournalRevision[] { return (this.read().revisions ?? []).slice() }

  /** One record as a signal with its effective outcome. Use `entry()` for the original itself. */
  get(id: string): JournalSignal | null {
    const e = this.entry(id)
    return e ? effectiveSignal(e) : null
  }

  /** The original plus its revisions, with the effective outcome. Null when the id is unknown. */
  entry(id: string): JournalEntryRead | null {
    const s = this.read()
    const original = (s.signals ?? []).find(x => x.id === id)
    if (!original) return null
    const revisions = (s.revisions ?? [])
      .filter(r => r.revises === id)
      .sort((a, b) => Date.parse(a.recordedAt) - Date.parse(b.recordedAt))
    const measurements = revisions.filter(r => r.kind === 'measurement' && r.outcome)
    const outcome = measurements.length
      ? measurements[measurements.length - 1].outcome!
      : original.outcome
    return { original, revisions, outcome }
  }

  /** Every entry: original + revisions + effective outcome, oldest first. */
  entries(): JournalEntryRead[] {
    const s = this.read()
    return (s.signals ?? []).map(o => this.entry(o.id)!).filter(Boolean)
  }

  /**
   * Add or restate one signal. Returns the stored ORIGINAL and whether it was new.
   *
   * An existing record is never rewritten: the immutable fields are compared, and any difference
   * is recorded as a `restated` revision beside it.
   */
  put(signal: JournalSignal): { entry: JournalSignal; added: boolean; restated: JournalRevision | null } {
    const s = this.read()
    const signals = s.signals ?? []
    const revisions = s.revisions ?? []
    const at = signals.findIndex(x => x.id === signal.id)
    if (at >= 0) {
      const original = signals[at]
      const changed: Record<string, { from: unknown; to: unknown }> = {}
      for (const f of IMMUTABLE_FIELDS) {
        if (JSON.stringify(signal[f]) !== JSON.stringify(original[f])) changed[f as string] = { from: original[f], to: signal[f] }
      }
      if (!Object.keys(changed).length) return { entry: original, added: false, restated: null }
      const revision: JournalRevision = {
        id: revisionId([signal.id, 'restated', changed]),
        kind: 'restated',
        revises: signal.id,
        recordedAt: new Date().toISOString(),
        fields: changed,
        note: `the platform restated ${Object.keys(changed).join(', ')} for this post; the original is kept as it was read`,
      }
      // A repeat of the same restatement (same values) is not recorded twice.
      const exists = revisions.some(r => r.id === revision.id)
      this.write({
        ...s,
        signals,
        revisions: exists ? revisions : [...revisions, revision].slice(-20_000),
      })
      return { entry: original, added: false, restated: exists ? null : revision }
    }
    signals.push(signal)
    this.write({ ...s, signals: signals.slice(-2000), revisions })
    return { entry: signal, added: true, restated: null }
  }

  /**
   * Record what happened later as a MEASUREMENT revision. Never rewrites the original, and never
   * replaces an earlier measurement: a second check is a second revision, so both are on record.
   *
   * Returns the revision, or null when the id is unknown.
   */
  recordOutcome(id: string, outcome: JournalOutcome, recordedAt?: string): JournalRevision | null {
    const s = this.read()
    if (!(s.signals ?? []).some(x => x.id === id)) return null
    const revision: JournalRevision = {
      id: revisionId([id, 'measurement', outcome.checkedAt, outcome.priceAtSignal, outcome.priceAtCheck, outcome.kind]),
      kind: 'measurement',
      revises: id,
      recordedAt: recordedAt ?? new Date().toISOString(),
      outcome,
      note: outcome.kind === 'unmeasurable'
        ? `measured but not judgeable: ${outcome.why}`
        : `${outcome.why} (checked ${outcome.checkedAt.slice(0, 16).replace('T', ' ')})`,
    }
    const revisions = s.revisions ?? []
    // The exact same measurement, recorded twice, is one revision — that is what makes a repeat
    // run reproducible rather than additive noise.
    if (revisions.some(r => r.id === revision.id)) return revisions.find(r => r.id === revision.id)!
    this.write({ ...s, revisions: [...revisions, revision].slice(-20_000) })
    return revision
  }

  /** Entries still waiting for a later price, oldest first. */
  pending(): JournalSignal[] {
    return this.entries()
      .filter(e => !e.outcome && e.original.origin === 'platform')
      .map(e => e.original)
      .sort((a, b) => Date.parse(a.readAt) - Date.parse(b.readAt))
  }

  credentialState(): 'none' | 'stored' { return this.read().credentialState ?? 'none' }
}

/**
 * The original record with its effective outcome applied, for the tallies.
 *
 * The original on disk keeps `outcome: null`; this is a read-time view, so a summary counts what
 * was measured without any measurement ever being written back over the original.
 */
export function effectiveSignal(e: JournalEntryRead): JournalSignal {
  return { ...e.original, outcome: e.outcome }
}

/** Every entry as a signal with its effective outcome, oldest first. What `summarise` reads. */
export function journalSignals(store: SignalJournalStore): JournalSignal[] {
  return store.entries().map(effectiveSignal)
}

// ---- the reader --------------------------------------------------------------

export interface FeedDeps {
  http: typeof fetch
  now?: () => Date
}

/**
 * Read the public feed. No Authorization header is sent.
 * The problem is reported in plain words and never guessed at.
 */
export async function readFeed(deps: FeedDeps, limit = 20): Promise<FeedRead> {
  const now = deps.now?.() ?? new Date()
  const url = `${PLATFORM_BASE}${FEED_PATH}?limit=${Math.max(1, Math.min(limit, 50))}`
  try {
    const res = await deps.http(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'Goga research (read-only)' },
      signal: AbortSignal.timeout(20_000),
      redirect: 'follow',
    })
    if (!res.ok) {
      return { posts: [], problem: `the platform answered HTTP ${res.status}`, fetchedAt: now.toISOString(), sourceUrl: url }
    }
    const body = await res.json() as { signals?: unknown; data?: unknown }
    const raw = Array.isArray(body.signals) ? body.signals : Array.isArray(body.data) ? body.data : null
    if (!raw) {
      return { posts: [], problem: 'the platform answered with something other than a signal list', fetchedAt: now.toISOString(), sourceUrl: url }
    }
    const posts = raw.map(x => (x && typeof x === 'object' ? toPost(x as Record<string, unknown>) : null))
      .filter((p): p is PlatformPost => !!p)
    return {
      posts,
      problem: posts.length ? null : 'the platform answered, but the feed held no posts',
      fetchedAt: now.toISOString(),
      sourceUrl: url,
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const reason = /abort|timeout/i.test(msg) ? 'the request timed out'
      : /ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(msg) ? 'the platform host did not resolve'
      : /ECONNREFUSED|ECONNRESET|socket|network/i.test(msg) ? 'the connection to the platform failed'
      : `the read failed (${msg.slice(0, 160)})`
    return { posts: [], problem: reason, fetchedAt: now.toISOString(), sourceUrl: url }
  }
}

/** Judge one pending entry against a price Goga fetched itself. Never calls the platform. */
export function outcomeFromPrices(signal: JournalSignal, priceAtSignal: number | null, priceAtCheck: number | null, checkedAt = new Date().toISOString()): JournalOutcome {
  return judgeOutcome({ side: signal.side, priceAtSignal, priceAtCheck, checkedAt })
}
