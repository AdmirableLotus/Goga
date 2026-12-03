import { describe, expect, it } from 'vitest'
import { parseSubdomainGrants, programmeSubdomainGrants, isStrictSubdomain, grantCovering } from '../subdomains'
import { decideScope } from '../scope'
import type { ProgramImport } from '../../../shared/security'

/**
 * The subdomain rule, and the defect it fixes.
 *
 * Cantina lists `https://cantina.xyz` and says, in prose, "https://cantina.xyz and its subdomains are
 * eligible for rewards." Its application is served from `bounties.cantina.xyz`. Before this, Goga
 * refused that host as "not cantina.xyz" — a wrong refusal of a host the programme explicitly
 * allows, which made the whole authenticated surface unreachable. These tests pin both halves: the
 * widening happens when the programme says it, and never when it does not.
 */

const cantinaLike = (exclusions: { category: string; details: string }[], assets: any[]): ProgramImport => ({
  id: 'p', source: 'cantina' as any, handle: 'cantina', name: 'Cantina Bug Bounty Program',
  url: 'https://bounties.cantina.xyz/cantina/bug-bounty', importedAt: '2026-12-01T00:00:00.000Z',
  policy: '', submissionState: '', offersBounties: true, assets, exclusions, skipped: [], notes: '',
} as ProgramImport)

describe('reading a subdomain grant from the programme\'s own words', () => {
  it('grants the host named just before "and its subdomains"', () => {
    const g = parseSubdomainGrants('https://cantina.xyz and its subdomains are eligible for rewards.')
    expect(g).toHaveLength(1)
    expect(g[0].host).toBe('cantina.xyz')
    expect(g[0].quote).toContain('its subdomains')
  })

  it('grants nothing when the phrase appears without a URL to attach it to', () => {
    expect(parseSubdomainGrants('All its subdomains are eligible for rewards.')).toEqual([])
  })

  it('grants nothing when a URL appears without the phrase', () => {
    expect(parseSubdomainGrants('https://cantina.xyz is eligible for rewards.')).toEqual([])
  })

  it('does not widen a URL that comes AFTER the phrase', () => {
    const g = parseSubdomainGrants('Its subdomains are eligible. See https://elsewhere.example for details.')
    expect(g).toEqual([])
  })

  it('refuses a sentence that says the host is NOT eligible, even with the subdomain phrase', () => {
    expect(parseSubdomainGrants('https://cantina.xyz and its subdomains are not eligible for rewards.')).toEqual([])
  })

  it('reads the split-apart entries the importer actually stored', () => {
    // The real store split this sentence into two entries. Rejoined, it must still be found.
    const grants = programmeSubdomainGrants({
      exclusions: [
        { category: 'Out of scope', details: 'https://cantina.xyz' },
        { category: 'Out of scope', details: 'and its subdomains are eligible for rewards.' },
      ],
    })
    expect(grants.map(g => g.host)).toEqual(['cantina.xyz'])
  })

  it('maps a www spelling to the same grant host, so both spellings are covered', () => {
    const g = parseSubdomainGrants('https://www.cantina.xyz and its subdomains are eligible for rewards')
    expect(g[0].host).toBe('cantina.xyz')
  })
})

describe('subdomain arithmetic', () => {
  it('treats a deeper host as a subdomain and the base as not one', () => {
    expect(isStrictSubdomain('bounties.cantina.xyz', 'cantina.xyz')).toBe(true)
    expect(isStrictSubdomain('a.b.cantina.xyz', 'cantina.xyz')).toBe(true)
    expect(isStrictSubdomain('cantina.xyz', 'cantina.xyz')).toBe(false)
  })

  it('never matches a lookalike that merely ends with the same letters', () => {
    expect(isStrictSubdomain('evil-cantina.xyz', 'cantina.xyz')).toBe(false)
    expect(isStrictSubdomain('cantina.xyz.evil.example', 'cantina.xyz')).toBe(false)
    expect(isStrictSubdomain('notcantina.xyz', 'cantina.xyz')).toBe(false)
  })

  it('returns the grant that covers a host, and null when none does', () => {
    const grants = [{ host: 'cantina.xyz', quote: 'q' }]
    expect(grantCovering('bounties.cantina.xyz', grants)).not.toBeNull()
    expect(grantCovering('cantina.xyz', grants)).toBeNull()
    expect(grantCovering('example.com', grants)).toBeNull()
  })
})

describe('decideScope, with the real Cantina shape', () => {
  const program = cantinaLike(
    [{ category: 'Out of scope', details: 'https://cantina.xyz' },
     { category: 'Out of scope', details: 'and its subdomains are eligible for rewards.' }],
    [
      { identifier: 'https://cantina.xyz', assetType: 'URL', eligibleForSubmission: true, eligibleForBounty: true, maxSeverity: 'critical', instruction: null },
      { identifier: 'https://cantina.security', assetType: 'URL', eligibleForSubmission: true, eligibleForBounty: true, maxSeverity: 'critical', instruction: null },
    ],
  )

  it('allows the application subdomain, and quotes the programme\'s own words', () => {
    const d = decideScope(program, 'https://bounties.cantina.xyz/cantina/bug-bounty')
    expect(d.inScope).toBe(true)
    expect(d.matchedRule).toMatch(/cantina\.xyz and its subdomains/)
    expect(d.reason).toContain('subdomains')
  })

  it('allows the api subdomain, which carries every tRPC call', () => {
    expect(decideScope(program, 'https://bounties.cantina.xyz/api/trpc/getBalance').inScope).toBe(true)
  })

  it('still refuses lookalikes and unrelated hosts', () => {
    for (const u of ['https://evil-cantina.xyz/', 'https://cantina.xyz.evil.example/', 'https://notcantina.xyz/', 'https://example.com/']) {
      expect(decideScope(program, u).inScope, u).toBe(false)
    }
  })

  it('a deny rule for a subdomain still wins over the widening', () => {
    const withDeny = cantinaLike(
      [{ category: 'Out of scope', details: 'https://cantina.xyz' },
       { category: 'Out of scope', details: 'and its subdomains are eligible for rewards.' }],
      [
        { identifier: 'https://cantina.xyz', assetType: 'URL', eligibleForSubmission: true, eligibleForBounty: true, maxSeverity: 'critical', instruction: null },
        { identifier: 'status.cantina.xyz', assetType: 'URL', eligibleForSubmission: false, eligibleForBounty: false, maxSeverity: 'none', instruction: null },
      ],
    )
    expect(decideScope(withDeny, 'https://status.cantina.xyz/').inScope).toBe(false)
    expect(decideScope(withDeny, 'https://bounties.cantina.xyz/').inScope).toBe(true)
  })

  it('widens nothing when the programme never writes the phrase', () => {
    const noPhrase = cantinaLike([], [
      { identifier: 'https://cantina.xyz', assetType: 'URL', eligibleForSubmission: true, eligibleForBounty: true, maxSeverity: 'critical', instruction: null },
    ])
    expect(decideScope(noPhrase, 'https://bounties.cantina.xyz/').inScope).toBe(false)
    expect(decideScope(noPhrase, 'https://cantina.xyz/').inScope).toBe(true)
  })
})
