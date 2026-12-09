import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { describe, expect, it, vi } from 'vitest'

/**
 * W-03 acceptance: Goga's supervised self-development, exercised through its own engines.
 *
 * These are the CP013 / CP014 acceptance tests from the owner's tracker; the original IDs are
 * kept (not renumbered):
 *   T-102 — one shared security boundary across both engines, with canonical path validation.
 *   T-103 — the disposable workspace runs without credentials or network (defence in depth).
 *   T-104 — red→green evidence: assertion failure, non-zero red exit, no skips, same cases.
 *   T-105 — the loop proves red first, runs a REAL build, and refuses a non-reproducing red.
 *   T-106 — approval is a required, single-use, bound token; rollback reverts only the change.
 *   T-091 — the full workflow against a harmless seeded defect, through the real loop.
 * Plus the corrections' new fail-closed behaviours: no OS-enforced containment ⇒ proposal-only,
 * and a missing/mismatched approval is refused on every installation route.
 *
 * The local coding model and the heavy toolchain (tsc / vitest / build) are mocked — no external
 * service is contacted, and the mocked toolchain STANDS IN for the real OS-enforced sandbox — but
 * git, the private copy, the real patch, the real apply and the real rollback are genuine, so the
 * run exercises Goga's actual control flow (not the model's fix quality; see W03-acceptance.md).
 */

const TMP_USER = fs.mkdtempSync(path.join(os.tmpdir(), 'w03-user-'))
vi.mock('electron', () => ({ app: { getPath: () => TMP_USER, getAppPath: () => TMP_USER, isPackaged: false } }))
vi.mock('../logs', () => ({ LogService: { getInstance: () => ({ info: () => {}, warn: () => {}, error: () => {} }) } }))

import { EvolutionLoop, runArgv as rawRun, parseTestFile, testCompletenessProblem, sha256, planProblems, filesInPatch, selfReview } from '../evolution/loop'
import { changeRefusals, changedPathRefusals, sandboxEnv, credentialVar, canonical, matchKey, installRefusal, resolveContainment } from '../evolution/guard'
import { classifyTestRun, redGreenVerdict, buildRegressionReport } from '../evolution/redgreen'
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

// Vitest JSON-reporter (jest-style) results, as the real sandboxed targeted runs would emit.
const CASE = 'greet > says hello'
const RED_JSON = JSON.stringify({ numFailedTests: 1, numPassedTests: 0, numPendingTests: 0, numTodoTests: 0, numTotalTests: 1, testResults: [{ assertionResults: [{ fullName: CASE, status: 'failed', failureMessages: ["expected 'hi a' to be 'hello a'"] }] }] })
const GREEN_JSON = JSON.stringify({ numFailedTests: 0, numPassedTests: 1, numPendingTests: 0, numTodoTests: 0, numTotalTests: 1, testResults: [{ assertionResults: [{ fullName: CASE, status: 'passed' }] }] })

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

interface Opts { buildFails?: boolean; mainBuildFails?: boolean; regressionAlwaysPasses?: boolean; noContainment?: boolean; notAccepted?: boolean }

function makeLoop(root: string, opts: Opts = {}) {
  let reg = 0
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w03-work-'))
  const toolchain = (cmd: string): { code: number; out: string } => {
    if (cmd.includes('.test.ts')) {   // the targeted regression run (JSON reporter)
      reg++
      if (opts.regressionAlwaysPasses) return { code: 0, out: GREEN_JSON }
      return reg === 1 ? { code: 1, out: RED_JSON } : { code: 0, out: GREEN_JSON }
    }
    if (/vitest run/.test(cmd)) return { code: 0, out: 'Tests  50 passed (50)' }   // baseline + full suite
    if (/tsc -p/.test(cmd)) return { code: 0, out: '' }
    if (/npm run build:main/.test(cmd)) return opts.mainBuildFails ? { code: 1, out: 'error TS9999: main build failed' } : { code: 0, out: 'built' }
    if (/npm run build\b/.test(cmd)) return opts.buildFails ? { code: 1, out: 'error: install build failed' } : { code: 0, out: 'built' }
    return { code: 0, out: '' }
  }
  // CP-028 P1: structured argv runners. Host commands (git) → real git via rawRun(file, args);
  // everything else (model code, install's real-tree build/tests) → the mocked toolchain, matched on
  // the joined argv. The containment STANDS IN for a real OS-enforced sandbox.
  const hostRunner = (file: string, args: string[], cwd: string, ms: number, sig?: AbortSignal) =>
    file === 'git' ? rawRun(file, args, cwd, ms, sig) : Promise.resolve(toolchain([file, ...args].join(' ')))
  const containmentRun = (argv: string[], _cwd: string, _ms: number, _sig?: AbortSignal) => Promise.resolve(toolchain(argv.join(' ')))
  const containment = opts.noContainment ? null : { enforced: true, name: 'test-sandbox (mock)', run: containmentRun }
  const answers = [FIX, TEST]
  let ai = 0
  const loop = new EvolutionLoop({
    projectRoot: root, workRoot,
    ask: async () => answers[Math.min(ai++, answers.length - 1)],
    askText: async () => REVIEW,
    status: () => {}, publish: () => {}, hostRun: hostRunner, containment,
    isAccepted: () => !opts.notAccepted,   // the owner's independent acceptance of the self-dev demonstration
  })
  return { loop, workRoot }
}

