import { describe, expect, it } from 'vitest'
import {
  ApprovalBinder, IDENTICAL_REPEAT_LIMIT, MAX_DESCRIBED_INSTEAD_OF_ACTED, MAX_EMPTY_STEP_RETRIES,
  MAX_TOOL_NAME_RETRIES, NO_PROGRESS_LIMIT, NO_PROGRESS_LOOKUP_LIMIT,
  actOnOriginalInstruction, actionKey, checkRepeat, closestToolNames, describedNotActedFailure,
  editDistance, emptyStepFeedback, isEmptyPlan, isAcknowledgementOnly, isPlanWithoutAction,
  namesATarget, repeatReply, shouldActInsteadOfDescribing, stableParams, unknownToolFailure,
  unknownToolFeedback,
} from '../agentStepGuards'

/**
 * The four live failures in Goga's own chat, each pinned as a property of a pure helper:
 * an invented tool name, an empty step, a lookup repeated with no progress, and two approval
 * prompts for one action — plus the fifth, a plan written as prose instead of a tool call.
 */

const VALID = ['web.search', 'web.fetch', 'selfwork.search', 'selfwork.read', 'browser.goto', 'browser.readPage']

describe('A. an invented tool name', () => {
  it('names the real tools nearest the invented one, family prefix first', () => {
    // The live failure was a call named "text"; a dropped prefix is the commonest shape.
    expect(closestToolNames('search', VALID)[0]).toBe('selfwork.search')
    expect(closestToolNames('browser.goto', VALID)[0]).toBe('browser.goto')
    expect(closestToolNames('web.serch', VALID)[0]).toBe('web.search')
  })

  it('measures distance, so a misspelling is not treated as unknown', () => {
    expect(editDistance('text', 'test')).toBe(1)
    expect(editDistance('web.search', 'web.search')).toBe(0)
  })

  it('tells the model the name does not exist and lists the real ones', () => {
    const feedback = unknownToolFeedback('text', VALID)
    expect(feedback).toContain('"text"')
    expect(feedback).toContain('not one of my tools')
    expect(feedback).toContain('selfwork.read')
    expect(feedback).toMatch(/ONE JSON object/)
  })

  it('bounds the retries to a small number', () => {
    expect(MAX_TOOL_NAME_RETRIES).toBeLessThanOrEqual(2)
    expect(MAX_TOOL_NAME_RETRIES).toBeGreaterThan(0)
  })

  it('fails cleanly with a useful message after the bound, never a bare list of tools', () => {
    const message = unknownToolFailure('text', VALID, MAX_TOOL_NAME_RETRIES + 1)
    expect(message).toContain('"text"')
    expect(message).toMatch(/nothing ran/i)
    expect(message).toContain('selfwork.read')
    // It must not be the old raw dump of every registered name.
    expect(message.length).toBeLessThan(600)
  })
})

describe('B. an empty step', () => {
  it('recognises an acknowledgement standing alone', () => {
    for (const said of ['On it, My Lady.', 'ok', 'Sure!', 'Got it.', 'Working on it…', '']) {
      expect(isAcknowledgementOnly(said), said).toBe(true)
    }
  })

  it('does not mistake a real answer for an acknowledgement', () => {
    for (const said of [
      'The Cantina page lists cantina.xyz and cantina.security with bounties to $5,000.',
      'On it. I read the page and it says the scope excludes third-party subdomains.',
      'I could not open it: the browser refused to connect on port 9222.',
    ]) expect(isAcknowledgementOnly(said), said).toBe(false)
  })

  it('treats a done plan with no tool and no answer as empty, but not a page answer', () => {
    expect(isEmptyPlan({ done: true, reply: 'On it, My Lady.' })).toBe(true)
    expect(isEmptyPlan({ done: true, reply: '' })).toBe(true)
    expect(isEmptyPlan({ done: true, reply: 'On it.' }, { pageAnswerAvailable: true })).toBe(false)
    expect(isEmptyPlan({ done: true, reply: 'Here is what the page said: …' })).toBe(false)
    // A malformed plan has its own corrective reprompt in the planner, so it is not this case.
    expect(isEmptyPlan({ done: true, reply: '', _planningFailed: true })).toBe(false)
  })

  it('asks for one concrete action, with the original request still in front of the model', () => {
    const instruction = emptyStepFeedback({ said: 'On it, My Lady.', task: 'work grant: 9dbac0d6d1ba3460', stepsRan: 0 })
    expect(instruction).toContain('On it, My Lady.')
    expect(instruction).toContain('work grant: 9dbac0d6d1ba3460')
    expect(instruction).toMatch(/"tool"/)
    expect(instruction).toMatch(/Do not reply with prose/)
  })

  it('is bounded', () => {
    expect(MAX_EMPTY_STEP_RETRIES).toBeLessThanOrEqual(2)
  })
})

