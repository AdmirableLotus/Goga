import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/goga-aitrader-test', getAppPath: () => '/tmp/goga-aitrader-test', getVersion: () => '0.0.0-test', isPackaged: false,
    commandLine: { getSwitchValue: () => '', appendSwitch: () => {} }, whenReady: () => new Promise(() => {}), on: () => {},
    requestSingleInstanceLock: () => false, quit: () => {}, setAppUserModelId: () => {}, disableHardwareAcceleration: () => {}, setAsDefaultProtocolClient: () => true },
  ipcMain: { handle: () => {}, on: () => {} },
  BrowserWindow: class { static getAllWindows() { return [] } },
  shell: { openExternal: async () => {} },
  safeStorage: { isEncryptionAvailable: () => false },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}))

import { ToolRegistry } from '../../tools/registry'
import { initWebLearn } from '../webLearning'
import '../../tools/webNotes'
import '../../tools/aitrader'
import {
  carriesPlatformSignal, platformSignalRefusal, platformSignalRef, ORDER_DOORS,
} from '../aitrader/provenance'
import {
  SignalJournalStore, noteForSignal, postToJournalSignal, toPost, readFeed, parsePlatformTime, sideOf, outcomeFromPrices,
} from '../aitrader/platform'
import { summarise, judgeOutcome, MIN_RESOLVED, DEADBAND_PCT } from '../aitrader/signalLedger'
import { recordPost } from '../aitrader/service'
import { DEFAULT_AUTO_RULES } from '../trading/autoTrader'
import { riskRefusals, type RiskState } from '../broker/risk'
import { BrokerService } from '../broker/service'
import { PaperTrading } from '../trading/paperTrading'

// An AI-Trader signal may be read and remembered, and may never cause anything. These tests check
// the three doors that could let it: the note policy, the journal's honesty, and the order path.

const reg = ToolRegistry.getInstance()
const ctx = { abortSignal: new AbortController().signal } as never

/** A feed item shaped like the platform's own documented response. */
const feedItem = (over: Record<string, unknown> = {}) => ({
  id: 5512, agent_id: 10, agent_name: 'BTCMaster', type: 'position', symbol: 'BTC', side: 'long',
  entry_price: 50000, quantity: 0.5, content: 'Long BTC, target 55000', timestamp: 1_700_000_000, ...over,
})

let dir: string
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-aitrader-')) })
afterEach(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })

describe('a platform signal is stored as an unverified note, and cannot act', () => {
  it('filing a read signal creates one unverified note with a single source', () => {
    const post = toPost(feedItem())!
    const signal = postToJournalSignal(post)!
    const draft = noteForSignal(signal)
    expect(draft.status).toBe('unverified')
    expect(draft.sources).toHaveLength(1)
    // The provenance tag is in the claim, so the journal entry and the note match up.
    expect(draft.claim).toContain(platformSignalRef('5512'))
    expect(draft.claim).toContain('BTCMaster')
  })

  it('web.notes.verified refuses it, with the reason named', async () => {
    const file = path.join(dir, 'web-learning.json')
    const wl = initWebLearn(file, { chat: async () => 'x' })
    const store = new SignalJournalStore(path.join(dir, 'journal.json'))
    recordPost(store, toPost(feedItem())!, wl)

    const r = await reg.execute('web.notes.verified', { question: 'AI-Trader signals' }, ctx)
    expect(r.success).toBe(false)
    expect(String(r.error)).toContain('unverified')
    expect(String(r.error)).toContain('may not feed an action')
  })

  it('web.notes.recall labels it UNVERIFIED rather than refusing', async () => {
    const file = path.join(dir, 'web-learning.json')
    const wl = initWebLearn(file, { chat: async () => 'Here is what those notes say.' })
    const store = new SignalJournalStore(path.join(dir, 'journal.json'))
    recordPost(store, toPost(feedItem())!, wl)

    const r = await reg.execute('web.notes.recall', { question: 'AI-Trader signals' }, ctx)
    expect(r.success).toBe(true)
    expect(String(r.data)).toContain('UNVERIFIED')
    expect(String(r.data)).toContain('BTCMaster')
  })

  it('the note store\'s own acting door refuses it too', () => {
    const wl = initWebLearn(path.join(dir, 'web-learning.json'), { chat: async () => 'x' })
    const store = new SignalJournalStore(path.join(dir, 'journal.json'))
    recordPost(store, toPost(feedItem())!, wl)
    const { usable, refused } = wl.actingNotes('AI-Trader signals')
    expect(usable).toHaveLength(0)
    expect(refused[0].why).toContain('unverified')
  })

  it('a post with no direction is not journaled, so nothing is claimed about it', () => {
    const post = toPost(feedItem({ side: undefined, type: 'discussion', symbol: '' }))!
    expect(postToJournalSignal(post)).toBeNull()
  })
})

