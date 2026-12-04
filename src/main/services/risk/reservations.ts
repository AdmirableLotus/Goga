import crypto from 'crypto'
import { classifyOrderStatus, isTerminal, type BrokerOrderRecord, type OrderLifecycle, type Resolution } from './ambiguity'
import { parseInstant, type Instant } from './clock'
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
  // Never silently discard an active commitment to make room (item 1): if this mode's reservation
  // book is already full of unresolved commitments, refuse and send nothing rather than drop the
  // oldest, which would leave a real order uncounted.
  const activeInMode = kept.filter(x => x.mode === reservation.mode).length
  if (activeInMode >= MAX_RESERVATIONS) {
    return {
      ok: false,
      problem: `there are already ${activeInMode} unresolved ${reservation.mode} reservations (the safety limit), so a new one cannot be recorded without discarding a live commitment — nothing was sent. Let reconciliation clear the resolved ones first.`,
    }
  }
  const next = [...kept, reservation]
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

/** A definitive broker lookup by durable client order id: the order, `null` for a 404 (it does not
 * exist), or `'unknown'` when the broker could not be reached (so nothing may be concluded). */
export type ClientOrderLookup = (clientOrderId: string) => Promise<BrokerOrderRecord | null | 'unknown'>

/**
 * Reconcile the persisted reservations against the broker's own order records. Run at startup
 * (before anything may be submitted) and on demand after an ambiguous send.
 *
 * Fails closed on BOTH ends (T-094): an unreadable state is not reconciled (`ok: false` — the store
 * already refuses orders in that case), and a reconciled view that cannot be WRITTEN is also
 * `ok: false` rather than being silently kept in memory. The caller treats either as "not
 * reconciled" and blocks new submissions.
 *
 * Status-aware (T-095 / Finding 1): `orders` is the broker's FULL recent set across every status.
 * A reservation whose order has FILLED (now a position) or DIED (cancelled/rejected/expired) is
 * RELEASED, never retained as a live `held` commitment; only a working order keeps its reservation.
 * Likewise the add-loop only adopts orders that are still working, and never injects a size-less
 * order as a NaN-valued reservation (which would then block all trading).
 *
 * Definitive ambiguity resolution (T-089 / T-095): an ambiguous reservation is released ONLY on
 * definitive broker evidence — a match in the records, or a 404 from `lookupByClientId` on the
 * durable client order id. Elapsed time never releases it; when the broker cannot be reached it
 * stays ambiguous (counted, un-resendable) until a later reconcile.
 */
