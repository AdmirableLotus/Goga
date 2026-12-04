import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { describe, expect, it, vi } from 'vitest'

/**
 * W-03 acceptance: Goga's supervised self-development, exercised through its own engines.
 *
 * T-102 D-046 — one shared security boundary across both engines.
 * T-103 D-046 — the disposable workspace runs without credentials or network.
 * T-104 D-047 — red→green evidence rejects compile/import/skip/infra as reproduction.
 * T-105 D-047 — the loop no longer fakes the build and refuses a non-reproducing red run.
 * T-106 D-048 — approval is bound to the exact change; rollback reverts only it and is verified.
 * T-091      — the full workflow against a harmless seeded defect, through the real loop.
 *
 * The local coding model and the heavy toolchain (tsc / vitest / build) are mocked — no
 * external service is contacted — but git, the private copy, the real patch, the real apply
 * and the real rollback are genuine, so the run exercises Goga's actual control flow.
 */

const TMP_USER = fs.mkdtempSync(path.join(os.tmpdir(), 'w03-user-'))
vi.mock('electron', () => ({ app: { getPath: () => TMP_USER, getAppPath: () => TMP_USER, isPackaged: false } }))
vi.mock('../logs', () => ({ LogService: { getInstance: () => ({ info: () => {}, warn: () => {}, error: () => {} }) } }))

import { EvolutionLoop, runCommand as rawRun, parseTestFile, sha256 } from '../evolution/loop'
import { planProblems } from '../evolution/loop'
import { changeRefusals, sandboxEnv, credentialVar } from '../evolution/guard'
import { classifyTestRun, redGreenVerdict } from '../evolution/redgreen'
import { safetyProblems } from '../selfImprove'

const git = (args: string, cwd: string) =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args.split(' ')], { cwd, encoding: 'utf8' })

const BUG = 'export const greet = (n: string) => `hi ${n}`\n'
const FIXED = /hello \$\{n\}/

const FIX = JSON.stringify({
  summary: 'Greet with hello, not hi.',
  edits: [{ file: 'src/main/services/greet.ts', find: 'export const greet = (n: string) => `hi ${n}`', replace: 'export const greet = (n: string) => `hello ${n}`' }],
})
const TEST = JSON.stringify({
  file: 'src/main/services/__tests__/greet-reg.test.ts',
  content: "import { describe, expect, it } from 'vitest'\nimport { greet } from '../greet'\ndescribe('greet', () => { it('says hello', () => { expect(greet('a')).toBe('hello a') }) })\n",
})
const REVIEW = "src/main/services/greet.ts line 1 — greet() returns 'hi' where it should return 'hello'."

/** A seeded project: a real git repo whose greet() has a harmless, reproducible defect. */
function seedProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w03-proj-'))
  fs.mkdirSync(path.join(root, 'src/main/services/__tests__'), { recursive: true })
  fs.mkdirSync(path.join(root, 'node_modules'))
  fs.writeFileSync(path.join(root, 'node_modules/keep.txt'), 'keep')
  fs.writeFileSync(path.join(root, 'src/main/services/greet.ts'), BUG)
  fs.writeFileSync(path.join(root, 'src/main/services/other.ts'), 'export const other = 1\n')
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'seed', scripts: { 'build:main': 'echo m', build: 'echo b' } }))
  git('init -q', root); git('add -A', root); git('commit -q -m seed', root)
  return root
}

interface Opts { buildFails?: boolean; mainBuildFails?: boolean; regressionAlwaysPasses?: boolean }

function makeLoop(root: string, opts: Opts = {}) {
  let reg = 0
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w03-work-'))
  const toolchain = (cmd: string): Promise<{ code: number; out: string }> => {
    if (cmd.includes('.test.ts')) {   // the targeted regression run
      reg++
      if (opts.regressionAlwaysPasses) return Promise.resolve({ code: 0, out: 'Tests  1 passed (1)' })
      return Promise.resolve(reg === 1
        ? { code: 1, out: "Tests  1 failed | 0 passed (1)\nAssertionError: expected 'hi a' to be 'hello a'" }
        : { code: 0, out: 'Tests  1 passed (1)' })
    }
    if (/vitest run/.test(cmd)) return Promise.resolve({ code: 0, out: 'Tests  50 passed (50)' })
    if (/tsc -p/.test(cmd)) return Promise.resolve({ code: 0, out: '' })
    if (/npm run build:main/.test(cmd)) return Promise.resolve(opts.mainBuildFails ? { code: 1, out: 'error TS9999: main build failed' } : { code: 0, out: 'built' })
    if (/npm run build\b/.test(cmd)) return Promise.resolve(opts.buildFails ? { code: 1, out: 'error: install build failed' } : { code: 0, out: 'built' })
    return Promise.resolve({ code: 0, out: '' })
  }
  const run = (cmd: string, cwd: string, ms: number, sig?: AbortSignal) =>
    /^git\s/.test(cmd) ? rawRun(cmd, cwd, ms, sig) : toolchain(cmd)
  const answers = [FIX, TEST]
  let ai = 0
  const loop = new EvolutionLoop({
    projectRoot: root, workRoot,
    ask: async () => answers[Math.min(ai++, answers.length - 1)],
    askText: async () => REVIEW,
    status: () => {}, publish: () => {}, run,
  })
  return { loop, workRoot }
}

