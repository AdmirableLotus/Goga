import { randomBytes, randomUUID } from 'crypto'
import { SingleUseGate } from '../approval/singleUse'
import { audit } from '../security/store'
import {
  isStateChangingUrl, judgeAuthorization, unwrapTrpc,
  type HuntAction, type HuntClass, type HuntDeps, type HuntEvidence, type HuntOutcome, type ReconStep,
} from './authHunt'

/**
 * Record to the audit trail, and never let the audit's own failure become the result of a request.
 *
 * Breadcrumb: a failing audit call inside the request's try/catch would be reported to the user as
 * "that request failed", which would be false — the request may have run. The trail is important,
 * but it must not be able to rewrite what happened.
 */
function note(kind: 'request' | 'blocked' | 'note', detail: string): void {
  try { audit(kind, detail) } catch { /* the trail is best-effort; the outcome is not */ }
}

/**
 * Running the authenticated hunt, one exact request at a time, each behind an approval.
 *
 * The sequence is the same shape as the co-pilot run, and for the same reason: the user should read
 * what is about to happen in the words of the thing that is about to happen, and nothing should
 * leave the machine before he says so.
 *
 *   1. Say what is being enumerated, and why — no request yet.
 *   2. Put each check in front of the SINGLE-USE gate as an exact request, so one approval covers
 *      one request and nothing else.
 *   3. Run the ones he approved, record the real request and the real response, and judge them.
 *   4. Report negatives as negatives, and never promote an inconclusive check.
 *
 * There is no write path in this file. `isStateChangingUrl` refuses a mutation-shaped URL before it
 * can be composed, and the driver has no method that could send one.
 */

/** An action waiting for approval, with everything the user needs to judge it. */
export interface PendingCheck {
  action: HuntAction
}

export const huntGate = new SingleUseGate<HuntAction>(
  a => [a.request.method, a.request.url].join('\u0000'),
  () => Date.now(),
  15 * 60_000,
)

export interface PlanResult {
  /** The checks that were composed and are now waiting for approval. */
  pending: HuntAction[]
  /** Checks refused before they could be composed, with the reason. */
  refused: { id: string; title: string; reason: string }[]
  message: string
}

/**
 * Compose the plan: every step in scope, none of them a write, each offered to the gate.
 *
 * Nothing is sent here. The narration says what each check is and that it is waiting.
 */
export function composeHunt(steps: ReconStep[], deps: Pick<HuntDeps, 'resolveScope' | 'narrate'>): PlanResult {
  const pending: HuntAction[] = []
  const refused: { id: string; title: string; reason: string }[] = []

  for (const step of steps) {
    if (isStateChangingUrl(step.url)) {
      refused.push({ id: step.id, title: step.title, reason: 'the URL names a state-changing endpoint, and this hunt only reads' })
      deps.narrate(`Skipping "${step.title}": ${step.url} names a state-changing endpoint, so it is not something this hunt sends.`)
      continue
    }
    const scope = deps.resolveScope(step.url)
    if (!scope.allowed) {
      refused.push({ id: step.id, title: step.title, reason: scope.reason })
      deps.narrate(`Skipping "${step.title}": ${scope.reason}`)
      continue
    }
    const action: HuntAction = {
      id: `hunt-${randomBytes(6).toString('hex')}`,
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      title: step.title,
      huntClass: step.huntClass,
      request: { method: 'GET', url: step.url, authenticated: true },
      scopeRule: scope.rule ?? '(no named rule — the program covers this host)',
      expect: step.expect,
      worthIfProven: worthFor(step.huntClass),
    }
    huntGate.offer(action)
    pending.push(action)
    deps.narrate(`Prepared — not sent: "${step.title}" is ${action.request.method} ${step.url}. In scope by ${action.scopeRule}.`)
  }

  const message = pending.length
    ? renderAsk(pending, refused)
    : `Nothing could be prepared in scope, so nothing will be sent.${refused.length ? ` ${refused.length} check(s) were refused, each for the reason above.` : ''}`
  return { pending, refused, message }
}

/** What a proven bug of this class is worth, in the programme's own severity words. */
function worthFor(cls: HuntClass): string {
  switch (cls) {
    case 'authorization':
    case 'idor':
      return 'Cantina rates "Unauthorized access to sensitive user data" as Critical ($5,000) and "Ability to perform actions as a privileged user" as Critical ($5,000).'
    case 'stored-xss':
      return 'Cantina rates "Cross-Site Scripting (XSS) with significant impact" as High ($2,000).'
    case 'csrf':
      return 'Cantina lists "Authentication bypass" as High ($2,000); a token-less state change is weighed as an authentication/authorisation weakness.'
    default:
      return 'Reconnaissance alone is not a vulnerability and is worth nothing on its own.'
  }
}

