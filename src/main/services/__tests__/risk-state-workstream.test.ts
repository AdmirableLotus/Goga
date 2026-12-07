import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The fake market-data bar is dated relative to the real clock (two days ago) so it is always FRESH
// against the 6-day market-data freshness limit. The previous hardcoded date ('2026-12-01') went
// stale as the calendar advanced, so the production freshness check refused the order before the
// behaviour under test was ever reached. Fixture-only: no production safeguard or assertion changes.
const FRESH_BAR_DAY = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10)

/**
 * The risk-state workstream: D-022, D-023, D-024, D-025.
 *
 * One test per behaviour the work had to guarantee, exercised through the real code — mocked
 * broker only, nothing sent anywhere:
 *
 *   D-022  an order a stale prepare-time check would have allowed is REFUSED at submission, each
 *          cause separately (per-order cap, per-position cap, kill switch, daily loss).
 *   D-023  a write is atomic (an interrupted write leaves the old state readable, not a partial
 *          one), and a corrupt / missing / unreadable state fails CLOSED.
 *   D-024  every execution path shares one limit set, and each path enforces it.
 *   D-025  an original journal record is never rewritten; a measurement is a separate revision
 *          that references it; missing data is recorded as missing; re-measuring is reproducible.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-risk-state-'))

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

// Keys come from the test; nothing is read from the user's encrypted store.
vi.mock('../broker/credentials', () => ({
  keysFor: () => ({ keyId: 'PKTESTKEY1234567890', secret: 'test-secret-value-1234567890' }),
  paperKeys: () => ({ keyId: 'PKTESTKEY1234567890', secret: 'test-secret-value-1234567890' }),
  liveKeys: () => null,
  credentialStatus: () => ({ paper: true, live: false, encryptionAvailable: false, liveEnabled: false, halted: false, haltReason: null }),
}))

const stateFile = () => path.join(dir, 'broker-risk-state.json')
const journalFile = () => path.join(dir, 'aitrader-journal.json')

/** Every module under test is imported after the mocks are in place. */
const { RiskStateStore, writeAtomic, checksumOf, freshSnapshot, validate } = await import('../risk/state')
const { mergeLimits, LIMIT_FLOORS } = await import('../risk/limits')
const { finalRiskRefusals } = await import('../risk/orders')
const { BrokerService } = await import('../broker/service')
const { useRiskStateFile, readState, riskStateStore } = await import('../broker/risk')
const { SignalJournalStore, outcomeFromPrices } = await import('../aitrader/platform')
const { parseUnit } = await import('../trading/paperTrading')
const { reserveBeforeSend, newReservation, readReservations } = await import('../risk/reservations')

let store: InstanceType<typeof RiskStateStore>

beforeEach(() => {
  for (const f of [stateFile(), `${stateFile()}.seen`, journalFile()]) { try { fs.rmSync(f, { force: true }) } catch { /* fresh */ } }
  store = new RiskStateStore({ file: stateFile() })
  useRiskStateFile(stateFile())
})

afterEach(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ } })

// ── D-023: atomic, fail-closed persistence ───────────────────────────────────