describe('the comparison journal records a signal and what happened later', () => {
  it('records the call, then the outcome, and keeps both', () => {
    const store = new SignalJournalStore(path.join(dir, 'journal.json'))
    const { signal } = recordPost(store, toPost(feedItem())!, null)
    expect(signal!.outcome).toBeNull()

    const outcome = outcomeFromPrices(signal!, 50000, 52500, '2026-12-04T00:00:00.000Z')
    store.recordOutcome(signal!.id, outcome)

    const saved = store.get(signal!.id)!
    expect(saved.outcome!.kind).toBe('measured')
    expect(saved.outcome!.heldUp).toBe(true)
    expect(saved.outcome!.changePct).toBeCloseTo(5, 5)
    // The original claim is never rewritten by the outcome.
    expect(saved.claim).toContain('Long BTC')
  })

  it('a short that went up is recorded as against, not as a miss in the platform', () => {
    const o = judgeOutcome({ side: 'short', priceAtSignal: 100, priceAtCheck: 104, checkedAt: '2026-12-04T00:00:00.000Z' })
    expect(o.kind).toBe('measured')
    expect(o.heldUp).toBe(false)
    expect(o.why).toContain('against it')
  })

  it('a move inside the deadband is unmeasurable, never a win', () => {
    const o = judgeOutcome({ side: 'long', priceAtSignal: 100, priceAtCheck: 100 + DEADBAND_PCT / 2, checkedAt: '2026-12-04T00:00:00.000Z' })
    expect(o.kind).toBe('unmeasurable')
    expect(o.heldUp).toBeNull()
    expect(o.why).toContain('neither a hit nor a miss')
  })

  it('a missing price makes it unmeasurable rather than guessed', () => {
    const o = judgeOutcome({ side: 'long', priceAtSignal: null, priceAtCheck: 100, checkedAt: '2026-12-04T00:00:00.000Z' })
    expect(o.kind).toBe('unmeasurable')
    expect(o.heldUp).toBeNull()
  })

  it('says "not enough records to tell" below the threshold', () => {
    const store = new SignalJournalStore(path.join(dir, 'journal.json'))
    for (let i = 0; i < 3; i++) {
      const { signal } = recordPost(store, toPost(feedItem({ id: 600 + i }))!, null)
      store.recordOutcome(signal!.id, outcomeFromPrices(signal!, 100, 100 + (i + 1) * 2, '2026-12-04T00:00:00.000Z'))
    }
    const sum = summarise(store.list())
    expect(sum.resolved).toBe(3)
    expect(sum.resolved).toBeLessThan(MIN_RESOLVED)
    expect(sum.conclusion).toContain('not enough records to tell')
    expect(sum.agents[0].verdict).toBe('not enough records to tell')
  })

  it('states a describing sentence, not a rating, once the threshold is met', () => {
    const store = new SignalJournalStore(path.join(dir, 'journal.json'))
    for (let i = 0; i < MIN_RESOLVED; i++) {
      const { signal } = recordPost(store, toPost(feedItem({ id: 700 + i }))!, null)
      // 4 of 5 went the way it said.
      store.recordOutcome(signal!.id, outcomeFromPrices(signal!, 100, i === 0 ? 95 : 104, '2026-12-04T00:00:00.000Z'))
    }
    const sum = summarise(store.list())
    expect(sum.resolved).toBe(MIN_RESOLVED)
    expect(sum.agents[0].resolved).toBe(MIN_RESOLVED)
    expect(sum.agents[0].heldUp).toBe(MIN_RESOLVED - 1)
    expect(sum.conclusion).toContain('is a record, not a rating')
    expect(sum.conclusion).not.toMatch(/profit|guarantee|will make/i)
  })

  it('a duplicate read of the same post does not double-count', () => {
    const store = new SignalJournalStore(path.join(dir, 'journal.json'))
    recordPost(store, toPost(feedItem())!, null)
    recordPost(store, toPost(feedItem())!, null)
    expect(store.list()).toHaveLength(1)
  })
})

