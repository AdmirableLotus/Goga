import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The fake market-data bar is dated relative to the real clock (two days ago) so it is always FRESH
// against the 6-day market-data freshness limit. The previous hardcoded date ('2026-12-01') went
// stale as the calendar advanced, so the production freshness check refused the order before the
// behaviour under test (kill switch, limits, price) was ever reached. Fixture-only: no production
// safeguard or assertion changes.
const FRESH_BAR_DAY = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10)

/**
 * Seven risk-control defects found by independent testing on `cc69ee1`, each with a test that
 * reproduces the failure there and passes once it is fixed.
 *
 *   1. an exposure figure that is missing, NaN, negative, zero or stale was not validated;
 *   2. the kill switch and the limits were read BEFORE the submission-time broker reads, and a
 *      price cached at prepare time could still decide the order;
 *   3. overlapping sells were each judged against the whole holding, so together they could
 *      exceed it — and a sell larger than the holding quietly became a short;
 *   4. position slots counted held positions (plus at most one), not every distinct committed
 *      symbol, so pending orders could push the account past the cap;
 *   5. order reservations were in memory only and were never reconciled with the broker;
 *   6. archived journal records were not searchable, and a record could exist twice across the
 *      active file and an archive;
 *   7. a reducing sell was exempt from the daily loss limit, which the user never approved.
 *
 * Everything here is mocked: a fake Alpaca over an injected `fetch`, a temp directory, no network,
 * no order sent anywhere. The base version of every API used here exists at `cc69ee1`; the new
 * helpers are reached defensively so this file still runs (and fails on assertions) there.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-risk-round2-'))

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
      private get data(): Record<string, unknown> { return stores.get(this.key) ?? {} }
      get store() { return this.data }
      get(k: string) { return this.data[k] }
      set(k: string | Record<string, unknown>, v?: unknown) {
        if (k && typeof k === 'object') { stores.set(this.key, { ...this.data, ...k }); return }
        stores.set(this.key, { ...this.data, [String(k)]: v })
      }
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

const { RiskStateStore } = await import('../risk/state')
const { buildSymbolExposure, isReducing, emptyExposure } = await import('../risk/exposure')
const { finalRiskRefusals, validateRiskInputs } = await import('../risk/orders')
const { TradingJournal } = await import('../trading/journal')
const { BrokerService } = await import('../broker/service')
const { useRiskStateFile, riskStateStore, writeState } = await import('../broker/risk')
const { SettingsService } = await import('../settings')
const { clearRecentSubmissions } = await import('../risk/recentSubmissions')
const { SignalJournalStore, JOURNAL_SIGNAL_CAP } = await import('../aitrader/platform')

const LIMITS = { maxPositionPct: 10, maxOpenPositions: 5, maxOrderNotional: 2000, dailyLossPct: 3 }

beforeEach(() => {
  for (const f of fs.readdirSync(dir)) { try { fs.rmSync(path.join(dir, f), { recursive: true, force: true }) } catch { /* fresh */ } }
  useRiskStateFile(stateFile())
  riskStateStore().read()
  clearRecentSubmissions()
})

afterEach(() => { /* keep the temp dir */ })

/** The clean input every refusal test starts from: an order that passes. */
function base(over: Record<string, unknown> = {}) {
  return {
    mode: 'paper' as const, symbol: 'AAPL', side: 'buy' as const, notional: 500,
    equity: 100_000, dayPnlPct: 0,
    positions: [] as { symbol: string; value: number }[],
    openOrderNotional: 0, pendingIntentNotional: 0,
    limits: LIMITS, positionCaps: [10], orderCaps: [2000],
    state: { halted: false, haltReason: null, liveEnabled: false, lossHaltDay: null, dayLoss: null },
    stateProblem: null as string | null,
    today: '2026-12-03',
    snapshotAsOf: new Date().toISOString(),
    ...over,
  }
}

interface World {
  equity: number
  lastEquity: number
  price: number
  /** When false, the bars endpoint answers with no bars at all. */
  bars: boolean
  positions: { symbol: string; qty: string; side: string; market_value: string; current_price: string }[]
  openOrders: Record<string, unknown>[]
  /** Runs once, the first time the positions endpoint is read after it is set. */
  hook: (() => void) | null
}

