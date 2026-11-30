import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The exact failure from the live app, driven through the real OrchestratorService.
 *
 * Before this fix: "prepare a paper order to buy 1 share of AAPL" produced a plan ending
 * "Say \"place it\" to submit this exact practice trade", and the next message "place it"
 * called trading.order, which POSTed to Alpaca. It was refused only by Alpaca's own
 * sub-penny validation — a clean price would have gone through with no approval at all.
 *
 * Now "place it" must PREPARE an intent and never send, and nothing may reach
 * broker.sendOrder until the user approves that exact intent id.
 */

const at = vi.hoisted(() => ({ calls: [] as { tool: string; params: Record<string, unknown> }[] }))

async function fakeExecute(tool: string, params: Record<string, unknown>) {
  at.calls.push({ tool, params })
  if (tool === 'trading.plan') {
    return { success: true, data: {
      symbol: 'AAPL', side: 'buy', entry: 358.57, stop: 342.6, riskPerUnit: 15.97, atr: 7.99,
      targets: [{ r: 1, price: 374.54 }, { r: 2, price: 390.51 }, { r: 3, price: 406.49 }],
      suggestedQty: 1, riskSizedQty: 27.4688, userSized: true, orderValue: 358.57,
      riskAmount: 15.97, riskPct: 0.02, rewardToRisk: 2, trendNote: 'up', warnings: [],
      readable: 'Trade plan — BUY AAPL\nThis is a PLAN only — nothing has been prepared and no order can be sent yet.',
    } }
  }
  if (tool === 'trading.order') {
    return { success: true, data: 'Order prepared for you to approve — NOTHING has been sent (intent 3f2a1b4c-0000-4000-8000-000000000001, expires soon).\nBUY 1 AAPL' }
  }
  if (tool === 'broker.approveIntent') return { success: true, data: 'Approved intent 3f2a1b4c-0000-4000-8000-000000000001' }
  if (tool === 'broker.sendOrder') return { success: true, data: 'Order sent.' }
  return { success: true, data: 'ok' }
}

vi.mock('../logs', () => ({ LogService: { getInstance: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) } }))
vi.mock('../settings', () => ({ SettingsService: { getInstance: () => ({ get: () => ({ primaryModel: 'local', userName: 'Fixture' }) }) } }))
vi.mock('../brain', () => ({
  BrainService: { getInstance: () => ({ getHistory: () => [], addMessage: vi.fn() }) },
}))
vi.mock('../library', () => ({ LibraryService: { getInstance: () => ({ search: () => [], add: vi.fn(), list: () => [] }) }, BOOK_STUDY_REQUEST: /(?!)/, studyReport: () => '' }))
vi.mock('../actionStore', () => ({ ActionStore: { getInstance: () => ({}) } }))
vi.mock('../localLlama', () => ({ LocalLlamaService: { getInstance: () => ({ isReady: () => false, chat: vi.fn(), getState: () => ({ status: 'ready' }) }) } }))
vi.mock('../ollamaClient', () => ({ OllamaClient: vi.fn(() => ({ chat: vi.fn(), chatWith: vi.fn(), isAvailable: vi.fn() })) }))
vi.mock('../agentLoop', () => ({ AgentLoop: { getInstance: () => ({ run: vi.fn(), getState: () => ({ status: 'idle', task: '', steps: [] }) }) } }))
vi.mock('../../adapters/desktop', () => ({ DesktopAdapter: vi.fn(() => ({})) }))
vi.mock('../../index', () => ({ getMainWindow: () => null }))
vi.mock('../../tools/registry', () => ({
  ToolRegistry: { getInstance: () => ({ execute: fakeExecute, register: vi.fn(), get: vi.fn(), has: vi.fn(() => false), list: vi.fn(() => []) }) },
  riskAtLeast: () => true,
}))

const { OrchestratorService } = await import('../orchestrator')

const user = (content: string) => ({ id: `m-${Math.random()}`, role: 'user' as const, content, timestamp: Date.now() })

describe('chat cannot send an order without the approval press', () => {
  beforeEach(() => { at.calls.length = 0 })

  it('"place it" after a plan prepares an intent and never sends', async () => {
    const o = new OrchestratorService()
    await o.process(user('prepare a paper order to buy 1 share of AAPL'))
    expect(at.calls.map(c => c.tool)).toContain('trading.plan')
    // The plan carried the stated 1-share size.
    const plan = at.calls.find(c => c.tool === 'trading.plan')!
    expect(plan.params).toMatchObject({ symbol: 'AAPL', side: 'buy', qty: 1 })

    at.calls.length = 0
    const reply = await o.process(user('place it'))
    const tools = at.calls.map(c => c.tool)
    // It prepared, and it did not send anything.
    expect(tools).toContain('trading.order')
    expect(tools).not.toContain('broker.sendOrder')
    expect(tools).not.toContain('broker.approveIntent')
    expect(reply.content).toMatch(/Nothing has been sent/)
  })

  it('a bare "yes" or "do it" never approves anything', async () => {
    const o = new OrchestratorService()
    await o.process(user('prepare a paper order to buy 1 share of AAPL'))
    at.calls.length = 0
    await o.process(user('yes'))
    await o.process(user('do it'))
    const tools = at.calls.map(c => c.tool)
    expect(tools).not.toContain('broker.approveIntent')
    expect(tools).not.toContain('broker.sendOrder')
  })

  it('naming the intent id with an approve word is the press, and it approves then sends that id', async () => {
    const o = new OrchestratorService()
    await o.process(user('prepare a paper order to buy 1 share of AAPL'))
    at.calls.length = 0
    await o.process(user('approve 3f2a1b4c-0000-4000-8000-000000000001'))
    const approve = at.calls.find(c => c.tool === 'broker.approveIntent')
    const send = at.calls.find(c => c.tool === 'broker.sendOrder')
    expect(approve?.params).toEqual({ intentId: '3f2a1b4c-0000-4000-8000-000000000001', approved: true })
    expect(send?.params).toEqual({ intentId: '3f2a1b4c-0000-4000-8000-000000000001' })
  })
})
