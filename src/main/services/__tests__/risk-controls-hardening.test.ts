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
 * Six remaining risk-control defects, each with a regression test that fails on `d2d1611`.
 *
 *   1. per-symbol exposure counted only current positions, so a burst of orders each passed;
 *   2. a NaN / missing / stale input was coerced to a permissive default instead of refusing;
 *   3. the final check was not serialised, so two orders could both pass the same exposure;
 *   4. the venue path lacked persisted-intent accounting and no path defined what a risk refusal
 *      does to a position-REDUCING exit;
 *   5. a temporary price failure and a permanently missing entry price were the same thing;
 *   6. a journal read failure produced an empty journal that was then written over.
 *
 * Everything here is mocked: a fake Alpaca, a temp directory, no network.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-risk-hardening-'))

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

const { RiskStateStore, writeAtomic } = await import('../risk/state')
const {
  buildSymbolExposure, committedBefore, projectedExposure, isReducing, describeExposure, emptyExposure,
} = await import('../risk/exposure')
const { finalRiskRefusals, validateRiskInputs, SNAPSHOT_STALE_MS, isReducingOrder } = await import('../risk/orders')
const { withSubmissionLock, submissionLockIdle } = await import('../risk/submissionQueue')
const { noteSubmission, clearRecentSubmissions } = await import('../risk/recentSubmissions')
const { BrokerService } = await import('../broker/service')
const { useRiskStateFile, riskStateStore } = await import('../broker/risk')
const { SignalJournalStore } = await import('../aitrader/platform')
const { TradingJournal } = await import('../trading/journal')
const { judgeOutcome, MEASUREMENT_HORIZON_MS, pastHorizon } = await import('../aitrader/signalLedger')

beforeEach(() => {
  for (const f of fs.readdirSync(dir)) { try { fs.rmSync(path.join(dir, f), { recursive: true, force: true }) } catch { /* fresh */ } }
  useRiskStateFile(stateFile())
  riskStateStore().read() // so a missing file is a fault, not a first run
  clearRecentSubmissions()
})

afterEach(async () => { await submissionLockIdle() })

const LIMITS = { maxPositionPct: 10, maxOpenPositions: 5, maxOrderNotional: 2000, dailyLossPct: 3 }

/** The base input every refusal test starts from: a clean order that passes. */
function base(over: Record<string, unknown> = {}) {
  return {
    mode: 'paper' as const, symbol: 'AAPL', side: 'buy' as const, notional: 500,
    equity: 100_000, dayPnlPct: 0,
    positions: [] as { symbol: string; value: number }[],
    openOrderNotional: 0, pendingIntentNotional: 0,
    limits: LIMITS, positionCaps: [2], orderCaps: [2000],
    state: { halted: false, haltReason: null, liveEnabled: false, lossHaltDay: null, dayLoss: null },
    stateProblem: null as string | null,
    today: '2026-12-03',
    // The account read is timestamped: the gate refuses an order whose account age is unknown.
    snapshotAsOf: new Date().toISOString(),
    ...over,
  }
}

// ── Defect 1: per-symbol exposure counts everything already committed ────────

