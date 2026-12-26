/**
 * W-07 CP-088 — complete hardware evidence acceptance and fabrication prevention.
 *
 * P1  runner aggregation derives from actual run records; manifest-complete allPassed
 * P2  deep-frozen authoritative manifest; validation; reproduction uses the full manifest
 * P3  exact RTL verification: counts, dims, mode, row values, ovf flags, measured clock events
 * P4  synthesis + GL: all six configs on the installed toolchain, structural checks,
 *     GL simulation bound to the exact synthesized netlist, stable fingerprints, logs separate
 * P5  regression evidence lives in w07-cp088-regression.test.ts / w07-cp088-blocked.test.ts
 *
 * Genuine-execution tests run only when Icarus Verilog + Yosys are installed; when they are
 * absent those tests skip and NO acceptance is claimed.
 */

import { describe, it, expect, beforeAll } from 'vitest'
import crypto from 'crypto'
import {
  HARDWARE_HARNESS_VERSION,
  CSDB_GL_SYNTH_EXPECTED_CONFIGS,
  buildHardwareEvidence,
  computeHardwareFingerprint,
  reproduceHardwareEvidence,
  runRtlDoubleBufferMultiDim,
  runRtlCsDbMultiDim,
  runRtlCsDbGlMultiDim,
  runRtlCsDbGlSynth,
  reproduceCsDbGlSynthEvidence,
  computeMultiDimRtlFingerprint,
  computeCsDbGlMultiDimFingerprint,
  computeCsDbGlSynthFingerprint,
  evaluateHardwareAcceptance,
  buildCsDbGlSynthScript,
  type MultiDimRtlResult,
  type CsDbGlMultiDimResult,
  type CsDbGlSynthResult,
} from '../maclab/hardware'
import {
  HW_REQUIRED_CONFIGS, HW_REQUIRED_KEYS, HW_MANIFEST_VERSION,
  validateHwConfig, validateRunData, screenConfigs, aggregateHwRuns, verifyManifestIntegrity,
  manifestConfigsWithRuns, referenceRowOutputs, verifyVecTbOutput, hwConfigKey,
} from '../maclab/hwmanifest'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'

const tc = probeRtlToolchain()
const SIM = tc.simulatorAvailable
const SYNTH = tc.synthesisAvailable
const BOTH = SIM && SYNTH
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex')
const AT = '2026-12-23T00:00:00.000Z'

// ── version ─────────────────────────────────────────────────────────────────────

describe('CP-088 version', () => {
  it('HARDWARE_HARNESS_VERSION is 0.39.0', () => { expect(HARDWARE_HARNESS_VERSION).toBe('0.39.0') })
})

// ── P2: manifest ────────────────────────────────────────────────────────────────

describe('CP-088 P2 authoritative manifest', () => {
  it('has exactly the six required configs, all distinct', () => {
    expect(HW_REQUIRED_KEYS).toEqual(['4x4xwrap', '2x3xwrap', '3x2xwrap', '4x4xsaturate', '2x3xsaturate', '3x2xsaturate'])
  })
  it('CSDB_GL_SYNTH_EXPECTED_CONFIGS is the same deep-frozen manifest', () => {
    expect(CSDB_GL_SYNTH_EXPECTED_CONFIGS).toBe(HW_REQUIRED_CONFIGS)
    expect(Object.isFrozen(HW_REQUIRED_KEYS)).toBe(true)
  })
  it('verifyManifestIntegrity reports no problems', () => { expect(verifyManifestIntegrity()).toEqual([]) })
  it('every manifest entry passes dimension + mode validation', () => {
    for (const c of HW_REQUIRED_CONFIGS) expect(validateHwConfig(c)).toBeNull()
  })
  it.each([
    [{ rows: 0, cols: 2, mode: 'wrap' }], [{ rows: 9, cols: 2, mode: 'wrap' }],
    [{ rows: 2.5, cols: 2, mode: 'wrap' }], [{ rows: NaN, cols: 2, mode: 'wrap' }],
    [{ rows: 2, cols: 0, mode: 'wrap' }], [{ rows: 2, cols: '3', mode: 'wrap' }],
    [{ rows: 2, cols: 3, mode: 'clamp' }], [{ rows: 2, cols: 3, mode: undefined }],
  ])('rejects invalid config %j', (c) => { expect(validateHwConfig(c as any)).not.toBeNull() })
  it('manifest stimulus has native dimensions for every config and is deterministic', () => {
    const a = manifestConfigsWithRuns(), b = manifestConfigsWithRuns()
    expect(JSON.stringify(a)).toBe(JSON.stringify(b))
    for (const c of a) expect(validateRunData(c.rows, c.cols, c.runs)).toBeNull()
  })
  it('manifestConfigsWithRuns returns fresh copies (mutation cannot leak into the manifest)', () => {
    const a = manifestConfigsWithRuns(); a[0].runs[0].W[0][0] = 99; a[0].rows = 1
    expect(manifestConfigsWithRuns()[0].rows).toBe(4)
    expect(manifestConfigsWithRuns()[0].runs[0].W[0][0]).not.toBe(99)
  })
  it('screenConfigs keeps the first of duplicates and rejects mismatched data', () => {
    const m = manifestConfigsWithRuns()
    const { accepted, rejectedDims } = screenConfigs([m[1], m[1], { ...m[0], runs: m[1].runs }], true)
    expect(accepted).toHaveLength(1)
    expect(rejectedDims.map(r => r.reason)).toEqual([expect.stringMatching(/duplicate/), expect.stringMatching(/weight rows/)])
  })
})

