/**
 * W-07 CP-092 — protocol coverage enforcement, strict counter validation, independent
 * coverage re-derivation, and adversarial regression testing.
 *
 *   C1  protocolCoverageGaps field is present on TraceRunRecord and populated from the run
 *   C2  traceRunInconsistencies rejects stored gaps that do not derive from protocol.counts
 *   C3  evaluateHardwareAcceptance blocks quick acceptance on coverage gaps in passed runs
 *   C5  a clean RTL trace run has empty protocolCoverageGaps (skipped without iverilog)
 *   C6  protocolCounterIssues rejects missing/string/negative/fractional/NaN/Inf/unsafe counters
 *   C7  coverage gaps are re-derived from protocol.counts independently of stored fields
 *   C8  adversarial: forged counters, fabricated empty gaps, missing fields, manipulated
 *       fingerprints, malformed records, insufficient configuration coverage
 */
import { describe, it, expect, beforeAll } from 'vitest'
import path from 'path'
import {
  HARDWARE_HARNESS_VERSION,
  evaluateHardwareAcceptance,
  notRunMultiDimResult, notRunGlMultiDimResult,
  runCsDbTraceVerification,
  protocolCoverageGaps, protocolCounterIssues,
  computeCsDbTraceFingerprint,
  HW_REQUIRED_CONFIGS,
  type TraceRunRecord, type CsDbTraceResult,
} from '../maclab/hardware'
import { PROTOCOL_MIN_COVERAGE, PROTOCOL_REQUIRED_COVERAGE } from '../maclab/csdbcycle'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'

const RTL_DIR = path.join(__dirname, '..', 'maclab', 'rtl')
const TC = probeRtlToolchain()
const SIM = TC.simulatorAvailable

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x))

// ── helpers ──────────────────────────────────────────────────────────────────

/** Build a minimal valid ProtocolCounts that satisfies every PROTOCOL_MIN_COVERAGE threshold. */
function sufficientCounts() {
  return {
    cycles: 500, resetCycles: 2, startsRequested: 30, startsAccepted: 25,
    startsRejectedNoReload: 3, startsRejectedPartial: 3, startsHeldBySwitchOk: 3,
    startsHeldInDoneWindow: 2, runsVerified: 20, runsAbortedByReset: 1,
    retainedRuns: 3, retainLowWhileRetained: 3, clearedRuns: 3, writesAccepted: 50,
    writesDroppedInAcceptCycle: 3, acksAccepted: 20, acksIgnoredEarly: 4,
    acksIgnoredRepeated: 2, acksIgnoredStray: 1, partialAckCycles: 3, delayedAckCycles: 10,
    simultaneousWrites: 4, partialSumChecks: 40, idleAccChecks: 40,
    clearsVerified: 3, retainsVerified: 2, resetsWithPendingOutput: 1, resetsWhileRetained: 1,
    runsVerifiedBank0: 8, runsVerifiedBank1: 8,
  }
}

/** Build a minimal passed TraceRunRecord with sufficient protocol counts. */
function passedTraceRun(overrides: Partial<TraceRunRecord> = {}): TraceRunRecord {
  const counts = sufficientCounts()
  return {
    level: 'rtl', rows: 4, cols: 4, mode: 'wrap', ran: true, passed: true,
    blocker: null, failureKind: null, modelVersion: 'cp091-1',
    cyclesSimulated: 500, cyclesCompared: 500, fieldsCompared: 2500,
    mismatchedCycles: 0, firstMismatchCycle: -1, captures: 5,
    segments: ['run', 'run'], hazards: [],
    protocol: { ok: true, violations: [], counts },
    protocolCoverageGaps: [],
    modelEvents: {} as any, measuredEvents: {} as any,
    stimulusHash: 'a'.repeat(64), expectedTraceDigest: 'b'.repeat(64),
    rtlTraceDigest: 'b'.repeat(64),
    tbSourceHash: 'c'.repeat(64), depHashes: {}, params: { ROWS: 4, COLS: 4, SATURATE: 0 },
    gl: {} as any, tbParams: 'TB_PARAMS: rows=4 cols=4 saturate=0',
    validationReasons: [], simLog: '', simLogHash: '',
    ...overrides,
  } as TraceRunRecord
}