describe('Defect 1 — per-symbol exposure counts positions, working orders and pending intents', () => {
  it('counts a working buy order on the symbol, not just the position', () => {
    const r = finalRiskRefusals(base({
      notional: 500,
      positions: [{ symbol: 'AAPL', value: 1200 }],
      openOrders: [{ symbol: 'AAPL', side: 'buy', notional: 400 }],
    }))
    // 1200 held + 400 working + 500 this = 2100 > 2000 (2% of 100k).
    expect(r.join(' ')).toMatch(/per-position limit/)
    expect(r.join(' ')).toMatch(/working buys \$400\.00/)
  })

  it('a burst of orders that each passed on their own is refused because each sees the ones before', () => {
    // Four $550 orders on one symbol against a $2,000 cap.
    const first = finalRiskRefusals(base({ notional: 550 }))
    expect(first).toEqual([]) // clean, nothing committed yet

    // After the first three are committed (as working buys at the broker), the fourth is over.
    const fourth = finalRiskRefusals(base({
      notional: 550,
      openOrders: [
        { symbol: 'AAPL', side: 'buy', notional: 550 },
        { symbol: 'AAPL', side: 'buy', notional: 550 },
        { symbol: 'AAPL', side: 'buy', notional: 550 },
      ],
    }))
    expect(fourth.join(' ')).toMatch(/per-position limit/)
    expect(fourth.join(' ')).toMatch(/\$2000\.00/)
  })

  it('counts unsent Goga intents and just-sent submissions on the symbol', () => {
    const r = finalRiskRefusals(base({
      notional: 500,
      intents: [{ id: 'i1', mode: 'paper', symbol: 'AAPL', side: 'buy', notional: 1000, createdAt: '', expiresAt: '', spent: false }],
      submitted: [{ symbol: 'AAPL', side: 'buy', notional: 600 }],
    }))
    // 0 held + 1000 unsent + 600 just sent + 500 this = 2100.
    expect(r.join(' ')).toMatch(/per-position limit/)
    expect(r.join(' ')).toMatch(/unsent buys \$1000\.00/)
    expect(r.join(' ')).toMatch(/just-sent buys \$600\.00/)
  })

  it('the refusal text shows the arithmetic: what was counted, in what amounts', () => {
    const r = finalRiskRefusals(base({ notional: 900, positions: [{ symbol: 'AAPL', value: 1500 }] }))
    const text = r.join(' ')
    expect(text).toMatch(/counted: held \$1500\.00/)
    expect(text).toMatch(/this order \$900\.00 = \$2400\.00/)
  })

  it('the exposure helpers agree on the total, and a different symbol is not counted', () => {
    const e = buildSymbolExposure({
      symbol: 'AAPL',
      positions: [{ symbol: 'AAPL', value: 100 }, { symbol: 'MSFT', value: 5000 }],
      orders: [{ symbol: 'AAPL', side: 'buy', notional: 200 }, { symbol: 'MSFT', side: 'buy', notional: 900 }],
      intents: [{ id: 'x', mode: 'paper', symbol: 'AAPL', side: 'buy', notional: 300, createdAt: '', expiresAt: '', spent: false }],
    })
    expect(e.held).toBe(100)
    expect(e.workingBuys).toBe(200)
    expect(e.pendingBuys).toBe(300)
    expect(committedBefore(e)).toBe(600)
    expect(describeExposure(e)).toContain('held $100.00')
  })
})

// ── Defect 2: fail closed on missing, invalid, stale or NaN ──────────────────