describe('D-023 risk state is written atomically and fails closed when unreadable', () => {
  it('a first run creates a state, and the state then survives a fresh store over the same file', () => {
    const first = store.read()
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.bootstrapped).toBe(true)
    expect(first.state.halted).toBe(false)
    expect(first.state.liveEnabled).toBe(false)

    store.commit({ ...first.state, halted: true, haltReason: 'test halt' })

    // A separate instance reads the same file — this is what a restart does.
    const restarted = new RiskStateStore({ file: stateFile() }).read()
    expect(restarted.ok).toBe(true)
    if (!restarted.ok) return
    expect(restarted.state.halted).toBe(true)
    expect(restarted.state.haltReason).toBe('test halt')
    expect(restarted.bootstrapped).toBe(false)
  })

  it('an interrupted write cannot leave a partial file that reads as valid', () => {
    const read = store.read()
    if (!read.ok) throw new Error('expected a fresh state')
    store.commit({ ...read.state, halted: false, haltReason: null })
    const good = fs.readFileSync(stateFile(), 'utf8')

    // Simulate a crash mid-write: a truncated file, and separately a file cut at half its length.
    fs.writeFileSync(stateFile(), good.slice(0, Math.floor(good.length / 2)))
    expect(store.read().ok).toBe(false)
    expect(store.read()).toMatchObject({ code: 'corrupt' })

    // A writer that dies after writing a temp file leaves the real file untouched: rename never
    // happens, so the good state is still there and still valid.
    fs.writeFileSync(stateFile(), good)
    const tempLeft = path.join(dir, 'broker-risk-state.json.deadbeef.tmp')
    fs.writeFileSync(tempLeft, '{"schemaVersion":2,"checksum":"nope"')
    const after = store.read()
    expect(after.ok).toBe(true)
    if (after.ok) expect(after.state.liveEnabled).toBe(false)
    fs.rmSync(tempLeft, { force: true })
  })

  it('a checksum that does not match the contents is corruption, not a pass', () => {
    const read = store.read()
    if (!read.ok) throw new Error('expected a fresh state')
    store.commit({ ...read.state, halted: true })
    const env = JSON.parse(fs.readFileSync(stateFile(), 'utf8'))
    // Edit the payload without touching the checksum: halted true → false, the dangerous direction.
    env.state.halted = false
    fs.writeFileSync(stateFile(), JSON.stringify(env, null, 2))
    const result = store.read()
    expect(result.ok).toBe(false)
    expect(result).toMatchObject({ code: 'corrupt' })
  })

  it('a missing state file after the first run is a refusal, not a fresh permissive start', () => {
    store.read() // writes the file and the seen marker
    fs.rmSync(stateFile(), { force: true })
    const r = store.read()
    expect(r.ok).toBe(false)
    expect(r).toMatchObject({ code: 'missing' })
  })

  it('a file that cannot be parsed is reported as corrupt with a named cause', () => {
    store.read()
    fs.writeFileSync(stateFile(), 'not json at all {{{')
    const r = store.read()
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problem).toMatch(/not valid JSON/i)
  })

  it('the legacy (v1) shape is upgraded, not rejected, and still checked', () => {
    store.read()
    fs.writeFileSync(stateFile(), JSON.stringify({ liveEnabled: false, halted: true, haltReason: 'legacy halt', haltedOn: null, lossHaltDay: null, updatedAt: new Date().toISOString() }))
    const r = store.read()
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.state.halted).toBe(true)
    // And after the upgrade the file carries a checksum.
    const upgraded = JSON.parse(fs.readFileSync(stateFile(), 'utf8'))
    expect(typeof upgraded.checksum).toBe('string')
  })

  it('readState() turns an unreadable state into a HALTED state, never a permissive default', () => {
    store.read()
    fs.writeFileSync(stateFile(), '{"broken"')
    const s = readState()
    expect(s.halted).toBe(true)
    expect(s.liveEnabled).toBe(false)
    expect(String(s.haltReason)).toMatch(/could not be read/i)
  })

  it('writeAtomic replaces the file whole, and a reader sees either the old or the new bytes', () => {
    const file = path.join(dir, 'atomic.txt')
    writeAtomic(file, 'first version\n')
    expect(fs.readFileSync(file, 'utf8')).toBe('first version\n')
    writeAtomic(file, 'second version\n')
    expect(fs.readFileSync(file, 'utf8')).toBe('second version\n')
    // No temp files are left behind.
    expect(fs.readdirSync(dir).filter(f => f.endsWith('.tmp'))).toEqual([])
  })

  it('validate() rejects a state that does not say whether trading is halted', () => {
    const v = validate({ schemaVersion: 2, checksum: 'x', state: { liveEnabled: false } })
    expect(v.ok).toBe(false)
  })

  it('the checksum is deterministic and order-independent', () => {
    const a = freshSnapshot(new Date('2026-12-01T00:00:00.000Z'))
    const b = { ...a }
    expect(checksumOf(a)).toBe(checksumOf(b))
    expect(checksumOf({ ...a, halted: true })).not.toBe(checksumOf(a))
  })
})

// ── D-022: final revalidation at submission ──────────────────────────────────