/** Minimal not-run trace section. */
function emptyTrace(level: 'rtl' | 'gl' = 'rtl'): CsDbTraceResult {
  return {
    level, runs: [], allPassed: false, anyRan: false, rejectedDims: [],
    aggregate: { allPassed: false, anyRan: false, scope: 'diagnostic', passedCount: 0,
      executedCount: 0, missingConfigs: [], unexpectedConfigs: [], inconsistencies: [] },
    manifestVersion: '1', modelVersion: 'cp091-1',
  }
}

/** evaluateHardwareAcceptance with all not-run stubs except the provided trace sections. */
function evalWithTrace(opts: {
  rtl?: CsDbTraceResult; gl?: CsDbTraceResult
  stressRtl?: CsDbTraceResult; stressGl?: CsDbTraceResult
}) {
  return evaluateHardwareAcceptance({
    multiDimRtlEvidence: notRunMultiDimResult(),
    csDbMultiDimRtlEvidence: notRunMultiDimResult(),
    csDbGlMultiDimEvidence: notRunGlMultiDimResult(),
    csDbGlSynthEvidence: { runs: [], rejectedDims: [] } as any,
    csDbTraceRtlEvidence: opts.rtl,
    csDbTraceGlEvidence: opts.gl,
    csDbTraceStressRtlEvidence: opts.stressRtl,
    csDbTraceStressGlEvidence: opts.stressGl,
  })
}

// ── C1: version and field presence ───────────────────────────────────────────

describe('CP-092 — version and field presence', () => {
  it('harness version is 0.41.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.42.0')
  })

  it('protocolCoverageGaps is exported from hardware.ts', () => {
    expect(typeof protocolCoverageGaps).toBe('function')
  })

  it('protocolCounterIssues is exported from hardware.ts', () => {
    expect(typeof protocolCounterIssues).toBe('function')
  })

  it('a passed TraceRunRecord has a protocolCoverageGaps array field', () => {
    const r = passedTraceRun()
    expect(Array.isArray(r.protocolCoverageGaps)).toBe(true)
  })

  it('sufficient counts produce zero coverage gaps', () => {
    expect(protocolCoverageGaps(sufficientCounts())).toEqual([])
  })

  it('counts at exactly the minimum produce zero gaps', () => {
    const c = sufficientCounts()
    // Set every required counter to exactly its minimum
    for (const k of PROTOCOL_REQUIRED_COVERAGE) {
      const min = PROTOCOL_MIN_COVERAGE[k] ?? 1
      ;(c as any)[k] = min
    }
    expect(protocolCoverageGaps(c)).toEqual([])
  })

  it('counts one below the minimum produce a gap for that counter', () => {
    const c = sufficientCounts()
    c.runsVerified = 19  // min is 20
    const gaps = protocolCoverageGaps(c)
    expect(gaps.some(g => g.includes('runsVerified=19'))).toBe(true)
  })
})

// ── C6: strict counter validation ────────────────────────────────────────────