describe('Defect 2 — missing, invalid, stale or NaN risk input is refused by name', () => {
  it('a NaN equity is refused by name, not coerced', () => {
    const r = finalRiskRefusals(base({ equity: Number.NaN }))
    expect(r.join(' ')).toMatch(/equity is not a number/)
  })

  it('a NaN daily change is refused by name', () => {
    const r = finalRiskRefusals(base({ dayPnlPct: Number.NaN }))
    expect(r.join(' ')).toMatch(/today's change is not a number/)
  })

  it('a zero price is refused by name', () => {
    expect(finalRiskRefusals(base({ price: 0 })).join(' ')).toMatch(/price used to value this order is zero or negative/)
    expect(finalRiskRefusals(base({ price: Number.NaN })).join(' ')).toMatch(/price used to value this order is not a number/)
  })

  it('a negative position value is refused as impossible', () => {
    const r = finalRiskRefusals(base({ positions: [{ symbol: 'AAPL', value: -50 }] }))
    expect(r.join(' ')).toMatch(/value of the AAPL position is negative/)
  })

  it('a non-numeric buying power is refused', () => {
    expect(finalRiskRefusals(base({ buyingPower: Number.NaN })).join(' ')).toMatch(/buying power is not a number/)
    expect(finalRiskRefusals(base({ buyingPower: -1 })).join(' ')).toMatch(/buying power is negative/)
  })

  it('a NaN limit is refused, so a broken limit cannot let anything through', () => {
    const r = finalRiskRefusals(base({ limits: { ...LIMITS, maxPositionPct: Number.NaN } }))
    expect(r.join(' ')).toMatch(/per-position limit is not a usable number/)
  })

  it('an absent halted flag is a refusal, not a pass', () => {
    const r = finalRiskRefusals(base({ state: { haltReason: null, liveEnabled: false, lossHaltDay: null, dayLoss: null } }))
    expect(r.join(' ')).toMatch(/does not say whether trading is halted/)
  })

  it('a snapshot older than the staleness bound is refused with its age', () => {
    const now = new Date('2026-12-03T12:00:00.000Z')
    const old = new Date(now.getTime() - SNAPSHOT_STALE_MS - 5000).toISOString()
    const r = finalRiskRefusals(base({ snapshotAsOf: old, now }))
    expect(r.join(' ')).toMatch(new RegExp(`${Math.round(SNAPSHOT_STALE_MS / 1000)}-second limit`))
    expect(SNAPSHOT_STALE_MS).toBe(60_000)
    // A fresh snapshot passes.
    const fresh = new Date(now.getTime() - 1000).toISOString()
    expect(finalRiskRefusals(base({ snapshotAsOf: fresh, now }))).toEqual([])
  })

  it('validateRiskInputs names each bad field separately', () => {
    const problems = validateRiskInputs(base({ equity: Number.NaN, dayPnlPct: Number.NaN, notional: Number.NaN }))
    expect(problems.length).toBeGreaterThanOrEqual(3)
  })
})

// ── Defect 3: revalidation after async work is concurrency-safe ──────────────

describe('Defect 3 — the final check is serialised, so two orders cannot both pass', () => {
  /** A fake Alpaca that a slow fill can race against. */
  function fakeAlpaca(opts: { delayMs?: number; equity?: number } = {}) {
    const sent: Record<string, unknown>[] = []
    const equity = opts.equity ?? 100_000
    const world = {
      equity, lastEquity: equity, price: 100,
      positions: [] as { symbol: string; qty: string; side: string; market_value: string; current_price: string }[],
    }
    const http = (async (url: string, init?: { method?: string; body?: string }) => {
      const p = new URL(url).pathname
      const method = init?.method ?? 'GET'
      const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } })
      if (opts.delayMs) await new Promise(r => setTimeout(r, opts.delayMs))
      if (method === 'POST' && p.endsWith('/orders')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        sent.push(body)
        // The broker does NOT list it straight away; that is the gap the in-memory record covers.
        return json({ id: `ord-${sent.length}`, status: 'accepted', symbol: body.symbol, side: body.side, qty: body.qty ?? null, notional: body.notional ?? null })
      }
      if (p.endsWith('/account')) return json({ status: 'ACTIVE', currency: 'USD', equity: String(world.equity), cash: String(world.equity), buying_power: String(world.equity), last_equity: String(world.lastEquity) })
      if (p.endsWith('/positions')) return json(world.positions)
      if (p.endsWith('/orders')) return json([])
      if (p.includes('/bars')) return json({ bars: [{ t: FRESH_BAR_DAY, o: world.price, h: world.price, l: world.price, c: world.price, v: 1 }] })
      return json({})
    }) as unknown as typeof fetch
    return { http, sent, world }
  }

  it('the submission lock serialises: the second callable runs only after the first finishes', async () => {
    const order: string[] = []
    const a = withSubmissionLock(async () => { order.push('a-start'); await new Promise(r => setTimeout(r, 20)); order.push('a-end') })
    const b = withSubmissionLock(async () => { order.push('b-start'); order.push('b-end') })
    await Promise.all([a, b])
    expect(order).toEqual(['a-start', 'a-end', 'b-start', 'b-end'])
  })

  it('two interleaved orders on one symbol: only one passes under the cap', async () => {
    // A $10,000 account: 10% on one symbol is $1,000, under the $2,000 per-order cap.
    const { http, sent } = fakeAlpaca({ delayMs: 10, equity: 10_000 })
    const svc = new BrokerService(http)

    // Two $600 orders that BOTH existed before either was sent — the real race. The prepare-time
    // gate now refuses the second outright (the first is already a pending intent), which is the
    // defect fixed one step earlier. To exercise the send-time race itself, the persisted intent
    // book is cleared between the two prepares, standing in for two orders approved in separate
    // processes at the same moment and each seeing an empty book.
    const clearPersistedIntents = () => {
      const r = riskStateStore().read()
      if (r.ok) riskStateStore().commit({ ...r.state, openIntents: [] })
    }
    const i1 = await svc.prepareOrder({ mode: 'paper', symbol: 'AAPL', side: 'buy', qty: 6, reason: 'first of two interleaved orders on one symbol' })
    clearPersistedIntents()
    const i2 = await svc.prepareOrder({ mode: 'paper', symbol: 'AAPL', side: 'buy', qty: 6, reason: 'second of two interleaved orders on one symbol' })
    clearPersistedIntents()
    svc.approveIntent(i1.id, true)
    svc.approveIntent(i2.id, true)

    // Both are sent at once. The lock makes them one after the other, and the second reads the
    // state AFTER the first was sent, so it sees the $600 already committed.
    const [r1, r2] = await Promise.all([svc.sendOrder(i1.id), svc.sendOrder(i2.id)])
    const allowed = [r1, r2].filter(r => r.ok)
    expect(sent).toHaveLength(1)
    expect(allowed).toHaveLength(1)
    const refused = [r1, r2].find(r => !r.ok)!
    expect(refused.message).toMatch(/Refused at final revalidation/)
    expect(refused.message).toMatch(/per-position limit/)
  })

  it('a position-reducing sell on the same symbol is still allowed while the growth order is refused', async () => {
    const { http, sent, world } = fakeAlpaca()
    // Hold $9,500 of AAPL against a $10,000 cap: a $700 buy breaches it; a sell lowers it.
    world.positions = [{ symbol: 'AAPL', qty: '95', side: 'long', market_value: '9500', current_price: '100' }]
    const svc = new BrokerService(http)

    // The growth order is refused.
    await expect(svc.prepareOrder({ mode: 'paper', symbol: 'AAPL', side: 'buy', qty: 7, reason: 'a growth order that must be refused by the cap' }))
      .rejects.toThrow(/per-position limit/)
    expect(sent).toHaveLength(0)

    // The exit is allowed: 7 shares sold from 95 held is a reduction.
    const exit = await svc.prepareOrder({ mode: 'paper', symbol: 'AAPL', side: 'sell', qty: 7, reason: 'selling part of the position to reduce exposure' })
    svc.approveIntent(exit.id, true)
    const r = await svc.sendOrder(exit.id)
    expect(r.ok).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ symbol: 'AAPL', side: 'sell', qty: '7' })
  })
})