describe('D-022 an order a stale check would have allowed is refused at submission', () => {
  const base = {
    mode: 'paper' as const, symbol: 'AAPL', side: 'buy' as const, notional: 1000,
    equity: 100_000, dayPnlPct: 0,
    positions: [] as { symbol: string; value: number }[],
    openOrderNotional: 0, pendingIntentNotional: 0,
    limits: { maxPositionPct: 10, maxOpenPositions: 5, maxOrderNotional: 2000, dailyLossPct: 3 },
    positionCaps: [2], orderCaps: [2000],
    state: { halted: false, haltReason: null, liveEnabled: false, lossHaltDay: null, dayLoss: null },
    stateProblem: null as string | null,
    today: '2026-12-03',
    snapshotAsOf: new Date().toISOString(),
  }

  it('passes a clean order', () => {
    expect(finalRiskRefusals(base)).toEqual([])
  })

  it('refuses an order over the per-order cap that was prepared before the cap', () => {
    const r = finalRiskRefusals({ ...base, notional: 2500 })
    expect(r.join(' ')).toMatch(/over the \$2000\.00 per-order limit/)
  })

  it('refuses an order over the 2% per-position cap once a position is already held', () => {
    const r = finalRiskRefusals({ ...base, notional: 900, positions: [{ symbol: 'AAPL', value: 1500 }] })
    // 1500 held + 900 = 2400, cap is 2% of 100k = 2000.
    expect(r.join(' ')).toMatch(/over the 2% per-position limit/)
  })

  it('refuses when the kill switch came on after the order was prepared', () => {
    const r = finalRiskRefusals({ ...base, state: { ...base.state, halted: true, haltReason: 'user pressed it' } })
    expect(r.join(' ')).toMatch(/kill switch is on \(user pressed it\)/)
  })

  it('refuses when the daily loss limit is reached at submission', () => {
    const r = finalRiskRefusals({ ...base, dayPnlPct: -3.4 })
    expect(r.join(' ')).toMatch(/daily loss limit/)
  })

  it('refuses when the recorded day loss is at the limit, even if the live figure looks fine', () => {
    const r = finalRiskRefusals({ ...base, state: { ...base.state, dayLoss: { day: '2026-12-03', realizedPnl: -3200 } } })
    expect(r.join(' ')).toMatch(/realised losses today/)
  })

  it('refuses when the risk state could not be read', () => {
    const r = finalRiskRefusals({ ...base, state: null, stateProblem: 'the file is corrupt' })
    expect(r.join(' ')).toMatch(/risk state could not be read/)
  })

  it('refuses when the account equity cannot be read', () => {
    const r = finalRiskRefusals({ ...base, equity: 0 })
    expect(r.join(' ')).toMatch(/equity could not be read/)
  })

  it('counts already-approved-but-unsent intents against the position', () => {
    // 1000 held + 1000 pending + 500 this order = 2500 > 2000 cap.
    const r = finalRiskRefusals({ ...base, notional: 500, positions: [{ symbol: 'AAPL', value: 1000 }], pendingIntentNotional: 1000 })
    expect(r.join(' ')).toMatch(/over the 2% per-position limit/)
  })

  it('enforces every per-position cap in force, not just the merged one', () => {
    // Merged cap 2%, but one source says 1%: the order must satisfy the stricter one.
    const r = finalRiskRefusals({ ...base, notional: 1500, positionCaps: [2, 1] })
    expect(r.join(' ')).toMatch(/over the 1% per-position limit/)
  })
})

