import { describe, expect, it } from 'vitest'
import { checkUrlFor, eligibleHosts, planProgramHunt, rateLimitFrom, resolveProgramme, widestProgramme } from '../programHunt'
import { assetCovers, parseTarget } from '../../security/scope'
import type { ProgramImport } from '../../../../shared/security'

/**
 * Working an imported HackerOne programme from the STORED programme data.
 *
 * The four properties that matter, each pinned:
 *   1. The programme record is the input — no page is fetched to learn the scope.
 *   2. Every composed URL is covered by the asset that selected its host.
 *   3. A class the programme's own policy refuses never becomes a check.
 *   4. A WordPress class is not aimed at a host that is not WordPress.
 */

const INDRIVE_POLICY = [
  'inDrive is not only about ride-hailing.',
  'Automated scanning tools must be limited to 5 request per second (300 requests per minute) to one target host summing up all tools and threads running in parallel and must not exceed 5 parallel requests at the same time (5 threads).',
  'We do not initiate security investigations regarding:',
  '* Reports about the absence of a protection mechanism or non-compliance with recommendations (for example, the absence of a CSRF token) without indicating real negative consequences;',
  '* Self-XSS;',
  '* Infrastructure vulnerabilities, including: Server configuration issues (e.g., open ports, TLS versions, etc.)',
].join('\n')

const program = (over: Partial<ProgramImport> = {}): ProgramImport => ({
  id: 'p1', source: 'hackerone', handle: 'indrive', name: 'inDrive',
  url: 'https://hackerone.com/indrive', importedAt: '2026-12-03T00:00:00.000Z',
  policy: INDRIVE_POLICY, submissionState: 'open', offersBounties: true,
  assets: [
    { identifier: 'couriers.indrive.com', assetType: 'URL', eligibleForSubmission: true, eligibleForBounty: true, maxSeverity: null, instruction: null },
    { identifier: 'careers.indrive.com', assetType: 'URL', eligibleForSubmission: true, eligibleForBounty: true, maxSeverity: null, instruction: null },
    { identifier: '*.indrive.com', assetType: 'WILDCARD', eligibleForSubmission: true, eligibleForBounty: true, maxSeverity: null, instruction: null },
    { identifier: 'sinet.startup.inDriver', assetType: 'GOOGLE_PLAY_APP_ID', eligibleForSubmission: true, eligibleForBounty: true, maxSeverity: null, instruction: null },
    { identifier: 'servicos.indrive.com', assetType: 'URL', eligibleForSubmission: false, eligibleForBounty: false, maxSeverity: null, instruction: null },
  ],
  exclusions: [], skipped: [], notes: '',
  ...over,
})

describe('the store is the source of scope', () => {
  it('lists eligible web hosts only — no app ids, no wildcards, no deny rules', () => {
    const hosts = eligibleHosts(program()).map(h => h.host)
    expect(hosts.sort()).toEqual(['careers.indrive.com', 'couriers.indrive.com'])
    expect(hosts).not.toContain('sinet.startup.inDriver')
    expect(hosts).not.toContain('servicos.indrive.com')
  })

  it('ranks the programme\'s own front-end first, not an arbitrary slice of the asset list', () => {
    // The live run's bug: 179 assets in store order gave volans.tech before indrive.com.
    const p = program({
      assets: [
        { identifier: 'volans.tech', assetType: 'URL', eligibleForSubmission: true, eligibleForBounty: true, maxSeverity: null, instruction: null },
        { identifier: 'alternativa.film', assetType: 'URL', eligibleForSubmission: true, eligibleForBounty: true, maxSeverity: null, instruction: null },
        { identifier: 'deep.region.aws.indriverapp.com', assetType: 'URL', eligibleForSubmission: true, eligibleForBounty: true, maxSeverity: null, instruction: null },
        { identifier: 'indrive.com', assetType: 'URL', eligibleForSubmission: true, eligibleForBounty: true, maxSeverity: null, instruction: null },
        { identifier: 'couriers.indrive.com', assetType: 'URL', eligibleForSubmission: true, eligibleForBounty: true, maxSeverity: null, instruction: null },
      ],
    })
    const hosts = eligibleHosts(p, 2).map(h => h.host)
    expect(hosts[0]).toBe('indrive.com')
  })

  it('builds a plan with no observation at all, using only the store', () => {
    const plan = planProgramHunt({ program: program(), observations: [], marker: 'oszabc' })
    expect(plan.checks.length).toBeGreaterThan(0)
    for (const c of plan.checks) expect(c.url.startsWith('https://')).toBe(true)
  })

  it('picks the programme with the most eligible web assets, not the most assets', () => {
    const manyButApps = program({ id: 'p2', handle: 'appsonly', assets: Array.from({ length: 40 }, (_, i) => ({ identifier: `com.x${i}`, assetType: 'GOOGLE_PLAY_APP_ID', eligibleForSubmission: true, eligibleForBounty: true, maxSeverity: null, instruction: null })) })
    const fewButWeb = program({ id: 'p3', handle: 'web', assets: [{ identifier: 'a.example.com', assetType: 'URL', eligibleForSubmission: true, eligibleForBounty: true, maxSeverity: null, instruction: null }] })
    expect(widestProgramme([manyButApps, fewButWeb])?.program.handle).toBe('web')
  })

  it('only considers the platform asked for', () => {
    const cantina: ProgramImport = { ...program(), id: 'c1', source: 'cantina', handle: 'cantina' }
    expect(widestProgramme([cantina], 'hackerone')).toBeNull()
    expect(widestProgramme([cantina], 'any')?.program.handle).toBe('cantina')
  })

  it('resolves a programme by handle or by name, and refuses to guess', () => {
    const ps = [program()]
    expect(resolveProgramme(ps, 'work indrive')?.handle).toBe('indrive')
    expect(resolveProgramme(ps, 'do the inDrive programme')?.handle).toBe('indrive')
    expect(resolveProgramme(ps, 'do the coinbase one')).toBeNull()
    expect(resolveProgramme(ps, '')).toBeNull()
  })
})