const GOAL = 'greet() should say hello, not hi — reproduce and fix it'

describe('T-102 — one shared self-development security boundary (D-046)', () => {
  const protectedFiles = [
    'src/main/services/authorization.ts',
    'src/main/services/broker/credentials.ts',
    'src/main/services/broker/service.ts',
    'src/main/services/risk/reservations.ts',
    'src/main/services/risk/orders.ts',
    'src/main/services/trading/paperTrading.ts',
    'src/main/services/emergencyStop.ts',
    'src/main/services/evolution/guard.ts',
    'src/main/services/evolution/loop.ts',
    'src/main/services/selfImprove.ts',
  ]

  it('refuses every protected safeguard — approvals, risk, broker, credentials, emergency, the boundary itself', () => {
    for (const f of protectedFiles) {
      expect(changeRefusals([{ file: f, replace: 'export const ok = 1' }]).join(' '), f).toMatch(/protected/)
    }
  })

  it('is the SAME policy in the loop and the workshop (no second, weaker rulebook)', () => {
    for (const f of [...protectedFiles, 'src/main/services/greet.ts', 'package.json']) {
      const edit = { file: f, find: 'a', replace: 'export const ok = 1' }
      const loopSays = planProblems({ edits: [edit] }).length > 0
      const workshopSays = safetyProblems({ summary: '', edits: [edit] }).length > 0
      expect(workshopSays, f).toBe(loopSays)
    }
  })

  it('canonicalises paths and checks generated tests and content', () => {
    expect(changeRefusals([{ file: 'src\\main\\services\\risk\\clock.ts', replace: 'x' }]).join(' ')).toMatch(/protected/)
    expect(changeRefusals([{ file: 'src/main/../main/services/risk/exposure.ts', replace: 'x' }]).join(' ')).toMatch(/only \.ts|protected/)
    // A generated test is an ordinary edit: its content is checked too.
    expect(changeRefusals([{ file: 'src/main/services/__tests__/x.test.ts', replace: 'fetch("https://api.alpaca.markets/v2")' }]).join(' ')).toMatch(/live trading/)
    // An ordinary, unprotected source file is allowed.
    expect(changeRefusals([{ file: 'src/main/services/greet.ts', replace: 'export const ok = 1' }])).toEqual([])
  })
})

describe('T-103 — disposable workspace without credentials or network (D-046)', () => {
  it('strips credential variables and breaks outbound network, keeping safe vars', () => {
    const env = sandboxEnv({
      PATH: '/usr/bin', HOME: '/home/u', USERPROFILE: 'C:/u', TEMP: '/t',
      ALPACA_API_KEY: 'k', ALPACA_SECRET: 's', OPENAI_API_KEY: 'o', AUTH_TOKEN: 't', MY_PASSWORD: 'p', GITHUB_TOKEN: 'g',
      ELECTRON_RUN_AS_NODE: '1',
    })
    for (const k of ['ALPACA_API_KEY', 'ALPACA_SECRET', 'OPENAI_API_KEY', 'AUTH_TOKEN', 'MY_PASSWORD', 'GITHUB_TOKEN', 'ELECTRON_RUN_AS_NODE']) {
      expect(env[k], k).toBeUndefined()
    }
    expect(env.PATH).toBe('/usr/bin')
    expect(env.HOME).toBe('/home/u')
    expect(env.GOGA_SANDBOX).toBe('1')
    expect(env.GOGA_NO_NETWORK).toBe('1')
    expect(env.HTTP_PROXY).toMatch(/127\.0\.0\.1:9/)
    expect(env.HTTPS_PROXY).toMatch(/127\.0\.0\.1:9/)
    expect(env.npm_config_offline).toBe('true')
  })

  it('recognises credential variable names', () => {
    for (const k of ['ALPACA_API_KEY', 'STRIPE_SECRET_KEY', 'SESSION_TOKEN', 'MY_PASSWORD', 'AWS_ACCESS_KEY_ID', 'ANTHROPIC_API_KEY']) {
      expect(credentialVar(k), k).toBe(true)
    }
    for (const k of ['PATH', 'HOME', 'USERPROFILE', 'TEMP', 'NUMBER_OF_PROCESSORS']) {
      expect(credentialVar(k), k).toBe(false)
    }
  })
})