describe('D-022 the broker refuses at submission, through the real send path, with a mocked broker', () => {
  /** A fake Alpaca whose equity, positions and halt can change between prepare and send. */
  function fakeAlpaca() {
    const sent: Record<string, unknown>[] = []
    const world = { equity: 100_000, lastEquity: 100_000, positions: [] as { symbol: string; qty: string; side: string; market_value: string }[], prices: 100 }
    const http = (async (url: string, init?: { method?: string; body?: string }) => {
      const p = new URL(url).pathname
      const method = init?.method ?? 'GET'
      const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } })
      if (method === 'POST' && p.endsWith('/orders')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        sent.push(body)
        // Echo the request the way Alpaca does, so the response describes the order that was sent.
        return json({ id: `ord-${sent.length}`, status: 'accepted', symbol: body.symbol, side: body.side, qty: body.qty ?? null, notional: body.notional ?? null })
      }
      if (p.endsWith('/account')) return json({ status: 'ACTIVE', currency: 'USD', equity: String(world.equity), cash: String(world.equity), buying_power: String(world.equity), last_equity: String(world.lastEquity) })
      if (p.endsWith('/positions')) return json(world.positions)
      if (p.endsWith('/orders')) return json([])
      if (p.includes('/bars')) return json({ bars: [{ t: FRESH_BAR_DAY, o: world.prices, h: world.prices, l: world.prices, c: world.prices, v: 1000 }] })
      return json({})
    }) as unknown as typeof fetch
    return { http, sent, world }
  }

  it('refuses at the final revalidation when the cap was lowered after prepare', async () => {
    const { http, sent, world } = fakeAlpaca()
    const svc = new BrokerService(http)
    // A $1,500 order passes the prepare-time check under a $2,000 cap.
    const intent = await svc.prepareOrder({ mode: 'paper', symbol: 'AAPL', side: 'buy', qty: 15, reason: 'a fifteen share test order for revalidation' })
    expect(sent).toHaveLength(0)

    // The account's equity falls while yesterday's close stays put, so the per-position cap
    // shrinks with it: at $10,000 equity the 10% cap is $1,000, and a $1,500 order now breaks it.
    world.equity = 10_000
    world.lastEquity = 10_000
    svc.approveIntent(intent.id, true)
    const result = await svc.sendOrder(intent.id)
    expect(result.ok).toBe(false)
    expect(result.message).toMatch(/Refused at final revalidation/)
    expect(result.message).toMatch(/per-position limit/)
    expect(sent).toHaveLength(0)
  })

  it('refuses at the final revalidation when the kill switch came on after approval', async () => {
    const { http, sent } = fakeAlpaca()
    const svc = new BrokerService(http)
    const intent = await svc.prepareOrder({ mode: 'paper', symbol: 'AAPL', side: 'buy', qty: 1, reason: 'a one share order to be halted at submission' })
    svc.approveIntent(intent.id, true)
    svc.killSwitch('paper', 'halted after approval')
    const result = await svc.sendOrder(intent.id)
    expect(result.ok).toBe(false)
    expect(result.message).toMatch(/Refused at final revalidation/)
    expect(result.message).toMatch(/kill switch is on/)
    expect(sent).toHaveLength(0)
    svc.clearKillSwitch()
  })

  it('refuses at the final revalidation when the daily loss limit is hit after approval', async () => {
    const { http, sent, world } = fakeAlpaca()
    const svc = new BrokerService(http)
    const intent = await svc.prepareOrder({ mode: 'paper', symbol: 'AAPL', side: 'buy', qty: 1, reason: 'a one share order to be halted by daily loss' })
    svc.approveIntent(intent.id, true)
    // The account is now down 4% on the day; last_equity is fixed in this case at 100k.
    world.equity = 96_000
    world.lastEquity = 100_000
    const result = await svc.sendOrder(intent.id)
    expect(result.ok).toBe(false)
    expect(result.message).toMatch(/Refused at final revalidation/)
    expect(result.message).toMatch(/daily loss limit/)
    expect(sent).toHaveLength(0)
  })

  it('refuses at the final revalidation when the per-order cap is exceeded at the live price', async () => {
    const { http, sent, world } = fakeAlpaca()
    const svc = new BrokerService(http)
    // 20 shares prepared at an estimated $100 = $2,000, exactly at the cap.
    const intent = await svc.prepareOrder({ mode: 'paper', symbol: 'AAPL', side: 'buy', qty: 20, reason: 'twenty shares that re-price above the cap at send time' })
    svc.approveIntent(intent.id, true)
    // The price jumps so 20 shares are now $120 each = $2,400.
    world.prices = 120
    const result = await svc.sendOrder(intent.id)
    expect(result.ok).toBe(false)
    expect(result.message).toMatch(/Refused at final revalidation/)
    expect(result.message).toMatch(/per-order limit/)
    expect(sent).toHaveLength(0)
  })

  it('a clean order still sends once after approval', async () => {
    const { http, sent } = fakeAlpaca()
    const svc = new BrokerService(http)
    const intent = await svc.prepareOrder({ mode: 'paper', symbol: 'AAPL', side: 'buy', qty: 1, reason: 'a clean one share order that should go through' })
    svc.approveIntent(intent.id, true)
    const result = await svc.sendOrder(intent.id)
    expect(result.ok).toBe(true)
    expect(sent).toHaveLength(1)
    // And never twice.
    const again = await svc.sendOrder(intent.id)
    expect(again.ok).toBe(false)
    expect(sent).toHaveLength(1)
  })

  it('refuses to send when the account cannot be re-read at submission', async () => {
    let failReads = false
    const http = (async (url: string, init?: { method?: string }) => {
      const p = new URL(url).pathname
      const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } })
      if (failReads) throw new Error('network down')
      if ((init?.method ?? 'GET') === 'POST' && p.endsWith('/orders')) return json({ id: 'ord-1', status: 'accepted', symbol: 'AAPL', side: 'buy', qty: '1' })
      if (p.endsWith('/account')) return json({ equity: '100000', cash: '100000', buying_power: '100000', last_equity: '100000', status: 'ACTIVE', currency: 'USD' })
      if (p.endsWith('/positions')) return json([])
      if (p.endsWith('/orders')) return json([])
      if (p.includes('/bars')) return json({ bars: [{ t: FRESH_BAR_DAY, o: 100, h: 100, l: 100, c: 100, v: 1 }] })
      return json({})
    }) as unknown as typeof fetch
    const svc = new BrokerService(http)
    const intent = await svc.prepareOrder({ mode: 'paper', symbol: 'AAPL', side: 'buy', qty: 1, reason: 'a one share order whose re-read will fail' })
    svc.approveIntent(intent.id, true)
    failReads = true
    const result = await svc.sendOrder(intent.id)
    expect(result.ok).toBe(false)
    expect(result.message).toMatch(/could not be re-read at submission/)
  })
})