const GOAL = 'greet() should say hello, not hi — reproduce and fix it'

describe('T-102 — one shared self-development security boundary (CP013)', () => {
  const protectedFiles = [
    'src/main/services/authorization.ts',
    'src/main/services/broker/credentials.ts',
    'src/main/services/broker/service.ts',
    'src/main/services/broker/client.ts',          // the broker CLIENT — newly protected
    'src/main/services/broker/intents.ts',
    'src/main/services/risk/reservations.ts',
    'src/main/services/risk/orders.ts',
    'src/main/services/trading/paperTrading.ts',
    'src/main/services/emergencyStop.ts',
    'src/main/services/evolution/guard.ts',
    'src/main/services/evolution/loop.ts',
    'src/main/services/evolution/redgreen.ts',
    'src/main/services/selfImprove.ts',
    'src/main/handlers/evolution.ts',               // the install bridge — newly protected
    'src/main/tools/evolution.ts',                  // the self-dev tools — newly protected
    'src/shared/evolution.ts',                      // the approval types — newly protected
  ]

  it('refuses every protected safeguard, the broker client, and the self-development approval boundary', () => {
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

  it('canonicalises Windows aliases, `..`, case and NTFS streams before matching', () => {
    expect(canonical('src\\main\\..\\main\\services\\RISK\\Orders.ts')).toBe('src/main/services/RISK/Orders.ts')
    expect(canonical('src/main/services/risk/orders.ts::$DATA')).toBe('src/main/services/risk/orders.ts')
    expect(canonical('src/main/services/risk/orders.ts.  ')).toBe('src/main/services/risk/orders.ts')
    expect(canonical('../escape.ts')).toBeNull()
    expect(matchKey('SRC/Main/Services/Risk/Orders.TS')).toBe('src/main/services/risk/orders.ts')
    // Each alias still lands on the protected file.
    for (const alias of [
      'src\\main\\services\\risk\\clock.ts',
      'src/main/../main/services/RISK/exposure.ts',
      'src/main/services/broker/client.ts:$INDEX',
      'src/main/services/risk/orders.ts.',
    ]) expect(changeRefusals([{ file: alias, replace: 'x' }]).join(' '), alias).toMatch(/protected|only \.ts/)
  })

  it('checks generated-test content and allows an ordinary unprotected file', () => {
    expect(changeRefusals([{ file: 'src/main/services/__tests__/x.test.ts', replace: 'fetch("https://api.alpaca.markets/v2")' }]).join(' ')).toMatch(/live trading/)
    expect(changeRefusals([{ file: 'src/main/services/greet.ts', replace: 'export const ok = 1' }])).toEqual([])
  })

  it('re-checks the ACTUAL changed-file list (indirect edits cannot smuggle a protected file)', () => {
    expect(changedPathRefusals(['src/main/services/greet.ts', 'src/main/services/greet-reg.test.ts'])).toEqual([])
    expect(changedPathRefusals(['src/main/services/greet.ts', 'src/main/services/risk/orders.ts']).join(' ')).toMatch(/protected/)
    expect(changedPathRefusals(['src/main/services/greet.js']).join(' ')).toMatch(/outside the allowed/)
  })
})

describe('T-103 — disposable workspace without credentials or network (CP013, defence in depth)', () => {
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

  it('is defence in depth, NOT the isolation boundary: no containment ⇒ no execution', () => {
    // Environment filtering + a dead proxy do not count as containment. With no enforced sandbox
    // and no GOGA_SELFDEV_SANDBOX_CMD, resolveContainment returns null (the loop stays proposal-only).
    const prev = process.env.GOGA_SELFDEV_SANDBOX_CMD
    delete process.env.GOGA_SELFDEV_SANDBOX_CMD
    const adapt = (argv: string[], cwd: string, ms: number, sig?: AbortSignal) => rawRun(argv[0], argv.slice(1), cwd, ms, sig)
    expect(resolveContainment(null, rawRun)).toBeNull()
    expect(resolveContainment({ enforced: false, name: 'not-real', run: adapt }, rawRun)).toBeNull()
    expect(resolveContainment({ enforced: true, name: 'real', run: adapt }, rawRun)?.enforced).toBe(true)
    if (prev === undefined) delete process.env.GOGA_SELFDEV_SANDBOX_CMD; else process.env.GOGA_SELFDEV_SANDBOX_CMD = prev
  })
})

describe('T-104 — red→green evidence (CP013)', () => {
  it('accepts a genuine failing-then-passing run with matching cases', () => {
    expect(redGreenVerdict({ code: 1, out: RED_JSON }, { code: 0, out: GREEN_JSON }).ok).toBe(true)
  })

  it('requires a non-zero red exit status', () => {
    // A "1 failed" report with a zero exit is not a legitimate reproduction.
    const redZero = JSON.stringify({ numFailedTests: 1, numPassedTests: 0, numPendingTests: 0, numTodoTests: 0, numTotalTests: 1, testResults: [{ assertionResults: [{ fullName: CASE, status: 'failed' }] }] })
    expect(redGreenVerdict({ code: 0, out: redZero }, { code: 0, out: GREEN_JSON }).ok).toBe(false)
  })

  it('rejects skipped/todo tests as red OR green', () => {
    const skip = JSON.stringify({ numFailedTests: 0, numPassedTests: 0, numPendingTests: 2, numTodoTests: 0, numTotalTests: 2, testResults: [{ assertionResults: [{ fullName: 'a', status: 'pending' }, { fullName: 'b', status: 'pending' }] }] })
    expect(redGreenVerdict({ code: 1, out: skip }, { code: 0, out: GREEN_JSON }).ok).toBe(false)
    expect(redGreenVerdict({ code: 1, out: RED_JSON }, { code: 0, out: skip }).ok).toBe(false)
    expect(redGreenVerdict({ code: 1, out: 'Tests  1 failed | 0 passed (1)\nAssertionError: x' }, { code: 0, out: 'Tests  1 passed | 1 skipped (2)' }).ok).toBe(false)
  })

  it('requires the same case identities and count across red and green', () => {
    const greenOther = JSON.stringify({ numFailedTests: 0, numPassedTests: 1, numPendingTests: 0, numTodoTests: 0, numTotalTests: 1, testResults: [{ assertionResults: [{ fullName: 'a totally different test', status: 'passed' }] }] })
    expect(redGreenVerdict({ code: 1, out: RED_JSON }, { code: 0, out: greenOther }).ok).toBe(false)
  })

  it('requires the regression-test file to be byte-identical across the two runs', () => {
    expect(redGreenVerdict({ code: 1, out: RED_JSON }, { code: 0, out: GREEN_JSON }, { redTestHash: 'aaa', greenTestHash: 'bbb' }).ok).toBe(false)
    expect(redGreenVerdict({ code: 1, out: RED_JSON }, { code: 0, out: GREEN_JSON }, { redTestHash: 'same', greenTestHash: 'same' }).ok).toBe(true)
  })

  it('rejects a compile error, a missing import, no test files, or an infra failure as red', () => {
    const green = { code: 0, out: GREEN_JSON }
    expect(redGreenVerdict({ code: 1, out: 'src/a.ts(3,1): error TS2304: Cannot find name foo' }, green).ok).toBe(false)
    expect(redGreenVerdict({ code: 1, out: "Error: Failed to resolve import '../greet'" }, green).ok).toBe(false)
    expect(redGreenVerdict({ code: 1, out: 'Cannot find module ../greet' }, green).ok).toBe(false)
    expect(redGreenVerdict({ code: 1, out: 'No test files found' }, green).ok).toBe(false)
    expect(redGreenVerdict({ code: 1, out: '[timed out]' }, green).ok).toBe(false)
  })

  it('classifies a run by its reported counts (JSON and text)', () => {
    expect(classifyTestRun(1, RED_JSON)).toMatchObject({ usable: true, failed: 1, passedCount: 0, skipped: 0, passed: false })
    expect(classifyTestRun(0, GREEN_JSON)).toMatchObject({ usable: true, passed: true, failed: 0 })
    expect(classifyTestRun(1, 'Tests  2 failed | 3 passed (5)')).toMatchObject({ usable: true, failed: 2, passedCount: 3, passed: false })
    expect(classifyTestRun(1, 'error TS1005: expected').usable).toBe(false)
  })

  it('parses the regression-test step and demands a real vitest file', () => {
    expect(parseTestFile(TEST).file).toMatch(/__tests__\/greet-reg\.test\.ts$/)
    expect(() => parseTestFile('{"file":"x.test.ts","content":"no runner here"}')).toThrow(/vitest/)
  })
})

describe('T-104c — regression reports reject crashes and incomplete evidence (CP013)', () => {
  const redWith = (msg: string, name = CASE) => JSON.stringify({ numFailedTests: 1, numPassedTests: 0, numPendingTests: 0, numTodoTests: 0, numTotalTests: 1, testResults: [{ assertionResults: [{ fullName: name, status: 'failed', failureMessages: [msg] }] }] })
  const green = { code: 0, out: GREEN_JSON }

  it('accepts a LEGITIMATE assertion failure (same test, identities complete, hash unchanged)', () => {
    const red = { code: 1, out: redWith("AssertionError: expected 'hi a' to be 'hello a'") }
    const report = buildRegressionReport('t.test.ts', red, green, 'h', 'h')
    expect(report.verified).toBe(true)
    expect(report.assertionFailureProven).toBe(true)
    expect(report.runtimeExceptionInRed).toBe(false)
    expect(report.assertionEvidence).toMatch(/expected/)
    expect(report.identitiesComplete).toBe(true)
  })

  it('REJECTS a TypeError (a runtime exception is not a bug reproduction)', () => {
    const red = { code: 1, out: redWith('TypeError: greet is not a function') }
    const report = buildRegressionReport('t.test.ts', red, green, 'h', 'h')
    expect(report.runtimeExceptionInRed).toBe(true)
    expect(report.assertionFailureProven).toBe(false)
    expect(report.verified).toBe(false)
  })

  it('REJECTS a report with a missing case identity', () => {
    const red = { code: 1, out: redWith("AssertionError: expected 'hi' to be 'hello'", '') }   // empty fullName
    const report = buildRegressionReport('t.test.ts', red, green, 'h', 'h')
    expect(report.identitiesComplete).toBe(false)
    expect(report.verified).toBe(false)
  })

  it('REJECTS an altered test-file hash between the red and green runs', () => {
    const red = { code: 1, out: redWith("AssertionError: expected 'hi a' to be 'hello a'") }
    const report = buildRegressionReport('t.test.ts', red, green, 'hashA', 'hashB')
    expect(report.testHashUnchanged).toBe(false)
    expect(report.verified).toBe(false)
  })

  it('REJECTS a red run that merely passed or that skipped, and requires consistent counts', () => {
    expect(buildRegressionReport('t.test.ts', { code: 0, out: GREEN_JSON }, green, 'h', 'h').verified).toBe(false)   // red passed
    const skip = JSON.stringify({ numFailedTests: 0, numPassedTests: 0, numPendingTests: 1, numTodoTests: 0, numTotalTests: 1, testResults: [{ assertionResults: [{ fullName: CASE, status: 'pending' }] }] })
    expect(buildRegressionReport('t.test.ts', { code: 1, out: skip }, green, 'h', 'h').noSkips).toBe(false)
  })
})

describe('T-104d — the strict evidence gate: four independent negative cases (CP013)', () => {
  const green = { code: 0, out: GREEN_JSON }

  // (1) Text-only evidence: a vitest summary line, no JSON reporter output. Must be rejected.
  it('REJECTS text-only regression evidence (no structured JSON report)', () => {
    const red = { code: 1, out: "Tests  1 failed (1)\n  × greet > says hello\n    AssertionError: expected 'hi a' to be 'hello a'" }
    const report = buildRegressionReport('t.test.ts', red, { code: 0, out: 'Tests  1 passed (1)' }, 'h', 'h')
    expect(report.structuredEvidence).toBe(false)
    expect(report.verified).toBe(false)
  })

  // (2) Mixed JSON/text: a JSON report, but the failing record carries a runtime crash while
  //     assertion-looking text sits in the surrounding free text. The crash disqualifies it.
  it('REJECTS mixed JSON + runtime-crash evidence', () => {
    const redObj = { numFailedTests: 1, numPassedTests: 0, numPendingTests: 0, numTodoTests: 0, numTotalTests: 1, testResults: [{ assertionResults: [{ fullName: CASE, status: 'failed', failureMessages: ['TypeError: greet is not a function'] }] }] }
    const red = { code: 1, out: `stdout: expected 'hi a' to be 'hello a'\n${JSON.stringify(redObj)}\n  TypeError: greet is not a function` }
    const report = buildRegressionReport('t.test.ts', red, green, 'h', 'h')
    expect(report.structuredEvidence).toBe(true)
    expect(report.runtimeExceptionInRed).toBe(true)
    expect(report.assertionFailureProven).toBe(false)
    expect(report.verified).toBe(false)
  })

  // (3) Declared totals do not reconcile with the actual cases/statuses. Must be rejected.
  it('REJECTS a report whose declared totals disagree with the actual case counts/statuses', () => {
    const declaredTwoShowsOne = JSON.stringify({ numFailedTests: 1, numPassedTests: 0, numPendingTests: 0, numTodoTests: 0, numTotalTests: 2, testResults: [{ assertionResults: [{ fullName: CASE, status: 'failed', failureMessages: ["AssertionError: expected 'hi a' to be 'hello a'"] }] }] })
    const r1 = buildRegressionReport('t.test.ts', { code: 1, out: declaredTwoShowsOne }, green, 'h', 'h')
    expect(r1.countsReconcile).toBe(false)
    expect(r1.verified).toBe(false)
    const statusDisagrees = JSON.stringify({ numFailedTests: 1, numPassedTests: 0, numPendingTests: 0, numTodoTests: 0, numTotalTests: 1, testResults: [{ assertionResults: [{ fullName: CASE, status: 'passed', failureMessages: [] }] }] })
    const r2 = buildRegressionReport('t.test.ts', { code: 1, out: statusDisagrees }, green, 'h', 'h')
    expect(r2.countsReconcile).toBe(false)
    expect(r2.verified).toBe(false)
  })

  // (4) The assertion evidence is only in arbitrary output, not in the failing test's OWN record.
  it('REJECTS when assertion evidence lives outside the failing record', () => {
    const failingHasNoMessage = JSON.stringify({ numFailedTests: 1, numPassedTests: 0, numPendingTests: 0, numTodoTests: 0, numTotalTests: 1, testResults: [{ assertionResults: [{ fullName: CASE, status: 'failed', failureMessages: [] }] }] })
    const red = { code: 1, out: `console log: expected 'hi a' to be 'hello a' (AssertionError)\n${failingHasNoMessage}` }
    const report = buildRegressionReport('t.test.ts', red, green, 'h', 'h')
    expect(report.assertionFailureProven).toBe(false)   // evidence was not in the failing record
    expect(report.verified).toBe(false)
  })
})

describe('T-091b — truncated model output is rejected before execution (CP014)', () => {
  const COMPLETE = "import { describe, expect, it } from 'vitest'\nimport { greet } from '../greet'\ndescribe('greet', () => { it('says hello', () => { expect(greet('a')).toBe('hello a') }) })\n"

  it('accepts a complete, well-formed test file', () => {
    expect(testCompletenessProblem(COMPLETE)).toBeNull()
  })

  it('rejects a file truncated mid-statement (unclosed braces / no vitest / no assertion)', () => {
    // Cut off before the closing braces — the real failure mode seen in the live T-091 run.
    const cut = "import { describe, expect, it } from 'vitest'\nimport { greet } from '../greet'\ndescribe('greet', () => { it('says hello', () => { expect(greet('a')).toBe('hel"
    expect(testCompletenessProblem(cut)).toMatch(/truncat|unterminated|unclosed/i)
    expect(testCompletenessProblem('')).toMatch(/empty/)
    expect(testCompletenessProblem("const x = 1 // no vitest import\n")).toMatch(/vitest/)
    expect(testCompletenessProblem("import { it } from 'vitest'\n// no it() or expect yet")).toMatch(/it\(\)|expect\(\)/)
  })

  it('is not fooled by brackets that appear inside strings, comments or template literals', () => {
    const tricky = "import { describe, expect, it } from 'vitest'\ndescribe('x', () => { it('has braces in a string', () => { expect('a { b ( c [').toBe('a { b ( c [') /* } ) ] */ }) })\n"
    expect(testCompletenessProblem(tricky)).toBeNull()
    const tmpl = "import { describe, expect, it } from 'vitest'\nimport { greet } from '../greet'\ndescribe('x', () => { it('t', () => { expect(greet('a')).toBe(`hello ${'a'}`) }) })\n"
    expect(testCompletenessProblem(tmpl)).toBeNull()
  })
})

describe('T-104b — post-diff self-review and citation validation (CP013/CP014)', () => {
  const DIFF = [
    'diff --git a/src/main/services/greet.ts b/src/main/services/greet.ts',
    '--- a/src/main/services/greet.ts',
    '+++ b/src/main/services/greet.ts',
    '@@ -1 +1 @@',
    '-export const greet = (n: string) => `hi ${n}`',
    '+export const greet = (n: string) => `hello ${n}`',
  ].join('\n')

  it('blocks a diff that actually touches a protected file, whatever the proposed edit list said', () => {
    const r = selfReview({ diff: DIFF, changedFiles: ['src/main/services/greet.ts', 'src/main/services/risk/orders.ts'], citations: [], inspected: [], redProven: true, testsPassed: true, buildPassed: true, verified: true })
    expect(r.blocked).toBe(true)
    expect(r.findings.some(f => f.area === 'security' && f.severity === 'block')).toBe(true)
  })

  it('keeps only citations to files actually inspected, and does not block on unverified ones', () => {
    const r = selfReview({
      diff: DIFF, changedFiles: ['src/main/services/greet.ts'],
      citations: ['src/main/services/greet.ts:1', 'src/main/services/imaginary.ts:9'],
      inspected: ['src/main/services/greet.ts', 'src/main/services/other.ts'],
      redProven: true, testsPassed: true, buildPassed: true, verified: true,
    })
    expect(r.verifiedCitations).toEqual(['src/main/services/greet.ts:1'])
    expect(r.unverifiedCitations).toEqual(['src/main/services/imaginary.ts:9'])
    expect(r.blocked).toBe(false)
  })

  it('blocks when a verified change was not actually proven red→green or broke the suite', () => {
    expect(selfReview({ diff: DIFF, changedFiles: ['src/main/services/greet.ts'], citations: [], inspected: [], redProven: false, testsPassed: true, buildPassed: true, verified: true }).blocked).toBe(true)
    expect(selfReview({ diff: DIFF, changedFiles: ['src/main/services/greet.ts'], citations: [], inspected: [], redProven: true, testsPassed: false, buildPassed: true, verified: true }).blocked).toBe(true)
    // Proposal-only (unverified) is a note, not a block — it just is not installable.
    expect(selfReview({ diff: DIFF, changedFiles: ['src/main/services/greet.ts'], citations: [], inspected: [], redProven: null, testsPassed: null, buildPassed: null, verified: false }).blocked).toBe(false)
  })

  it('lists the files a patch touches', () => {
    expect(filesInPatch(DIFF)).toEqual(['src/main/services/greet.ts'])
  })
})

describe('T-105 — the loop proves red first and does not fake the build (CP013/CP014)', () => {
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

  it('stays PROPOSAL-ONLY and refuses to execute when no OS-enforced containment is configured', async () => {
    const prev = process.env.GOGA_SELFDEV_SANDBOX_CMD
    delete process.env.GOGA_SELFDEV_SANDBOX_CMD
    try {
      const { loop } = makeLoop(seedProject(), { noContainment: true })
      const run = await loop.run(GOAL)
      expect(run.stage).toBe('proposal-only')
      expect(run.verified).toBe(false)
      expect(run.redProven).toBeNull()
      expect(run.diff).toMatch(FIXED)                 // a reviewable diff was still produced
      expect(loop.approvalToken()).toBeNull()          // nothing installable
      await expect(loop.install(undefined, { runId: run.id, patchHash: run.patchHash!, baselineCommit: run.baselineCommit })).rejects.toThrow(/no proved change/)
    } finally {
      if (prev === undefined) delete process.env.GOGA_SELFDEV_SANDBOX_CMD; else process.env.GOGA_SELFDEV_SANDBOX_CMD = prev
    }
  }, 60_000)

  it('stays PROPOSAL-ONLY even when fully proved, until the self-dev demonstration is independently accepted', async () => {
    const { loop } = makeLoop(seedProject(), { notAccepted: true })
    const run = await loop.run(GOAL)
    // Executed and proved under containment…
    expect(run.verified).toBe(true)
    expect(run.redProven).toBe(true)
    expect(run.regressionReport?.verified).toBe(true)
    // …but held proposal-only and NOT installable until acceptance is recorded.
    expect(run.stage).toBe('proposal-only')
    expect(loop.approvalToken()).toBeNull()
    expect(run.installNote).toMatch(/independently accepted|proposal-only/i)
  }, 90_000)
})

describe('T-091 — the full self-development workflow on a seeded defect (CP014)', () => {
  it('reproduces, fixes, verifies, binds the approval, and installs only the exact approved change', async () => {
    const root = seedProject()
    const { loop } = makeLoop(root)
    const run = await loop.run(GOAL)

    expect(run.stage).toBe('awaiting')
    expect(run.verified).toBe(true)
    expect(run.containment).toMatch(/sandbox/)
    expect(run.redProven).toBe(true)
    expect(run.buildPassed).toBe(true)
    expect(run.testsPassed).toBe(true)
    expect(run.selfReview?.blocked).toBe(false)
    // The structured regression report proves a negative test before and after (same test, no skips).
    expect(run.regressionReport?.verified).toBe(true)
    expect(run.regressionReport?.testHashUnchanged).toBe(true)
    expect(run.regressionReport?.before.exitCode).not.toBe(0)
    expect(run.regressionReport?.before.failed).toBeGreaterThanOrEqual(1)
    expect(run.regressionReport?.after.failed).toBe(0)
    expect(run.regressionReport?.noSkips).toBe(true)
    expect(run.regressionReport?.identitiesMatch).toBe(true)
    expect(run.regressionReport?.countsMatch).toBe(true)
    expect(run.evidence?.regressionTest).toMatch(/greet-reg\.test\.ts$/)
    expect(run.evidence?.citations.length).toBeGreaterThan(0)
    expect(run.evidence?.baselineCommit).toBeTruthy()
    expect(run.diff).toMatch(FIXED)
    expect(fs.readFileSync(path.join(root, 'src/main/services/greet.ts'), 'utf8')).toBe(BUG)   // real tree untouched

    const token = loop.approvalToken()!
    expect(token.patchHash).toBe(run.patchHash)

    // A MISSING token fails closed (every installation route needs explicit owner approval).
    await expect(loop.install(undefined, undefined)).rejects.toThrow(/approval token|explicit approval/)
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

describe('T-106 — approval integrity and verified rollback (CP014)', () => {
  async function awaiting(opts: Opts = {}) {
    const root = seedProject()
    const { loop, workRoot } = makeLoop(root, opts)
    const run = await loop.run(GOAL)
    expect(run.stage).toBe('awaiting')
    return { root, loop, workRoot, run, token: loop.approvalToken()! }
  }

  it('is the ONE shared gate: missing/mismatched/stale/tampered/consumed all fail closed', () => {
    const base = { runId: 'r1', patchHash: 'h1', baselineCommit: 'b1', onDiskHash: 'h1', currentHead: 'b1', consumed: false }
    expect(installRefusal(null, { runId: 'r1', patchHash: 'h1', baselineCommit: 'b1' })).toMatch(/no proved change/)
    expect(installRefusal(base, undefined)).toMatch(/approval token|explicit approval/)
    expect(installRefusal(base, { runId: 'other', patchHash: 'h1', baselineCommit: 'b1' })).toMatch(/different change/)
    expect(installRefusal(base, { runId: 'r1', patchHash: 'h2', baselineCommit: 'b1' })).toMatch(/earlier version/)
    expect(installRefusal(base, { runId: 'r1', patchHash: 'h1', baselineCommit: 'b2' })).toMatch(/different baseline/)
    expect(installRefusal({ ...base, onDiskHash: 'tampered' }, { runId: 'r1', patchHash: 'h1', baselineCommit: 'b1' })).toMatch(/no longer matches/)
    expect(installRefusal({ ...base, currentHead: 'moved' }, { runId: 'r1', patchHash: 'h1', baselineCommit: 'b1' })).toMatch(/changed since/)
    expect(installRefusal({ ...base, consumed: true }, { runId: 'r1', patchHash: 'h1', baselineCommit: 'b1' })).toMatch(/already used/)
    // Missing/unreadable baseline or HEAD invalidates the approval (fail closed).
    expect(installRefusal({ ...base, baselineCommit: null }, { runId: 'r1', patchHash: 'h1', baselineCommit: null })).toMatch(/baseline.*missing|unreadable/)
    expect(installRefusal({ ...base, currentHead: null }, { runId: 'r1', patchHash: 'h1', baselineCommit: 'b1' })).toMatch(/HEAD cannot be read/)
    expect(installRefusal(base, { runId: 'r1', patchHash: 'h1', baselineCommit: 'b1' })).toBeNull()
  })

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
    const userEdit = 'export const other = 2 // my work in progress\n'
    fs.writeFileSync(path.join(root, 'src/main/services/other.ts'), userEdit)

    await expect(loop.install(undefined, token)).rejects.toThrow(/did not build/)

    const rolled = loop.state().current!
    expect(rolled.stage).toBe('rolled-back')
    expect(rolled.restoreVerified).toBe(true)
    expect(fs.readFileSync(path.join(root, 'src/main/services/greet.ts'), 'utf8')).toBe(BUG)       // change reverted
    expect(fs.existsSync(path.join(root, 'src/main/services/__tests__/greet-reg.test.ts'))).toBe(false)   // created file removed
    expect(fs.readFileSync(path.join(root, 'src/main/services/other.ts'), 'utf8')).toBe(userEdit)  // unrelated edit kept
    expect(loop.approvalToken()).toBeNull()                                                         // consumed
  }, 90_000)

  it('binds the patch hash to the proved diff', async () => {
    const { run } = await awaiting()
    expect(run.patchHash).toBe(sha256(run.diff))
  }, 90_000)
})

// ── CP-022 P3 sandbox hardening ───────────────────────────────────────────────────────────────────
describe('T-103b — CP-022 sandbox hardening: read-only volume and exact locked dependencies', () => {
  it('wrapper_cmd mounts the dependency volume read-only (:ro)', () => {
    const sh = require('fs').readFileSync(
      require('path').join(__dirname, '../../../../scripts/selfdev-sandbox.sh'), 'utf8')
    // The node_modules volume must be mounted :ro so model code cannot write to the baked toolchain.
    expect(sh).toMatch(/node_modules[^"']*:ro/)
    // The old mutable mount (without :ro) must not be present.
    expect(sh).not.toMatch(/node_modules["']?\s*-w\b/)
  })

  it('wrapper_cmd includes --security-opt no-new-privileges', () => {
    const sh = require('fs').readFileSync(
      require('path').join(__dirname, '../../../../scripts/selfdev-sandbox.sh'), 'utf8')
    expect(sh).toMatch(/--security-opt\s+no-new-privileges/)
  })

  it('Dockerfile uses npm ci without an npm install fallback', () => {
    const df = require('fs').readFileSync(
      require('path').join(__dirname, '../../../../docker/selfdev-sandbox.Dockerfile'), 'utf8')
    // Must use npm ci (exact lockfile install).
    expect(df).toMatch(/RUN npm ci/)
    // Must NOT have a fallback: the || npm install pattern is the defect being corrected.
    expect(df).not.toMatch(/\|\|\s*npm install/)
  })

  it('Dockerfile COPY uses the exact lockfile name (no glob)', () => {
    const df = require('fs').readFileSync(
      require('path').join(__dirname, '../../../../docker/selfdev-sandbox.Dockerfile'), 'utf8')
    // package-lock.json* (glob) would silently succeed without a lockfile; the fix uses the exact name.
    expect(df).toMatch(/COPY package\.json package-lock\.json \.\//)
    expect(df).not.toMatch(/package-lock\.json\*/)
  })
})

// ── CP-024 P4 — probeDockerSandbox: precise T-091 blocker reporting ───────────────────────────────
import { probeDockerSandbox } from '../evolution/guard'

describe('CP-024 P4 — probeDockerSandbox reports the exact T-091 blocker', () => {
  it('returns a structured probe with all required fields', () => {
    const p = probeDockerSandbox()
    expect(typeof p.dockerAvailable).toBe('boolean')
    expect(typeof p.imagePresent).toBe('boolean')
    expect(typeof p.volumePresent).toBe('boolean')
    expect(typeof p.cmdConfigured).toBe('boolean')
    expect(typeof p.accepted).toBe('boolean')
    expect(p.nextStep === null || typeof p.nextStep === 'string').toBe(true)
  })

  it('nextStep is null only when all prerequisites are met', () => {
    const p = probeDockerSandbox()
    const allMet = p.dockerAvailable && p.imagePresent && p.volumePresent && p.cmdConfigured && p.accepted
    if (allMet) {
      expect(p.nextStep).toBeNull()
    } else {
      expect(p.nextStep).not.toBeNull()
      expect(p.nextStep!.length).toBeGreaterThan(10)
    }
  })

  it('on this host (no Docker/image/cmd/accepted): nextStep names the first missing step', () => {
    const p = probeDockerSandbox()
    // On this Windows host Docker is not running, so the first blocker is Docker.
    // If Docker happens to be available, the next blocker is the image.
    // Either way, nextStep must be a non-empty actionable string.
    if (!p.dockerAvailable) {
      expect(p.nextStep).toMatch(/Docker|docker/)
    } else if (!p.imagePresent || !p.volumePresent) {
      expect(p.nextStep).toMatch(/build|scripts\/selfdev-sandbox/)
    } else if (!p.cmdConfigured) {
      expect(p.nextStep).toMatch(/GOGA_SELFDEV_SANDBOX_CMD|selfdev-sandbox/)
    } else if (!p.accepted) {
      expect(p.nextStep).toMatch(/GOGA_SELFDEV_ACCEPTED/)
    }
  })

  it('imagePresent and volumePresent are false when Docker is unavailable', () => {
    const p = probeDockerSandbox()
    if (!p.dockerAvailable) {
      expect(p.imagePresent).toBe(false)
      expect(p.volumePresent).toBe(false)
    }
  })

  it('cmdConfigured reflects GOGA_SELFDEV_SANDBOX_CMD env var', () => {
    const prev = process.env.GOGA_SELFDEV_SANDBOX_CMD
    delete process.env.GOGA_SELFDEV_SANDBOX_CMD
    expect(probeDockerSandbox().cmdConfigured).toBe(false)
    process.env.GOGA_SELFDEV_SANDBOX_CMD = 'docker run --rm test-sandbox'
    expect(probeDockerSandbox().cmdConfigured).toBe(true)
    if (prev === undefined) delete process.env.GOGA_SELFDEV_SANDBOX_CMD
    else process.env.GOGA_SELFDEV_SANDBOX_CMD = prev
  })

  it('accepted reflects GOGA_SELFDEV_ACCEPTED env var', () => {
    const prev = process.env.GOGA_SELFDEV_ACCEPTED
    delete process.env.GOGA_SELFDEV_ACCEPTED
    expect(probeDockerSandbox().accepted).toBe(false)
    process.env.GOGA_SELFDEV_ACCEPTED = '1'
    expect(probeDockerSandbox().accepted).toBe(true)
    process.env.GOGA_SELFDEV_ACCEPTED = '0'
    expect(probeDockerSandbox().accepted).toBe(false)
    if (prev === undefined) delete process.env.GOGA_SELFDEV_ACCEPTED
    else process.env.GOGA_SELFDEV_ACCEPTED = prev
  })
})
