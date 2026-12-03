/**
 * Choosing WHICH bug classes to test from the target's ACTUAL stack, not from a fixed list.
 *
 * The pipeline used to carry one hard-coded set of classes, chosen when Cantina was the only target:
 * CSRF, raw HTML, stored text, client privilege, own-account recon. Run that against a WordPress site
 * on Apache and the list is answering questions the target cannot even be asked — WordPress has no
 * tRPC procedures and no React markdown renderer — while missing the classes that stack actually has:
 * a public REST index, author enumeration, plugin namespaces, an XML-RPC door, a wp-login redirect.
 *
 * So classes come in two tiers:
 *
 *   - BASELINE, which every web target gets: reflection/rendered markup, open redirect, CORS on an
 *     API host, authorisation on what is reachable without an account, stored XSS in a
 *     user-controlled field, missing security headers.
 *   - STACK-SPECIFIC, added only when the target's own bytes show that stack. Each one names the
 *     signal that put it there, so the report can say "this was chosen because the page said
 *     X-Powered-By: Next.js" rather than "Next.js was assumed".
 *
 * A class can also be DROPPED when the observation makes it meaningless (a target with no HTML at
 * all cannot hold a stored XSS), and that is recorded with its reason rather than silently removed.
 * Dropping is not "safe"; it is "the question does not apply", and the difference is written down.
 *
 * This module reads strings. It never fetches, never signs in, and holds no session.
 */

/** The signals a probe collects from a target, each with where it came from. */
export interface StackSignal {
  /** Stable id: 'nextjs', 'wordpress', 'istio-envoy', 'cloudfront', 'graphql', 'json-api', ... */
  id: string
  /** What was actually seen, quotable. */
  evidence: string
}

export type TargetClass =
  // baseline
  | 'reflection' | 'open-redirect' | 'cors' | 'authorization' | 'stored-xss' | 'missing-headers'
  // stack-specific
  | 'wordpress-rest' | 'wordpress-xmlrpc' | 'wordpress-login' | 'plugin-surface'
  | 'next-stack' | 'graphql' | 'api-gateway' | 'cdn-header-strip' | 'spa-bundle'

export interface ClassChoice {
  cls: TargetClass
  /** One line naming what this class asks of the target. */
  title: string
  /** Which tier put it in the plan. */
  tier: 'baseline' | 'stack'
  /** The observation that justifies it. For a baseline class, why it applies to any web target. */
  basis: string
}

export interface ClassPlan {
  chosen: ClassChoice[]
  /** Classes considered and left out, each with the reason — not "safe", just "not applicable". */
  dropped: { cls: TargetClass; why: string }[]
}

const TITLES: Record<TargetClass, string> = {
  reflection: 'a value reflected into the page and rendered as markup',
  'open-redirect': 'a parameter the app itself redirects on',
  cors: 'an API host that answers a foreign Origin',
  authorization: 'an endpoint reachable without your account that should need one',
  'stored-xss': 'text a second user sees, rendered through the app',
  'missing-headers': 'security headers absent on an auth or API surface',
  'wordpress-rest': 'the public WordPress REST surface (routes, authors)',
  'wordpress-xmlrpc': 'the WordPress XML-RPC door',
  'wordpress-login': 'the WordPress login redirect parameter',
  'plugin-surface': 'a plugin REST namespace exposed by WordPress',
  'next-stack': 'the Next.js page payload and its build/preview routes',
  graphql: 'a GraphQL endpoint and whether it answers introspection unauthenticated',
  'api-gateway': 'an API gateway route that should refuse an anonymous caller',
  'cdn-header-strip': 'a CDN in front of an origin and which headers survive it',
  'spa-bundle': 'secrets and endpoints baked into the shipped JavaScript',
}

