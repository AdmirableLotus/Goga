import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  WebLearnService, buildNotes, independentSources, hostOf, valuesAgree, noteMayAct, whyNoteMayNotAct,
  describeNote, parseClaims, type PageReading, type NoteSource, type VerifiedNote,
} from '../webLearning'

// The verified-note policy. These tests prove the decisions the user asked for: a note is only
// "verified" when two or more independent hosts agree on the same claim with excerpts that really
// exist on those pages; one host twice, or one page citing the other, is one source; a real
// disagreement is recorded with both sides; recall labels each note; an acting path refuses an
// unverified one; forget works by id and by topic; a stale note is marked not deleted; the rate
// limit and the kill switch stop saves.

function tmpFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'goga-vnote-')), 'web-learning.json')
}

const reading = (url: string, value: string, opts: Partial<PageReading> & { excerpt?: string; key?: string } = {}): PageReading => {
  const excerpt = opts.excerpt ?? `The page says ${value} is the answer.`
  return {
    url,
    title: hostOf(url),
    retrievedAt: '2026-12-01T00:00:00.000Z',
    text: opts.text ?? `Some text. ${excerpt} More text.`,
    claims: [{ key: opts.key ?? 'atr-multiplier', statement: `${value}`, value, excerpt }],
  }
}

describe('a verified note is two independent hosts that agree', () => {
  it('one source is saved as unverified', async () => {
    const notes = await buildNotes('atr stops', [reading('https://a.com/x', '2x ATR')])
    expect(notes).toHaveLength(1)
    expect(notes[0].status).toBe('unverified')
    expect(notes[0].sources).toHaveLength(1)
  })

  it('two independent hosts agreeing is verified with both sources', async () => {
    const notes = await buildNotes('atr stops', [
      reading('https://a.com/x', '2x ATR'),
      reading('https://b.org/y', '2x ATR'),
    ])
    expect(notes).toHaveLength(1)
    expect(notes[0].status).toBe('verified')
    expect(new Set(notes[0].sources.map(s => s.host))).toEqual(new Set(['a.com', 'b.org']))
    expect(notes[0].sources.every(s => s.excerpt.length > 0)).toBe(true)
  })

  it('the same host twice is not two sources', async () => {
    const notes = await buildNotes('atr stops', [
      reading('https://a.com/x', '2x ATR'),
      reading('https://a.com/y', '2x ATR'),
    ])
    expect(notes[0].status).toBe('unverified')
    expect(new Set(notes[0].sources.map(s => s.host)).size).toBe(1)
  })

  it('a page that cites the other does not count as a second confirmation', async () => {
    const first = reading('https://a.com/original', '2x ATR', { text: 'The page says 2x ATR is the answer.' })
    const second = reading('https://b.org/copy', '2x ATR', {
      text: 'According to https://a.com/original the page says 2x ATR is the answer.',
    })
    const notes = await buildNotes('atr stops', [first, second])
    expect(notes[0].status).toBe('unverified')
  })

  it('sources that disagree are recorded as conflicting with both sides, never averaged', async () => {
    const notes = await buildNotes('atr stops', [
      reading('https://a.com/x', '2x ATR'),
      reading('https://b.org/y', '3x ATR'),
    ])
    expect(notes).toHaveLength(1)
    expect(notes[0].status).toBe('conflicting')
    expect(notes[0].positions).toHaveLength(2)
    const values = notes[0].positions!.map(p => p.text).sort()
    expect(values).toEqual(['2x ATR', '3x ATR'])
    expect(notes[0].claim).not.toContain('2.5')
  })

  it('a claim whose excerpt is not on its page cannot be verified', async () => {
    const notes = await buildNotes('atr stops', [
      reading('https://a.com/x', '2x ATR', { excerpt: 'a sentence that is not on the page at all', text: 'The page talks about risk and stops in general.' }),
      reading('https://b.org/y', '2x ATR', { excerpt: 'another sentence not on the b page', text: 'The b page also talks about something else entirely.' }),
    ])
    // Grounding fails on both, so the note exists but is not verified off a made-up excerpt.
    expect(notes[0].status).toBe('unverified')
  })

  it('the same fact stated under different keys still verifies across two hosts', async () => {
    const a: PageReading = {
      url: 'https://a.com/x', title: 'A', retrievedAt: '2026-12-01T00:00:00.000Z',
      text: 'Use a two-period ATR stop multiplier of 2.',
      claims: [{ key: 'stop-multiplier', statement: 'use a two-period atr stop multiplier of 2', value: 'two-period atr stop multiplier of 2', excerpt: 'Use a two-period ATR stop multiplier of 2.' }],
    }
    const b: PageReading = {
      url: 'https://b.org/y', title: 'B', retrievedAt: '2026-12-01T00:00:00.000Z',
      text: 'A two-period ATR stop multiplier of 2 is standard.',
      claims: [{ key: 'atr-stop-setting', statement: 'a two-period atr stop multiplier of 2 is standard', value: 'two-period atr stop multiplier of 2', excerpt: 'A two-period ATR stop multiplier of 2 is standard.' }],
    }
    const notes = await buildNotes('atr', [a, b])
    expect(notes).toHaveLength(1)
    expect(notes[0].status).toBe('verified')
  })
})

