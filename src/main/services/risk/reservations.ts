import crypto from 'crypto'
import { AMBIGUOUS_SETTLE_MS, resolveFromBroker, type BrokerOrderRecord, type Resolution } from './ambiguity'
import { ageOf, captureInstant, parseInstant, type Instant } from './clock'
import type { OrderReservation, RiskSnapshot, RiskStateStore } from './state'

/**
 * Order reservations: what Goga has committed to the broker, and must keep counting.
 *
 * The defects this fixes, in order of how much they cost:
 *
 *   1. **The reservation was best effort.** `addReservation` swallowed a failed commit and the
 *      send went ahead anyway, so an order could reach the broker with nothing recorded about it.
 *      A reservation is now MANDATORY: `reserveBeforeSend` returns a refusal when it cannot be
 *      written, and the caller must not send. There is no path from "could not record" to "sent".
 *   2. **A reservation lived in memory-ish state and was never resolved by the broker's records.**
 *      It is persisted in the same atomic state file, and reconciled on startup and on demand.
 *   3. **An ambiguous answer released the reservation.** A timeout, a 5xx or an id-less 200 used to
 *      be treated as "not placed", so the account looked uncommitted and a retry could double the
 *      order. Now an ambiguous reservation is kept, marked, and resolved only against the broker's
 *      own order records (see `resolveAmbiguous`).
 *
 * Rules, in one place:
 *
 *   - A reservation is written before the send and is REQUIRED.
 *   - On startup, a reservation the broker still lists is kept; one the broker no longer lists is
 *     released; a broker order with no reservation is counted from now on.
 *   - A reservation with no broker id is trusted while its send could still be in flight, for
 *     `IN_FLIGHT_GRACE_MS`. Past that with nothing confirmed, it is released — a commitment the
 *     broker does not know about must not shrink the account's limits forever.
 *   - An AMBIGUOUS reservation is never released by that grace rule. It waits for the settle
 *     window and is then resolved by reading the broker again. Only a definite "not placed" after
 *     that window releases it.
 */

/** How long a reservation with no broker id is trusted while its send may still be in flight. */
export const IN_FLIGHT_GRACE_MS = 120_000

/** Keep the list bounded; a reservation is released long before this. */
const MAX_RESERVATIONS = 200

export class ReservationWriteError extends Error {
  constructor(readonly cause: string) {
    super(`the order reservation could not be written (${cause}), so nothing was sent`)
  }
}

export function newReservation(input: {
  mode: 'paper' | 'live'
  symbol: string
  side: 'buy' | 'sell'
  notional: number
  orderId?: string | null
  qty?: number | null
  clientOrderId?: string | null
  intentId?: string | null
  at?: Date
  instant?: Instant
}): OrderReservation {
  const at = input.at ?? new Date()
  return {
    id: crypto.randomUUID(),
    orderId: input.orderId ?? null,
    mode: input.mode,
    symbol: input.symbol,
    side: input.side,
    notional: Math.abs(Number(input.notional)),
    qty: input.qty === undefined || input.qty === null ? null : Number(input.qty),
    clientOrderId: input.clientOrderId ?? null,
    intentId: input.intentId ?? null,
    at: input.instant?.iso ?? at.toISOString(),
    state: 'held',
    ambiguousAt: null,
    ambiguousReason: null,
  }
}

/** Read the reservations a store holds. An unreadable state yields none — the gate refuses anyway. */
export function readReservations(store: RiskStateStore, mode?: 'paper' | 'live'): OrderReservation[] {
  const r = store.read()
  if (!r.ok) return []
  return (r.state.reservations ?? []).filter(x => !mode || x.mode === mode)
}

export type ReserveResult =
  | { ok: true; reservation: OrderReservation }
  | { ok: false; problem: string }

/**
 * Persist a reservation BEFORE the send, and fail closed.
 *
 * The defect: `addReservation` caught the commit error and returned, so the caller went on to
 * send. Money then moved with no reservation recorded, and a crash right after the send left the
 * account looking uncommitted. This returns a refusal instead, and the caller must not send.
 *
 * It also refuses when the state itself cannot be READ — an unreadable state means the existing
 * reservations cannot be preserved, and writing over it would erase them.
 */
