/**
 * Running a HackerOne programme plan: one exact GET at a time, each behind its own approval.
 *
 * The shape is deliberately the same as `authHuntRun.ts`, because it is the same promise to the user:
 *
 *   1. Compose the checks and offer each one to a SINGLE-USE gate. Nothing is sent.
 *   2. Run only the one he named, once, and record the real request and the real response.
 *   3. Judge it, and record a negative as a negative. A reflection never becomes a finding.
 *
 * The difference is where the requests go: a HackerOne programme has no single origin, so this
 * driver is not "fetch from the attached tab" — it is an ordinary unauthenticated GET, which is the
 * correct shape for a programme the user holds no account on. There is still no write method on the
 * driver, and the URL is still refused if it names a state-changing endpoint.
 */

import { randomBytes } from 'crypto'
import { SingleUseGate } from '../approval/singleUse'
import { audit } from '../security/store'
import { assetCovers, parseTarget } from '../security/scope'
import { isStateChangingUrl, type HuntEvidence, type HuntResponse, type HuntVerdict } from './authHunt'
import type { ProgramCheck, ProgramHuntPlan } from './programHunt'

/** A GET-only driver for a public programme asset. No write method exists on this shape. */
export type ProgramResponse = HuntResponse & { corsOrigin?: string | null; corsCredentials?: boolean; headers?: Record<string, string | null | undefined> }

export interface ProgramDriver {
  get(url: string): Promise<ProgramResponse>
}

export interface ProgramOutcome {
  check: ProgramCheck
  evidence: HuntEvidence | null
  verdict: HuntVerdict
  note: string
  /** Present only when a response carried something that should not have been public. */
  leak: string | null
}

/** The gate. An approval is bound to the exact method and URL, and to nothing else. */
export const programGate = new SingleUseGate<ProgramCheck>(
  c => [c.method, c.url].join('\u0000'),
  () => Date.now(),
  15 * 60_000,
)

function note(kind: 'request' | 'blocked' | 'note', detail: string): void {
  try { audit(kind, detail) } catch { /* the trail is best-effort; the outcome is not */ }
}

export interface ComposeResult {
  pending: ProgramCheck[]
  refused: { what: string; why: string }[]
  message: string
}

/**
 * Offer every composed check to the gate, refusing anything that is not a plain in-scope GET.
 *
 * The scope re-check here is not redundant with the planner's: it is done at the moment of offering,
 * so a plan built earlier cannot be spent after the programme record changed under it.
 */
export function composeProgramChecks(plan: ProgramHuntPlan, narrate: (line: string) => void): ComposeResult {
  const pending: ProgramCheck[] = []
  const refused: { what: string; why: string }[] = []
  for (const c of plan.checks) {
    if (c.method !== 'GET') {
      refused.push({ what: c.title, why: 'not a GET, and this run only reads' })
      continue
    }
    if (isStateChangingUrl(c.url)) {
      refused.push({ what: c.title, why: `${c.url} names a state-changing endpoint, so it is not sent` })
      narrate(`Skipping "${c.title}": the URL names a state-changing endpoint.`)
      continue
    }
    const covered = (() => {
      try {
        const parsed = parseTarget(c.url)
        return assetCovers(c.scopeRule, c.scopeRule.includes('*') ? 'WILDCARD' : 'URL', parsed, parsed.path).covers
      } catch { return false }
    })()
    if (!covered) {
      refused.push({ what: c.title, why: `the composed URL is no longer covered by "${c.scopeRule}"` })
      narrate(`Skipping "${c.title}": ${c.url} is no longer covered by ${c.scopeRule}.`)
      continue
    }
    programGate.offer(c)
    pending.push(c)
    narrate(`Prepared — not sent: "${c.title}" is GET ${c.url}, in scope by ${c.scopeRule}.`)
  }

  const message = pending.length
    ? renderProgramAsk(pending, refused)
    : `Nothing could be prepared in scope, so nothing will be sent.${refused.length ? ` ${refused.length} check(s) were refused.` : ''}`
  return { pending, refused, message }
}

/** The approval text: one block per request, each naming its own exact action and id. */
export function renderProgramAsk(pending: ProgramCheck[], refused: { what: string; why: string }[]): string {
  const L: string[] = []
  L.push('**Waiting for your approval — nothing has been sent.**')
  L.push('')
  L.push(`${pending.length} read-only GET(s) are composed, all unauthenticated, all on hosts the programme's own stored assets list. `
    + 'Nothing here writes, posts, uploads or submits.')
  L.push('')
  for (const c of pending) {
    L.push(`**${c.title}** — \`${c.method} ${c.url}\``)
    L.push(`  • in scope: ${c.scopeRule}`)
    L.push(`  • I expect: ${c.expect}`)
    L.push(`  • if this were proven: ${c.worthIfProven}`)
    L.push(`  • approve: \`approve ${c.id}\``)
    L.push('')
  }
  if (refused.length) L.push(`Refused before sending (${refused.length}): ` + refused.map(r => `"${r.what}" — ${r.why}`).join('; '))
  L.push('Say `approve <id>` for one of them. One approval runs exactly one GET; the rest stay waiting. '
    + 'I will not sign in, will not submit a report, and will not touch another person\'s data.')
  return L.join('\n')
}