describe('the equivalence comparator settles wording, never values', () => {
  it('unrelated claims on two hosts do not become a fake conflict', async () => {
    const a: PageReading = {
      url: 'https://a.com/x', title: 'A', retrievedAt: '2026-12-01T00:00:00.000Z',
      text: 'The 403 code means access is forbidden.',
      claims: [{ key: '403-definition', statement: '403 means access is forbidden', value: 'access is forbidden', excerpt: 'The 403 code means access is forbidden.' }],
    }
    const b: PageReading = {
      url: 'https://b.org/y', title: 'B', retrievedAt: '2026-12-01T00:00:00.000Z',
      text: 'A 403 example uses GET /hello.html.',
      claims: [{ key: '403-example', statement: 'a 403 example uses get /hello.html', value: 'GET /hello.html', excerpt: 'A 403 example uses GET /hello.html.' }],
    }
    const notes = await buildNotes('http 403', [a, b], undefined, async () => 'unrelated')
    expect(notes.every(n => n.status !== 'conflicting')).toBe(true)
  })

  it('two hosts stating the same fact in different words agree through the comparator', async () => {
    const a: PageReading = {
      url: 'https://a.com/x', title: 'A', retrievedAt: '2026-12-01T00:00:00.000Z',
      text: 'The server understood the request but refused to process it.',
      claims: [{ key: '403-definition', statement: 'the server understood the request but refused to process it', value: 'The server understood the request but refused to process it', excerpt: 'The server understood the request but refused to process it.' }],
    }
    const b: PageReading = {
      url: 'https://b.org/y', title: 'B', retrievedAt: '2026-12-01T00:00:00.000Z',
      text: 'Access to the requested resource is forbidden.',
      claims: [{ key: '403-definition', statement: 'access to the requested resource is forbidden', value: 'HTTP 403 is an HTTP status code meaning access to the requested resource is forbidden.', excerpt: 'Access to the requested resource is forbidden.' }],
    }
    const notes = await buildNotes('http 403', [a, b], undefined, async () => 'agree')
    expect(notes).toHaveLength(1)
    expect(notes[0].status).toBe('verified')
  })

  it('a numeric conflict is never overridden into agreement by the comparator', async () => {
    // Same key, different numbers: the comparator cannot merge them even if it says "agree".
    const a: PageReading = {
      url: 'https://a.com/x', title: 'A', retrievedAt: '2026-12-01T00:00:00.000Z', text: 'Use a stop multiplier of 2x ATR.',
      claims: [{ key: 'atr', statement: 'use 2x atr', value: '2x ATR', excerpt: 'Use a stop multiplier of 2x ATR.' }],
    }
    const b: PageReading = {
      url: 'https://b.org/y', title: 'B', retrievedAt: '2026-12-01T00:00:00.000Z', text: 'Use a stop multiplier of 3x ATR.',
      claims: [{ key: 'atr', statement: 'use 3x atr', value: '3x ATR', excerpt: 'Use a stop multiplier of 3x ATR.' }],
    }
    const notes = await buildNotes('atr stops', [a, b], undefined, async () => 'agree')
    expect(notes).toHaveLength(1)
    expect(notes[0].status).toBe('conflicting')
    expect(notes[0].positions!.map(p => p.text).sort()).toEqual(['use 2x atr', 'use 3x atr'])
  })

  it('a cross-key "disagree" from the comparator cannot fabricate a conflict', async () => {
    // Different keys (the model named the claims differently) and the comparator wrongly says
    // disagree: that must not become a conflict, because separate claims on different keys are the norm.
    const a: PageReading = {
      url: 'https://a.com/x', title: 'A', retrievedAt: '2026-12-01T00:00:00.000Z', text: 'A 403 example uses a custom page.',
      claims: [{ key: '403-example', statement: 'a 403 example uses a custom page', value: 'custom page', excerpt: 'A 403 example uses a custom page.' }],
    }
    const b: PageReading = {
      url: 'https://b.org/y', title: 'B', retrievedAt: '2026-12-01T00:00:00.000Z', text: 'The server understood the request but refused it.',
      claims: [{ key: '403-definition', statement: 'the server understood the request but refused it', value: 'server refused the request', excerpt: 'The server understood the request but refused it.' }],
    }
    const notes = await buildNotes('http 403', [a, b], undefined, async () => 'disagree')
    expect(notes.every(n => n.status !== 'conflicting')).toBe(true)
  })

  it('a comparator that says disagree leaves the sources in conflict', async () => {
    const notes = await buildNotes('http 403', [
      reading('https://a.com/x', 'the request is refused'),
      reading('https://b.org/y', 'the resource is forbidden'),
    ], undefined, async () => 'disagree')
    expect(notes[0].status).toBe('conflicting')
  })
})