/** The six classes every web target gets, whether or not its stack was recognised. */
const BASELINE: { cls: TargetClass; basis: string }[] = [
  { cls: 'reflection', basis: 'any page that echoes a query parameter is worth one plain-value check; a reflection is not a finding, an unescaped one is' },
  { cls: 'open-redirect', basis: 'any app that takes a next/redirect/return parameter is worth one off-site value' },
  { cls: 'authorization', basis: 'every target has endpoints that should need a session; which ones is read from its own client code and its 401/403 answers' },
  { cls: 'stored-xss', basis: 'only where user text reaches another user; the surface is narrowed by the bundle, not assumed' },
  { cls: 'missing-headers', basis: 'headers are free to read and a missing CSP on an auth page is a real, if low, finding on some programmes' },
]

/**
 * Which stack signals justify which classes. Order matters only for reading; every match is added.
 *
 * A signal id is matched case-insensitively and exactly, so a new signal cannot accidentally pull in
 * a class by being a substring of another.
 */
const STACK_RULES: { signal: string; cls: TargetClass; why: string }[] = [
  { signal: 'wordpress', cls: 'wordpress-rest', why: 'the target is WordPress, whose REST index is public by design and whose author list is often left open' },
  { signal: 'wordpress', cls: 'wordpress-xmlrpc', why: 'WordPress ships xmlrpc.php, which answers multicall and pingback' },
  { signal: 'wordpress', cls: 'wordpress-login', why: 'wp-login.php takes a redirect_to parameter, which is the classic open-redirect shape' },
  { signal: 'wordpress', cls: 'plugin-surface', why: 'the REST index names plugin namespaces, which is a map of the plugin attack surface' },
  { signal: 'nextjs', cls: 'next-stack', why: 'Next.js embeds __NEXT_DATA__ and exposes /_next/ routes, including a preview/prefetch surface' },
  { signal: 'graphql', cls: 'graphql', why: 'a GraphQL endpoint answers introspection unless it is switched off, and that answer is the whole schema' },
  { signal: 'api-gateway', cls: 'api-gateway', why: 'hosts named *-gw-* / api-* in the scope are gateways whose routes are worth one anonymous request each' },
  { signal: 'cdn', cls: 'cdn-header-strip', why: 'a CDN in front of an origin decides which headers reach the browser, and stripping a CSP is a real finding' },
  { signal: 'spa', cls: 'spa-bundle', why: 'a single-page app ships its own JavaScript, and hard-coded keys and internal hosts in it are read from the same file the browser downloads' },
  { signal: 'json-api', cls: 'cors', why: 'a JSON API host is exactly where a permissive CORS policy matters' },
]

/** Signals that mean a class cannot apply at all, and must be recorded as dropped rather than clean. */
const HARD_DROP: { signal: string; cls: TargetClass; why: string }[] = [
  { signal: 'no-html', cls: 'stored-xss', why: 'the target serves no HTML, so there is no surface on which stored text could render for a second user' },
  { signal: 'no-html', cls: 'reflection', why: 'the target serves no HTML, so a query parameter has nowhere to be reflected as markup' },
  { signal: 'json-only-api', cls: 'open-redirect', why: 'a JSON-only API does not redirect a browser, so the open-redirect shape does not exist there' },
]

/**
 * Build the class plan from observed signals.
 *
 * A signal that appears twice counts once. An unknown signal id changes nothing: it is not guessed
 * at, because a class added for a stack that was not actually seen is exactly the fixed-list problem
 * this replaces.
 */
export function chooseClasses(signals: StackSignal[]): ClassPlan {
  const ids = new Set((signals ?? []).map(s => String(s.id ?? '').trim().toLowerCase()).filter(Boolean))
  const chosen: ClassChoice[] = []
  const dropped: { cls: TargetClass; why: string }[] = []

  for (const b of BASELINE) chosen.push({ cls: b.cls, title: TITLES[b.cls], tier: 'baseline', basis: b.basis })

  for (const rule of STACK_RULES) {
    if (!ids.has(rule.signal)) continue
    if (chosen.some(c => c.cls === rule.cls)) continue
    const seen = signals.find(s => String(s.id).toLowerCase() === rule.signal)
    chosen.push({ cls: rule.cls, title: TITLES[rule.cls], tier: 'stack', basis: `${rule.why} — observed: ${seen?.evidence ?? rule.signal}` })
  }

  for (const rule of HARD_DROP) {
    if (!ids.has(rule.signal)) continue
    for (let i = chosen.length - 1; i >= 0; i--) {
      if (chosen[i].cls !== rule.cls) continue
      chosen.splice(i, 1)
      dropped.push({ cls: rule.cls, why: rule.why })
    }
  }

  return { chosen, dropped }
}

