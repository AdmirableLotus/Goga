import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { describe, expect, it, vi } from 'vitest'

/**
 * W-03 CP-027 P1: a configurable command STRING is never evidence of enforced isolation. Containment
 * must be a trusted, structured runner, isolation must be proved by RUNNING probes, sandbox readiness
 * and T-091 acceptance are separate statuses, and the loop stays proposal-only when isolation is
 * unavailable or unverified.
 *
 * Base commit: 26b164f. The resolveContainment string-trust test reproduces the defect there.
 */

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'w03-cp027-'))
vi.mock('electron', () => ({ app: { getPath: () => TMP, getAppPath: () => TMP, isPackaged: false } }))
vi.mock('../logs', () => ({ LogService: { getInstance: () => ({ info: () => {}, warn: () => {}, error: () => {} }) } }))

import { resolveContainment, dockerContainment, verifyIsolation, t091Readiness, type Containment, type Runner } from '../evolution/guard'
import { EvolutionLoop, runCommand as rawRun } from '../evolution/loop'

const noop: Runner = async () => ({ code: 0, out: '' })

describe('W-03 CP-027 P1 — a config string is not evidence of isolation (defect vs 26b164f)', () => {
  it('a valid-looking docker string yields NO containment without a real Docker sandbox', () => {
    const orig = process.env.GOGA_SELFDEV_SANDBOX_CMD
    try {
      process.env.GOGA_SELFDEV_SANDBOX_CMD = 'docker run --rm --network=none goga-selfdev-sandbox:1'
      // On 26b164f this returned an enforced Containment (string trusted via regex). No Docker here,
      // so the corrected resolveContainment returns null.
      expect(resolveContainment(null, noop)).toBeNull()
    } finally {
      if (orig === undefined) delete process.env.GOGA_SELFDEV_SANDBOX_CMD; else process.env.GOGA_SELFDEV_SANDBOX_CMD = orig
    }
  })

  it('an explicit in-code enforced Containment is still accepted (control)', () => {
    const c: Containment = { enforced: true, name: 'test', run: noop }
    expect(resolveContainment(c, noop)).toBe(c)
  })

  it('dockerContainment is a STRUCTURED runner: fixed flags from code, requires an isolation check', () => {
    let seen = ''
    const c = dockerContainment((cmd) => { seen = cmd; return Promise.resolve({ code: 0, out: '' }) })
    expect(c.enforced).toBe(true)
    expect(c.requiresIsolationCheck).toBe(true)
    void c.run('npx vitest run', '.', 1000)
    expect(seen).toMatch(/docker run .*--network=none/)       // flags come from code
    expect(seen).toMatch(/--read-only/)
    expect(seen).toMatch(/goga-selfdev-sandbox:1 npx vitest run$/)   // model command appended, not interpolated into flags
  })
})

describe('W-03 CP-027 P1 — verifyIsolation runs real probes for actual evidence', () => {
  // A containment runner that SIMULATES an isolated environment's probe responses.
  const isolated: Containment = {
    enforced: true, name: 'isolated-mock', run: async (cmd) => {
      if (/dns/.test(cmd)) return { code: 0, out: '' }                    // lookup failed → network blocked
      if (/goga-escape/.test(cmd)) return { code: 0, out: 'READONLY' }    // write refused
      if (/\benv\b/.test(cmd)) return { code: 0, out: 'PATH=/usr/bin\nHOME=/root' }   // no secrets
      return { code: 0, out: '' }
    },
  }

  it('confirms isolation when every probe passes', async () => {
    const e = await verifyIsolation(isolated)
    expect(e.networkBlocked).toBe(true)
    expect(e.filesystemRestricted).toBe(true)
    expect(e.credentialsAbsent).toBe(true)
    expect(e.ok).toBe(true)
  })

  it('fails when the network is reachable', async () => {
    const leaky: Containment = { ...isolated, run: async (cmd) => /dns/.test(cmd) ? { code: 1, out: '' } : isolated.run(cmd, '.', 0) }
    const e = await verifyIsolation(leaky)
    expect(e.networkBlocked).toBe(false)
    expect(e.ok).toBe(false)
  })

  it('fails when the filesystem is writable or a credential is present', async () => {
    const writable: Containment = { ...isolated, run: async (cmd) => /goga-escape/.test(cmd) ? { code: 0, out: 'WRITABLE' } : isolated.run(cmd, '.', 0) }
    expect((await verifyIsolation(writable)).ok).toBe(false)
    const leakyCreds: Containment = { ...isolated, run: async (cmd) => /\benv\b/.test(cmd) ? { code: 0, out: 'ALPACA_API_KEY=secret123' } : isolated.run(cmd, '.', 0) }
    const e = await verifyIsolation(leakyCreds)
    expect(e.credentialsAbsent).toBe(false)
    expect(e.ok).toBe(false)
  })
})

