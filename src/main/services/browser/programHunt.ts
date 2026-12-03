import { randomBytes } from 'crypto'
/**
 * Working an imported HackerOne programme from its STORED programme data — the same pipeline shape
 * as the Cantina run, not a second one.
 *
 * The Cantina path reads its scope from `activeProgram()`, which is the store. The HackerOne path
 * had no equivalent: `siteResolve.cantinaProgramTarget` can only ever return a Cantina page, and the
 * only place a HackerOne programme was read was the programme's own web page. So a run pointed at
 * inDrive could not start from the five programmes the store actually holds.
 *
 * This module closes that gap and nothing more:
 *
 *   - The programme record is the input. Its eligible assets are the only hosts that can appear in
 *     a check, and each check quotes the asset that allowed it.
 *   - The bug classes come from `chooseClasses(...)` applied to what the target actually sent, so
 *     the plan follows the stack rather than a list written when Cantina was the only target.
 *   - The programme's own POLICY is consulted before anything is planned. A class the policy says
 *     it will not pay for — a token-absence report, a version string, framing — is dropped with the
 *     policy's own words quoted, not quietly tested anyway.
 *   - Every check is a GET, and every check is only ever SENT after the user approves that one
 *     request by its id. Nothing in this file sends anything.
 */

import type { ProgramImport } from '../../../shared/security'
import { assetCovers, parseTarget } from '../security/scope'
import { chooseClasses, detectStack, describeStack, type ClassPlan, type StackObservation, type StackSignal, type TargetClass } from './stackClasses'

/** One check the plan proposes. It is data; the gate decides whether it is ever sent. */
export interface ProgramCheck {
  /** The gate key and the id the approval binds to. Assigned when composed. */
  id: string
  /** When the offer stops being claimable. */
  expiresAt: string
  /** Stable within a plan, for reading: class and host. */
  key: string
  cls: TargetClass
  /**
   * Every class this one read answers. A single GET of a page answers its reflection, payload,
   * header and secret questions at once, so those are recorded here rather than queued as
   * separate identical requests.
   */
  answers: TargetClass[]
  title: string
  /** The exact request. It is the same string the driver will send. */
  url: string
  method: 'GET'
  /** The programme asset that puts this host in scope, quoted. */
  scopeRule: string
  /** What the user should expect to see, stated before it runs. */
  expect: string
  /** What the class is worth on this programme, from its own policy where it says. */
  worthIfProven: string
  /** For a reflection check: the unique value carried, so an echo cannot be a coincidence. */
  marker?: string
}

export interface ProgramHuntPlan {
  program: ProgramImport
  /** What the target actually looked like, and what came of it. */
  stack: StackSignal[]
  stackSentence: string
  classes: ClassPlan
  /** Hosts the plan will touch, each with the asset that allowed it. */
  hosts: { host: string; rule: string }[]
  checks: ProgramCheck[]
  /** Classes this programme's own policy refuses, with its words quoted. */
  policyDrops: { cls: string; why: string }[]
  /** Everything else that stopped a check being composed. */
  refusals: { what: string; why: string }[]
  /** The plan as one block of text for the chat. */
  message: string
}

/**
 * The classes a programme's own policy says it does not want. Read from the stored policy text.
 *
 * Each rule is a phrase in the programme's words, and the quote returned is that phrase as it
 * appears, so a reader can find it on the programme page. A policy that says none of these refuses
 * nothing — this cannot invent a restriction the programme did not write.
 */
const POLICY_NO_GO: { cls: TargetClass; test: RegExp; why: string }[] = [
  {
    cls: 'missing-headers',
    test: /absence of a protection mechanism[^.\n]*|non-compliance with recommendations|absence of a CSRF token/i,
    why: 'the programme says it does not pay for the absence of a protection mechanism or a recommendation not followed unless real consequences are shown',
  },
  {
    cls: 'reflection',
    test: /self-?xss/i,
    why: 'the programme excludes self-XSS, and a reflected value the user types into their own page is that shape until it is shown to run for someone else',
  },
  {
    cls: 'cdn-header-strip',
    test: /server configuration issues|open ports|TLS versions|SSL certificates|DNS configuration/i,
    why: 'the programme excludes server and infrastructure configuration issues, so a header/CDN observation is not reportable on its own',
  },
  {
    cls: 'api-gateway',
    test: /infrastructure vulnerabilities|server configuration issues/i,
    why: 'the programme excludes infrastructure findings, so a bare gateway refusal is not a reportable issue',
  },
]