/** A fake Alpaca. Answers only; nothing leaves the process. */
function fakeAlpaca(opts: { equity?: number; price?: number } = {}) {
  const sent: Record<string, unknown>[] = []
  const world: World & { hook: (() => void) | null } = {
    equity: opts.equity ?? 100_000, lastEquity: opts.equity ?? 100_000, price: opts.price ?? 100,
    bars: true, positions: [], openOrders: [], hook: null,
  }
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } })
  const http = (async (url: string, init?: { method?: string; body?: string }) => {
    const p = new URL(url).pathname
    const method = init?.method ?? 'GET'
    if (method === 'POST' && p.endsWith('/orders')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      sent.push(body)
      return json({ id: `ord-${sent.length}`, status: 'accepted', symbol: body.symbol, side: body.side, qty: body.qty ?? null, notional: body.notional ?? null })
    }
    if (p.endsWith('/account')) return json({ status: 'ACTIVE', currency: 'USD', equity: String(world.equity), cash: String(world.equity), buying_power: String(world.equity), last_equity: String(world.lastEquity) })
    if (p.endsWith('/positions')) { const f = world.hook; world.hook = null; if (f) f(); return json(world.positions) }
    if (p.endsWith('/orders')) return json(world.openOrders)
    if (p.includes('/bars')) return json({ bars: world.bars ? [{ t: FRESH_BAR_DAY, o: world.price, h: world.price, l: world.price, c: world.price, v: 1 }] : [] })
    return json({})
  }) as unknown as typeof fetch
  return { http, sent, world }
}

const held = (symbol: string, qty: number, price: number) => ({
  symbol, qty: String(qty), side: 'long', market_value: String(qty * price), current_price: String(price),
})

// ── 1. exposure values and their timestamps are validated ────────────────────

