import { randomBytes } from 'crypto'
import { SingleUseGate } from '../approval/singleUse'
import { audit } from '../security/store'
import { decideJoinTarget } from '../lab/joinScope'
import type { BravePageRead, BraveSessionStatus } from './braveSession'
import type { TabChoice } from './cantinaTab'

/**
 * The co-pilot bounty run: work a Cantina bounty in the tab the user already has open, narrate
 * every step as it happens, and stop for the user's approval before anything leaves the machine.
 *
 * This module is the procedure, not the browser. It takes a driver (the real one is the Brave
 * session), a narration sink (the real one is the chat), and a scope resolver (the real one is
 * `decideJoinTarget`, which reads the active program's own published scope). That shape is what
 * lets the whole sequence be tested without a browser, and what keeps the narration honest: every
 * line is written at the moment the step that produced it returned.
 *
 * THE ORDER IS THE SAFETY MODEL:
 *
 *   1. Attach to an EXISTING Cantina tab. If there is none, say so and stop — never open one, never
 *      fall back to another browser, never touch a tab on another site.
 *   2. Read the page that is already there and say what it holds.
 *   3. Check the candidate target against the imported program's own scope, and quote the rule.
 *   4. Compose ONE exact action and offer it to the single-use gate. Stop.
 *
 * Nothing is navigated, clicked or sent before the gate is claimed, and the gate only opens after
 * the user approves that exact action. Goga never signs in and never submits a report; there is no
 * code here that could do either.
 */

/** One line the user sees in chat, as the step happens. */
export type Narrate = (line: string) => void

/** The slice of the Brave session a run needs. Injected, so the rule is testable. */
export interface CoPilotTabDriver {
  /** Attach to an existing Cantina tab. Never opens one. */
  attachExistingTab(): Promise<{
    ok: boolean
    status: BraveSessionStatus
    choice: TabChoice | null
    message: string
  }>
  /** Read the page already in that tab, without navigating it. */
  readOpenTab(): Promise<{ ok: boolean; read: BravePageRead | null; message: string }>
  /** Load one address in that same tab and report what the page did. Only after an approval. */
  visitInTab(url: string): Promise<{ status: number | null; title: string; bodyText: string }>
  /** The tab the run is working in, for the approval text. */
  currentTab(): { url: string; title: string } | null
}

/** What the scope check said, reduced to what the run and the approval text need. */
export interface ScopeVerdict {
  url: string
  allowed: boolean
  rule: string | null
  reason: string
  via: string | null
}

export interface BountyRunDeps {
  driver: CoPilotTabDriver
  narrate: Narrate
  /** Resolve one candidate URL against the active program's scope. */
  resolveScope: (url: string) => ScopeVerdict
  /** The in-scope candidate URLs to consider, in the order they should be tried. */
  candidates: () => string[]
  now?: () => number
}

/** The item the user approves. Every field of it is in the approval text. */
export interface BountyAction {
  id: string
  expiresAt: string
  /** The tab it runs in, so an approval cannot be spent in a different tab. */
  tabUrl: string
  tabTitle: string
  /** The exact address that will be loaded in that tab. */
  url: string
  method: 'GET'
  /** The unique value the request carries, so a reflection can be told from a coincidence. */
  marker: string
  /** Why it is in scope, quoting the program's rule. */
  scopeRule: string
  scopeReason: string
  /** What the run expects to see. Not a claim; an expectation to test. */
  expect: string
}

/** The gate. An approval is bound to the exact tab and the exact address. */
export const bountyActionGate = new SingleUseGate<BountyAction>(
  a => [a.tabUrl, a.url, a.method].join('\u0000'),
  () => Date.now(),
  10 * 60_000,
)

export interface RunResult {
  ok: boolean
  /** The action waiting for approval, when one was composed. */
  action: BountyAction | null
  /** What the chat reply should carry after the narration lines. */
  message: string
}

/**
 * The whole co-pilot sequence, up to the approval ask. SENDS NOTHING.
 *
 * Each step narrates before and after it runs, so the user reads the plan at the moment it is
 * carried out rather than in a summary afterwards. Any refusal stops the run where it happened and
 * says which step it was.
 */