// ── P1: aggregation from run records ────────────────────────────────────────────

function rec(key: string, o: Partial<{ ran: boolean; passed: boolean; blocker: string | null; failureKind: string | null }> = {}) {
  const [rows, cols, mode] = key.split('x')
  return { rows: Number(rows), cols: Number(cols), mode, ran: true, passed: true, blocker: null, failureKind: null, ...o }
}
const allPass = () => HW_REQUIRED_KEYS.map(k => rec(k))

describe('CP-088 P1 aggregate is derived from run records', () => {
  it('empty collection → EMPTY, allPassed=false', () => {
    const a = aggregateHwRuns([], [])
    expect(a).toMatchObject({ status: 'EMPTY', allPassed: false, anyRan: false, scope: 'diagnostic' })
    expect(a.missingConfigs).toEqual([...HW_REQUIRED_KEYS])
  })
  it('six consistent passes → PASSED, allPassed=true, acceptance scope', () => {
    expect(aggregateHwRuns(allPass(), [])).toMatchObject({ status: 'PASSED', allPassed: true, scope: 'acceptance', passedCount: 6 })
  })
  it('all six blocked → BLOCKED, allPassed=false', () => {
    const runs = HW_REQUIRED_KEYS.map(k => rec(k, { ran: false, passed: false, blocker: 'x', failureKind: 'toolchain-missing' }))
    expect(aggregateHwRuns(runs, [])).toMatchObject({ status: 'BLOCKED', allPassed: false, anyRan: false })
  })
  it('five passed, one blocked → BLOCKED', () => {
    const runs = allPass(); runs[5] = rec(HW_REQUIRED_KEYS[5], { ran: false, passed: false, blocker: 'x', failureKind: 'toolchain-missing' })
    expect(aggregateHwRuns(runs, [])).toMatchObject({ status: 'BLOCKED', allPassed: false })
  })
  it('one failed → FAILED', () => {
    const runs = allPass(); runs[2] = rec(HW_REQUIRED_KEYS[2], { passed: false, blocker: 'mismatch', failureKind: 'runtime-error' })
    expect(aggregateHwRuns(runs, [])).toMatchObject({ status: 'FAILED', allPassed: false })
  })
  it('compile error (did not simulate) → FAILED, not BLOCKED', () => {
    const runs = allPass(); runs[0] = rec(HW_REQUIRED_KEYS[0], { ran: false, passed: false, blocker: 'iverilog', failureKind: 'compile-error' })
    expect(aggregateHwRuns(runs, []).status).toBe('FAILED')
  })
  it('missing config → INCOMPLETE, diagnostic, allPassed=false', () => {
    const a = aggregateHwRuns(allPass().slice(0, 5), [])
    expect(a).toMatchObject({ status: 'INCOMPLETE', scope: 'diagnostic', allPassed: false, missingConfigs: [HW_REQUIRED_KEYS[5]] })
  })
  it('duplicate config → INCONSISTENT', () => {
    const a = aggregateHwRuns([...allPass(), rec(HW_REQUIRED_KEYS[0])], [])
    expect(a).toMatchObject({ status: 'INCONSISTENT', allPassed: false, duplicateConfigs: [HW_REQUIRED_KEYS[0]] })
  })
  it('unexpected extra config → diagnostic, allPassed=false', () => {
    const a = aggregateHwRuns([...allPass(), rec('1x1xwrap')], [])
    expect(a).toMatchObject({ scope: 'diagnostic', allPassed: false, unexpectedConfigs: ['1x1xwrap'] })
  })
  it('any rejected config → diagnostic, allPassed=false', () => {
    expect(aggregateHwRuns(allPass(), [{ rows: 0, cols: 0, reason: 'bad' }])).toMatchObject({ scope: 'diagnostic', allPassed: false })
  })
  it('passed=true with ran=false → INCONSISTENT', () => {
    const runs = allPass(); runs[1] = rec(HW_REQUIRED_KEYS[1], { ran: false })
    expect(aggregateHwRuns(runs, [])).toMatchObject({ status: 'INCONSISTENT', allPassed: false })
  })
  it('passed=true with a blocker → INCONSISTENT', () => {
    const runs = allPass(); runs[1] = rec(HW_REQUIRED_KEYS[1], { blocker: 'oops' })
    expect(aggregateHwRuns(runs, []).status).toBe('INCONSISTENT')
  })
  it('per-run inconsistency hook is applied', () => {
    expect(aggregateHwRuns(allPass(), [], () => ['bad row count']).status).toBe('INCONSISTENT')
  })
})