describe('1 — an exposure figure or timestamp that cannot be trusted is refused by name', () => {
  it('a working order whose size cannot be worked out is refused, not counted as nothing', () => {
    // No notional, no qty and no price: the order's size is unknown. On cc69ee1 this becomes a
    // NaN in the running total, every comparison against it is false, and the next order passes.
    const r = finalRiskRefusals(base({ openOrders: [{ symbol: 'AAPL', side: 'buy' }] }))
    expect(r.join(' ')).toMatch(/the size of a working buy order on AAPL could not be worked out/)
  })

  it('a NaN exposure field is refused', () => {
    const r = finalRiskRefusals(base({ exposure: { ...emptyExposure('AAPL'), workingBuys: Number.NaN } }))
    expect(r.join(' ')).toMatch(/exposure figure for working buys on AAPL is not a number/)
  })

  it('a negative holding value is refused as impossible', () => {
    const r = finalRiskRefusals(base({ exposure: { ...emptyExposure('AAPL'), held: -500 } }))
    expect(r.join(' ')).toMatch(/held value.*negative/)
  })

  it('an unsent order with a NaN or zero value is refused', () => {
    const nan = finalRiskRefusals(base({
      intents: [{ id: 'i1', mode: 'paper', symbol: 'AAPL', side: 'buy', notional: Number.NaN, createdAt: '', expiresAt: '', spent: false }],
    }))
    expect(nan.join(' ')).toMatch(/unsent order i1 has no usable dollar value/)
    const zero = finalRiskRefusals(base({
      intents: [{ id: 'i2', mode: 'paper', symbol: 'AAPL', side: 'buy', notional: 0, createdAt: '', expiresAt: '', spent: false }],
    }))
    expect(zero.join(' ')).toMatch(/unsent order i2 has no usable dollar value/)
  })

  it('a reservation with a NaN value or an unreadable timestamp is refused', () => {
    const now = new Date('2026-12-03T12:00:00.000Z')
    const nan = finalRiskRefusals(base({
      now,
      reservations: [{ id: 'r1', orderId: 'o1', mode: 'paper', symbol: 'AAPL', side: 'buy', notional: Number.NaN, at: now.toISOString() }],
    }))
    expect(nan.join(' ')).toMatch(/reservation r1 has no usable dollar value/)

    const bad = finalRiskRefusals(base({
      now,
      reservations: [{ id: 'r2', orderId: 'o2', mode: 'paper', symbol: 'AAPL', side: 'buy', notional: 500, at: 'not-a-time' }],
    }))
    expect(bad.join(' ')).toMatch(/reservation r2 has a time that could not be read/)
  })

  it('a held reservation that is merely old is NOT refused — a working order may sit for hours', () => {
    // Regression guard (W-01 Finding 5 / T-089): a long-lived held reservation (a working GTC/limit
    // order) must not trip the account-snapshot staleness window and refuse every new order. Its
    // lifetime is governed by reconciliation against the broker, not by a wall clock here.
    const now = new Date('2026-12-03T12:00:00.000Z')
    const old = new Date(now.getTime() - 3_600_000).toISOString()
    const r = finalRiskRefusals(base({
      now, snapshotAsOf: now.toISOString(),
      reservations: [{ id: 'r3', orderId: 'o3', mode: 'paper', symbol: 'AAPL', side: 'buy', notional: 1, at: old }],
    }))
    expect(r.join(' ')).not.toMatch(/r3 is \d+ seconds old/)
    expect(r.join(' ')).not.toMatch(/reservation r3 .*could not be trusted/)
  })

  it('a held reservation stamped in the FUTURE is still refused — the clock moved', () => {
    const now = new Date('2026-12-03T12:00:00.000Z')
    const future = new Date(now.getTime() + 3_600_000).toISOString()
    const r = finalRiskRefusals(base({
      now, snapshotAsOf: now.toISOString(),
      reservations: [{ id: 'r4', orderId: 'o4', mode: 'paper', symbol: 'AAPL', side: 'buy', notional: 500, at: future }],
    }))
    expect(r.join(' ')).toMatch(/reservation r4 is stamped in the future/)
  })

  it('a missing account-read time is refused, because its age cannot be checked', () => {
    const r = finalRiskRefusals(base({ snapshotAsOf: undefined }))
    expect(r.join(' ')).toMatch(/no time is given for the account read/)
  })

  it('a negative pending-intent total is refused', () => {
    const r = finalRiskRefusals(base({ pendingIntentNotional: -100 }))
    expect(r.join(' ')).toMatch(/value of unsent orders is not a usable number/)
  })
})

// ── 2. kill switch, limits and price are re-read at submission ───────────────

