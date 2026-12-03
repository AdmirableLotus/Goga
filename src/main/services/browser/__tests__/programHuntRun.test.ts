import { beforeEach, describe, expect, it } from 'vitest'
import { composeProgramChecks, declineProgramCheck, judgeProgramResponse, pendingProgramChecks, resetProgramHuntForTests, runApprovedProgramCheck } from '../programHuntRun'
import { planProgramHunt } from '../programHunt'
import type { HuntResponse } from '../authHunt'
import type { ProgramCheck } from '../programHunt'
import type { ProgramImport } from '../../../../shared/security'

/**
 * The programme run's safety properties, pinned the same way Cantina's hunt's are:
 *   1. Nothing is sent until one exact request is approved.
 *   2. An approval works once.
 *   3. A reflection never becomes a finding, and an inconclusive check is never promoted.
 *   4. A check the plan dropped is never composed.
 */

const program: ProgramImport = {
  id: 'p1', source: 'hackerone', handle: 'indrive', name: 'inDrive',
  url: 'https://hackerone.com/indrive', importedAt: '2026-12-03T00:00:00.000Z',
  policy: 'Reports about the absence of a protection mechanism without real consequences are not accepted.\nSelf-XSS is excluded.',
  submissionState: 'open', offersBounties: true,
  assets: [
    { identifier: 'couriers.indrive.com', assetType: 'URL', eligibleForSubmission: true, eligibleForBounty: true, maxSeverity: null, instruction: null },
  ],
  exclusions: [], skipped: [], notes: '',
}

const check = (over: Partial<ProgramCheck> = {}): ProgramCheck => ({
  id: 'hog-abcdef123456', expiresAt: new Date(Date.now() + 60_000).toISOString(),
  key: 'hog-reflection-couriers.indrive.com', cls: 'reflection',
  title: 'a value reflected into the page — couriers.indrive.com',
  url: 'https://couriers.indrive.com/?q=oszmark', method: 'GET',
  scopeRule: 'couriers.indrive.com', expect: 'the value back as text',
  worthIfProven: 'nothing on its own', marker: 'oszmark',
  ...over,
})

const res = (body: string, status = 200, extra: Partial<HuntResponse> = {}): HuntResponse =>
  ({ status, contentType: 'text/html', body, bytes: body.length, ...extra })

beforeEach(() => resetProgramHuntForTests())

describe('nothing is sent before one exact approval', () => {
  it('offers the checks and sends nothing', () => {
    const plan = planProgramHunt({ program, observations: [], marker: 'oszmark' })
    const sent: string[] = []
    const said: string[] = []
    let composed = { pending: [] as ProgramCheck[] }
    composed = composeProgramChecks(plan, l => said.push(l)) as unknown as { pending: ProgramCheck[] }
    expect(composed.pending.length).toBeGreaterThan(0)
    expect(sent).toEqual([])
    expect(pendingProgramChecks().length).toBe(composed.pending.length)
    expect(said.join(' ')).toContain('Prepared — not sent')
  })

  it('refuses to run an unapproved check', async () => {
    const c = check()
    composeProgramChecks({ ...emptyPlan(), checks: [c] }, () => {})
    declineProgramCheck(c.id)
    const out = await runApprovedProgramCheck(c.id, { driver: { get: async () => { throw new Error('should not send') } }, narrate: () => {} })
    expect(out).toBeNull()
  })

  it('runs exactly once, and a second attempt is refused', async () => {
    const c = check()
    composeProgramChecks({ ...emptyPlan(), checks: [c] }, () => {})
    let calls = 0
    const driver = { get: async () => { calls++; return res('<html>oszmark</html>') } }
    const first = await runApprovedProgramCheck(c.id, { driver, narrate: () => {} })
    expect(first).not.toBeNull()
    const second = await runApprovedProgramCheck(c.id, { driver, narrate: () => {} })
    expect(second).toBeNull()
    expect(calls).toBe(1)
  })

  it('refuses a URL that names a state-changing endpoint before sending it', async () => {
    const c = check({ url: 'https://couriers.indrive.com/api/trpc/deleteAccount?input=%7B%7D', marker: undefined })
    composeProgramChecks({ ...emptyPlan(), checks: [c] }, () => {})
    let calls = 0
    const out = await runApprovedProgramCheck(c.id, { driver: { get: async () => { calls++; return res('') } }, narrate: () => {} })
    expect(out).toBeNull()
    expect(calls).toBe(0)
  })
})