// ── Defect 4: one gate on every path, and a defined rule for reducing exits ──

describe('Defect 4 — every path shares one gate; a reducing exit is defined and allowed', () => {
  it('isReducing: a sell no larger than the holding reduces; a larger sell or a buy does not', () => {
    const e = { ...emptyExposure('AAPL'), held: 1000 }
    expect(isReducing(e, 'sell', 400)).toBe(true)
    expect(isReducing(e, 'sell', 1000)).toBe(true)   // closing the whole position
    expect(isReducing(e, 'sell', 1500)).toBe(false)  // would open a short
    expect(isReducing(e, 'buy', 100)).toBe(false)
    expect(isReducing(emptyExposure('AAPL'), 'sell', 100)).toBe(false) // nothing held
  })

  it('a growth cap does not block a reducing exit, and the refusal text for growth still names the cap', () => {
    // Over the per-position cap already held: a further buy is refused, a partial sell is not.
    const grow = finalRiskRefusals(base({ notional: 900, positions: [{ symbol: 'AAPL', value: 1900 }] }))
    expect(grow.join(' ')).toMatch(/per-position limit/)

    const exit = finalRiskRefusals(base({ side: 'sell', notional: 900, positions: [{ symbol: 'AAPL', value: 1900 }] }))
    // No per-position/per-order cap refusal for a sell that reduces the position.
    expect(exit.join(' ')).not.toMatch(/per-position limit/)
    expect(exit.join(' ')).not.toMatch(/per-order limit/)
  })

  it('the kill switch STILL stops a reducing exit', () => {
    const r = finalRiskRefusals(base({
      side: 'sell', notional: 900, positions: [{ symbol: 'AAPL', value: 1900 }],
      state: { halted: true, haltReason: 'user pressed it', liveEnabled: false, lossHaltDay: null, dayLoss: null },
    }))
    expect(r.join(' ')).toMatch(/kill switch is on/)
  })

  it('the daily loss limit blocks both growth and a reducing exit (the exit exemption was revoked)', () => {
    const loss = { dayPnlPct: -5 }
    // A buy is refused at the loss limit.
    expect(finalRiskRefusals(base({ ...loss, notional: 100 })).join(' ')).toMatch(/daily loss limit/)
    // A reducing sell is refused too: the user approved an exemption from the GROWTH CAPS only,
    // not from the daily loss limit. Refusing it plainly is the rule; silently exempting it was
    // the defect.
    const exit = finalRiskRefusals(base({ ...loss, side: 'sell', notional: 500, positions: [{ symbol: 'AAPL', value: 1900 }] }))
    expect(exit.join(' ')).toMatch(/daily loss limit/)
    expect(exit.join(' ')).toMatch(/closing order is not exempt/)
  })

  it('isReducingOrder is the same test the gate uses, exposed for the audit line', () => {
    expect(isReducingOrder(base({ side: 'sell', notional: 500, positions: [{ symbol: 'AAPL', value: 900 }] }))).toBe(true)
    expect(isReducingOrder(base({ side: 'sell', notional: 1500, positions: [{ symbol: 'AAPL', value: 900 }] }))).toBe(false)
  })

  it('the venue path now counts unsent Goga intents on the symbol (it previously passed 0)', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'venues', 'alpaca.ts'), 'utf8')
    // The venue send path builds its exposure from liveIntents(), not a hard-coded zero. (The call
    // is now bound to a local first, so the assertion follows the call rather than the property.)
    expect(src).toMatch(/liveIntents\(\)/)
    expect(src).not.toMatch(/pendingIntentNotional: 0,/)
    // And it runs under the shared submission lock.
    expect(src).toMatch(/withSubmissionLock/)
  })

  it('the broker, venue, and practice paths all run the shared lock', () => {
    for (const f of ['broker/service.ts', 'venues/alpaca.ts', 'trading/paperTrading.ts']) {
      const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8')
      expect(src, f).toMatch(/withSubmissionLock/)
    }
  })
})

