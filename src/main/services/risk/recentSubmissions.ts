/**
 * Orders Goga has just submitted, in memory, for a short window.
 *
 * Why this exists: after `placeOrder` returns, the order is at the broker but a `GET /orders`
 * a few milliseconds later may not list it yet (propagation, or a market order that has already
 * filled but whose position row is not there yet). Two orders sent back to back on one symbol
 * would then both see "nothing committed" for that symbol. This keeps the last few submissions
 * visible to the next exposure calculation until the TTL passes.
 *
 * Deliberately in memory only: a restart drops it, and the broker's own records are then the
 * source of truth. It is a bridge across the gap between "sent" and "listed", not a ledger.
 */

export interface RecentSubmission {
  symbol: string
  side: 'buy' | 'sell'
  notional: number
  at: number
  /** The broker's order id, when one came back, so it is not counted twice against a reservation. */
  orderId?: string | null
}

/** Long enough to cover the write-then-list gap; short enough not to double-count for long. */
export const RECENT_SUBMISSION_MS = 120_000

const recent: RecentSubmission[] = []

export function noteSubmission(symbol: string, side: 'buy' | 'sell', notional: number, now = Date.now(), orderId: string | null = null): void {
  if (!Number.isFinite(notional) || notional <= 0) return
  recent.push({ symbol, side, notional: Math.abs(notional), at: now, orderId })
  // Keep it small; nothing needs a long history here.
  while (recent.length > 50) recent.shift()
}

export function recentSubmissions(now = Date.now()): RecentSubmission[] {
  const live = recent.filter(r => now - r.at <= RECENT_SUBMISSION_MS)
  recent.length = 0
  recent.push(...live)
  return live.slice()
}

export function clearRecentSubmissions(): void { recent.length = 0 }
