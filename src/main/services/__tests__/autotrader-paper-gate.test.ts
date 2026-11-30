import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { AutoTrader, DEFAULT_AUTO_RULES, type AutoTraderDeps } from '../trading/autoTrader'
import type { Bar } from '../trading/indicators'
import type { AccountView } from '../trading/paperTrading'

/**
 * Where an auto-trader order goes, and what stops it.
 *
 * The answer these tests hold down, because it is the one thing a person must be able to trust
 * about autonomous mode:
 *
 *   - the order is placed through `paperTrading().order()`, which talks to
 *     `https://paper-api.alpaca.markets/v2` and to nothing else — there is no base-URL switch in
 *     that path, and no key but the paper key;
 *   - it does NOT pass through `IntentBook` / `SingleUseGate`, so it needs no human press per
 *     order. That is what makes autonomous mode possible at all, and it is safe only because the
 *     path cannot reach live money;
 *   - the broker's kill switch and daily-loss halt DO stop it, before the round and again before
 *     each order.
 */

const dir = path.join(os.tmpdir(), `goga-autotrader-${process.pid}`)
const UNCAPPED = { ...DEFAULT_AUTO_RULES, maxOrderNotional: 1_000_000 }
afterAll(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ } })

function uptrend(n: number): Bar[] {
  return Array.from({ length: n }, (_, i) => {
    const c = 100 + i * 0.6 + 6 * Math.sin(i / 3)
    return { t: new Date(2026, 0, 1 + i).toISOString(), o: c, h: c * 1.01, l: c * 0.99, c, v: 1000 }
  })
}

/** The first length at which the strategy puts a buy on the table. */
async function signalBars(): Promise<Bar[]> {
  const { decide, emptyAutoState } = await import('../trading/autoTrader')
  const account: AccountView = { name: 'paper', equity: 100_000, cash: 90_000, dayPnlPct: 0, positions: [], openOrders: [] }
  for (let n = 120; n <= 300; n++) {
    const bars = uptrend(n)
    const r = decide({
      account, looks: [{ symbol: 'SPY', market: 'stock', bars }], state: emptyAutoState(),
      rules: { ...DEFAULT_AUTO_RULES, maxOrderNotional: 1_000_000 }, stockOpen: true, now: new Date(2026, 10, 2, 11, 0),
    })
    if (r.actions.length) return bars
  }
  throw new Error('no signal')
}

function deps(bars: Bar[], over: Partial<AutoTraderDeps> = {}): { deps: AutoTraderDeps; orders: unknown[] } {
  const orders: unknown[] = []
  fs.mkdirSync(dir, { recursive: true })
  // Each round starts from a clean state file, so a case cannot inherit another's positions.
  try { fs.rmSync(path.join(dir, 'auto-trades.json'), { force: true }) } catch { /* fresh */ }
  const account: AccountView = { name: 'Alpaca paper account', equity: 100_000, cash: 90_000, dayPnlPct: 0, positions: [], openOrders: [] }
  const d: AutoTraderDeps = {
    dir,
    enabled: () => true,
    halted: () => false,
    rules: () => UNCAPPED,
    account: async () => account,
    bars: async () => bars,
    stockOpen: async () => true,
    order: async req => { orders.push(req); return 'paper order placed' },
    close: async () => 'closed',
    onTrade: () => {},
    log: { info: () => {}, warn: () => {} },
    now: () => new Date(2026, 10, 2, 11, 0),
    ...over,
  }
  return { deps: d, orders }
}

describe('the auto-trader is paper-only and needs no human press', () => {
  it('places through the paper desk, and never through the broker gate', async () => {
    const bars = await signalBars()
    const { deps: d, orders } = deps(bars)
    const trader = new AutoTrader(d)
    const done = await trader.run()
    expect(done.length).toBeGreaterThan(0)
    expect(orders.length).toBe(done.length)
    // Every order the loop places has a stop and a target, so it cannot be a naked position.
    for (const o of orders as { stopPrice?: number; takeProfit?: number }[]) {
      expect(o.stopPrice).toBeGreaterThan(0)
      expect(o.takeProfit).toBeGreaterThan(0)
    }
  })

  it('places nothing at all when the kill switch is on', async () => {
    const bars = await signalBars()
    const { deps: d, orders } = deps(bars, { halted: () => true })
    const done = await new AutoTrader(d).run()
    expect(done).toEqual([])
    expect(orders).toEqual([])
  })

  it('places nothing after the signal when the kill switch comes on mid-round', async () => {
    const bars = await signalBars()
    let calls = 0
    // Allowed at the top of the round, on by the time the order would go.
    const { deps: d, orders } = deps(bars, { halted: () => calls++ > 0 })
    const done = await new AutoTrader(d).run()
    expect(orders).toEqual([])
    expect(done).toEqual([])
  })
})

describe('the paper endpoint is fixed in the order path', () => {
  it('paperTrading has exactly one Alpaca address, and it is the paper one', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'trading', 'paperTrading.ts'), 'utf8')
    const hosts = [...src.matchAll(/https:\/\/([a-z0-9.-]+)/g)].map(m => m[1])
    const alpacaHosts = [...new Set(hosts.filter(h => /alpaca/.test(h)))]
    expect(alpacaHosts).toEqual(['paper-api.alpaca.markets'])
    // No env switch: the address is a constant, not read from the environment or settings.
    expect(src).not.toMatch(/process\.env\.[A-Z_]*(ALPACA|BASE_URL|LIVE)/)
  })

  it('the broker client keeps live and paper on separate fixed hosts, with no env switch', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'broker', 'client.ts'), 'utf8')
    expect(src).toContain("ALPACA_PAPER_HOST = 'https://paper-api.alpaca.markets/v2'")
    expect(src).toContain("ALPACA_LIVE_HOST = 'https://api.alpaca.markets/v2'")
    expect(src).toMatch(/mode === 'live' \? ALPACA_LIVE_HOST : ALPACA_PAPER_HOST/)
    expect(src).not.toMatch(/process\.env\.[A-Z_]*(ALPACA|BASE_URL)/)
  })
})
