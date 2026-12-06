import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The order gate, tested where it actually lives.
 *
 * The bug this file guards against: a chat message "place it" after a plan sent the order
 * straight to Alpaca with no approval at all. Every one of those steps now has to pass
 * through the same single-use gate the Trading page uses, and these tests hold that line:
 *
 *   - preparing never sends
 *   - approving binds to that exact intent and can be spent once
 *   - a changed size, side or price after approval is refused
 *   - a reused or expired approval is refused
 *   - the confirmation the user reads names the real next step, not a gate that isn't there
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-broker-gate-'))

vi.mock('electron', () => ({
  app: { getPath: () => dir, getAppPath: () => dir, getVersion: () => '0.0.0-test', isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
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

// Keys are provided by the test, not read from the user's encrypted store.
vi.mock('../credentials', () => ({
  keysFor: () => ({ keyId: 'PKTESTKEY1234567890', secret: 'test-secret-value-1234567890' }),
  credentialStatus: () => ({ paper: true, live: false, encryptionAvailable: false, liveEnabled: false, halted: false, haltReason: null }),
}))

const DAY = '2026-11-30'

/** A fake Alpaca that records every order POST and answers the reads prepareOrder needs. */
function fakeAlpaca() {
  const sent: { path: string; body: Record<string, unknown> }[] = []
  const http = (async (url: string, init?: { method?: string; body?: string }) => {
    const p = new URL(url).pathname
    const method = init?.method ?? 'GET'
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } })
    if (method === 'POST' && p.endsWith('/orders')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      sent.push({ path: p, body })
      return json({ id: `ord-${sent.length}`, status: 'accepted', side: body.side, qty: body.qty ?? null, notional: body.notional ?? null, symbol: body.symbol })
    }
    if (p.endsWith('/account')) return json({ status: 'ACTIVE', currency: 'USD', equity: '100000', cash: '100000', buying_power: '100000', last_equity: '100000' })
    if (p.endsWith('/positions')) return json([])
    if (p.endsWith('/orders')) return json([])
    if (p.includes('/bars')) return json({ bars: [{ t: DAY, o: 358, h: 360, l: 355, c: 358.57, v: 1000 }] })
    return json({})
  }) as unknown as typeof fetch
  return { http, sent }
}

const { BrokerService } = await import('../service')
const { IntentBook, intentFingerprint } = await import('../intents')

function baseIntent(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: '3f2a1b4c-0000-4000-8000-000000000001',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    mode: 'paper' as const,
    symbol: 'AAPL',
    side: 'buy' as const,
    qty: 1,
    notional: 358.57,
    orderType: 'market' as const,
    limitPrice: null,
    stopPrice: 342.6,
    takeProfit: 390.51,
    estimatedPrice: 358.57,
    estimatedNotional: 358.57,
    confirmation: 'BUY 1 AAPL',
    checks: [],
    reason: 'a test order for the gate',
    ...over,
  }
}