describe('every composed URL stays inside the asset that allowed it', () => {
  it('is covered for every check in a plan', () => {
    const plan = planProgramHunt({ program: program(), observations: [], marker: 'oszabc' })
    for (const c of plan.checks) {
      const parsed = parseTarget(c.url)
      const wildcard = c.scopeRule.includes('*')
      const ok = assetCovers(c.scopeRule, wildcard ? 'WILDCARD' : 'URL', parsed, parsed.path).covers
      expect(ok, `${c.url} vs ${c.scopeRule}`).toBe(true)
    }
  })

  it('drops a composed URL that the selecting asset does not cover', () => {
    // A deny rule for the host the wildcard would otherwise cover: the host never makes the list.
    const p = program({
      assets: [
        { identifier: '*.indrive.com', assetType: 'WILDCARD', eligibleForSubmission: true, eligibleForBounty: true, maxSeverity: null, instruction: null },
        { identifier: 'couriers.indrive.com', assetType: 'URL', eligibleForSubmission: false, eligibleForBounty: false, maxSeverity: null, instruction: null },
      ],
    })
    const plan = planProgramHunt({ program: p, observations: [], marker: 'm' })
    expect(plan.checks.some(c => c.url.includes('couriers.indrive.com'))).toBe(false)
  })

  it('composes no check at all when the store holds no eligible web asset', () => {
    const p = program({ assets: [{ identifier: 'com.x', assetType: 'GOOGLE_PLAY_APP_ID', eligibleForSubmission: true, eligibleForBounty: true, maxSeverity: null, instruction: null }] })
    const plan = planProgramHunt({ program: p, observations: [], marker: 'm' })
    expect(plan.checks).toEqual([])
    expect(plan.refusals.length).toBeGreaterThan(0)
  })

  it('carries the marker only on the reflection check', () => {
    const plan = planProgramHunt({ program: program(), observations: [], marker: 'oszmarker' })
    for (const c of plan.checks) {
      if (c.cls === 'reflection') expect(c.url).toContain('oszmarker')
      else if (c.cls !== 'open-redirect') expect(c.url).not.toContain('oszmarker')
    }
  })
})

