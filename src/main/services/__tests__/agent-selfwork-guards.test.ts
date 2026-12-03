import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ToolResult } from '../../../shared/types'

/**
 * The agent loop's own behaviour for the observed failures, driven through `run()` with a
 * mocked planner. Each test states the live symptom it prevents:
 *
 *   A. an invented tool name ("text") that killed the turn;
 *   B. "On it, My Lady." with no tool call, which ended a turn with nothing done;
 *   B2. a plan written as prose instead of a tool call, then the request being dropped;
 *   C. web.search four times, ending in a list of links instead of the work;
 *   D. two developer.start approval prompts for one request.
 *
 * The hardcoded first-step shortcuts are disabled here so the planner drives every step; they
 * have their own tests.
 */

const boundary = vi.hoisted(() => ({
  execute: vi.fn(),
  verify: vi.fn(),
  approvalRequired: [] as { id: string; type: string }[],
  actionUpdates: [] as { id: string; status?: string }[],
}))

const KNOWN = new Set([
  'web.search', 'web.fetch', 'selfwork.search', 'selfwork.read', 'selfwork.apply',
  'developer.start', 'browser.goto', 'browser.readPage',
])

vi.mock('../logs', () => ({ LogService: { getInstance: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) } }))
vi.mock('../settings', () => ({ SettingsService: { getInstance: () => ({ get: () => ({ agentMaxSteps: 20 }) }) } }))
vi.mock('../brain', () => ({ BrainService: { getInstance: () => ({ getRelevantFacts: () => [], findRelevantFacts: async () => [] }) } }))
vi.mock('../actionStore', () => ({
  ActionStore: { getInstance: () => ({ stopAll: vi.fn(), add: vi.fn(), approve: vi.fn(), reject: vi.fn(), get: vi.fn() }) },
}))
vi.mock('../localLlama', () => ({ LocalLlamaService: { getInstance: () => ({}) } }))
vi.mock('../ollamaClient', () => ({ OllamaClient: vi.fn(() => ({})) }))
vi.mock('../taskMemory', () => ({ TaskMemoryService: { getInstance: () => ({ findRelevant: () => [], save_pattern: vi.fn() }) } }))
vi.mock('../authorization', () => ({
  AuthorizationService: {
    getInstance: () => ({
      evaluateAndLog: (def: { name: string }) => (def.name === 'developer.start' || def.name === 'selfwork.apply'
        ? { allowed: true, requiresApproval: true, reason: 'critical risk level' }
        : { allowed: true, requiresApproval: false, reason: 'read-only' }),
    }),
  },
}))
vi.mock('../verificationEngine', () => ({ VerificationEngine: { getInstance: () => ({ verify: boundary.verify }) } }))
vi.mock('../gapJournal', () => ({ gapJournal: () => undefined, gapFromAgentEnd: () => null }))
vi.mock('../../adapters/desktop', () => ({
  DesktopAdapter: vi.fn(() => ({
    screenshot: vi.fn().mockRejectedValue(new Error('No desktop in unit test')),
    activeWindow: vi.fn().mockResolvedValue({ owner: 'fixture' }),
  })),
}))
// Capture what the loop puts in front of the user as approval prompts, and as withdrawals.
vi.mock('../../index', () => ({
  getMainWindow: () => ({
    webContents: {
      send: (channel: string, payload: { id: string; type?: string; status?: string }) => {
        if (channel === 'action:approval-required') boundary.approvalRequired.push({ id: payload.id, type: String(payload.type) })
        if (channel === 'action:update') boundary.actionUpdates.push({ id: payload.id, status: payload.status })
      },
    },
  }),
}))
vi.mock('../../tools/registry', () => ({
  ToolRegistry: {
    getInstance: () => ({
      get: (name: string) => (KNOWN.has(name)
        ? { definition: { name, riskLevel: name === 'developer.start' || name === 'selfwork.apply' ? 'critical' : 'low' } }
        : undefined),
      execute: boundary.execute,
      list: () => [...KNOWN].map(name => ({ name })),
    }),
  },
}))

import { AgentLoop } from '../agentLoop'
import { MAX_DESCRIBED_INSTEAD_OF_ACTED, MAX_EMPTY_STEP_RETRIES, MAX_TOOL_NAME_RETRIES } from '../agentStepGuards'

const done = (reply: string) => ({ thought: 'finished', tool: '', params: {}, done: true, reply })

beforeEach(() => {
  boundary.execute.mockReset().mockResolvedValue({ success: true, data: {} } satisfies ToolResult)
  boundary.verify.mockReset()
  boundary.approvalRequired.length = 0
  boundary.actionUpdates.length = 0
  // The planner drives every step in these tests.
  vi.spyOn(AgentLoop, 'getHardcodedFirstStep').mockReturnValue(null)
  vi.spyOn(AgentLoop, 'getHardcodedFollowUp').mockReturnValue(null)
  vi.spyOn(AgentLoop, 'answerAfterRead').mockReturnValue(null)
})