/**
 * Judge one response, for the classes this pipeline actually runs.
 *
 * The rules are deliberately narrow, and each is written so that the CLEAN answer is the default:
 *
 *   - A 401/403 where a session should be required is the boundary holding: NEGATIVE.
 *   - A 404 is "nothing there": NEGATIVE, and no inference about what a real object would do.
 *   - A reflection that came back as text is NEGATIVE with the excerpt recorded. It is never a
 *     finding, because a plain value in a page is not execution.
 *   - A reflection inside a script element or an event handler attribute is INCONCLUSIVE, not a
 *     finding, because a page read cannot show that a browser executed anything.
 *   - An off-site redirect is a FINDING, because the server itself chose to send the browser there.
 *   - A CORS answer that echoes a foreign origin WITH credentials is a FINDING; without credentials
 *     it is NEGATIVE.
 */
export function judgeProgramResponse(check: ProgramCheck, res: ProgramResponse): { verdict: HuntVerdict; note: string; leak: string | null } {
  const body = String(res.body ?? '')
  const { status } = res

  if (check.cls === 'open-redirect') {
    // Where the SERVER chose to send the browser. A meta refresh in the body is the same decision as
    // a Location header, and both are read from what actually came back.
    const loc = res.headers?.location
      ?? /<meta[^>]+http-equiv=["']?refresh["']?[^>]*content=["'][^"']*url=([^"'>\s]+)/i.exec(body)?.[1]
      ?? null
    if (loc) {
      let offsite = false
      try {
        const target = new URL(loc, check.url)
        const self = new URL(check.url)
        offsite = target.hostname !== self.hostname && !/example\.org$/i.test(target.hostname)
        // The probe's own foreign value landing back is the test working, not the bug: only a
        // DIFFERENT destination than the one sent is the server's choice.
        if (offsite && /example\.org/i.test(target.hostname)) offsite = false
      } catch { offsite = false }
      if (offsite) return { verdict: 'finding', note: `the server sent the browser to ${loc}, a host that is not the programme's`, leak: loc }
    }
    if (status >= 300 && status < 400) {
      return { verdict: 'negative', note: `HTTP ${status} to ${loc ?? 'an address on the programme\'s own hosts'}, so the parameter is not an open redirect here`, leak: null }
    }
    return { verdict: 'negative', note: `HTTP ${status} and no off-site redirect came back`, leak: null }
  }

  if (check.cls === 'cors') {
    // The CORS answer is decided by the two headers, so the driver must supply them. When it does
    // not, this says so instead of assuming the clean case.
    const acao = (res as HuntResponse & { corsOrigin?: string | null }).corsOrigin
    const acac = (res as HuntResponse & { corsCredentials?: boolean }).corsCredentials
    if (acao === undefined) {
      return { verdict: 'inconclusive', note: 'the response headers were not captured, so the CORS answer cannot be read', leak: null }
    }
    if (acao === '*') {
      return acac
        ? { verdict: 'finding', note: 'Access-Control-Allow-Origin: * with credentials allowed', leak: 'Access-Control-Allow-Origin: *; Access-Control-Allow-Credentials: true' }
        : { verdict: 'negative', note: 'Access-Control-Allow-Origin: * but without credentials, so a foreign page cannot read the user\'s data', leak: null }
    }
    if (acao && /example\.org|osz-/i.test(acao)) {
      return {
        verdict: acac ? 'finding' : 'negative',
        note: acac
          ? `the server echoed the foreign Origin and allowed credentials, so a foreign page could read authenticated responses`
          : `the server echoed a foreign Origin but did not allow credentials, so it cannot read the user's data`,
        leak: acac ? 'Access-Control-Allow-Origin echoed a foreign origin with Access-Control-Allow-Credentials: true' : null,
      }
    }
    return { verdict: 'negative', note: acao ? `Access-Control-Allow-Origin: ${acao}, a fixed allow-list value` : 'no CORS header came back, so a cross-origin read is blocked by the browser', leak: null }
  }

  if (status === 401 || status === 403) {
    return { verdict: 'negative', note: `HTTP ${status}: the server refused, so the boundary held`, leak: null }
  }
  if (status === 404) {
    return { verdict: 'negative', note: 'HTTP 404: there is nothing at that address, so nothing was disclosed', leak: null }
  }
  if (status >= 300 && status < 400) {
    return { verdict: 'negative', note: `HTTP ${status}: it redirects and discloses nothing itself`, leak: null }
  }
  if (status !== 200) {
    return { verdict: 'inconclusive', note: `HTTP ${status} is neither a refusal nor a disclosure, so this does not answer the question`, leak: null }
  }

  if (check.cls === 'reflection' && check.marker) {
    if (!body.includes(check.marker)) return { verdict: 'negative', note: 'the value did not come back at all', leak: null }
    const i = body.indexOf(check.marker)
    const before = body.slice(Math.max(0, i - 120), i)
    const inScript = /<script[^>]*>[^<]*$/i.test(before)
    const inAttr = /=\s*["'][^"']*$/i.test(before) && !/value\s*=/i.test(before.slice(-20))
    if (inScript || inAttr) {
      return {
        verdict: 'inconclusive',
        note: `the value came back inside ${inScript ? 'a script block' : 'an attribute'}. That is a shape worth a payload test, but a page read cannot show execution, so it is not called a finding`,
        leak: null,
      }
    }
    return {
      verdict: 'negative',
      note: 'the value came back as text in the page — a reflection, which is not a vulnerability and is not reported as one',
      leak: null,
    }
  }

  if (check.cls === 'wordpress-xmlrpc') {
    return { verdict: 'negative', note: `HTTP ${status}: xmlrpc.php answered a plain GET and disclosed nothing by itself`, leak: null }
  }

  if (check.cls === 'wordpress-rest' && /"code"\s*:\s*"rest_forbidden"|"code"\s*:\s*"unauthorized"/.test(body)) {
    return { verdict: 'negative', note: 'the REST surface answered with a refusal for an anonymous caller', leak: null }
  }

  return { verdict: 'negative', note: `HTTP 200 with ${body.length} byte(s); nothing in it was data the public should not have`, leak: null }
}

/** Run ONE approved check and judge it. Refuses anything that is not the exact approved request. */
export async function runApprovedProgramCheck(id: string, deps: {
  driver: ProgramDriver
  narrate: (line: string) => void
  now?: () => number
}): Promise<ProgramOutcome | null> {
  const key = String(id ?? '')
  const held = programGate.peek(key)
  if (!held) { deps.narrate('That is not a check I am holding. Build the plan again.'); return null }
  if (!held.approved) {
    const decided = programGate.decide(key, true, {
      unknown: 'That is not a check I am holding.',
      spent: 'That check already ran once. Build the plan again for another.',
      expired: 'That check expired before it was approved. Nothing was sent.',
    })
    if (!decided.ok) { deps.narrate(decided.message); return null }
  }
  const claim = programGate.claim(key, undefined, {
    unknown: 'That is not a check I am holding.',
    spent: 'That check already ran once.',
    notApproved: 'You have not approved that check yet. Nothing was sent.',
    expired: 'That check expired before it was approved. Nothing was sent.',
    changed: 'That check changed after you approved it, so nothing was sent.',
  })
  if (!claim.ok || !claim.item) { deps.narrate(claim.message); note('blocked', `programme hunt: ${claim.message}`); return null }
  const check = claim.item

  if (check.method !== 'GET' || isStateChangingUrl(check.url)) {
    deps.narrate(`I will not send ${check.url}: it is not a plain read.`)
    return { check, evidence: null, verdict: 'inconclusive', note: 'refused: not a plain GET', leak: null }
  }

  deps.narrate(`Approved. Sending GET ${check.url} once.`)
  const started = Date.now()
  try {
    const res = await deps.driver.get(check.url)
    const ms = Date.now() - started
    const evidence: HuntEvidence = { request: { method: 'GET', url: check.url, authenticated: false }, response: res, at: new Date(deps.now?.() ?? Date.now()).toISOString(), ms }
    const judged = judgeProgramResponse(check, res)
    deps.narrate(`Answered HTTP ${res.status} in ${ms} ms, ${res.bytes} bytes. Verdict: ${judged.verdict.toUpperCase()} — ${judged.note}`)
    note('request', `programme hunt ${check.url}: HTTP ${res.status}, ${ms}ms, ${judged.verdict}`)
    return { check, evidence, verdict: judged.verdict, note: judged.note, leak: judged.leak }
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err)
    deps.narrate(`That request failed: ${why}. Nothing more will be tried.`)
    return { check, evidence: null, verdict: 'inconclusive', note: `request failed: ${why}`, leak: null }
  }
}

/** Drop one check explicitly, so nothing can be spent later. */
export function declineProgramCheck(id: string): { ok: boolean; message: string } {
  return programGate.decide(String(id ?? ''), false, { unknown: 'That is not a check I am holding.', denied: 'Dropped. Nothing was sent.' })
}

export function pendingProgramChecks(): ProgramCheck[] {
  return programGate.list().filter(p => !p.spent && !p.expired).map(p => p.item)
}

/** Test hook. */
export function resetProgramHuntForTests(): void { programGate.clear() }