// ── P3: exact testbench output verification (unit) ──────────────────────────────

function genuineOutput(rows: number, runs: Array<Array<{ acc: number; ovf: number }>>, sat: 0 | 1, cols = 3): string {
  const lines: string[] = []
  let edge = 10
  runs.forEach((rr, i) => {
    lines.push(`RUN_TIMING: run=${i} start_edge=${edge} capture_edge=${edge + 6}`)
    rr.forEach((v, r) => lines.push(`ROW_RESULT: run=${i} row=${r} acc=${v.acc} ovf=${v.ovf}`))
    edge += 9
  })
  lines.push(`CLOCK_EDGES: ${edge + 4}`, `FREE_CYC: ${edge + 4}`, 'OVERLAP_CYCLES: 3',
    `TB_PARAMS: rows=${rows} cols=${cols} saturate=${sat}`,
    `PASS: DOUBLE_BUFFER_VEC ${runs.length} runs, ${runs.length * rows} row-comparisons`, 'DOUBLE_BUFFER_VEC: complete')
  return lines.join('\n')
}

describe('CP-088 P3 verifyVecTbOutput', () => {
  const cfg = manifestConfigsWithRuns()[1] // 2x3 wrap
  const expected = referenceRowOutputs(cfg.runs, 'wrap')
  const p = { rows: 2, cols: 3, saturate: 0 as const, expected }
  const good = genuineOutput(2, expected, 0)

  it('accepts a complete, exact output', () => {
    const v = verifyVecTbOutput(good, p)
    expect(v.reasons).toEqual([])
    expect(v.ok).toBe(true)
    expect(v.rowResults).toHaveLength(expected.length * 2)
    expect(v.runTiming.every(t => t.latency === 6)).toBe(true)
  })
  it('rejects a wrong accumulator value', () => {
    const bad = good.replace(/ROW_RESULT: run=0 row=1 acc=(-?\d+)/, (_, a) => `ROW_RESULT: run=0 row=1 acc=${Number(a) + 1}`)
    expect(verifyVecTbOutput(bad, p).ok).toBe(false)
  })
  it('rejects a wrong overflow flag', () => {
    const bad = good.replace('ROW_RESULT: run=1 row=0 acc=', 'ROW_RESULT: run=1 row=0 acc=').replace(/(ROW_RESULT: run=1 row=0 acc=-?\d+) ovf=0/, '$1 ovf=1')
    expect(verifyVecTbOutput(bad, p).ok).toBe(false)
  })
  it('rejects a missing ROW_RESULT line', () => {
    expect(verifyVecTbOutput(good.replace(/ROW_RESULT: run=2 row=1[^\n]*\n/, ''), p).ok).toBe(false)
  })
  it('rejects a duplicated ROW_RESULT line', () => {
    const dup = good.replace(/(ROW_RESULT: run=0 row=0[^\n]*\n)/, '$1$1')
    expect(verifyVecTbOutput(dup, p).ok).toBe(false)
  })
  it('rejects incorrect run / row-comparison counts in the PASS summary', () => {
    expect(verifyVecTbOutput(good.replace(/PASS: DOUBLE_BUFFER_VEC \d+ runs, \d+/, 'PASS: DOUBLE_BUFFER_VEC 1 runs, 2'), p).ok).toBe(false)
  })
  it('rejects a second PASS summary', () => {
    expect(verifyVecTbOutput(good + '\n' + good.split('\n').find(l => l.startsWith('PASS'))!, p).ok).toBe(false)
  })
  it('rejects stray PASS text (misleading PASS)', () => {
    expect(verifyVecTbOutput(good + '\nNOTE: PASS assumed', p).ok).toBe(false)
  })
  it('rejects FAIL anywhere in the output', () => {
    expect(verifyVecTbOutput(good + '\nFAIL: something', p).ok).toBe(false)
  })
  it('rejects TB_PARAMS that disagree with the configuration (dims or mode)', () => {
    expect(verifyVecTbOutput(good.replace('saturate=0', 'saturate=1'), p).ok).toBe(false)
    expect(verifyVecTbOutput(good.replace('rows=2 cols=3', 'rows=3 cols=2'), p).ok).toBe(false)
  })
  it('rejects missing measured clock events', () => {
    expect(verifyVecTbOutput(good.replace(/CLOCK_EDGES: \d+\n/, ''), p).ok).toBe(false)
    expect(verifyVecTbOutput(good.replace(/RUN_TIMING: run=1[^\n]*\n/, ''), p).ok).toBe(false)
    expect(verifyVecTbOutput(good.replace(/OVERLAP_CYCLES: \d+\n/, ''), p).ok).toBe(false)
  })
  it('rejects a DUT free_cyc that disagrees with the testbench edge count', () => {
    expect(verifyVecTbOutput(good.replace(/FREE_CYC: (\d+)/, (_, n) => `FREE_CYC: ${Number(n) + 1}`), p).ok).toBe(false)
  })
  it('rejects capture before start', () => {
    expect(verifyVecTbOutput(good.replace(/run=0 start_edge=10 capture_edge=16/, 'run=0 start_edge=10 capture_edge=9'), p).ok).toBe(false)
  })
  it('rejects a missing completion marker and empty output', () => {
    expect(verifyVecTbOutput(good.replace('DOUBLE_BUFFER_VEC: complete', ''), p).ok).toBe(false)
    expect(verifyVecTbOutput('', p).ok).toBe(false)
  })
})