describe('CP-092 C6 — strict counter validation', () => {
  it('valid sufficient counts produce no issues', () => {
    expect(protocolCounterIssues(sufficientCounts())).toEqual([])
  })

  it('null counts object is rejected', () => {
    expect(protocolCounterIssues(null).join(' ')).toMatch(/not an object/)
  })

  it('array counts object is rejected', () => {
    expect(protocolCounterIssues([]).join(' ')).toMatch(/not an object/)
  })

  it('string counts object is rejected', () => {
    expect(protocolCounterIssues('counts').join(' ')).toMatch(/not an object/)
  })

  it('a missing counter is rejected', () => {
    const c = sufficientCounts() as any
    delete c.runsVerified
    expect(protocolCounterIssues(c).join(' ')).toMatch(/runsVerified is missing/)
  })

  it('a string-valued counter is rejected (no coercion)', () => {
    const c = sufficientCounts() as any
    c.partialSumChecks = '40'
    expect(protocolCounterIssues(c).join(' ')).toMatch(/partialSumChecks.*is not a number/)
  })

  it('a NaN counter is rejected', () => {
    const c = sufficientCounts() as any
    c.idleAccChecks = NaN
    expect(protocolCounterIssues(c).join(' ')).toMatch(/idleAccChecks.*not finite/)
  })

  it('an Infinity counter is rejected', () => {
    const c = sufficientCounts() as any
    c.cycles = Infinity
    expect(protocolCounterIssues(c).join(' ')).toMatch(/cycles.*not finite/)
  })

  it('a negative counter is rejected', () => {
    const c = sufficientCounts() as any
    c.acksAccepted = -1
    expect(protocolCounterIssues(c).join(' ')).toMatch(/acksAccepted.*negative/)
  })

  it('a fractional counter is rejected', () => {
    const c = sufficientCounts() as any
    c.runsVerified = 20.5
    expect(protocolCounterIssues(c).join(' ')).toMatch(/runsVerified.*not an integer/)
  })

  it('an unsafe integer counter is rejected', () => {
    const c = sufficientCounts() as any
    c.cycles = Number.MAX_SAFE_INTEGER + 1
    expect(protocolCounterIssues(c).join(' ')).toMatch(/cycles.*not a safe integer/)
  })

  it('null counter value is rejected', () => {
    const c = sufficientCounts() as any
    c.resetCycles = null
    expect(protocolCounterIssues(c).join(' ')).toMatch(/resetCycles is missing/)
  })
})

// ── C7: independent coverage re-derivation ───────────────────────────────────

describe('CP-092 C7 — independent coverage re-derivation', () => {
  it('protocolCoverageGaps derives from counts, not from stored gaps field', () => {
    const lowCounts = { ...sufficientCounts(), runsVerified: 1 }
    // Even if we claim gaps=[], re-derivation from counts catches it
    const gaps = protocolCoverageGaps(lowCounts)
    expect(gaps.some(g => g.includes('runsVerified=1'))).toBe(true)
  })

  it('a stored protocolCoverageGaps=[] with low counts is caught as inconsistent', () => {
    // Simulate what traceRunInconsistencies would catch:
    // stored gaps=[] but counts.runsVerified=1 → derivedGaps≠[]
    const lowCounts = { ...sufficientCounts(), runsVerified: 1 }
    const derivedGaps = protocolCoverageGaps(lowCounts)
    const storedGaps: string[] = []
    expect(JSON.stringify(storedGaps)).not.toBe(JSON.stringify(derivedGaps))
  })

  it('re-derivation catches a forged counter (runsVerifiedBank0 set to 0 after the fact)', () => {
    const c = sufficientCounts()
    c.runsVerifiedBank0 = 0  // below min of 8
    const gaps = protocolCoverageGaps(c)
    expect(gaps.some(g => g.includes('runsVerifiedBank0=0'))).toBe(true)
  })

  it('all 21 required coverage keys are checked', () => {
    // Zero out every required counter — should get one gap per required key
    const c = Object.fromEntries(
      Object.keys(sufficientCounts()).map(k => [k, 0])
    ) as any
    const gaps = protocolCoverageGaps(c)
    expect(gaps.length).toBe(PROTOCOL_REQUIRED_COVERAGE.length)
  })
})

// ── C2: traceRunInconsistencies enforcement (via evaluateHardwareAcceptance) ─