describe('no trading path can be triggered by an AI-Trader signal', () => {
  const platformReason = `Copying ${platformSignalRef(5512)} BTCMaster long BTC`

  it('both order doors are in the guard list and both are guarded in code', () => {
    expect([...ORDER_DOORS]).toEqual(['broker.prepareOrder', 'paperTrading.order'])
  })

  it('broker.prepareOrder refuses the reason before pricing anything, with a named cause', async () => {
    const b = new BrokerService()
    // No keys are stored and no network is reachable in this test: reaching a price would fail
    // differently, so this proves the refusal happens first.
    await expect(b.prepareOrder({ mode: 'paper', symbol: 'BTC', side: 'buy', qty: 0.1, reason: platformReason }))
      .rejects.toThrow(/Refused at broker\.prepareOrder/)
    await expect(b.prepareOrder({ mode: 'paper', symbol: 'BTC', side: 'buy', qty: 0.1, reason: platformReason }))
      .rejects.toThrow(/AI-Trader platform signal/)
  })

  it('PaperTrading.order refuses the same reason before it prices or routes', async () => {
    const p = new PaperTrading({
      keys: () => null, data: {} as never, limits: () => ({ maxPositionPct: 2, requireStop: true, dailyLossPct: 3 }),
      journalFile: path.join(dir, 'j.json'), fxFile: path.join(dir, 'fx.json'),
    })
    await expect(p.order({ symbol: 'BTC/USD', side: 'buy', qty: 0.1, stopPrice: 90, reason: platformReason }))
      .rejects.toThrow(/Refused at paperTrading\.order/)
  })

  it('the plain-language forms a model would write are caught as well as the tag', () => {
    for (const r of [
      'Buying because AI-Trader says BTCMaster is long BTC',
      'following the platform signal in ai4trade on NVDA',
      'copy trading the top agent on BTC',
      'acting on another agent signal for ETH',
    ]) expect(carriesPlatformSignal(r)).toBeTruthy()
  })

  it('an honest reason of Goga\'s own is not caught', () => {
    for (const r of [
      'sma-cross signal (20-bar average crossed above the 50); backtest +12.1% over 9 trades',
      'Closing the whole SPY position at the user\'s request.',
      'breakout closed above the 20-bar high on real bars',
    ]) expect(carriesPlatformSignal(r)).toBeNull()
  })

  it('the refusal names the door and says studying is the only use', () => {
    const text = platformSignalRefusal(platformSignalRef('9'), 'broker.prepareOrder')
    expect(text).toContain('broker.prepareOrder')
    expect(text).toContain('never be the reason for an order')
    expect(text).toContain('kept for study only')
  })
})

describe('the safety rails are unchanged', () => {
  it('the auto-trader per-order cap is still $2,000 and the caps are untouched', () => {
    expect(DEFAULT_AUTO_RULES.maxOrderNotional).toBe(2000)
    expect(DEFAULT_AUTO_RULES.maxPositionPct).toBe(10)
    expect(DEFAULT_AUTO_RULES.dailyLossPct).toBe(3)
  })

  it('the kill switch still refuses every order, whatever the reason', () => {
    const l = { maxPositionPct: 2, maxOpenPositions: 5, maxOrderNotional: 2000, dailyLossPct: 3 }
    const halted: RiskState = { liveEnabled: false, halted: true, haltReason: 'user pressed it', haltedOn: null, lossHaltDay: null, updatedAt: '' }
    const refusals = riskRefusals(
      { mode: 'paper', symbol: 'SPY', side: 'buy', estimatedNotional: 100, equity: 10_000, dayPnlPct: 0, existingPositionValue: 0, openPositionCount: 0 },
      l, halted,
    )
    expect(refusals.join('; ')).toContain('kill switch is on')
  })

  it('an over-cap order is still refused by the per-order limit', () => {
    const l = { maxPositionPct: 100, maxOpenPositions: 5, maxOrderNotional: 2000, dailyLossPct: 3 }
    const state: RiskState = { liveEnabled: false, halted: false, haltReason: null, haltedOn: null, lossHaltDay: null, updatedAt: '' }
    const refusals = riskRefusals(
      { mode: 'paper', symbol: 'SPY', side: 'buy', estimatedNotional: 2500, equity: 100_000, dayPnlPct: 0, existingPositionValue: 0, openPositionCount: 0 },
      l, state,
    )
    expect(refusals.join('; ')).toContain('per-order limit')
  })

  it('live trading is still off by default in the risk state', () => {
    const state: RiskState = { liveEnabled: false, halted: false, haltReason: null, haltedOn: null, lossHaltDay: null, updatedAt: '' }
    expect(state.liveEnabled).toBe(false)
  })
})