// ── not-run evidence: honest, never acceptance ──────────────────────────────────

describe('CP-088 not-run evidence', () => {
  let e: ReturnType<typeof buildHardwareEvidence>
  beforeAll(() => { e = buildHardwareEvidence({ at: AT }) })
  it('hardwareAcceptance.accepted=false with blockers for every section', () => {
    expect(e.hardwareAcceptance.accepted).toBe(false)
    expect(e.hardwareAcceptance.blockers.length).toBeGreaterThanOrEqual(5)
    for (const s of Object.values(e.hardwareAcceptance.sections)) expect(s.status).toBe('EMPTY')
    expect(e.hardwareAcceptance.netlistBinding.every(b => !b.bound)).toBe(true)
  })
  it('not-run sections carry derived aggregates and the manifest version', () => {
    for (const s of [e.multiDimRtlEvidence, e.csDbMultiDimRtlEvidence, e.csDbGlMultiDimEvidence, e.csDbGlSynthEvidence]) {
      expect(s.allPassed).toBe(false); expect(s.anyRan).toBe(false)
      expect(s.aggregate.status).toBe('EMPTY'); expect(s.manifestVersion).toBe(HW_MANIFEST_VERSION)
    }
  })
  it('honest not-run evidence reproduces', () => {
    expect(reproduceHardwareEvidence(e).reasons).toEqual([])
  })
  it('a fabricated hardwareAcceptance.accepted=true (fingerprint recomputed) is detected', () => {
    const t = structuredClone(e)
    t.hardwareAcceptance.accepted = true; t.hardwareAcceptance.blockers = []
    t.fingerprint = computeHardwareFingerprint(t)
    const r = reproduceHardwareEvidence(t)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.join('\n')).toMatch(/hardwareAcceptance does not derive/)
  })
  it('a stored aggregate that does not derive from its runs is detected', () => {
    const t = structuredClone(e)
    t.csDbMultiDimRtlEvidence.aggregate.status = 'PASSED'
    t.fingerprint = computeHardwareFingerprint(t)
    expect(reproduceHardwareEvidence(t).reasons.join('\n')).toMatch(/csDbMultiDimRtlEvidence\.aggregate\.status does not derive/)
  })
  it('evidence lacking the derived aggregate (legacy shape) is not reproducible', () => {
    const t = structuredClone(e)
    delete (t.multiDimRtlEvidence as any).aggregate
    t.fingerprint = computeHardwareFingerprint(t)
    expect(reproduceHardwareEvidence(t).reproducible).toBe(false)
  })
})

