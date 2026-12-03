import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * Choosing the user's own Cantina tab, and never any other tab.
 *
 * The rule lives in a pure module so it can be pinned without a browser. What is pinned here is the
 * whole safety claim of the existing-tab path: only a Cantina host is ever a candidate, the stated
 * order resolves several Cantina tabs, and a page on another host cannot be chosen even when it is
 * the focused one.
 */

vi.mock('../../../services/logs', () => ({ LogService: { getInstance: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) } }))

import {
  CANTINA_TAB_HOSTS, NO_CANTINA_TAB, chooseCantinaTab, describeChoice, isCantinaHost, isCantinaUrl,
  type CantinaTabCandidate,
} from '../cantinaTab'

const tab = (url: string, index: number, extra: Partial<CantinaTabCandidate> = {}): CantinaTabCandidate => ({
  url, title: `title for ${url}`, visible: false, focused: false, index, ...extra,
})

beforeEach(() => vi.clearAllMocks())

describe('what counts as a Cantina tab', () => {
  it('accepts the three published hosts and their subdomains', () => {
    expect(isCantinaHost('cantina.xyz')).toBe(true)
    expect(isCantinaHost('bounties.cantina.xyz')).toBe(true)
    expect(isCantinaHost('cantina.security')).toBe(true)
    expect(isCantinaHost('app.cantina.xyz')).toBe(true)
    expect(isCantinaHost('a.b.cantina.security')).toBe(true)
    expect(CANTINA_TAB_HOSTS).toContain('bounties.cantina.xyz')
  })

  it('refuses lookalike and unrelated hosts', () => {
    // A host that merely ENDS in the same letters is not Cantina.
    expect(isCantinaHost('notcantina.xyz')).toBe(false)
    expect(isCantinaHost('cantina.xyz.evil.com')).toBe(false)
    expect(isCantinaHost('example.com')).toBe(false)
    expect(isCantinaHost('cantina.xyz')).toBe(true)
    expect(isCantinaUrl('chrome-extension://abc/popup.html')).toBe(false)
    expect(isCantinaUrl('about:blank')).toBe(false)
    expect(isCantinaUrl('https://cantina.xyz')).toBe(true)
  })
})

describe('several open tabs: which one is chosen', () => {
  it('is never a tab on another host, even when that tab is the focused one', () => {
    const chosen = chooseCantinaTab([
      tab('https://claude.ai/chat/abc', 0, { focused: true, visible: true }),
      tab('https://app.alpaca.markets/dashboard', 1, { visible: true }),
      tab('https://bounties.cantina.xyz/cantina/bug-bounty', 2, { visible: true }),
    ])
    expect(chosen).not.toBeNull()
    expect(chosen!.tab.url).toContain('bounties.cantina.xyz')
    expect(chosen!.rule).toBe('the visible tab in its window')
  })

  it('returns null when there is no Cantina tab at all, and says so in words', () => {
    const chosen = chooseCantinaTab([
      tab('https://claude.ai/chat/abc', 0, { focused: true }),
      tab('https://www.paramountplus.com/shows/x', 1),
    ])
    expect(chosen).toBeNull()
    // The refusal is a sentence that offers to open one rather than opening one.
    expect(NO_CANTINA_TAB).toMatch(/no tab open on a Cantina host/i)
    expect(NO_CANTINA_TAB).toMatch(/did not open anything/i)
    expect(NO_CANTINA_TAB).toMatch(/say "open Cantina in Brave"/i)
  })

  it('prefers the focused tab, and says that is why', () => {
    const chosen = chooseCantinaTab([
      tab('https://cantina.xyz/bounties/one', 0, { visible: true }),
      tab('https://bounties.cantina.xyz/cantina/bug-bounty', 1, { visible: true, focused: true }),
    ])
    expect(chosen!.tab.url).toContain('bounties.cantina.xyz')
    expect(chosen!.rule).toBe('the tab you have focused')
    expect(chosen!.alsoOpen).toBe(1)
  })

  it('with Cantina tabs open but none focused, takes the visible one and notes it is another window', () => {
    const chosen = chooseCantinaTab([
      tab('https://cantina.xyz/bounties/one', 0, { visible: false }),
      tab('https://cantina.xyz/bounties/two', 1, { visible: true }),
    ])
    expect(chosen!.rule).toBe('the visible tab in its window')
    // Visible but not focused is the observation that means "a different Brave window".
    expect(describeChoice(chosen!)).toMatch(/another window/i)
    expect(describeChoice(chosen!)).toMatch(/did not bring it forward/i)
  })

  it('with all Cantina tabs in the background, falls back to the browser\'s own tab order', () => {
    const chosen = chooseCantinaTab([
      tab('https://cantina.xyz/bounties/two', 7),
      tab('https://cantina.xyz/bounties/one', 2),
    ])
    expect(chosen!.tab.url).toContain('/one')
    expect(chosen!.rule).toBe('the first Cantina tab in the browser\'s tab order')
  })

  it('the description names the tab by its title, so the user can see which one', () => {
    const chosen = chooseCantinaTab([
      { url: 'https://bounties.cantina.xyz/cantina/bug-bounty', title: 'Cantina Bounty · Cantina Bounties', visible: true, focused: true, index: 3 },
    ])
    expect(describeChoice(chosen!)).toContain('Cantina Bounty · Cantina Bounties')
    expect(describeChoice(chosen!)).toContain('https://bounties.cantina.xyz/cantina/bug-bounty')
  })
})
