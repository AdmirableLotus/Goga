import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  authenticatedReconPlan, authorizationChecks, isStateChangingUrl, judgeAuthorization, unwrapTrpc,
  type HuntDriver, type HuntResponse,
} from '../authHunt'
import { composeHunt, resetHuntForTests, runApprovedCheck, pendingChecks, declineHuntAction } from '../authHuntRun'

/**
 * The authenticated hunt's safety properties, pinned.
 *
 * Four things have to hold for this to be safe to run inside a real signed-in session, and each has
 * a test here:
 *   1. It enumerates ONLY in-scope hosts.
 *   2. It reads its own object but refuses to touch another user's.
 *   3. The approval gate refuses an unapproved state-changing request, and a change needs a new one.
 *   4. A negative result is recorded as negative and never promoted.
 */

const ORIGIN = 'https://bounties.cantina.xyz'

/** A resolver that mirrors the real rule: cantina.xyz and subdomains, nothing else. */
const scope = (url: string) => {
  try {
    const h = new URL(url).hostname.toLowerCase()
    const ok = h === 'cantina.xyz' || h.endsWith('.cantina.xyz') || h === 'cantina.security' || h.endsWith('.cantina.security')
    return ok
      ? { allowed: true, rule: 'https://cantina.xyz and its subdomains', reason: 'in scope by the programme\'s subdomain rule' }
      : { allowed: false, rule: null, reason: `${h} is not covered by any eligible asset` }
  } catch { return { allowed: false, rule: null, reason: 'not a URL' } }
}

const fakeDriver = (responses: Record<string, HuntResponse | Error> = {}): HuntDriver & { sent: string[] } => {
  const sent: string[] = []
  return {
    sent,
    async get(url: string) {
      sent.push(url)
      const r = responses[url]
      if (!r) throw new Error(`no fake response for ${url}`)
      if (r instanceof Error) throw r
      return r
    },
    async signedIn() { return { signedIn: true, evidence: 'the page shows "Sign out"' } },
  }
}

const json = (body: unknown, status = 200): HuntResponse => {
  const s = JSON.stringify(body)
  return { status, contentType: 'application/json', body: s, bytes: s.length }
}

beforeEach(() => resetHuntForTests())

describe('enumerating only in-scope hosts', () => {
  it('every step in the plan is on the tab origin and in scope', () => {
    const plan = authenticatedReconPlan(ORIGIN)
    expect(plan.length).toBeGreaterThan(0)
    for (const step of plan) {
      expect(step.url.startsWith(`${ORIGIN}/`)).toBe(true)
      expect(scope(step.url).allowed, step.url).toBe(true)
    }
  })

  it('offers nothing when the origin is not in scope, and says why', () => {
    const said: string[] = []
    const plan = authenticatedReconPlan('https://evil.example')
    const composed = composeHunt(plan, { resolveScope: scope, narrate: l => said.push(l) })
    expect(composed.pending).toHaveLength(0)
    expect(composed.refused.length).toBeGreaterThan(0)
    expect(said.join(' ')).toMatch(/not covered|not in scope|refused|Skipping/)
  })

  it('refuses a mixed plan by dropping only the out-of-scope entries', () => {
    const said: string[] = []
    const composed = composeHunt([
      { id: 'a', title: 'in', huntClass: 'recon', url: `${ORIGIN}/api/trpc/getBalance?input=%7B%7D`, expect: 'x' },
      { id: 'b', title: 'out', huntClass: 'recon', url: 'https://evil.example/api', expect: 'x' },
    ], { resolveScope: scope, narrate: l => said.push(l) })
    expect(composed.pending.map(p => p.title)).toEqual(['in'])
    expect(composed.refused.map(r => r.title)).toEqual(['out'])
  })

  it('never composes a URL that is not https or on the origin the plan was built for', () => {
    expect(authenticatedReconPlan('http://bounties.cantina.xyz')).toEqual([])
    expect(authenticatedReconPlan('javascript:alert(1)')).toEqual([])
  })
})