/**
 * Read the stack signals off a set of responses that were already read.
 *
 * This is the bridge from "what the target actually sent" to `chooseClasses`, and it is pure so the
 * same inputs always produce the same plan. Every signal it emits carries the bytes that produced
 * it, so the report can quote the evidence rather than naming a framework on faith.
 */
export interface StackObservation {
  /** The address this was read at, so the evidence line can name it. */
  url: string
  status?: number | null
  /** Response headers, lower-cased names. */
  headers?: Record<string, string | null | undefined>
  /** The body, as far as it was read. */
  body?: string
  /** The REST index namespaces, when the caller parsed one. */
  restNamespaces?: string[]
}

export function detectStack(observations: StackObservation[]): StackSignal[] {
  const out: StackSignal[] = []
  const seen = new Set<string>()
  const add = (id: string, evidence: string) => {
    if (seen.has(id)) return
    seen.add(id)
    out.push({ id, evidence })
  }

  for (const o of observations ?? []) {
    const headers = o.headers ?? {}
    const body = String(o.body ?? '')
    const powered = String(headers['x-powered-by'] ?? '').toLowerCase()
    const server = String(headers['server'] ?? '').toLowerCase()
    const via = String(headers['via'] ?? '').toLowerCase()

    if (/wordpress/.test(body) || /wp-content|wp-includes/.test(body)) add('wordpress', `${o.url} serves /wp-content/ and /wp-includes/ paths in its HTML`)
    if (/next\.js/.test(powered)) add('nextjs', `${o.url} answers X-Powered-By: ${headers['x-powered-by']}`)
    if (/"__NEXT_DATA__"|id="__NEXT_DATA__"/.test(body)) add('nextjs', `${o.url} embeds a __NEXT_DATA__ payload`)
    if (/istio-envoy|envoy/.test(server)) add('api-gateway', `${o.url} answers Server: ${headers['server']}`)
    if (/^api[.-]|(?:^|[.-])gw[.-]|api-/.test(new URL(o.url, 'https://x/').hostname) && /json/.test(String(headers['content-type'] ?? ''))) add('json-api', `${o.url} is an API-shaped host answering JSON`)
    if (/cloudfront/.test(via) || headers['x-amz-cf-id']) add('cdn', `${o.url} is served through CloudFront (${headers['x-amz-cf-id'] ? 'x-amz-cf-id present' : 'Via header'})`)
    if (/'graphql'|"graphql"|\/graphql\b/.test(body)) add('graphql', `${o.url} references a /graphql endpoint in its own code`)
    if (/\.js\?|\.js"|_next\/static/.test(body)) add('spa', `${o.url} loads its UI from its own JavaScript bundle`)

    const type = String(headers['content-type'] ?? '').toLowerCase()
    if (type && !/text\/html/.test(type) && !/<html/i.test(body)) add('no-html', `${o.url} answered ${type} with no HTML in it`)
    if (/application\/json/.test(type) && !/<html/i.test(body)) add('json-only-api', `${o.url} answered application/json only`)

    if (o.restNamespaces?.length) {
      add('wordpress', `${o.url} published a REST index with ${o.restNamespaces.length} namespace(s)`)
    }
  }
  return out
}

/**
 * The stack sentence for the narration and the report: what was recognised, in words.
 *
 * An empty list is stated as "no stack signature was recognised", which is a real answer — it is
 * why only the baseline classes were run — rather than left blank.
 */
export function describeStack(signals: StackSignal[]): string {
  if (!signals?.length) return 'No stack signature was recognised from what the target sent, so only the baseline classes were run.'
  return 'Recognised: ' + signals.map(s => `${s.id} (${s.evidence})`).join('; ') + '.'
}
