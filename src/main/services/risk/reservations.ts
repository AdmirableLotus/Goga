import crypto from 'crypto'
import type { OrderReservation, RiskSnapshot, RiskStateStore } from './state'

/**
 * Order reservations: what Goga has committed to the broker, and must keep counting.
 *
 * The defect this fixes: the record of a just-sent order lived only in memory
 * (`recentSubmissions`). A restart dropped it, so until the broker happened to list the order the
 * account looked uncommitted — and a reservation for an order the broker never accepted was
 * invisible in both directions. A restart is exactly when the money is at risk and the book is
 * least reliable.
 *
 * Three rules:
 *
 *   1. **A reservation is written before the send and persisted in the same atomic state file.**
 *   2. **On startup the reservations are reconciled with the broker's open orders.** An order still
 *      open keeps its reservation; a reservation whose order is no longer open is released; an
 *      order the broker lists with no reservation at all is counted.
 *   3. **A reservation has a bounded life.** One with no broker id, taken a moment ago, is kept —
 *      the send may still be in flight. Anything else not confirmed by the broker is released,
 *      because a commitment the broker knows nothing about must not shrink the account's limits
 *      forever.
 */

/** How long a reservation with no broker id is trusted while its send is still in flight. */
export const IN_FLIGHT_GRACE_MS = 120_000

/** Keep the list bounded; a reservation is released long before this. */
const MAX_RESERVATIONS = 200

export function newReservation(input: {
  mode: 'paper' | 'live'
  symbol: string
  side: 'buy' | 'sell'
  notional: number
  orderId?: string | null
  at?: Date
}): OrderReservation {
  return {
    id: crypto.randomUUID(),
    orderId: input.orderId ?? null,
    mode: input.mode,
    symbol: input.symbol,
    side: input.side,
    notional: Math.abs(Number(input.notional)),
    at: (input.at ?? new Date()).toISOString(),
  }
}

/** Read the reservations a store holds. An unreadable state yields none — the gate refuses anyway. */
export function readReservations(store: RiskStateStore, mode?: 'paper' | 'live'): OrderReservation[] {
  const r = store.read()
  if (!r.ok) return []
  return (r.state.reservations ?? []).filter(x => !mode || x.mode === mode)
}

/**
 * Record a reservation. Written through the store's existing atomic commit, so a crash mid-write
 * cannot leave a half reservation. A failure here does not throw: the caller's next step is a
 * send, and the in-memory record still covers this process.
 */
export function addReservation(store: RiskStateStore, reservation: OrderReservation): void {
  const r = store.read()
  if (!r.ok) return
  const kept = (r.state.reservations ?? []).filter(x => x.id !== reservation.id)
  const next = [...kept, reservation].slice(-MAX_RESERVATIONS)
  try { store.commit({ ...r.state, reservations: next }) } catch { /* the send still needs to happen */ }
}

/** Attach the broker's order id to a reservation, once the response came back. */
export function attachOrderId(store: RiskStateStore, id: string, orderId: string): void {
  const r = store.read()
  if (!r.ok) return
  const next = (r.state.reservations ?? []).map(x => (x.id === id ? { ...x, orderId } : x))
  try { store.commit({ ...r.state, reservations: next }) } catch { /* reconciled next boot */ }
}

/** Drop one reservation, by id. Used when a send is refused or fails outright. */
export function releaseReservation(store: RiskStateStore, id: string): void {
  const r = store.read()
  if (!r.ok) return
  try {
    store.commit({ ...r.state, reservations: (r.state.reservations ?? []).filter(x => x.id !== id) })
  } catch { /* reconciled next boot */ }
}

export interface OpenOrderLike {
  id?: unknown
  symbol?: unknown
  side?: unknown
  notional?: unknown
  qty?: unknown
  limit_price?: unknown
  filled_avg_price?: unknown
}

export interface ReconcileResult {
  ok: true
  /** Reservation ids released because the broker no longer lists their order. */
  released: string[]
  /** Reservation ids kept because the broker still lists their order. */
  kept: string[]
  /** Orders the broker lists that had no reservation; each was added. */
  added: number
  /** Every reservation after reconciliation, for a report. */
  reservations: OrderReservation[]
}

/**
 * Reconcile the persisted reservations against the broker's open orders. Run at startup, before
 * anything may be submitted.
 *
 * An unreadable state is not reconciled: there is nothing trustworthy to reconcile against, and the
 * store already refuses orders in that case. `ok: false` says so rather than silently clearing the
 * book.
 */
export function reconcileReservations(
  store: RiskStateStore,
  openOrders: OpenOrderLike[],
  opts: { now?: Date; graceMs?: number } = {},
): ReconcileResult | { ok: false; problem: string } {
  const read = store.read()
  if (!read.ok) return { ok: false, problem: read.problem }
  const now = (opts.now ?? new Date()).getTime()
  const grace = opts.graceMs ?? IN_FLIGHT_GRACE_MS

  const open = new Map<string, OpenOrderLike>()
  for (const o of openOrders) {
    const id = String(o?.id ?? '')
    if (id) open.set(id, o)
  }

  const released: string[] = []
  const kept: string[] = []
  const survivors: OrderReservation[] = []

  for (const r of read.state.reservations ?? []) {
    if (r.orderId && open.has(r.orderId)) { kept.push(r.id); survivors.push(r); continue }
    // No broker id yet: the send may still be in flight, but only for a bounded time.
    const age = now - Date.parse(r.at)
    if (!r.orderId && Number.isFinite(age) && age >= 0 && age < grace) { kept.push(r.id); survivors.push(r); continue }
    released.push(r.id)
  }

  // Orders the broker lists that Goga has no reservation for: counted from now on.
  let added = 0
  const known = new Set(survivors.map(r => r.orderId).filter((x): x is string => !!x))
  for (const [id, o] of open) {
    if (known.has(id)) continue
    const side = String(o.side ?? 'buy').toLowerCase() === 'sell' ? 'sell' as const : 'buy' as const
    const notional = Number(o.notional)
    const qty = Math.abs(Number(o.qty))
    const px = Number(o.limit_price) || Number(o.filled_avg_price) || 0
    const value = Number.isFinite(notional) && notional > 0 ? Math.abs(notional)
      : Number.isFinite(qty) && qty > 0 && px > 0 ? qty * px
        : Number.NaN
    survivors.push({
      id: `broker-${id}`,
      orderId: id,
      mode: 'paper',
      symbol: String(o.symbol ?? ''),
      side,
      notional: value,
      at: new Date(now).toISOString(),
    })
    added++
  }

  const next: RiskSnapshot = { ...read.state, reservations: survivors.slice(-MAX_RESERVATIONS) }
  try { store.commit(next) } catch { /* the caller still gets the reconciled view */ }
  return { ok: true, released, kept, added, reservations: next.reservations }
}
