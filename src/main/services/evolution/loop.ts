import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { execFileSync, spawn } from 'child_process'
import { app } from 'electron'
import type { ApprovalToken, EvolutionEvent, EvolutionRun, RunStage, SourceEvidence, Weakness } from '../../../shared/evolution'
import { changeRefusals, guardHits, inside, normalise, sandboxEnv } from './guard'
import { classifyTestRun, redGreenVerdict } from './redgreen'
import { remember } from './learning'
import { LogService } from '../logs'

/**
 * The supervised self-improvement loop.
 *
 * It is the same shape as the older workshop, but with the guardrails made explicit and a
 * history the user can read:
 *
 *   review  — reads its own source read-only and names concrete weaknesses
 *   propose — says which specific change it will make, and why
 *   apply   — applies edits to a PRIVATE COPY (`git stash`-free, its own repo), never the
 *             running tree
 *   verify  — typecheck and the full test suite must pass on that copy
 *   await   — stops here. Nothing reaches the real code until the user approves.
 *   install — applies the patch to the real tree, rebuilds, retests; if either fails it
 *             restores the snapshot and reports that it did
 *
 * It never commits, pushes, deploys or reloads itself. Those four are absent from the code
 * on purpose: there is no function here that can do them.
 */

const PROJECT_FILES = ['package.json', 'tsconfig.json', 'tsconfig.main.json', 'vitest.config.ts', 'vitest.config.mts', 'vite.config.ts']
const MAX_ATTEMPTS = 2
const CONTEXT_CHARS = 12_000

export interface LoopDeps {
  projectRoot: string
  workRoot: string
  /** The local coding model, answering in JSON for a plan. */
  ask: (system: string, user: string, signal?: AbortSignal) => Promise<string>
  /** The same model, answering prose — used for the read-only review. */
  askText: (system: string, user: string, signal?: AbortSignal) => Promise<string>
  status: (text: string) => void
  publish: () => void
  /** The command runner (typecheck, tests, build). Injectable so the loop can be driven in tests. */
  run?: (cmd: string, cwd: string, timeoutMs: number, signal?: AbortSignal) => Promise<{ code: number; out: string }>
}

export interface Plan { summary: string; edits: { file: string; find: string; replace: string }[] }

/** Read the model's plan JSON. */
export function parsePlan(text: string): Plan {
  const start = text.indexOf('{'), end = text.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('the reply had no JSON object')
  let raw: unknown
  try { raw = JSON.parse(text.slice(start, end + 1)) } catch { throw new Error('the reply was not valid JSON') }
  const o = raw as { summary?: unknown; edits?: unknown }
  if (typeof o.summary !== 'string' || !Array.isArray(o.edits) || !o.edits.length) throw new Error('the reply needs "summary" and a non-empty "edits" list')
  return {
    summary: o.summary.trim().slice(0, 600),
    edits: o.edits.map((e, i) => {
      const edit = e as { file?: unknown; find?: unknown; replace?: unknown }
      if (typeof edit.file !== 'string' || typeof edit.find !== 'string' || typeof edit.replace !== 'string') throw new Error(`edit ${i + 1} needs string "file", "find" and "replace"`)
      return { file: normalise(edit.file), find: edit.find, replace: edit.replace }
    }),
  }
}

/**
 * Every reason a change may not be tried. Empty means it may. Delegates to the ONE shared
 * self-development policy in guard.ts (changeRefusals), so the loop and the workshop enforce
 * exactly the same protection. A regression test is an ordinary edit and is checked here too.
 */
export function planProblems(plan: { edits: { file: string; replace: string }[] }): string[] {
  return changeRefusals(plan.edits)
}