describe('the intent gate, on its own', () => {
  it('will not spend an intent that was never approved', () => {
    const book = new IntentBook()
    book.offer(baseIntent() as never)
    const r = book.take('3f2a1b4c-0000-4000-8000-000000000001')
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/not been approved/i)
  })

  it('spends an approved intent exactly once', () => {
    const book = new IntentBook()
    book.offer(baseIntent() as never)
    expect(book.decide('3f2a1b4c-0000-4000-8000-000000000001', true).ok).toBe(true)
    expect(book.take('3f2a1b4c-0000-4000-8000-000000000001').ok).toBe(true)
    const second = book.take('3f2a1b4c-0000-4000-8000-000000000001')
    expect(second.ok).toBe(false)
    expect(second.message).toMatch(/already been sent/i)
  })

  it('refuses a reused approval', () => {
    const book = new IntentBook()
    book.offer(baseIntent() as never)
    book.decide('3f2a1b4c-0000-4000-8000-000000000001', true)
    book.take('3f2a1b4c-0000-4000-8000-000000000001')
    expect(book.decide('3f2a1b4c-0000-4000-8000-000000000001', true).ok).toBe(false)
  })

  it.each([
    ['size', { qty: 2, notional: 717.14 }],
    ['side', { side: 'sell' }],
    ['price', { takeProfit: 400 }],
    ['stop', { stopPrice: 300 }],
  ])('refuses an intent whose %s changed after approval', (_what, change) => {
    const book = new IntentBook()
    const original = baseIntent()
    const before = intentFingerprint(original as never)
    book.offer(original as never)
    const id = original.id
    book.decide(id, true)
    // Change the order that is sitting on the book, after the approval was recorded. The
    // approval is bound to the first fingerprint, so the take must refuse and send nothing.
    const held = book.peek(id)!.intent as unknown as Record<string, unknown>
    Object.assign(held, change)
    const r = book.take(id)
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/changed after you approved/i)
    expect(before).not.toBe(intentFingerprint({ ...baseIntent(), ...change } as never))
  })

  it('refuses an expired intent', () => {
    let now = 1_000_000
    const book = new IntentBook(() => now)
    book.offer(baseIntent({ expiresAt: new Date(now + 1000).toISOString() }) as never)
    book.decide('3f2a1b4c-0000-4000-8000-000000000001', true)
    now += 5_000
    const r = book.take('3f2a1b4c-0000-4000-8000-000000000001')
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/expired/i)
  })
})

describe('the broker, end to end against a fake Alpaca', () => {
  let svc: InstanceType<typeof BrokerService>
  let sent: { path: string; body: Record<string, unknown> }[]

  // A CONTROLLED TEST CLOCK. The fake Alpaca bar is stamped `DAY` (2026-11-30); the real
  // market-data freshness window (MARKET_DATA_MAX_AGE_MS) is a W-01 production safeguard and is
  // left exactly as it is. Pinning the clock to a fixed instant on the SAME day as the fixture
  // makes the bar deterministically fresh, so this test no longer depends on the real calendar
  // date. Only the system clock is faked (not timers), and it is restored after each test.
  const FIXED_NOW = Date.parse(`${DAY}T15:00:00Z`)
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(FIXED_NOW)
    const fake = fakeAlpaca()
    sent = fake.sent
    svc = new BrokerService(fake.http)
  })
  afterEach(() => { vi.useRealTimers() })

  async function prepare(over: Partial<Record<string, unknown>> = {}) {
    return svc.prepareOrder({
      mode: 'paper', symbol: 'AAPL', side: 'buy', qty: 1,
      stopPrice: 342.59, takeProfit: 390.51, reason: 'a clean one-share test order',
      ...over,
    } as never)
  }

  it('preparing an order sends nothing', async () => {
    const intent = await prepare()
    expect(intent.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(sent).toHaveLength(0)
  })

  it('sends exactly once after approval, and never without it', async () => {
    const intent = await prepare()
    const unapproved = await svc.sendOrder(intent.id)
    expect(unapproved.ok).toBe(false)
    expect(sent).toHaveLength(0)

    svc.approveIntent(intent.id, true)
    const first = await svc.sendOrder(intent.id)
    expect(first.ok).toBe(true)
    expect(sent).toHaveLength(1)
    // The bracket travels with the stock order, in cents.
    expect(sent[0].body).toMatchObject({
      symbol: 'AAPL', side: 'buy', type: 'market', qty: '1',
      order_class: 'bracket', stop_loss: { stop_price: '342.59' }, take_profit: { limit_price: '390.51' },
    })

    const second = await svc.sendOrder(intent.id)
    expect(second.ok).toBe(false)
    expect(sent).toHaveLength(1)
  })

  it('refuses a send when the kill switch went on after approval', async () => {
    const intent = await prepare()
    svc.approveIntent(intent.id, true)
    svc.killSwitch('paper', 'test halt')
    const r = await svc.sendOrder(intent.id)
    expect(r.ok).toBe(false)
    expect(sent).toHaveLength(0)
    svc.clearKillSwitch()
  })

  it('never approves an intent whose id it did not issue', async () => {
    expect(() => svc.approveIntent('00000000-0000-4000-8000-000000000000', true)).toThrow(/unknown or has expired/i)
    expect(sent).toHaveLength(0)
  })
})

