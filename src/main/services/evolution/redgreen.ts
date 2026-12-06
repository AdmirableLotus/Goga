/**
 * Red-to-green evidence: did a regression test genuinely FAIL on the current code (for a real
 * reason), then PASS after the fix — the SAME test, the SAME cases?
 *
 * The hard rules the owner set (D-047): a compilation error, a missing import, a run with no
 * tests, a skipped/todo test or an infrastructure failure is NOT legitimate "red" evidence. The
 * red run must exit non-zero with at least one genuine assertion failure and no skips. The green
 * run must be a clean pass. And between the two the test itself must not have changed: the same
 * case identities, the same count, the same file hash. These are pure functions over captured
 * command output (vitest's JSON reporter, with a text fallback), so they can be tested directly.
 */

export interface TestCase { name: string; status: string }

export interface TestVerdict {
  /** The run actually executed tests and is usable as evidence (not a compile/infra failure). */
  usable: boolean
  /** A clean pass: tests ran, none failed, none skipped, at least one passed. */
  passed: boolean
  /** Number of failing tests reported. */
  failed: number
  /** Number of passing tests reported. */
  passedCount: number
  /** Number of skipped/todo tests reported. */
  skipped: number
  /** Per-case identities and statuses, when the JSON reporter gave them (empty from a text run). */
  cases: TestCase[]
  reason: string
}