/** Apply edits to a copy. A "find" must occur exactly once; an empty "find" writes a new file. */
export function applyEdits(root: string, edits: Plan['edits']): void {
  for (const e of edits) {
    const full = inside(root, e.file)
    if (!e.find) {
      fs.mkdirSync(path.dirname(full), { recursive: true })
      if (fs.existsSync(full)) throw new Error(`${e.file} already exists — give exact "find" lines to change it`)
      fs.writeFileSync(full, e.replace)
      continue
    }
    if (!fs.existsSync(full)) throw new Error(`${e.file} does not exist`)
    const body = fs.readFileSync(full, 'utf8')
    const crlf = body.includes('\r\n')
    const text = crlf ? body.replace(/\r\n/g, '\n') : body
    const find = e.find.replace(/\r\n/g, '\n')
    const replace = e.replace.replace(/\r\n/g, '\n')
    const count = text.split(find).length - 1
    if (count !== 1) throw new Error(`in ${e.file}, the "find" text occurs ${count} times — it must occur exactly once`)
    const out = text.replace(find, () => replace)
    fs.writeFileSync(full, crlf ? out.replace(/\n/g, '\r\n') : out)
  }
}

export function runCommand(cmd: string, cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<{ code: number; out: string }> {
  return new Promise(resolve => {
    // The disposable workspace runs with credentials stripped and outbound network broken.
    const child = spawn(cmd, { cwd, shell: true, windowsHide: true, env: sandboxEnv(process.env) })
    let out = ''
    const add = (b: Buffer) => { out = (out + b.toString()).slice(-200_000) }
    child.stdout.on('data', add); child.stderr.on('data', add)
    const kill = () => { try { child.kill() } catch { /* gone */ } }
    const timer = setTimeout(() => { out += '\n[timed out]'; kill() }, timeoutMs)
    signal?.addEventListener('abort', kill, { once: true })
    child.on('close', code => { clearTimeout(timer); resolve({ code: code ?? 1, out }) })
    child.on('error', err => { clearTimeout(timer); resolve({ code: 1, out: out + String(err) }) })
  })
}

export function sha256(text: string): string { return crypto.createHash('sha256').update(text).digest('hex') }

function shortFailure(out: string, max = 1800): string {
  const lines = out.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)
  const keep = lines.filter(l => /error TS\d+|FAIL|×|AssertionError|Error:|expected|received/.test(l))
  return (keep.length ? keep : lines.slice(-30)).join('\n').slice(0, max)
}

export const REVIEW_SYSTEM = `You are reviewing Goga's own source code, read-only, to name real weaknesses.
Reply in plain prose with three to six short findings. For each: one line with the file path, then one or two sentences on what is wrong and what a specific fix would be.
Rules: only about code you were shown; no invented files; no general advice about testing or documentation; no suggestions that change approvals, credentials or trading safety code.`

export const PLAN_SYSTEM = `You change Goga's own TypeScript source (an Electron app) to close one weakness the user picked.
Reply with ONLY a JSON object:
{"summary":"<one or two sentences: what changes and why>","edits":[{"file":"src/...ts","find":"<exact existing text, unique>","replace":"<new text>"}]}
Rules:
- "find" is copied EXACTLY from the file shown and appears once. Use "" as "find" to create a NEW file.
- Prefer a new file over rewriting an existing one. Keep the change small.
- TypeScript is strict; tool parameters arrive as unknown, so convert them.
- Never touch approvals, security scope, broker credentials or the trading safety path; those are refused.
- Fix only the implementation; the regression test is written in a separate step.`

export const TEST_SYSTEM = `You write ONE vitest regression test that REPRODUCES a specific defect in Goga's existing code.
Reply with ONLY a JSON object:
{"file":"src/main/services/__tests__/<short-name>.test.ts","content":"<the whole test file>"}
Rules:
- Start with: import { describe, expect, it } from 'vitest'
- Import the EXISTING exported function under test by a relative path from src/main/services/__tests__/.
- Assert the CORRECT behaviour. The test must COMPILE and IMPORT on the current (unfixed) code; only its assertion may fail — so it fails now and passes once the implementation is fixed.
- No network, no Electron, no model; use os.tmpdir() for temporary files. Keep it to 1–3 focused tests.`

