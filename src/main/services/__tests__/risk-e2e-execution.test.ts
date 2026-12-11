import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * W-01 end-to-end execution tests (item 6, and the requirement that these COUNT actual attempted
 * broker requests rather than asserting on helper functions or source strings).
 *
 * Each test drives a real execution path — the broker door, the automatic-trading practice desk,
 * or the venue loop — against a fake Alpaca that records every request, and asserts on the number
 * of POST /orders and DELETE /positions calls actually made. The shared reconcile gate is proven
 * as a prerequisite on all three paths, plus the startup race, a failed reconcile, restart
 * recovery, and the kill switch on a position close.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-e2e-'))

vi.mock('electron', () => ({
  app: {
    getPath: () => dir, getAppPath: () => dir, getVersion: () => '0.0.0-test', isPackaged: false,
    commandLine: { getSwitchValue: () => '', appendSwitch: () => {} }, whenReady: () => new Promise(() => {}), on: () => {},
    requestSingleInstanceLock: () => true, quit: () => {}, setAppUserModelId: () => {}, disableHardwareAcceleration: () => {}, setAsDefaultProtocolClient: () => true,
  },
  ipcMain: { handle: () => {}, on: () => {} },
  BrowserWindow: class { static getAllWindows() { return [] } },
  shell: { openExternal: async () => {} },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}))

vi.mock('electron-store', () => {
  const stores = new Map<string, Record<string, unknown>>()
  return {
    default: class {
      private key: string
      constructor(opts: { name: string }) { this.key = opts.name }
      private get data() { return stores.get(this.key) ?? {} }
      get(k: string) { return this.data[k] }
      set(k: string, v: unknown) { stores.set(this.key, { ...this.data, [k]: v }) }
    },
  }
})

vi.mock('../broker/credentials', () => ({
  keysFor: () => ({ keyId: 'PKTESTKEY1234567890', secret: 'test-secret-value-1234567890' }),
  paperKeys: () => ({ keyId: 'PKTESTKEY1234567890', secret: 'test-secret-value-1234567890' }),
  liveKeys: () => null,
  credentialStatus: () => ({ paper: true, live: false, encryptionAvailable: false, liveEnabled: false, halted: false, haltReason: null }),
}))

const stateFile = () => path.join(dir, 'broker-risk-state.json')

const { BrokerService } = await import('../broker/service')
const { PaperTrading } = await import('../trading/paperTrading')
const { useRiskStateFile, riskStateStore } = await import('../broker/risk')
const { resetReconcileGate } = await import('../risk/reconcileGate')
const { newReservation } = await import('../risk/reservations')
const venue = await import('../venues/alpaca')
const { approvalGate } = await import('../venues/guard')

interface World {
  equity: number
  positions: { symbol: string; qty: string; side: string; market_value: string; current_price: string }[]
  /** The order the broker will return from a by_client_order_id lookup, or null for a 404. */
  byClientId: Record<string, Record<string, unknown> | null>
  /** When true, status=all order reads fail (isolates the reconcile from the account re-read). */
  failAllRead: boolean
}

function fakeAlpaca(over: Partial<World> = {}) {
  const requests: { method: string; path: string; query: string; body?: unknown }[] = []
  const world: World = { equity: 100_000, positions: [], byClientId: {}, failAllRead: false, ...over }
  const http = (async (url: string, init?: { method?: string; body?: string }) => {
    const u = new URL(url)
    const p = u.pathname
    const method = init?.method ?? 'GET'
    requests.push({ method, path: p, query: u.search, body: init?.body ? JSON.parse(String(init.body)) : undefined })
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } })
    if (method === 'POST' && p.endsWith('/orders')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return json({ id: `ord-${requests.filter(r => r.method === 'POST').length}`, status: 'accepted', symbol: body.symbol, side: body.side, qty: body.qty ?? null, notional: body.notional ?? null, client_order_id: body.client_order_id })
    }
    if (method === 'DELETE' && p.includes('/positions/')) return json({ id: 'close-1', status: 'accepted' })
    if (p.includes('/orders:by_client_order_id')) {
      const cid = u.searchParams.get('client_order_id') ?? ''
      const found = world.byClientId[cid]
      return found ? json(found) : json({ message: 'order not found' }, 404)
    }
    if (p.endsWith('/orders')) {
      if (u.searchParams.get('status') === 'all' && world.failAllRead) return json({ message: 'server error' }, 500)
      return json([])
    }
    if (p.endsWith('/account')) return json({ status: 'ACTIVE', currency: 'USD', equity: String(world.equity), cash: String(world.equity), buying_power: String(world.equity), last_equity: String(world.equity) })
    if (p.endsWith('/positions')) return json(world.positions)
    if (p.includes('/bars')) return json({ bars: [{ t: new Date(Date.now() - 60_000).toISOString(), o: 100, h: 100, l: 100, c: 100, v: 1000 }] })
    return json({})
  }) as unknown as typeof fetch
  const posts = () => requests.filter(r => r.method === 'POST' && r.path.endsWith('/orders')).length
  const deletes = () => requests.filter(r => r.method === 'DELETE' && r.path.includes('/positions/')).length
  const lookups = () => requests.filter(r => r.path.includes('/orders:by_client_order_id')).length
  return { http, world, requests, posts, deletes, lookups }
}

