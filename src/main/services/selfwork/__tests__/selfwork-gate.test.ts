import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { SelfWorkService, type CommandRunner } from '../service'

/**
 * E. The self-edit gate: a change reaches Goga's own source only when BOTH hold —
 * the diff was shown to the user in chat, and the build, typecheck and full test suite are
 * green. A one-word "yes" to a diff nobody saw is refused, and it is refused by name.
 */

const SAMPLE = 'export function greet(name: string) {\n  return `hi ${name}`\n}\n'
const REL = 'src/main/services/sample.ts'

let root = ''
let sampleFile = ''

function service(run?: CommandRunner): SelfWorkService {
  return new SelfWorkService({
    repoRoot: root,
    userDataDir: path.join(root, '.userdata'),
    homeDir: path.join(root, '.home'),
    now: () => 1_700_000_000_000,
    log: { info: () => {}, warn: () => {} },
    runCommand: run ?? (async () => ({ code: 0, out: '', ms: 1 })),
  })
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-selfgate-'))
  fs.mkdirSync(path.join(root, 'src', 'main', 'services'), { recursive: true })
  sampleFile = path.join(root, 'src', 'main', 'services', 'sample.ts')
  fs.writeFileSync(sampleFile, SAMPLE, 'utf8')
})

afterEach(() => {
  try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ }
})

describe('E. selfwork.apply refuses until the diff was shown and the checks are green', () => {
  it('refuses a proposal whose diff was never shown, even when it is approved', async () => {
    const svc = service()
    const original = fs.readFileSync(sampleFile, 'utf8')
    const p = svc.propose({ path: REL, summary: 'say hello', after: SAMPLE.replace('hi', 'hello') })
    svc.decide(p.id, true)
    await svc.runChecks() // green

    const refused = svc.applyGated(p.id)
    expect(refused.ok).toBe(false)
    // The reason is named, not a generic failure.
    expect(refused.message).toContain('has not been shown to you')
    expect(refused.message).toMatch(/diff you have actually read/i)
    expect(fs.readFileSync(sampleFile, 'utf8')).toBe(original)
  })

  it('refuses a shown and approved change when the checks are red', async () => {
    const run: CommandRunner = async (_cwd, cmd) =>
      cmd.includes('tsc') ? { code: 2, out: 'src/x.ts(3,1): error TS1005: ; expected', ms: 5 } : { code: 0, out: '', ms: 1 }
    const svc = service(run)
    const original = fs.readFileSync(sampleFile, 'utf8')

    const p = svc.propose({ path: REL, summary: 'say hello', after: SAMPLE.replace('hi', 'hello') })
    svc.markShownInChat(p.id)
    svc.decide(p.id, true)
    await svc.runChecks()

    const refused = svc.applyGated(p.id)
    expect(refused.ok).toBe(false)
    expect(refused.message).toMatch(/checks are red/i)
    expect(refused.message).toContain('npx tsc --noEmit')
    expect(fs.readFileSync(sampleFile, 'utf8')).toBe(original)
  })

  it('applies only when the diff was shown and all three checks are green', async () => {
    const svc = service()
    const p = svc.propose({ path: REL, summary: 'say hello', after: SAMPLE.replace('hi', 'hello') })
    svc.markShownInChat(p.id)
    svc.decide(p.id, true)
    const report = await svc.runChecks()
    expect(report.ok).toBe(true)

    const applied = svc.applyGated(p.id)
    expect(applied.ok).toBe(true)
    expect(fs.readFileSync(sampleFile, 'utf8')).toContain('hello')
  })

  it('refuses a shown change when only a subset of the checks has run', async () => {
    const svc = service()
    const p = svc.propose({ path: REL, summary: 'say hello', after: SAMPLE.replace('hi', 'hello') })
    svc.markShownInChat(p.id)
    svc.decide(p.id, true)
    await svc.runChecks(undefined, ['tests'])   // tests only

    const refused = svc.applyGated(p.id)
    expect(refused.ok).toBe(false)
    expect(refused.message).toMatch(/needs all three green/i)
    expect(refused.message).toContain('npm run build')
  })

  it('refuses a shown change when no check has run at all', () => {
    const svc = service()
    const p = svc.propose({ path: REL, summary: 'say hello', after: SAMPLE.replace('hi', 'hello') })
    svc.markShownInChat(p.id)
    svc.decide(p.id, true)

    const refused = svc.applyGated(p.id)
    expect(refused.ok).toBe(false)
    expect(refused.message).toMatch(/no check has been run/i)
  })

  it('a spent approval cannot be replayed, whatever has been shown since', async () => {
    const svc = service()
    const p = svc.propose({ path: REL, summary: 'say hello', after: SAMPLE.replace('hi', 'hello') })
    svc.markShownInChat(p.id)
    svc.decide(p.id, true)
    await svc.runChecks()
    expect(svc.applyGated(p.id).ok).toBe(true)

    const again = svc.applyGated(p.id)
    expect(again.ok).toBe(false)
    expect(again.message).toMatch(/already been applied|works once/i)
  })

  it('a proposal whose approval was never given is refused as unapproved', async () => {
    const svc = service()
    const original = fs.readFileSync(sampleFile, 'utf8')
    const p = svc.propose({ path: REL, summary: 'say hello', after: SAMPLE.replace('hi', 'hello') })
    svc.markShownInChat(p.id)
    await svc.runChecks()   // green, but nobody approved

    const refused = svc.applyGated(p.id)
    expect(refused.ok).toBe(false)
    expect(refused.message).toMatch(/not been approved|approve it first/i)
    expect(fs.readFileSync(sampleFile, 'utf8')).toBe(original)
  })

  it('records each refusal in the audit trail by name', async () => {
    const svc = service()
    const p = svc.propose({ path: REL, summary: 'say hello', after: SAMPLE.replace('hi', 'hello') })
    svc.decide(p.id, true)
    await svc.runChecks()
    svc.applyGated(p.id)

    const refusals = svc.state().audit.filter(a => a.kind === 'refuse')
    expect(refusals.some(r => /never shown/i.test(r.summary))).toBe(true)
  })

  it('marks a diff shown only for a proposal the gate actually holds', () => {
    const svc = service()
    svc.markShownInChat('not-a-proposal')
    expect(svc.wasShownInChat('not-a-proposal')).toBe(false)
  })
})
