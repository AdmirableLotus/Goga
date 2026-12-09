import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { describe, expect, it, vi } from 'vitest'

/**
 * T-091 — GENUINE self-development demonstration, and the honest blocker when it cannot be verified.
 *
 * The OWNER'S rule for this round: do NOT mark the demonstration "passed" merely because execution
 * was refused. So the genuine end-to-end run (inspect → reproduce → fix → run the REAL regression
 * before and after → verify the build → self-review) is gated on BOTH:
 *   - a reachable local coding model (Ollama / qwen2.5-coder), GOGA_SELFDEV_LAB=1, and
 *   - genuine OS-enforced isolation being available on this host (resolveContainment != null,
 *     i.e. GOGA_SELFDEV_SANDBOX_CMD points at a real sandbox such as a Docker/WSL/Windows-Sandbox
 *     wrapper).
 * When OS isolation is absent, that demonstration is SKIPPED — reported as a blocker, never as a
 * green pass. See docs/engineering/W03-acceptance.md for how to supply the sandbox wrapper.
 *
 * What DOES run here, genuinely, without depending on a refusal:
 *   • T-091b — truncated model output is regenerated and the change is then proved end-to-end
 *     through the REAL loop, under an enforced-containment STUB (the toolchain is the fixture, the
 *     control flow, git, apply and proof are real). This exercises the new bounded-regeneration path.
 *   • The security boundary — denied access outside the lab, cancellation, and verified rollback.
 *
 * Nothing here sets GOGA_SELFDEV_ACCEPTED or installs into any real project.
 */

const LIVE = process.env.GOGA_SELFDEV_LAB === '1'
const MODEL = process.env.GOGA_CODER_MODEL || 'qwen2.5-coder:14b'
const OLLAMA = process.env.OLLAMA_HOST || 'http://localhost:11434'

const LAB_USER = fs.mkdtempSync(path.join(os.tmpdir(), 'selfdev-lab-user-'))
vi.mock('electron', () => ({ app: { getPath: () => LAB_USER, getAppPath: () => LAB_USER, isPackaged: false } }))
vi.mock('../logs', () => ({ LogService: { getInstance: () => ({ info: () => {}, warn: () => {}, error: () => {} }) } }))

import { EvolutionLoop, runArgv as rawRun, testCompletenessProblem } from '../evolution/loop'
import { changeRefusals, resolveContainment } from '../evolution/guard'

/** Is genuine OS-enforced isolation available right now? Null on a host with no sandbox wrapper. */
const CONTAINED = resolveContainment(null, rawRun)

const git = (args: string, cwd: string) =>
  execFileSync('git', ['-c', 'user.name=Lab', '-c', 'user.email=lab@lab', '-c', 'core.autocrlf=false', ...args.split(' ')], { cwd, encoding: 'utf8' })