// ── genuine execution on the installed toolchain (all six configs) ──────────────

describe.runIf(SIM)('CP-088 P3 genuine RTL multi-dim (full manifest)', () => {
  let db: MultiDimRtlResult, csdb: MultiDimRtlResult
  beforeAll(() => {
    db = runRtlDoubleBufferMultiDim(manifestConfigsWithRuns())
    csdb = runRtlCsDbMultiDim(manifestConfigsWithRuns())
  }, 600_000)

  it('double-buffer RTL: all six configs executed and PASSED', () => {
    expect(db.runs.map(r => r.blocker)).toEqual(HW_REQUIRED_KEYS.map(() => null))
    expect(db.aggregate).toMatchObject({ status: 'PASSED', scope: 'acceptance', executedCount: 6, passedCount: 6 })
    expect(db.allPassed).toBe(true)
  })
  it('CsDb RTL: all six configs executed and PASSED', () => {
    expect(csdb.aggregate.status).toBe('PASSED'); expect(csdb.allPassed).toBe(true)
  })
  it('every run verifies every row value and overflow flag against the BigInt reference', () => {
    const m = manifestConfigsWithRuns()
    for (const r of db.runs) {
      const cfg = m.find(c => hwConfigKey(c) === hwConfigKey(r))!
      const exp = referenceRowOutputs(cfg.runs, cfg.mode)
      expect(r.runsAttempted).toBe(cfg.runs.length)
      expect(r.reportedRuns).toBe(cfg.runs.length)
      expect(r.rowComparisons).toBe(cfg.runs.length * cfg.rows)
      expect(r.rowResults).toEqual(exp.flatMap((rows, run) => rows.map((v, row) => ({ run, row, acc: v.acc, ovf: v.ovf }))))
      expect(r.tbParams).toBe(`TB_PARAMS: rows=${cfg.rows} cols=${cfg.cols} saturate=${cfg.mode === 'saturate' ? 1 : 0}`)
    }
  })
  it('timing is measured: TB edge count equals the DUT free_cyc counter; latencies are positive', () => {
    for (const r of db.runs) {
      expect(r.clockEdges).toBeGreaterThan(0)
      expect(r.freeCyc).toBe(r.clockEdges)
      expect(r.runTiming).toHaveLength(r.runsAttempted)
      for (const t of r.runTiming) expect(t.latency).toBeGreaterThan(0)
    }
  })
  it('measured clock edges scale with the configuration (not a shared constant)', () => {
    expect(new Set(db.runs.map(r => r.clockEdges)).size).toBeGreaterThan(1)
  })
  it('logs are preserved with matching hashes and excluded from the section fingerprint', () => {
    for (const r of db.runs) expect(r.simLogHash).toBe(sha(r.simLog))
    const t = structuredClone(db)
    t.runs[0].simLog += '\nextra'; t.runs[0].simLogHash = sha(t.runs[0].simLog)
    expect(computeMultiDimRtlFingerprint(t)).toBe(computeMultiDimRtlFingerprint(db))
  })
  it('the section fingerprint binds stable result fields', () => {
    const t = structuredClone(db); t.runs[3].rowResults[0].acc += 1
    expect(computeMultiDimRtlFingerprint(t)).not.toBe(computeMultiDimRtlFingerprint(db))
    const u = structuredClone(db); u.runs[0].depHashes['goga_mac.sv'] = '0'.repeat(64)
    expect(computeMultiDimRtlFingerprint(u)).not.toBe(computeMultiDimRtlFingerprint(db))
  })
  it('re-execution is deterministic (identical stable fingerprint)', () => {
    expect(computeMultiDimRtlFingerprint(runRtlDoubleBufferMultiDim(manifestConfigsWithRuns()))).toBe(computeMultiDimRtlFingerprint(db))
  }, 600_000)
  it('a partial (diagnostic) run stays separate from acceptance', () => {
    const part = runRtlDoubleBufferMultiDim(manifestConfigsWithRuns().slice(0, 2))
    expect(part.aggregate).toMatchObject({ scope: 'diagnostic', status: 'INCOMPLETE', passedCount: 2 })
    expect(part.allPassed).toBe(false)
  }, 600_000)
})