describe('2 — the kill switch, the limits and the price are read at the last instant', () => {
  it('the kill switch flipping DURING the submission reads refuses the order', async () => {
    // The switch comes on while sendOrder is reading the account. cc69ee1 read the risk state
    // before those reads, so it never saw the halt and sent the order.
    const { http, sent, world } = fakeAlpaca()
    const svc = new BrokerService(http)
    const intent = await svc.prepareOrder({ mode: 'paper', symbol: 'AAPL', side: 'buy', qty: 1, reason: 'one share to be halted during the submission read' })
    svc.approveIntent(intent.id, true)
    // The switch comes on while the submission's own reads are still running.
    world.hook = () => { writeState({ halted: true, haltReason: 'flipped mid-read' }) }
    const r = await svc.sendOrder(intent.id)
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/kill switch is on/)
    expect(sent).toHaveLength(0)
    svc.clearKillSwitch()
  })

  it('a limit tightened DURING the submission reads is the one applied', async () => {
    // 10% of $35,000 is $3,500 and the order is $2,000, so it passes at prepare. The per-position
    // limit is tightened to 5% ($1,750) while the submission reads run. cc69ee1 read the limits
    // before those reads and sent it.
    const { http, sent, world } = fakeAlpaca({ equity: 35_000 })
    const svc = new BrokerService(http)
    const intent = await svc.prepareOrder({ mode: 'paper', symbol: 'AAPL', side: 'buy', qty: 20, reason: 'an order that only passes under the looser limit' })
    svc.approveIntent(intent.id, true)
    // The limit is tightened to 5% ($1,750) while the SUBMISSION's own reads are running.
    world.hook = () => { SettingsService.getInstance().set({ brokerMaxPositionPct: 5 } as never) }
    const r = await svc.sendOrder(intent.id)
    SettingsService.getInstance().set({ brokerMaxPositionPct: 10 } as never)
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/per-position limit/)
    expect(sent).toHaveLength(0)
  })

  it('a price that cannot be re-read at submission refuses, rather than sizing on the prepare-time price', async () => {
    // cc69ee1 fell back to `intent.estimatedPrice` when the bars read and the position both came
    // back empty, so the order went out sized on a price from minutes earlier.
    const { http, sent, world } = fakeAlpaca({ price: 100 })
    const svc = new BrokerService(http)
    const intent = await svc.prepareOrder({ mode: 'paper', symbol: 'AAPL', side: 'buy', qty: 5, reason: 'a five share order whose price vanishes before the send' })
    world.bars = false
    svc.approveIntent(intent.id, true)
    const r = await svc.sendOrder(intent.id)
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/price of AAPL could not be read at submission/)
    expect(sent).toHaveLength(0)
  })

  it('a price that moved between prepare and send decides the order at the new price', async () => {
    // $1,000 at prepare (10% of $10,000 is the cap); $1,500 after the move, so it must be refused
    // and the refusal must name the new figure.
    const { http, sent, world } = fakeAlpaca({ equity: 10_000, price: 100 })
    const svc = new BrokerService(http)
    const intent = await svc.prepareOrder({ mode: 'paper', symbol: 'AAPL', side: 'buy', qty: 10, reason: 'ten shares that become too big when the price rises' })
    world.price = 150
    svc.approveIntent(intent.id, true)
    const r = await svc.sendOrder(intent.id)
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/per-position limit/)
    expect(r.message).toMatch(/1500\.00/)
    expect(sent).toHaveLength(0)
  })
})

// ── 3. overlapping sells must not exceed the holding ─────────────────────────

describe('3 — sells already committed count against the holding, and a sell cannot open a short', () => {
  it('isReducing accounts for sells already working or unsent', () => {
    const e = { ...emptyExposure('AAPL'), held: 1000, workingSells: 600 }
    expect(isReducing(e, 'sell', 600)).toBe(false) // only $400 is still available
    expect(isReducing(e, 'sell', 400)).toBe(true)
    const pending = { ...emptyExposure('AAPL'), held: 1000, pendingSells: 900 }
    expect(isReducing(pending, 'sell', 200)).toBe(false)
  })

  it('two overlapping sells of the same holding: only one is sent', async () => {
    const { http, sent, world } = fakeAlpaca({ price: 100 })
    world.positions = [held('AAPL', 10, 100)] // $1,000 held
    const svc = new BrokerService(http)
    const clear = () => { const r = riskStateStore().read(); if (r.ok) riskStateStore().commit({ ...r.state, openIntents: [] }) }
    // Two 6-share sells: each is no larger than the 10 held, so cc69ee1 passed both and sold 12.
    const s1 = await svc.prepareOrder({ mode: 'paper', symbol: 'AAPL', side: 'sell', qty: 6, reason: 'first of two overlapping sells of the same holding' })
    clear()
    const s2 = await svc.prepareOrder({ mode: 'paper', symbol: 'AAPL', side: 'sell', qty: 6, reason: 'second of two overlapping sells of the same holding' })
    clear()
    svc.approveIntent(s1.id, true)
    svc.approveIntent(s2.id, true)
    const [r1, r2] = await Promise.all([svc.sendOrder(s1.id), svc.sendOrder(s2.id)])
    expect(sent).toHaveLength(1)
    expect([r1, r2].filter(r => r.ok)).toHaveLength(1)
    const refused = [r1, r2].find(r => !r.ok)!
    expect(refused.message).toMatch(/available to sell/)
    expect(refused.message).toMatch(/open a short/)
  })

  it('a sell larger than the holding is refused by name instead of becoming a short', () => {
    // $1,000 held, $1,100 sold. cc69ee1 judged it as growth, and $1,100 is under the $2,000 cap,
    // so the short was allowed through as an ordinary order.
    const r = finalRiskRefusals(base({ side: 'sell', notional: 1100, positions: [{ symbol: 'AAPL', value: 1000 }] }))
    expect(r.join(' ')).toMatch(/available to sell/)
    expect(r.join(' ')).toMatch(/open a short/)
  })

  it('selling exactly the whole holding is still allowed', () => {
    const r = finalRiskRefusals(base({ side: 'sell', notional: 1000, positions: [{ symbol: 'AAPL', value: 1000 }] }))
    expect(r).toEqual([])
  })
})

