/**
 * Choosing which of the user's OWN tabs Goga works in.
 *
 * Everyday mode used to open a tab of its own in the user's Brave. The user asked for the
 * opposite: work in the Cantina tab he already has open, so the session, the scroll position and
 * the tab he is looking at are the ones he is using.
 *
 * The rule this file encodes, and the reason it is a separate pure module rather than a few lines
 * inside the session: choosing the wrong tab is the one mistake that would put an automation in a
 * tab the user never meant it to touch. So the decision is a function with no browser in it, and it
 * can only ever return a Cantina tab.
 *
 * THE RULE, in the order it is applied:
 *
 *   1. Only http/https pages whose host is cantina.xyz, bounties.cantina.xyz or cantina.security,
 *      or a subdomain of one of those. A page on any other host is not a candidate at all — it is
 *      never chosen, never focused, and never navigated.
 *   2. Of those, the tab the user has FOCUSED (`document.hasFocus()`), because that is the most
 *      recently used one in Chromium.
 *   3. Otherwise the tab that is VISIBLE in its window — the front tab of a window the user is not
 *      currently typing in. Goga says so, because that tab may be in another Brave window.
 *   4. Otherwise, when Cantina tabs are open but all are in background windows, the first one in
 *      the browser's own tab order.
 *
 * Every answer names which of those three applied, so the narration can say why this tab.
 */

/** The hosts a Cantina bounty page is published on. Subdomains of each count. */
export const CANTINA_TAB_HOSTS = ['cantina.xyz', 'bounties.cantina.xyz', 'cantina.security'] as const

/** True for a host that is Cantina or a subdomain of it. Nothing else. */
export function isCantinaHost(host: string): boolean {
  const h = String(host ?? '').trim().toLowerCase().replace(/\.$/, '')
  if (!h) return false
  return CANTINA_TAB_HOSTS.some(base => h === base || h.endsWith(`.${base}`))
}

/** True for an http(s) URL on a Cantina host. A `chrome-extension:` or `about:` page is not one. */
export function isCantinaUrl(url: string): boolean {
  try {
    const u = new URL(String(url ?? ''))
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false
    return isCantinaHost(u.hostname)
  } catch { return false }
}

/** One tab the browser reported, and what its own page said about visibility. */
export interface CantinaTabCandidate {
  url: string
  title: string
  /** `document.visibilityState === 'visible'` — the front tab of its window. */
  visible: boolean
  /** `document.hasFocus()` — the tab the user is actually in. */
  focused: boolean
  /** Position in the browser's own tab order, so "first" has a meaning. */
  index: number
}

/** Why this tab was the one. Printed in the narration line, verbatim. */
export type TabRule =
  | 'the tab you have focused'
  | 'the visible tab in its window'
  | 'the first Cantina tab in the browser\'s tab order'

export interface TabChoice {
  tab: CantinaTabCandidate
  rule: TabRule
  /** How many OTHER Cantina tabs were open. They are not touched. */
  alsoOpen: number
}

/**
 * Pick one Cantina tab out of everything the browser has open, or null when there is none.
 *
 * A non-Cantina candidate is filtered out before anything else looks at it, which is what makes
 * "a tab on a different host is never selected" true by construction rather than by care.
 */
export function chooseCantinaTab(tabs: CantinaTabCandidate[]): TabChoice | null {
  const cantina = (tabs ?? []).filter(t => isCantinaUrl(t.url))
  if (!cantina.length) return null
  const ordered = [...cantina].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
  const focused = ordered.find(t => t.focused)
  if (focused) return { tab: focused, rule: 'the tab you have focused', alsoOpen: ordered.length - 1 }
  const visible = ordered.find(t => t.visible)
  if (visible) return { tab: visible, rule: 'the visible tab in its window', alsoOpen: ordered.length - 1 }
  return { tab: ordered[0], rule: 'the first Cantina tab in the browser\'s tab order', alsoOpen: ordered.length - 1 }
}

/**
 * The narration line for a choice: which tab, by title, and why.
 *
 * Written here rather than at the call site so the reply and the live log say the same thing, and
 * so the "in another window" fact is stated from the observation that produced it (visible but not
 * focused) rather than guessed.
 */
export function describeChoice(choice: TabChoice): string {
  const title = choice.tab.title || '(no title)'
  const parts = [`Using your tab "${title}" — ${choice.tab.url}. It is ${choice.rule}.`]
  if (choice.tab.visible && !choice.tab.focused) {
    parts.push('That tab is the front tab of a Brave window that does not have your focus right now, so it is in another window. I did not bring it forward.')
  }
  if (choice.alsoOpen > 0) {
    parts.push(`${choice.alsoOpen} other Cantina tab${choice.alsoOpen === 1 ? ' is' : 's are'} open; I left ${choice.alsoOpen === 1 ? 'it' : 'them'} alone.`)
  }
  return parts.join(' ')
}

/** What Goga says when the browser has no Cantina tab. It offers one; it does not open one. */
export const NO_CANTINA_TAB =
  'Your Brave has no tab open on a Cantina host (cantina.xyz, bounties.cantina.xyz or cantina.security), '
  + 'so there is nothing to attach to and I did not open anything. If you want one, say "open Cantina in Brave" '
  + 'and I will open bounties.cantina.xyz — that is a new tab Goga opens, not the tab you already had, and I will '
  + 'say so when it is done.'
