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
 * The six defects shown on `d2d1611`'s OWN API surface.
 *
 * Every import here exists at d2d1611, so this file runs there. Each test asserts the behaviour
 * the fix delivers; on d2d1611 each one FAILS for a real reason, and after the fix each passes.
 * That is the "fails before the fix" evidence, per defect, rather than an import error.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-base-defects-'))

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
const { useRiskStateFile, riskStateStore } = await import('../broker/risk')
const { finalRiskRefusals } = await import('../risk/orders')
const { SignalJournalStore } = await import('../aitrader/platform')
const { PaperTrading } = await import('../trading/paperTrading')

beforeEach(() => {
  for (const f of fs.readdirSync(dir)) { try { fs.rmSync(path.join(dir, f), { recursive: true, force: true }) } catch { /* fresh */ } }
  useRiskStateFile(stateFile())
  riskStateStore().read()
})

afterEach(() => { /* keep dd */ })

const LIMITS = { maxPositionPct: 10, maxOpenPositions: 5, maxOrderNotional: 2000, dailyLossPct: 3 }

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

/** A fake Alpaca. Answers only; nothing leaves the process. */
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

describe('DEFECT 1 — per-symbol exposure must count working orders as well as the held position', () => {
  it('a second order on a symbol that already has a working buy is refused', () => {
    // $9,000 held + $700 working + $700 this = $10,400 against a $10,000 (10%) cap.
    // On d2d1611 the working buy is not counted, so $9,700 passes when it must not.
    const r = finalRiskRefusals(base({
      notional: 700,
      positions: [{ symbol: 'AAPL', value: 9000 }],
      openOrderNotional: 700,
      openOrders: [{ symbol: 'AAPL', side: 'buy', notional: 700 }],
    }) as never)
    expect(r.join(' ')).toMatch(/per-position limit/)
  })
})

describe('DEFECT 2 — a NaN or stale risk input must be refused by name', () => {
  it('a NaN equity is refused, not treated as a missing-and-fine account', () => {
    const r = finalRiskRefusals(base({ equity: Number.NaN }) as never)
    expect(r.join(' ')).toMatch(/equity is not a number/)
  })

  it('a stale account snapshot is refused with its age', () => {
    const now = new Date('2026-12-03T12:00:00.000Z')
    const old = new Date(now.getTime() - 120_000).toISOString()
    const r = finalRiskRefusals(base({ snapshotAsOf: old, now }) as never)
    expect(r.join(' ')).toMatch(/too old to judge/)
  })
})

describe('DEFECT 3 — two interleaved orders on one symbol must not both pass', () => {
  it('exactly one of two concurrent sends on one symbol goes through', async () => {
    const { http, sent } = fakeAlpaca({ delayMs: 10, equity: 10_000 })
    const svc = new BrokerService(http)
    // Two $600 orders on a $1,000 (10% of 10k) cap. Clear the intent book between prepares so
    // each of them looks, at prepare time, like the only order in existence.
    const clear = () => { const r = riskStateStore().read(); if (r.ok) riskStateStore().commit({ ...r.state, openIntents: [] }) }
    const i1 = await svc.prepareOrder({ mode: 'paper', symbol: 'AAPL', side: 'buy', qty: 6, reason: 'first concurrent order on the same symbol' })
    clear()
    const i2 = await svc.prepareOrder({ mode: 'paper', symbol: 'AAPL', side: 'buy', qty: 6, reason: 'second concurrent order on the same symbol' })
    clear()
    svc.approveIntent(i1.id, true)
    svc.approveIntent(i2.id, true)
    const results = await Promise.all([svc.sendOrder(i1.id), svc.sendOrder(i2.id)])
    expect(sent).toHaveLength(1)
    expect(results.filter(r => r.ok)).toHaveLength(1)
  })
})

describe('DEFECT 4 — a position-reducing exit must not be blocked by a growth cap', () => {
  it('a sell that lowers an over-cap position is allowed', () => {
    // The position is ALREADY over the $10,000 cap at $12,000 (a market move did it). On d2d1611
    // the per-position check computes positionValue = heldValue for a sell, so $12,000 > $10,000
    // and the exit is REFUSED — the position is trapped and cannot be closed. The fix allows it:
    // a sell that lowers exposure is not judged by the cap that exists to stop growth.
    const exit = finalRiskRefusals(base({ side: 'sell', notional: 1_500, positions: [{ symbol: 'AAPL', value: 12_000 }] }) as never)
    expect(exit.join(' ')).not.toMatch(/per-position limit/)
  })
})

describe('DEFECT 5 — a temporary price failure must not be recorded as a permanent one', () => {
  it('a fetch failure is recorded as pending-retryable', async () => {
    const j = new SignalJournalStore(path.join(dir, 'j.json'))
    j.put({
      id: 'ai-trader-8100', platform: 'ai-trader', origin: 'platform', platformSignalId: '8100',
      agentName: 'A', agentId: null, symbol: 'ETH', side: 'long', claim: 'Long ETH',
      publishedAt: '2026-12-01T00:00:00.000Z', readAt: '2026-12-01T00:00:00.000Z',
      sourceUrl: '', entryPrice: 3000, outcome: null,
    } as never)
    const { judgeOutcome } = await import('../aitrader/signalLedger')
    const o = judgeOutcome({ side: 'long', priceAtSignal: 3000, priceAtCheck: null, checkedAt: '2026-12-02T00:00:00.000Z', priceUnavailable: 'pending' })
    expect(o.reason).toBe('pending')
    // And the record stays listable for a later run.
    j.recordOutcome('ai-trader-8100', o)
    expect(j.pending(new Date('2026-12-02T01:00:00.000Z'))).toHaveLength(1)
  })
})

describe('DEFECT 6 — a corrupt journal must be reported, not read as empty and overwritten', () => {
  it('a corrupt practice journal refuses the next write and is left intact', async () => {
    const journalFile = path.join(dir, 'practice-journal.json')
    const desk = new PaperTrading({
      keys: () => ({ keyId: 'PKT', secret: 's' }),
      data: { quote: async () => ({ symbol: 'AAPL', market: 'stock', price: 100, time: 'now', source: 'test' }) } as never,
      limits: () => ({ maxPositionPct: 10, requireStop: false, dailyLossPct: 3 }),
      journalFile, fxFile: path.join(dir, 'fx.json'),
      http: (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
    })
    fs.writeFileSync(journalFile, '{ broken')
    const before = fs.readFileSync(journalFile, 'utf8')
    // The desk must REPORT the corrupt journal, not read it as an empty one.
    // On d2d1611 there is no such method: the corrupt file reads as [] and the next trade
    // overwrites it. Here it fails closed and the file is untouched.
    const status = (desk as unknown as { journalStatus?: () => { ok: boolean } }).journalStatus
    expect(typeof status).toBe('function')
    expect(status?.().ok).toBe(false)
    expect(fs.readFileSync(journalFile, 'utf8')).toBe(before)
  })

  it('a corrupt AI-Trader journal is reported by readResult, not returned as empty', () => {
    const file = path.join(dir, 'ai-broken.json')
    fs.writeFileSync(file, 'not json {{{')
    const store = new SignalJournalStore(file) as unknown as { readResult?: () => { ok: boolean } }
    expect(typeof store.readResult).toBe('function')
    expect(store.readResult?.().ok).toBe(false)
  })
})