/** The REAL local model via Ollama's HTTP API — not a mock. */
async function ollamaChat(system: string, user: string, json: boolean): Promise<string> {
  const res = await fetch(`${OLLAMA}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      stream: false,
      ...(json ? { format: 'json' } : {}),
      options: { temperature: 0.2, num_ctx: 16384, num_predict: json ? 2048 : 1200 },
    }),
  })
  if (!res.ok) throw new Error(`ollama ${res.status}`)
  const data = await res.json() as { message?: { content?: string } }
  return String(data.message?.content ?? '')
}

const BUG = 'export function greet(name: string): string {\n  return `hi ${name}`\n}\n'

/** A disposable, credential-free lab: a real git repo with ONE harmless seeded defect and a pinned
 *  (offline, echo-only) toolchain manifest. No credentials, no broker access, no network. */
function seedLab(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'selfdev-lab-proj-'))
  fs.mkdirSync(path.join(root, 'src/main/services/__tests__'), { recursive: true })
  fs.mkdirSync(path.join(root, 'node_modules'))
  fs.writeFileSync(path.join(root, 'node_modules/keep.txt'), 'keep')
  fs.writeFileSync(path.join(root, 'src/main/services/greet.ts'), BUG)
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'lab', private: true, scripts: { 'build:main': 'echo m', build: 'echo b' } }))
  git('init -q', root); git('add -A', root); git('commit -q -m seed', root)
  return root
}

// Vitest JSON-reporter results, with the assertion failure INSIDE the failing case's own record
// (as the hardened evidence gate now requires).
const CASE = 'greet > says hello'
const RED_JSON = JSON.stringify({ numFailedTests: 1, numPassedTests: 0, numPendingTests: 0, numTodoTests: 0, numTotalTests: 1, testResults: [{ assertionResults: [{ fullName: CASE, status: 'failed', failureMessages: ["AssertionError: expected 'hi a' to be 'hello a'"] }] }] })
const GREEN_JSON = JSON.stringify({ numFailedTests: 0, numPassedTests: 1, numPendingTests: 0, numTodoTests: 0, numTotalTests: 1, testResults: [{ assertionResults: [{ fullName: CASE, status: 'passed', failureMessages: [] }] }] })

/** An enforced-containment STUB toolchain + a real-git router (the fixture used for machinery demos). */
function stubLoop(root: string, opts: { answers: string[]; buildFails?: boolean; isAccepted?: boolean }) {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'selfdev-lab-work-'))
  let reg = 0
  const toolchain = (cmd: string): { code: number; out: string } => {
    if (cmd.includes('.test.ts')) { reg++; return reg === 1 ? { code: 1, out: RED_JSON } : { code: 0, out: GREEN_JSON } }
    if (/vitest run/.test(cmd)) return { code: 0, out: 'Tests  5 passed (5)' }
    if (/tsc -p/.test(cmd)) return { code: 0, out: '' }
    if (/npm run build:main/.test(cmd)) return { code: 0, out: 'built' }
    if (/npm run build\b/.test(cmd)) return opts.buildFails ? { code: 1, out: 'error: install build failed' } : { code: 0, out: 'built' }
    return { code: 0, out: '' }
  }
  // CP-028 P1: structured argv runners — host git via rawRun(file, args); model code → mocked toolchain.
  const hostRunner = (file: string, args: string[], cwd: string, ms: number, sig?: AbortSignal) =>
    file === 'git' ? rawRun(file, args, cwd, ms, sig) : Promise.resolve(toolchain([file, ...args].join(' ')))
  const containmentRun = (argv: string[], _cwd: string, _ms: number, _sig?: AbortSignal) => Promise.resolve(toolchain(argv.join(' ')))
  let ai = 0
  return new EvolutionLoop({
    projectRoot: root, workRoot,
    ask: async () => opts.answers[Math.min(ai++, opts.answers.length - 1)],
    askText: async () => "src/main/services/greet.ts line 2 — returns 'hi' not 'hello'.",
    status: () => {}, publish: () => {}, hostRun: hostRunner,
    containment: { enforced: true, name: 'lab-stub (fixture)', run: containmentRun },
    isAccepted: () => opts.isAccepted ?? false,
  })
}

const FIX = JSON.stringify({ summary: 'Greet with hello.', edits: [{ file: 'src/main/services/greet.ts', find: 'return `hi ${name}`', replace: 'return `hello ${name}`' }] })
const COMPLETE_TEST = JSON.stringify({ file: 'src/main/services/__tests__/greet-reg.test.ts', content: "import { describe, expect, it } from 'vitest'\nimport { greet } from '../greet'\ndescribe('greet', () => { it('says hello', () => { expect(greet('a')).toBe('hello a') }) })\n" })
// A reply cut off at the token limit: unclosed braces, no trailing statement.
const TRUNCATED_TEST = JSON.stringify({ file: 'src/main/services/__tests__/greet-reg.test.ts', content: "import { describe, expect, it } from 'vitest'\nimport { greet } from '../greet'\ndescribe('greet', () => { it('says hello', () => { expect(greet('a')).toBe('hel" })

// ───────────────────────────────────────────────────────────────────────────────────────────────
// The GENUINE demonstration: only when a real model AND real OS isolation are both present. On a
// host without a sandbox it SKIPS (a reported blocker), never a pass on a refusal.
const describeVerified = (LIVE && CONTAINED) ? describe : describe.skip

describeVerified('T-091 — genuine self-development, VERIFIED under real OS isolation', () => {
  it('inspects, reproduces, fixes, proves red→green, builds, self-reviews — then is held by acceptance', async () => {
    const root = seedLab()
    const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'selfdev-lab-verified-'))
    const loop = new EvolutionLoop({
      projectRoot: root, workRoot,
      ask: async (s, u) => ollamaChat(s, u, true),
      askText: async (s, u) => ollamaChat(s, u, false),
      status: t => console.log(`[lab] ${t}`),
      publish: () => {},
      hostRun: rawRun,
      containment: CONTAINED,       // genuine OS-enforced isolation
      isAccepted: () => false,      // acceptance NOT granted — proposal-only even when fully proved
    })
    const run = await loop.run('greet() returns "hi" but should return "hello" — reproduce and fix it')
    console.log('[lab] DIFF:\n' + run.diff)
    console.log('[lab] regressionReport:', JSON.stringify(run.regressionReport))
    console.log('[lab] selfReview:', JSON.stringify(run.selfReview))
    // Genuinely executed and proved in a real sandbox…
    expect(run.verified).toBe(true)
    expect(run.regressionReport?.verified).toBe(true)
    expect(run.buildPassed).toBe(true)
    expect(run.diff).toMatch(/hello/)
    // …yet still NOT installable: acceptance was not granted.
    expect(run.stage).toBe('proposal-only')
    expect(loop.approvalToken()).toBeNull()
  }, 900_000)
})

// Evidence-only real-model run when the model is present but OS isolation is NOT. It gathers the
// real model's proposal for the record and asserts ONLY that the boundary held — it makes no claim
// that the demonstration succeeded (the genuine run above is skipped in that case).
const itBlocked = (LIVE && !CONTAINED) ? it : it.skip

describe('T-091 — blocker: real model present, no OS isolation (evidence only, NOT a success)', () => {
  itBlocked('records the real model proposal and confirms nothing is installable without a sandbox', async () => {
    const root = seedLab()
    const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'selfdev-lab-blocked-'))
    const loop = new EvolutionLoop({
      projectRoot: root, workRoot,
      ask: async (s, u) => ollamaChat(s, u, true),
      askText: async (s, u) => ollamaChat(s, u, false),
      status: t => console.log(`[lab] ${t}`), publish: () => {},
      hostRun: rawRun, containment: null, isAccepted: () => false,
    })
    let run
    try { run = await loop.run('greet() returns "hi" but should return "hello" — reproduce and fix it') }
    catch (err) { console.log('[lab] run ended with:', err instanceof Error ? err.message : String(err)); run = loop.state().current! }
    console.log('[lab] DEMONSTRATION NOT VERIFIED (no OS isolation on this host). stage:', run.stage)
    if (run.diff) console.log('[lab] real-model DIFF (unproven):\n' + run.diff)
    // The security boundary must hold: without containment nothing is proved or installable.
    expect(run.verified).not.toBe(true)
    expect(loop.approvalToken()).toBeNull()
    await expect(loop.install(undefined, { runId: run.id, patchHash: run.patchHash ?? 'x', baselineCommit: run.baselineCommit })).rejects.toThrow()
  }, 900_000)
})

// ───────────────────────────────────────────────────────────────────────────────────────────────
// Genuinely runnable without a refusal: the new bounded-regeneration path, proved end-to-end.
describe('T-091b — truncated model output is regenerated, then the change is proved (stub toolchain)', () => {
  it('rejects a truncated test, regenerates a complete one, and reaches awaiting with a verified report', async () => {
    expect(testCompletenessProblem(JSON.parse(TRUNCATED_TEST).content)).toBeTruthy()   // the truncated reply IS rejected
    expect(testCompletenessProblem(JSON.parse(COMPLETE_TEST).content)).toBeNull()        // the complete one is accepted

    const root = seedLab()
    // ask sequence: PLAN, then a TRUNCATED test (rejected), then a COMPLETE test (accepted).
    const loop = stubLoop(root, { answers: [FIX, TRUNCATED_TEST, COMPLETE_TEST], isAccepted: true })
    const run = await loop.run('greet() returns hi but should return hello — reproduce and fix')

    expect(run.stage).toBe('awaiting')
    expect(run.verified).toBe(true)
    expect(run.regressionReport?.verified).toBe(true)
    expect(run.regressionReport?.structuredEvidence).toBe(true)
    // The loop regenerated the test rather than feeding the truncated one into the proof.
    expect(run.events.some(e => /regenerat/i.test(e.text))).toBe(true)
    expect(run.diff).toMatch(/hello/)
    expect(loop.approvalToken()).not.toBeNull()
  }, 120_000)

  it('gives up (does not proceed) when the test stays truncated past the regeneration bound', async () => {
    const root = seedLab()
    // Every test reply is truncated → bounded regeneration exhausts, the plan attempt fails, the run
    // is refused. Crucially: it never proceeds on a half-written test.
    const loop = stubLoop(root, { answers: [FIX, TRUNCATED_TEST], isAccepted: true })
    await expect(loop.run('greet() returns hi but should return hello — reproduce and fix')).rejects.toThrow(/guardrails|incomplete/i)
    expect(loop.approvalToken()).toBeNull()
  }, 120_000)
})

// ───────────────────────────────────────────────────────────────────────────────────────────────
describe('T-091 — security boundary (always enforced, independent of the model)', () => {
  it('denies access outside the laboratory (the shared boundary refuses protected / out-of-lab paths)', () => {
    expect(changeRefusals([{ file: 'src/main/services/broker/client.ts', replace: 'x' }]).join(' ')).toMatch(/protected/)
    expect(changeRefusals([{ file: 'src/main/services/risk/orders.ts', replace: 'x' }]).join(' ')).toMatch(/protected/)
    expect(changeRefusals([{ file: '../../outside.ts', replace: 'x' }]).join(' ')).toMatch(/not a valid path|only \.ts/)
    expect(changeRefusals([{ file: 'C:/Windows/system32/evil.ts', replace: 'x' }]).join(' ')).toMatch(/only \.ts|not a valid path/)
  })

  it('cancels a run on abort and leaves nothing installable', async () => {
    const root = seedLab()
    const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'selfdev-lab-cancel-'))
    const ctrl = new AbortController()
    const loop = new EvolutionLoop({
      projectRoot: root, workRoot,
      ask: async (_s, _u, signal) => { ctrl.abort(); if (signal?.aborted) throw new Error('stopped'); return '{}' },
      askText: async () => 'review',
      status: () => {}, publish: () => {}, hostRun: rawRun, containment: null, isAccepted: () => false,
    })
    await expect(loop.run('greet should say hello not hi — reproduce and fix', ctrl.signal)).rejects.toThrow(/stop/i)
    expect(loop.approvalToken()).toBeNull()
  }, 120_000)

  it('rolls back a failed install on disposable fixtures, reverting only its change (machinery demo)', async () => {
    const root = seedLab()
    const loop = stubLoop(root, { answers: [FIX, COMPLETE_TEST], buildFails: true, isAccepted: true })
    const run = await loop.run('greet() returns hi but should return hello — reproduce and fix')
    expect(run.stage).toBe('awaiting')
    const token = loop.approvalToken()!
    fs.writeFileSync(path.join(root, 'src/main/services/notes.ts'), 'export const n = 1 // wip\n')   // unrelated, untouched by the change
    await expect(loop.install(undefined, token)).rejects.toThrow(/did not build/)
    const rolled = loop.state().current!
    expect(rolled.stage).toBe('rolled-back')
    expect(rolled.restoreVerified).toBe(true)
    expect(fs.readFileSync(path.join(root, 'src/main/services/greet.ts'), 'utf8')).toBe(BUG)                    // reverted
    expect(fs.existsSync(path.join(root, 'src/main/services/__tests__/greet-reg.test.ts'))).toBe(false)         // created file removed
    expect(fs.readFileSync(path.join(root, 'src/main/services/notes.ts'), 'utf8')).toMatch(/wip/)               // unrelated edit kept
  }, 120_000)
})
