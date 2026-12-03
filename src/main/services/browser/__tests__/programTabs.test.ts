import { describe, expect, it } from 'vitest'
import {
  chooseProgramTab, describeProgramChoice, isProgramHost, isProgramUrl, noProgramTabMessage,
  openableAssetFor, programHostPatterns,
} from '../programTabs'
import type { ProgramImport } from '../../../../shared/security'

/**
 * Tab choice for ANY programme, not only Cantina.
 *
 * The property that has to hold is the same one `cantinaTab.test.ts` pins for Cantina: a tab on a
 * host the programme does not cover can never be selected. The difference is where the host set
 * comes from — here it is derived from the programme's own stored assets.
 */

const prog = (assets: { identifier: string; assetType: string; eligibleForSubmission: boolean }[]): ProgramImport => ({
  id: 'p1', source: 'hackerone', handle: 'indrive', name: 'inDrive',
  url: 'https://hackerone.com/indrive', importedAt: '2026-12-03T00:00:00.000Z',
  policy: '', submissionState: 'open', offersBounties: true,
  assets: assets.map(a => ({ ...a, eligibleForBounty: true, maxSeverity: null, instruction: null })),
  exclusions: [], skipped: [], notes: '',
})

describe('the host set comes from the stored programme', () => {
  it('takes hostnames and wildcards, and never an app id or a range', () => {
    const p = prog([
      { identifier: 'couriers.indrive.com', assetType: 'URL', eligibleForSubmission: true },
      { identifier: 'https://*.indriverapp.com', assetType: 'WILDCARD', eligibleForSubmission: true },
      { identifier: 'sinet.startup.inDriver', assetType: 'GOOGLE_PLAY_APP_ID', eligibleForSubmission: true },
      { identifier: '10.0.0.0/8', assetType: 'CIDR', eligibleForSubmission: true },
    ])
    expect(programHostPatterns(p).sort()).toEqual(['*.indriverapp.com', 'couriers.indrive.com'])
  })

  it('ignores an asset the programme marks not eligible', () => {
    const p = prog([{ identifier: 'servicos.indrive.com', assetType: 'URL', eligibleForSubmission: false }])
    expect(programHostPatterns(p)).toEqual([])
    expect(isProgramHost('servicos.indrive.com', programHostPatterns(p))).toBe(false)
  })

  it('a wildcard covers the apex and any depth below it, and nothing else', () => {
    const patterns = programHostPatterns(prog([{ identifier: '*.indriver.com', assetType: 'WILDCARD', eligibleForSubmission: true }]))
    expect(isProgramHost('indriver.com', patterns)).toBe(true)
    expect(isProgramHost('a.b.indriver.com', patterns)).toBe(true)
    expect(isProgramHost('notindriver.com', patterns)).toBe(false)
    expect(isProgramHost('indriver.com.evil.example', patterns)).toBe(false)
  })

  it('refuses a non-http URL even on a covered host', () => {
    const patterns = ['couriers.indrive.com']
    expect(isProgramUrl('https://couriers.indrive.com/x', patterns)).toBe(true)
    expect(isProgramUrl('javascript:alert(1)//couriers.indrive.com', patterns)).toBe(false)
    expect(isProgramUrl('chrome-extension://couriers.indrive.com/x', patterns)).toBe(false)
  })

  it('cannot select a Cantina tab for an inDrive programme, or the reverse', () => {
    const patterns = programHostPatterns(prog([{ identifier: 'couriers.indrive.com', assetType: 'URL', eligibleForSubmission: true }]))
    expect(chooseProgramTab([{ url: 'https://bounties.cantina.xyz/cantina/bug-bounty', title: 'C', visible: true, focused: true, index: 0 }], patterns)).toBeNull()
  })
})

describe('choosing one tab', () => {
  const patterns = ['*.indrive.com', '*.indriverapp.com']

  it('prefers the focused tab', () => {
    const c = chooseProgramTab([
      { url: 'https://indrive.com/', title: 'home', visible: true, focused: false, index: 0 },
      { url: 'https://couriers.indrive.com/', title: 'couriers', visible: false, focused: true, index: 1 },
    ], patterns)
    expect(c?.tab.title).toBe('couriers')
    expect(c?.rule).toBe('the tab you have focused')
    expect(c?.alsoOpen).toBe(1)
  })

  it('falls back to the visible tab, then to the first', () => {
    const vis = chooseProgramTab([
      { url: 'https://a.indrive.com/', title: 'a', visible: false, focused: false, index: 0 },
      { url: 'https://b.indrive.com/', title: 'b', visible: true, focused: false, index: 1 },
    ], patterns)
    expect(vis?.tab.title).toBe('b')
    const first = chooseProgramTab([
      { url: 'https://a.indrive.com/', title: 'a', visible: false, focused: false, index: 2 },
      { url: 'https://b.indrive.com/', title: 'b', visible: false, focused: false, index: 3 },
    ], patterns)
    expect(first?.tab.title).toBe('a')
  })

  it('returns null rather than picking an unrelated tab', () => {
    expect(chooseProgramTab([
      { url: 'https://mail.google.com/', title: 'mail', visible: true, focused: true, index: 0 },
    ], patterns)).toBeNull()
  })

  it('says which tab and that it did not bring it forward', () => {
    const line = describeProgramChoice({
      tab: { url: 'https://couriers.indrive.com/', title: 'couriers', visible: true, focused: false, index: 0 },
      rule: 'the visible tab in its window', alsoOpen: 0,
    }, 'inDrive')
    expect(line).toContain('another window')
    expect(line).toContain("inDrive's scope")
  })
})

describe('saying so when there is no tab, and offering one', () => {
  it('names the address it would open, and that it would be a new tab', () => {
    const msg = noProgramTabMessage('inDrive', 'https://indrive.com/')
    expect(msg).toContain('did not open anything')
    expect(msg).toContain('https://indrive.com/')
    expect(msg).toContain('new tab')
    expect(msg).toContain('will not fall back to another browser')
  })

  it('offers a real host, never a wildcard', () => {
    const p = prog([
      { identifier: '*.indrive.com', assetType: 'WILDCARD', eligibleForSubmission: true },
      { identifier: 'couriers.indrive.com', assetType: 'URL', eligibleForSubmission: true },
    ])
    expect(openableAssetFor(p)).toBe('https://couriers.indrive.com/')
  })

  it('offers nothing when every eligible asset is a wildcard', () => {
    expect(openableAssetFor(prog([{ identifier: '*.indrive.com', assetType: 'WILDCARD', eligibleForSubmission: true }]))).toBeNull()
    expect(openableAssetFor(null)).toBeNull()
  })
})