// ── Defect 5: permanent vs temporary unavailability, with a horizon ──────────

describe('Defect 5 — permanent vs temporary price availability, with a measured horizon', () => {
  const sig = { side: 'long' as const }

  it('a post that never stated an entry price is permanent, not retryable', () => {
    const o = judgeOutcome({ ...sig, priceAtSignal: null, priceAtCheck: 100, checkedAt: '2026-12-03T00:00:00.000Z' })
    expect(o.kind).toBe('unmeasurable')
    expect(o.reason).toBe('permanent')
  })

  it('a later price that failed to fetch is pending (retryable), with the reason', () => {
    const o = judgeOutcome({ ...sig, priceAtSignal: 100, priceAtCheck: null, checkedAt: '2026-12-03T00:00:00.000Z', priceUnavailable: 'pending' })
    expect(o.kind).toBe('unmeasurable')
    expect(o.reason).toBe('pending')
    expect(o.why).toMatch(/retry|fetch failed|rate limit|market was closed/i)
  })

  it('a pending record is retried on a later run and measured once available', () => {
    const j = new SignalJournalStore(path.join(dir, 'j.json'))
    j.put({
      id: 'ai-trader-8001', platform: 'ai-trader', origin: 'platform', platformSignalId: '8001',
      agentName: 'A', agentId: null, symbol: 'ETH', side: 'long', claim: 'Long ETH',
      publishedAt: '2026-12-01T00:00:00.000Z', readAt: '2026-12-01T00:00:00.000Z',
      sourceUrl: '', entryPrice: 3000, outcome: null,
    } as never)
    // First check: the price is unavailable right now.
    j.recordOutcome('ai-trader-8001', judgeOutcome({ ...sig, priceAtSignal: 3000, priceAtCheck: null, checkedAt: '2026-12-02T00:00:00.000Z', priceUnavailable: 'pending' }))
    expect(j.pending(new Date('2026-12-02T01:00:00.000Z'))).toHaveLength(1) // still retryable
    // Second check: the price is back.
    j.recordOutcome('ai-trader-8001', judgeOutcome({ ...sig, priceAtSignal: 3000, priceAtCheck: 3100, checkedAt: '2026-12-03T00:00:00.000Z' }))
    const e = j.entry('ai-trader-8001')!
    expect(e.outcome!.kind).toBe('measured')
    expect(e.outcome!.heldUp).toBe(true)
    expect(j.pending(new Date('2026-12-03T01:00:00.000Z'))).toHaveLength(0) // no longer retried
  })

  it('a permanently-missing entry price is never pending, so it is not retried forever', () => {
    const j = new SignalJournalStore(path.join(dir, 'j2.json'))
    j.put({
      id: 'ai-trader-8002', platform: 'ai-trader', origin: 'platform', platformSignalId: '8002',
      agentName: 'B', agentId: null, symbol: 'BTC', side: 'long', claim: 'Long BTC',
      publishedAt: '2026-12-01T00:00:00.000Z', readAt: '2026-12-01T00:00:00.000Z',
      sourceUrl: '', entryPrice: null, outcome: null,
    } as never)
    expect(j.pending(new Date('2026-12-02T00:00:00.000Z'))).toHaveLength(0)
  })

  it('past the horizon a still-unmeasurable record is settled, not retried', () => {
    const j = new SignalJournalStore(path.join(dir, 'j3.json'))
    j.put({
      id: 'ai-trader-8003', platform: 'ai-trader', origin: 'platform', platformSignalId: '8003',
      agentName: 'C', agentId: null, symbol: 'NVDA', side: 'long', claim: 'Long NVDA',
      publishedAt: '2026-11-01T00:00:00.000Z', readAt: '2026-11-01T00:00:00.000Z',
      sourceUrl: '', entryPrice: 100, outcome: null,
    } as never)
    // Inside the horizon: still retryable.
    const inside = new Date(Date.parse('2026-11-02T00:00:00.000Z'))
    expect(pastHorizon('2026-11-01T00:00:00.000Z', inside)).toBe(false)
    expect(j.pending(inside)).toHaveLength(1)
    // Past the horizon: pending() no longer lists it, and settleExpired records it as horizon.
    const after = new Date(Date.parse('2026-11-01T00:00:00.000Z') + MEASUREMENT_HORIZON_MS + 1000)
    expect(j.pending(after)).toHaveLength(0)
    const settled = j.settleExpired(after)
    expect(settled).toHaveLength(1)
    expect(j.entry('ai-trader-8003')!.outcome!.reason).toBe('horizon')
    expect(MEASUREMENT_HORIZON_MS).toBe(30 * 24 * 60 * 60 * 1000)
  })

  it('missing data never becomes zero, a win, or a guess', () => {
    for (const o of [
      judgeOutcome({ ...sig, priceAtSignal: null, priceAtCheck: 100, checkedAt: '2026-12-03T00:00:00.000Z' }),
      judgeOutcome({ ...sig, priceAtSignal: 100, priceAtCheck: null, checkedAt: '2026-12-03T00:00:00.000Z' }),
    ]) {
      expect(o.changePct).toBeNull()
      expect(o.heldUp).toBeNull()
      expect(o.kind).toBe('unmeasurable')
    }
  })
})