describe('W-03 CP-027 P1 — sandbox readiness and acceptance are separate statuses', () => {
  it('t091Readiness reports readiness and acceptance independently', () => {
    const r = t091Readiness()
    expect(typeof r.canExecute).toBe('boolean')      // sandbox prerequisites
    expect(typeof r.accepted).toBe('boolean')        // acceptance — a SEPARATE fact
    expect(r.canInstall).toBe(r.sandbox === 'ready' && r.accepted)
    // On this host: no Docker → not executable → cannot install, regardless of acceptance.
    expect(r.canExecute).toBe(false)
    expect(r.canInstall).toBe(false)
  })
})

describe('W-03 CP-027 P1 — the loop stays proposal-only when isolation is not verified', () => {
  function seed(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w03-cp027-proj-'))
    fs.mkdirSync(path.join(root, 'src/main/services/__tests__'), { recursive: true })
    fs.mkdirSync(path.join(root, 'node_modules'))
    fs.writeFileSync(path.join(root, 'src/main/services/greet.ts'), 'export const greet = (n: string) => `hi ${n}`\n')
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 's', scripts: { 'build:main': 'echo m', build: 'echo b' } }))
    const g = (a: string) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a.split(' ')], { cwd: root })
    g('init -q'); g('add -A'); g('commit -q -m seed')
    return root
  }
  const FIX = JSON.stringify({ summary: 'hello not hi', edits: [{ file: 'src/main/services/greet.ts', find: 'export const greet = (n: string) => `hi ${n}`', replace: 'export const greet = (n: string) => `hello ${n}`' }] })
  const TEST = JSON.stringify({ file: 'src/main/services/__tests__/greet-reg.test.ts', content: "import { describe, expect, it } from 'vitest'\nimport { greet } from '../greet'\ndescribe('greet', () => { it('says hello', () => { expect(greet('a')).toBe('hello a') }) })\n" })

  it('a requiresIsolationCheck containment whose probes FAIL → proposal-only, nothing installable', async () => {
    const root = seed()
    const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w03-cp027-work-'))
    // Containment claims to be enforced + requiresIsolationCheck, but its network probe is REACHABLE.
    const containment: Containment = {
      enforced: true, requiresIsolationCheck: true, name: 'leaky-sandbox',
      run: async (cmd, cwd, ms, sig) => {
        if (/dns/.test(cmd)) return { code: 1, out: '' }         // network REACHABLE → isolation fails
        return rawRun(cmd, cwd, ms, sig)
      },
    }
    const loop = new EvolutionLoop({
      projectRoot: root, workRoot,
      ask: async () => FIX, askText: async () => 'greet.ts line 1 returns hi not hello',
      status: () => {}, publish: () => {}, hostRun: rawRun, containment, isAccepted: () => true,
    })
    // Second ask returns the test; cycle answers.
    let n = 0; const answers = [FIX, TEST]
    ;(loop as unknown as { deps: { ask: () => Promise<string> } }).deps.ask = async () => answers[Math.min(n++, 1)]
    const run = await loop.run('greet() should say hello not hi — reproduce and fix')
    expect(run.stage).toBe('proposal-only')
    expect(run.verified).not.toBe(true)
    expect(loop.approvalToken()).toBeNull()
  }, 60_000)
})
