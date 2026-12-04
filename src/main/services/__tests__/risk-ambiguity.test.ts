import { describe, it, expect } from 'vitest'

/**
 * W-01 item 3 — an ambiguous broker answer must never be read as "not placed", because that is how
 * a retry doubles a position. Pure module test of the classifier and the broker-record resolver;
 * the end-to-end "an ambiguous send keeps the reservation and refuses a second send" path is proven
 * through the real BrokerService in risk-state-workstream.test.ts.
 *
 *   classifyError     — a 4xx (not 408/429) is a definite refusal; a timeout, 5xx or no answer is
 *                       ambiguous.
 *   classifyResponse  — a 2xx counts as placed ONLY when the body names THIS order; a missing,
 *                       mis-shaped or mismatched id/symbol/side/size is ambiguous.
 *   resolveFromBroker — an ambiguous reservation is resolved only against the broker's own records,
 *                       and only "not placed" after the settle window releases it.
 */

const { classifyError, classifyResponse, resolveFromBroker, markAmbiguous, classifyOrderStatus, isTerminal } =
  await import('../risk/ambiguity')

type SendRequestEcho = import('../risk/ambiguity').SendRequestEcho
type BrokerOrderRecord = import('../risk/ambiguity').BrokerOrderRecord
type OrderReservation = import('../risk/state').OrderReservation

const sent: SendRequestEcho = { symbol: 'AAPL', side: 'buy', qty: 5, notional: null, clientOrderId: 'cid-1' }

const reservation = (over: Partial<OrderReservation> = {}): OrderReservation => ({
  id: 'res-1', orderId: null, mode: 'paper', symbol: 'AAPL', side: 'buy',
  notional: 500, qty: 5, clientOrderId: 'cid-1', intentId: 'int-1',
  at: '2026-12-03T12:00:00.000Z', state: 'ambiguous',
  ambiguousAt: '2026-12-03T12:00:00.000Z', ambiguousReason: 'no answer', ...over,
})

describe('W-01 item 3 — classifyError separates a definite refusal from the unknown', () => {
  it('a 4xx the broker read and rejected is a definite refusal — nothing was created', () => {
    expect(classifyError({ status: 422, message: 'insufficient buying power' }).kind).toBe('refused')
    expect(classifyError({ status: 403, message: 'forbidden' }).kind).toBe('refused')
  })

  it('a timeout (408), a rate limit (429), a 5xx and a connection drop are all ambiguous', () => {
    expect(classifyError({ status: 408, message: 'request timeout' }).kind).toBe('ambiguous')
    expect(classifyError({ status: 429, message: 'too many requests' }).kind).toBe('ambiguous')
    expect(classifyError({ status: 503, message: 'service unavailable' }).kind).toBe('ambiguous')
    expect(classifyError(new Error('ECONNRESET')).kind).toBe('ambiguous')
  })
})

describe('W-01 item 3 — classifyResponse treats a 2xx as placed only when it names THIS order', () => {
  it('an exact echo is placed, and carries the order id', () => {
    const r = classifyResponse({ id: 'ord-1', symbol: 'AAPL', side: 'buy', qty: '5', client_order_id: 'cid-1' }, sent)
    expect(r.kind).toBe('placed')
    if (r.kind === 'placed') expect(r.orderId).toBe('ord-1')
  })

  it('a body with no order id, or a non-object body, is ambiguous', () => {
    expect(classifyResponse({ status: 'accepted' }, sent).kind).toBe('ambiguous')
    expect(classifyResponse(null, sent).kind).toBe('ambiguous')
    expect(classifyResponse('ok', sent).kind).toBe('ambiguous')
  })

  it('a client order id that is not the one sent is ambiguous — it describes a different order', () => {
    const r = classifyResponse({ id: 'ord-1', client_order_id: 'someone-else' }, sent)
    expect(r.kind).toBe('ambiguous')
  })

  it('a mismatched symbol, side or quantity is ambiguous', () => {
    expect(classifyResponse({ id: 'ord-1', symbol: 'MSFT' }, sent).kind).toBe('ambiguous')
    expect(classifyResponse({ id: 'ord-1', side: 'sell' }, sent).kind).toBe('ambiguous')
    expect(classifyResponse({ id: 'ord-1', qty: '4' }, sent).kind).toBe('ambiguous')
  })

  it('a body that echoes only the id, with nothing to contradict, is placed', () => {
    // No symbol/side/qty to check against: the id names an order and nothing disputes it.
    const r = classifyResponse({ id: 'ord-1' }, sent)
    expect(r.kind).toBe('placed')
  })
})