describe('what the user reads', () => {
  it('rounds the stop and targets to cents, so Alpaca cannot refuse them', async () => {
    const { tradePlan } = await import('../../trading/tradePlan')
    const bars = Array.from({ length: 80 }, (_, i) => ({ t: `${DAY}`, o: 100 + i, h: 102 + i, l: 98 + i, c: 100 + i, v: 1000 }))
    const plan = tradePlan('AAPL', bars, 'buy', { equity: 100000, riskPct: 1 })
    const centsOk = (n: number) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-9
    expect(centsOk(plan.stop)).toBe(true)
    expect(plan.targets.every(t => centsOk(t.price))).toBe(true)
  })

  it('honours a stated 1-share quantity instead of risk-sizing it away', async () => {
    const { tradePlan } = await import('../../trading/tradePlan')
    const bars = Array.from({ length: 80 }, (_, i) => ({ t: `${DAY}`, o: 100 + i, h: 102 + i, l: 98 + i, c: 100 + i, v: 1000 }))
    const riskSized = tradePlan('AAPL', bars, 'buy', { equity: 100000, riskPct: 1 })
    const stated = tradePlan('AAPL', bars, 'buy', { equity: 100000, riskPct: 1, qty: 1 })
    expect(riskSized.suggestedQty).toBeGreaterThan(1)
    expect(stated.suggestedQty).toBe(1)
    expect(stated.userSized).toBe(true)
    // And it says why it differs, rather than substituting quietly.
    expect(stated.warnings.join(' ')).toMatch(/the 1 units you asked for/)
    expect(stated.readable).toMatch(/the size you asked for/)
  })

  it('names the real next step in the plan, not a gate that does not exist', async () => {
    const { tradePlan } = await import('../../trading/tradePlan')
    const bars = Array.from({ length: 80 }, (_, i) => ({ t: `${DAY}`, o: 100 + i, h: 102 + i, l: 98 + i, c: 100 + i, v: 1000 }))
    const text = tradePlan('AAPL', bars, 'buy', { equity: 100000 }).readable
    expect(text).not.toMatch(/Say "place it" to submit this exact practice trade/)
    expect(text).toMatch(/This is a PLAN only/)
    expect(text).toMatch(/Nothing reaches Alpaca until you approve that intent/)
    expect(text).toMatch(/approve that intent/)
  })
})

describe('the sentences chat acts on', () => {
  it('treats "place it" as a request to prepare, never as an approval', async () => {
    const { PLACE_IT } = await import('../../trading/intentCommands')
    expect(PLACE_IT.test('place it')).toBe(true)
    expect(PLACE_IT.test('  Submit the order.  ')).toBe(true)
    // A bare "yes" is not the press, and neither is a sentence about placing something else.
    expect(PLACE_IT.test('yes')).toBe(false)
    expect(PLACE_IT.test('place an order for TSLA')).toBe(false)
  })

  it('needs an intent id before anything counts as the approval', async () => {
    const { parseIntentApproval } = await import('../../trading/intentCommands')
    const id = '3f2a1b4c-0000-4000-8000-000000000001'
    expect(parseIntentApproval('approve it')).toBeNull()
    expect(parseIntentApproval('yes')).toBeNull()
    expect(parseIntentApproval('do it')).toBeNull()
    expect(parseIntentApproval(`approve ${id}`)).toEqual({ intentId: id, approved: true })
    expect(parseIntentApproval(`send it, intent ${id.toUpperCase()}`)).toEqual({ intentId: id, approved: true })
    expect(parseIntentApproval(`deny ${id}`)).toEqual({ intentId: id, approved: false })
    // Naming the id but asking a question is not a press.
    expect(parseIntentApproval(`what is ${id}?`)).toBeNull()
  })
})
