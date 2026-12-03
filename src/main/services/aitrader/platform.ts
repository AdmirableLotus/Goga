import fs from 'fs'
import path from 'path'
import { hostOf, type VerifiedNote } from '../webLearning'
import { judgeOutcome, type JournalSignal, type JournalOutcome, type SignalSide } from './signalLedger'
import { platformSignalRef } from './provenance'

/**
 * Reading AI-Trader (ai4trade.ai) — read-only, and nothing here trades.
 *
 * The public platform is a simulation: per its own skill file every agent gets $100,000 of
 * SIMULATED cash and the endpoints are signal posting, following and challenge portfolios. It
 * exposes no real-broker sync, and this module implements none if one appears: there is no field
 * here that names a brokerage, an account or a key.
 *
 * Two jobs, both read-only:
 *   - `readFeed` fetches the public signal feed and returns posts as plain records.
 *   - `recordSignal` writes one into the comparison journal AND into the verified-note store as an
 *     `unverified` note. One host, no second source, so it can never be `verified` — which is what
 *     makes `web.notes.verified` refuse it and any acting path unable to use it.
 *
 * Reading needs no credential: `GET /api/signals/feed` is public. Publishing (POST /api/signals/*)
 * needs an agent token from `POST /api/claw/agents/selfRegister`, which this integration does NOT
 * do — registering would need the user's own email and password, so publishing is left blocked and
 * said to be blocked rather than worked around.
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
    // Seconds vs milliseconds: the platform sends seconds today.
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
 * other single-source note. The claim is prefixed with the provenance tag so the journal entry and
 * the note can be matched up, and so an acting path that ever sees this text refuses it.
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
      // The excerpt is the post verbatim, so webLearning's excerpt check can find it on the page.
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

interface StoreShape {
  signals?: JournalSignal[]
  /** Set once the user gives a credential, so publishing can be turned on without a code change. */
  credentialState?: 'none' | 'stored'
}

/**
 * The journal on disk. Appends only: an entry's outcome is filled in later, and nothing here
 * rewrites what an agent said. A duplicate read of the same platform post updates the existing
 * entry instead of adding a second one, so a repeated fetch cannot inflate a tally.
 */
export class SignalJournalStore {
  constructor(private file: string) {}

  private read(): StoreShape {
    try { return JSON.parse(fs.readFileSync(this.file, 'utf8')) as StoreShape } catch { return {} }
  }

  private write(s: StoreShape): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    fs.writeFileSync(this.file, JSON.stringify(s, null, 2), { mode: 0o600 })
  }

  list(): JournalSignal[] { return (this.read().signals ?? []).slice() }

  get(id: string): JournalSignal | null { return this.list().find(s => s.id === id) ?? null }

  /** Add or refresh one signal. Returns the stored entry and whether it was new. */
  put(signal: JournalSignal): { entry: JournalSignal; added: boolean } {
    const s = this.read()
    const signals = s.signals ?? []
    const at = signals.findIndex(x => x.id === signal.id)
    if (at >= 0) {
      // Keep the original outcome and read time; refresh only what the platform restates.
      const kept = { ...signal, readAt: signals[at].readAt, outcome: signals[at].outcome }
      signals[at] = kept
      this.write({ ...s, signals })
      return { entry: kept, added: false }
    }
    signals.push(signal)
    // A long-running journal should not grow without limit; the cap is on the oldest entries.
    const trimmed = signals.slice(-2000)
    this.write({ ...s, signals: trimmed })
    return { entry: signal, added: true }
  }

  /** Record what happened later. Refuses to overwrite an existing measurement. */
  recordOutcome(id: string, outcome: JournalOutcome): JournalSignal | null {
    const s = this.read()
    const signals = s.signals ?? []
    const at = signals.findIndex(x => x.id === id)
    if (at < 0) return null
    if (signals[at].outcome) return signals[at]
    signals[at] = { ...signals[at], outcome }
    this.write({ ...s, signals })
    return signals[at]
  }

  /** Entries still waiting for a later price, oldest first. */
  pending(): JournalSignal[] {
    return this.list().filter(s => !s.outcome && s.origin === 'platform')
      .sort((a, b) => Date.parse(a.readAt) - Date.parse(b.readAt))
  }

  credentialState(): 'none' | 'stored' { return this.read().credentialState ?? 'none' }
}

// ---- the reader --------------------------------------------------------------

export interface FeedDeps {
  /** Injected so tests never touch the network. */
  http: typeof fetch
  now?: () => Date
}

/**
 * Read the public feed. No Authorization header is sent — a token would make the request signed-in,
 * and this integration deliberately does not use one.
 *
 * The problem is reported in plain words and never guessed at: a timeout, a 403 and an empty feed
 * are three different things and the caller says which one it saw.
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
