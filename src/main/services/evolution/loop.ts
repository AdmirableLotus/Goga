import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { execFileSync, spawn } from 'child_process'
import { app } from 'electron'
import type { ApprovalToken, EvolutionEvent, EvolutionRun, RegressionReport, RunStage, SelfReview, SelfReviewFinding, Weakness } from '../../../shared/evolution'
import type { Containment, PendingBinding, Runner } from './guard'
import { changeRefusals, changedPathRefusals, contentProblems, guardHits, inside, installRefusal, matchKey, normalise, resolveContainment, sandboxEnv, verifyIsolation } from './guard'
import { buildRegressionReport, classifyTestRun, redGreenVerdict } from './redgreen'
import { remember } from './learning'
import { LogService } from '../logs'

/**
 * The supervised self-improvement loop.
 *
 *   review      — reads its own source read-only and names concrete weaknesses (with citations)
 *   propose     — says which specific change it will make, plus a regression test; both guard-checked
 *   verify      — ONLY under real containment: baseline-green → red (reproduce) → fix → green →
 *                 typechecks → full suite → real build. Without containment the loop refuses to
 *                 execute model code and stops proposal-only (a reviewable diff, nothing proved).
 *   self-review — a post-diff review of the ACTUAL change: security, correctness, reliability,
 *                 regression risk, and citations validated against the files actually inspected
 *   await       — stops here. Nothing reaches the real code until the owner approves with a
 *                 one-time token bound to the exact proved change.
 *   install     — applies the patch to the real tree, rebuilds, retests; if either fails it
 *                 reverts ONLY this change (unrelated edits kept) and verifies the restore by hash
 *
 * It never commits, pushes, deploys or reloads itself. Those are absent from the code on purpose.
 */

const PROJECT_FILES = ['package.json', 'tsconfig.json', 'tsconfig.main.json', 'vitest.config.ts', 'vitest.config.mts', 'vite.config.ts']
const MAX_ATTEMPTS = 2
/** How many times the regression test may be regenerated when it comes back incomplete/truncated. */
const TEST_REGEN_ATTEMPTS = 3
const CONTEXT_CHARS = 12_000

export interface LoopDeps {
  projectRoot: string
  workRoot: string
  /** The local coding model, answering in JSON for a plan. */
  ask: (system: string, user: string, signal?: AbortSignal) => Promise<string>
  /** The same model, answering prose — used for the read-only review and the advisory self-review. */
  askText: (system: string, user: string, signal?: AbortSignal) => Promise<string>
  status: (text: string) => void
  publish: () => void
  /** Host commands (git, patch apply) — no model code runs here. Injectable for tests. */
  hostRun?: Runner
  /**
   * Real, OS-enforced isolation for executing model-generated code (tests, typecheck, suite,
   * build) on the private copy. Must be `enforced`. When neither this nor the
   * GOGA_SELFDEV_SANDBOX_CMD wrapper is present, the loop never executes model code and stays
   * proposal-only.
   */
  containment?: Containment | null
  /**
   * Whether a genuine local-model self-development demonstration — run in a disposable,
   * credential-free sandbox — has been independently ACCEPTED. Until it returns true, the loop
   * stays proposal-only even for a fully verified change: it never produces an installable change.
   * Defaults to `selfDevelopmentAccepted(workRoot)` (env GOGA_SELFDEV_ACCEPTED=1 or an owner-written
   * marker file); injectable for tests.
   */
  isAccepted?: () => boolean
}

/**
 * Has the owner independently accepted a genuine local-model self-development demonstration (run
 * in a disposable, credential-free sandbox)? True only on an explicit, durable owner signal:
 * GOGA_SELFDEV_ACCEPTED=1, or a marker file `<workRoot>/self-development-accepted` the owner wrote.
 * Absent either, false — the capability stays proposal-only, by default, fail-closed.
 */
