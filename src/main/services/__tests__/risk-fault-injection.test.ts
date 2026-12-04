import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

/**
 * W-01 fault injection for the reconciler (T-094, T-089, T-095).
 *
 * These exercise the real `reconcileReservations` under injected faults — a write that fails, a
 * broker that cannot be reached, a definitive 404 — with a real on-disk state store and no broker
 * contact. The point is that EVERY fault resolves in the safe direction:
 *
 *   T-094  a reconcile whose write fails returns ok:false (it is never applied-in-memory-and-called
 *          success); an unreadable state is ok:false too. The caller blocks submissions on either.
 *   T-089  elapsed time NEVER releases an ambiguous reservation.
 *   T-095  release happens only on definitive broker evidence, across filled / cancelled / partial;
 *          a broker that cannot be reached leaves the reservation ambiguous (counted, un-resendable).
 */

const { RiskStateStore } = await import('../risk/state')
const { reconcileReservations, newReservation } = await import('../risk/reservations')

type OrderReservation = import('../risk/state').OrderReservation
type RiskStateStore = InstanceType<typeof RiskStateStore>

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-fault-'))
const stateFile = () => path.join(dir, 'risk.json')

let store: RiskStateStore

const ambiguous = (over: Partial<OrderReservation> = {}): OrderReservation => ({
  ...newReservation({ mode: 'paper', symbol: 'AAPL', side: 'buy', notional: 500, qty: 5, clientOrderId: 'cid-1', intentId: 'int-1' }),
  state: 'ambiguous', ambiguousAt: '2026-12-03T12:00:00.000Z', ambiguousReason: 'no answer', ...over,
})

function seed(reservations: OrderReservation[]) {
  const first = store.read()
  if (!first.ok) throw new Error('expected a fresh state')
  store.commit({ ...first.state, reservations })
}

beforeEach(() => {
  try { fs.rmSync(stateFile(), { force: true }) } catch { /* fresh */ }
  try { fs.rmSync(`${stateFile()}.seen`, { force: true }) } catch { /* fresh */ }
  store = new RiskStateStore({ file: stateFile() })
})

afterEach(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ } })

describe('T-094 — reconciliation persistence fails closed', () => {
  it('a commit that THROWS makes reconcile return ok:false (never applied-in-memory as success)', async () => {
    const read = store.read()
    if (!read.ok) throw new Error('expected a state')
    const failing = {
      read: () => read,
      commit: () => { throw new Error('ENOSPC: no space left on device') },
    } as unknown as RiskStateStore
    const out = await reconcileReservations(failing, [])
    expect(out.ok).toBe(false)
    if (!out.ok) expect(out.problem).toMatch(/could not be written/i)
  })

  it('an unreadable state is ok:false, not a silent clear of the reservation book', async () => {
    const failing = {
      read: () => ({ ok: false as const, code: 'corrupt' as const, problem: 'the file is corrupt' }),
      commit: () => { throw new Error('should never be reached') },
    } as unknown as RiskStateStore
    const out = await reconcileReservations(failing, [])
    expect(out.ok).toBe(false)
  })
})

describe('T-089 / T-095 — an ambiguous reservation is released only on definitive evidence', () => {
  it('elapsed time alone NEVER releases it — no broker records, a long-past ambiguousAt, no lookup', async () => {
    seed([ambiguous({ ambiguousAt: '2020-01-01T00:00:00.000Z', at: '2020-01-01T00:00:00.000Z' })])
    const out = await reconcileReservations(store, [], { now: new Date('2026-12-03T12:00:00.000Z') })
    if (!out.ok) throw new Error('expected ok')
    expect(out.resolvedNotPlaced).toHaveLength(0)
    expect(out.stillAmbiguous).toHaveLength(1)
    const after = store.read()
    if (after.ok) expect(after.state.reservations[0].state).toBe('ambiguous')
  })

  it('a definitive 404 from the client-order-id lookup releases it as not-placed', async () => {
    seed([ambiguous()])
    const out = await reconcileReservations(store, [], { lookupByClientId: async () => null })
    if (!out.ok) throw new Error('expected ok')
    expect(out.resolvedNotPlaced).toHaveLength(1)
    expect(out.released).toHaveLength(1)
    const after = store.read()
    if (after.ok) expect(after.state.reservations).toHaveLength(0)
  })

  it('a lookup that FINDS the order FILLED releases it (now a position), not kept as a commitment', async () => {
    seed([ambiguous()])
    const out = await reconcileReservations(store, [], { lookupByClientId: async () => ({ id: 'o1', status: 'filled' }) })
    if (!out.ok) throw new Error('expected ok')
    expect(out.resolvedPlaced).toHaveLength(1)
    const after = store.read()
    if (after.ok) expect(after.state.reservations).toHaveLength(0)
  })

  it('a lookup that finds the order still WORKING keeps it, as a held reservation with the broker id', async () => {
    seed([ambiguous()])
    const out = await reconcileReservations(store, [], { lookupByClientId: async () => ({ id: 'o1', status: 'new' }) })
    if (!out.ok) throw new Error('expected ok')
    const after = store.read()
    if (!after.ok) throw new Error('expected a state')
    expect(after.state.reservations).toHaveLength(1)
    expect(after.state.reservations[0].state).toBe('held')
    expect(after.state.reservations[0].orderId).toBe('o1')
  })

  it('a broker that cannot be reached (lookup THROWS) leaves it ambiguous — fail closed, never released', async () => {
    seed([ambiguous()])
    const out = await reconcileReservations(store, [], { lookupByClientId: async () => { throw new Error('network down') } })
    if (!out.ok) throw new Error('expected ok')
    expect(out.resolvedNotPlaced).toHaveLength(0)
    expect(out.stillAmbiguous).toHaveLength(1)
    const after = store.read()
    if (after.ok) expect(after.state.reservations[0].state).toBe('ambiguous')
  })

  it('a partially_filled order in the records is still WORKING: the reservation is kept, not released', async () => {
    seed([ambiguous()])
    const orders = [{ id: 'o1', client_order_id: 'cid-1', symbol: 'AAPL', side: 'buy', qty: '5', status: 'partially_filled' }]
    const out = await reconcileReservations(store, orders, {})
    if (!out.ok) throw new Error('expected ok')
    const after = store.read()
    if (!after.ok) throw new Error('expected a state')
    expect(after.state.reservations).toHaveLength(1)
    expect(after.state.reservations[0].state).toBe('held')
  })
})
