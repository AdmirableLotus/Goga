import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { failureReply, preconditionNextStep } from '../agentResilience'

/**
 * The honesty holes a real chat test found, held down by tests:
 *
 *   1. a question about Goga's own security store reads the store and names the real programs;
 *   2. a repeated-failure reply says how many attempts actually happened;
 *   3. a failed read names the concrete cause and the concrete next step, and does not append
 *      irrelevant advice about "a more specific instruction";
 *   4. a reflection is recorded as a reflection and cannot become a report.
 */

const tmp = path.join(os.tmpdir(), `goga-honesty-${process.pid}`)
const storeFile = path.join(tmp, 'goga-security-store.json')

beforeAll(() => {
  fs.mkdirSync(tmp, { recursive: true })
  vi.doMock('electron', () => ({
    app: { getPath: () => tmp, getAppPath: () => tmp },
    ipcMain: { handle: vi.fn(), on: vi.fn() },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (s: string) => Buffer.from(s, 'utf8'),
      decryptString: (b: Buffer) => b.toString('utf8'),
    },
  }))
})

afterAll(() => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ } })

beforeEach(() => { try { fs.rmSync(storeFile) } catch { /* fresh */ } })

/** The five programs the store on disk held when the chat test was run, with their asset counts. */
const REAL_PROGRAMS = [
  { name: 'inDrive', handle: 'indrive', source: 'hackerone' as const, assets: 179 },
  { name: 'DoorDash', handle: 'doordash', source: 'hackerone' as const, assets: 19 },
  { name: 'Coupang Taiwan', handle: 'coupang_tw', source: 'hackerone' as const, assets: 47 },
  { name: 'Coinbase', handle: 'coinbase', source: 'hackerone' as const, assets: 21 },
  { name: 'Cantina Bug Bounty Program', handle: 'cantina', source: 'cantina' as const, assets: 2 },
]

async function seedStore(): Promise<void> {
  const { addProgram, audit } = await import('../security/store')
  for (const p of REAL_PROGRAMS) {
    addProgram({
      source: p.source,
      handle: p.handle,
      name: p.name,
      url: `https://example.invalid/${p.handle}`,
      policy: '',
      submissionState: 'open',
      offersBounties: true,
      assets: Array.from({ length: p.assets }, (_, i) => ({
        identifier: `${p.handle}-${i}.example.com`,
        assetType: 'URL',
        eligibleForSubmission: true,
        eligibleForBounty: true,
        maxSeverity: null,
        instruction: null,
      })),
      exclusions: [],
      skipped: [],
      notes: '',
    })
  }
  for (let i = 0; i < 10; i++) audit('note', `test entry ${i}`)
}

describe('a question about the security store reads the store', () => {
  it('routes to the store tool, and the answer names the real programs with their asset counts', async () => {
    await seedStore()
    const { parseStoreQuestion } = await import('../chatRoutes')
    const { ToolRegistry } = await import('../../tools/registry')
    await import('../../tools/security')

    for (const question of [
      'what is in your security store',
      'what programs have you imported',
      'how many programs are in your store',
      'list your imported bug bounty programs',
    ]) {
      const route = parseStoreQuestion(question)
      expect(route, question).not.toBeNull()
      expect(route!.tool, question).toBe('security.storeSummary')

      const r = await ToolRegistry.getInstance().execute(route!.tool, route!.params, { abortSignal: new AbortController().signal })
      expect(r.success, question).toBe(true)
      const text = String(r.data)
      for (const p of REAL_PROGRAMS) expect(text, question).toContain(p.name)
      expect(text).toContain('5 imported program')
      // The invented names the live chat answer produced must never appear again.
      expect(text).not.toContain('wstg-v4.2')
      expect(text).not.toContain('owasp-api-security-top-10')
    }
  })

  it('does not hijack a general security-knowledge question', async () => {
    const { parseStoreQuestion, parseBraveCommand } = await import('../chatRoutes')
    expect(parseStoreQuestion('what is the OWASP top 10')).toBeNull()
    expect(parseStoreQuestion('explain xss to me')).toBeNull()
    expect(parseStoreQuestion('what is a reflected xss')).toBeNull()
    expect(parseStoreQuestion('is status.coinbase.com in scope')).toBeNull()
    // The Brave buttons, reachable from chat: attach and the sign-in check, and nothing else.
    expect(parseBraveCommand('attach to brave')?.tool).toBe('brave.attach')
    expect(parseBraveCommand('open brave for cantina')?.tool).toBe('brave.attach')
    expect(parseBraveCommand('check the cantina sign-in in brave')?.tool).toBe('brave.checkSignedIn')
    expect(parseBraveCommand('open brave and google something')).toBeNull()
  })
})