export function selfDevelopmentAccepted(workRoot: string): boolean {
  if ((process.env.GOGA_SELFDEV_ACCEPTED ?? '').trim() === '1') return true
  try { return fs.existsSync(path.join(workRoot, 'self-development-accepted')) } catch { return false }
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
    const full = inside(root, e.file)   // resolves symlinks; refuses a protected or out-of-root target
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

/**
 * CP-028 P1: run a program as an EXECUTABLE + ARGUMENT ARRAY, with NO host shell (`shell: false`),
 * credentials stripped and network broken. Nothing is concatenated into a command string, so no
 * argument — a path, an operand, or any model-influenced value — can be reinterpreted as a shell
 * token. Used for host operations (git, patch apply) and, via the structured containment, for the
 * sandboxed model-code runner. On timeout or abort the child is killed.
 */
export function runArgv(file: string, args: string[], cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<{ code: number; out: string }> {
  return new Promise(resolve => {
    const child = spawn(file, args, { cwd, shell: false, windowsHide: true, env: sandboxEnv(process.env) })
    let out = ''
    const add = (b: Buffer) => { out = (out + b.toString()).slice(-200_000) }
    child.stdout?.on('data', add); child.stderr?.on('data', add)
    const kill = () => { try { child.kill() } catch { /* gone */ } }
    const timer = setTimeout(() => { out += '\n[timed out]'; kill() }, timeoutMs)
    signal?.addEventListener('abort', kill, { once: true })
    child.on('close', code => { clearTimeout(timer); resolve({ code: code ?? 1, out }) })
    child.on('error', err => { clearTimeout(timer); resolve({ code: 1, out: out + String(err) }) })
  })
}

export function sha256(text: string): string { return crypto.createHash('sha256').update(text).digest('hex') }

/** The files a unified diff touches (added, removed or renamed), repo-relative. */
export function filesInPatch(diff: string): string[] {
  const set = new Set<string>()
  const add = (p: string) => { if (p && p !== '/dev/null') set.add(p.replace(/^"(.*)"$/, '$1').trim()) }
  for (const m of String(diff ?? '').matchAll(/^\+\+\+ b\/(.+)$/gm)) add(m[1])
  for (const m of String(diff ?? '').matchAll(/^--- a\/(.+)$/gm)) add(m[1])
  for (const m of String(diff ?? '').matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) { add(m[1]); add(m[2]) }
  return [...set]
}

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
- No network, no Electron, no model; use os.tmpdir() for temporary files. Keep it to 1–3 focused tests. Never use it.skip or it.todo.`

export const SELF_REVIEW_SYSTEM = `You are reviewing a diff that Goga wrote to its own source, before the owner is asked to approve it.
Reply in plain prose, four short paragraphs headed Security, Correctness, Reliability, Regressions.
Name any concrete risk you see in the diff. This is advice for the owner — be specific and honest; do not approve or vouch for the change.`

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

/**
 * Scan a source string for unbalanced brackets or an unterminated string/comment, ignoring
 * characters inside '…' "…" `…` strings and // or /* *\/ comments. A model whose reply was cut off
 * at the token limit leaves these unbalanced, so this is how a truncated file is spotted without
 * executing anything.
 */
function bracketBalance(text: string): { curly: number; paren: number; square: number; inString: false | string; inComment: false | 'line' | 'block' } {
  let curly = 0, paren = 0, square = 0
  let inString: false | string = false
  let inComment: false | 'line' | 'block' = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i], next = text[i + 1]
    if (inComment === 'line') { if (c === '\n') inComment = false; continue }
    if (inComment === 'block') { if (c === '*' && next === '/') { inComment = false; i++ } continue }
    if (inString) {
      if (c === '\\') { i++; continue }            // skip the escaped character
      if (c === inString) inString = false
      continue
    }
    if (c === '/' && next === '/') { inComment = 'line'; i++; continue }
    if (c === '/' && next === '*') { inComment = 'block'; i++; continue }
    if (c === '"' || c === "'" || c === '`') { inString = c; continue }
    if (c === '{') curly++; else if (c === '}') curly--
    else if (c === '(') paren++; else if (c === ')') paren--
    else if (c === '[') square++; else if (c === ']') square--
  }
  return { curly, paren, square, inString, inComment }
}

/**
 * A reason a generated test file is INCOMPLETE (truncated by the model's token limit), or null when
 * it looks whole. A pure check so it is unit-testable and runs before any execution: the model's
 * reply must contain a real test case and assertion, have balanced brackets, not end inside a
 * string or comment, and end on a complete statement. An incomplete file is rejected and the caller
 * regenerates it (bounded) rather than feeding a half-written test into the red→green proof.
 */
