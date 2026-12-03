import type { OrderIntent } from '../../../shared/broker'
import { riskStateStore } from '../broker/risk'
import type { PersistedIntent } from './state'

/**
 * Open intents, persisted so a restart cannot lose them or resurrect a spent one.
 *
 * Two things this fixes:
 *   - before, the intent book lived only in memory, so restarting Goga forgot every prepared and
 *     approved order (harmless, since they expired anyway) — but it also forgot what had already
 *     been SENT, so the arrow was only in the broker's own list, not in Goga's state;
 *   - and the pending notional was invisible to the submission-time check, so three approved
 *     orders each inside the per-order cap could all be sent at once.
 *
 * An intent that is spent is kept as a tombstone: its id can be matched, its cost is no longer
 * counted as pending, and nothing can send it again.
 */

const TOMBSTONE_LIMIT = 200

export function fromIntent(i: OrderIntent): PersistedIntent {
  return {
    id: i.id, mode: i.mode, symbol: i.symbol, side: i.side, notional: i.estimatedNotional,
    createdAt: i.createdAt, expiresAt: i.expiresAt, spent: false,
  }
}

/** Record a prepared intent in the persisted state. A failure here is not fatal to preparing:
 *  the in-memory book still governs this turn, and the submission check re-reads the state. */
export function persistIntent(intent: OrderIntent): void {
  const store = riskStateStore()
  const r = store.read()
  if (!r.ok) return
  const kept = r.state.openIntents.filter(i => i.id !== intent.id)
  const next = [...kept, fromIntent(intent)].slice(-200)
  try { store.commit({ ...r.state, openIntents: next }) } catch { /* see above */ }
}

/** Mark an intent spent in the persisted state, and trim old tombstones. */
export function markIntentSpent(id: string): void {
  const store = riskStateStore()
  const r = store.read()
  if (!r.ok) return
  const marked = r.state.openIntents.map(i => (i.id === id ? { ...i, spent: true } : i))
  const spent = marked.filter(i => i.spent)
  const live = marked.filter(i => !i.spent)
  const trimmed = [...spent.slice(-TOMBSTONE_LIMIT), ...live]
  try { store.commit({ ...r.state, openIntents: trimmed }) } catch { /* the send already happened */ }
}

/** Forget an intent that was denied or expired. */
export function removeIntent(id: string): void {
  const store = riskStateStore()
  const r = store.read()
  if (!r.ok) return
  try { store.commit({ ...r.state, openIntents: r.state.openIntents.filter(i => i.id !== id) }) } catch { /* ignore */ }
}

/** Intents that are prepared or approved and not spent, not expired, as of `now`. */
export function liveIntents(now = new Date()): PersistedIntent[] {
  const r = riskStateStore().read()
  if (!r.ok) return []
  return r.state.openIntents.filter(i => !i.spent && Date.parse(i.expiresAt) > now.getTime())
}

/** Total notional already committed but not sent. Refuses nothing; the caller decides. */
export function pendingIntentNotional(now = new Date()): number {
  return liveIntents(now).reduce((s, i) => s + (Number.isFinite(i.notional) ? Math.abs(i.notional) : 0), 0)
}

/** Total notional already committed but not sent, excluding one intent id. */
export function pendingIntentNotionalExcept(id: string, now = new Date()): number {
  return liveIntents(now)
    .filter(i => i.id !== id)
    .reduce((s, i) => s + (Number.isFinite(i.notional) ? Math.abs(i.notional) : 0), 0)
}

export function pendingIntentNotionalFor(symbol: string, now = new Date()): number {
  const bare = symbol.replace('/', '').toUpperCase()
  return liveIntents(now)
    .filter(i => i.symbol.replace('/', '').toUpperCase() === bare)
    .reduce((s, i) => s + (Number.isFinite(i.notional) ? Math.abs(i.notional) : 0), 0)
}

/** Number of live intents, for a diagnostic. */
export function liveIntentCount(now = new Date()): number { return liveIntents(now).length }
