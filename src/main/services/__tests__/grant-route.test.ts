import { describe, expect, it } from 'vitest'
import { parseGrantCommand } from '../chatRoutes'

/**
 * "work grant: 9dbac0d6d1ba3460" was read as a research request and produced four web searches
 * and a list of best-practice links. A grant id is a real thing here — `issueGrant` in
 * `security/store.ts` mints a single-use, five-minute approval for one exact target and
 * method — so the route has to use it rather than go looking for what it might mean.
 */

const LIVE = [{ id: '9dbac0d6d1ba3460', target: 'https://bounties.cantina.xyz/search?q=goga1', method: 'GET' }]

describe('a grant id is an approval to spend, not a research topic', () => {
  it('finds the grant and names the exact target it authorizes', () => {
    const route = parseGrantCommand('please work grant: 9dbac0d6d1ba3460', LIVE)
    expect(route).not.toBeNull()
    expect(route!.grantId).toBe('9dbac0d6d1ba3460')
    expect(route!.live).toEqual({ target: 'https://bounties.cantina.xyz/search?q=goga1', method: 'GET' })
    expect(route!.intent).toContain('https://bounties.cantina.xyz/search?q=goga1')
    expect(route!.intent).toMatch(/once/)
  })

  it('accepts the other spellings of the same sentence', () => {
    for (const said of ['work grant:9dbac0d6d1ba3460', 'use the grant 9dbac0d6d1ba3460', 'grant #9dbac0d6d1ba3460']) {
      expect(parseGrantCommand(said, LIVE)?.grantId, said).toBe('9dbac0d6d1ba3460')
    }
  })

  it('says plainly when the id is not one it is holding, instead of searching the web', () => {
    const route = parseGrantCommand('please work grant: aaaa1111bbbb2222', LIVE)
    expect(route).not.toBeNull()
    expect(route!.live).toBeNull()
    expect(route!.intent).toMatch(/not one I am holding/i)
    expect(route!.intent).toMatch(/five minutes/)
    expect(route!.intent).toMatch(/Nothing was sent/)
    // A research answer would name no target and no refusal — this route must not.
    expect(route!.intent).not.toMatch(/best practice/i)
  })

  it('does not fire on a question about grants, or on text with no grant id', () => {
    expect(parseGrantCommand('what is a grant exactly?', LIVE)).toBeNull()
    expect(parseGrantCommand('read the page and tell me the scope', LIVE)).toBeNull()
  })
})