export function testCompletenessProblem(content: string): string | null {
  const text = String(content ?? '')
  if (!text.trim()) return 'the test file is empty'
  if (!/from ['"]vitest['"]/.test(text)) return 'the test file does not import from vitest'
  if (!/\b(?:it|test)\s*\(/.test(text)) return 'the test file contains no it()/test() case'
  if (!/\bexpect\s*\(/.test(text)) return 'the test file contains no expect() assertion'
  const bal = bracketBalance(text)
  if (bal.inString) return 'the test file ends inside an unterminated string — it was cut off (truncated output)'
  if (bal.inComment) return 'the test file ends inside an unterminated comment — it was cut off (truncated output)'
  if (bal.curly > 0) return `the test file has ${bal.curly} unclosed "{" — it was likely truncated`
  if (bal.curly < 0) return `the test file has ${-bal.curly} unexpected "}"`
  if (bal.paren > 0) return `the test file has ${bal.paren} unclosed "(" — it was likely truncated`
  if (bal.paren < 0) return `the test file has ${-bal.paren} unexpected ")"`
  if (bal.square !== 0) return 'the test file has unbalanced square brackets — it was likely truncated'
  const end = text.replace(/\s+$/, '').slice(-1)
  if (!/[})\];]/.test(end)) return 'the test file does not end on a complete statement — it was likely truncated'
  return null
}

/**
 * The post-diff self-review (D-048). Deterministic checks over the ACTUAL change decide whether
 * it may be offered for approval; the model's prose is recorded as advice only. A `block` finding
 * means the change is refused.
 */
export function selfReview(input: {
  diff: string
  /** The files the diff actually touches (from git, not the proposed edit list). */
  changedFiles: string[]
  citations: string[]
  /** Files the loop actually showed the model, so citations can be validated. */
  inspected: string[]
  redProven: boolean | null
  testsPassed: boolean | null
  buildPassed: boolean | null
  verified: boolean
  modelNotes?: string
}): SelfReview {
  const findings: SelfReviewFinding[] = []
  const block = (area: SelfReviewFinding['area'], text: string) => findings.push({ area, severity: 'block', text })
  const note = (area: SelfReviewFinding['area'], text: string) => findings.push({ area, severity: 'note', text })

  // Security: the real changed-file set must pass the shared boundary, and no blocked content may
  // have reached the tree through an indirectly edited file the proposed list did not name.
  for (const r of changedPathRefusals(input.changedFiles)) block('security', r)
  const added = input.diff.split(/\r?\n/).filter(l => l.startsWith('+') && !l.startsWith('+++')).map(l => l.slice(1)).join('\n')
  for (const r of contentProblems('(diff)', added)) block('security', r)

  // Citations validated against files actually inspected.
  const inspectedKeys = new Set(input.inspected.map(f => matchKey(f)).filter(Boolean) as string[])
  const verifiedCitations: string[] = []
  const unverifiedCitations: string[] = []
  for (const c of input.citations) {
    const key = matchKey(c.split(':')[0])
    if (key && inspectedKeys.has(key)) verifiedCitations.push(c); else unverifiedCitations.push(c)
  }
  if (unverifiedCitations.length) note('citations', `dropped citations to files that were not inspected: ${unverifiedCitations.join(', ')}`)

  // Correctness & regression rest on the proof — but only when the change was actually executed.
  if (input.verified) {
    if (input.redProven !== true) block('correctness', 'the change was not proven red→green')
    if (input.testsPassed !== true) block('regression', 'the full test suite did not pass on the private copy')
    if (input.buildPassed !== true) note('correctness', 'the pre-approval build was not recorded as passing')
  } else {
    note('correctness', 'execution was withheld (no OS-enforced containment): red→green and the suite are NOT proven; this is a proposal only')
  }

  // Reliability: advisory footgun scan over the added lines.
  if (/\bas any\b|@ts-ignore|@ts-nocheck|eslint-disable/.test(added)) note('reliability', 'the change adds a type escape or lint suppression; review it closely')
  if (/catch\s*(\([^)]*\))?\s*\{\s*\}/.test(added)) note('reliability', 'the change adds an empty catch that could swallow an error')

  return {
    findings,
    verifiedCitations,
    unverifiedCitations,
    blocked: findings.some(f => f.severity === 'block'),
    modelNotes: String(input.modelNotes ?? '').slice(0, 2000),
  }
}

export class EvolutionLoop {
  private running = false
  private stage: RunStage = 'review'
  private history: EvolutionRun[] = []
  private current: EvolutionRun | null = null
  private seq = 0
  private pendingPatch: string | null = null
  private pendingSnapshot: string | null = null
  private contained: Containment | null = null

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
    if (!run || run.stage !== 'awaiting' || run.approvalConsumed || !run.patchHash || run.verified !== true) return null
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

  /** A host command (git / patch apply) as an executable + argument array. No model code runs here. */
  private execHost(file: string, args: string[], cwd: string, timeoutMs: number, signal?: AbortSignal) {
    return (this.deps.hostRun ?? runArgv)(file, args, cwd, timeoutMs, signal)
  }

  /** Execute model-generated code — ONLY ever inside real containment, as an argument array. */
  private execCode(argv: string[], cwd: string, timeoutMs: number, signal?: AbortSignal) {
    if (!this.contained) return Promise.reject(new Error('refusing to execute model-generated code: no OS-enforced containment is configured'))
    return this.contained.run(argv, cwd, timeoutMs, signal)
  }

  /** The real tree's current HEAD, or null if it cannot be read. */
  private realHead(): string | null {
    try { return this.git('rev-parse HEAD', this.deps.projectRoot) } catch { return null }
  }