describe('C. a repeat with no progress', () => {
  const ran = (tool: string, params: Record<string, unknown>, success = true) => ({ tool, params, result: { success } })

  it('trips on the same tool with the same arguments already done', () => {
    const history = [ran('web.search', { query: 'best practices' })]
    expect(checkRepeat(history, 'web.search', { query: 'best practices' }))
      .toEqual({ kind: 'identical', tool: 'web.search', ran: 1 })
    expect(IDENTICAL_REPEAT_LIMIT).toBe(2)
  })

  it('ignores key order and a trailing slash, so a cosmetic difference is not a new attempt', () => {
    expect(stableParams({ a: 1, b: 'https://x.example/' })).toBe(stableParams({ b: 'https://x.example', a: 1 }))
  })

  it('trips on N identical calls even when the arguments differ slightly', () => {
    const history = [ran('web.search', { query: 'a' }), ran('web.search', { query: 'b' }), ran('web.search', { query: 'c' }), ran('web.search', { query: 'd' })]
    expect(checkRepeat(history, 'web.search', { query: 'e' }, { isLookup: true }))
      .toEqual({ kind: 'no-progress', tool: 'web.search', ran: NO_PROGRESS_LOOKUP_LIMIT })
    expect(NO_PROGRESS_LIMIT).toBeLessThan(NO_PROGRESS_LOOKUP_LIMIT)
  })

  it('trips on the same non-lookup tool N times in a row', () => {
    const history = Array.from({ length: NO_PROGRESS_LIMIT }, (_, i) => ran('computer.readScreenText', { region: i }))
    expect(checkRepeat(history, 'computer.readScreenText', { region: 99 })?.kind).toBe('no-progress')
  })

  it('does not trip when another tool ran in between', () => {
    const history = [ran('web.search', { query: 'a' }), ran('web.fetch', { url: 'https://x' }), ran('web.search', { query: 'b' })]
    expect(checkRepeat(history, 'web.search', { query: 'c' }, { isLookup: true })).toBeNull()
  })

  it('leaves a failing run to the failure-cycle guard', () => {
    const history = [ran('web.search', { query: 'a' }, false), ran('web.search', { query: 'b' }, false), ran('web.search', { query: 'c' }, false)]
    expect(checkRepeat(history, 'web.search', { query: 'd' }, { isLookup: true })).toBeNull()
  })

  it('says which tool repeated, how often, and what it was trying to do', () => {
    const message = repeatReply({
      trip: { kind: 'no-progress', tool: 'web.search', ran: 4 },
      goal: 'work grant: 9dbac0d6d1ba3460',
      whatItFound: '- a link',
    })
    expect(message).toContain('web.search')
    expect(message).toContain('4 times')
    expect(message).toContain('work grant: 9dbac0d6d1ba3460')
    expect(message).toMatch(/did not finish it/)
    // The old reply opened with a bare count and then dumped links as if they were the answer.
    expect(message).not.toMatch(/^I kept running web\.search \(4 times\) without moving on/)
  })
})

