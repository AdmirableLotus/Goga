import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { WebLearnService, type Lesson } from '../webLearning'

// Goga's own honest standard (recorded in his learning store) says saved research must be
// kept in persistent memory, carry source URL + retrieval date + a concise summary, treat
// webpage text as untrusted data, and be provable: saved research survives a restart and
// can be retrieved for a related question. These tests prove exactly that.

const noopChat = async () => 'cited answer'

function tmpFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'goga-web-')), 'web-learning.json')
}

const lesson = (over: Partial<Lesson> = {}): Lesson => ({
  id: 1,
  topic: 'position sizing',
  title: 'Risk per trade',
  url: 'https://example.com/sizing',
  learnedAt: '2026-11-04T00:00:00.000Z',
  note: 'Risk 0.5-1% per trade.',
  excerpt: 'Risk 1% of equity per trade.',
  ...over,
})

describe('WebLearnService persistence + recall', () => {
  let file: string
  beforeEach(() => { file = tmpFile() })
  afterEach(() => { try { fs.rmSync(path.dirname(file), { recursive: true, force: true }) } catch { /* ignore */ } })

  it('saved research survives a restart and is retrievable for a related question', async () => {
    fs.writeFileSync(file, JSON.stringify({ lessons: [lesson()] }))

    const first = new WebLearnService(file, { chat: noopChat })
    expect(first.list()).toHaveLength(1)

    // Simulate a restart: a fresh instance constructed on the same persistent store.
    const restarted = new WebLearnService(file, { chat: noopChat })
    expect(restarted.list()).toHaveLength(1)
    expect(restarted.list()[0].url).toBe('https://example.com/sizing')
    expect(restarted.list()[0].learnedAt).toBe('2026-11-04T00:00:00.000Z')
    expect(restarted.list()[0].note).toBe('Risk 0.5-1% per trade.')

    const answer = await restarted.answer('how much should I risk per trade on position sizing?')
    expect(answer).toContain('cited answer')                 // answered from saved notes
    expect(answer).toContain('https://example.com/sizing')   // source link carried through
    expect(answer).toContain('Sources:')                     // cited
  })

  it('answers honestly when nothing relevant is saved', async () => {
    const svc = new WebLearnService(file, { chat: noopChat })
    const answer = await svc.answer('anything at all')
    expect(answer.toLowerCase()).toContain('no saved web research')
  })

  it('a persisted removal also survives a restart', () => {
    fs.writeFileSync(file, JSON.stringify({ lessons: [lesson(), lesson({ id: 2, url: 'https://example.com/other' })] }))

    const first = new WebLearnService(file, { chat: noopChat })
    expect(first.forget(1)).toBe(true)
    expect(first.list()).toHaveLength(1)

    const restarted = new WebLearnService(file, { chat: noopChat })
    expect(restarted.list()).toHaveLength(1)
    expect(restarted.list()[0].id).toBe(2)
  })
})