beforeEach(() => {
  for (const f of [stateFile(), `${stateFile()}.seen`]) { try { fs.rmSync(f, { force: true }) } catch { /* fresh */ } }
  useRiskStateFile(stateFile())
  riskStateStore().read() // bootstrap a clean, not-halted state
  resetReconcileGate()
  venue.__setVenueHttpForTests(undefined)
})

afterEach(() => { venue.__setVenueHttpForTests(undefined); try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ } })

describe('item 6 — the broker path requires a successful reconcile before any POST', () => {
  it('a reconcile that fails to read the broker BLOCKS the send: zero POST /orders', async () => {
    const { http, world, posts } = fakeAlpaca({ failAllRead: true })
    const svc = new BrokerService(http)
    const intent = await svc.prepareOrder({ mode: 'paper', symbol: 'AAPL', side: 'buy', qty: 1, reason: 'a one share order that must be blocked by a failed reconcile' })
    svc.approveIntent(intent.id, true)
    world.failAllRead = true
    const r = await svc.sendOrder(intent.id)
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/blocked until reconciliation|could not be read/i)
    expect(posts()).toBe(0)
  })

  it('a clean order reconciles then sends exactly once', async () => {
    const { http, posts } = fakeAlpaca()
    const svc = new BrokerService(http)
    const intent = await svc.prepareOrder({ mode: 'paper', symbol: 'AAPL', side: 'buy', qty: 1, reason: 'a clean one share order after a good reconcile' })
    svc.approveIntent(intent.id, true)
    const r = await svc.sendOrder(intent.id)
    expect(r.ok).toBe(true)
    expect(posts()).toBe(1)
  })
})

describe('item 6 — the automatic-trading practice desk requires the same reconcile', () => {
  function desk(http: typeof fetch) {
    return new PaperTrading({
      keys: () => ({ keyId: 'PKTEST', secret: 's' }),
      data: { quote: async () => ({ symbol: 'AAPL', market: 'stock', price: 100, time: 'now', source: 'test' }) } as never,
      limits: () => ({ maxPositionPct: 100, requireStop: false, dailyLossPct: 3 }),
      journalFile: path.join(dir, 'j.json'), fxFile: path.join(dir, 'fx.json'),
      http,
    })
  }

  it('a failed reconcile blocks the paper order: zero POST /orders', async () => {
    const { http, world, posts } = fakeAlpaca({ failAllRead: true })
    world.failAllRead = true
    await expect(desk(http).order({ symbol: 'AAPL', side: 'buy', qty: 1, reason: 'a paper order blocked by a failed reconcile' }))
      .rejects.toThrow(/blocked until reconciliation|could not be read/i)
    expect(posts()).toBe(0)
  })

  it('a clean paper order reconciles then sends exactly once', async () => {
    const { http, posts } = fakeAlpaca()
    const msg = await desk(http).order({ symbol: 'AAPL', side: 'buy', qty: 1, reason: 'a clean paper order after a good reconcile' })
    expect(msg).toMatch(/order placed/i)
    expect(posts()).toBe(1)
  })
})

describe('item 6 — the venue path requires the same reconcile', () => {
  // A held AAPL position so the venue can price the share order and the flow reaches the gate.
  const heldAapl = () => [{ symbol: 'AAPL', qty: '1', side: 'long', market_value: '100', current_price: '100' }]

  async function prepareApproved(http: typeof fetch) {
    venue.__setVenueHttpForTests(http)
    const ticket = await venue.prepareAlpacaOrder({ symbol: 'AAPL', side: 'buy', qty: 1, orderType: 'market', stopPrice: 95, reason: 'a one share venue order for the reconcile gate' } as never)
    approvalGate.decide(ticket.id, true)
    return ticket
  }

  it('a failed reconcile blocks the venue send: zero POST /orders', async () => {
    const { http, world, posts } = fakeAlpaca({ positions: heldAapl() })
    const ticket = await prepareApproved(http)
    world.failAllRead = true
    const r = await venue.sendAlpacaOrder(ticket.id)
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/blocked until reconciliation|could not be read/i)
    expect(posts()).toBe(0)
  })

  it('a clean venue order reconciles then sends exactly once', async () => {
    const { http, posts } = fakeAlpaca({ positions: heldAapl() })
    const ticket = await prepareApproved(http)
    const r = await venue.sendAlpacaOrder(ticket.id)
    expect(r.ok).toBe(true)
    expect(posts()).toBe(1)
  })
})