describe('D. one approval for one action', () => {
  it('lets the first prompt through and suppresses a second for the same action', () => {
    const binder = new ApprovalBinder()
    const key = actionKey('developer.start', { task: 'fix the retry', mode: 'build' })
    expect(binder.before(key)).toEqual({ ask: true, reason: 'new', supersededId: null })
    binder.opened(key, 'a1')
    binder.settled(key, true)

    // Same action, asked again: no second prompt.
    expect(binder.before(key)).toEqual({ ask: false, reason: 'already-approved', supersededId: null })
    expect(binder.prompts).toBe(1)
  })

  it('supersedes the earlier prompt when the action changed, instead of stacking', () => {
    const binder = new ApprovalBinder()
    const first = actionKey('developer.start', { task: 'plan A', mode: 'plan' })
    binder.before(first); binder.opened(first, 'p1')

    // A different task is a different action. The old prompt must not stay live beside it.
    const second = actionKey('developer.start', { task: 'plan B', mode: 'plan' })
    const decision = binder.before(second)
    expect(decision.ask).toBe(true)
    expect(decision.supersededId).toBe('p1')
    binder.opened(second, 'p2')
    expect(binder.prompts).toBe(2)
  })

  it('counts the selfwork tools the same way, since they take the same gate', () => {
    const binder = new ApprovalBinder()
    const apply = actionKey('selfwork.apply', { id: 'prop-1' })
    binder.before(apply); binder.opened(apply, 's1'); binder.settled(apply, true)
    expect(binder.before(apply).ask).toBe(false)
    // A different proposal is a different action: it asks, and withdraws the earlier prompt.
    const other = actionKey('selfwork.apply', { id: 'prop-2' })
    expect(binder.before(other)).toEqual({ ask: true, reason: 'new', supersededId: 's1' })
  })

  it('asks again after a denial, because a denial is not a standing answer', () => {
    const binder = new ApprovalBinder()
    const key = actionKey('shell.execute', { command: 'dir' })
    binder.before(key); binder.opened(key, 'x'); binder.settled(key, false)
    expect(binder.before(key).ask).toBe(true)
  })
})

describe('E. a plan written instead of a tool call', () => {
  const PLAN = [
    '1. Navigate to the Site',
    '2. Identify the Specific Page',
    '3. Perform XSS Testing',
    '4. Report the Findings',
  ].join('\n')

  it('recognises the numbered plan the model produced for a real request', () => {
    expect(isPlanWithoutAction(PLAN)).toBe(true)
    expect(isPlanWithoutAction('I have read the scope and it lists cantina.xyz with a $5,000 maximum.')).toBe(false)
    expect(isPlanWithoutAction('ok')).toBe(false)
  })

  it('treats a bare address as a request that names where to act', () => {
    expect(namesATarget('https://cantina.xyz')).toBe(true)
    expect(namesATarget('https://bounties.cantina.xyz/cantina/bug-bounty read scope and do bounty')).toBe(true)
    expect(namesATarget('what is a scope?')).toBe(false)
  })

  it('re-issues the SAME text, with an instruction to act, bounded', () => {
    const original = 'https://bounties.cantina.xyz/cantina/bug-bounty read scope and do bounty'
    const instruction = actOnOriginalInstruction(original, { attempt: 1 })
    expect(instruction.startsWith(original)).toBe(true)          // the user's words survive
    expect(instruction).toContain('https://bounties.cantina.xyz/cantina/bug-bounty')
    expect(instruction).toMatch(/not a request for a plan/i)
    expect(instruction).toMatch(/"tool"/)
    expect(instruction).toMatch(/Attempt 1 of 2/)
    expect(MAX_DESCRIBED_INSTEAD_OF_ACTED).toBeLessThanOrEqual(2)

    expect(shouldActInsteadOfDescribing({ reply: PLAN, userText: original, alreadyRetried: 0, agentBusy: false })).toBe(true)
    // Out of budget: reported, not retried forever.
    expect(shouldActInsteadOfDescribing({ reply: PLAN, userText: original, alreadyRetried: MAX_DESCRIBED_INSTEAD_OF_ACTED, agentBusy: false })).toBe(false)
    // Never while a run is in flight, and never for text with nothing to act on.
    expect(shouldActInsteadOfDescribing({ reply: PLAN, userText: original, alreadyRetried: 0, agentBusy: true })).toBe(false)
    expect(shouldActInsteadOfDescribing({ reply: PLAN, userText: 'a plan please', alreadyRetried: 0, agentBusy: false })).toBe(false)
  })

  it('names the task and the address it could not complete instead of asking the user to start over', () => {
    const original = 'https://bounties.cantina.xyz/cantina/bug-bounty read scope and do bounty'
    const failure = describedNotActedFailure({ userText: original, attempts: MAX_DESCRIBED_INSTEAD_OF_ACTED, lastReply: PLAN })
    expect(failure).toContain('could not carry this out')
    expect(failure).toContain(original)
    expect(failure).toContain('https://bounties.cantina.xyz/cantina/bug-bounty')
    // The dropped-request reply is exactly what this replaces.
    expect(failure).not.toContain('Please describe the task')
    expect(failure).not.toMatch(/What would you like me to proceed with/)
  })
})