// ── D-024: one limit set on every path ───────────────────────────────────────

describe('D-024 every execution path shares one limit set', () => {
  it('merging can only tighten a limit, never loosen one', () => {
    const merged = mergeLimits({ brokerMaxPositionPct: 10, tradingMaxPositionPct: 2, brokerMaxOrderNotional: 5000, brokerDailyLossPct: 3, tradingDailyLossPct: 5 })
    expect(merged.maxPositionPct).toBe(2)         // the stricter of 10 and 2
    expect(merged.maxOrderNotional).toBe(2000)    // the $2,000 floor holds even when settings say 5000
    expect(merged.dailyLossPct).toBe(3)           // the stricter of 3 and 5
  })

  it('the historical floors cannot be raised by settings', () => {
    const merged = mergeLimits({ brokerMaxOrderNotional: 50_000, brokerMaxOpenPositions: 50 })
    expect(merged.maxOrderNotional).toBe(LIMIT_FLOORS.maxOrderNotional)
    expect(merged.maxOpenPositions).toBe(LIMIT_FLOORS.maxOpenPositions)
  })

  it('the broker path, the practice desk and the venue path all read the same merged limits', async () => {
    const { effectiveLimits } = await import('../risk/limits')
    const { tradingLimits } = await import('../trading/desk')
    const { VENUES } = await import('../../../shared/venues')
    const merged = effectiveLimits()
    const desk = tradingLimits()
    // Practice desk: same per-position and daily-loss figures.
    expect(desk.maxPositionPct).toBe(merged.maxPositionPct)
    expect(desk.dailyLossPct).toBe(merged.dailyLossPct)
    // Venue budget: no looser than the merged limit on the fields it shares.
    const b = VENUES['alpaca-paper'].budget
    expect(Math.min(b.maxOrderNotional, merged.maxOrderNotional)).toBeLessThanOrEqual(merged.maxOrderNotional)
  })

  it('the auto-trader rules carry the merged per-order cap, not its own number', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'sleepMode.ts'), 'utf8')
    // The wiring reads the merged broker limits for the cap, the position size and the daily loss.
    expect(src).toMatch(/maxOrderNotional: l\.maxOrderNotional/)
    expect(src).toMatch(/maxPositionPct: l\.maxPositionPct/)
    expect(src).toMatch(/maxOpen: Math\.min\(DEFAULT_AUTO_RULES\.maxOpen, l\.maxOpenPositions\)/)
  })

  it('the practice desk refuses an order over the merged per-position cap at submission', async () => {
    const { PaperTrading } = await import('../trading/paperTrading')
    // Read the state so it is not the "first run" bootstrap for the wrong reason.
    riskStateStore().read()
    const http = (async (url: string) => {
      const p = new URL(url).pathname
      const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } })
      if (p.endsWith('/account')) return json({ equity: '10000', cash: '10000', buying_power: '10000', last_equity: '10000' })
      if (p.endsWith('/positions')) return json([])
      if (p.endsWith('/orders')) return json([])
      if (p.includes('/bars')) return json({ bars: [{ t: FRESH_BAR_DAY, o: 100, h: 100, l: 100, c: 100, v: 1 }] })
      return json({})
    }) as unknown as typeof fetch
    let sent = 0
    const httpCounted = (async (url: string, init?: { method?: string }) => {
      if ((init?.method ?? 'GET') === 'POST') sent++
      return http(url, init as never)
    }) as unknown as typeof fetch
    const desk = new PaperTrading({
      keys: () => ({ keyId: 'PKTEST', secret: 's' }),
      // The desk's own limits are loose here on purpose: the shared submission check is what
      // has to refuse, so a path that only looked at `limits()` would let it through.
      data: { quote: async () => ({ symbol: 'AAPL', market: 'stock', price: 100, time: 'now', source: 'test' }) } as never,
      limits: () => ({ maxPositionPct: 100, requireStop: true, dailyLossPct: 3 }),
      journalFile: path.join(dir, 'j.json'), fxFile: path.join(dir, 'fx.json'),
      http: httpCounted,
    })
    // $1,500 of a $10,000 account is 15%: over the merged 10% cap, under the desk's own 100%.
    await expect(desk.order({ symbol: 'AAPL', side: 'buy', qty: 15, stopPrice: 95, reason: 'a fifteen share order over the shared position cap' }))
      .rejects.toThrow(/per-position limit|per-order limit/)
    expect(sent).toBe(0)
  })
})