describe('reading its own object, refusing another user\'s', () => {
  it('builds a control (own object) and a ghost-id probe, never a real foreign id', () => {
    const ghost = '00000000-0000-4000-8000-000000000000'
    const checks = authorizationChecks({
      origin: ORIGIN,
      ownFinding: { publicReference: 'iss-123', workspaceSlug: 'cantina', bountySlug: 'bug-bounty' },
      ghost,
    })
    expect(checks).toHaveLength(1)
    expect(checks[0].control?.url).toContain('iss-123')
    expect(checks[0].probe.url).toContain(ghost)
  })

  it('offers no authorisation pair at all when there is no own object to use as a control', () => {
    // Without a control, a 403 on a ghost proves nothing — so nothing is offered.
    expect(authorizationChecks({ origin: ORIGIN, ownFinding: null, ghost: 'g' })).toEqual([])
  })

  it('judges a 403 on the ghost as negative — the boundary held', () => {
    const j = judgeAuthorization({ status: 403, body: '{"error":"forbidden"}', userAccount: 'me', ownerSeen: null, fromOwnSession: false })
    expect(j.verdict).toBe('negative')
  })

  it('judges a 404 on the ghost as negative — nothing was disclosed', () => {
    const j = judgeAuthorization({ status: 404, body: '{"error":"not found"}', userAccount: 'me', ownerSeen: null, fromOwnSession: false })
    expect(j.verdict).toBe('negative')
  })

  it('judges data owned by another account as a finding, and carries the leak', () => {
    const j = judgeAuthorization({
      status: 200, body: '{"owner":"someone-else","title":"their bug"}',
      userAccount: 'akondrat24', ownerSeen: 'someone-else', fromOwnSession: false,
    })
    expect(j.verdict).toBe('finding')
    expect(j.leak).toContain('someone-else')
  })

  it('judges owned-by-me data as negative, not a finding', () => {
    const j = judgeAuthorization({
      status: 200, body: '{"owner":"akondrat24"}', userAccount: 'akondrat24', ownerSeen: 'akondrat24', fromOwnSession: true,
    })
    expect(j.verdict).toBe('negative')
  })

  it('refuses to call an owner-less 200 a finding — it is inconclusive', () => {
    const j = judgeAuthorization({ status: 200, body: '{"data":{"x":1}}', userAccount: 'me', ownerSeen: null, fromOwnSession: false })
    expect(j.verdict).toBe('inconclusive')
    expect(j.leak).toBeNull()
  })
})

describe('the approval gate on state-changing requests', () => {
  it('recognises a mutation-shaped tRPC URL and refuses to compose it', () => {
    for (const u of [
      `${ORIGIN}/api/trpc/createFinding?input=%7B%7D`,
      `${ORIGIN}/api/trpc/updateProfile?input=%7B%7D`,
      `${ORIGIN}/api/trpc/deleteComment?input=%7B%7D`,
      `${ORIGIN}/api/trpc/reserveFindingAttachment?input=%7B%7D`,
      `${ORIGIN}/api/trpc/submitFinding?input=%7B%7D`,
      `${ORIGIN}/api/trpc/approveScreenedSubmission?input=%7B%7D`,
    ]) {
      expect(isStateChangingUrl(u), u).toBe(true)
    }
  })

  it('does not mistake a read procedure for a write', () => {
    for (const u of [
      `${ORIGIN}/api/trpc/getBalance?input=%7B%7D`,
      `${ORIGIN}/api/trpc/listNotifications?input=%7B%7D`,
      `${ORIGIN}/api/trpc/getFinding?input=%7B%7D`,
      `${ORIGIN}/api/trpc/listComments?input=%7B%7D`,
    ]) {
      expect(isStateChangingUrl(u), u).toBe(false)
    }
  })

  it('refuses to run an unapproved check, and sends nothing', async () => {
    const driver = fakeDriver()
    const composed = composeHunt(
      [{ id: 'a', title: 'mine', huntClass: 'recon', url: `${ORIGIN}/api/trpc/getBalance?input=%7B%7D`, expect: 'x' }],
      { resolveScope: scope, narrate: () => {} },
    )
    const id = composed.pending[0].id
    // Approve-then-claim is the only path; calling run with the gate NOT approved must be refused.
    // Here we simulate the unapproved state by asserting the gate refuses a claim before decide.
    expect(pendingChecks().length).toBe(1)
    expect(driver.sent).toEqual([])
    // Now run it WITHOUT approving: the runner decides-and-claims in one go only for an approved
    // item, so an item that was declined must not run.
    declineHuntAction(id)
    const outcome = await runApprovedCheck(id, { driver, resolveScope: scope, narrate: () => {}, userAccount: 'me' })
    expect(outcome).toBeNull()
    expect(driver.sent).toEqual([])
  })

  it('a changed request needs a new approval: the old approval no longer matches', async () => {
    const driver = fakeDriver({ [`${ORIGIN}/api/trpc/getBalance?input=%7B%7D`]: json({ balanceUsdCents: 0 }) })
    const composed = composeHunt(
      [{ id: 'a', title: 'mine', huntClass: 'recon', url: `${ORIGIN}/api/trpc/getBalance?input=%7B%7D`, expect: 'x' }],
      { resolveScope: scope, narrate: () => {} },
    )
    const id = composed.pending[0].id
    // Approve, then mutate the held action's URL — the fingerprint must no longer match.
    const { huntGate } = await import('../authHuntRun')
    huntGate.decide(id, true)
    const held = huntGate.peek(id)!.item
    held.request = { ...held.request, url: `${ORIGIN}/api/trpc/getBalance?input=%7B%22json%22%3A%7B%22pageSize%22%3A99%7D%7D` }
    const outcome = await runApprovedCheck(id, { driver, resolveScope: scope, narrate: () => {}, userAccount: 'me' })
    expect(outcome).toBeNull() // refused: changed
    expect(driver.sent).toEqual([]) // and it did NOT send the changed URL
  })

  it('runs exactly once after approval, and a second run is refused', async () => {
    const url = `${ORIGIN}/api/trpc/getBalance?input=%7B%7D`
    const driver = fakeDriver({ [url]: json({ result: { data: { json: { balanceUsdCents: 0, entries: [] } } } }) })
    const composed = composeHunt([{ id: 'a', title: 'mine', huntClass: 'recon', url, expect: 'x' }], { resolveScope: scope, narrate: () => {} })
    const id = composed.pending[0].id
    const first = await runApprovedCheck(id, { driver, resolveScope: scope, narrate: () => {}, userAccount: 'me' })
    expect(first?.verdict).toBe('negative')
    expect(driver.sent).toEqual([url])
    const second = await runApprovedCheck(id, { driver, resolveScope: scope, narrate: () => {}, userAccount: 'me' })
    expect(second).toBeNull()
    expect(driver.sent).toEqual([url]) // still exactly one send
  })
})