// ── 4. position slots count every distinct committed symbol ──────────────────

describe('4 — the position-slot limit counts held positions, working orders and reservations', () => {
  const threeHeld = [
    { symbol: 'AAPL', value: 500 }, { symbol: 'MSFT', value: 500 }, { symbol: 'NVDA', value: 500 },
  ]

  it('buy orders working on two other symbols take two slots, not one', () => {
    // 3 held + TSLA + AMZN working + a new symbol = a 6th, over the limit of 5. cc69ee1 counted
    // one extra slot for "there are open orders at all", saw 4, and let the 6th symbol through.
    const r = finalRiskRefusals(base({
      symbol: 'AMD', positions: threeHeld, openOrderNotional: 600,
      openOrders: [
        { symbol: 'TSLA', side: 'buy', notional: 300 },
        { symbol: 'AMZN', side: 'buy', notional: 300 },
      ],
    }))
    expect(r.join(' ')).toMatch(/position-slot limit/)
    expect(r.join(' ')).toMatch(/would be a new position on AMD/)
  })

  it('unsent buy orders and reservations take slots too', () => {
    const r = finalRiskRefusals(base({
      symbol: 'AMD', positions: threeHeld,
      intents: [
        { id: 'i1', mode: 'paper', symbol: 'TSLA', side: 'buy', notional: 300, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(), spent: false },
        { id: 'i2', mode: 'paper', symbol: 'AMZN', side: 'buy', notional: 300, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(), spent: false },
      ],
    }))
    expect(r.join(' ')).toMatch(/position-slot limit/)
  })

  it('a buy on a symbol already committed is not a new slot', () => {
    const r = finalRiskRefusals(base({
      symbol: 'AAPL', notional: 100, positions: threeHeld,
      openOrders: [{ symbol: 'TSLA', side: 'buy', notional: 300 }, { symbol: 'AMZN', side: 'buy', notional: 300 }],
      openOrderNotional: 600,
    }))
    expect(r.join(' ')).not.toMatch(/position-slot limit/)
  })
})

// ── 5. reservations persist and are reconciled with the broker ───────────────

