import { describe, expect, it } from 'vitest'
import { dockerContainment, verifyIsolation, resolveContainment, t091Readiness, type Containment } from '../evolution/guard'

/**
 * W-03 CP-028 P1 — a STRUCTURED executable+argument-array runner for the self-development sandbox,
 * with actual container-configuration verification and container teardown on timeout/cancellation.
 * Base commit for the regression demonstration: 30291fe.
 *
 * DEFECT REPRO (fails on 30291fe, passes on the fix):
 *   • the Docker containment hands its runner an EXECUTABLE + ARGUMENT ARRAY (file='docker', args is
 *     a string[]), never a concatenated shell command string. On base the runner was given a single
 *     `docker … <cmd>` shell string (host-shell concatenation, with a `"$PWD"` shell expansion).
 *
 * GUARANTEES on the fixed code (not claimed red-on-base — several are new behaviour the base cannot
 * express): the fixed isolation flags come from code; the EXACT disposable workspace is bind-mounted
 * (no $PWD); the model argv is appended verbatim; the container is named and torn down (docker kill)
 * on completion/cancellation; verifyIsolation reads the container's ACTUAL cgroup resource limits and
 * rejects an unlimited sandbox.
 *
 * CONTROL (passes on base too): with no real Docker sandbox on this host, resolveContainment is null
 * and T-091 cannot execute — an honest blocker, never a fabricated pass.
 *
 * Imports ONLY guard.ts symbols that exist on the base commit, so the DEFECT REPRO is a genuine
 * behavioural failure there, not a module-load error. No Docker runs here (there is none).
 */

/** A faithful argv-matching isolation mock where every probe passes, incl. finite cgroup limits. */
function isolatedRun(argv: string[]): Promise<{ code: number; out: string }> {
  const s = argv.join(' ')
  if (/dns/.test(s)) return Promise.resolve({ code: 0, out: '' })                  // DNS failed → network blocked
  if (/goga-escape/.test(s)) return Promise.resolve({ code: 0, out: 'READONLY' })  // write refused
  if (/cgroup/.test(s)) return Promise.resolve({ code: 0, out: '256|2147483648' }) // finite pids/memory
  if (argv[0] === 'env') return Promise.resolve({ code: 0, out: 'PATH=/usr/bin' }) // no secrets
  return Promise.resolve({ code: 0, out: '' })
}

describe('W-03 CP-028 P1 — the containment runner is a structured argv runner', () => {
  it('[DEFECT REPRO] runs docker as an executable + ARGUMENT ARRAY, never a shell command string', async () => {
    const calls: { file: unknown; args: unknown }[] = []
    const c = dockerContainment(((file: unknown, args: unknown) => { calls.push({ file, args }); return Promise.resolve({ code: 0, out: '' }) }) as never)
    await c.run(['npx', 'vitest', 'run'], '/ws', 1000)
    // On base the runner's FIRST positional arg was the whole `docker … npx vitest run` shell string
    // and the second was the cwd — so `file` is not 'docker' and `args` is not an array.
    const runCall = calls.find(k => Array.isArray(k.args) && (k.args as string[])[0] === 'run') ?? calls[0]
    expect(runCall.file).toBe('docker')
    expect(Array.isArray(runCall.args)).toBe(true)
  })

  it('[GUARANTEE] fixed isolation flags from code, exact workspace mount, model argv verbatim', async () => {
    const calls: { file: string; args: string[] }[] = []
    const c = dockerContainment((file, args) => { calls.push({ file, args }); return Promise.resolve({ code: 0, out: '' }) })
    expect(c.enforced).toBe(true)
    expect(c.requiresIsolationCheck).toBe(true)
    await c.run(['npx', 'vitest', 'run'], '/the/workspace', 1000)
    const run = calls.find(k => k.args[0] === 'run')!
    expect(run.file).toBe('docker')
    for (const flag of ['--network=none', '--read-only', '--cap-drop=ALL', '--pids-limit=256', '--memory=2g']) {
      expect(run.args).toContain(flag)
    }
    expect(run.args).toContain('--name')                       // named → can be torn down
    expect(run.args).toContain('/the/workspace:/work')         // the EXACT workspace, no $PWD expansion
    expect(run.args.slice(-4)).toEqual(['goga-selfdev-sandbox:1', 'npx', 'vitest', 'run'])
  })

  it('[GUARANTEE] the container is torn down (docker kill by name) after the run', async () => {
    const calls: { file: string; args: string[] }[] = []
    const c = dockerContainment((file, args) => { calls.push({ file, args }); return Promise.resolve({ code: 0, out: '' }) })
    await c.run(['npx', 'vitest', 'run'], '/ws', 1000)
    const run = calls.find(k => k.args[0] === 'run')!
    const name = run.args[run.args.indexOf('--name') + 1]
    expect(name).toMatch(/^goga-selfdev-/)
    expect(calls.some(k => k.file === 'docker' && k.args[0] === 'kill' && k.args[1] === name)).toBe(true)
  })

  it('[GUARANTEE] the container is killed on cancellation (abort)', async () => {
    const calls: { file: string; args: string[] }[] = []
    const ac = new AbortController()
    const c = dockerContainment((file, args) => {
      calls.push({ file, args })
      if (args[0] === 'run') { ac.abort(); return new Promise(r => setTimeout(() => r({ code: 1, out: '[timed out]' }), 5)) }
      return Promise.resolve({ code: 0, out: '' })
    })
    await c.run(['npx', 'vitest', 'run'], '/ws', 1000, ac.signal)
    const run = calls.find(k => k.args[0] === 'run')!
    const name = run.args[run.args.indexOf('--name') + 1]
    expect(calls.some(k => k.args[0] === 'kill' && k.args[1] === name)).toBe(true)
  })
})

describe('W-03 CP-028 P1 — verifyIsolation verifies ACTUAL resource limits against the workspace', () => {
  const isolated: Containment = { enforced: true, name: 'isolated-mock', run: (argv) => isolatedRun(argv) }

  it('[GUARANTEE] confirms isolation when network, filesystem, credentials AND cgroup limits all pass', async () => {
    const e = await verifyIsolation(isolated, '/ws')
    expect(e.resourceLimited).toBe(true)
    expect(e.ok).toBe(true)
  })

  it('[GUARANTEE] rejects an UNLIMITED sandbox (cgroup pids/memory = max)', async () => {
    const unlimited: Containment = { ...isolated, run: async (argv) => /cgroup/.test(argv.join(' ')) ? { code: 0, out: 'max|max' } : isolatedRun(argv) }
    const e = await verifyIsolation(unlimited, '/ws')
    expect(e.resourceLimited).toBe(false)
    expect(e.ok).toBe(false)
  })
})

describe('W-03 CP-028 P1 — honest blocker on a host with no Docker', () => {
  it('[CONTROL] no real Docker sandbox → no containment and T-091 cannot execute', () => {
    const prev = process.env.GOGA_SELFDEV_SANDBOX_CMD
    delete process.env.GOGA_SELFDEV_SANDBOX_CMD
    try {
      expect(resolveContainment(null, async () => ({ code: 0, out: '' }))).toBeNull()
      const r = t091Readiness()
      expect(r.canExecute).toBe(false)
      expect(r.canInstall).toBe(false)
    } finally {
      if (prev === undefined) delete process.env.GOGA_SELFDEV_SANDBOX_CMD; else process.env.GOGA_SELFDEV_SANDBOX_CMD = prev
    }
  })
})