describe('a repeated-failure reply matches the log', () => {
  it('says one attempt happened when one attempt happened', () => {
    const reply = failureReply({ tool: 'browser.goto', failure: 'the page did not load', attempts: 1 })
    expect(reply).toMatch(/failed once/i)
    expect(reply).not.toMatch(/kept hitting the same failure/i)
    expect(reply).not.toMatch(/more specific instruction/i)
  })

  it('says the real number of attempts when there were several', () => {
    const reply = failureReply({ tool: 'browser.goto', failure: 'the page did not load', attempts: 3 })
    expect(reply).toContain('3 times')
    expect(reply).toMatch(/kept hitting the same failure/i)
  })

  it('names the next step for a closed port and appends no generic advice', () => {
    const reply = failureReply({
      tool: 'browser.goto',
      failure: 'Nothing answered on port 9222, so Goga attached to nothing.',
      attempts: 1,
    })
    expect(reply).toContain('--remote-debugging-port=9222')
    expect(reply).toContain('--user-data-dir')
    expect(reply).toMatch(/sign in to Cantina by hand/i)
    expect(reply).not.toMatch(/more specific instruction|rephras/i)
  })

  it('has no generic retry advice for a closed port', () => {
    const next = preconditionNextStep('Nothing answered on port 9222, so Goga attached to nothing.')
    expect(next).toContain('--remote-debugging-port=9222')
  })
})

describe('a reflection is recorded as a reflection and cannot become a report', () => {
  const SINK = `<?php
$tag_name_value = isset( $_GET['name'] ) ? wp_unslash( $_GET['name'] ) : '';
?>
<td><input name="name" type="text" value="<?php echo $tag_name_value; ?>" /></td>
`

  it('records reflected, not executed, and refuses the draft', async () => {
    fs.writeFileSync(path.join(tmp, 'sink.php'), SINK)
    const store = await import('../security/store')
    store.addProgram({
      source: 'cantina', handle: 'cantina', name: 'Cantina Bug Bounty Program',
      url: 'https://bounties.cantina.xyz/cantina/bug-bounty', policy: '',
      submissionState: 'open', offersBounties: true,
      assets: [{ identifier: 'https://cantina.xyz', assetType: 'URL', eligibleForSubmission: true, eligibleForBounty: true, maxSeverity: 'critical', instruction: null }],
      exclusions: [], skipped: [], notes: '',
    })
    const { prepareJoin, decideJoin, sendJoin, buildJoinDraft } = await import('../lab/joinRun')
    const prepared = prepareJoin({ root: tmp, file: 'sink.php', targetUrl: 'https://cantina.xyz/s?q={payload}' })
    expect(prepared.ok).toBe(true)
    const id = prepared.attempt!.id
    expect(decideJoin(id, true).ok).toBe(true)

    const driver = {
      state: () => 'open',
      visit: async () => ({ status: 200, title: 'Cantina', bodyText: `You searched for ${prepared.attempt!.payload}` }),
    }
    const result = await sendJoin(id, { driver })
    expect(result.executed).toBe(false)
    expect(result.reflected).toBe(true)
    expect(result.observationContext).toMatch(/reflected, not executed/i)

    const draft = buildJoinDraft(id, { verifiedByUser: true })
    expect(draft.ok).toBe(false)
    expect(draft.draft).toBeNull()
    expect(draft.message).toMatch(/reflection cannot become a report/i)
  })
})