/** The rate cap a programme states, as numbers, when it states one. */
export function rateLimitFrom(policy: string): { perSecond: number | null; perMinute: number | null; parallel: number | null; quote: string | null } {
  const text = String(policy ?? '')
  const sec = /(\d{1,3})\s*requests?\s*(?:per|\/)\s*second/i.exec(text)
  const min = /(\d{1,4})\s*requests?\s*(?:per|\/)\s*minute/i.exec(text)
  const par = /(\d{1,2})\s*parallel\s*requests?/i.exec(text)
  return {
    perSecond: sec ? Number(sec[1]) : null,
    perMinute: min ? Number(min[1]) : null,
    parallel: par ? Number(par[1]) : null,
    quote: sec ? sec[0] : (min ? min[0] : null),
  }
}

/**
 * Every eligible web host the programme lists, most likely to be a real web front-end first.
 *
 * The order matters because the plan is capped: an arbitrary slice of 179 assets gave `volans.tech`
 * and `alternativa.film` while `indrive.com` — the actual product front-end — never appeared. So the
 * ranking favours hosts that carry the programme's own name (a label of the handle or of the name),
 * then the shorter hostname (a main domain rather than a deep region box), and keeps the store's own
 * order as the tie-break so the answer is stable.
 */
export function eligibleHosts(program: ProgramImport, cap = 8): { host: string; rule: string; url: string }[] {
  const out: { host: string; rule: string; url: string; rank: [number, number, number] }[] = []
  const seen = new Set<string>()
  const brandWords = [...new Set(
    `${String(program.handle ?? '')} ${String(program.name ?? '')}`
      .toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 4),
  )]
  const ranked = (host: string): [number, number, number] => {
    const carriesBrand = brandWords.some(w => host.includes(w)) ? 0 : 1
    return [carriesBrand, host.split('.').length, host.length]
  }
  for (const asset of program.assets ?? []) {
    if (!asset.eligibleForSubmission) continue
    const raw = String(asset.identifier ?? '').trim()
    if (!raw || raw.includes('*')) continue
    const type = String(asset.assetType ?? '').toLowerCase()
    if (type === 'cidr' || type === 'ip_address' || type === 'ip') continue
    if (type === 'source_code' || type === 'other' || type === 'google_play_app_id' || type === 'apple_store_app_id') continue
    const url = /^https?:\/\//i.test(raw) ? raw : `https://${raw}/`
    let host = ''
    try { host = new URL(url).hostname.toLowerCase() } catch { continue }
    if (seen.has(host)) continue
    seen.add(host)
    out.push({ host, rule: asset.identifier, url, rank: ranked(host) })
  }
  out.sort((a, b) => (a.rank[0] - b.rank[0]) || (a.rank[1] - b.rank[1]) || (a.rank[2] - b.rank[2]))
  return out.slice(0, cap).map(({ host, rule, url }) => ({ host, rule, url }))
}

/** What a class asks of one host, in the words the approval text and the report both use. */
function expectation(cls: TargetClass, url: string, marker: string | null): string {
  switch (cls) {
    case 'reflection':
      return `the page to load normally and carry the value "${marker}" back as text. Text coming back is a reflection and is NOT a finding; only a value that becomes markup or script would be.`
    case 'open-redirect':
      return 'no redirect to the foreign host. A 200, or a redirect that stays on the programme\'s own hosts, means the parameter is not an open redirect.'
    case 'cors':
      return 'no Access-Control-Allow-Origin echoing a foreign origin with credentials allowed. A single fixed allow-list value is not a finding.'
    case 'authorization':
      return 'a 401/403 for a caller with no session, or a 200 that carries only public content. Public content on a public page is not a finding.'
    case 'stored-xss':
      return 'nothing here sends data, so this check only records what surface the page offers; the payload test needs a second account and is not run.'
    case 'missing-headers':
      return 'the headers present and absent, recorded verbatim. A header alone is not a finding unless the programme pays for it.'
    case 'wordpress-rest':
      return 'the public REST index, or a refusal. Route disclosure is normal for WordPress; only what it discloses that should be private is reportable.'
    case 'wordpress-xmlrpc':
      return 'whether xmlrpc.php answers at all. A 405 or a 403 is the hardened answer.'
    case 'wordpress-login':
      return 'no redirect to the foreign host from the login redirect parameter.'
    case 'plugin-surface':
      return 'the plugin namespaces the REST index names, so the plugin surface is known rather than guessed.'
    case 'next-stack':
      return 'the page payload as served, and whether a nonce is present on inline scripts. Read from the HTML the browser already downloads.'
    case 'graphql':
      return 'whether introspection answers without a session. Introspection alone is usually not a finding; the schema is what it discloses.'
    case 'api-gateway':
      return 'whether the gateway refuses an anonymous caller. A refusal is the boundary holding.'
    case 'cdn-header-strip':
      return 'which security headers survive the CDN. A stripped CSP is only reportable where the programme pays for it.'
    case 'spa-bundle':
      return 'hard-coded keys and internal hosts in the shipped JavaScript. A public key that is meant to be public is not a finding.'
    default:
      return `one GET of ${url}`
  }
}