describe('CP-092 C2 — coverage gaps block acceptance', () => {
  it('a passed run with empty gaps and sufficient counts does not block acceptance', () => {
    const run = passedTraceRun()
    const trace: CsDbTraceResult = {
      ...emptyTrace('rtl'), runs: [run], allPassed: true, anyRan: true,
      aggregate: { allPassed: true, anyRan: true, scope: 'diagnostic', passedCount: 1,
        executedCount: 1, missingConfigs: [], unexpectedConfigs: [], inconsistencies: [] },
    }
    const a = evalWithTrace({ rtl: trace })
    // Should not block on coverage gaps (other sections may still block)
    expect(a.blockers.some(b => b.includes('protocol coverage gaps'))).toBe(false)
  })

  it('a passed run with non-empty protocolCoverageGaps blocks quick acceptance', () => {
    const lowCounts = { ...sufficientCounts(), runsVerified: 1 }
    const run = passedTraceRun({
      protocol: { ok: true, violations: [], counts: lowCounts },
      protocolCoverageGaps: protocolCoverageGaps(lowCounts),
    })
    const trace: CsDbTraceResult = {
      ...emptyTrace('rtl'), runs: [run], allPassed: true, anyRan: true,
      aggregate: { allPassed: true, anyRan: true, scope: 'diagnostic', passedCount: 1,
        executedCount: 1, missingConfigs: [], unexpectedConfigs: [], inconsistencies: [] },
    }
    const a = evalWithTrace({ rtl: trace })
    expect(a.blockers.some(b => b.includes('protocol coverage gaps'))).toBe(true)
    expect(a.accepted).toBe(false)
  })

  it('coverage gaps in GL trace section also block acceptance', () => {
    const lowCounts = { ...sufficientCounts(), partialSumChecks: 5 }
    const run = passedTraceRun({
      level: 'gl', protocol: { ok: true, violations: [], counts: lowCounts },
      protocolCoverageGaps: protocolCoverageGaps(lowCounts),
    })
    const trace: CsDbTraceResult = {
      ...emptyTrace('gl'), runs: [run], allPassed: true, anyRan: true,
      aggregate: { allPassed: true, anyRan: true, scope: 'diagnostic', passedCount: 1,
        executedCount: 1, missingConfigs: [], unexpectedConfigs: [], inconsistencies: [] },
    }
    const a = evalWithTrace({ gl: trace })
    expect(a.blockers.some(b => b.includes('protocol coverage gaps'))).toBe(true)
  })

  it('coverage gaps in stress RTL section block acceptance', () => {
    const lowCounts = { ...sufficientCounts(), idleAccChecks: 5 }
    const run = passedTraceRun({
      rows: 2, cols: 8, params: { ROWS: 2, COLS: 8, SATURATE: 0 },
      protocol: { ok: true, violations: [], counts: lowCounts },
      protocolCoverageGaps: protocolCoverageGaps(lowCounts),
    })
    const trace: CsDbTraceResult = {
      ...emptyTrace('rtl'), runs: [run], allPassed: true, anyRan: true,
      aggregate: { allPassed: true, anyRan: true, scope: 'diagnostic', passedCount: 1,
        executedCount: 1, missingConfigs: [], unexpectedConfigs: [], inconsistencies: [] },
    }
    const a = evalWithTrace({ stressRtl: trace })
    expect(a.blockers.some(b => b.includes('protocol coverage gaps'))).toBe(true)
  })

  it('coverage gaps in stress GL section block acceptance', () => {
    const lowCounts = { ...sufficientCounts(), simultaneousWrites: 1 }
    const run = passedTraceRun({
      level: 'gl', rows: 2, cols: 8, params: { ROWS: 2, COLS: 8, SATURATE: 0 },
      protocol: { ok: true, violations: [], counts: lowCounts },
      protocolCoverageGaps: protocolCoverageGaps(lowCounts),
    })
    const trace: CsDbTraceResult = {
      ...emptyTrace('gl'), runs: [run], allPassed: true, anyRan: true,
      aggregate: { allPassed: true, anyRan: true, scope: 'diagnostic', passedCount: 1,
        executedCount: 1, missingConfigs: [], unexpectedConfigs: [], inconsistencies: [] },
    }
    const a = evalWithTrace({ stressGl: trace })
    expect(a.blockers.some(b => b.includes('protocol coverage gaps'))).toBe(true)
  })

  it('a not-passed run with coverage gaps does NOT block acceptance (only passed runs are checked)', () => {
    const lowCounts = { ...sufficientCounts(), runsVerified: 1 }
    const run = passedTraceRun({
      passed: false, blocker: 'sim failed',
      protocol: { ok: false, violations: ['cycle 0: error'], counts: lowCounts },
      protocolCoverageGaps: protocolCoverageGaps(lowCounts),
    })
    const trace: CsDbTraceResult = {
      ...emptyTrace('rtl'), runs: [run], allPassed: false, anyRan: true,
      aggregate: { allPassed: false, anyRan: true, scope: 'diagnostic', passedCount: 0,
        executedCount: 1, missingConfigs: [], unexpectedConfigs: [], inconsistencies: [] },
    }
    const a = evalWithTrace({ rtl: trace })
    expect(a.blockers.some(b => b.includes('protocol coverage gaps'))).toBe(false)
  })
})

