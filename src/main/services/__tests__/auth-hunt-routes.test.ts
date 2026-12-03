import { describe, it, expect } from 'vitest'
import { parseAuthenticatedHuntCommand, parseHuntWriteUpCommand, parseBountyApproval, parseCoPilotBountyCommand } from '../chatRoutes'

/**
 * The sentences that drive the AUTHENTICATED hunt, and the boundary against the co-pilot run.
 *
 * These two procedures share words ("bounty", "cantina"), so the thing worth pinning is which one a
 * given sentence reaches. If an authenticated-hunt request fell through to the co-pilot run it would
 * load a URL instead of reading his account; if a co-pilot request were taken by the hunt it would
 * enumerate when he asked for a reflection probe. Both are wrong, so both directions are tested.
 */

describe('recognising the authenticated hunt', () => {
  it('takes requests that name his own signed-in account', () => {
    expect(parseAuthenticatedHuntCommand('hunt my cantina account for idor')).not.toBeNull()
    // The exact sentence that got answered by the paper-trading ledger instead of the hunt: it
    // contains "my ... account", so the hunt route MUST be checked before parseTradingCommand.
    expect(parseAuthenticatedHuntCommand('hunt in my signed-in cantina account')).not.toBeNull()
    expect(parseAuthenticatedHuntCommand('check my signed-in cantina workspace for access control bugs')).not.toBeNull()
    expect(parseAuthenticatedHuntCommand('test my cantina session for authorization problems')).not.toBeNull()
    expect(parseAuthenticatedHuntCommand('audit my cantina profile and drafts for idor')).not.toBeNull()
  })

  it('does not take a plain "do a bounty" that names a tab — that is the co-pilot run', () => {
    const t = 'do a bounty for me in my open cantina tab'
    // Either parser may see it, but it must NOT be the authenticated hunt...
    // ('tab' is not one of the account words, so the hunt declines it.)
    expect(parseAuthenticatedHuntCommand(t)).toBeNull()
    expect(parseCoPilotBountyCommand(t)).not.toBeNull()
  })

  it('does not take a report-writing request', () => {
    expect(parseAuthenticatedHuntCommand('submit a finding report for cantina in my account')).toBeNull()
  })

  it('does not take other sites, or a non-Cantina account', () => {
    expect(parseAuthenticatedHuntCommand('hunt my hackerone account for idor')).toBeNull()
    expect(parseAuthenticatedHuntCommand('check my github profile for xss')).toBeNull()
  })

  it('ignores approvals, which have their own path', () => {
    expect(parseAuthenticatedHuntCommand('approve hunt-abcdef my cantina account')).toBeNull()
  })
})

describe('recognising the write-up request', () => {
  it('takes it', () => {
    expect(parseHuntWriteUpCommand('write up my cantina hunt')).not.toBeNull()
    expect(parseHuntWriteUpCommand('make the report from the cantina hunt')).not.toBeNull()
  })
  it('does not take an approval or an unrelated report request', () => {
    expect(parseHuntWriteUpCommand('approve hunt-abcdef')).toBeNull()
    expect(parseHuntWriteUpCommand('write up a report about trading')).toBeNull()
  })
})

describe('approvals name either kind of id', () => {
  it('accepts a hunt id', () => {
    expect(parseBountyApproval('approve hunt-1a2b3c4d5e6f')).toMatchObject({ approved: true })
  })
  it('accepts a bounty id', () => {
    expect(parseBountyApproval('approve bounty-1a2b3c4d5e6f')).toMatchObject({ approved: true })
  })
  it('still refuses a bare yes with an id that is about something else', () => {
    expect(parseBountyApproval('yes but not hunt-1a2b3c4d5e6f')).toBeNull()
  })
})