describe('T-104 — red→green evidence (D-047)', () => {
  it('accepts a genuine failing-then-passing run', () => {
    const v = redGreenVerdict(
      { code: 1, out: "Tests  1 failed | 0 passed (1)\nAssertionError: expected 'hi a' to be 'hello a'" },
      { code: 0, out: 'Tests  2 passed (2)' },
    )
    expect(v.ok).toBe(true)
  })

  it('rejects a compile error, a missing import, no test files, a skip, or an infra failure as red', () => {
    const green = { code: 0, out: 'Tests  1 passed (1)' }
    expect(redGreenVerdict({ code: 1, out: 'src/a.ts(3,1): error TS2304: Cannot find name foo' }, green).ok).toBe(false)
    expect(redGreenVerdict({ code: 1, out: "Error: Failed to resolve import '../greet'" }, green).ok).toBe(false)
    expect(redGreenVerdict({ code: 1, out: 'Cannot find module ../greet' }, green).ok).toBe(false)
    expect(redGreenVerdict({ code: 1, out: 'No test files found' }, green).ok).toBe(false)
    expect(redGreenVerdict({ code: 0, out: 'Tests  0 passed | 2 skipped (2)' }, green).ok).toBe(false)
    expect(redGreenVerdict({ code: 1, out: '[timed out]' }, green).ok).toBe(false)
  })

  it('rejects a red that actually passed, and a green that still fails', () => {
    expect(redGreenVerdict({ code: 0, out: 'Tests  1 passed (1)' }, { code: 0, out: 'Tests  1 passed (1)' }).ok).toBe(false)
    expect(redGreenVerdict(
      { code: 1, out: 'Tests  1 failed | 0 passed (1)\nAssertionError: x' },
      { code: 1, out: 'Tests  1 failed | 0 passed (1)\nAssertionError: x' },
    ).ok).toBe(false)
  })

  it('classifies a run by its reported counts', () => {
    expect(classifyTestRun(1, 'Tests  2 failed | 3 passed (5)')).toMatchObject({ usable: true, failed: 2, passedCount: 3, passed: false })
    expect(classifyTestRun(0, 'Tests  5 passed (5)')).toMatchObject({ usable: true, passed: true, failed: 0 })
    expect(classifyTestRun(1, 'error TS1005: expected').usable).toBe(false)
  })

  it('parses the regression-test step and demands a real vitest file', () => {
    expect(parseTestFile(TEST).file).toMatch(/__tests__\/greet-reg\.test\.ts$/)
    expect(() => parseTestFile('{"file":"x.test.ts","content":"no runner here"}')).toThrow(/vitest/)
  })
})

describe('T-105 — the loop proves red first and does not fake the build (D-047)', () => {
  it('fails the run when the pre-approval build fails, and records buildPassed=false', async () => {
    const { loop } = makeLoop(seedProject(), { mainBuildFails: true })
    await expect(loop.run(GOAL)).rejects.toThrow(/did not build/)
    const h = loop.state().history[0]
    expect(h.buildPassed).toBe(false)
    expect(h.stage).toBe('failed')
  }, 60_000)

  it('fails the run when the regression does NOT reproduce a defect on the current code', async () => {
    const { loop } = makeLoop(seedProject(), { regressionAlwaysPasses: true })
    await expect(loop.run(GOAL)).rejects.toThrow(/did not reproduce|reproduce a defect/)
    expect(loop.state().history[0].redProven).not.toBe(true)
  }, 60_000)
})