describe('5 — order reservations survive a restart and are reconciled with broker records', () => {
  it('a sent order leaves a reservation in the persisted risk state', async () => {
    const { http } = fakeAlpaca()
    const svc = new BrokerService(http)
    const intent = await svc.prepareOrder({ mode: 'paper', symbol: 'AAPL', side: 'buy', qty: 1, reason: 'one share whose reservation must be persisted' })
    svc.approveIntent(intent.id, true)
    const r = await svc.sendOrder(intent.id)
    expect(r.ok).toBe(true)
    const persisted = JSON.parse(fs.readFileSync(stateFile(), 'utf8')) as { state: { reservations?: { orderId: string | null; symbol: string; notional: number }[] } }
    expect(Array.isArray(persisted.state.reservations)).toBe(true)
    expect(persisted.state.reservations).toHaveLength(1)
    expect(persisted.state.reservations![0]).toMatchObject({ orderId: 'ord-1', symbol: 'AAPL', side: 'buy' })
  })

  it('reconcile: a listed order is kept, an absent one is released ONLY via a definitive 404 lookup, an unknown open order is added', async () => {
    const mod = await import('../risk/reservations')
    const reconcile = mod.reconcileReservations
    expect(typeof reconcile).toBe('function')
    const store = new RiskStateStore({ file: stateFile() })
    const first = store.read()
    if (!first.ok) throw new Error('expected a state')
    // Three reservations from before the restart; the broker now lists only the first and a new one.
    // r2/r3 are absent from the list — which is NOT enough to release them (could be pagination);
    // they are released only because the definitive by-client-order-id lookup returns 404.
    store.commit({
      ...first.state,
      reservations: [
        { id: 'r1', orderId: 'o1', clientOrderId: 'c1', mode: 'paper', symbol: 'AAPL', side: 'buy', notional: 500, at: new Date().toISOString() },
        { id: 'r2', orderId: 'o2', clientOrderId: 'c2', mode: 'paper', symbol: 'MSFT', side: 'buy', notional: 500, at: new Date().toISOString() },
        { id: 'r3', orderId: 'o3', clientOrderId: 'c3', mode: 'paper', symbol: 'NVDA', side: 'sell', notional: 200, at: new Date().toISOString() },
      ],
    } as never)
    const lookupByClientId = async (cid: string) => (cid === 'c1' ? { id: 'o1', status: 'new' } : null) // c2/c3 -> 404
    const out = await reconcile(store, [
      { id: 'o1', client_order_id: 'c1', symbol: 'AAPL', side: 'buy', notional: '500', qty: null, limit_price: null, filled_avg_price: null, status: 'new' },
      { id: 'o9', client_order_id: 'c9', symbol: 'TSLA', side: 'buy', notional: '700', qty: null, limit_price: null, filled_avg_price: null, status: 'new' },
    ], { lookupByClientId })
    if (!out.ok) throw new Error('expected ok')
    expect(out.released.sort()).toEqual(['r2', 'r3'])
    expect(out.kept).toEqual(['r1'])
    expect(out.added).toBe(1)
    const after = store.read()
    if (!after.ok) throw new Error('expected a state after reconcile')
    expect(after.state.reservations.map(r => r.orderId).sort()).toEqual(['o1', 'o9'])
  })

  it('reconcile leaves OTHER-mode reservations untouched (a paper reconcile never releases a live one)', async () => {
    const { reconcileReservations } = await import('../risk/reservations')
    const store = new RiskStateStore({ file: stateFile() })
    const first = store.read()
    if (!first.ok) throw new Error('expected a state')
    store.commit({
      ...first.state,
      reservations: [
        { id: 'live1', orderId: 'L1', clientOrderId: 'lc1', mode: 'live', symbol: 'AAPL', side: 'buy', notional: 500, at: new Date().toISOString() },
      ],
    } as never)
    // A paper reconcile with an empty paper book and a lookup that would 404 everything.
    const out = await reconcileReservations(store, [], { mode: 'paper', lookupByClientId: async () => null })
    if (!out.ok) throw new Error('expected ok')
    expect(out.released).toHaveLength(0)
    const after = store.read()
    if (!after.ok) throw new Error('expected a state')
    expect(after.state.reservations.map(r => r.id)).toEqual(['live1']) // the live reservation survives
  })

  it('reconcile is status-aware: a FILLED order releases its reservation (now a position), not kept', async () => {
    const mod = await import('../risk/reservations')
    const store = new RiskStateStore({ file: stateFile() })
    const first = store.read()
    if (!first.ok) throw new Error('expected a state')
    store.commit({
      ...first.state,
      reservations: [
        { id: 'r1', orderId: 'o1', mode: 'paper', symbol: 'AAPL', side: 'buy', notional: 500, at: new Date().toISOString() },
        { id: 'r2', orderId: 'o2', mode: 'paper', symbol: 'MSFT', side: 'buy', notional: 500, at: new Date().toISOString() },
      ],
    } as never)
    // The broker's FULL set: o1 filled, o2 cancelled. Both are terminal, so both reservations are
    // released rather than retained as live 'held' commitments (Finding 1 / T-095).
    const out = await mod.reconcileReservations(store, [
      { id: 'o1', symbol: 'AAPL', side: 'buy', notional: '500', qty: null, limit_price: null, filled_avg_price: '100', status: 'filled' },
      { id: 'o2', symbol: 'MSFT', side: 'buy', notional: '500', qty: null, limit_price: null, filled_avg_price: null, status: 'canceled' },
    ])
    if (!out.ok) throw new Error('expected ok')
    expect(out.released.sort()).toEqual(['r1', 'r2'])
    expect(out.added).toBe(0) // a filled/cancelled order is NOT adopted as a new reservation
    const after = store.read()
    if (!after.ok) throw new Error('expected a state')
    expect(after.state.reservations).toHaveLength(0)
  })

  it('after a restart the reconciled reservations are what the gate counts', () => {
    // A reservation left over for AAPL must still count after the process restarts.
    const r = finalRiskRefusals(base({
      notional: 600, positions: [{ symbol: 'AAPL', value: 1000 }], positionCaps: [1],
      reservations: [{ id: 'r1', orderId: 'o1', mode: 'paper', symbol: 'AAPL', side: 'buy', notional: 500, at: new Date().toISOString() }],
    }))
    expect(r.join(' ')).toMatch(/per-position limit/)
    expect(r.join(' ')).toMatch(/reserved \$500\.00/)
  })
})

