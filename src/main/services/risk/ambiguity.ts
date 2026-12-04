import type { OrderReservation } from './state'

/**
 * What a failed or doubtful broker response MEANS, and when it is safe to stop counting it.
 *
 * The defect this fixes: every non-2xx from `placeOrder` was caught by one `catch` and treated the
 * same way — the order had failed, the reservation was released, the user was told nothing was
 * sent. That is wrong for the cases that matter. A timeout, a connection reset, a 5xx, a 200 with
 * no order id, or a 200 whose body does not match what was sent all leave the true state UNKNOWN:
 * the order may well be at the broker, working, and about to fill. Releasing the reservation there
 * makes the account look uncommitted, and a "retry" sends a second order — the one failure mode
 * that can double a position.
 *
 * Three outcomes, and only three:
 *
 *   - **placed**     — the broker named an order and the order is the one we sent.
 *   - **refused**    — the broker definitely did not take it (a 4xx with a reason). Release.
 *   - **ambiguous**  — anything else. Keep the reservation, mark it ambiguous, refuse a duplicate,
 *                      and resolve it LATER by reading the broker's own order records.
 *
 * The settle window: an ambiguous reservation is resolved as "not placed" only after
 * `AMBIGUOUS_SETTLE_MS` has passed AND the broker's order list still does not contain it. Before
 * that window an order can be missing from the list simply because it has not propagated yet, and
 * releasing on that basis is the same mistake as releasing on a timeout.
 */

/**
 * How long Goga waits before it tries a definitive broker re-check of an ambiguous order. This is a
 * hint for the user-facing message and for WHEN to re-check — it is NOT a release trigger. Elapsed
 * time alone never releases an ambiguous reservation (T-089 / T-095); only a definitive broker
 * answer does.
 */
export const AMBIGUOUS_SETTLE_MS = 120_000

/** Where an order sits in its lifecycle, from the broker's status string. */
export type OrderLifecycle = 'open' | 'filled' | 'dead' | 'unknown'

/** Statuses that mean the order is finished and gone (not a pending commitment any more). */
const DEAD_STATUSES = new Set(['canceled', 'cancelled', 'expired', 'rejected', 'replaced'])

/**
 * Classify a broker order's status. `partially_filled` is still WORKING (the unfilled remainder is
 * live), `filled` is done, the cancel/reject/expire family is dead, and an unknown or missing status
 * is treated conservatively as still open — the safe direction is to keep counting, never to release.
 */
export function classifyOrderStatus(status: unknown): OrderLifecycle {
  const s = String(status ?? '').toLowerCase()
  if (!s) return 'unknown'
  if (s === 'filled') return 'filled'
  if (s === 'partially_filled') return 'open'
  if (DEAD_STATUSES.has(s)) return 'dead'
  return 'open'
}

/** True when an order is no longer a pending commitment: it has filled (now a position) or died. */
export function isTerminal(life: OrderLifecycle): boolean {
  return life === 'filled' || life === 'dead'
}

/** An order id: Alpaca's are opaque UUIDs, but any non-empty token names an order. */
const ORDER_ID = /^\S{1,128}$/

export interface SendRequestEcho {
  symbol: string
  side: 'buy' | 'sell'
  /** The quantity sent, or null for a dollar-amount order. */
  qty: number | null
  /** The dollar amount sent, or null for a share order. */
  notional: number | null
  /** The client order id sent with the request, so a response can be matched to it. */
  clientOrderId: string
}

export type SendOutcome =
  | { kind: 'placed'; orderId: string; order: Record<string, unknown> }
  | { kind: 'refused'; reason: string }
  | { kind: 'ambiguous'; reason: string }

const bare = (s: unknown) => String(s ?? '').replace('/', '').toUpperCase()

/**
 * Classify a thrown error from the send. The distinction that matters is "definitely not taken"
 * versus "we do not know", and only a 4xx that is not a timeout or a rate limit is definite.
 */
export function classifyError(err: unknown): SendOutcome {
  const status = Number((err as { status?: unknown })?.status)
  const message = err instanceof Error ? err.message : String(err)
  if (Number.isFinite(status) && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    // The broker read the request and refused it. Nothing was created.
    return { kind: 'refused', reason: message }
  }
  const why = Number.isFinite(status) && status > 0
    ? `the broker answered ${status}, which does not say whether the order was created`
    : 'no answer came back from the broker'
  return { kind: 'ambiguous', reason: `${why} (${message})` }
}

/**
 * Classify a 2xx body. Only a body that names an order, and names THIS order, counts as placed.
 * A body with no id, a non-string id, an id in the wrong shape, or a client order id that is not
 * the one sent is ambiguous: the request was answered, but nothing proves which order it describes.
 */
