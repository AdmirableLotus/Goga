/**
 * Choosing which of the user's OWN tabs Goga works in — for ANY imported programme, not only Cantina.
 *
 * `cantinaTab.ts` answers this for Cantina by hard-coding its three hosts. That was right while
 * Cantina was the only programme the co-pilot run could work, and it is wrong the moment the same
 * pipeline is pointed at a HackerOne programme: `bounties.cantina.xyz` is not in inDrive's scope,
 * and `indrive.com` is not a Cantina host, so a Cantina-only filter can never attach to an inDrive
 * tab — the run would report "no tab" on a tab the user is looking at.
 *
 * So the host set is DERIVED FROM THE PROGRAMME'S OWN STORED ASSETS here, using the same matching
 * rule the scope gate uses (`hostMatches`), rather than being a second, hand-written list. That is
 * the property that matters: a host this file accepts is a host the scope gate will also accept,
 * because both read the same asset records.
 *
 * The rule, in the order it is applied, is the same three-step rule as Cantina's:
 *
 *   1. Only http/https pages on a host the programme's own eligible assets cover. Everything else
 *      is not a candidate at all — never chosen, never focused, never navigated.
 *   2. Of those, the tab the user has FOCUSED.
 *   3. Otherwise the VISIBLE one; otherwise the first in the browser's tab order.
 */

import { hostMatches } from '../security/scope'
import type { ProgramImport } from '../../../shared/security'

/** One tab the browser reported, and what its own page said about visibility. */
export interface ProgramTabCandidate {
  url: string
  title: string
  visible: boolean
  focused: boolean
  index: number
}

export type ProgramTabRule =
  | 'the tab you have focused'
  | 'the visible tab in its window'
  | 'the first tab on that programme\'s hosts'

export interface ProgramTabChoice {
  tab: ProgramTabCandidate
  rule: ProgramTabRule
  /** How many OTHER tabs on the same programme's hosts were open. They are not touched. */
  alsoOpen: number
}

/**
 * The host patterns a programme's own eligible assets authorise, as host patterns.
 *
 * A URL asset contributes its hostname; a wildcard contributes the wildcard. A non-web asset
 * (an app id, a CIDR, source code) contributes nothing, because it can never be a browser tab.
 */
export function programHostPatterns(program: ProgramImport | null): string[] {
  if (!program) return []
  const out: string[] = []
  for (const asset of program.assets ?? []) {
    if (!asset.eligibleForSubmission) continue
    const raw = String(asset.identifier ?? '').trim()
    if (!raw) continue
    const type = String(asset.assetType ?? '').toLowerCase()
    if (type === 'cidr' || type === 'ip_address' || type === 'ip') continue
    if (type === 'source_code' || type === 'other' || type === 'google_play_app_id' || type === 'apple_store_app_id') continue
    let hostPart = raw
    try {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) hostPart = new URL(raw).hostname
    } catch { continue }
    const slash = hostPart.indexOf('/')
    if (slash > 0) hostPart = hostPart.slice(0, slash)
    hostPart = hostPart.toLowerCase().replace(/\.$/, '')
    if (!hostPart) continue
    if (!out.includes(hostPart)) out.push(hostPart)
  }
  return out
}

/** True when a host is covered by one of the programme's own eligible assets. */
export function isProgramHost(host: string, patterns: string[]): boolean {
  const h = String(host ?? '').trim().toLowerCase().replace(/\.$/, '')
  if (!h) return false
  return patterns.some(p => hostMatches(p, h))
}

/** True for an http(s) URL on a host the programme covers. */
export function isProgramUrl(url: string, patterns: string[]): boolean {
  try {
    const u = new URL(String(url ?? ''))
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false
    return isProgramHost(u.hostname, patterns)
  } catch { return false }
}

/**
 * Pick one tab on the programme's own hosts, or null when there is none.
 *
 * A tab on any other host is filtered out before anything looks at it, which is what makes
 * "a tab on a different site is never selected" true by construction.
 */
export function chooseProgramTab(tabs: ProgramTabCandidate[], patterns: string[]): ProgramTabChoice | null {
  const candidates = (tabs ?? []).filter(t => isProgramUrl(t.url, patterns))
  if (!candidates.length) return null
  const ordered = [...candidates].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
  const focused = ordered.find(t => t.focused)
  if (focused) return { tab: focused, rule: 'the tab you have focused', alsoOpen: ordered.length - 1 }
  const visible = ordered.find(t => t.visible)
  if (visible) return { tab: visible, rule: 'the visible tab in its window', alsoOpen: ordered.length - 1 }
  return { tab: ordered[0], rule: 'the first tab on that programme\'s hosts', alsoOpen: ordered.length - 1 }
}

/** The narration line for a choice, naming the programme and why this tab. */
export function describeProgramChoice(choice: ProgramTabChoice, programName: string): string {
  const title = choice.tab.title || '(no title)'
  const parts = [`Using your tab "${title}" — ${choice.tab.url}. It is ${choice.rule}, and its host is in ${programName}'s scope.`]
  if (choice.tab.visible && !choice.tab.focused) {
    parts.push('That tab is the front tab of a window that does not have your focus right now, so it is in another window. I did not bring it forward.')
  }
  if (choice.alsoOpen > 0) {
    parts.push(`${choice.alsoOpen} other tab${choice.alsoOpen === 1 ? ' is' : 's are'} open on that programme's hosts; I left ${choice.alsoOpen === 1 ? 'it' : 'them'} alone.`)
  }
  return parts.join(' ')
}

/**
 * What Goga says when there is no tab on the programme's hosts. It OFFERS one; it does not open one.
 *
 * The offer names the exact address so the user is not asked to guess, and says plainly that the
 * tab would be a new one Goga opens rather than the tab they already had.
 */
export function noProgramTabMessage(programName: string, openAt: string | null): string {
  const where = openAt ? ` If you want one, say "open ${programName} in Brave" and I will open ${openAt}` : ` If you want one, open a page on ${programName}'s in-scope hosts in Brave yourself`
  return `Your Brave has no tab open on any host in ${programName}'s scope, so there is nothing to attach to and I did not open anything.`
    + `${where} — that is a new tab Goga opens, not the tab you already had, and I will say so when it is done.`
    + ' I will not fall back to another browser.'
}

/**
 * The one address worth offering to open for a programme: its first eligible web asset.
 *
 * A wildcard is not an address, so it is skipped. What comes back is a real host the programme
 * lists, which is what makes the offer concrete rather than "go find the site".
 */
export function openableAssetFor(program: ProgramImport | null): string | null {
  if (!program) return null
  for (const asset of program.assets ?? []) {
    if (!asset.eligibleForSubmission) continue
    const raw = String(asset.identifier ?? '').trim()
    if (!raw || raw.includes('*')) continue
    const type = String(asset.assetType ?? '').toLowerCase()
    if (type === 'cidr' || type === 'ip_address' || type === 'ip') continue
    if (type === 'source_code' || type === 'other' || type === 'google_play_app_id' || type === 'apple_store_app_id') continue
    return /^https?:\/\//i.test(raw) ? raw : `https://${raw}/`
  }
  return null
}
