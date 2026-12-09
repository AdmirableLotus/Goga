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
import { EvolutionLoop, runArgv as rawRun } from '../evolution/loop'

const noop: Runner = async () => ({ code: 0, out: '' })

/** A faithful argv-matching isolation mock: every probe passes, INCLUDING the cgroup resource probe. */
function isolatedRun(argv: string[]): Promise<{ code: number; out: string }> {
  const s = argv.join(' ')
  if (/dns/.test(s)) return Promise.resolve({ code: 0, out: '' })                       // lookup failed → network blocked
  if (/goga-escape/.test(s)) return Promise.resolve({ code: 0, out: 'READONLY' })        // write refused
  if (/cgroup/.test(s)) return Promise.resolve({ code: 0, out: '256|2147483648' })       // finite pids/memory limits
  if (argv[0] === 'env') return Promise.resolve({ code: 0, out: 'PATH=/usr/bin\nHOME=/root' })  // no secrets
  return Promise.resolve({ code: 0, out: '' })
}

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

  it('dockerContainment is a STRUCTURED argv runner: fixed flags from code, requires an isolation check', () => {
    const calls: { file: string; args: string[] }[] = []
    const c = dockerContainment((file, args) => { calls.push({ file, args }); return Promise.resolve({ code: 0, out: '' }) })
    expect(c.enforced).toBe(true)
    expect(c.requiresIsolationCheck).toBe(true)
    void c.run(['npx', 'vitest', 'run'], '/ws', 1000)
    const runCall = calls.find(k => k.args[0] === 'run')!    // the `docker run …` invocation (not the teardown `docker kill`)
    expect(runCall.file).toBe('docker')                       // a real executable + argv, never a shell string
    expect(runCall.args).toContain('--network=none')          // flags come from code
    expect(runCall.args).toContain('--read-only')
    expect(runCall.args).toContain('--pids-limit=256')
    expect(runCall.args).toContain('--name')                  // a named container so teardown can kill it
    expect(runCall.args).toContain('-v')
    expect(runCall.args).toContain('/ws:/work')               // the EXACT workspace bind-mounted, no $PWD shell expansion
    expect(runCall.args.slice(-4)).toEqual(['goga-selfdev-sandbox:1', 'npx', 'vitest', 'run'])  // image then model argv, verbatim
  })

  it('on timeout/cancellation the container is explicitly torn down (docker kill by name)', async () => {
    const calls: { file: string; args: string[] }[] = []
    const c = dockerContainment((file, args) => { calls.push({ file, args }); return Promise.resolve({ code: 0, out: '' }) })
    await c.run(['npx', 'vitest', 'run'], '/ws', 1000)
    const runCall = calls.find(k => k.args[0] === 'run')!
    const name = runCall.args[runCall.args.indexOf('--name') + 1]
    expect(name).toMatch(/^goga-selfdev-/)
    expect(calls.some(k => k.file === 'docker' && k.args[0] === 'kill' && k.args[1] === name)).toBe(true)
  })
})

describe('W-03 CP-027 P1 — verifyIsolation runs real probes for actual evidence', () => {
  // A containment runner that SIMULATES an isolated environment's probe responses (argv-matched).
  const isolated: Containment = { enforced: true, name: 'isolated-mock', run: (argv) => isolatedRun(argv) }

  it('confirms isolation when every probe passes (network, filesystem, credentials, resource limits)', async () => {
    const e = await verifyIsolation(isolated, '/ws')
    expect(e.networkBlocked).toBe(true)
    expect(e.filesystemRestricted).toBe(true)
    expect(e.credentialsAbsent).toBe(true)
    expect(e.resourceLimited).toBe(true)
    expect(e.ok).toBe(true)
  })

  it('fails when the network is reachable', async () => {
    const leaky: Containment = { ...isolated, run: async (argv) => /dns/.test(argv.join(' ')) ? { code: 1, out: '' } : isolatedRun(argv) }
    const e = await verifyIsolation(leaky, '/ws')
    expect(e.networkBlocked).toBe(false)
    expect(e.ok).toBe(false)
  })

  it('fails when the filesystem is writable, a credential is present, or resource limits are absent', async () => {
    const writable: Containment = { ...isolated, run: async (argv) => /goga-escape/.test(argv.join(' ')) ? { code: 0, out: 'WRITABLE' } : isolatedRun(argv) }
    expect((await verifyIsolation(writable, '/ws')).ok).toBe(false)
    const leakyCreds: Containment = { ...isolated, run: async (argv) => argv[0] === 'env' ? { code: 0, out: 'ALPACA_API_KEY=secret123' } : isolatedRun(argv) }
    const ec = await verifyIsolation(leakyCreds, '/ws')
    expect(ec.credentialsAbsent).toBe(false)
    expect(ec.ok).toBe(false)
    // CP-028 P1: an UNLIMITED cgroup (pids.max=max) means resource limits are NOT enforced.
    const unlimited: Containment = { ...isolated, run: async (argv) => /cgroup/.test(argv.join(' ')) ? { code: 0, out: 'max|max' } : isolatedRun(argv) }
    const eu = await verifyIsolation(unlimited, '/ws')
    expect(eu.resourceLimited).toBe(false)
    expect(eu.ok).toBe(false)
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
      run: async (argv, cwd, ms, sig) => {
        if (/dns/.test(argv.join(' '))) return { code: 1, out: '' }   // network REACHABLE → isolation fails
        return rawRun(argv[0], argv.slice(1), cwd, ms, sig)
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