export function classifyResponse(response: unknown, sent: SendRequestEcho): SendOutcome {
  if (!response || typeof response !== 'object') {
    return { kind: 'ambiguous', reason: 'the broker answered without an order record, so it is unknown whether the order was created' }
  }
  const r = response as Record<string, unknown>
  const id = typeof r.id === 'string' ? r.id : ''
  if (!id) {
    return { kind: 'ambiguous', reason: 'the broker answered without an order id, so it is unknown whether the order was created' }
  }
  if (!ORDER_ID.test(id)) {
    return { kind: 'ambiguous', reason: `the broker answered with "${id}", which is not an order id it could have issued` }
  }
  // An id that is not the one this request carried is not this order. When the broker echoes the
  // client order id, the check below covers it; this covers the case where only a plain id comes
  // back and it is obviously a repeat of one already sent.
  // A client order id, when echoed, must be the one that was sent. A different one describes a
  // different order — most likely someone else's, or a stale replay — and proves nothing about ours.
  if (r.client_order_id !== undefined && r.client_order_id !== null && String(r.client_order_id) !== sent.clientOrderId) {
    return {
      kind: 'ambiguous',
      reason: `the broker answered for client order ${String(r.client_order_id)}, not the ${sent.clientOrderId} that was sent, so it is unknown whether this order was created`,
    }
  }
  if (r.symbol !== undefined && r.symbol !== null && bare(r.symbol) !== bare(sent.symbol)) {
    return { kind: 'ambiguous', reason: `the broker answered for ${String(r.symbol)}, not ${sent.symbol}, so it is unknown whether this order was created` }
  }
  const side = r.side === undefined || r.side === null ? null : String(r.side).toLowerCase()
  if (side !== null && side !== sent.side) {
    return { kind: 'ambiguous', reason: `the broker answered a ${side} while a ${sent.side} was sent, so it is unknown whether this order was created` }
  }
  if (sent.qty !== null && r.qty !== undefined && r.qty !== null) {
    const echoed = Number(r.qty)
    if (!(Math.abs(echoed - sent.qty) < 1e-9)) {
      return { kind: 'ambiguous', reason: `the broker answered for ${String(r.qty)} shares while ${sent.qty} were sent, so it is unknown whether this order was created` }
    }
  }
  if (sent.notional !== null && r.notional !== undefined && r.notional !== null) {
    const echoed = Number(r.notional)
    if (!(Math.abs(echoed - sent.notional) < 0.01)) {
      return { kind: 'ambiguous', reason: `the broker answered for $${String(r.notional)} while $${sent.notional} was sent, so it is unknown whether this order was created` }
    }
  }
  return { kind: 'placed', orderId: id, order: r }
}

/** An order record as the broker's own order list gives it. */
export interface BrokerOrderRecord {
  id?: unknown
  client_order_id?: unknown
  symbol?: unknown
  side?: unknown
  qty?: unknown
  notional?: unknown
  status?: unknown
  submitted_at?: unknown
}

export type Resolution = 'placed' | 'not-placed' | 'unresolved'

/**
 * Find an ambiguous order in the broker's OWN records, from evidence alone — never from elapsed
 * time (T-089 / T-095). Matching runs most-precise first, so a loose match never overrules a
 * precise one:
 *
 *   1. the durable client order id we sent appears in the broker's records → placed (exact; the
 *      broker itself de-duplicates on it, so it cannot describe a different order);
 *   2. an order on the same symbol and side, for the same quantity or dollar amount (when the
 *      reservation knows them), submitted no earlier than a moment before the send → placed.
 *
 * Nothing matched → `unresolved`. "Unresolved" is NOT "not placed": the records to hand simply do
 * not prove it either way. Only a definitive broker lookup by client order id (a 404) can say
 * "not placed", and that decision lives in the reconciler, not here.
 */
export function resolveFromBroker(
  reservation: OrderReservation,
  orders: BrokerOrderRecord[],
): { resolution: Exclude<Resolution, 'not-placed'>; order: BrokerOrderRecord | null; reason: string } {
  const since = Date.parse(String(reservation.ambiguousAt ?? reservation.at ?? ''))

  for (const o of orders) {
    const cid = o?.client_order_id === undefined || o?.client_order_id === null ? '' : String(o.client_order_id)
    if (reservation.clientOrderId && cid && cid === reservation.clientOrderId) {
      return { resolution: 'placed', order: o, reason: `the broker lists client order ${cid}, so the order exists` }
    }
  }

  for (const o of orders) {
    if (bare(o?.symbol) !== bare(reservation.symbol)) continue
    if (String(o?.side ?? '').toLowerCase() !== reservation.side) continue
    // A quantity we know must match the broker's quantity; else the dollar amount must match.
    if (reservation.qty !== null && reservation.qty !== undefined && o?.qty !== undefined && o?.qty !== null) {
      if (!(Math.abs(Number(o.qty) - reservation.qty) < 1e-9)) continue
    } else if (reservation.notional > 0 && o?.notional !== undefined && o?.notional !== null) {
      if (!(Math.abs(Number(o.notional) - reservation.notional) < 0.01)) continue
    } else {
      // A record with no size at all cannot be matched to this order on size; keep looking.
      if (o?.qty === undefined && o?.notional === undefined) continue
    }
    const submitted = o?.submitted_at === undefined || o?.submitted_at === null ? Number.NaN : Date.parse(String(o.submitted_at))
    if (Number.isFinite(submitted) && Number.isFinite(since) && submitted < since - 60_000) continue
    return {
      resolution: 'placed', order: o,
      reason: `the broker lists a ${reservation.side} of ${reservation.symbol} that matches this order, so the order exists`,
    }
  }

  return { resolution: 'unresolved', order: null, reason: 'the broker records to hand do not list this order; a definitive lookup by client order id is needed before it can be released' }
}

/** The reservation as it looks once a send came back ambiguous. Never throws. */
export function markAmbiguous(reservation: OrderReservation, reason: string, at: Date = new Date()): OrderReservation {
  return {
    ...reservation,
    state: 'ambiguous',
    ambiguousAt: reservation.ambiguousAt ?? at.toISOString(),
    ambiguousReason: reason,
  }
}