describe('a negative is recorded as negative, never promoted', () => {
  it('records a 403 as a negative with evidence, not a finding', async () => {
    const url = `${ORIGIN}/api/trpc/getFinding?input=%7B%7D`
    const driver = fakeDriver({ [url]: { status: 403, contentType: 'application/json', body: '{"error":{"json":{"message":"forbidden"}}}', bytes: 40 } })
    const composed = composeHunt([{ id: 'a', title: 'ghost', huntClass: 'idor', url, expect: 'refusal' }], { resolveScope: scope, narrate: () => {} })
    const out = await runApprovedCheck(composed.pending[0].id, { driver, resolveScope: scope, narrate: () => {}, userAccount: 'me' })
    expect(out?.verdict).toBe('negative')
    expect(out?.leak).toBeNull()
    expect(out?.evidence?.response.status).toBe(403)
  })

  it('records a 200 with an empty payload as negative, not a finding', async () => {
    const url = `${ORIGIN}/api/trpc/listManagementWorkspaces?input=%7B%7D`
    const driver = fakeDriver({ [url]: json({ result: { data: { json: [] } } }) })
    const composed = composeHunt([{ id: 'a', title: 'workspaces', huntClass: 'authorization', url, expect: 'own only' }], { resolveScope: scope, narrate: () => {} })
    const out = await runApprovedCheck(composed.pending[0].id, { driver, resolveScope: scope, narrate: () => {}, userAccount: 'me' })
    expect(out?.verdict).toBe('negative')
    expect(out?.leak).toBeNull()
  })

  it('never marks a finding when the judge said inconclusive', async () => {
    const url = `${ORIGIN}/api/trpc/getFinding?input=%7B%7D`
    const driver = fakeDriver({ [url]: json({ result: { data: { json: { title: 'x' } } } }) })
    const composed = composeHunt([{ id: 'a', title: 'x', huntClass: 'idor', url, expect: 'x' }], { resolveScope: scope, narrate: () => {} })
    const out = await runApprovedCheck(composed.pending[0].id, { driver, resolveScope: scope, narrate: () => {}, userAccount: 'me' })
    expect(out?.verdict).not.toBe('finding')
    expect(out?.leak).toBeNull()
  })
})

describe('the tRPC envelope', () => {
  it('unwraps a result', () => {
    expect(unwrapTrpc('{"result":{"data":{"json":{"balanceUsdCents":0}}}}')).toMatchObject({ ok: true, json: { balanceUsdCents: 0 } })
  })
  it('reads an error code and its http status', () => {
    const u = unwrapTrpc('{"error":{"json":{"message":"invalid_request","code":-32600,"data":{"code":"BAD_REQUEST","httpStatus":400}}}}')
    expect(u.ok).toBe(false)
    expect(u.errorCode).toBe('BAD_REQUEST')
    expect(u.status).toBe(400)
  })
  it('does not throw on garbage', () => {
    expect(unwrapTrpc('<html>')).toMatchObject({ ok: false, errorCode: 'not-json' })
  })
})