/**
 * Answers each approval prompt as soon as it is shown, without patching the prompt itself —
 * so the real `requestApproval` runs and the capture in `getMainWindow().send` is genuine.
 */
function autoApprove(agent: AgentLoop, answers: boolean[] = []) {
  const original = (AgentLoop.prototype as unknown as {
    requestApproval: (c: unknown, r: string, s: AbortSignal, o?: (id: string) => void) => Promise<boolean>
  }).requestApproval
  let n = 0
  return vi.spyOn(agent as any, 'requestApproval').mockImplementation(
    async (call: unknown, reason: string, signal: AbortSignal, onOpen?: (id: string) => void) => {
      const index = n++
      return original.call(agent, call, reason, signal, (id: string) => {
        onOpen?.(id)
        const answer = answers[index] ?? true
        // The pending map is set right after onOpen returns, so answer on the next tick.
        Promise.resolve().then(() => agent.resolveApproval(id, answer))
      })
    },
  )
}

describe('A. an invented tool name is retried, not fatal', () => {
  it('retries once with the real names and finishes without surfacing the failure', async () => {
    const agent = new AgentLoop()
    const plan = vi.spyOn(agent as any, 'planNextStep')
      .mockResolvedValueOnce({ tool: 'text', thought: 'search for it', params: { query: 'x' }, done: false })
      .mockResolvedValueOnce({ tool: 'web.search', thought: 'search properly', params: { query: 'x' }, done: false })
      .mockResolvedValueOnce(done('Found it: the answer is 42.'))

    const reply = await agent.run('look up x on the web')

    expect(boundary.execute).toHaveBeenCalledTimes(1)
    expect(boundary.execute).toHaveBeenCalledWith('web.search', { query: 'x' }, expect.anything())
    expect(reply).toBe('Found it: the answer is 42.')
    // The user never sees the invented name, and the run is a success.
    expect(reply).not.toContain('"text"')
    expect(agent.getState().status).toBe('done')
    expect(plan).toHaveBeenCalledTimes(3)
    // The retry carried the feedback and the real tool names.
    const nudge = plan.mock.calls[1][6] as string
    expect(nudge).toContain('"text"')
    expect(nudge).toContain('web.search')
  })

  it('retries twice then fails cleanly, naming the invented tool and what it tried', async () => {
    const agent = new AgentLoop()
    const plan = vi.spyOn(agent as any, 'planNextStep').mockResolvedValue(
      { tool: 'text', thought: 'just talk', params: {}, done: false },
    )
    const reply = await agent.run('look up x on the web')

    expect(boundary.execute).not.toHaveBeenCalled()
    expect(agent.getState().status).toBe('error')
    expect(String(agent.getState().error)).toContain('unknown_tool: text')
    expect(reply).toContain('"text"')
    expect(reply).toMatch(/nothing ran/i)
    // A useful message: it names real tools and does not dump the whole registry.
    expect(reply).toMatch(/The real tools nearest to that are \w+\.\w+/)
    expect(reply).toContain('does not exist')
    expect(reply.length).toBeLessThan(700)
    // Two corrective replans, then it stops: three plans in total.
    expect(plan).toHaveBeenCalledTimes(1 + MAX_TOOL_NAME_RETRIES)
  })
})

describe('B. an empty step is retried instead of ending the turn', () => {
  it('retries "On it, My Lady." with an instruction to act, and keeps the request', async () => {
    const agent = new AgentLoop()
    const plan = vi.spyOn(agent as any, 'planNextStep')
      .mockResolvedValueOnce(done('On it, My Lady.'))
      .mockResolvedValueOnce({ tool: 'web.search', thought: 'search', params: { query: 'scope' }, done: false })
      .mockResolvedValueOnce(done('The scope lists two web assets.'))

    const reply = await agent.run('look up the cantina scope')

    expect(reply).toBe('The scope lists two web assets.')
    expect(boundary.execute).toHaveBeenCalledWith('web.search', { query: 'scope' }, expect.anything())
    const nudge = plan.mock.calls[1][6] as string
    expect(nudge).toContain('On it, My Lady.')
    expect(nudge).toContain('look up the cantina scope')
    expect(nudge).toMatch(/"tool"/)
  })

  it('gives up after the bound with a message that names the request, not a bare silence', async () => {
    const agent = new AgentLoop()
    vi.spyOn(agent as any, 'planNextStep').mockResolvedValue(done('On it.'))
    const reply = await agent.run('look up the cantina scope')

    expect(boundary.execute).not.toHaveBeenCalled()
    expect(agent.getState().status).toBe('error')
    expect(reply).toContain('look up the cantina scope')
    expect(MAX_EMPTY_STEP_RETRIES).toBe(2)
  })

  it('treats a valid JSON step with an empty tool as an empty step, not a dead turn', () => {
    // The live 14B, asked to call a tool it does not have, corrected itself into exactly this
    // object ("tool": ""). The parser called that a planning failure and the turn ended with
    // the "please try rephrasing" line and no reply.
    const parsed = (new AgentLoop() as unknown as { parseToolCall: (r: string) => { _emptyStep?: boolean; _planningFailed?: boolean } })
      .parseToolCall('{"thought":"I should correct this by providing a valid response.","tool":"","params":{},"done":false}')
    expect(parsed._emptyStep).toBe(true)
    expect(parsed._planningFailed).toBeUndefined()
    // A tool that is not a string is still malformed, and still gets the JSON reprompt.
    const bad = (new AgentLoop() as unknown as { parseToolCall: (r: string) => { _planningFailed?: boolean } })
      .parseToolCall('{"tool":42}')
    expect(bad._planningFailed).toBe(true)
  })
})