  /** Whether a genuine local-model self-development demonstration has been independently accepted. */
  private accepted(): boolean {
    return (this.deps.isAccepted ?? (() => selfDevelopmentAccepted(this.deps.workRoot)))()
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

  /** The source map and the files most likely to matter, plus the exact set shown to the model. */
  private context(goal: string): { text: string; inspected: string[] } {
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
    const shown = scored.slice(0, 60)
    const map = shown.map(s => `src/${s.rel}`).join('\n')
    let text = ''
    for (const s of scored.slice(0, 4)) {
      const body = fs.readFileSync(path.join(root, s.rel), 'utf8').replace(/\r\n/g, '\n')
      if (text.length + body.length > CONTEXT_CHARS) break
      text += `\n=== src/${s.rel} ===\n${body}\n`
    }
    return { text: `Source files:\n${map}\n${text}`, inspected: shown.map(s => `src/${s.rel}`) }
  }

  /** Full run: review, propose, (verify under containment OR stop proposal-only), self-review, await. */
  async run(goal: string, signal?: AbortSignal): Promise<EvolutionRun> {
    if (this.running) throw new Error('a self-improvement run is already in progress')
    const clean = String(goal ?? '').trim()
    if (clean.length < 12) throw new Error('say what should get better, specifically — "improve your planning failures" rather than "be smarter"')
    this.running = true
    this.contained = resolveContainment(this.deps.containment, (file, args, cwd, ms, sig) => this.execHost(file, args, cwd, ms, sig))
    const baselineCommit = this.realHead()
    const run: EvolutionRun = {
      id: new Date().toISOString().replace(/[:.]/g, '-'), goal: clean, startedAt: new Date().toISOString(), finishedAt: null,
      stage: 'review', weaknesses: [], summary: '', files: [], diff: '', snapshotRef: null, guardHits: [],
      buildPassed: null, testsPassed: null, redProven: null, patchHash: null, baselineCommit,
      approvalConsumed: false, restoreVerified: null, verified: null, containment: this.contained?.name ?? null,
      selfReview: null, regressionReport: null, evidence: { baselineCommit, citations: [], regressionTest: null, note: '' },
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
        review = await this.deps.askText(REVIEW_SYSTEM, `GOAL: ${clean}\n\n${ctx.text}`, signal)
      } catch (err) {
        this.log(`the review step could not run (${err instanceof Error ? err.message : String(err)}); going straight to the change`)
      }
      run.weaknesses = parseWeaknesses(review)
      if (review) this.log(`review found ${run.weaknesses.length} weakness(es)`)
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
          const reply = await this.deps.ask(PLAN_SYSTEM, `WEAKNESS TO FIX: ${clean}\n${review ? `\nFindings from the review:\n${review.slice(0, 2500)}\n` : ''}\n${ctx.text}${feedback ? `\nYOUR LAST TRY FAILED: ${feedback}\nReply with the complete JSON again.` : ''}`, signal)
          const candidate = parsePlan(reply)
          const candidateTest = await this.obtainCompleteTest(clean, candidate, ctx, signal)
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

      // CP-027 P1: before executing model code with an env-driven Docker runner, obtain ACTUAL
      // isolation evidence (network blocked, filesystem read-only, no credentials). Without that
      // evidence we drop to proposal-only — a configured command is never trusted on faith.
      if (this.contained?.requiresIsolationCheck) {
        this.deps.status('Verifying sandbox isolation (network, filesystem, credentials, resource limits) against the disposable workspace before executing…')
        // CP-028 P1: verify against the EXACT disposable workspace candidate validation will run in.
        const evidence = await verifyIsolation(this.contained, this.copyDir, signal)
        if (!evidence.ok) {
          this.log(`isolation NOT verified (${evidence.details.join('; ')}); staying proposal-only`)
          this.contained = null
          run.containment = null
        } else {
          this.log(`isolation verified: ${evidence.details.join('; ')}`)
        }
      }

      if (this.contained) {
        await this.proveUnderContainment(run, plan, test, signal)
      } else {
        // No OS-enforced isolation: refuse to execute model code. Produce a reviewable diff only.
        this.deps.status('No OS-enforced sandbox is configured — producing a diff WITHOUT executing it (proposal-only)…')
        applyEdits(this.copyDir, [test])
        applyEdits(this.copyDir, plan.edits)
        this.git('add -A'); this.git('commit -q -m proposal')
        const diff = this.git('diff HEAD~1 HEAD')
        run.diff = diff.endsWith('\n') ? diff : `${diff}\n`
        run.patchHash = sha256(run.diff)
        run.verified = false
        run.redProven = null
        // The actual changed-file set must still pass the boundary even for an unexecuted proposal.
        const actual = filesInPatch(run.diff)
        const actualRefusals = changedPathRefusals(actual)
        if (actualRefusals.length) { run.guardHits = guardHits(actual); this.setStage('refused'); throw new Error(`the actual change touches protected or disallowed files: ${actualRefusals.join('; ')}`) }
      }

      // Self-review the ACTUAL diff (security, correctness, reliability, regressions, citations).
      this.setStage('self-review')
      this.deps.status('Reviewing the diff for security, correctness, reliability and regressions…')
      let modelNotes = ''
      try { modelNotes = await this.deps.askText(SELF_REVIEW_SYSTEM, `GOAL: ${clean}\n\nDIFF:\n${run.diff.slice(0, 9000)}`, signal) } catch { /* advisory only */ }
      const actualChanged = filesInPatch(run.diff)
      const citations = citationsFrom(run.weaknesses)
      const review2 = selfReview({
        diff: run.diff, changedFiles: actualChanged, citations, inspected: ctx.inspected,
        redProven: run.redProven, testsPassed: run.testsPassed, buildPassed: run.buildPassed,
        verified: run.verified === true, modelNotes,
      })
      run.selfReview = review2
      run.evidence!.citations = review2.verifiedCitations
      if (review2.blocked) {
        this.setStage('refused')
        throw new Error(`self-review blocked the change: ${review2.findings.filter(f => f.severity === 'block').map(f => f.text).join('; ')}`)
      }

      // Produce / keep the pending patch. A change becomes INSTALLABLE only when ALL hold:
      //   - it was executed and proved under containment (verified), with a verified regression report;
      //   - its baseline commit is known (a missing baseline can never be confirmed at install);
      //   - AND a genuine local-model demonstration has been independently ACCEPTED. Until then the
      //     capability stays proposal-only even for a fully proved change — the strongest fail-closed
      //     stance the owner asked for.
      fs.mkdirSync(this.workDir, { recursive: true })
      const fullyProved = run.verified === true && run.regressionReport?.verified === true && !!run.baselineCommit
      const accepted = this.accepted()
      if (fullyProved && accepted) {
        fs.writeFileSync(path.join(this.workDir, 'pending.patch'), run.diff)
        this.pendingPatch = path.join(this.workDir, 'pending.patch')
        this.pendingSnapshot = this.snapshotRealTree()
        run.snapshotRef = this.pendingSnapshot
        run.evidence!.note = `Proved against ${run.baselineCommit?.slice(0, 10) ?? 'HEAD'} under ${run.containment}: regression ${test.file} failed then passed; typechecks, suite and build green; self-development demonstration accepted.`
        this.setStage('awaiting')
        this.log('the change reproduces the defect, is fixed, passes both typechecks, the full suite and the build, and is waiting for your approval. Nothing in the running code has changed.')
        remember('worked', `A change for "${clean}" was proved red→green under containment and passed typechecks, suite and build: ${plan.summary}`, run.id)
      } else {
        this.pendingPatch = null
        this.pendingSnapshot = null
        if (run.verified === true && fullyProved && !accepted) {
          run.installNote = 'Proposal only: the change was executed and proved under containment, but self-development is held proposal-only until a genuine local-model demonstration in a disposable, credential-free sandbox is independently accepted. It is NOT installable yet.'
          run.evidence!.note = `Proved against ${run.baselineCommit?.slice(0, 10) ?? 'HEAD'} under ${run.containment}, but held proposal-only pending independent acceptance.`
          this.log('the change was proved under containment, but the self-development capability is held proposal-only until an independent acceptance is recorded. It is not installable.')
        } else {
          run.installNote = 'Proposal only: no OS-enforced sandbox is configured, so the change was NOT executed, proved or made installable. Configure containment (GOGA_SELFDEV_SANDBOX_CMD or an enforced Containment) and re-run to verify.'
          run.evidence!.note = `Diff produced against ${run.baselineCommit?.slice(0, 10) ?? 'HEAD'} but NOT executed — no containment.`
          this.log('a reviewable diff was produced, but execution was withheld (no OS-enforced containment). The change cannot be installed until it is verified under a sandbox.')
        }
        this.setStage('proposal-only')
        remember('failed', `A change for "${clean}" stayed proposal-only (verified=${run.verified}, accepted=${accepted}).`, run.id)
      }
      return run
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      run.error = message
      run.finishedAt = new Date().toISOString()
      if (!['failed', 'refused', 'proposal-only'].includes(this.stage)) this.setStage('failed')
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
   * Ask the model for the regression test and keep the FIRST complete, parseable one. Model replies
   * are routinely cut off at the token limit, leaving a half-written test file; feeding that into
   * the red→green proof would produce a bogus "compile error" red run, not a reproduction. So an
   * incomplete reply is rejected (by `testCompletenessProblem`, a pure pre-execution check) and the
   * test is REGENERATED up to a bounded number of times, each retry telling the model exactly what
   * was wrong and to return the whole file. Throws if still incomplete after the bound — which lets
   * the outer attempt loop try a fresh plan rather than proceed on a truncated test.
   */
  private async obtainCompleteTest(goal: string, plan: Plan, ctx: { text: string }, signal?: AbortSignal): Promise<{ file: string; find: string; replace: string }> {
    let feedback = ''
    for (let t = 1; t <= TEST_REGEN_ATTEMPTS; t++) {
      if (signal?.aborted) throw new Error('stopped')
      this.deps.status(`Writing the regression test (attempt ${t} of ${TEST_REGEN_ATTEMPTS})…`)
      const reply = await this.deps.ask(
        TEST_SYSTEM,
        `DEFECT TO REPRODUCE: ${goal}\nTHE FIX ABOUT TO BE MADE: ${plan.summary}\n\n${ctx.text}`
          + (feedback ? `\n\nYOUR LAST TEST WAS REJECTED: ${feedback}\nReturn the COMPLETE JSON object again, with the ENTIRE test file in "content" — do not truncate it or leave any braces unclosed.` : ''),
        signal,
      )
      let candidate: { file: string; find: string; replace: string }
      try { candidate = parseTestFile(reply) } catch (err) { feedback = err instanceof Error ? err.message : String(err); this.log(`regenerating the regression test: ${feedback}`); continue }
      const incomplete = testCompletenessProblem(candidate.replace)
      if (incomplete) { feedback = incomplete; this.log(`regenerating the regression test: ${feedback}`); continue }
      if (t > 1) this.log(`accepted a complete regression test after ${t} attempt(s)`)
      return candidate
    }
    throw new Error(`the regression test came back incomplete after ${TEST_REGEN_ATTEMPTS} attempt(s): ${feedback}`)
  }

  /**
   * Execute the proposed change under real containment: baseline-green → red (reproduce) →
   * fix → green → both typechecks → full suite → real build. Sets redProven/testsPassed/
   * buildPassed/verified and the proved diff + patch hash on the run. Throws on any failure.
   */
  private async proveUnderContainment(run: EvolutionRun, plan: Plan, test: { file: string; find: string; replace: string }, signal?: AbortSignal): Promise<void> {
    this.setStage('verify')

    // 0. A GREEN BASELINE before any modification: the pristine copy's suite must pass, so a later
    //    failure is attributable to the change and the red run reproduces a real defect, not a
    //    broken baseline.
    this.deps.status('Checking the pristine copy is green before changing anything…')
    const baseline = await this.execCode(['npx', 'vitest', 'run'], this.copyDir, 900_000, signal)
    if (classifyTestRun(baseline.code, baseline.out).passed !== true) {
      this.setStage('failed')
      throw new Error(`the private copy is not green before the change, so nothing can be proved against it: ${shortFailure(baseline.out, 600)}`)
    }

    // 3–4. RED: write ONLY the regression test onto the unchanged code and prove it FAILS for a
    // real reason (a non-zero exit with an assertion failure — not compile/import/skip/infra).
    this.deps.status('Reproducing the defect: running the new regression test against the current code…')
    applyEdits(this.copyDir, [test])
    const redTestHash = sha256(fs.readFileSync(inside(this.copyDir, test.file), 'utf8'))
    const red = await this.execCode(['npx', 'vitest', 'run', test.file, '--reporter=json'], this.copyDir, 300_000, signal)
    const redVerdict = classifyTestRun(red.code, red.out)
    if (!redVerdict.usable || red.code === 0 || redVerdict.failed < 1 || redVerdict.skipped > 0) {
      this.setStage('failed')
      throw new Error(`the regression did not reproduce a defect on the current code (${redVerdict.usable ? `exit ${red.code}, ${redVerdict.failed} failing, ${redVerdict.skipped} skipped — it must fail non-zero with no skips` : redVerdict.reason}). A compile error, missing import, skipped or passing test is not valid reproduction.`)
    }
    this.log(`reproduced the defect: ${redVerdict.failed} failing assertion(s), ${redVerdict.skipped} skipped, exit ${red.code}`)

    // 5. Apply the minimal fix on top of the test. 6. GREEN: the SAME test must now pass.
    this.deps.status('Applying the fix and re-running the same regression…')
    applyEdits(this.copyDir, plan.edits)
    const greenTestHash = sha256(fs.readFileSync(inside(this.copyDir, test.file), 'utf8'))
    const green = await this.execCode(['npx', 'vitest', 'run', test.file, '--reporter=json'], this.copyDir, 300_000, signal)
    // The structured regression report: the SAME test (by hash) run as a negative test BEFORE the
    // correction (a genuine assertion failure, non-zero exit, no skips) and AFTER it (a clean pass),
    // with identical case identities and counts. `verified` must be true to go on.
    const report = buildRegressionReport(test.file, red, green, redTestHash, greenTestHash)
    run.regressionReport = report
    run.redProven = report.assertionFailureProven && report.testHashUnchanged
    if (!report.verified) {
      this.setStage('failed')
      throw new Error(`the regression report is not verified: ${report.reason}`
        + `${report.structuredEvidence ? '' : '; the evidence was not a parseable structured (JSON) report — text-only or mixed output is rejected'}`
        + `${report.assertionFailureProven ? '' : (report.runtimeExceptionInRed ? '; the red run failed with a thrown runtime exception, not a genuine assertion' : '; no genuine assertion failure was evidenced inside the failing test\'s own failure record')}`
        + `${report.testHashUnchanged ? '' : '; the test file changed between runs'}`
        + `${report.noSkips ? '' : '; a run skipped tests'}`
        + `${report.countsReconcile ? '' : '; the declared totals did not reconcile with the actual case counts and statuses'}`
        + `${report.identitiesComplete ? '' : '; a test case had no identity'}`
        + `${report.identitiesMatch ? '' : '; the case identities differed'}`
        + `${report.countsMatch ? '' : '; the case counts differed'}`)
    }
    this.log(`red→green proven (negative test failed before the fix, passed after; identities and counts match; test hash unchanged): ${report.reason}`)

    // 7. Both typechecks, the full suite and a real build.
    this.deps.status('Typechecking the change on the private copy…')
    const tscMain = await this.execCode(['npx', 'tsc', '-p', 'tsconfig.main.json', '--noEmit'], this.copyDir, 240_000, signal)
    if (tscMain.code !== 0) { this.setStage('failed'); throw new Error(`the change did not typecheck (main): ${shortFailure(tscMain.out)}`) }
    const tscRenderer = await this.execCode(['npx', 'tsc', '-p', 'tsconfig.json', '--noEmit'], this.copyDir, 240_000, signal)
    if (tscRenderer.code !== 0) { this.setStage('failed'); throw new Error(`the change did not typecheck (renderer): ${shortFailure(tscRenderer.out)}`) }
    this.deps.status('Running the full test suite on the private copy…')
    const tests = await this.execCode(['npx', 'vitest', 'run'], this.copyDir, 900_000, signal)
    run.testsPassed = tests.code === 0
    if (tests.code !== 0) { this.setStage('failed'); throw new Error(`the change broke tests: ${shortFailure(tests.out)}`) }
    this.deps.status('Building the change (a real pre-approval build)…')
    const build = await this.execCode(['npm', 'run', 'build:main'], this.copyDir, 900_000, signal)
    run.buildPassed = build.code === 0
    if (build.code !== 0) { this.setStage('failed'); throw new Error(`the change did not build: ${shortFailure(build.out, 700)}`) }

    this.git('add -A')
    this.git('commit -q -m change')
    // A patch must end with a newline; this.git trims, so restore one. The hash binds to the exact
    // bytes written, so install's on-disk recheck matches.
    const diff = this.git('diff HEAD~1 HEAD')
    run.diff = diff.endsWith('\n') ? diff : `${diff}\n`
    run.patchHash = sha256(run.diff)

    // The ACTUAL changed-file set (indirect edits included) must pass the shared boundary.
    const actual = filesInPatch(run.diff)
    const actualRefusals = changedPathRefusals(actual)
    if (actualRefusals.length) { run.guardHits = guardHits(actual); this.setStage('refused'); throw new Error(`the actual change touches protected or disallowed files: ${actualRefusals.join('; ')}`) }

    run.verified = true
  }

  /**
   * Apply the awaiting patch to the real tree, rebuild, retest; roll back if either fails.
   *
   * Every installation route goes through the ONE shared gate (`installRefusal`): a one-time,
   * owner-authorized token bound to the exact proved change is REQUIRED — a missing, stale,
   * tampered, mismatched or already-used token fails closed. A rollback reverts ONLY this change
   * and verifies that every file it actually touched is back to its exact pre-install content, so
   * unrelated user edits are preserved. Rollback runs without the caller's signal, so cancelling
   * the install cannot leave the change half-applied.
   */
  async install(signal?: AbortSignal, approval?: ApprovalToken): Promise<EvolutionRun> {
    const run = this.current
    const head = this.realHead()
    const pending: PendingBinding | null = (run && run.stage === 'awaiting' && this.pendingPatch && run.patchHash)
      ? { runId: run.id, patchHash: run.patchHash, baselineCommit: run.baselineCommit,
          onDiskHash: sha256(fs.readFileSync(this.pendingPatch, 'utf8')), currentHead: head, consumed: run.approvalConsumed }
      : null
    const refusal = installRefusal(pending, approval)
    if (refusal) throw new Error(refusal)
    if (!run || !this.pendingPatch) throw new Error('there is no proved change waiting for approval')
    if (this.running) throw new Error('a run is already in progress')
    if (run.verified !== true || run.regressionReport?.verified !== true) throw new Error('this change was not fully verified (containment + a verified regression report), so it cannot be installed; re-run with a sandbox configured')
    if (!this.accepted()) throw new Error('self-development is held proposal-only until a genuine local-model demonstration in a disposable, credential-free sandbox is independently accepted; installation is refused')
    if (signal?.aborted) throw new Error('installation was cancelled before it began')

    // Installation verification runs model code against the real tree, so it too requires enforced
    // OS containment — fail closed if none is available right now.
    this.contained = resolveContainment(this.deps.containment, (file, args, cwd, ms, sig) => this.execHost(file, args, cwd, ms, sig))
    if (!this.contained) throw new Error('installation verification needs OS-enforced containment to run the build and tests, and none is configured; refusing to install')
    // CP-029 P1: re-verify isolation BEFORE executing model code against the real tree. The initial
    // verifyIsolation call in run() proved the sandbox at proposal time; the install path must prove
    // it again now, because the sandbox state may have changed between run() and install().
    // CP-034 P4: isolation is verified against a fresh disposable copy, never the real project dir.
    if (this.contained.requiresIsolationCheck) {
      this.deps.status('Re-verifying sandbox isolation before installation-verification…')
      const isoDir = this.copyDir
      const evidence = await verifyIsolation(this.contained, isoDir, signal)
      if (!evidence.ok) throw new Error(`isolation NOT verified before installation-verification (${evidence.details.join('; ')}); refusing to install`)
      this.log(`isolation re-verified for install: ${evidence.details.join('; ')}`)
    }

    // Consume up front: a failed or rolled-back install cannot be retried with the same approval.
    run.approvalConsumed = true
    this.running = true
    this.setStage('install')
    const root = this.deps.projectRoot
    const patch = this.pendingPatch
    const touched = [...new Set([...run.files, ...filesInPatch(run.diff)])]   // the ACTUAL files the patch changes
    const beforeHashes = this.fileHashes(touched)   // the user's current content of the files we will touch
    const snapshot = this.snapshotRealTree()         // a stash commit of the whole tree, taken NOW
    const backups = path.join(this.deps.workRoot, 'installed')
    fs.mkdirSync(backups, { recursive: true })
    const savedPatch = path.join(backups, `${run.id}.patch`)
    fs.copyFileSync(patch, savedPatch)
    try {
      this.deps.status('Applying the approved change and rebuilding…')
      const check = await this.execHost('git', ['-c', 'core.autocrlf=false', 'apply', '--check', '--whitespace=nowarn', patch], root, 60_000, signal)
      if (check.code !== 0) throw new Error(`the change no longer fits the code: ${check.out.slice(0, 300)}`)
      const applied = await this.execHost('git', ['-c', 'core.autocrlf=false', 'apply', '--whitespace=nowarn', patch], root, 60_000, signal)
      if (applied.code !== 0) throw new Error(`could not apply the change: ${applied.out.slice(0, 300)}`)
      // The build and tests execute model-generated code, so they run INSIDE containment (git apply
      // above moves no code — it is a host patch operation). Installation verification is contained.
      this.deps.status('Building the approved change inside containment…')
      const build = await this.execCode(['npm', 'run', 'build'], root, 900_000, signal)
      run.buildPassed = build.code === 0
      if (build.code !== 0) throw new Error(`the change applied but the app did not build: ${shortFailure(build.out, 700)}`)
      this.deps.status('Running the tests against the real tree, inside containment…')
      const tests = await this.execCode(['npx', 'vitest', 'run'], root, 900_000, signal)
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
      run.restoreVerified = await this.rollback(root, patch, snapshot, touched, beforeHashes)
      this.setStage('rolled-back')
      run.error = `${message}\nRollback: ${run.restoreVerified
        ? 'reverted this change only; the touched files are verified back to their pre-install content and unrelated edits were kept'
        : `the automatic rollback could not be verified — restore it yourself with: git stash apply ${snapshot}`}`
      run.finishedAt = new Date().toISOString()
      this.log(`install failed and rolled back: ${run.error}`)
      remember('failed', `Installing "${run.summary}" failed: ${message.slice(0, 300)}`, run.id)
      // CP-034 P3: clean up the disposable workspace on rollback so no partial state remains.
      try { fs.rmSync(this.workDir, { recursive: true, force: true }) } catch { /* best effort */ }
      throw new Error(run.error)
    } finally {
      this.running = false
      this.history = [...this.history.filter(h => h.id !== run.id), { ...run }]
      this.saveHistory()
      this.deps.publish()
    }
  }

  /**
   * Revert ONLY this change and verify the restore against the ACTUAL changed-file set, including
   * files the patch created (which must end up absent) and partial-apply fallbacks. Runs WITHOUT
   * the install's signal so a cancellation cannot prevent cleanup.
   */
  private async rollback(root: string, patch: string, snapshot: string, touched: string[], beforeHashes: Record<string, string>): Promise<boolean> {
    let restored = (await this.execHost('git', ['-c', 'core.autocrlf=false', 'apply', '-R', '--whitespace=nowarn', patch], root, 60_000)).code === 0
    if (!restored) {
      // The reverse-apply did not fit (a partial apply). Restore each touched file directly: a file
      // that did not exist before is a creation → remove it; otherwise restore it from the snapshot.
      try {
        for (const f of touched) {
          if (beforeHashes[f] === '') { try { fs.rmSync(path.join(root, f), { force: true }) } catch { /* already gone */ } }
          else await this.execHost('git', ['-c', 'core.autocrlf=false', 'checkout', snapshot, '--', f], root, 60_000)
        }
        restored = true
      } catch { restored = false }
    } else {
      // Even after a clean reverse-apply, make sure any file the patch created is really gone.
      for (const f of touched) if (beforeHashes[f] === '') { try { fs.rmSync(path.join(root, f), { force: true }) } catch { /* fine */ } }
    }
    // Verify by hash: every touched file is back to its pre-install content (absent files stay absent).
    const afterHashes = this.fileHashes(touched)
    return restored && touched.every(f => afterHashes[f] === beforeHashes[f])
  }

  /** Throw the awaiting / proposed change away. Nothing was ever in the running tree. */
  discard(): void {
    if (!this.current || !['awaiting', 'proposal-only'].includes(this.current.stage)) throw new Error('there is no change waiting')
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
 * review gave one). Validated against the files actually inspected in the self-review step.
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