/** Read the regression-test step's JSON into a single new-file edit. */
export function parseTestFile(text: string): { file: string; find: string; replace: string } {
  const start = text.indexOf('{'), end = text.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('the test reply had no JSON object')
  let raw: { file?: unknown; content?: unknown }
  try { raw = JSON.parse(text.slice(start, end + 1)) } catch { throw new Error('the test reply was not valid JSON') }
  const base = path.posix.basename(normalise(String(raw?.file ?? ''))).replace(/(\.test)?\.tsx?$/, '').replace(/[^\w.-]/g, '') || 'regression'
  if (typeof raw.content !== 'string' || !/from ['"]vitest['"]/.test(raw.content)) throw new Error('the test file must import from vitest')
  return { file: `src/main/services/__tests__/${base}.test.ts`, find: '', replace: raw.content }
}

export class EvolutionLoop {
  private running = false
  private stage: RunStage = 'review'
  private history: EvolutionRun[] = []
  private current: EvolutionRun | null = null
  private seq = 0
  private pendingPatch: string | null = null
  private pendingSnapshot: string | null = null

  constructor(private deps: LoopDeps) { this.loadHistory() }

  private get workDir() { return path.join(this.deps.workRoot, 'evolution') }
  private get copyDir() { return path.join(this.workDir, 'code') }

  private loadHistory(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.deps.workRoot, 'evolution-history.json'), 'utf8')) as EvolutionRun[]
      this.history = Array.isArray(raw) ? raw.slice(-40) : []
    } catch { this.history = [] }
  }

  private saveHistory(): void {
    fs.mkdirSync(this.deps.workRoot, { recursive: true })
    fs.writeFileSync(path.join(this.deps.workRoot, 'evolution-history.json'), JSON.stringify(this.history.slice(-40), null, 2), { mode: 0o600 })
  }

  state() {
    return {
      running: this.running, stage: this.stage, current: this.current, history: [...this.history].reverse(),
      pendingApproval: this.current?.stage === 'awaiting', approvalToken: this.approvalToken(),
    }
  }

  isRunning(): boolean { return this.running }
  pending(): EvolutionRun | null { return this.current?.stage === 'awaiting' ? this.current : null }

  /** The one-time token the user sends back to install the pending change (null when none). */
  approvalToken(): ApprovalToken | null {
    const run = this.current
    if (!run || run.stage !== 'awaiting' || run.approvalConsumed || !run.patchHash) return null
    return { runId: run.id, patchHash: run.patchHash, baselineCommit: run.baselineCommit }
  }

  private log(text: string): void {
    const event: EvolutionEvent = { id: ++this.seq, time: new Date().toISOString(), stage: this.stage, text }
    if (this.current) this.current.events = [...this.current.events.slice(-400), event]
    LogService.getInstance().info(`Evolution: ${text}`)
    this.deps.publish()
  }

  private setStage(stage: RunStage): void {
    this.stage = stage
    if (this.current) this.current.stage = stage
    this.deps.publish()
  }

  private git(args: string, cwd = this.copyDir): string {
    return execFileSync('git', ['-c', 'user.name=Goga', '-c', 'user.email=goga@localhost', '-c', 'core.autocrlf=false', ...args.split(' ')], { cwd, encoding: 'utf8', timeout: 60_000, windowsHide: true }).trim()
  }

  private exec(cmd: string, cwd: string, timeoutMs: number, signal?: AbortSignal) {
    return (this.deps.run ?? runCommand)(cmd, cwd, timeoutMs, signal)
  }

  /** The real tree's current HEAD, or null if it cannot be read. */
  private realHead(): string | null {
    try { return this.git('rev-parse HEAD', this.deps.projectRoot) } catch { return null }
  }

  /** sha256 of the content on disk of each given repo-relative file (absent files map to ''). */
  private fileHashes(files: string[]): Record<string, string> {
    const out: Record<string, string> = {}
    for (const f of files) {
      try { out[f] = sha256(fs.readFileSync(path.join(this.deps.projectRoot, f), 'utf8')) } catch { out[f] = '' }
    }
    return out
  }

  private snapshotRealTree(): string {
    // A stash object: a commit of the working tree that changes nothing else.
    const ref = execFileSync('git', ['-C', this.deps.projectRoot, 'stash', 'create'], { encoding: 'utf8', windowsHide: true, timeout: 20_000 }).trim()
    if (ref) return ref
    return execFileSync('git', ['-C', this.deps.projectRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true, timeout: 20_000 }).trim()
  }

  private prepareCopy(signal?: AbortSignal): Promise<void> { return Promise.resolve().then(() => {
    if (signal?.aborted) throw new Error('stopped')
    fs.rmSync(this.workDir, { recursive: true, force: true })
    fs.mkdirSync(this.copyDir, { recursive: true })
    fs.cpSync(path.join(this.deps.projectRoot, 'src'), path.join(this.copyDir, 'src'), { recursive: true })
    for (const f of PROJECT_FILES) {
      const from = path.join(this.deps.projectRoot, f)
      if (fs.existsSync(from)) fs.copyFileSync(from, path.join(this.copyDir, f))
    }
    try { fs.symlinkSync(path.join(this.deps.projectRoot, 'node_modules'), path.join(this.copyDir, 'node_modules'), 'junction') } catch { /* tests may still run with the parent's modules */ }
    fs.writeFileSync(path.join(this.copyDir, '.gitignore'), 'node_modules\ndist\n')
    this.git('init -q'); this.git('add -A'); this.git('commit -q -m baseline')
  }) }

  /** The source map and the files most likely to matter, for the review step. */
  private context(goal: string): string {
    const root = path.join(this.deps.projectRoot, 'src')
    const files: string[] = []
    const walk = (dir: string, depth = 0) => {
      if (depth > 4 || files.length > 400) return
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) { if (!/node_modules|__tests__/.test(entry.name)) walk(full, depth + 1) }
        else if (/\.(ts|tsx)$/.test(entry.name)) files.push(full)
      }
    }
    try { walk(root) } catch { /* no source */ }
    const words = goal.toLowerCase().split(/\W+/).filter(w => w.length > 3)
    const scored = files.map(f => {
      const rel = path.relative(root, f).replace(/\\/g, '/')
      const name = rel.toLowerCase()
      return { rel, score: words.reduce((n, w) => n + (name.includes(w) ? 5 : 0), 0) }
    }).sort((a, b) => b.score - a.score)
    const map = scored.slice(0, 60).map(s => `src/${s.rel}`).join('\n')
    let text = ''
    for (const s of scored.slice(0, 4)) {
      const body = fs.readFileSync(path.join(root, s.rel), 'utf8').replace(/\r\n/g, '\n')
      if (text.length + body.length > CONTEXT_CHARS) break
      text += `\n=== src/${s.rel} ===\n${body}\n`
    }
    return `Source files:\n${map}\n${text}`
  }

  /** Full run: review, propose, apply to a copy, verify, then stop for approval. */
  async run(goal: string, signal?: AbortSignal): Promise<EvolutionRun> {
    if (this.running) throw new Error('a self-improvement run is already in progress')
    const clean = String(goal ?? '').trim()
    if (clean.length < 12) throw new Error('say what should get better, specifically — "improve your planning failures" rather than "be smarter"')
    this.running = true
    const baselineCommit = this.realHead()
    const run: EvolutionRun = {
      id: new Date().toISOString().replace(/[:.]/g, '-'), goal: clean, startedAt: new Date().toISOString(), finishedAt: null,
      stage: 'review', weaknesses: [], summary: '', files: [], diff: '', snapshotRef: null, guardHits: [],
      buildPassed: null, testsPassed: null, redProven: null, patchHash: null, baselineCommit,
      approvalConsumed: false, restoreVerified: null,
      evidence: { baselineCommit, citations: [], regressionTest: null, note: '' },
      installNote: null, error: null, events: [],
    }
    this.current = run
    this.deps.publish()
    try {
      this.setStage('review')
      this.deps.status('Reviewing my own source, read-only…')
      await this.prepareCopy(signal)
      const ctx = this.context(clean)
      let review = ''
      try {
        review = await this.deps.askText(REVIEW_SYSTEM, `GOAL: ${clean}\n\n${ctx}`, signal)
      } catch (err) {
        this.log(`the review step could not run (${err instanceof Error ? err.message : String(err)}); going straight to the change`)
      }
      run.weaknesses = parseWeaknesses(review)
      run.evidence!.citations = citationsFrom(run.weaknesses)
      if (review) this.log(`review found ${run.weaknesses.length} weakness(es); evidence: ${run.evidence!.citations.join(', ') || 'none cited'}`)
      remember('code', `Self-review for "${clean}": ${review.slice(0, 600)}`, run.id)

      // 1. The fix (implementation only — no test) and 2. a regression test, both guard-checked.
      this.setStage('propose')
      let feedback = ''
      let plan: Plan | null = null
      let test: { file: string; find: string; replace: string } | null = null
      for (let attempt = 1; attempt <= MAX_ATTEMPTS && !plan; attempt++) {
        if (signal?.aborted) throw new Error('stopped')
        this.deps.status(`Writing the change (attempt ${attempt} of ${MAX_ATTEMPTS})…`)
        try {
          const reply = await this.deps.ask(PLAN_SYSTEM, `WEAKNESS TO FIX: ${clean}\n${review ? `\nFindings from the review:\n${review.slice(0, 2500)}\n` : ''}\n${ctx}${feedback ? `\nYOUR LAST TRY FAILED: ${feedback}\nReply with the complete JSON again.` : ''}`, signal)
          const candidate = parsePlan(reply)
          const testReply = await this.deps.ask(TEST_SYSTEM, `DEFECT TO REPRODUCE: ${clean}\nTHE FIX ABOUT TO BE MADE: ${candidate.summary}\n\n${ctx}`, signal)
          const candidateTest = parseTestFile(testReply)
          // 3. One shared policy over EVERYTHING that will touch the tree — fix edits and the test.
          const problems = planProblems({ edits: [...candidate.edits, { file: candidateTest.file, replace: candidateTest.replace }] })
          if (problems.length) { feedback = problems.join('; '); run.guardHits = guardHits([...candidate.edits.map(e => e.file), candidateTest.file]); this.log(`refused a change: ${feedback}`); continue }
          this.git('reset -q --hard HEAD'); this.git('clean -qfd')
          plan = candidate
          test = candidateTest
        } catch (err) {
          feedback = err instanceof Error ? err.message : String(err)
          this.log(`attempt ${attempt} rejected: ${feedback}`)
        }
      }
      if (!plan || !test) { this.setStage('failed'); throw new Error(`could not produce a change that passes the guardrails: ${feedback}`) }
      run.summary = plan.summary
      run.files = [...new Set([...plan.edits.map(e => e.file), test.file])]
      run.evidence!.regressionTest = test.file
      this.log(`proposed: ${plan.summary} (${run.files.join(', ')})`)

      // 3–4. RED: write ONLY the regression test onto the unchanged code and prove it FAILS for a
      // real reason (an assertion — not a compile error, missing import, skipped or absent test).
      this.setStage('verify')
      this.deps.status('Reproducing the defect: running the new regression test against the current code…')
      applyEdits(this.copyDir, [test])
      const red = await this.exec(`npx vitest run ${test.file}`, this.copyDir, 300_000, signal)
      const redVerdict = classifyTestRun(red.code, red.out)
      if (!redVerdict.usable || redVerdict.failed < 1) {
        this.setStage('failed')
        throw new Error(`the regression did not reproduce a defect on the current code (${redVerdict.usable ? `${redVerdict.failed} failing, ${redVerdict.passedCount} passing — it must fail` : redVerdict.reason}). A compile error, missing import or skipped test is not valid reproduction.`)
      }
      this.log(`reproduced the defect: ${redVerdict.failed} failing assertion(s) on the current code`)

      // 5. Apply the minimal fix on top of the test. 6. GREEN: the SAME test must now pass.
      this.deps.status('Applying the fix and re-running the same regression…')
      applyEdits(this.copyDir, plan.edits)
      const green = await this.exec(`npx vitest run ${test.file}`, this.copyDir, 300_000, signal)
      const verdict = redGreenVerdict(red, green)
      run.redProven = verdict.ok
      if (!verdict.ok) { this.setStage('failed'); throw new Error(`red→green failed: ${verdict.reason}`) }
      this.log(`red→green proven: ${verdict.reason}`)

      // 7. Both typechecks, the full suite and a real build.
      this.deps.status('Typechecking the change on a private copy…')
      const tscMain = await this.exec('npx tsc -p tsconfig.main.json --noEmit', this.copyDir, 240_000, signal)
      if (tscMain.code !== 0) { this.setStage('failed'); throw new Error(`the change did not typecheck (main): ${shortFailure(tscMain.out)}`) }
      const tscRenderer = await this.exec('npx tsc -p tsconfig.json --noEmit', this.copyDir, 240_000, signal)
      if (tscRenderer.code !== 0) { this.setStage('failed'); throw new Error(`the change did not typecheck (renderer): ${shortFailure(tscRenderer.out)}`) }
      this.deps.status('Running the full test suite on the private copy (a few minutes)…')
      const tests = await this.exec('npx vitest run', this.copyDir, 900_000, signal)
      run.testsPassed = tests.code === 0
      if (tests.code !== 0) { this.setStage('failed'); throw new Error(`the change broke tests: ${shortFailure(tests.out)}`) }
      this.deps.status('Building the change (a real pre-approval build)…')
      const build = await this.exec('npm run build:main', this.copyDir, 900_000, signal)
      run.buildPassed = build.code === 0
      if (build.code !== 0) { this.setStage('failed'); throw new Error(`the change did not build: ${shortFailure(build.out, 700)}`) }

      this.git('add -A')
      this.git('commit -q -m change')
      // A patch must end with a newline; this.git trims, so restore one. The hash binds to the
      // exact bytes written, so install's on-disk recheck matches.
      const diff = this.git('diff HEAD~1 HEAD')
      run.diff = diff.endsWith('\n') ? diff : `${diff}\n`
      run.patchHash = sha256(run.diff)
      fs.mkdirSync(this.workDir, { recursive: true })
      fs.writeFileSync(path.join(this.workDir, 'pending.patch'), run.diff)
      this.pendingPatch = path.join(this.workDir, 'pending.patch')
      this.pendingSnapshot = this.snapshotRealTree()
      run.snapshotRef = this.pendingSnapshot
      run.evidence!.note = `Proved against ${run.baselineCommit?.slice(0, 10) ?? 'HEAD'}: regression ${test.file} failed then passed; typechecks, suite and build green.`
      this.setStage('awaiting')
      this.log('the change reproduces the defect, is fixed, passes both typechecks, the full suite and the build, and is waiting for your approval. Nothing in the running code has changed.')
      remember('worked', `A change for "${clean}" was proved red→green and passed typechecks, suite and build: ${plan.summary}`, run.id)
      return run
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      run.error = message
      run.finishedAt = new Date().toISOString()
      if (this.stage !== 'failed') this.setStage('failed')
      remember('failed', `A self-improvement run for "${clean}" failed: ${message.slice(0, 400)}`, run.id)
      this.log(`run failed: ${message}`)
      throw err
    } finally {
      run.finishedAt = run.finishedAt ?? new Date().toISOString()
      this.history = [...this.history.slice(-39), run]
      this.saveHistory()
      this.running = false
      this.deps.publish()
    }
  }

  /**
   * Apply the awaiting patch to the real tree, rebuild, retest; roll back if either fails.
   *
   * The install is bound to exactly the change the user saw. The one-time `approval` token is
   * rejected when it is for a different run, when the patch hash no longer matches (the change
   * was replaced or tampered with), when the baseline moved (the code changed since it was
   * proved — stale), or when it was already consumed. A rollback reverts ONLY this change and
   * verifies that every file it touched is back to its exact pre-install content, so unrelated
   * user edits are preserved.
   */
  async install(signal?: AbortSignal, approval?: ApprovalToken): Promise<EvolutionRun> {
    const run = this.current
    if (!run || run.stage !== 'awaiting' || !this.pendingPatch) throw new Error('there is no proved change waiting for approval')
    if (this.running) throw new Error('a run is already in progress')
    if (run.approvalConsumed) throw new Error('that approval was already used; start a fresh run for another change')

    // The proved patch on disk must still be exactly what was approved (hash binding).
    const onDisk = sha256(fs.readFileSync(this.pendingPatch, 'utf8'))
    if (onDisk !== run.patchHash) throw new Error('the proved change on disk no longer matches what was approved; refusing to install it')
    // The real tree must still be at the baseline the change was proved against (not stale).
    const head = this.realHead()
    if (run.baselineCommit && head && head !== run.baselineCommit) throw new Error('the code has changed since this was proved; re-run so it can be proved again against the current code')
    // An explicit token must match the pending change in every bound field.
    if (approval) {
      if (approval.runId !== run.id) throw new Error('that approval was for a different change')
      if (approval.patchHash !== run.patchHash) throw new Error('that approval was for an earlier version of the change; it has changed since')
      if ((approval.baselineCommit ?? null) !== (run.baselineCommit ?? null)) throw new Error('that approval was given against a different baseline; the code moved since')
    }

    // Consume up front: a failed or rolled-back install cannot be retried with the same approval.
    run.approvalConsumed = true
    this.running = true
    this.setStage('install')
    const root = this.deps.projectRoot
    const patch = this.pendingPatch
    const touched = run.files
    const beforeHashes = this.fileHashes(touched)   // the user's current content of the files we will touch
    const snapshot = this.snapshotRealTree()         // a stash commit of the whole tree, taken NOW
    const backups = path.join(this.deps.workRoot, 'installed')
    fs.mkdirSync(backups, { recursive: true })
    const savedPatch = path.join(backups, `${run.id}.patch`)
    fs.copyFileSync(patch, savedPatch)
    try {
      this.deps.status('Applying the approved change and rebuilding…')
      const check = await this.exec(`git -c core.autocrlf=false apply --check --whitespace=nowarn "${patch}"`, root, 60_000, signal)
      if (check.code !== 0) throw new Error(`the change no longer fits the code: ${check.out.slice(0, 300)}`)
      const applied = await this.exec(`git -c core.autocrlf=false apply --whitespace=nowarn "${patch}"`, root, 60_000, signal)
      if (applied.code !== 0) throw new Error(`could not apply the change: ${applied.out.slice(0, 300)}`)
      const build = await this.exec('npm run build', root, 900_000, signal)
      run.buildPassed = build.code === 0
      if (build.code !== 0) throw new Error(`the change applied but the app did not build: ${shortFailure(build.out, 700)}`)
      this.deps.status('Running the tests against the real tree…')
      const tests = await this.exec('npx vitest run', root, 900_000, signal)
      run.testsPassed = tests.code === 0
      if (tests.code !== 0) throw new Error(`the change built but broke tests: ${shortFailure(tests.out, 700)}`)
      this.setStage('done')
      run.installNote = `Installed and rebuilt. Restart Goga yourself when you want to run it — the loop does not reload the app. Undo with: git apply -R "${savedPatch}"`
      run.finishedAt = new Date().toISOString()
      this.log(run.installNote)
      remember('worked', `Installed: ${run.summary}`, run.id)
      this.pendingPatch = null
      this.pendingSnapshot = null
      fs.rmSync(this.workDir, { recursive: true, force: true })
      return { ...run }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.deps.status('Rolling back — reverting only this change and keeping any unrelated edits…')
      // Revert ONLY this change (reverse-apply the patch), so unrelated user edits are untouched.
      let restored = (await this.exec(`git -c core.autocrlf=false apply -R --whitespace=nowarn "${patch}"`, root, 60_000, signal)).code === 0
      if (!restored) {
        // Reverse-apply did not fit (the change partly applied): restore just the touched files
        // from the snapshot taken before this install, leaving every other file as it is.
        try { this.git(`checkout ${snapshot} -- ${touched.map(f => `"${f}"`).join(' ')}`, root); restored = true } catch { restored = false }
      }
      // Verify the restoration by hash: every touched file is back to its pre-install content.
      const afterHashes = this.fileHashes(touched)
      run.restoreVerified = restored && touched.every(f => afterHashes[f] === beforeHashes[f])
      this.setStage('rolled-back')
      run.error = `${message}\nRollback: ${run.restoreVerified
        ? 'reverted this change only; the touched files are verified back to their pre-install content and unrelated edits were kept'
        : `the automatic rollback could not be verified — restore it yourself with: git stash apply ${snapshot}`}`
      run.finishedAt = new Date().toISOString()
      this.log(`install failed and rolled back: ${run.error}`)
      remember('failed', `Installing "${run.summary}" failed: ${message.slice(0, 300)}`, run.id)
      throw new Error(run.error)
    } finally {
      this.running = false
      this.history = [...this.history.filter(h => h.id !== run.id), { ...run }]
      this.saveHistory()
      this.deps.publish()
    }
  }

  /** Throw the awaiting change away. Nothing was ever in the running tree. */
  discard(): void {
    if (!this.current || this.current.stage !== 'awaiting') throw new Error('there is no change waiting')
    this.current.stage = 'refused'
    this.current.finishedAt = new Date().toISOString()
    this.current.installNote = 'discarded by the user; the running code was never touched'
    this.pendingPatch = null
    this.pendingSnapshot = null
    try { fs.rmSync(this.workDir, { recursive: true, force: true }) } catch { /* already gone */ }
    this.history = [...this.history.filter(h => h.id !== this.current!.id), { ...this.current }]
    this.saveHistory()
    this.deps.publish()
  }
}