describe('item 6 — the shared gate dedupes a startup race', () => {
  it('two concurrent ensureReconciled calls run the reconcile only once', async () => {
    const { ensureReconciled } = await import('../risk/reconcileGate')
    resetReconcileGate('paper')
    let runs = 0
    const run = async () => { runs++; await new Promise(r => setTimeout(r, 5)); return { ok: true, message: 'ok' } }
    const [a, b] = await Promise.all([ensureReconciled('paper', run), ensureReconciled('paper', run)])
    expect(a.ok && b.ok).toBe(true)
    expect(runs).toBe(1)
  })
})

describe('restart recovery — a persisted ambiguous reservation is resolved by a definitive lookup', () => {
  it('a 404 from the by-client-order-id lookup releases it; the lookup request is actually made', async () => {
    // Seed an ambiguous reservation, as a crash between send and acknowledgement would leave.
    const store = riskStateStore()
    const read = store.read()
    if (!read.ok) throw new Error('expected a state')
    const res = { ...newReservation({ mode: 'paper', symbol: 'AAPL', side: 'buy', notional: 100, qty: 1, clientOrderId: 'cid-lost' }), state: 'ambiguous' as const, ambiguousAt: '2026-12-01T00:00:00.000Z', ambiguousReason: 'crash' }
    store.commit({ ...read.state, reservations: [res] })

    const { http, lookups } = fakeAlpaca() // byClientId has no 'cid-lost' → 404
    const svc = new BrokerService(http)
    const out = await svc.reconcileOrderReservations('paper')
    expect(out.ok).toBe(true)
    expect(lookups()).toBeGreaterThanOrEqual(1) // a real definitive lookup happened
    const after = store.read()
    if (after.ok) expect(after.state.reservations).toHaveLength(0) // released on the definitive 404
  })

  it('a lookup that finds the order still working KEEPS the reservation', async () => {
    const store = riskStateStore()
    const read = store.read()
    if (!read.ok) throw new Error('expected a state')
    const res = { ...newReservation({ mode: 'paper', symbol: 'AAPL', side: 'buy', notional: 100, qty: 1, clientOrderId: 'cid-live' }), state: 'ambiguous' as const, ambiguousAt: '2026-12-01T00:00:00.000Z', ambiguousReason: 'crash' }
    store.commit({ ...read.state, reservations: [res] })
    const { http } = fakeAlpaca({ byClientId: { 'cid-live': { id: 'ord-live', status: 'new', client_order_id: 'cid-live' } } })
    await new BrokerService(http).reconcileOrderReservations('paper')
    const after = store.read()
    if (!after.ok) throw new Error('expected a state')
    expect(after.state.reservations).toHaveLength(1)
    expect(after.state.reservations[0].state).toBe('held')
    expect(after.state.reservations[0].orderId).toBe('ord-live')
  })
})

describe('kill switch — closing a position does not bypass it', () => {
  it('a halted account refuses a position close: zero DELETE /positions', async () => {
    const { http, deletes } = fakeAlpaca({ positions: [{ symbol: 'AAPL', qty: '5', side: 'long', market_value: '500', current_price: '100' }] })
    const svc = new BrokerService(http)
    svc.killSwitch('paper', 'halted for the close test')
    const deskTrading = new PaperTrading({
      keys: () => ({ keyId: 'PKTEST', secret: 's' }),
      data: { quote: async () => ({ symbol: 'AAPL', market: 'stock', price: 100, time: 'now', source: 'test' }) } as never,
      limits: () => ({ maxPositionPct: 100, requireStop: false, dailyLossPct: 3 }),
      journalFile: path.join(dir, 'j2.json'), fxFile: path.join(dir, 'fx2.json'),
      http,
    })
    await expect(deskTrading.closePosition('AAPL', 'try to close while halted')).rejects.toThrow(/kill switch is on/i)
    expect(deletes()).toBe(0)
    svc.clearKillSwitch()
  })
})
