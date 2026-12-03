import { describe, it, expect } from 'vitest'
import { parseBountyApproval, parseCoPilotBountyCommand } from '../chatRoutes'

/**
 * The two sentences that drive the co-pilot run, parsed with no browser and no model.
 *
 * The reason these are pinned: an approval is the only thing that lets the run load a page, so the
 * words that count as one must be exactly the words about THIS action — not a "yes" that happens to
 * appear in a longer sentence about something else.
 */

describe('starting the co-pilot run', () => {
  it('recognises the requests about his own open Cantina tab', () => {
    expect(parseCoPilotBountyCommand('do a bounty for me in my open cantina tab')).not.toBeNull()
    expect(parseCoPilotBountyCommand('work the Cantina bug bounty in my Brave tab')).not.toBeNull()
    expect(parseCoPilotBountyCommand('hunt a bounty on cantina in my existing tab')).not.toBeNull()
    expect(parseCoPilotBountyCommand('find me a cantina bounty in my browser')).not.toBeNull()
  })

  it('does not take unrelated Cantina questions or other sites', () => {
    expect(parseCoPilotBountyCommand('what is in your security store for cantina')).toBeNull()
    expect(parseCoPilotBountyCommand('do a bounty for me on example.com in my tab')).toBeNull()
    expect(parseCoPilotBountyCommand('is cantina.xyz in scope')).toBeNull()
    expect(parseCoPilotBountyCommand('do a bounty for me')).toBeNull()
  })
})

describe('his words about the composed action', () => {
  const id = 'bounty-1a2b3c4d5e6f'

  it('a bare "approve" or "yes" alone is not an approval when the id is named', () => {
    expect(parseBountyApproval('approve', id)).toEqual({ id, approved: true })
    expect(parseBountyApproval('go ahead', id)).toEqual({ id, approved: true })
    expect(parseBountyApproval('do it', id)).toEqual({ id, approved: true })
  })

  it('naming the id wins over a bare word, and an id alone is not a yes', () => {
    expect(parseBountyApproval(`approve ${id}`, null)).toEqual({ id, approved: true })
    expect(parseBountyApproval(id, null)).toBeNull()
  })

  it('a "yes" buried in a longer sentence about something else is not an approval', () => {
    expect(parseBountyApproval('yes that reminds me, do it tomorrow after the interview', 'bounty-abcdef123456')).toBeNull()
  })

  it('a denial drops the action, and a mixed answer is no decision at all', () => {
    expect(parseBountyApproval('deny it', id)).toEqual({ id, approved: false })
    expect(parseBountyApproval('discard', id)).toEqual({ id, approved: false })
    expect(parseBountyApproval('yes but no, cancel', id)).toBeNull()
  })

  it('with nothing waiting, there is nothing to approve', () => {
    expect(parseBountyApproval('approve', null)).toBeNull()
    expect(parseBountyApproval('go ahead', null)).toBeNull()
  })
})