describe('independentSources', () => {
  const src = (url: string): NoteSource => ({ url, host: hostOf(url), retrievedAt: '2026-12-01T00:00:00.000Z', excerpt: 'e' })
  it('drops a duplicate host', () => {
    expect(independentSources([src('https://a.com/1'), src('https://a.com/2')])).toHaveLength(1)
  })
  it('drops a page citing another in the set', () => {
    const a = src('https://a.com/1')
    const b = src('https://b.org/2')
    expect(independentSources([a, b], { 'https://b.org/2': 'see https://a.com/1 for this' })).toHaveLength(1)
  })
})

describe('value agreement', () => {
  it('treats the same number written differently as agreeing', () => {
    expect(valuesAgree('2x ATR', '2 × ATR')).toBe(true)
    expect(valuesAgree('risk 1% per trade', 'risk 1 % per trade')).toBe(true)
  })
  it('treats different numbers as disagreeing', () => {
    expect(valuesAgree('2x ATR', '3x ATR')).toBe(false)
  })
})

describe('recall presents status', () => {
  const note = (over: Partial<VerifiedNote>): VerifiedNote => ({
    id: 1, topic: 'atr', claim: 'Use 2x ATR', status: 'unverified', createdAt: new Date().toISOString(),
    sources: [{ url: 'https://a.com', host: 'a.com', retrievedAt: '2026-12-01T00:00:00.000Z', excerpt: 'x' }],
    ...over,
  })
  it('labels an unverified note and its single source', () => {
    const text = describeNote(note({ status: 'unverified' }), 1)
    expect(text).toContain('UNVERIFIED')
    expect(text).toContain('1 source')
    expect(text).toContain('not confirmed independently')
    expect(text.toLowerCase()).toContain('today')
  })
  it('labels a verified note with two independent sources', () => {
    const text = describeNote(note({
      status: 'verified',
      sources: [
        { url: 'https://a.com', host: 'a.com', retrievedAt: '2026-12-01T00:00:00.000Z', excerpt: 'x' },
        { url: 'https://b.org', host: 'b.org', retrievedAt: '2026-12-01T00:00:00.000Z', excerpt: 'y' },
      ],
    }), 1)
    expect(text).toContain('VERIFIED')
    expect(text).toContain('2 independent sources')
  })
  it('shows both sides of a conflicting note', () => {
    const text = describeNote(note({
      status: 'conflicting',
      positions: [
        { text: '2x ATR', sources: [{ url: 'https://a.com', host: 'a.com', retrievedAt: '2026-12-01T00:00:00.000Z', excerpt: 'x' }] },
        { text: '3x ATR', sources: [{ url: 'https://b.org', host: 'b.org', retrievedAt: '2026-12-01T00:00:00.000Z', excerpt: 'y' }] },
      ],
    }), 1)
    expect(text).toContain('CONFLICTING')
    expect(text).toContain('2x ATR')
    expect(text).toContain('3x ATR')
  })
})