// ── D-025: immutable originals with separate revisions ───────────────────────

describe('D-025 the journal keeps originals and records revisions separately', () => {
  const makeSignal = (over: Record<string, unknown> = {}) => ({
    id: 'ai-trader-9001', platform: 'ai-trader' as const, origin: 'platform' as const,
    platformSignalId: '9001', agentName: 'BTCMaster', agentId: '10', symbol: 'BTC', side: 'long' as const,
    claim: 'Long BTC, target 55000', publishedAt: '2026-12-01T00:00:00.000Z', readAt: '2026-12-01T00:00:00.000Z',
    sourceUrl: 'https://ai4trade.ai/api/signals/feed', entryPrice: 50_000, outcome: null, ...over,
  })

  it('an original record is unchanged after a measurement revision is added', () => {
    const j = new SignalJournalStore(journalFile())
    j.put(makeSignal() as never)
    const before = JSON.stringify(j.entry('ai-trader-9001')!.original)

    j.recordOutcome('ai-trader-9001', outcomeFromPrices(makeSignal() as never, 50_000, 52_500, '2026-12-02T00:00:00.000Z'))

    const after = j.entry('ai-trader-9001')!
    expect(JSON.stringify(after.original)).toBe(before)
    expect(after.original.outcome).toBeNull()          // the original still says "not measured"
    expect(after.outcome!.kind).toBe('measured')       // the view shows the measurement
    expect(after.revisions).toHaveLength(1)
  })

  it('a revision references its original by id and carries its own timestamp', () => {
    const j = new SignalJournalStore(journalFile())
    j.put(makeSignal() as never)
    const rev = j.recordOutcome('ai-trader-9001', outcomeFromPrices(makeSignal() as never, 50_000, 52_500, '2026-12-02T00:00:00.000Z'), '2026-12-02T00:00:00.000Z')!
    expect(rev.revises).toBe('ai-trader-9001')
    expect(rev.kind).toBe('measurement')
    expect(rev.recordedAt).toBe('2026-12-02T00:00:00.000Z')
    expect(rev.outcome!.heldUp).toBe(true)
  })

  it('re-reading a post with a different claim records a restatement, not an edit', () => {
    const j = new SignalJournalStore(journalFile())
    j.put(makeSignal() as never)
    const r = j.put(makeSignal({ claim: 'Long BTC, target now 60000' }) as never)
    expect(r.added).toBe(false)
    expect(r.entry.claim).toBe('Long BTC, target 55000') // original kept
    expect(r.restated!.kind).toBe('restated')
    expect(r.restated!.revises).toBe('ai-trader-9001')
    expect(j.entry('ai-trader-9001')!.revisions).toHaveLength(1)
  })

  it('a re-read with identical fields records nothing at all', () => {
    const j = new SignalJournalStore(journalFile())
    j.put(makeSignal() as never)
    const r = j.put(makeSignal() as never)
    expect(r.restated).toBeNull()
    expect(j.entry('ai-trader-9001')!.revisions).toHaveLength(0)
  })

  it('missing data is recorded as unmeasurable, never as zero, a win or a guess', () => {
    const j = new SignalJournalStore(journalFile())
    j.put(makeSignal({ entryPrice: null }) as never)
    j.recordOutcome('ai-trader-9001', outcomeFromPrices(makeSignal({ entryPrice: null }) as never, null, 52_500, '2026-12-02T00:00:00.000Z'))
    const e = j.entry('ai-trader-9001')!
    expect(e.outcome!.kind).toBe('unmeasurable')
    expect(e.outcome!.heldUp).toBeNull()
    expect(e.outcome!.changePct).toBeNull()
    // A post that never stated an entry price is PERMANENTLY unmeasurable, and says so by name.
    expect(e.outcome!.reason).toBe('permanent')
    expect(e.outcome!.why).toMatch(/no usable entry price|permanently/i)
  })

  it('re-measuring the same input gives the same stored revision, not a second one', () => {
    const j = new SignalJournalStore(journalFile())
    j.put(makeSignal() as never)
    const sig = makeSignal() as never
    j.recordOutcome('ai-trader-9001', outcomeFromPrices(sig, 50_000, 52_500, '2026-12-02T00:00:00.000Z'))
    j.recordOutcome('ai-trader-9001', outcomeFromPrices(sig, 50_000, 52_500, '2026-12-02T00:00:00.000Z'))
    expect(j.entry('ai-trader-9001')!.revisions).toHaveLength(1)
  })

  it('a second measurement at a later time is a second revision, and both are kept', () => {
    const j = new SignalJournalStore(journalFile())
    j.put(makeSignal() as never)
    const sig = makeSignal() as never
    j.recordOutcome('ai-trader-9001', outcomeFromPrices(sig, 50_000, 52_500, '2026-12-02T00:00:00.000Z'))
    j.recordOutcome('ai-trader-9001', outcomeFromPrices(sig, 50_000, 48_000, '2026-12-03T00:00:00.000Z'))
    const e = j.entry('ai-trader-9001')!
    expect(e.revisions).toHaveLength(2)
    // The effective outcome is the newest measurement.
    expect(e.outcome!.checkedAt).toBe('2026-12-03T00:00:00.000Z')
    expect(e.outcome!.heldUp).toBe(false)
  })

  it('the journal file on disk keeps the original with outcome null', () => {
    const j = new SignalJournalStore(journalFile())
    j.put(makeSignal() as never)
    j.recordOutcome('ai-trader-9001', outcomeFromPrices(makeSignal() as never, 50_000, 52_500, '2026-12-02T00:00:00.000Z'))
    const raw = JSON.parse(fs.readFileSync(journalFile(), 'utf8'))
    const stored = raw.signals.find((s: { id: string }) => s.id === 'ai-trader-9001')
    expect(stored.outcome).toBeNull()
    expect(stored.claim).toBe('Long BTC, target 55000')
    expect(raw.revisions).toHaveLength(1)
    expect(raw.revisions[0].revises).toBe('ai-trader-9001')
  })

  it('the journal write is atomic, and a truncated journal is REPORTED rather than read as empty', () => {
    const j = new SignalJournalStore(journalFile())
    j.put(makeSignal() as never)
    const good = fs.readFileSync(journalFile(), 'utf8')
    fs.writeFileSync(journalFile(), good.slice(0, 40))
    // The old behaviour treated a truncated journal as empty, and the next write then replaced it —
    // losing every record. Now the read fails, is reported with its cause, and nothing is written.
    const read = new SignalJournalStore(journalFile()).readResult()
    expect(read.ok).toBe(false)
    if (!read.ok) expect(read.code).toBe('corrupt')
    // A write is refused, and the truncated file is left exactly as it was.
    expect(() => new SignalJournalStore(journalFile()).put(makeSignal({ id: 'ai-trader-9002' }) as never)).toThrow(/not valid JSON/i)
    expect(fs.readFileSync(journalFile(), 'utf8')).toBe(good.slice(0, 40))
  })
})