export function reserveBeforeSend(store: RiskStateStore, reservation: OrderReservation): ReserveResult {
  const read = store.read()
  if (!read.ok) {
    return {
      ok: false,
      problem: `Goga's risk state could not be read (${read.problem}), so the order's reservation could not be recorded and nothing was sent`,
    }
  }
  const kept = (read.state.reservations ?? []).filter(x => x.id !== reservation.id)
  const next = [...kept, reservation].slice(-MAX_RESERVATIONS)
  try {
    store.commit({ ...read.state, reservations: next })
  } catch (err) {
    return {
      ok: false,
      problem: `the order reservation could not be written (${err instanceof Error ? err.message : String(err)}), so nothing was sent`,
    }
  }
  // Read it back: a commit that returned but did not land is the same as no reservation at all.
  const after = store.read()
  if (!after.ok || !(after.state.reservations ?? []).some(r => r.id === reservation.id)) {
    return {
      ok: false,
      problem: 'the order reservation did not survive being written, so nothing was sent',
    }
  }
  return { ok: true, reservation }
}

/**
 * Record a reservation where the reservation is a record rather than a gate (a reconcile add).
 * Best effort by design; the send paths use `reserveBeforeSend`.
 */
export function addReservation(store: RiskStateStore, reservation: OrderReservation): void {
  const r = store.read()
  if (!r.ok) return
  const kept = (r.state.reservations ?? []).filter(x => x.id !== reservation.id)
  const next = [...kept, reservation].slice(-MAX_RESERVATIONS)
  try { store.commit({ ...r.state, reservations: next }) } catch { /* reconciled next boot */ }
}

/** Attach the broker's order id to a reservation, once a response came back. */
export function attachOrderId(store: RiskStateStore, id: string, orderId: string): void {
  const r = store.read()
  if (!r.ok) return
  const next = (r.state.reservations ?? []).map(x => (x.id === id ? { ...x, orderId, state: 'held' as const, ambiguousReason: null } : x))
  try { store.commit({ ...r.state, reservations: next }) } catch { /* the broker id is reconciled next boot */ }
}

/** Mark a reservation's send as UNKNOWN. The reservation is KEPT; only a broker read resolves it. */
export function markReservationAmbiguous(store: RiskStateStore, id: string, reason: string, at: Date = new Date()): void {
  const r = store.read()
  if (!r.ok) return
  const next = (r.state.reservations ?? []).map(x => (x.id === id
    ? { ...x, state: 'ambiguous' as const, ambiguousAt: x.ambiguousAt ?? at.toISOString(), ambiguousReason: reason }
    : x))
  try { store.commit({ ...r.state, reservations: next }) } catch { /* stays ambiguous in memory this turn */ }
}

/** Drop one reservation, by id. Only for a DEFINITE "not placed" — never for an unknown outcome. */
export function releaseReservation(store: RiskStateStore, id: string): void {
  const r = store.read()
  if (!r.ok) return
  try {
    store.commit({ ...r.state, reservations: (r.state.reservations ?? []).filter(x => x.id !== id) })
  } catch { /* reconciled next boot */ }
}

export interface OpenOrderLike {
  id?: unknown
  client_order_id?: unknown
  symbol?: unknown
  side?: unknown
  notional?: unknown
  qty?: unknown
  limit_price?: unknown
  filled_avg_price?: unknown
  submitted_at?: unknown
  status?: unknown
}

export interface ReconcileResult {
  ok: true
  /** Reservation ids released because the broker no longer lists their order. */
  released: string[]
  /** Reservation ids kept because the broker still lists their order. */
  kept: string[]
  /** Orders the broker lists that had no reservation; each was added. */
  added: number
  /** Ambiguous reservations resolved as placed, by reading the broker. */
  resolvedPlaced: string[]
  /** Ambiguous reservations released after the settle window with nothing found. */
  resolvedNotPlaced: string[]
  /** Ambiguous reservations still inside their settle window and not yet found. */
  stillAmbiguous: string[]
  /** Every reservation after reconciliation, for a report. */
  reservations: OrderReservation[]
}