/** The exact address a class probes on one host. Pure, so the approval text can print it first. */
export function checkUrlFor(cls: TargetClass, hostUrl: string, marker: string): string {
  const base = hostUrl.endsWith('/') ? hostUrl : `${hostUrl}/`
  try {
    switch (cls) {
      case 'reflection': {
        const u = new URL(base)
        u.searchParams.set('q', marker)
        return u.toString()
      }
      case 'open-redirect': {
        const u = new URL(base)
        u.searchParams.set('redirect_to', `https://${marker}.example.org/osz`)
        return u.toString()
      }
      case 'wordpress-rest': return new URL('wp-json/', base).toString()
      case 'wordpress-xmlrpc': return new URL('xmlrpc.php', base).toString()
      case 'wordpress-login': return new URL('wp-login.php', base).toString()
      case 'graphql': return new URL('graphql', base).toString()
      default: return base
    }
  } catch { return base }
}

/** What a class costs in requests, so the plan can be capped against the programme's rate rule. */
const ONE_PER_HOST = new Set<TargetClass>([
  'reflection', 'open-redirect', 'cors', 'authorization', 'stored-xss', 'missing-headers',
  'wordpress-rest', 'wordpress-xmlrpc', 'wordpress-login', 'plugin-surface', 'next-stack',
  'graphql', 'api-gateway', 'cdn-header-strip', 'spa-bundle',
])

/**
 * Build the whole plan from stored programme data and what the target actually sent.
 *
 * `observations` are the reads that already happened while deciding scope — the programme's own
 * pages, fetched as ordinary page loads. They are the ONLY input to stack detection; nothing here
 * fetches a target, so a plan can be built, printed and refused without a single request to the
 * programme's assets.
 */
