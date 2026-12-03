import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * The co-pilot bounty run, with no browser and no network in it.
 *
 * What is pinned: an existing Cantina tab is used and NO new tab is created; with no Cantina tab the
 * run refuses and offers one instead of opening it; the external action is refused until it is
 * approved, a changed action needs a new approval, and a page read is never reported as a finding.
 * Every one of those is a promise the run makes in words to the user, so each is checked against the
 * words as well as against the behaviour.
 */

vi.mock('../../logs', () => ({ LogService: { getInstance: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) } }))
vi.mock('../../security/store', () => ({ audit: vi.fn(), activeProgram: () => null }))

import {
  approveAndRun, bountyActionGate, candidatesFromProgram, classifyReflection, declineAction, pendingActions,
  resetBountyActionsForTests, startCoPilotRun, type BountyRunDeps, type CoPilotTabDriver,
} from '../bountyRun'
import type { BravePageRead, BraveSessionStatus } from '../braveSession'
import type { TabChoice } from '../cantinaTab'

const PROGRAM_URL = 'https://bounties.cantina.xyz/cantina/bug-bounty'

const status = (): BraveSessionStatus => ({
  state: 'open', mode: 'everyday', browserLabel: 'your everyday Brave, attached over its debugging port',
  url: PROGRAM_URL, tab: { url: PROGRAM_URL, title: 'Cantina Bounty · Cantina Bounties', openedByGoga: false },
  braveExecutable: 'C:\\Brave\\brave.exe', profileDir: '/tmp/p', debugPort: 9222,
  message: '', cardText: '', signInHint: '',
})

const choice = (): TabChoice => ({
  tab: { url: PROGRAM_URL, title: 'Cantina Bounty · Cantina Bounties', visible: true, focused: true, index: 2 },
  rule: 'the tab you have focused',
  alsoOpen: 0,
})

const read = (text: string): BravePageRead => ({
  url: PROGRAM_URL, title: 'Cantina Bounty · Cantina Bounties', text, textClipped: false, elements: [],
})

/** A driver that answers like the real session, and records what it was asked to do. */
function driver(opts: {
  hasTab?: boolean
  pageText?: string
  attachMessage?: string
} = {}) {
  const calls: string[] = []
  const visits: string[] = []
  const attach = vi.fn(async () => {
    calls.push('attachExistingTab')
    if (opts.hasTab === false) {
      return {
        ok: false, status: { ...status(), state: 'stopped' as const, tab: null }, choice: null,
        message: opts.attachMessage ?? 'Your Brave has no tab open on a Cantina host, so there is nothing to attach to.',
      }
    }
    return {
      ok: true, status: status(), choice: choice(),
      message: 'Using your tab "Cantina Bounty · Cantina Bounties" — https://bounties.cantina.xyz/cantina/bug-bounty. It is the tab you have focused.',
    }
  })
  const readOpenTab = vi.fn(async () => {
    calls.push('readOpenTab')
    return { ok: true, read: read(opts.pageText ?? `Cantina Bug Bounty Program. Scope: cantina.xyz and cantina.security and their subdomains. Critical $5,000. High $2,000. Out of scope: physical attacks, social engineering. ${'x'.repeat(400)}`), message: 'read' }
  })
  const d: CoPilotTabDriver & { calls: string[]; visits: string[] } = {
    attachExistingTab: attach,
    readOpenTab,
    visitInTab: vi.fn(async (url: string) => { visits.push(url); calls.push('visitInTab'); return { status: 200, title: 'Home', bodyText: 'hello' } }),
    currentTab: () => ({ url: PROGRAM_URL, title: 'Cantina Bounty · Cantina Bounties' }),
    calls, visits,
  }
  return d
}

function deps(d: CoPilotTabDriver, lines: string[] = [], opts: {
  allowed?: boolean
  candidates?: string[]
} = {}): BountyRunDeps {
  return {
    driver: d,
    narrate: line => lines.push(line),
    resolveScope: url => ({
      url,
      allowed: opts.allowed ?? true,
      rule: opts.allowed === false ? null : 'https://cantina.xyz',
      reason: opts.allowed === false ? `${url} is not covered by any eligible asset` : 'covered by https://cantina.xyz',
      via: opts.allowed === false ? null : 'program',
    }),
    candidates: () => opts.candidates ?? ['https://cantina.xyz', 'https://cantina.security'],
  }
}

beforeEach(() => { vi.clearAllMocks(); resetBountyActionsForTests() })

