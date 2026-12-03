import { describe, expect, it } from 'vitest'
import { parseBountyApproval, parseCoPilotBountyCommand, parseHackerOneHuntCommand } from '../chatRoutes'

/**
 * The HackerOne route has to be reachable from chat without swallowing the Cantina routes, and it
 * must not fire on a question about the platform.
 */
describe('routing a HackerOne programme run', () => {
  it('recognises a run on HackerOne', () => {
    expect(parseHackerOneHuntCommand('do a bounty on hackerone')).not.toBeNull()
    expect(parseHackerOneHuntCommand('work hacker one for me')).not.toBeNull()
    expect(parseHackerOneHuntCommand('run a bounty against inDrive on HackerOne')).not.toBeNull()
    expect(parseHackerOneHuntCommand('try the coinbase programme on h1')).not.toBeNull()
  })

  it('names the programme when one is named', () => {
    expect(parseHackerOneHuntCommand('do the indrive programme on hackerone')?.programme?.toLowerCase()).toBe('indrive')
    expect(parseHackerOneHuntCommand('work coupang tw on hackerone')?.programme).toBeTruthy()
    expect(parseHackerOneHuntCommand('do a bounty on hackerone')?.programme).toBeNull()
  })

  it('does not fire on a question about the platform', () => {
    expect(parseHackerOneHuntCommand('what is hackerone?')).toBeNull()
    expect(parseHackerOneHuntCommand('how does hackerone pay?')).toBeNull()
  })

  it('does not take a Cantina request, or an approval', () => {
    expect(parseHackerOneHuntCommand('do a bounty in my open cantina tab')).toBeNull()
    expect(parseHackerOneHuntCommand('approve hog-abc123 on hackerone')).toBeNull()
  })

  it('does not fire when neither the platform nor a run is present', () => {
    expect(parseHackerOneHuntCommand('hunt in my signed-in cantina account')).toBeNull()
    expect(parseHackerOneHuntCommand('')).toBeNull()
  })

  it('leaves the Cantina parsers answering their own sentences', () => {
    expect(parseCoPilotBountyCommand('do a bounty for me in my open cantina tab')).not.toBeNull()
    expect(parseHackerOneHuntCommand('do a bounty for me')).toBeNull()
  })
})

describe('an approval naming a programme check', () => {
  it('reads the programme id shape', () => {
    expect(parseBountyApproval('approve hog-abc123def456')).toEqual({ id: 'hog-abc123def456', approved: true })
    expect(parseBountyApproval('deny hog-abc123def456')).toEqual({ id: 'hog-abc123def456', approved: false })
  })

  it('still reads a Cantina hunt id', () => {
    expect(parseBountyApproval('approve hunt-abc123def456')).toMatchObject({ approved: true })
  })
})