export function planProgramHunt(args: {
  program: ProgramImport
  observations: StackObservation[]
  marker: string
  /** How many hosts one class may be aimed at. Keeps the plan small enough to read. */
  hostsPerClass?: number
}): ProgramHuntPlan {
  const { program, observations, marker } = args
  const hostsPerClass = Math.max(1, args.hostsPerClass ?? 2)

  const stack = detectStack(observations)
  const classes = chooseClasses(stack)
  const policy = String(program.policy ?? '')

  // Policy refusals, decided BEFORE any check is composed so a forbidden class never reaches a gate.
  const policyDrops: { cls: string; why: string }[] = []
  const allowedClasses = classes.chosen.filter(c => {
    const rule = POLICY_NO_GO.find(r => r.cls === c.cls && r.test.test(policy))
    if (!rule) return true
    policyDrops.push({ cls: c.cls, why: `${rule.why}. The programme's words: "${(rule.test.exec(policy) ?? [''])[0].trim()}"` })
    return false
  })

  const hosts = eligibleHosts(program)
  const refusals: { what: string; why: string }[] = []
  if (!hosts.length) {
    refusals.push({ what: 'every class', why: 'the stored programme lists no eligible web asset (only wildcards, app ids or ranges), so there is no address a GET could be sent to from the store alone' })
  }

  const checks: ProgramCheck[] = []
  for (const cls of allowedClasses) {
    if (!ONE_PER_HOST.has(cls.cls)) {
      refusals.push({ what: cls.title, why: 'this class is not a single GET, so the read-only pipeline cannot compose it' })
      continue
    }
    let placed = 0
    for (const h of hosts) {
      if (placed >= hostsPerClass) break
      // A WordPress-only class aimed at a Next.js host would be a request that cannot answer its
      // own question. The class's own tier tells us: a stack class goes only where its signal was
      // seen on that host.
      if (cls.tier === 'stack' && !stackAppliesTo(cls.cls, h.host, observations)) continue
      const url = checkUrlFor(cls.cls, h.url, marker)
      // A URL already composed answers more than one class from ONE read, so it is not sent twice.
      const already = checks.find(c => c.url === url)
      if (already) {
        // One read answers several classes. Recorded as answering them, not queued twice.
        if (!already.answers.includes(cls.cls)) already.answers.push(cls.cls)
        placed++
        continue
      }
      // Belt and braces: the URL must still be covered by the asset that selected this host.
      const covered = (() => {
        try {
          const parsed = parseTarget(url)
          return assetCovers(h.rule, 'URL', parsed, parsed.path).covers || assetCovers(h.rule, 'WILDCARD', parsed, parsed.path).covers
        } catch { return false }
      })()
      if (!covered) {
        refusals.push({ what: `${cls.title} on ${h.host}`, why: `the composed URL ${url} is not covered by the asset "${h.rule}", so it was dropped rather than sent` })
        continue
      }
      checks.push({
        id: `hog-${randomBytes(4).toString('hex')}`,
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        key: `hog-${cls.cls}-${h.host}`,
        cls: cls.cls,
        answers: [cls.cls],
        title: `${cls.title} — ${h.host}`,
        url,
        method: 'GET',
        scopeRule: h.rule,
        expect: expectation(cls.cls, url, cls.cls === 'reflection' ? marker : null),
        worthIfProven: worthFor(program, cls.cls),
        marker: cls.cls === 'reflection' ? marker : undefined,
      })
      placed++
    }
    if (!placed) refusals.push({ what: cls.title, why: 'no eligible host matched what this class needs to answer its own question' })
  }

  const rate = rateLimitFrom(policy)
  const message = renderPlanMessage({ program, stack, classes, hosts, checks, policyDrops, refusals, rate })
  return { program, stack, stackSentence: describeStack(stack), classes, hosts: hosts.map(h => ({ host: h.host, rule: h.rule })), checks, policyDrops, refusals, message }
}

/** A stack class belongs to a host only when the signal that justifies it was seen there. */
function stackAppliesTo(cls: TargetClass, host: string, observations: StackObservation[]): boolean {
  const here = observations.filter(o => { try { return new URL(o.url).hostname.toLowerCase() === host } catch { return false } })
  const signals = detectStack(here).map(s => s.id)
  switch (cls) {
    case 'wordpress-rest': case 'wordpress-xmlrpc': case 'wordpress-login': case 'plugin-surface':
      return signals.includes('wordpress')
    case 'next-stack': return signals.includes('nextjs')
    case 'graphql': return signals.includes('graphql')
    case 'api-gateway': return signals.includes('api-gateway')
    case 'cdn-header-strip': return signals.includes('cdn')
    case 'spa-bundle': return signals.includes('spa')
    default: return true
  }
}

/** What a class is worth on THIS programme. Never invented: when the policy states nothing, it says so. */
function worthFor(program: ProgramImport, cls: TargetClass): string {
  const policy = String(program.policy ?? '')
  const money = /(?:\$|USD\s?)(\d[\d,]*)/i.exec(policy)
  const scale = money ? `this programme's policy mentions rewards up to ${money[0]}` : 'this programme\'s stored policy states no reward table'
  switch (cls) {
    case 'authorization':
      return `access to another person's data or account. inDrive's policy explicitly refuses reports of "attempt to access arbitrary user's account or data" as a finding shape, so only a demonstrated disclosure counts. ${scale}`
    case 'stored-xss':
      return `a payload that runs for another user. Rated by what it lets an attacker do, and self-XSS is excluded. ${scale}`
    case 'open-redirect':
      return `a redirect to an attacker host from the programme's own domain, which is rated on what it can be chained into. ${scale}`
    case 'cors':
      return `a foreign origin reading authenticated data. Without credentials it is not a finding. ${scale}`
    case 'reflection':
      return 'nothing on its own — a reflection is not a vulnerability until it becomes execution.'
    default:
      return `informational on its own; ${scale}`
  }
}