describe('B2. a plan written instead of a tool call is re-issued, with the URL kept', () => {
  const PLAN = ['1. Navigate to the Site', '2. Identify the Specific Page', '3. Perform XSS Testing'].join('\n')

  it('re-issues the same request and acts on it', async () => {
    const agent = new AgentLoop()
    const plan = vi.spyOn(agent as any, 'planNextStep')
      .mockResolvedValueOnce(done(PLAN))
      .mockResolvedValueOnce({ tool: 'web.search', thought: 'look it up', params: { query: 'cantina.xyz scope' }, done: false })
      .mockResolvedValueOnce(done('The site lists two bounty programmes.'))

    const task = 'https://cantina.xyz'
    const reply = await agent.run(task)

    expect(reply).toBe('The site lists two bounty programmes.')
    // The plan never became the answer.
    expect(reply).not.toContain('Perform XSS Testing')
    expect(boundary.execute).toHaveBeenCalledWith('web.search', { query: 'cantina.xyz scope' }, expect.anything())
    const nudge = plan.mock.calls[1][6] as string
    expect(nudge.startsWith(task)).toBe(true)          // the user's text is preserved
    expect(nudge).toContain('https://cantina.xyz')     // and the URL in it
    expect(nudge).toMatch(/not a request for a plan/i)
  })

  it('after the bound, names the task and the URL instead of asking the user to start over', async () => {
    const agent = new AgentLoop()
    vi.spyOn(agent as any, 'planNextStep').mockResolvedValue(done(PLAN))

    const task = 'https://bounties.cantina.xyz/cantina/bug-bounty read scope and do bounty'
    const reply = await agent.run(task)

    expect(boundary.execute).not.toHaveBeenCalled()
    expect(agent.getState().status).toBe('error')
    expect(agent.getState().error).toBe('described_not_acted')
    expect(reply).toContain(task)
    expect(reply).toContain('https://bounties.cantina.xyz/cantina/bug-bounty')
    // The exact reply that dropped the request must never come back here.
    expect(reply).not.toMatch(/What would you like me to proceed with/)
    expect(reply).not.toMatch(/Please describe the task/)
    expect(MAX_DESCRIBED_INSTEAD_OF_ACTED).toBe(2)
  })
})

describe('C. a repeated call with no progress stops and says what it was trying to do', () => {
  it('trips on an identical web.search and names the goal', async () => {
    boundary.execute.mockResolvedValue({ success: true, data: { content: '- a best-practices link' } })
    const agent = new AgentLoop()
    vi.spyOn(agent as any, 'planNextStep').mockResolvedValue(
      { tool: 'web.search', thought: 'search again', params: { query: 'grant 9dbac0d6d1ba3460' }, done: false },
    )

    const reply = await agent.run('please work grant: 9dbac0d6d1ba3460')

    // One search ran; the second identical one never did.
    expect(boundary.execute).toHaveBeenCalledTimes(1)
    expect(agent.getState().status).toBe('done')
    expect(reply).toContain('web.search')
    expect(reply).toContain('please work grant: 9dbac0d6d1ba3460')
    expect(reply).toMatch(/did not finish it/)
    // The old failure: a bare count, then a dump of links presented as the answer.
    expect(reply).not.toMatch(/kept running web\.search \(4 times\) without moving on, so I stopped/)
  })

  it('trips on the same tool called N times with slightly different arguments', async () => {
    boundary.execute.mockResolvedValue({ success: true, data: { content: 'nothing new' } })
    const agent = new AgentLoop()
    let n = 0
    vi.spyOn(agent as any, 'planNextStep').mockImplementation(async () =>
      ({ tool: 'web.search', thought: 'another angle', params: { query: `angle ${n++}` }, done: false }))

    const reply = await agent.run('please work grant: 9dbac0d6d1ba3460')

    // The lookup limit is four, so the fifth attempt trips before it runs.
    expect(boundary.execute).toHaveBeenCalledTimes(4)
    expect(agent.getState().status).toBe('done')
    expect(reply).toContain('web.search')
    expect(reply).toContain('please work grant: 9dbac0d6d1ba3460')
  })
})

