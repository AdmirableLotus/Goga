/**
 * Red-to-green evidence: did a regression test genuinely FAIL on the current code (for a real
 * reason), then PASS after the fix?
 *
 * The hard rule the owner set: a compilation error, a missing import, a run with no tests, a
 * skipped test or an infrastructure failure is NOT legitimate "red" evidence. Only a run that
 * actually executed tests and reported at least one assertion failure counts as reproducing a
 * bug. These are pure functions over captured command output so they can be tested directly.
 */

export interface TestVerdict {
  /** The run actually executed tests and is usable as evidence (not a compile/infra failure). */
  usable: boolean
  /** A clean pass: tests ran and none failed. */
  passed: boolean
  /** Number of failing tests reported. */
  failed: number
  /** Number of passing tests reported. */
  passedCount: number
  reason: string
}

const strip = (s: string) => String(s ?? '').replace(/\x1b\[[0-9;]*m/g, '')

/** Output that proves the run never got as far as executing assertions. */
const DISQUALIFY = [
  { re: /No test files? found|include: .*\n?No test files/i, why: 'no test files ran' },
  { re: /Cannot find module|ERR_MODULE_NOT_FOUND|Failed to resolve import|Failed to load url|Error: Failed to load/i, why: 'a missing import or unresolved module' },
  { re: /error TS\d+|Cannot find name \w|experienced errors while running|Transform failed|SyntaxError|Unexpected (token|identifier|end of)/i, why: 'a TypeScript or syntax error, not a test outcome' },
  { re: /ReferenceError: \w+ is not defined/i, why: 'a reference error before the assertion' },
  { re: /is not recognized as an internal|command not found|ENOENT|spawn \w+ ENOENT/i, why: 'the test runner could not start' },
  { re: /\[timed out\]/i, why: 'the run timed out' },
]

/** Classify one vitest run from its exit code and captured output. */
export function classifyTestRun(code: number, out: string): TestVerdict {
  const text = strip(out)
  for (const d of DISQUALIFY) {
    if (d.re.test(text)) return { usable: false, passed: false, failed: 0, passedCount: 0, reason: d.why }
  }
  const failed = Number((text.match(/(\d+)\s+failed/i) || [])[1] || 0)
  const passedCount = Number((text.match(/(\d+)\s+passed/i) || [])[1] || 0)
  const ran = failed + passedCount
  if (ran === 0) {
    // No recognisable summary. Trust a clean exit only if nothing says otherwise.
    return { usable: false, passed: false, failed: 0, passedCount: 0, reason: 'no test results were reported' }
  }
  return { usable: true, passed: code === 0 && failed === 0 && passedCount > 0, failed, passedCount, reason: '' }
}

/**
 * The red→green judgement. `red` is the regression run on the ORIGINAL code (fix not applied);
 * `green` is the same test after the fix. Returns ok only when red is usable evidence with at
 * least one genuine failure and green is a clean pass.
 */
export function redGreenVerdict(
  red: { code: number; out: string },
  green: { code: number; out: string },
): { ok: boolean; reason: string } {
  const r = classifyTestRun(red.code, red.out)
  if (!r.usable) return { ok: false, reason: `the red run is not legitimate evidence: ${r.reason}` }
  if (r.failed < 1) return { ok: false, reason: 'the regression passed on the current code, so it does not reproduce a defect' }
  const g = classifyTestRun(green.code, green.out)
  if (!g.usable) return { ok: false, reason: `the green run is not usable: ${g.reason}` }
  if (!g.passed) return { ok: false, reason: `the regression still fails after the fix (${g.failed} failing)` }
  return { ok: true, reason: `reproduced on the current code (${r.failed} failing), then fixed (${g.passedCount} passing)` }
}