describe('acting paths refuse unverified notes', () => {
  it('noteMayAct is false for unverified/conflicting/stale, true only for verified', () => {
    const base: VerifiedNote = {
      id: 1, topic: 't', claim: 'c', status: 'verified', createdAt: '2026-12-01T00:00:00.000Z',
      sources: [
        { url: 'https://a.com', host: 'a.com', retrievedAt: '2026-12-01T00:00:00.000Z', excerpt: 'x' },
        { url: 'https://b.org', host: 'b.org', retrievedAt: '2026-12-01T00:00:00.000Z', excerpt: 'y' },
      ],
    }
    expect(noteMayAct(base)).toBe(true)
    expect(noteMayAct({ ...base, status: 'unverified' })).toBe(false)
    expect(noteMayAct({ ...base, status: 'conflicting' })).toBe(false)
    expect(noteMayAct({ ...base, stale: true })).toBe(false)
    expect(whyNoteMayNotAct({ ...base, status: 'unverified' })).toContain('unverified')
    expect(whyNoteMayNotAct({ ...base, status: 'conflicting' })).toContain('disagree')
    expect(whyNoteMayNotAct({ ...base, stale: true })).toContain('no longer resolve')
  })
})

describe('WebLearnService: recall, forget, stale, rate limit, kill switch', () => {
  let file: string
  const noopChat = async () => 'answer from notes'
  beforeEach(() => { file = tmpFile() })
  afterEach(() => { try { fs.rmSync(path.dirname(file), { recursive: true, force: true }) } catch { /* ignore */ } })

  function seed(svc: WebLearnService): void {
    // Reach into the store the same way a real save would, via a controlled learn path is network;
    // here we write the store file directly and reload.
    void svc
  }

  const writeStore = (notes: VerifiedNote[]): void => { fs.writeFileSync(file, JSON.stringify({ notes })) }

  it('forget by id removes one note', () => {
    writeStore([
      { id: 1, topic: 'stops', claim: 'Use 2x ATR', status: 'unverified', createdAt: '2026-12-01T00:00:00.000Z', sources: [{ url: 'https://a.com', host: 'a.com', retrievedAt: '2026-12-01T00:00:00.000Z', excerpt: 'x' }] },
      { id: 2, topic: 'sizing', claim: 'Risk 1%', status: 'unverified', createdAt: '2026-12-01T00:00:00.000Z', sources: [{ url: 'https://b.org', host: 'b.org', retrievedAt: '2026-12-01T00:00:00.000Z', excerpt: 'y' }] },
    ])
    const svc = new WebLearnService(file, { chat: noopChat })
    expect(svc.forget(1)).toBe(true)
    expect(svc.list().map(n => n.id)).toEqual([2])
  })

  it('forget by topic removes every matching note', () => {
    writeStore([
      { id: 1, topic: 'atr stops', claim: 'Use 2x ATR', status: 'unverified', createdAt: '2026-12-01T00:00:00.000Z', sources: [{ url: 'https://a.com', host: 'a.com', retrievedAt: '2026-12-01T00:00:00.000Z', excerpt: 'x' }] },
      { id: 2, topic: 'position sizing', claim: 'Risk 1%', status: 'unverified', createdAt: '2026-12-01T00:00:00.000Z', sources: [{ url: 'https://b.org', host: 'b.org', retrievedAt: '2026-12-01T00:00:00.000Z', excerpt: 'y' }] },
    ])
    const svc = new WebLearnService(file, { chat: noopChat })
    expect(svc.forget({ topic: 'atr' })).toBe(1)
    expect(svc.list().map(n => n.id)).toEqual([2])
  })

  it('a stale note is marked, not deleted', async () => {
    writeStore([
      { id: 1, topic: 'stops', claim: 'Use 2x ATR', status: 'verified', createdAt: '2026-12-01T00:00:00.000Z',
        sources: [
          { url: 'https://a.com', host: 'a.com', retrievedAt: '2026-12-01T00:00:00.000Z', excerpt: 'x' },
          { url: 'https://b.org', host: 'b.org', retrievedAt: '2026-12-01T00:00:00.000Z', excerpt: 'y' },
        ] },
    ])
    const svc = new WebLearnService(file, { chat: noopChat })
    const res = await svc.recheck(async () => false) // nothing resolves
    expect(res.stale).toBe(1)
    const kept = new WebLearnService(file, { chat: noopChat }).list()
    expect(kept).toHaveLength(1)
    expect(kept[0].stale).toBe(true)
  })

  it('the rate limit refuses past its cap', async () => {
    // Seed the save history so the cap is already spent, and prove learn refuses before saving.
    const now = Date.now()
    fs.writeFileSync(file, JSON.stringify({ notes: [], saveTimes: Array.from({ length: 3 }, () => now) }))
    const svc = new WebLearnService(file, { chat: noopChat }, { maxSavesPerHour: 3 })
    expect(svc.savesBlocked()).toContain('limit')
    const res = await svc.learn('anything')
    expect(res.blocked).toContain('limit')
    expect(res.saved).toHaveLength(0)
    expect(svc.list()).toHaveLength(0)
  })

  it('the kill switch stops saves', async () => {
    let on = false
    const svc = new WebLearnService(file, { chat: noopChat }, { savesEnabled: () => on })
    expect(svc.savesBlocked()).toContain('kill switch')
    const res = await svc.learn('anything')
    expect(res.blocked).toContain('kill switch')
    expect(res.saved).toHaveLength(0)
    on = true // turning it on lets the (network-free, empty) path run; nothing to save here
    expect(svc.savesBlocked()).toBe('')
  })

  it('recall answer appends the status block so a note cannot look settled', async () => {
    writeStore([
      { id: 1, topic: 'stops', claim: 'Use 2x ATR', status: 'unverified', createdAt: new Date().toISOString(), sources: [{ url: 'https://a.com', host: 'a.com', retrievedAt: '2026-12-01T00:00:00.000Z', excerpt: 'x' }] },
    ])
    const svc = new WebLearnService(file, { chat: async () => 'It is 2x ATR.' })
    const ans = await svc.answer('what about stops')
    expect(ans).toContain('It is 2x ATR.')
    expect(ans).toContain('UNVERIFIED')
    expect(ans).toContain('https://a.com')
  })

  it('actingNotes hands back none for an unverified note', () => {
    writeStore([
      { id: 1, topic: 'stops', claim: 'Use 2x ATR', status: 'unverified', createdAt: new Date().toISOString(), sources: [{ url: 'https://a.com', host: 'a.com', retrievedAt: '2026-12-01T00:00:00.000Z', excerpt: 'x' }] },
    ])
    const svc = new WebLearnService(file, { chat: noopChat })
    const { usable, refused } = svc.actingNotes('stops')
    expect(usable).toHaveLength(0)
    expect(refused).toHaveLength(1)
    expect(refused[0].why).toContain('unverified')
  })
})

describe('parseClaims', () => {
  it('reads claims and drops anything malformed', () => {
    const raw = JSON.stringify({ claims: [
      { key: 'atr', statement: 'Use 2x ATR', value: '2x ATR', excerpt: 'The page says 2x ATR.' },
      { key: '', statement: 'no key' },
    ] })
    const c = parseClaims(raw)
    expect(c).toHaveLength(1)
    expect(c[0].key).toBe('atr')
  })
  it('bad JSON yields no claims', () => {
    expect(parseClaims('not json')).toEqual([])
  })
  it('salvages complete claims from a response cut off mid-array', () => {
    const truncated = '{"claims":[{"key":"a","statement":"First claim","value":"1","excerpt":"one"},{"key":"b","statement":"Second claim","value":"2","excerpt":"two"},{"key":"c","statem'
    const c = parseClaims(truncated)
    expect(c.map(x => x.key)).toEqual(['a', 'b'])
  })
})
