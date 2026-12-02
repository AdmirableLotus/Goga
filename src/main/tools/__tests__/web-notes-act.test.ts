import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/goga-test', getAppPath: () => '/tmp/goga-test', getVersion: () => '0.0.0-test', isPackaged: false,
    commandLine: { getSwitchValue: () => '', appendSwitch: () => {} }, whenReady: () => new Promise(() => {}), on: () => {},
    requestSingleInstanceLock: () => false, quit: () => {}, setAppUserModelId: () => {}, disableHardwareAcceleration: () => {}, setAsDefaultProtocolClient: () => true },
  ipcMain: { handle: () => {}, on: () => {} },
  BrowserWindow: class { static getAllWindows() { return [] } },
  shell: { openExternal: async () => {} },
  safeStorage: { isEncryptionAvailable: () => false },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}))

import { ToolRegistry } from '../registry'
import { initWebLearn, type VerifiedNote } from '../../services/webLearning'
import '../webNotes'

// The acting door. Anything that could act must come through web.notes.verified, which must refuse
// an unverified, conflicting or stale note rather than hand it over. These tests exercise the real
// tool through the registry, with a real store on disk.

const reg = ToolRegistry.getInstance()
const ctx = { abortSignal: new AbortController().signal } as never

const src = (url: string, host: string) => ({ url, host, retrievedAt: '2026-12-01T00:00:00.000Z', excerpt: 'e' })

const note = (over: Partial<VerifiedNote>): VerifiedNote => ({
  id: 1, topic: 'atr stops', claim: 'Use 2x ATR for stops', status: 'unverified',
  createdAt: new Date().toISOString(), sources: [src('https://a.com/x', 'a.com')], ...over,
})

describe('web.notes.verified refuses what may not act', () => {
  let file: string
  beforeEach(() => { file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'goga-act-')), 'web-learning.json') })
  afterEach(() => { try { fs.rmSync(path.dirname(file), { recursive: true, force: true }) } catch { /* ignore */ } })

  const seed = (notes: VerifiedNote[]) => fs.writeFileSync(file, JSON.stringify({ notes }))
  const seedService = () => initWebLearn(file, { chat: async () => 'x' })

  it('refuses an unverified note', async () => {
    seed([note({ status: 'unverified' })]); seedService()
    const r = await reg.execute('web.notes.verified', { question: 'atr stops' }, ctx)
    expect(r.success).toBe(false)
    expect(String(r.error)).toContain('unverified')
  })

  it('refuses a conflicting note', async () => {
    seed([note({ status: 'conflicting', positions: [{ text: '2x ATR', sources: [src('https://a.com', 'a.com')] }, { text: '3x ATR', sources: [src('https://b.org', 'b.org')] }] })]); seedService()
    const r = await reg.execute('web.notes.verified', { question: 'atr stops' }, ctx)
    expect(r.success).toBe(false)
    expect(String(r.error)).toContain('disagree')
  })

  it('refuses a stale verified note', async () => {
    seed([note({ status: 'verified', stale: true, sources: [src('https://a.com', 'a.com'), src('https://b.org', 'b.org')] })]); seedService()
    const r = await reg.execute('web.notes.verified', { question: 'atr stops' }, ctx)
    expect(r.success).toBe(false)
  })

  it('hands back a verified note', async () => {
    seed([note({ status: 'verified', sources: [src('https://a.com/x', 'a.com'), src('https://b.org/y', 'b.org')] })]); seedService()
    const r = await reg.execute('web.notes.verified', { question: 'atr stops' }, ctx)
    expect(r.success).toBe(true)
    expect(String(r.data)).toContain('VERIFIED')
  })

  it('recall (web.notes.recall) still labels an unverified note rather than refusing', async () => {
    seed([note({ status: 'unverified' })]); seedService()
    const r = await reg.execute('web.notes.recall', { question: 'atr stops' }, ctx)
    expect(r.success).toBe(true)
    expect(String(r.data)).toContain('UNVERIFIED')
  })
})