// ── Defect 6: journal integrity across read failures, restarts, retention ────

describe('Defect 6 — journal integrity across read failures, restarts and retention', () => {
  const entry = (i: number) => ({
    time: `2026-12-01T00:00:0${i % 10}.000Z`, symbol: 'AAPL', side: 'buy', qty: 1, price: 100, reason: `trade ${i}`, status: 'filled',
  })

  it('a read failure does NOT produce an empty journal that is then written over', () => {
    const file = path.join(dir, 'trading-journal.json')
    const j = new TradingJournal(file)
    j.append(entry(0))
    // Corrupt it.
    fs.writeFileSync(file, '{"trades": [ { half')
    const read = new TradingJournal(file).read()
    expect(read.ok).toBe(false)
    if (!read.ok) expect(read.code).toBe('corrupt')
    // Appending is refused, and the corrupt file is left exactly as it was — not overwritten.
    const before = fs.readFileSync(file, 'utf8')
    const write = new TradingJournal(file).append(entry(1))
    expect(write.ok).toBe(false)
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
  })

  it('a corrupt AI-Trader journal is REPORTED, not emptied, and no write overwrites it', () => {
    const file = path.join(dir, 'ai-journal.json')
    fs.writeFileSync(file, 'not json {{{')
    const store = new SignalJournalStore(file)
    const r = store.readResult()
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.code).toBe('corrupt')
    const before = fs.readFileSync(file, 'utf8')
    expect(() => store.put({ id: 'x' } as never)).toThrow(/not valid JSON/i)
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
  })

  it('journal state survives a restart unchanged', () => {
    const file = path.join(dir, 'restart-journal.json')
    const j = new TradingJournal(file)
    j.append(entry(0)); j.append(entry(1)); j.append(entry(2))
    const before = fs.readFileSync(file, 'utf8')
    // A brand new instance over the same path stands in for a restart.
    const after = new TradingJournal(file).read()
    expect(after.ok).toBe(true)
    if (after.ok) expect(after.entries).toHaveLength(3)
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
  })

  it('the size cap archives originals rather than dropping them', () => {
    const file = path.join(dir, 'capped-journal.json')
    const j = new TradingJournal(file)
    // Fill past the cap.
    for (let i = 0; i < 1002; i++) j.append(entry(i))
    const active = new TradingJournal(file).read()
    expect(active.ok).toBe(true)
    if (!active.ok) return
    expect(active.entries.length).toBeLessThanOrEqual(1000)
    // The oldest entries are not gone: they are in an archive beside the file.
    const archives = new TradingJournal(file).archives()
    expect(archives.length).toBeGreaterThan(0)
    const archived = JSON.parse(fs.readFileSync(archives[0], 'utf8')) as unknown[]
    expect(archived.length).toBeGreaterThan(0)
    // Every original is preserved across active + archives.
    let total = active.entries.length
    for (const a of archives) total += (JSON.parse(fs.readFileSync(a, 'utf8')) as unknown[]).length
    expect(total).toBe(1002)
  })

  it('the AI-Trader journal archives rather than truncating when it reaches its cap', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'aitrader', 'platform.ts'), 'utf8')
    // No silent `.slice(-2000)` / `.slice(-20_000)` remains on the write paths.
    expect(src).not.toMatch(/signals: signals\.slice\(-2000\)/)
    expect(src).not.toMatch(/revisions: \[\.\.\.revisions, revision\]\.slice\(-20_000\)/)
    // And the retention writer archives.
    expect(src).toMatch(/writeWithRetention/)
    expect(src).toMatch(/this\.archive\(movedSignals, movedRevisions\)/)
  })

  it('an atomic write leaves no temp file and replaces the file whole', () => {
    const file = path.join(dir, 'atomic.txt')
    writeAtomic(file, 'one\n')
    writeAtomic(file, 'two\n')
    expect(fs.readFileSync(file, 'utf8')).toBe('two\n')
    expect(fs.readdirSync(dir).filter(f => f.endsWith('.tmp'))).toEqual([])
  })
})

// ── the state file still fails closed after all this ─────────────────────────

describe('the state store is still fail-closed', () => {
  it('a truncated state file is corrupt, not permissive', () => {
    const store = new RiskStateStore({ file: stateFile() })
    const first = store.read()
    if (!first.ok) throw new Error('expected a state')
    store.commit({ ...first.state, halted: false })
    const good = fs.readFileSync(stateFile(), 'utf8')
    fs.writeFileSync(stateFile(), good.slice(0, good.length / 2))
    const r = store.read()
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.code).toBe('corrupt')
  })
})