describe.runIf(BOTH)('CP-088 P4 genuine synthesis + gate-level (full manifest)', () => {
  let gl: CsDbGlMultiDimResult, synth: CsDbGlSynthResult
  beforeAll(() => {
    gl = runRtlCsDbGlMultiDim(manifestConfigsWithRuns())
    synth = runRtlCsDbGlSynth(HW_REQUIRED_CONFIGS.map(c => ({ ...c })))
  }, 900_000)

  it('GL synthesis: all six VERIFIED with clean structural checks', () => {
    expect(synth.aggregate).toMatchObject({ status: 'PASSED', scope: 'acceptance' })
    expect(synth.allPassed).toBe(true); expect(synth.allConfigsPresent).toBe(true)
    for (const r of synth.runs) {
      expect(r.synthStatus).toBe('VERIFIED'); expect(r.checkPassed).toBe(true)
      expect(r.exitCode).toBe(0); expect(r.totalCells).toBeGreaterThan(0)
      expect(r.synthScript).toBe(buildCsDbGlSynthScript(r.rows, r.cols, r.mode === 'saturate' ? 1 : 0))
      expect(r.synthScriptHash).toBe(sha(r.synthScript))
      expect(r.synthLogHash).toBe(sha(r.synthLog))
      // CP-088: a real tool version is bound (previously the banner "--" was captured).
      expect(r.yosysVersion).toMatch(/^\d+\.\d+/)
    }
  })
  it('GL simulation: all six configs PASSED exact verification on the synthesized netlist', () => {
    expect(gl.runs.map(r => r.blocker)).toEqual(HW_REQUIRED_KEYS.map(() => null))
    expect(gl.aggregate).toMatchObject({ status: 'PASSED', scope: 'acceptance' })
    for (const r of gl.runs) {
      expect(r.checkPassed).toBe(true)
      expect(r.compiledNetlistHash).toBe(r.glNetlistHash)
      expect(r.freeCyc).toBe(r.clockEdges)
    }
  })
  it('GL simulation used exactly the netlist covered by the synthesis evidence', () => {
    for (const key of HW_REQUIRED_KEYS) {
      const s = synth.runs.find(r => hwConfigKey(r) === key)!
      const g = gl.runs.find(r => hwConfigKey(r) === key)!
      expect(g.glNetlistHash).toBe(s.rawNetlistHash)
      expect(g.normalizedStructuralHash).toBe(s.normalizedStructuralHash)
      expect(g.depHashes).toEqual(s.sourceHashes)
    }
  })
  it('GL and RTL produce identical row results for every config', () => {
    const rtl = runRtlDoubleBufferMultiDim(manifestConfigsWithRuns())
    for (const g of gl.runs) expect(g.rowResults).toEqual(rtl.runs.find(r => hwConfigKey(r) === hwConfigKey(g))!.rowResults)
  }, 600_000)
  it('the GL fingerprint binds netlist hashes but not logs', () => {
    const t = structuredClone(gl); t.runs[0].synthLog += 'x'; t.runs[0].synthLogHash = sha(t.runs[0].synthLog)
    expect(computeCsDbGlMultiDimFingerprint(t)).toBe(computeCsDbGlMultiDimFingerprint(gl))
    const u = structuredClone(gl); u.runs[0].glNetlistHash = 'a'.repeat(64)
    expect(computeCsDbGlMultiDimFingerprint(u)).not.toBe(computeCsDbGlMultiDimFingerprint(gl))
  })
  it('complete synthesis evidence reproduces against the full manifest', () => {
    const r = reproduceCsDbGlSynthEvidence(synth)
    expect(r.reasons).toEqual([]); expect(r.reproducible).toBe(true)
  }, 300_000)
  it('tampered synthesis cell count (fingerprint-consistent) does not reproduce', () => {
    const t = structuredClone(synth); t.runs[2].totalCells += 1
    expect(reproduceCsDbGlSynthEvidence(t).reproducible).toBe(false)
  }, 300_000)
  it('dropping a config from complete synthesis evidence does not reproduce', () => {
    const t = structuredClone(synth); t.runs.pop()
    expect(reproduceCsDbGlSynthEvidence(t).reproducible).toBe(false)
  }, 300_000)
  it('acceptance breaks when one GL netlist hash does not match the synthesis evidence', () => {
    const rtl = runRtlDoubleBufferMultiDim(manifestConfigsWithRuns())
    const sections = { multiDimRtlEvidence: rtl, csDbMultiDimRtlEvidence: rtl, csDbGlMultiDimEvidence: structuredClone(gl), csDbGlSynthEvidence: synth }
    // CP-089: acceptance now also requires the trace and overflow sections (not supplied here), so
    // this test checks the four CP-088 sections and the binding directly.
    const before = evaluateHardwareAcceptance(sections)
    for (const k of ['multiDimRtl', 'csDbMultiDimRtl', 'csDbGlMultiDim', 'csDbGlSynth'] as const) expect(before.sections[k].status).toBe('PASSED')
    expect(before.netlistBinding.every(b => b.bound)).toBe(true)
    expect(before.blockers.some(b => /GL netlist binding/.test(b))).toBe(false)
    sections.csDbGlMultiDimEvidence.runs[4].glNetlistHash = 'b'.repeat(64)
    const a = evaluateHardwareAcceptance(sections)
    expect(a.accepted).toBe(false)
    expect(a.netlistBinding.find(b => b.key === HW_REQUIRED_KEYS[4])!.bound).toBe(false)
    expect(a.blockers.some(b => /GL netlist binding not established/.test(b))).toBe(true)
  }, 600_000)
  it('synthesis fingerprint excludes the log', () => {
    const t = structuredClone(synth); t.runs[0].synthLog += 'x'; t.runs[0].synthLogHash = sha(t.runs[0].synthLog)
    expect(computeCsDbGlSynthFingerprint(t)).toBe(computeCsDbGlSynthFingerprint(synth))
  })
})