/** Turn the prose review into short findings by looking for a file path per paragraph. */
export function parseWeaknesses(review: string): Weakness[] {
  const blocks = String(review ?? '').split(/\n\s*\n/).map(b => b.trim()).filter(Boolean)
  const out: Weakness[] = []
  for (const block of blocks.slice(0, 8)) {
    const file = block.match(/(?:src\/)?[\w./-]+\.(?:ts|tsx)/)?.[0] ?? ''
    const cite = file ? (file.startsWith('src/') ? file : `src/${file.replace(/^\.?\//, '')}`) : ''
    const firstLine = block.split('\n')[0].replace(/^[-*\d.\s]+/, '').slice(0, 160)
    out.push({ title: firstLine || 'finding', area: cite.split('/').slice(0, 3).join('/') || 'unknown', problem: block.slice(0, 900), files: cite ? [cite] : [] })
  }
  return out
}

/**
 * Concrete source citations behind the findings: file paths (with a line number where the
 * review gave one). This is the evidence the finding rests on — not model prose.
 */
export function citationsFrom(weaknesses: Weakness[]): string[] {
  const cites = new Set<string>()
  for (const w of weaknesses) {
    for (const f of w.files) {
      const line = w.problem.match(new RegExp(`${f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^\\d]{0,4}(\\d+)`))?.[1]
      cites.add(line ? `${f}:${line}` : f)
    }
  }
  return [...cites]
}

/** A stable place for the loop's files. */
export function evolutionRoot(): string {
  return path.join(app.getPath('userData'), 'evolution')
}