export async function startCoPilotRun(deps: BountyRunDeps): Promise<RunResult> {
  const say = deps.narrate

  say('Attaching to the Brave window you already have open, not opening a new tab.')
  const attached = await deps.driver.attachExistingTab()
  if (!attached.ok || !attached.choice) {
    say(attached.message)
    audit('blocked', `co-pilot bounty: no existing Cantina tab to attach to in everyday Brave`)
    return { ok: false, action: null, message: attached.message }
  }
  const tab = attached.choice
  // The tab line is the choice's own words: title, address, and the rule that picked it.
  say(`Attached. ${attached.message}`)

  say('Reading the page that is already in that tab — I am not reloading it.')
  const read = await deps.driver.readOpenTab()
  if (!read.ok || !read.read) {
    say(`I could not read that page: ${read.message}`)
    return { ok: false, action: null, message: read.message }
  }
  const text = read.read.text ?? ''
  const looksLikeProgram = /bounty|scope|in scope|reward|severity|out of scope/i.test(text)
  say(
    `The page reads "${read.read.title || '(no title)'}" (${text.length} characters of visible text). `
    + (looksLikeProgram
      ? 'It has the bounty program wording on it — scope, reward or severity language.'
      : 'I do not see scope or reward wording on it, so it may be a directory page rather than a program page.'),
  )

  say('Checking the target against the scope of the program you have imported. Nothing is sent for this check.')
  const candidates = deps.candidates()
  if (!candidates.length) {
    const message = 'No in-scope asset could be read from the active program, so there is nothing to check against. '
      + 'Import the Cantina program on the Security page first. Nothing was prepared.'
    say(message)
    return { ok: false, action: null, message }
  }

  let chosen: ScopeVerdict | null = null
  for (const url of candidates.slice(0, 4)) {
    const verdict = deps.resolveScope(url)
    say(
      verdict.allowed
        ? `Scope: ${url} is IN SCOPE — ${verdict.rule ? `the program's rule "${verdict.rule}" covers it` : verdict.reason}.`
        : `Scope: ${url} is refused — ${verdict.reason}`,
    )
    if (verdict.allowed && !chosen) chosen = verdict
  }
  if (!chosen) {
    const message = 'Every candidate was refused by the program\'s own scope, so I have nothing in scope to test. '
      + 'I did not prepare a request and nothing was sent.'
    say(message)
    return { ok: false, action: null, message }
  }

  const tabNow = deps.driver.currentTab()
  const marker = reflectionMarker()
  const action: BountyAction = {
    id: `bounty-${randomBytes(6).toString('hex')}`,
    expiresAt: new Date((deps.now?.() ?? Date.now()) + 10 * 60_000).toISOString(),
    tabUrl: tabNow?.url || tab.tab.url,
    tabTitle: tabNow?.title || tab.tab.title,
    url: probeUrlFor(chosen.url, marker),
    method: 'GET',
    marker,
    scopeRule: chosen.rule ?? '(no named rule — the program covers this host)',
    scopeReason: chosen.reason,
    expect: `The page to load normally. I look for the value "${marker}" in the page that comes back. `
      + 'If it is there in a form a browser would not execute, that is a reflection and not a bug. '
      + 'If it is not there at all, there is nothing here and I will say so rather than call it a finding.',
  }
  bountyActionGate.offer(action)
  audit('note', `co-pilot bounty action composed for ${action.url} in tab "${action.tabTitle}" — nothing sent`)

  const message = [
    `**Waiting for your approval — nothing has been sent.**`,
    '',
    `In your tab: "${action.tabTitle}" — ${action.tabUrl}`,
    `The exact action: ${action.method} ${action.url}`,
    `The only value I am sending is the marker "${action.marker}" in the q parameter.`,
    `Why it is in scope: ${action.scopeRule}. ${action.scopeReason}`,
    `What I expect to see: ${action.expect}`,
    '',
    'What will NOT happen without your words: nothing is loaded, nothing is sent, nothing is submitted, '
      + 'and no report is written. I will not sign in for you and I will not submit a report at any point — those are yours.',
    '',
    `Approve this exact action: approve ${action.id}`,
    'If anything about it changes, the approval stops matching and I will ask again.',
  ].join('\n')
  say(`Composed one exact action and stopped for your approval: ${action.method} ${action.url} (approve ${action.id}).`)
  return { ok: true, action, message }
}

export interface ApprovedRunResult {
  ok: boolean
  sent: boolean
  message: string
  /** What the page did, when the request ran. */
  observed: { status: number | null; title: string; reflected: boolean; executed: boolean; inVisibleText: boolean } | null
}

/**
 * Where a reflected value came back: in the page's own markup, or only inside a script payload.
 *
 * This is the difference that decides whether a reflection is worth a second look. A value echoed
 * into markup is one thing; a value sitting inside a JSON string in an RSC or framework payload
 * never becomes markup and is not an XSS at all. That is not a guess: the live Cantina pages
 * echoed the probe marker only inside such a script block, and nowhere in the rendered text.
 */