describe('attaching to the tab he already has open', () => {
  it('uses the existing Cantina tab, opens no new tab, and narrates each step', async () => {
    const d = driver()
    const lines: string[] = []
    const result = await startCoPilotRun(deps(d, lines))

    expect(d.calls[0]).toBe('attachExistingTab')
    expect(d.calls).toContain('readOpenTab')
    // The only driver calls are the ones that use the existing tab: nothing that opens one.
    expect(d.calls).not.toContain('newPage')
    expect(d.calls).not.toContain('goto')
    // Nothing was navigated before an approval: the run only reads and composes.
    expect(d.visits).toEqual([])

    // Narration: the attach, which tab and why, the page read, the scope verdict, then the stop.
    const said = lines.join('\n')
    expect(said).toMatch(/Attaching to the Brave window you already have open, not opening a new tab/i)
    expect(said).toMatch(/Cantina Bounty · Cantina Bounties/)
    expect(said).toMatch(/the tab you have focused/)
    expect(said).toMatch(/Reading the page that is already in that tab/i)
    expect(said).toMatch(/IN SCOPE/i)
    expect(said).toMatch(/stopped for your approval/i)
    expect(result.ok).toBe(true)
  })

  it('with no Cantina tab it refuses, offers to open one, and opens nothing', async () => {
    const d = driver({ hasTab: false })
    const lines: string[] = []
    const result = await startCoPilotRun(deps(d, lines))

    expect(result.ok).toBe(false)
    expect(result.action).toBeNull()
    // It stopped at the attach: no page read, no scope check, no visit.
    expect(d.calls).toEqual(['attachExistingTab'])
    expect(d.visits).toEqual([])
    expect(lines.join('\n')).toMatch(/no tab open on a Cantina host/i)
  })
})