/** The approval text. One block per request, each with its own id. */
export function renderAsk(pending: HuntAction[], refused: { id: string; title: string; reason: string }[]): string {
  const lines: string[] = []
  lines.push('**Waiting for your approval — nothing has been sent.**')
  lines.push('')
  lines.push(`I have ${pending.length} read-only check(s) composed. Each one is a GET that reads your own account, `
    + 'using the session already in your tab. Nothing here writes, posts, deletes or submits.')
  lines.push('')
  for (const a of pending) {
    lines.push(`**${a.title}** — \`${a.request.method} ${a.request.url}\``)
    lines.push(`  • in scope: ${a.scopeRule}`)
    lines.push(`  • I expect: ${a.expect}`)
    lines.push(`  • if this were broken: ${a.worthIfProven}`)
    lines.push(`  • approve: \`approve ${a.id}\``)
    lines.push('')
  }
  if (refused.length) {
    lines.push(`Refused before sending (${refused.length}): ` + refused.map(r => `"${r.title}" — ${r.reason}`).join('; '))
    lines.push('')
  }
  lines.push('Say `approve <id>` for one of them. One approval runs exactly one request; '
    + 'the rest stay waiting and cost nothing until you name them. '
    + 'Any change to a request invalidates its approval and I will ask again. '
    + 'I will not sign in, will not submit a report, and will not touch another person\'s data.')
  return lines.join('\n')
}

/** Run ONE approved check and judge it. Refuses everything that is not the exact approved request. */
export async function runApprovedCheck(id: string, deps: HuntDeps & { userAccount?: string | null }): Promise<HuntOutcome | null> {
  const key = String(id ?? '')
  const held = huntGate.peek(key)
  if (!held) {
    deps.narrate('That is not a check I am holding. Start the hunt again.')
    return null
  }
  if (!held.approved) {
    const decided = huntGate.decide(key, true, {
      unknown: 'That is not a check I am holding.',
      spent: 'That check already ran once. Start the hunt again for another.',
      expired: 'That check expired before it was approved. Nothing was sent.',
    })
    if (!decided.ok) { deps.narrate(decided.message); return null }
  }
  const claim = huntGate.claim(key, undefined, {
    unknown: 'That is not a check I am holding.',
    spent: 'That check already ran once.',
    notApproved: 'You have not approved that check yet. Nothing was sent.',
    expired: 'That check expired before it was approved. Nothing was sent.',
    changed: 'That check changed after you approved it, so nothing was sent. Start the hunt again.',
  })
  if (!claim.ok || !claim.item) { deps.narrate(claim.message); note('blocked', `authenticated hunt: ${claim.message}`); return null }
  const action = claim.item

  // Re-check at the moment of sending: the gate binds the approval, this binds the send.
  if (isStateChangingUrl(action.request.url)) {
    deps.narrate(`I will not send ${action.request.url}: it names a state-changing endpoint.`)
    return { action, evidence: null, verdict: 'inconclusive', note: 'refused: state-changing endpoint', leak: null }
  }
  const scope = deps.resolveScope(action.request.url)
  if (!scope.allowed) {
    deps.narrate(`I will not send ${action.request.url}: it is not in scope — ${scope.reason}`)
    return { action, evidence: null, verdict: 'inconclusive', note: `refused: out of scope — ${scope.reason}`, leak: null }
  }

  deps.narrate(`Approved. Sending ${action.request.method} ${action.request.url} once.`)
  const started = Date.now()
  try {
    const res = await deps.driver.get(action.request.url)
    const ms = Date.now() - started
    const evidence: HuntEvidence = {
      request: action.request,
      response: res,
      at: new Date(deps.now?.() ?? Date.now()).toISOString(),
      ms,
    }
    const unwrapped = unwrapTrpc(res.body)
    const judged = judgeAuthorization({
      status: res.status,
      body: res.body,
      userAccount: deps.userAccount ?? null,
      ownerSeen: null,
      fromOwnSession: true,
    })
    deps.narrate(`Answered HTTP ${res.status} in ${ms} ms, ${res.bytes} bytes. Verdict: ${judged.verdict.toUpperCase()} — ${judged.note}`)
    note('request', `authenticated hunt ${action.request.url}: HTTP ${res.status}, ${ms}ms, ${judged.verdict}`)
    return { action, evidence, verdict: judged.verdict, note: `${judged.note}${unwrapped.ok ? '' : ` (tRPC error: ${unwrapped.errorCode})`}`, leak: judged.leak }
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err)
    deps.narrate(`That request failed: ${why}. Nothing more will be tried.`)
    return { action, evidence: null, verdict: 'inconclusive', note: `request failed: ${why}`, leak: null }
  }
}

/** Refuse a check explicitly, so the gate drops it and nothing can be spent later. */
export function declineHuntAction(id: string): { ok: boolean; message: string } {
  const result = huntGate.decide(String(id ?? ''), false, {
    unknown: 'That is not a check I am holding.',
    denied: 'Dropped. Nothing was sent.',
  })
  return { ok: result.ok, message: result.message }
}

/** A fresh ghost id, so a foreign-but-valid identifier test names nobody real. */
export function freshGhostId(): string { return randomUUID() }

/** What is waiting. Read-only; the page lists it. */
export function pendingChecks(): HuntAction[] {
  return huntGate.list().filter(p => !p.spent && !p.expired).map(p => p.item)
}

/** Test hook. */
export function resetHuntForTests(): void { huntGate.clear() }