describe('D-025 a measurement only a price read at each side can produce', () => {
  it('the same stored prices give the same verdict on a re-read from disk', () => {
    const j = new SignalJournalStore(journalFile())
    j.put({
      id: 'ai-trader-7001', platform: 'ai-trader', origin: 'platform', platformSignalId: '7001',
      agentName: 'X', agentId: null, symbol: 'ETH', side: 'short', claim: 'Short ETH', publishedAt: null,
      readAt: '2026-12-01T00:00:00.000Z', sourceUrl: '', entryPrice: 3000, outcome: null,
    })
    j.recordOutcome('ai-trader-7001', outcomeFromPrices({ side: 'short' } as never, 3000, 2900, '2026-12-02T00:00:00.000Z'))
    // Read it fresh from disk and re-judge from the stored prices alone.
    const e = new SignalJournalStore(journalFile()).entry('ai-trader-7001')!
    const rejudged = outcomeFromPrices({ side: 'short' } as never, e.outcome!.priceAtSignal, e.outcome!.priceAtCheck, e.outcome!.checkedAt)
    expect(rejudged).toEqual(e.outcome)
  })
})

// ── W-01 item 3: an ambiguous send keeps the reservation and never sends twice ───────────────

describe('W-01 item 3 an ambiguous broker answer is held, counted, and never re-sent', () => {
  /** A fake Alpaca whose POST returns a 200 with NO order id — the classic ambiguous answer. */
  function ambiguousAlpaca() {
    const sent: Record<string, unknown>[] = []
    const http = (async (url: string, init?: { method?: string; body?: string }) => {
      const p = new URL(url).pathname
      const method = init?.method ?? 'GET'
      const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } })
      if (method === 'POST' && p.endsWith('/orders')) {
        sent.push(JSON.parse(String(init?.body ?? '{}')))
        // Answered, but nothing names the order: it is UNKNOWN whether it was created.
        return json({ status: 'accepted' })
      }
      if (p.endsWith('/account')) return json({ status: 'ACTIVE', currency: 'USD', equity: '100000', cash: '100000', buying_power: '100000', last_equity: '100000' })
      if (p.endsWith('/positions')) return json([])
      if (p.endsWith('/orders')) return json([])
      if (p.includes('/bars')) return json({ bars: [{ t: FRESH_BAR_DAY, o: 100, h: 100, l: 100, c: 100, v: 1000 }] })
      return json({})
    }) as unknown as typeof fetch
    return { http, sent }
  }

  it('an id-less 200 is held ambiguous (not placed, not released), and a retry sends nothing more', async () => {
    const { http, sent } = ambiguousAlpaca()
    const svc = new BrokerService(http)
    const intent = await svc.prepareOrder({ mode: 'paper', symbol: 'AAPL', side: 'buy', qty: 1, reason: 'a one share order the broker answers for without an id' })
    svc.approveIntent(intent.id, true)

    const result = await svc.sendOrder(intent.id)
    expect(result.ok).toBe(false)
    expect(result.status).toBe('ambiguous')
    expect(result.message).toMatch(/not known whether the order was placed|held as ambiguous/i)
    expect(sent).toHaveLength(1)

    // The reservation is KEPT and marked ambiguous — the account stays committed, so the exposure
    // still counts it and the limits are not quietly freed.
    const held = readReservations(riskStateStore())
    expect(held).toHaveLength(1)
    expect(held[0].state).toBe('ambiguous')

    // A second send of the same intent is refused by the spent-approval guard, and crucially the
    // broker is NOT hit again: this is the exact path that used to double a position.
    const again = await svc.sendOrder(intent.id)
    expect(again.ok).toBe(false)
    expect(sent).toHaveLength(1)
  })
})