describe('the scope check', () => {
  it('names the program rule that allows the target', async () => {
    const lines: string[] = []
    await startCoPilotRun(deps(driver(), lines))
    expect(lines.join('\n')).toMatch(/IN SCOPE — the program's rule "https:\/\/cantina\.xyz" covers it/)
  })

  it('composes nothing when every candidate is out of scope', async () => {
    const d = driver()
    const lines: string[] = []
    const result = await startCoPilotRun(deps(d, lines, { allowed: false }))
    expect(result.ok).toBe(false)
    expect(result.action).toBeNull()
    expect(d.visits).toEqual([])
    expect(Object.keys(bountyActionGate.list())).toHaveLength(0)
    expect(lines.join('\n')).toMatch(/did not prepare a request and nothing was sent/i)
  })
})

describe('approval before anything leaves the machine', () => {
  it('the composed ask carries the URL, the tab, the scope reason and what to expect', async () => {
    const result = await startCoPilotRun(deps(driver()))
    expect(result.action).not.toBeNull()
    expect(result.message).toMatch(/Waiting for your approval — nothing has been sent/i)
    expect(result.message).toContain(`GET https://cantina.xyz`)
    expect(result.message).toMatch(/In your tab: "Cantina Bounty · Cantina Bounties"/)
    expect(result.message).toMatch(/Why it is in scope: https:\/\/cantina\.xyz/)
    expect(result.message).toMatch(/What I expect to see:/)
    expect(result.message).toMatch(/nothing is loaded, nothing is sent, nothing is submitted/i)
    expect(result.message).toMatch(new RegExp(`approve ${result.action!.id}`))
  })

  it('the action does not run until it is approved, and then runs exactly once', async () => {
    const d = driver()
    const run = await startCoPilotRun(deps(d))
    const id = run.action!.id
    expect(d.visits).toEqual([])   // nothing left the machine yet

    const first = await approveAndRun(id, deps(d))
    expect(first.ok).toBe(true)
    expect(first.sent).toBe(true)
    // The one request carries exactly one value: the marker, in the q parameter.
    expect(d.visits).toHaveLength(1)
    expect(d.visits[0]).toBe(run.action!.url)
    expect(d.visits[0]).toContain(`q=${run.action!.marker}`)

    const second = await approveAndRun(id, deps(d))
    expect(second.ok).toBe(false)
    expect(second.sent).toBe(false)
    expect(d.visits).toHaveLength(1)  // the second attempt sent nothing
    expect(second.message).toMatch(/already been carried out once/i)
  })

  it('a changed action needs a new approval: the old approval no longer matches', async () => {
    const d = driver()
    const run = await startCoPilotRun(deps(d))
    const held = bountyActionGate.peek(run.action!.id)!.item

    // Approve the action as it was shown.
    bountyActionGate.decide(held.id, true)
    // Then the target changes before it runs — exactly the case a fingerprint must catch.
    held.url = 'https://cantina.xyz/somewhere-else'

    const result = await approveAndRun(held.id, deps(d))
    expect(result.ok).toBe(false)
    expect(result.sent).toBe(false)
    expect(d.visits).toEqual([])
    expect(result.message).toMatch(/changed after you approved it/i)
  })

  it('the gate itself refuses an unapproved action, so no path runs one without his words', async () => {
    const d = driver()
    const run = await startCoPilotRun(deps(d))
    // The only route that runs an action is approveAndRun, which is reached from parsing his
    // approval. The gate under it will not spend an item nobody approved:
    expect(bountyActionGate.peek(run.action!.id)?.approved).toBe(false)
    const direct = bountyActionGate.claim(run.action!.id)
    expect(direct.ok).toBe(false)
    expect(direct.reason).toBe('not-approved')
    expect(d.visits).toEqual([])

    declineAction(run.action!.id)
    expect(pendingActions()).toEqual([])
  })
})

describe('honesty: a reflection is not a finding', () => {
  it('a page that echoes the marker reports a reflection, no execution, and says so plainly', async () => {
    // The page comes back with the marker in its visible text — the most a page load can show.
    const d = driver()
    let echoing = ''
    d.visitInTab = vi.fn(async (url: string) => {
      echoing = url
      const marker = new URL(url).searchParams.get('q') ?? ''
      return { status: 200, title: 'Search', bodyText: `Results for ${marker} — nothing found. ${'z'.repeat(500)}` }
    })
    const run = await startCoPilotRun(deps(d))
    const result = await approveAndRun(run.action!.id, deps(d))
    expect(echoing).toContain(run.action!.marker)
    expect(result.observed?.reflected).toBe(true)
    expect(result.observed?.executed).toBe(false)
    expect(result.message).toMatch(/came back in the page/)
    expect(result.message).toMatch(/cannot show me script execution/i)
    expect(result.message).toMatch(/A reflection is not a finding/i)
    expect(result.message).toMatch(/Nothing was submitted and no report was written/i)
    // It must never present the reflection as a found bug.
    expect(result.message).not.toMatch(/finding[- ]confirmed|I found the bug|I have found a|confirmed finding/i)
  })

  it('a page that does not echo the marker says there is nothing here', async () => {
    const d = driver()
    const run = await startCoPilotRun(deps(d))
    const result = await approveAndRun(run.action!.id, deps(d))
    expect(result.observed?.reflected).toBe(false)
    expect(result.observed?.executed).toBe(false)
    expect(result.message).toMatch(/did not come back in the page at all/)
    expect(result.message).not.toMatch(/finding[- ]confirmed|I found the bug|I have found a|confirmed finding/i)
  })

  it('a page that never shows scope wording is reported as possibly a directory page, not a program', async () => {
    const lines: string[] = []
    await startCoPilotRun(deps(driver({ pageText: 'Bounties. All bounties. Loading.' }), lines))
    expect(lines.join('\n')).toMatch(/may be a directory page rather than a program page/i)
  })
})

describe('the probe the approval covers', () => {
  it('carries one unique marker in one parameter, and a fresh marker each run', async () => {
    const a = await startCoPilotRun(deps(driver()))
    const b = await startCoPilotRun(deps(driver()))
    expect(a.action!.marker).toMatch(/^osz[0-9a-f]{8}$/)
    expect(a.action!.marker).not.toBe(b.action!.marker)
    expect(new URL(a.action!.url).searchParams.get('q')).toBe(a.action!.marker)
    // The address is still the in-scope host; the marker adds a parameter, it does not move it.
    expect(new URL(a.action!.url).hostname).toBe('cantina.xyz')
  })

  it('says in the ask which value is being sent, so nothing unexpected leaves', async () => {
    const result = await startCoPilotRun(deps(driver()))
    expect(result.message).toContain(`The only value I am sending is the marker "${result.action!.marker}"`)
    expect(result.message).toMatch(/in the q parameter/i)
  })

  it('classifies where a marker came back, and never calls a script payload an execution', () => {
    expect(classifyReflection('Results for oszabcdef12 here', 'oszabcdef12'))
      .toEqual({ found: true, inVisibleText: true })
    // Only inside a <script> payload: found, but not in the markup a browser renders.
    expect(classifyReflection('<html><script>self.x.push(["q","oszabcdef12"])</script><p>Results</p></html>', 'oszabcdef12'))
      .toEqual({ found: true, inVisibleText: false })
    // In the markup as well: that is the case worth looking at.
    expect(classifyReflection('<p>oszabcdef12</p><script>["oszabcdef12"]</script>', 'oszabcdef12'))
      .toEqual({ found: true, inVisibleText: true })
    expect(classifyReflection('nothing here', 'oszabcdef12'))
      .toEqual({ found: false, inVisibleText: false })
  })
})

describe('candidates from the active program', () => {
  it('takes eligible, non-wildcard https assets and skips the rest', () => {
    const urls = candidatesFromProgram({
      assets: [
        { identifier: 'https://cantina.xyz', eligibleForSubmission: true },
        { identifier: 'cantina.security', eligibleForSubmission: true },
        { identifier: '*.cantina.xyz', eligibleForSubmission: true },
        { identifier: 'https://not-ours.example', eligibleForSubmission: false },
      ],
    })
    expect(urls).toEqual(['https://cantina.xyz', 'https://cantina.security'])
  })

  it('an empty or missing program gives no candidates rather than a guess', () => {
    expect(candidatesFromProgram(null)).toEqual([])
    expect(candidatesFromProgram({ assets: [] })).toEqual([])
  })
})