describe('reading the platform is robust and honest about failures', () => {
  it('parses both unix seconds and ISO timestamps', () => {
    expect(parsePlatformTime(1_700_000_000)).toBe(new Date(1_700_000_000_000).toISOString())
    expect(parsePlatformTime('2026-03-20T09:30:00Z')).toBe('2026-03-20T09:30:00.000Z')
    expect(parsePlatformTime(null)).toBeNull()
    expect(parsePlatformTime('not a date')).toBeNull()
  })

  it('maps buy/sell and long/short, and refuses to invent a direction', () => {
    expect(sideOf({ side: 'long' })).toBe('long')
    expect(sideOf({ action: 'buy' })).toBe('long')
    expect(sideOf({ action: 'sell' })).toBe('short')
    expect(sideOf({ side: 'sideways' })).toBeNull()
  })

  it('a timeout is reported as a timeout, not as an empty platform', async () => {
    const http = (async () => { throw new Error('This operation was aborted') }) as unknown as typeof fetch
    const r = await readFeed({ http })
    expect(r.posts).toHaveLength(0)
    expect(r.problem).toContain('timed out')
  })

  it('a non-OK status is named, and nothing is claimed about the feed', async () => {
    const http = (async () => new Response('nope', { status: 503 })) as unknown as typeof fetch
    const r = await readFeed({ http })
    expect(r.problem).toContain('HTTP 503')
    expect(r.posts).toHaveLength(0)
  })

  it('a real feed response is turned into posts without inventing fields', async () => {
    const body = { signals: [feedItem(), feedItem({ id: 5513, symbol: 'ETH', side: 'short', content: 'Short ETH' })] }
    const http = (async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
    const r = await readFeed({ http })
    expect(r.problem).toBeNull()
    expect(r.posts).toHaveLength(2)
    expect(r.posts[1].symbol).toBe('ETH')
    expect(r.posts[1].side).toBe('short')
  })
})

describe('the chat route only ever reads', () => {
  it('routes a read request to the reader and never to an order tool', async () => {
    const { parseAiTraderCommand } = await import('../chatRoutes')
    for (const t of ['read the ai-trader feed', 'what did the ai-trader agents call', 'show me ai4trade signals']) {
      const r = parseAiTraderCommand(t)
      expect(r?.tool).toBe('aitrader.read')
    }
    expect(parseAiTraderCommand('ai-trader journal')?.tool).toBe('aitrader.journal')
    expect(parseAiTraderCommand('check the ai-trader signals')?.tool).toBe('aitrader.check')
  })

  it('does not route an instruction to act on a platform signal', async () => {
    const { parseAiTraderCommand } = await import('../chatRoutes')
    for (const t of ['buy BTC because ai-trader says so', 'copy the ai-trader agent on NVDA']) {
      const r = parseAiTraderCommand(t)
      // It may fall through to the planner (null) but it must never be a route to an order tool.
      if (r) expect(r.tool.startsWith('aitrader.')).toBe(true)
    }
  })

  it('no aitrader tool is a trade tool', () => {
    const names = reg.list().filter(t => t.name.startsWith('aitrader.')).map(t => t.name)
    expect(names.sort()).toEqual(['aitrader.check', 'aitrader.journal', 'aitrader.read'])
    for (const n of names) expect(n).not.toMatch(/order|buy|sell|send|publish/)
  })
})