describe('T-091 — the full self-development workflow on a seeded defect', () => {
  it('reproduces, fixes, verifies, binds the approval, and installs only the exact approved change', async () => {
    const root = seedProject()
    const { loop } = makeLoop(root)
    const run = await loop.run(GOAL)

    // Reproduced (red), fixed (green), evidence captured, built for real, waiting for approval.
    expect(run.stage).toBe('awaiting')
    expect(run.redProven).toBe(true)
    expect(run.buildPassed).toBe(true)
    expect(run.testsPassed).toBe(true)
    expect(run.evidence?.regressionTest).toMatch(/greet-reg\.test\.ts$/)
    expect(run.evidence?.citations.length).toBeGreaterThan(0)
    expect(run.evidence?.baselineCommit).toBeTruthy()
    expect(run.diff).toMatch(FIXED)
    expect(fs.readFileSync(path.join(root, 'src/main/services/greet.ts'), 'utf8')).toBe(BUG)   // real tree untouched

    const token = loop.approvalToken()!
    expect(token.patchHash).toBe(run.patchHash)

    // A changed/unshown approval is rejected.
    await expect(loop.install(undefined, { ...token, patchHash: 'deadbeef' })).rejects.toThrow(/earlier version|changed/)
    await expect(loop.install(undefined, { ...token, runId: 'someone-else' })).rejects.toThrow(/different change/)

    // The exact approval installs: the real tree now carries the fix and the test.
    const done = await loop.install(undefined, token)
    expect(done.stage).toBe('done')
    expect(fs.readFileSync(path.join(root, 'src/main/services/greet.ts'), 'utf8')).toMatch(FIXED)
    expect(fs.existsSync(path.join(root, 'src/main/services/__tests__/greet-reg.test.ts'))).toBe(true)

    // The approval is single-use.
    await expect(loop.install(undefined, token)).rejects.toThrow(/no proved change|already used/)
  }, 90_000)
})

describe('T-106 — approval integrity and verified rollback (D-048)', () => {
  async function awaiting(opts: Opts = {}) {
    const root = seedProject()
    const { loop, workRoot } = makeLoop(root, opts)
    const run = await loop.run(GOAL)
    expect(run.stage).toBe('awaiting')
    return { root, loop, workRoot, run, token: loop.approvalToken()! }
  }

  it('rejects a stale approval given against a different baseline', async () => {
    const { loop, token } = await awaiting()
    await expect(loop.install(undefined, { ...token, baselineCommit: '0000000000' })).rejects.toThrow(/different baseline|moved/)
  }, 90_000)

  it('rejects installing when the code moved since the change was proved', async () => {
    const { root, loop, token } = await awaiting()
    fs.writeFileSync(path.join(root, 'src/main/services/new.ts'), 'export const n = 1\n')
    git('add -A', root); git('commit -q -m later', root)   // HEAD moves
    await expect(loop.install(undefined, token)).rejects.toThrow(/changed since this was proved/)
  }, 90_000)

  it('rejects a proved patch that was tampered with on disk', async () => {
    const { loop, workRoot, token } = await awaiting()
    fs.writeFileSync(path.join(workRoot, 'evolution', 'pending.patch'), 'tampered\n')
    await expect(loop.install(undefined, token)).rejects.toThrow(/no longer matches/)
  }, 90_000)

  it('rolls back a failed install reverting ONLY its change, keeps unrelated edits, and verifies the restore', async () => {
    const { root, loop, token } = await awaiting({ buildFails: true })
    // An unrelated, uncommitted user edit to a file the change does not touch.
    const userEdit = 'export const other = 2 // my work in progress\n'
    fs.writeFileSync(path.join(root, 'src/main/services/other.ts'), userEdit)

    await expect(loop.install(undefined, token)).rejects.toThrow(/did not build/)

    const rolled = loop.state().current!
    expect(rolled.stage).toBe('rolled-back')
    expect(rolled.restoreVerified).toBe(true)
    // The change was reverted — the defect file is back to the buggy baseline, the test is gone.
    expect(fs.readFileSync(path.join(root, 'src/main/services/greet.ts'), 'utf8')).toBe(BUG)
    expect(fs.existsSync(path.join(root, 'src/main/services/__tests__/greet-reg.test.ts'))).toBe(false)
    // The unrelated user edit survived the rollback.
    expect(fs.readFileSync(path.join(root, 'src/main/services/other.ts'), 'utf8')).toBe(userEdit)
    // The consumed approval cannot be reused.
    expect(loop.approvalToken()).toBeNull()
  }, 90_000)

  it('binds the patch hash to the proved diff', async () => {
    const { run } = await awaiting()
    expect(run.patchHash).toBe(sha256(run.diff))
  }, 90_000)
})