/**
 * Reconcile the persisted reservations against the broker's open orders. Run at startup, before
 * anything may be submitted, and on demand after an ambiguous send.
 *
 * An unreadable state is not reconciled: there is nothing trustworthy to reconcile against, and the
 * store already refuses orders in that case. `ok: false` says so rather than silently clearing the
 * book.
 */
export function reconcileReservations(
  store: RiskStateStore,
  openOrders: OpenOrderLike[],
  opts: { now?: Date; graceMs?: number; settleMs?: number } = {},
): ReconcileResult | { ok: false; problem: string } {
  const read = store.read()
  if (!read.ok) return { ok: false, problem: read.problem }
  const now = opts.now ?? new Date()
  const grace = opts.graceMs ?? IN_FLIGHT_GRACE_MS
  const settle = opts.settleMs ?? AMBIGUOUS_SETTLE_MS

  const open = new Map<string, OpenOrderLike>()
  for (const o of openOrders) {
    const id = String(o?.id ?? '')
    if (id) open.set(id, o)
  }

  const released: string[] = []
  const kept: string[] = []
  const resolvedPlaced: string[] = []
  const resolvedNotPlaced: string[] = []
  const stillAmbiguous: string[] = []
  const survivors: OrderReservation[] = []

  for (const r of read.state.reservations ?? []) {
    if (r.orderId && open.has(r.orderId)) {
      kept.push(r.id); survivors.push({ ...r, state: 'held' }); continue
    }

    // An ambiguous reservation is resolved ONLY by reading the broker's records. A grace timer is
    // not evidence; the settle window plus a missing record is.
    if (r.state === 'ambiguous') {
      const outcome = resolveFromBroker({ ...r }, openOrders as BrokerOrderRecord[], { now, settleMs: settle })
      if (outcome.resolution === 'placed') {
        const orderId = String(outcome.order?.id ?? r.orderId ?? '')
        resolvedPlaced.push(r.id)
        survivors.push({ ...r, orderId: orderId || r.orderId, state: 'held', ambiguousReason: null })
        continue
      }
      if (outcome.resolution === 'not-placed') {
        resolvedNotPlaced.push(r.id)
        released.push(r.id)
        continue
      }
      stillAmbiguous.push(r.id)
      survivors.push(r)
      continue
    }

    // No broker id yet: the send may still be in flight, but only for a bounded time measured on
    // the monotonic clock, so a wall-clock jump cannot extend or cut that window.
    const age = ageOf(r.at, { now: captureInstant(now), staleMs: Number.POSITIVE_INFINITY, what: 'the reservation time' })
    const ageValid = age.ok
    const ageMs = ageValid ? age.ageMs : Number.NaN
    if (!r.orderId && ageValid && ageMs < grace) { kept.push(r.id); survivors.push(r); continue }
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
      qty: Number.isFinite(qty) && qty > 0 ? qty : null,
      clientOrderId: o.client_order_id === undefined || o.client_order_id === null ? null : String(o.client_order_id),
      intentId: null,
      at: now.toISOString(),
      state: 'held',
      ambiguousAt: null,
      ambiguousReason: null,
    })
    added++
  }

  const next: RiskSnapshot = { ...read.state, reservations: survivors.slice(-MAX_RESERVATIONS) }
  try { store.commit(next) } catch { /* the caller still gets the reconciled view */ }
  return { ok: true, released, kept, added, resolvedPlaced, resolvedNotPlaced, stillAmbiguous, reservations: next.reservations }
}

/** One sentence for the user, from a reconcile result. */
export function describeReconcile(out: ReconcileResult): string {
  const parts = [`${out.kept.length} still open`, `${out.released.length} released`, `${out.added} broker order(s) newly counted`]
  if (out.resolvedPlaced.length) parts.push(`${out.resolvedPlaced.length} ambiguous order(s) found at the broker and now counted`)
  if (out.resolvedNotPlaced.length) parts.push(`${out.resolvedNotPlaced.length} ambiguous order(s) not found after the settle window and released`)
  if (out.stillAmbiguous.length) parts.push(`${out.stillAmbiguous.length} still unknown, waiting on the settle window`)
  return `reservations reconciled: ${parts.join(', ')}`
}

export type { Resolution, BrokerOrderRecord }
export { parseInstant }