describe('D. one intended action produces exactly one approval', () => {
  it('shows one prompt for developer.start and suppresses the second identical ask', async () => {
    const agent = new AgentLoop()
    boundary.execute.mockResolvedValue({ success: true, data: 'Started a plan run.' })
    const ask = autoApprove(agent)
    const sameCall = { tool: 'developer.start', thought: 'start a plan run on the retry loop', params: { task: 'fix the retry loop', mode: 'plan' }, done: false }
    vi.spyOn(agent as any, 'planNextStep')
      .mockResolvedValueOnce(sameCall)
      .mockResolvedValueOnce(sameCall)
      .mockResolvedValueOnce(done('Started the plan run.'))

    const reply = await agent.run('plan a fix for the retry loop')

    // Exactly one prompt for one intended action, and the action ran exactly once.
    expect(ask).toHaveBeenCalledTimes(1)
    expect(boundary.approvalRequired.filter(a => a.type === 'developer.start')).toHaveLength(1)
    expect(boundary.execute).toHaveBeenCalledTimes(1)
    // The repeat is answered honestly rather than re-prompted.
    expect(reply).toMatch(/developer\.start/)
  })

  it('supersedes the earlier prompt when the action changed, rather than leaving both live', async () => {
    const agent = new AgentLoop()
    boundary.execute.mockResolvedValue({ success: true, data: 'ok' })
    // Deny the first ask so the run stops; the point is what the binder did.
    autoApprove(agent, [false])
    vi.spyOn(agent as any, 'planNextStep')
      .mockResolvedValueOnce({ tool: 'developer.start', thought: 'plan A', params: { task: 'plan A', mode: 'plan' }, done: false })
      .mockResolvedValueOnce({ tool: 'developer.start', thought: 'plan B', params: { task: 'plan B', mode: 'plan' }, done: false })

    await agent.run('work on your own code')

    // One prompt was shown, it was denied, and nothing ran.
    expect(boundary.approvalRequired).toHaveLength(1)
    expect(boundary.execute).not.toHaveBeenCalled()
    expect(agent.getState().status).toBe('done')
  })

  it('withdraws the first prompt when a different action is asked for', async () => {
    const agent = new AgentLoop()
    boundary.execute.mockResolvedValue({ success: true, data: 'ok' })
    // Both prompts are approved; the second action is different from the first.
    const ask = autoApprove(agent, [true, true])
    vi.spyOn(agent as any, 'planNextStep')
      .mockResolvedValueOnce({ tool: 'developer.start', thought: 'plan A', params: { task: 'plan A', mode: 'plan' }, done: false })
      .mockResolvedValueOnce({ tool: 'developer.start', thought: 'plan B', params: { task: 'plan B', mode: 'plan' }, done: false })
      .mockResolvedValueOnce(done('Started B.'))

    await agent.run('work on your own code')

    // Two different actions legitimately get two prompts.
    expect(ask).toHaveBeenCalledTimes(2)
    expect(boundary.approvalRequired.map(a => a.type)).toEqual(['developer.start', 'developer.start'])
    // The first is withdrawn the moment the second is intended, so it is not left live.
    expect(boundary.actionUpdates.some(u => u.status === 'rejected')).toBe(true)
  })

  it('counts a selfwork.apply approval the same way, so one proposal gets one prompt', async () => {
    const agent = new AgentLoop()
    boundary.execute.mockResolvedValue({ success: true, data: 'Applied.' })
    const ask = autoApprove(agent, [true])
    const apply = { tool: 'selfwork.apply', thought: 'apply the change', params: { id: 'prop-1' }, done: false }
    vi.spyOn(agent as any, 'planNextStep')
      .mockResolvedValueOnce(apply)
      .mockResolvedValueOnce(apply)
      .mockResolvedValueOnce(done('Applied it.'))

    const reply = await agent.run('apply that patch to your own code')

    expect(ask).toHaveBeenCalledTimes(1)
    expect(boundary.approvalRequired.filter(a => a.type === 'selfwork.apply')).toHaveLength(1)
    expect(boundary.execute).toHaveBeenCalledTimes(1)
    expect(reply).toMatch(/selfwork\.apply/)
  })
})