describe('the programme policy decides before anything is tested', () => {
  it('drops missing-headers when the policy refuses protection-absence reports, quoting it', () => {
    const plan = planProgramHunt({ program: program(), observations: [], marker: 'm' })
    expect(plan.checks.map(c => c.cls)).not.toContain('missing-headers')
    const drop = plan.policyDrops.find(d => d.cls === 'missing-headers')
    expect(drop?.why).toContain('absence of a protection mechanism')
  })

  it('drops self-XSS-shaped reflection when the policy excludes self-XSS', () => {
    const plan = planProgramHunt({ program: program(), observations: [], marker: 'm' })
    expect(plan.checks.map(c => c.cls)).not.toContain('reflection')
    expect(plan.policyDrops.find(d => d.cls === 'reflection')).toBeTruthy()
  })

  it('drops infrastructure classes when the policy excludes infrastructure', () => {
    const obs = [{ url: 'https://couriers.indrive.com/', status: 200, headers: { server: 'istio-envoy', via: '1.1 x.cloudfront.net (CloudFront)', 'content-type': 'text/html' }, body: '<html></html>' }]
    const plan = planProgramHunt({ program: program(), observations: obs, marker: 'm' })
    const dropped = plan.policyDrops.map(d => d.cls)
    expect(dropped).toContain('api-gateway')
    expect(dropped).toContain('cdn-header-strip')
    // …and neither survives into the plan.
    expect(plan.checks.map(c => c.cls)).not.toContain('api-gateway')
    expect(plan.checks.map(c => c.cls)).not.toContain('cdn-header-strip')
  })

  it('refuses nothing when the policy says none of those things', () => {
    const plan = planProgramHunt({ program: program({ policy: 'We pay for good bugs. Be nice.' }), observations: [], marker: 'm' })
    expect(plan.policyDrops).toEqual([])
  })

  it('states the rate cap the programme wrote, or says nothing', () => {
    expect(rateLimitFrom(INDRIVE_POLICY)).toMatchObject({ perSecond: 5, perMinute: 300, parallel: 5 })
    expect(rateLimitFrom('no limits here').perSecond).toBeNull()
  })
})

describe('a stack class goes only where its stack was seen', () => {
  const observations = [
    { url: 'https://careers.indrive.com/', status: 200, headers: { server: 'Apache/2.4.58 (Ubuntu)', 'content-type': 'text/html' }, body: '<link href="/wp-content/x.css">' },
    { url: 'https://couriers.indrive.com/', status: 200, headers: { 'x-powered-by': 'Next.js', 'content-type': 'text/html' }, body: '<script id="__NEXT_DATA__">{}</script>' },
  ]

  it('aims the WordPress classes at the WordPress host only', () => {
    const plan = planProgramHunt({ program: program(), observations, marker: 'm' })
    const wp = plan.checks.filter(c => c.answers.some(a => a === 'wordpress-rest' || a === 'wordpress-xmlrpc' || a === 'wordpress-login'))
    expect(wp.length).toBeGreaterThan(0)
    for (const c of wp) expect(c.url).toContain('careers.indrive.com')
  })

  it('aims next-stack at the Next.js host only', () => {
    const plan = planProgramHunt({ program: program(), observations, marker: 'm' })
    const next = plan.checks.filter(c => c.answers.includes('next-stack'))
    expect(next.length).toBeGreaterThan(0)
    for (const c of next) expect(c.url).toContain('couriers.indrive.com')
  })

  it('sends one GET per distinct address, recording the other classes it answers', () => {
    const plan = planProgramHunt({ program: program(), observations, marker: 'm' })
    const urls = plan.checks.map(c => c.url)
    expect(new Set(urls).size).toBe(urls.length)
    // Several classes are answered by the same page read, so some checks answer more than one.
    expect(plan.checks.some(c => c.answers.length > 1)).toBe(true)
  })

  it('runs no stack class at all when nothing was observed', () => {
    const plan = planProgramHunt({ program: program(), observations: [], marker: 'm' })
    expect(plan.stack).toEqual([])
    // The only classes that can appear are the ones chooseClasses marks baseline.
    const stackOnly = new Set(['wordpress-rest', 'wordpress-xmlrpc', 'wordpress-login', 'plugin-surface',
      'next-stack', 'graphql', 'api-gateway', 'cdn-header-strip', 'spa-bundle'])
    expect(plan.checks.some(c => stackOnly.has(c.cls))).toBe(false)
  })
})

describe('the URL each class asks for', () => {
  it('puts the marker in the query for a reflection, and a foreign host for a redirect', () => {
    expect(checkUrlFor('reflection', 'https://a.example.com/', 'mark123')).toContain('q=mark123')
    expect(checkUrlFor('open-redirect', 'https://a.example.com/', 'mark123')).toContain('redirect_to=')
    expect(checkUrlFor('open-redirect', 'https://a.example.com/', 'mark123')).toContain('example.org')
  })

  it('asks for the WordPress paths by name', () => {
    expect(checkUrlFor('wordpress-rest', 'https://a.example.com/', 'm')).toBe('https://a.example.com/wp-json/')
    expect(checkUrlFor('wordpress-xmlrpc', 'https://a.example.com/', 'm')).toBe('https://a.example.com/xmlrpc.php')
    expect(checkUrlFor('wordpress-login', 'https://a.example.com/', 'm')).toBe('https://a.example.com/wp-login.php')
  })
})
