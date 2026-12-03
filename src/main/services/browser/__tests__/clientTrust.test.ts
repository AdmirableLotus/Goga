import { describe, it, expect } from 'vitest'
import {
  clientPrivilegeCheck, clientTrustChecks, crossSitePostCarries, csrfCheck, idorTestability,
  rawHtmlCheck, sessionCookies, storedXssReach, type CookieFacts,
} from '../clientTrust'

/**
 * The client-trust checks decide three things from the shipped bundle. Each test here pins the
 * boundary that matters: a missing guard is never reported as clean, and a check that cannot be
 * settled from the bundle says `inconclusive` rather than guessing.
 */

const cookie = (over: Partial<CookieFacts> = {}): CookieFacts => ({
  name: 'auth_token', sameSite: null, secure: true, httpOnly: true, ...over,
})

describe('which cookies carry the session', () => {
  it('picks the auth/session ones and ignores analytics', () => {
    const picked = sessionCookies([
      cookie({ name: 'auth_token' }),
      cookie({ name: 'user_authenticated', sameSite: 'lax' }),
      cookie({ name: 'ajs_anonymous_id', sameSite: 'lax' }),
      cookie({ name: 'analytics_session_id', sameSite: 'lax' }),
    ])
    // ajs_* are analytics with an "anonymous" id; the name still matches "session"/"auth" patterns only
    expect(picked.map(c => c.name)).toEqual(['auth_token', 'user_authenticated'])
  })

  it('reads the SameSite flag, not the value', () => {
    expect(crossSitePostCarries(cookie({ sameSite: 'None' }))).toBe('yes')
    expect(crossSitePostCarries(cookie({ sameSite: 'Lax' }))).toBe('no')
    expect(crossSitePostCarries(cookie({ sameSite: 'Strict' }))).toBe('no')
    expect(crossSitePostCarries(cookie({ sameSite: null }))).toBe('browser-default')
  })
})

describe('the CSRF check', () => {
  it('is negative when the browser withholds the cookie cross-site and there is no token', () => {
    const c = csrfCheck('function app(){}', [cookie({ sameSite: 'Lax' })])
    expect(c.verdict).toBe('negative')
    expect(c.observed).toContain('SameSite=Lax')
  })

  it('is not negative when the only cookie is SameSite=None — that is a real question, not a clean one', () => {
    const c = csrfCheck('function app(){}', [cookie({ sameSite: 'None' })])
    expect(c.verdict).toBe('inconclusive')
    // and it says why, so an interviewer can check the reasoning
    expect(c.why).toMatch(/cross-site/)
  })

  it('is negative when a token is present, whatever the cookie says', () => {
    expect(csrfCheck('headers:{"X-CSRF-Token":t}', [cookie({ sameSite: 'None' })]).verdict).toBe('negative')
  })

  it('is inconclusive, never clean, when the cookie could not be read', () => {
    expect(csrfCheck('function app(){}', []).verdict).toBe('inconclusive')
  })

  it('treats an unset SameSite as the browser default, and says so', () => {
    const c = csrfCheck('function app(){}', [cookie({ sameSite: null })])
    expect(c.verdict).toBe('negative')
    expect(c.why).toMatch(/browser default/)
  })
})

describe('the raw-HTML check', () => {
  it('is negative when the renderer skips HTML, even though the framework uses innerHTML', () => {
    const bundle = 'dangerouslySetInnerHTML dangerouslySetInnerHTML skipHtml:!0'
    expect(rawHtmlCheck(bundle).verdict).toBe('negative')
  })

  it('is inconclusive when raw HTML is allowed through markdown', () => {
    const bundle = 'remarkPlugins allowDangerousHtml:!0'
    expect(rawHtmlCheck(bundle).verdict).toBe('inconclusive')
  })
})

describe('stored XSS reachability', () => {
  it('says negative when no markdown renderer ships', () => {
    expect(storedXssReach('plain react app').verdict).toBe('negative')
  })

  it('says inconclusive, not clean, when a renderer ships', () => {
    const c = storedXssReach('components:{ReactMarkdown}')
    expect(c.verdict).toBe('inconclusive')
    expect(c.why).toMatch(/second account/)
  })
})

describe('client privilege', () => {
  it('is negative when the bundle has no admin gate', () => {
    expect(clientPrivilegeCheck('nothing here').verdict).toBe('negative')
  })

  it('is inconclusive when the client hides something by role, because the server cannot be seen', () => {
    const c = clientPrivilegeCheck('if(role==="admin"){show()}')
    expect(c.verdict).toBe('inconclusive')
    expect(c.why).toMatch(/server/)
  })
})

describe('identifier authorisation testability', () => {
  it('is testable when the account has an object of its own as a control', () => {
    expect(idorTestability(1).testable).toBe(true)
  })

  it('is not testable with no own object, and says exactly why rather than calling it clean', () => {
    const r = idorTestability(0)
    expect(r.testable).toBe(false)
    expect(r.why).toMatch(/control/)
    expect(r.why).toMatch(/not yours/)
    expect(r.why).toMatch(/untested/)
  })
})

describe('the whole set', () => {
  it('returns all four checks with a verdict each', () => {
    const all = clientTrustChecks('skipHtml:!0', [cookie({ sameSite: 'Lax' })])
    expect(all).toHaveLength(4)
    for (const c of all) expect(['finding', 'negative', 'inconclusive']).toContain(c.verdict)
  })
})