function renderPlanMessage(a: {
  program: ProgramImport
  stack: StackSignal[]
  classes: ClassPlan
  hosts: { host: string; rule: string }[]
  checks: ProgramCheck[]
  policyDrops: { cls: string; why: string }[]
  refusals: { what: string; why: string }[]
  rate: { perSecond: number | null; perMinute: number | null; parallel: number | null; quote: string | null }
}): string {
  const L: string[] = []
  L.push(`**${a.program.name} — plan built from the stored programme, nothing sent.**`)
  L.push('')
  L.push(`Source: the programme record Goga holds (\`${a.program.source}:${a.program.handle}\`), ${a.program.assets.length} asset(s), ${a.program.assets.filter(x => x.eligibleForSubmission).length} eligible. Policy text is the programme's own, quoted below where it decides something.`)
  L.push('')
  L.push(`Stack: ${describeStack(a.stack)}`)
  L.push('')
  L.push(`Classes chosen: ${a.classes.chosen.map(c => `${c.cls} (${c.tier})`).join(', ') || 'none'}.`)
  if (a.classes.dropped.length) L.push(`Classes not applicable: ${a.classes.dropped.map(d => `${d.cls} — ${d.why}`).join('; ')}`)
  if (a.policyDrops.length) {
    L.push('')
    L.push('**Refused by the programme\'s own policy, before any test:**')
    for (const d of a.policyDrops) L.push(`- ${d.cls} — ${d.why}`)
  }
  L.push('')
  L.push(`Hosts in scope from the store (${a.hosts.length}): ${a.hosts.map(h => h.host).join(', ') || 'none'}`)
  if (a.rate.perSecond || a.rate.perMinute) {
    L.push(`Rate rule the programme states: ${a.rate.quote}${a.rate.parallel ? `, ${a.rate.parallel} parallel at most` : ''}. This plan is ${a.checks.length} sequential GET(s).`)
  }
  L.push('')
  L.push(`**${a.checks.length} distinct GET(s)** answer all of those classes between them — one read of a page answers its reflection, header, payload and secret questions at once, so nothing is sent twice. Each one needs its own approval, and the list with ids follows.`)
  if (a.refusals.length) {
    L.push('')
    L.push('**Not composed, and why:**')
    for (const r of a.refusals) L.push(`- ${r.what} — ${r.why}`)
  }
  return L.join('\n')
}

/**
 * The HackerOne programme with the widest publicly-scoped surface, from the store.
 *
 * "Widest" is measured, not guessed: count the eligible web assets (URLs and wildcards), because
 * those are the ones an unauthenticated run can actually reach. An app id cannot be opened in a
 * browser tab, so counting it would rank a programme by something the run can never touch.
 */
export function widestProgramme(programs: ProgramImport[], source: 'hackerone' | 'any' = 'hackerone'): { program: ProgramImport; eligibleWeb: number } | null {
  let best: { program: ProgramImport; eligibleWeb: number } | null = null
  for (const p of programs) {
    if (source !== 'any' && p.source !== source) continue
    const n = p.assets.filter(a => a.eligibleForSubmission
      && !/^(?:cidr|ip_address|ip|source_code|other|google_play_app_id|apple_store_app_id)$/i.test(String(a.assetType ?? ''))
      && !String(a.identifier ?? '').includes('*')).length
    if (!best || n > best.eligibleWeb) best = { program: p, eligibleWeb: n }
  }
  return best
}

/** Resolve a programme the user named, by handle or by name, from the stored records. */
export function resolveProgramme(programs: ProgramImport[], words: string): ProgramImport | null {
  const t = String(words ?? '').toLowerCase()
  if (!t.trim()) return null
  const byHandle = programs.find(p => {
    const h = String(p.handle ?? '').toLowerCase().replace(/[-_]+/g, ' ')
    return h.length > 2 && new RegExp(`\\b${h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(t)
  })
  if (byHandle) return byHandle
  return programs.find(p => {
    const n = String(p.name ?? '').toLowerCase()
    return n.length > 3 && t.includes(n)
  }) ?? null
}