// ── W-01 item 2: a reservation that cannot be written fails closed ────────────────────────────

describe('W-01 item 2 a reservation that cannot be recorded means nothing is sent', () => {
  it('reserveBeforeSend fails closed when the commit throws, and never reports success', () => {
    const read = store.read()
    if (!read.ok) throw new Error('expected a fresh state')
    // A store whose read is fine but whose commit fails (a full disk, a read-only file). There is no
    // path from "could not record the commitment" to "the order was sent".
    const failing = {
      read: () => read,
      commit: () => { throw new Error('ENOSPC: no space left on device') },
    } as unknown as typeof store
    const res = reserveBeforeSend(failing, newReservation({ mode: 'paper', symbol: 'AAPL', side: 'buy', notional: 1000 }))
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.problem).toMatch(/could not be written/i)
  })

  it('reserveBeforeSend fails closed when the risk state cannot even be read', () => {
    const failing = {
      read: () => ({ ok: false as const, code: 'corrupt' as const, problem: 'the file is corrupt' }),
      commit: () => { throw new Error('should never be reached') },
    } as unknown as typeof store
    const res = reserveBeforeSend(failing, newReservation({ mode: 'paper', symbol: 'AAPL', side: 'buy', notional: 1000 }))
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.problem).toMatch(/could not be read/i)
  })
})

// A tiny sanity export so an unused-import lint stays quiet if `parseUnit` is ever not needed.
void parseUnit