export function classifyReflection(bodyText: string, marker: string): {
  found: boolean
  inVisibleText: boolean
} {
  const m = String(marker ?? '')
  if (!m) return { found: false, inVisibleText: false }
  const text = String(bodyText ?? '')
  if (!text.includes(m)) return { found: false, inVisibleText: false }

  // Walk the document once, tracking whether the position is between <script> and </script>.
  let inScript = false
  let markup = ''
  let cursor = 0
  while (cursor < text.length) {
    const open = text.indexOf('<script', cursor)
    const close = text.indexOf('</script>', cursor)
    const next = open >= 0 && (close < 0 || open < close) ? open : close
    if (next < 0) { if (!inScript) markup += text.slice(cursor); break }
    if (next === open) {
      if (!inScript) markup += text.slice(cursor, open)
      inScript = true
      cursor = open + 7
    } else {
      inScript = false
      cursor = close + 9
    }
  }
  const inVisibleText = markup.includes(m)
  return { found: true, inVisibleText }
}

/**
 * Spend the approval for one exact action and carry it out in that tab.
 *
 * Order: record the user's approval of THAT item → claim it (approved, unspent, unexpired,
 * unchanged) → load that one address in that one tab → read the title and text → decide what it is.
 * The verdict rule is fixed: a marker in the text is a reflection and is NEVER reported as a
 * finding. `executed` is pinned false here, because this request carries no payload that could
 * prove execution — a page read cannot.
 */
export async function approveAndRun(
  id: string,
  deps: BountyRunDeps,
): Promise<ApprovedRunResult> {
  const key = String(id ?? '')
  // Approve only if the user has not already approved it. Re-deciding an approved item would
  // re-bind the fingerprint to whatever the item says NOW, which would quietly legitimise a change
  // made after the approval — exactly what the fingerprint exists to catch.
  const before = bountyActionGate.peek(key)
  if (!before) {
    const message = 'That is not an action I am holding. Start the run again.'
    deps.narrate(message)
    return { ok: false, sent: false, message, observed: null }
  }
  if (!before.approved) {
    const decided = bountyActionGate.decide(key, true, {
      unknown: 'That is not an action I am holding. Start the run again.',
      spent: 'That action has already been carried out once. It works once — start the run again for another.',
      expired: 'That action expired before it was approved. Nothing was loaded. Start the run again.',
    })
    if (!decided.ok) {
      deps.narrate(decided.message)
      audit('blocked', `co-pilot bounty action not run: ${decided.message}`)
      return { ok: false, sent: false, message: decided.message, observed: null }
    }
  }

  const claim = bountyActionGate.claim(key, undefined, {
    unknown: 'That is not an action I am holding. Start the run again.',
    spent: 'That action has already been carried out once. It works once — start the run again for another.',
    notApproved: 'You have not approved that action yet. Nothing was loaded and nothing was sent.',
    expired: 'That action expired before it was approved. Nothing was loaded. Start the run again.',
    changed: 'That action changed after you approved it, so nothing was loaded. Start the run again.',
  })
  if (!claim.ok || !claim.item) {
    deps.narrate(claim.message)
    audit('blocked', `co-pilot bounty action not run: ${claim.message}`)
    return { ok: false, sent: false, message: claim.message, observed: null }
  }
  const action = claim.item

  deps.narrate(`Approved. Loading ${action.method} ${action.url} in your tab "${action.tabTitle}" — this one request, once.`)
  const started = Date.now()
  try {
    const visit = await deps.driver.visitInTab(action.url)
    const elapsed = Date.now() - started
    const seen = classifyReflection(visit.bodyText, action.marker)
    // A page load cannot show script execution: this request carries a plain value, not a payload.
    const executed = false
    deps.narrate(`The page answered HTTP ${visit.status ?? '—'} after ${elapsed} ms, titled "${visit.title || '(no title)'}".`)
    deps.narrate(
      seen.found
        ? `The marker "${action.marker}" came back in the page${seen.inVisibleText ? ', in the text the page shows' : ', inside a script payload rather than as markup'}.`
        : `The marker "${action.marker}" did not come back in the page.`,
    )
    const lines = [
      `It ran once, in your tab, and is now spent. HTTP ${visit.status ?? '—'}, ${elapsed} ms.`,
      `The page title is "${visit.title || '(no title)'}".`,
      seen.found
        ? `The marker "${action.marker}" came back in the page${seen.inVisibleText ? ', in the text the page shows' : ', inside a script payload rather than as page markup'}.`
        : `The marker "${action.marker}" did not come back in the page at all.`,
      'This was a plain value in a URL, not a script payload, so it cannot show me script execution. '
        + 'A reflection is not a finding and I will not report one as a finding. '
        + 'Nothing was submitted and no report was written — getting to a verified finding is your call, and the submission is yours.',
    ]
    audit('request', `co-pilot bounty read ${action.url}: HTTP ${visit.status ?? '—'}, ${elapsed}ms, ${seen.found ? (seen.inVisibleText ? 'marker as text' : 'marker in script payload') : 'no marker'}`)
    return {
      ok: true, sent: true, message: lines.join(' '),
      observed: { status: visit.status, title: visit.title, reflected: seen.found, executed, inVisibleText: seen.inVisibleText },
    }
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err)
    deps.narrate(`That request failed: ${why}. Nothing more will be tried.`)
    return { ok: false, sent: false, message: `That request failed: ${why}`, observed: null }
  }
}