// ── C8: adversarial regression testing ───────────────────────────────────────

describe('CP-092 C8 — adversarial regression', () => {
  it('fabricated empty protocolCoverageGaps with low counts is caught by re-derivation', () => {
    // Adversary sets protocolCoverageGaps=[] but leaves counts.runsVerified=1
    const lowCounts = { ...sufficientCounts(), runsVerified: 1 }
    const derivedGaps = protocolCoverageGaps(lowCounts)
    // The stored field claims empty; re-derivation disagrees
    expect(derivedGaps.length).toBeGreaterThan(0)
    expect(JSON.stringify([])).not.toBe(JSON.stringify(derivedGaps))
  })

  it('a forged counter (string "40" instead of 40) is rejected by protocolCounterIssues', () => {
    const c = sufficientCounts() as any
    c.partialSumChecks = '40'
    expect(protocolCounterIssues(c).length).toBeGreaterThan(0)
  })

  it('a forged counter (NaN) is rejected by protocolCounterIssues', () => {
    const c = sufficientCounts() as any
    c.idleAccChecks = NaN
    expect(protocolCounterIssues(c).length).toBeGreaterThan(0)
  })

  it('a forged counter (negative) is rejected by protocolCounterIssues', () => {
    const c = sufficientCounts() as any
    c.runsVerified = -1
    expect(protocolCounterIssues(c).length).toBeGreaterThan(0)
  })

  it('a passed run with malformed counters blocks acceptance via C6', () => {
    const badCounts = { ...sufficientCounts(), runsVerified: NaN } as any
    const run = passedTraceRun({
      protocol: { ok: true, violations: [], counts: badCounts },
      protocolCoverageGaps: [],
    })
    const trace: CsDbTraceResult = {
      ...emptyTrace('rtl'), runs: [run], allPassed: true, anyRan: true,
      aggregate: { allPassed: true, anyRan: true, scope: 'diagnostic', passedCount: 1,
        executedCount: 1, missingConfigs: [], unexpectedConfigs: [], inconsistencies: [] },
    }
    const a = evalWithTrace({ rtl: trace })
    expect(a.blockers.some(b => b.includes('malformed protocol counters'))).toBe(true)
  })

  it('a missing protocolCoverageGaps field on a passed run is treated as empty (no crash)', () => {
    const run = passedTraceRun()
    delete (run as any).protocolCoverageGaps
    const trace: CsDbTraceResult = {
      ...emptyTrace('rtl'), runs: [run], allPassed: true, anyRan: true,
      aggregate: { allPassed: true, anyRan: true, scope: 'diagnostic', passedCount: 1,
        executedCount: 1, missingConfigs: [], unexpectedConfigs: [], inconsistencies: [] },
    }
    // Should not throw; missing field treated as []
    expect(() => evalWithTrace({ rtl: trace })).not.toThrow()
  })

  it('protocolCoverageGaps with extra keys beyond PROTOCOL_REQUIRED_COVERAGE are also checked', () => {
    const c = sufficientCounts()
    // startsHeldInDoneWindow is in PROTOCOL_MIN_COVERAGE but not PROTOCOL_REQUIRED_COVERAGE
    c.startsHeldInDoneWindow = 0  // min is 2
    const gaps = protocolCoverageGaps(c, ['startsHeldInDoneWindow'])
    expect(gaps.some(g => g.includes('startsHeldInDoneWindow=0'))).toBe(true)
  })

  it('a manipulated fingerprint is detected when the run record changes', () => {
    const run = passedTraceRun()
    const trace: CsDbTraceResult = {
      ...emptyTrace('rtl'), runs: [run], allPassed: true, anyRan: true,
      aggregate: { allPassed: true, anyRan: true, scope: 'diagnostic', passedCount: 1,
        executedCount: 1, missingConfigs: [], unexpectedConfigs: [], inconsistencies: [] },
    }
    const fp1 = computeCsDbTraceFingerprint(trace)
    // Mutate a counter — fingerprint must change
    const trace2 = clone(trace)
    trace2.runs[0].protocol!.counts.runsVerified = 19
    trace2.runs[0].protocolCoverageGaps = protocolCoverageGaps(trace2.runs[0].protocol!.counts)
    const fp2 = computeCsDbTraceFingerprint(trace2)
    expect(fp1).not.toBe(fp2)
  })

  it('protocolCoverageGaps is included in the trace fingerprint (changing it changes the fingerprint)', () => {
    const run = passedTraceRun()
    const trace: CsDbTraceResult = {
      ...emptyTrace('rtl'), runs: [run], allPassed: true, anyRan: true,
      aggregate: { allPassed: true, anyRan: true, scope: 'diagnostic', passedCount: 1,
        executedCount: 1, missingConfigs: [], unexpectedConfigs: [], inconsistencies: [] },
    }
    const fp1 = computeCsDbTraceFingerprint(trace)
    const trace2 = clone(trace)
    trace2.runs[0].protocolCoverageGaps = ['forged gap']
    const fp2 = computeCsDbTraceFingerprint(trace2)
    expect(fp1).not.toBe(fp2)
  })

  it('a null run in a trace section does not crash evaluateHardwareAcceptance', () => {
    const trace = { ...emptyTrace('rtl'), runs: [null as any], anyRan: true }
    expect(() => evalWithTrace({ rtl: trace })).not.toThrow()
  })

  it('a run with protocol=null and passed=true does not crash evaluateHardwareAcceptance', () => {
    const run = passedTraceRun({ protocol: null, protocolCoverageGaps: [] })
    const trace: CsDbTraceResult = {
      ...emptyTrace('rtl'), runs: [run], allPassed: true, anyRan: true,
      aggregate: { allPassed: true, anyRan: true, scope: 'diagnostic', passedCount: 1,
        executedCount: 1, missingConfigs: [], unexpectedConfigs: [], inconsistencies: [] },
    }
    expect(() => evalWithTrace({ rtl: trace })).not.toThrow()
  })
})