// ── 6. archived journal records are searchable, and never duplicated ─────────

describe('6 — archived journal records are findable, and are never duplicated', () => {
  const entry = (i: number) => ({
    time: `2026-12-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`, symbol: 'AAPL', side: 'buy',
    qty: 1, price: 100, reason: `trade ${i}`, status: 'filled',
  })
  const key = (e: { time: string; reason: string }) => `${e.time}|${e.reason}`

  it('a record archived by retention is still findable', () => {
    const file = path.join(dir, 'search-journal.json')
    const j = new TradingJournal(file)
    for (let i = 0; i < 1002; i++) j.append(entry(i))
    const all = j.all
    expect(typeof all).toBe('function')
    const merged = all.call(j)
    expect(merged.ok).toBe(true)
    const reasons = (merged.entries as { reason: string }[]).map(e => e.reason)
    expect(reasons).toContain('trade 0')       // the oldest record, now in an archive
    expect(reasons).toContain('trade 1')
    const find = j.search
    expect(typeof find).toBe('function')
    expect(find.call(j, 'trade 0').map(e => e.reason)).toEqual(['trade 0'])
  })

  it('running retention twice does not duplicate a record, and the restored set is unchanged', () => {
    const file = path.join(dir, 'twice-journal.json')
    const j = new TradingJournal(file)
    for (let i = 0; i < 1002; i++) j.append(entry(i))
    const j2 = new TradingJournal(file)
    for (let i = 1002; i < 1010; i++) j2.append(entry(i)) // a second pass, over the archive boundary
    const merged = (new TradingJournal(file) as unknown as { all: () => { ok: true; entries: { time: string; reason: string }[] } }).all()
    const keys = merged.entries.map(key)
    expect(new Set(keys).size).toBe(keys.length) // no record twice
    expect(keys.length).toBe(1010)               // and none lost
  })

  it('a restart reads the same distinct set, with nothing duplicated', () => {
    const file = path.join(dir, 'restart-journal.json')
    for (let i = 0; i < 1002; i++) new TradingJournal(file).append(entry(i))
    const first = (new TradingJournal(file) as unknown as { all: () => { ok: true; entries: unknown[] } }).all()
    const second = (new TradingJournal(file) as unknown as { all: () => { ok: true; entries: unknown[] } }).all()
    expect(second.entries.length).toBe(first.entries.length)
    expect(first.entries.length).toBe(1002)
  })

  it('the total distinct count is the same before and after archiving', () => {
    const file = path.join(dir, 'count-journal.json')
    const j = new TradingJournal(file)
    for (let i = 0; i < 999; i++) j.append(entry(i))
    const before = (j as unknown as { all: () => { ok: true; entries: unknown[] } }).all().entries.length
    j.append(entry(999)); j.append(entry(1000)); j.append(entry(1001)) // 1002 → the cap moves 500 out
    const after = (j as unknown as { all: () => { ok: true; entries: unknown[] } }).all().entries.length
    expect(before).toBe(999)
    expect(after).toBe(1002)
    expect(new TradingJournal(file).archives().length).toBeGreaterThan(0)
  })

  it('the AI-Trader journal finds an archived record and lists no duplicate', () => {
    const file = path.join(dir, 'ai-arch.json')
    const store = new SignalJournalStore(file)
    const mk = (i: number) => ({
      id: `ai-trader-${i}`, platform: 'ai-trader', origin: 'platform', platformSignalId: String(i),
      agentName: 'A', agentId: null, symbol: 'ETH', side: 'long', claim: `Long ETH ${i}`,
      publishedAt: '2026-12-01T00:00:00.000Z', readAt: '2026-12-01T00:00:00.000Z',
      sourceUrl: '', entryPrice: 3000, outcome: null,
    })
    const cap = JOURNAL_SIGNAL_CAP
    for (let i = 0; i < cap + 3; i++) store.put(mk(i) as never)
    const reopened = new SignalJournalStore(file)
    const ids = (reopened as unknown as { entries: () => { original: { id: string } }[] }).entries().map(e => e.original.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toHaveLength(cap + 3)
    expect(reopened.entry('ai-trader-0')).not.toBeNull() // archived, and still findable
  })
})

// ── 7. no new exit exemptions: the daily loss limit still applies to an exit ─

describe('7 — a reducing sell is exempt from the growth caps only', () => {
  it('a reducing sell is still exempt from the per-order and per-position caps (what was approved)', () => {
    const r = finalRiskRefusals(base({ side: 'sell', notional: 900, positions: [{ symbol: 'AAPL', value: 1900 }] }))
    expect(r.join(' ')).not.toMatch(/per-position limit/)
    expect(r.join(' ')).not.toMatch(/per-order limit/)
  })

  it('a reducing sell is NOT exempt from the daily loss limit, and says so', () => {
    // cc69ee1 allowed this exit through: an exemption the user never approved.
    const r = finalRiskRefusals(base({ dayPnlPct: -5, side: 'sell', notional: 500, positions: [{ symbol: 'AAPL', value: 1900 }] }))
    expect(r.join(' ')).toMatch(/daily loss limit/)
    expect(r.join(' ')).toMatch(/closing order is not exempt/)
  })

  it('a reducing sell is still stopped by the kill switch', () => {
    const r = finalRiskRefusals(base({
      side: 'sell', notional: 500, positions: [{ symbol: 'AAPL', value: 1900 }],
      state: { halted: true, haltReason: 'user pressed it', liveEnabled: false, lossHaltDay: null, dayLoss: null },
    }))
    expect(r.join(' ')).toMatch(/kill switch is on/)
  })

  it('the approved limits are unchanged: $2,000 per order, both position caps still merge downward', async () => {
    const { mergeLimits } = await import('../risk/limits')
    const l = mergeLimits({ brokerMaxOrderNotional: 50_000, brokerMaxPositionPct: 40, tradingMaxPositionPct: 25, brokerMaxOpenPositions: 50 })
    expect(l.maxOrderNotional).toBe(2000)
    expect(l.maxPositionPct).toBe(25)
    expect(l.maxOpenPositions).toBe(5)
  })
})

// ── the existing contract still holds ───────────────────────────────────────

describe('the gate still passes a clean order and still refuses the old defects', () => {
  it('a clean order passes', () => {
    expect(finalRiskRefusals(base())).toEqual([])
    expect(validateRiskInputs(base())).toEqual([])
  })

  it('the kill switch, a NaN equity and a stale snapshot are still refused', () => {
    expect(finalRiskRefusals(base({ state: { halted: true, haltReason: 'x', liveEnabled: false, lossHaltDay: null, dayLoss: null } })).join(' ')).toMatch(/kill switch/)
    expect(finalRiskRefusals(base({ equity: Number.NaN })).join(' ')).toMatch(/equity is not a number/)
    const old = new Date(Date.now() - 120_000).toISOString()
    expect(finalRiskRefusals(base({ snapshotAsOf: old })).join(' ')).toMatch(/too old to judge/)
  })
})