describe('W-01 item 3 — resolveFromBroker matches on EVIDENCE only, never on elapsed time (T-089/T-095)', () => {
  it('a matching durable client order id in the broker list means the order exists', () => {
    const orders: BrokerOrderRecord[] = [{ id: 'ord-9', client_order_id: 'cid-1', symbol: 'AAPL', side: 'buy', qty: '5' }]
    expect(resolveFromBroker(reservation(), orders).resolution).toBe('placed')
  })

  it('our own broker order id in the records is placed (exact identity)', () => {
    const orders: BrokerOrderRecord[] = [{ id: 'ord-9', symbol: 'AAPL', side: 'buy', qty: '5' }]
    expect(resolveFromBroker(reservation({ clientOrderId: null, orderId: 'ord-9' }), orders).resolution).toBe('placed')
  })

  it('a same symbol/side/quantity order that does NOT match by id is UNRESOLVED — similarity is not proof (item 2)', () => {
    const orders: BrokerOrderRecord[] = [{ id: 'someone-else', symbol: 'AAPL', side: 'buy', qty: '5', submitted_at: '2026-12-03T12:00:00.000Z' }]
    expect(resolveFromBroker(reservation({ clientOrderId: null, orderId: null }), orders).resolution).toBe('unresolved')
  })

  it('nothing found is UNRESOLVED — and stays unresolved no matter how much time has passed', () => {
    // The old code released after a 120s settle window; it must never do that again. Only a
    // definitive lookup (handled by the reconciler) may release it.
    expect(resolveFromBroker(reservation(), []).resolution).toBe('unresolved')
    expect(resolveFromBroker(reservation({ ambiguousAt: '2020-01-01T00:00:00.000Z' }), []).resolution).toBe('unresolved')
  })
})

describe('W-01 item 3 — order lifecycle classification (filled / cancelled / rejected / partial)', () => {
  it('filled is terminal; partially_filled is still working', () => {
    expect(classifyOrderStatus('filled')).toBe('filled')
    expect(isTerminal('filled')).toBe(true)
    expect(classifyOrderStatus('partially_filled')).toBe('open')
    expect(isTerminal('open')).toBe(false)
  })

  it('cancelled, canceled, rejected, expired and replaced are all dead (terminal)', () => {
    for (const s of ['canceled', 'cancelled', 'rejected', 'expired', 'replaced']) {
      expect(classifyOrderStatus(s)).toBe('dead')
      expect(isTerminal(classifyOrderStatus(s))).toBe(true)
    }
  })

  it('a working status, and an unknown or missing status, are treated as open (keep counting)', () => {
    expect(classifyOrderStatus('new')).toBe('open')
    expect(classifyOrderStatus('accepted')).toBe('open')
    expect(classifyOrderStatus('pending_new')).toBe('open')
    expect(classifyOrderStatus('')).toBe('unknown')
    expect(isTerminal('unknown')).toBe(false)
  })
})

describe('W-01 item 3 — markAmbiguous', () => {
  it('sets the ambiguous state and reason, and keeps the FIRST ambiguous time on a second mark', () => {
    const first = markAmbiguous(reservation({ state: 'held', ambiguousAt: null, ambiguousReason: null }), 'timeout', new Date('2026-12-03T12:00:00.000Z'))
    expect(first.state).toBe('ambiguous')
    expect(first.ambiguousAt).toBe('2026-12-03T12:00:00.000Z')
    expect(first.ambiguousReason).toBe('timeout')
    const second = markAmbiguous(first, 'still unknown', new Date('2026-12-03T12:05:00.000Z'))
    expect(second.ambiguousAt).toBe('2026-12-03T12:00:00.000Z') // the window is measured from the first
  })
})