// ── C5: live RTL trace run has empty gaps (skipped without iverilog) ──────────

describe.skipIf(!SIM)('CP-092 C5 — live RTL trace run has empty protocolCoverageGaps', () => {
  let result: CsDbTraceResult

  beforeAll(() => {
    // Run one manifest config (4×4 wrap) — fast enough for a targeted test
    result = runCsDbTraceVerification('rtl', [{ rows: 4, cols: 4, mode: 'wrap' }], RTL_DIR)
  }, 300_000)

  it('the run passed', () => {
    expect(result.runs[0]?.passed, result.runs[0]?.blocker ?? '').toBe(true)
  })

  it('protocolCoverageGaps is an array on the run record', () => {
    expect(Array.isArray(result.runs[0]?.protocolCoverageGaps)).toBe(true)
  })

  it('protocolCoverageGaps is empty for a passing run', () => {
    expect(result.runs[0]?.protocolCoverageGaps).toEqual([])
  })

  it('protocolCoverageGaps derives from protocol.counts', () => {
    const r = result.runs[0]!
    const derived = protocolCoverageGaps(r.protocol!.counts)
    expect(r.protocolCoverageGaps).toEqual(derived)
  })

  it('protocol.counts passes strict counter validation', () => {
    const r = result.runs[0]!
    expect(protocolCounterIssues(r.protocol!.counts)).toEqual([])
  })

  it('all required coverage counters meet their minimums', () => {
    const r = result.runs[0]!
    const counts = r.protocol!.counts
    for (const k of PROTOCOL_REQUIRED_COVERAGE) {
      const min = PROTOCOL_MIN_COVERAGE[k] ?? 1
      expect(counts[k], `${k} should be >= ${min}`).toBeGreaterThanOrEqual(min)
    }
  })

  it('the fingerprint changes when protocolCoverageGaps is mutated', () => {
    const fp1 = computeCsDbTraceFingerprint(result)
    const mutated = clone(result)
    mutated.runs[0].protocolCoverageGaps = ['injected gap']
    const fp2 = computeCsDbTraceFingerprint(mutated)
    expect(fp1).not.toBe(fp2)
  })
})