/** Refuse an action explicitly, so the gate drops it and nothing can be spent later. */
export function declineAction(id: string): { ok: boolean; message: string } {
  const result = bountyActionGate.decide(String(id ?? ''), false, {
    unknown: 'That is not an action I am holding.',
    denied: 'Dropped. Nothing was loaded and nothing was sent.',
  })
  return { ok: result.ok, message: result.message }
}

/**
 * The account handle the page itself shows, or null. Read from the page, never from a cookie.
 *
 * Cantina's header renders the unread-count badge and then the handle, as in "Bounties Findings
 * Balance 1 akondrat24". So the handle is the token right AFTER a bare small integer in that header
 * run, and the nav words ("Bounties", "Findings", "Balance") are excluded by name. A handle that
 * cannot be found returns null, which the judge treats as "ownership unknown" rather than guessing.
 */
export function accountFromPage(text: string): string | null {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim()
  const NAV = new Set(['bounties', 'findings', 'balance', 'bounty', 'settings', 'notifications'])
  // "… Balance 1 akondrat24 All bounties …" — the handle follows the badge count.
  const afterBadge = /\b\d{1,4}\s+([a-zA-Z0-9][a-zA-Z0-9_.-]{2,30})\s+(?:All bounties|Bounties|Findings|Balance)\b/.exec(t)
  if (afterBadge && !NAV.has(afterBadge[1].toLowerCase())) return afterBadge[1]
  // "Signed in as X" / "Account: X" when the app phrases it.
  const named = /(?:Signed in as|Account)\s*:?\s*([a-zA-Z0-9][a-zA-Z0-9_.-]{2,30})\b/.exec(t)
  if (named && !NAV.has(named[1].toLowerCase())) return named[1]
  return null
}

/** The https origin of a URL string, or null. Used to pin every request to the tab's own host. */
export function originOf(url: string): string | null {
  try {
    const u = new URL(String(url ?? ''))
    return u.protocol === 'https:' ? u.origin : null
  } catch { return null }
}

/** What is waiting for an answer. Read-only; the page shows it. */
export function pendingActions(): BountyAction[] {
  return bountyActionGate.list().filter(p => !p.spent && !p.expired).map(p => p.item)
}

/** Test hook: forget held actions so one test cannot see another's. */
export function resetBountyActionsForTests(): void {
  bountyActionGate.clear()
}

/** The marker a reflection probe carries. Unique enough that a hit cannot be coincidence. */
export function reflectionMarker(): string {
  return `osz${randomBytes(4).toString('hex')}`
}

/**
 * Turn one in-scope asset into the exact address a reflection probe would load.
 *
 * A bounty is not found by loading a homepage. The cheapest real test of the most common web bug
 * is: put a unique value in a parameter the page reads, load the page, and see whether that value
 * comes back in the page's own markup. Everything about that test is decided here, so the approval
 * text can state the exact string that will be sent.
 */
export function probeUrlFor(assetUrl: string, marker: string): string {
  try {
    const u = new URL(assetUrl)
    u.searchParams.set('q', marker)
    return u.toString()
  } catch { return assetUrl }
}
export function candidatesFromProgram(program: { assets: { identifier: string; eligibleForSubmission: boolean }[] } | null): string[] {
  if (!program) return []
  const out: string[] = []
  for (const asset of program.assets) {
    if (!asset.eligibleForSubmission) continue
    const raw = String(asset.identifier ?? '').trim()
    if (!raw || raw.includes('*')) continue
    const url = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
    if (!/^https:\/\//i.test(url)) continue
    if (!out.includes(url)) out.push(url)
  }
  return out
}

/** The scope resolver production uses: the active program's own published rules. */
export function programScopeResolver(url: string): ScopeVerdict {
  const decision = decideJoinTarget(url)
  return {
    url,
    allowed: decision.allowed,
    rule: decision.rule,
    reason: decision.reason,
    via: decision.via,
  }
}
