import { describe, expect, it } from 'vitest'
import { buildWriteUp, spokenSummary } from '../huntReport'
import type { HuntOutcome, HuntAction, HuntEvidence } from '../authHunt'

/**
 * The write-up must never say more than the run observed.
 *
 * The failure this guards against is the one that would matter most in an interview: a report that
 * reads like a clean bill of health when nothing was checked, or that dresses a negative up as a
 * finding. Both are tested here against the wording, not just the structure.
 */

const action = (title: string, huntClass: HuntAction['huntClass'] = 'authorization'): HuntAction => ({
  id: 'hunt-abc123', expiresAt: new Date(Date.now() + 60_000).toISOString(),
  title, huntClass,
  request: { method: 'GET', url: 'https://bounties.cantina.xyz/api/trpc/getFinding?input=%7B%7D', authenticated: true },
  scopeRule: 'https://cantina.xyz and its subdomains', expect: 'x', worthIfProven: 'y',
})

const evidence = (status = 403): HuntEvidence => ({
  request: { method: 'GET', url: 'https://bounties.cantina.xyz/api/trpc/getFinding?input=%7B%7D', authenticated: true },
  response: { status, contentType: 'application/json', body: '{"error":"forbidden"}', bytes: 20 },
  at: new Date().toISOString(), ms: 42,
})

const base = {
  programName: 'Cantina Bug Bounty Program',
  programUrl: 'https://bounties.cantina.xyz/cantina/bug-bounty',
  scopeRule: 'cantina.xyz and its subdomains',
  account: 'akondrat24',
  generatedAt: '2026-12-03T00:00:00.000Z',
}

describe('the write-up states the outcome in its first lines', () => {
  it('says "no finding proven" when every check was negative, and says it plainly', () => {
    const outcomes: HuntOutcome[] = [
      { action: action('own finding'), evidence: evidence(200), verdict: 'negative', note: 'the control working', leak: null },
      { action: action('ghost id'), evidence: evidence(403), verdict: 'negative', note: 'refused with 403', leak: null },
    ]
    const md = buildWriteUp({ ...base, outcomes })
    expect(md).toContain('## Outcome: no finding proven')
    expect(md).toContain('No check produced evidence of a vulnerability')
    // It must not contain a findings section when there are none.
    expect(md).not.toMatch(/^## Findings$/m)
  })

  it('does not present a negative as a finding', () => {
    const outcomes: HuntOutcome[] = [
      { action: action('ghost id', 'idor'), evidence: evidence(404), verdict: 'negative', note: '404, nothing disclosed', leak: null },
    ]
    const md = buildWriteUp({ ...base, outcomes })
    expect(md).toContain('negative')
    expect(md).not.toMatch(/\*\*finding\*\*/i)
  })

  it('records an inconclusive check as inconclusive, never as a finding', () => {
    const outcomes: HuntOutcome[] = [
      { action: action('x'), evidence: evidence(302), verdict: 'inconclusive', note: 'a redirect proves nothing', leak: null },
    ]
    const md = buildWriteUp({ ...base, outcomes })
    expect(md).toContain('## Inconclusive')
    expect(md).toContain('None of them is a finding')
  })

  it('only calls it a finding when a leak is present, and rates it against Cantina\'s table', () => {
    const outcomes: HuntOutcome[] = [
      { action: action('other user\'s finding', 'authorization'), evidence: evidence(200), verdict: 'finding', note: 'owner mismatch', leak: '{"owner":"someone-else"}' },
    ]
    const md = buildWriteUp({ ...base, outcomes })
    expect(md).toContain('## Outcome: 1 finding')
    expect(md).toContain('Critical ($5,000)')
    expect(md).toContain('someone-else')
  })

  it('quotes Cantina\'s severity table verbatim', () => {
    const md = buildWriteUp({ ...base, outcomes: [{ action: action('x'), evidence: evidence(403), verdict: 'negative', note: 'n', leak: null }] })
    expect(md).toContain('$5,000')
    expect(md).toContain('$2,000')
    expect(md).toContain('unauthorized access to sensitive user data')
  })

  it('names the checks it could NOT do, so a negative is never read as "the app is clean"', () => {
    const md = buildWriteUp({ ...base, outcomes: [{ action: action('x'), evidence: evidence(403), verdict: 'negative', note: 'n', leak: null }] })
    expect(md).toContain('What this run could not test')
    expect(md).toMatch(/another researcher/i)
  })

  it('ends by stating nothing was submitted', () => {
    const md = buildWriteUp({ ...base, outcomes: [{ action: action('x'), evidence: evidence(403), verdict: 'negative', note: 'n', leak: null }] })
    expect(md).toContain('Nothing in this report was submitted')
  })
})

describe('the spoken summary', () => {
  it('says there is no finding when there is none', () => {
    const s = spokenSummary(
      [{ action: action('x'), evidence: evidence(403), verdict: 'negative', note: 'n', leak: null }],
      'Cantina Bug Bounty Program',
    )
    expect(s).toMatch(/no finding/i)
    expect(s).toContain('1')
  })
  it('says how many it proved when there are findings', () => {
    const s = spokenSummary(
      [{ action: action('x'), evidence: evidence(200), verdict: 'finding', note: 'n', leak: 'l' }],
      'Cantina Bug Bounty Program',
    )
    expect(s).toMatch(/proved 1/)
  })
})