describe.runIf(BOTH)('CP-088 full hardware evidence acceptance (runSimulation)', () => {
  let e: ReturnType<typeof buildHardwareEvidence>
  beforeAll(() => { e = buildHardwareEvidence({ at: AT, runSimulation: true }) }, 1_800_000)

  it('all four sections executed all six configs and PASSED', () => {
    // CP-089 adds csDbTraceRtl/csDbTraceGl (six configs) and overflowRtl (two modes);
    // CP-090 adds csDbTraceStressRtl (three stress shapes); CP-091 adds csDbTraceStressGl (same three).
    const expected = (name: string) => (name === 'overflowRtl' ? 2 : /^csDbTraceStress/.test(name) ? 3 : 6)
    for (const [name, s] of Object.entries(e.hardwareAcceptance.sections))
      expect({ name, status: s.status, passed: s.passedCount }).toEqual({ name, status: 'PASSED', passed: expected(name) })
  })
  it('every GL netlist is bound to the synthesis evidence', () => {
    expect(e.hardwareAcceptance.netlistBinding.every(b => b.bound)).toBe(true)
  })
  it('hardware acceptance is granted with no blockers', () => {
    expect(e.hardwareAcceptance.blockers).toEqual([])
    expect(e.hardwareAcceptance.accepted).toBe(true)
  })
  it('the complete evidence reproduces (full manifest re-executed)', () => {
    expect(reproduceHardwareEvidence(e).reasons).toEqual([])
  }, 1_800_000)
  it('altered GL row result (fingerprint recomputed) is detected', () => {
    const t = structuredClone(e)
    t.csDbGlMultiDimEvidence.runs[1].rowResults[0].acc += 1
    t.fingerprint = computeHardwareFingerprint(t)
    expect(reproduceHardwareEvidence(t).reproducible).toBe(false)
  }, 1_800_000)
})