export async function reconcileReservations(
  store: RiskStateStore,
  orders: OpenOrderLike[],
  opts: { now?: Date; mode?: 'paper' | 'live'; lookupByClientId?: ClientOrderLookup } = {},
): Promise<ReconcileResult | { ok: false; problem: string }> {
  const read = store.read()
  if (!read.ok) return { ok: false, problem: read.problem }
  const now = opts.now ?? new Date()
  const mode = opts.mode ?? 'paper'

  // Index the broker's records by BOTH identities, with lifecycle. These are THIS mode's/account's
  // orders only; other-mode reservations are never judged against them.
  const byId = new Map<string, { order: OpenOrderLike; life: OrderLifecycle }>()
  const byClientId = new Map<string, { order: OpenOrderLike; life: OrderLifecycle }>()
  for (const o of orders) {
    const life = classifyOrderStatus(o?.status)
    const id = String(o?.id ?? '')
    if (id) byId.set(id, { order: o, life })
    const cid = o?.client_order_id === undefined || o?.client_order_id === null ? '' : String(o.client_order_id)
    if (cid) byClientId.set(cid, { order: o, life })
  }

  const released: string[] = []
  const kept: string[] = []
  const resolvedPlaced: string[] = []
  const resolvedNotPlaced: string[] = []
  const stillAmbiguous: string[] = []
  const survivors: OrderReservation[] = []

  for (const r of read.state.reservations ?? []) {
    // Reservations for ANOTHER account/mode are not this reconcile's business: carry them through
    // untouched (item 2 — reconcile only within the correct mode). A paper reconcile must never
    // release a live reservation just because it is absent from the paper order list.
    if (r.mode !== mode) { survivors.push(r); continue }

    const wasAmbiguous = r.state === 'ambiguous'
    const keepHeld = (orderId: string) => {
      (wasAmbiguous ? resolvedPlaced : kept).push(r.id)
      survivors.push({ ...r, orderId: orderId || r.orderId, state: 'held', ambiguousReason: null })
    }

    // 1) EXACT-identity match in the records to hand (item 2): our broker order id, or the durable
    //    client order id we sent. Symbol/side/size similarity is never used.
    const m = (r.orderId ? byId.get(r.orderId) : undefined) ?? (r.clientOrderId ? byClientId.get(r.clientOrderId) : undefined)
    if (m) {
      const orderId = String(m.order?.id ?? r.orderId ?? '') || (r.orderId ?? '')
      if (isTerminal(m.life)) { released.push(r.id); if (wasAmbiguous) resolvedPlaced.push(r.id); continue } // filled → position; dead → gone
      keepHeld(orderId)
      continue
    }

    // 2) Not matched by identity in the records to hand. NEVER release on elapsed time or on mere
    //    absence from a (possibly truncated / paginated) list — resolve DEFINITIVELY by the durable
    //    client order id. This also recovers a crash between reserve, send and acknowledgement.
    if (r.clientOrderId && opts.lookupByClientId) {
      let looked: BrokerOrderRecord | null | 'unknown'
      try { looked = await opts.lookupByClientId(r.clientOrderId) } catch { looked = 'unknown' }
      if (looked === null) { resolvedNotPlaced.push(r.id); released.push(r.id); continue } // a definitive 404 — never placed
      if (looked && looked !== 'unknown') {
        if (isTerminal(classifyOrderStatus(looked.status))) { released.push(r.id); if (wasAmbiguous) resolvedPlaced.push(r.id); continue }
        keepHeld(String(looked.id ?? r.orderId ?? '') || (r.orderId ?? ''))
        continue
      }
      // 'unknown': the broker could not be reached. Fail closed — keep it exactly as it was.
    }

    // 3) No definitive answer (broker unreachable, or no client order id / lookup to use): KEEP it,
    //    counted and un-resendable. Time and list-absence never release a commitment (items 1 & 2).
    (wasAmbiguous ? stillAmbiguous : kept).push(r.id)
    survivors.push(r)
  }

  // Orders the broker lists that Goga has no reservation for: counted from now on — but only while
  // they are WORKING, labelled with the ACTUAL mode, and never as a size-less NaN-valued reservation.
  let added = 0
  const known = new Set(survivors.map(r => r.orderId).filter((x): x is string => !!x))
  for (const [id, { order: o, life }] of byId) {
    if (known.has(id)) continue
    if (isTerminal(life)) continue // a filled or dead historical order is not a pending commitment
    const side = String(o.side ?? 'buy').toLowerCase() === 'sell' ? 'sell' as const : 'buy' as const
    const notional = Number(o.notional)
    const qty = Math.abs(Number(o.qty))
    const px = Number(o.limit_price) || Number(o.filled_avg_price) || 0
    const value = Number.isFinite(notional) && notional > 0 ? Math.abs(notional)
      : Number.isFinite(qty) && qty > 0 && px > 0 ? qty * px
        : Number.NaN
    if (!Number.isFinite(value) || value <= 0) continue // never inject a NaN/zero value that blocks all trading
    survivors.push({
      id: `broker-${id}`,
      orderId: id,
      mode,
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

  // No silent discard (item 1): every survivor is an active commitment or a live broker order, so
  // the book is kept whole rather than sliced to a cap. Growth is bounded at reserve time instead.
  const next: RiskSnapshot = { ...read.state, reservations: survivors }
  try {
    store.commit(next)
  } catch (err) {
    // Fail closed: a reconciliation that cannot be persisted is NOT applied in memory and reported
    // as success. The caller blocks new submissions until a reconcile actually lands.
    return { ok: false, problem: `the reconciled reservations could not be written (${err instanceof Error ? err.message : String(err)})` }
  }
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