const strip = (s: string) => String(s ?? '').replace(/\x1b\[[0-9;]*m/g, '')

/**
 * A thrown runtime exception (a crash), NOT a genuine assertion failure. A test that blows up with
 * a TypeError reproduces nothing — the code never got to assert the behaviour. These must never
 * qualify as a successful bug reproduction.
 */
const RUNTIME_EXCEPTION = /\b(TypeError|RangeError|ReferenceError|SyntaxError|URIError|EvalError|InternalError|AggregateError)\b|Cannot read propert(?:y|ies)|is not a function|is not defined|is not iterable|Maximum call stack|Cannot convert|undefined is not/i

/** Evidence of a genuine assertion failure (expect(...) rejected a value), not a crash. */
const ASSERTION_EVIDENCE = /AssertionError|expected[\s\S]{0,160}?(to be|to equal|to match|to contain|to throw|to have|to deep|but got|but received|instead)/i

/** The first assertion-failure message in captured output, for the record. */
function assertionMessage(text: string): string {
  const m = strip(text).match(/(AssertionError:[^\n"]{0,200}|expected[\s\S]{0,160}?(?:to be|to equal|to match|to contain|to throw|to have)[^\n"]{0,80})/i)
  return m ? m[0].replace(/\s+/g, ' ').trim() : ''
}

/** Output that proves the run never got as far as executing assertions. */
const DISQUALIFY = [
  { re: /No test files? found|include: .*\n?No test files/i, why: 'no test files ran' },
  { re: /Cannot find module|ERR_MODULE_NOT_FOUND|Failed to resolve import|Failed to load url|Error: Failed to load/i, why: 'a missing import or unresolved module' },
  { re: /error TS\d+|Cannot find name \w|experienced errors while running|Transform failed|SyntaxError|Unexpected (token|identifier|end of)/i, why: 'a TypeScript or syntax error, not a test outcome' },
  { re: /ReferenceError: \w+ is not defined/i, why: 'a reference error before the assertion' },
  { re: /is not recognized as an internal|command not found|ENOENT|spawn \w+ ENOENT/i, why: 'the test runner could not start' },
  { re: /\[timed out\]/i, why: 'the run timed out' },
]

/** Pull vitest's JSON (jest-style) report out of captured output, or null if there isn't one. */
export function extractJsonReport(out: string): {
  numFailedTests: number; numPassedTests: number; numPendingTests: number; numTodoTests: number; numTotalTests: number
  cases: TestCase[]
} | null {
  const text = strip(out)
  let obj: unknown = null
  const tryParse = (s: string) => { try { return JSON.parse(s) } catch { return null } }
  obj = tryParse(text.trim())
  if (!obj || typeof obj !== 'object' || !('numTotalTests' in (obj as object) || 'testResults' in (obj as object))) {
    const start = text.indexOf('{'), end = text.lastIndexOf('}')
    obj = start >= 0 && end > start ? tryParse(text.slice(start, end + 1)) : null
  }
  if (!obj || typeof obj !== 'object') return null
  const o = obj as Record<string, unknown>
  if (!('numTotalTests' in o) && !Array.isArray(o.testResults)) return null
  const cases: TestCase[] = []
  for (const file of Array.isArray(o.testResults) ? o.testResults : []) {
    const ars = (file as Record<string, unknown>)?.assertionResults
    for (const a of Array.isArray(ars) ? ars : []) {
      const ar = a as Record<string, unknown>
      const name = String(ar.fullName ?? ar.title ?? '').trim()
      if (name) cases.push({ name, status: String(ar.status ?? '') })
    }
  }
  const n = (k: string) => Number(o[k] ?? 0) || 0
  return {
    numFailedTests: n('numFailedTests'), numPassedTests: n('numPassedTests'),
    numPendingTests: n('numPendingTests'), numTodoTests: n('numTodoTests'),
    numTotalTests: n('numTotalTests'), cases,
  }
}

/** Classify one vitest run from its exit code and captured output (JSON reporter preferred). */
export function classifyTestRun(code: number, out: string): TestVerdict {
  const text = strip(out)
  for (const d of DISQUALIFY) {
    if (d.re.test(text)) return { usable: false, passed: false, failed: 0, passedCount: 0, skipped: 0, cases: [], reason: d.why }
  }
  const json = extractJsonReport(text)
  if (json) {
    const skipped = json.numPendingTests + json.numTodoTests
    const ran = json.numFailedTests + json.numPassedTests + skipped
    if (ran === 0) return { usable: false, passed: false, failed: 0, passedCount: 0, skipped: 0, cases: [], reason: 'no tests were executed' }
    return {
      usable: true,
      passed: code === 0 && json.numFailedTests === 0 && skipped === 0 && json.numPassedTests > 0,
      failed: json.numFailedTests, passedCount: json.numPassedTests, skipped, cases: json.cases, reason: '',
    }
  }
  // Text fallback: vitest's summary line ("Tests  1 failed | 2 passed | 1 skipped (4)").
  const failed = Number((text.match(/(\d+)\s+failed/i) || [])[1] || 0)
  const passedCount = Number((text.match(/(\d+)\s+passed/i) || [])[1] || 0)
  const skipped = Number((text.match(/(\d+)\s+skipped/i) || [])[1] || 0) + Number((text.match(/(\d+)\s+todo/i) || [])[1] || 0)
  const ran = failed + passedCount + skipped
  if (ran === 0) return { usable: false, passed: false, failed: 0, passedCount: 0, skipped: 0, cases: [], reason: 'no test results were reported' }
  return { usable: true, passed: code === 0 && failed === 0 && skipped === 0 && passedCount > 0, failed, passedCount, skipped, cases: [], reason: '' }
}

/**
 * Build the structured regression report from the two runs and the test-file hashes. It records
 * the before (negative test on the unfixed code) and after (same test on the fixed code) runs and
 * proves: a genuine assertion failure with a non-zero exit before, no skips either side, identical
 * case identities and counts, an unchanged test-file hash, and a clean pass after. `verified` is
 * true only when all hold. Returned shape matches shared RegressionReport.
 */
export function buildRegressionReport(
  testFile: string,
  red: { code: number; out: string },
  green: { code: number; out: string },
  redTestHash: string,
  greenTestHash: string,
): {
  testFile: string; testHash: string; testHashUnchanged: boolean
  before: { exitCode: number; failed: number; passed: number; skipped: number }
  after: { exitCode: number; failed: number; passed: number; skipped: number }
  caseIdentities: string[]; assertionFailureProven: boolean; assertionEvidence: string
  runtimeExceptionInRed: boolean; noSkips: boolean
  identitiesMatch: boolean; identitiesComplete: boolean; countsMatch: boolean; verified: boolean; reason: string
} {
  const r = classifyTestRun(red.code, red.out)
  const g = classifyTestRun(green.code, green.out)
  const redText = strip(red.out)
  const testHashUnchanged = redTestHash === greenTestHash
  const noSkips = r.skipped === 0 && g.skipped === 0

  // A reproduction must be a GENUINE ASSERTION FAILURE, not a thrown runtime exception. A red run
  // whose failure is a TypeError (or any crash) proves nothing — the test never reached its
  // assertion — so it can never qualify, however non-zero its exit code.
  const runtimeExceptionInRed = RUNTIME_EXCEPTION.test(redText)
  const assertionInRed = ASSERTION_EVIDENCE.test(redText)
  const assertionFailureProven = r.usable && red.code !== 0 && r.failed >= 1 && assertionInRed && !runtimeExceptionInRed
  const assertionEvidence = assertionFailureProven ? assertionMessage(redText) : ''

  // Complete case identities: when a structured (JSON) report is present, every executed test must
  // carry an identity — the number of named cases must equal the reported total (a case with no
  // name is dropped by the extractor, so a shortfall means an identity was missing).
  const redJson = extractJsonReport(redText)
  const greenJson = extractJsonReport(strip(green.out))
  const complete = (j: ReturnType<typeof extractJsonReport>) =>
    !j || j.cases.length === j.numFailedTests + j.numPassedTests + j.numPendingTests + j.numTodoTests
  const identitiesComplete = complete(redJson) && complete(greenJson)

  const haveCases = r.cases.length > 0 && g.cases.length > 0
  const identitiesMatch = haveCases ? sameIdentities(r.cases, g.cases) : true
  const countsMatch = haveCases ? (r.cases.length === g.cases.length) : (r.failed + r.passedCount === g.failed + g.passedCount)
  const verdict = redGreenVerdict(red, green, { redTestHash, greenTestHash })
  return {
    testFile,
    testHash: redTestHash,
    testHashUnchanged,
    before: { exitCode: red.code, failed: r.failed, passed: r.passedCount, skipped: r.skipped },
    after: { exitCode: green.code, failed: g.failed, passed: g.passedCount, skipped: g.skipped },
    caseIdentities: haveCases ? r.cases.map(c => c.name).sort() : [],
    assertionFailureProven,
    assertionEvidence,
    runtimeExceptionInRed,
    noSkips,
    identitiesMatch,
    identitiesComplete,
    countsMatch,
    verified: verdict.ok && testHashUnchanged && assertionFailureProven && noSkips && identitiesMatch && identitiesComplete && countsMatch,
    reason: verdict.reason,
  }
}

const sortedNames = (cases: TestCase[]) => cases.map(c => c.name).sort()
const sameIdentities = (a: TestCase[], b: TestCase[]) => {
  const x = sortedNames(a), y = sortedNames(b)
  return x.length === y.length && x.every((n, i) => n === y[i])
}

/**
 * The red→green judgement. `red` is the regression run on the ORIGINAL code (fix not applied);
 * `green` is the same test after the fix. Returns ok only when:
 *   - the red run is usable evidence, exited non-zero, had >= 1 genuine failure and NO skips;
 *   - the green run is a clean pass (exit 0, every case passing, no skips);
 *   - the two runs ran the SAME cases (identities and count), when the reporter gave them;
 *   - every case that failed in red passes in green (when case detail is available);
 *   - the regression-test file was byte-identical across the two runs (when hashes are passed).
 */
export function redGreenVerdict(
  red: { code: number; out: string },
  green: { code: number; out: string },
  opts: { redTestHash?: string; greenTestHash?: string } = {},
): { ok: boolean; reason: string } {
  const r = classifyTestRun(red.code, red.out)
  if (!r.usable) return { ok: false, reason: `the red run is not legitimate evidence: ${r.reason}` }
  if (red.code === 0) return { ok: false, reason: 'the red run exited zero; a reproduction must fail with a non-zero status' }
  if (r.skipped > 0) return { ok: false, reason: `the red run skipped ${r.skipped} test(s); a reproduction must run, not skip` }
  if (r.failed < 1) return { ok: false, reason: 'the regression passed on the current code, so it does not reproduce a defect' }

  const g = classifyTestRun(green.code, green.out)
  if (!g.usable) return { ok: false, reason: `the green run is not usable: ${g.reason}` }
  if (g.skipped > 0) return { ok: false, reason: `the green run skipped ${g.skipped} test(s); the fix must make them run and pass` }
  if (!g.passed) return { ok: false, reason: `the regression still fails after the fix (${g.failed} failing)` }

  if (opts.redTestHash !== undefined && opts.greenTestHash !== undefined && opts.redTestHash !== opts.greenTestHash) {
    return { ok: false, reason: 'the regression-test file changed between the red and green runs; the same test must be used' }
  }
  if (r.cases.length && g.cases.length) {
    if (!sameIdentities(r.cases, g.cases)) return { ok: false, reason: 'the red and green runs did not run the same test cases' }
    const redFailures = r.cases.filter(c => c.status === 'failed').map(c => c.name)
    const greenPass = new Set(g.cases.filter(c => c.status === 'passed').map(c => c.name))
    if (!redFailures.every(n => greenPass.has(n))) return { ok: false, reason: 'a case that failed in red did not pass in green' }
  }
  return { ok: true, reason: `reproduced on the current code (${r.failed} failing), then fixed (${g.passedCount} passing)` }
}