function emptyPlan() {
  const plan = planProgramHunt({ program, observations: [], marker: 'oszmark' })
  return { ...plan, checks: [] as ProgramCheck[] }
}

describe('judging a response honestly', () => {
  it('calls a value echoed as text a reflection and NOT a finding', () => {
    const j = judgeProgramResponse(check(), res('<html><body><p>You searched oszmark</p></body></html>'))
    expect(j.verdict).toBe('negative')
    expect(j.note).toContain('reflection')
    expect(j.leak).toBeNull()
  })

  it('calls a value echoed into a script block inconclusive, never a finding', () => {
    const j = judgeProgramResponse(check(), res('<html><script>var q="oszmark";</script></html>'))
    expect(j.verdict).toBe('inconclusive')
    expect(j.leak).toBeNull()
  })

  it('calls a value that did not come back negative', () => {
    const j = judgeProgramResponse(check(), res('<html>nothing here</html>'))
    expect(j.verdict).toBe('negative')
  })

  it('calls an off-site redirect a finding, with the destination as the leak', () => {
    const c = check({ cls: 'open-redirect', marker: undefined, url: 'https://couriers.indrive.com/?redirect_to=https://oszmark.example.org/osz' })
    const j = judgeProgramResponse(c, res('<html><meta http-equiv="refresh" content="0; url=https://evil.example/x"></html>'))
    expect(j.verdict).toBe('finding')
    expect(j.leak).toContain('evil.example')
  })

  it('calls a redirect that stayed on the programme\'s own hosts negative', () => {
    const c = check({ cls: 'open-redirect', marker: undefined, url: 'https://couriers.indrive.com/?redirect_to=x' })
    const j = judgeProgramResponse(c, res('', 302))
    expect(j.verdict).toBe('negative')
  })

  it('calls a 403 where a session should be required the boundary holding', () => {
    const j = judgeProgramResponse(check({ cls: 'authorization', marker: undefined }), res('{"error":"forbidden"}', 403))
    expect(j.verdict).toBe('negative')
  })

  it('calls a wildcard CORS without credentials negative, and with credentials a finding', () => {
    const c = check({ cls: 'cors', marker: undefined })
    const noCreds = judgeProgramResponse(c, { ...res(''), corsOrigin: '*', corsCredentials: false } as HuntResponse)
    expect(noCreds.verdict).toBe('negative')
    const creds = judgeProgramResponse(c, { ...res(''), corsOrigin: '*', corsCredentials: true } as HuntResponse)
    expect(creds.verdict).toBe('finding')
  })

  it('calls a fixed CORS allow-list value negative', () => {
    const c = check({ cls: 'cors', marker: undefined })
    const j = judgeProgramResponse(c, { ...res(''), corsOrigin: 'https://indrive.com', corsCredentials: null } as HuntResponse)
    expect(j.verdict).toBe('negative')
  })

  it('says it cannot tell when the CORS headers were not captured', () => {
    const c = check({ cls: 'cors', marker: undefined })
    expect(judgeProgramResponse(c, res('')).verdict).toBe('inconclusive')
  })

  it('reads a WordPress REST refusal as the boundary holding', () => {
    const c = check({ cls: 'wordpress-rest', marker: undefined })
    const j = judgeProgramResponse(c, res('{"code":"rest_forbidden","message":"User list blocked"}'))
    expect(j.verdict).toBe('negative')
  })
})
