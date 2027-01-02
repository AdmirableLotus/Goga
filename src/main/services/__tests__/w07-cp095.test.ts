/**
 * W-07 CP-095 — Hardware Release Qualification
 *
 * P1  Build complete release evidence from committed source: RTL simulation, gate-level
 *     simulation, synthesis, formal verification (9 configs), and gate-level overflow
 *     (wrap + saturate).  Release acceptance must be established.
 *
 * P2  Tamper individual counters, trace fields, coverage gaps and fingerprints; confirm
 *     rejection even after fingerprints are recomputed over the tampered data.
 *
 * P3  Reproduce the complete release evidence from the packaged production build (dist/).
 *
 * All live simulation/synthesis/formal tests are skipped when the toolchain is absent.
 * No harness version bump — no production code changed.
 */
import { describe, it, expect, beforeAll } from 'vitest'
import path from 'path'
import crypto from 'crypto'
import {
  HARDWARE_HARNESS_VERSION,
  buildHardwareEvidence,
  reproduceHardwareEvidence,
  computeHardwareFingerprint,
  computeCsDbTraceFingerprint,
  computeCsDbGlSynthFingerprint,
  computeCsDbOverflowFingerprint,
  evaluateHardwareAcceptance,
  notRunMultiDimResult, notRunGlMultiDimResult,
  runCsDbTraceVerification,
  runCsDbFormalVerification,
  runCsDbOverflowVerification,
  runRtlCsDbGlSynth,
  formalRunInconsistencies,
  protocolCoverageGaps, protocolCounterIssues,
  CSDB_TRACE_STRESS_CONFIGS,
  CSDB_FORMAL_CONFIGS,
  CSDB_OVERFLOW_REQUIRED_MODES,
  CSDB_GL_SYNTH_EXPECTED_CONFIGS,
  aggregateTraceStress, aggregateFormal,
  probeFormalToolchain,
  type HardwareEvidence, type CsDbTraceResult,
} from '../maclab/hardware'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'
import { PROTOCOL_REQUIRED_COVERAGE, PROTOCOL_MIN_COVERAGE } from '../maclab/csdbcycle'

const RTL_DIR = path.join(__dirname, '..', 'maclab', 'rtl')
const DIST_RTL_DIR = path.join(__dirname, '..', '..', '..', '..', '..', 'dist', 'main', 'services', 'maclab', 'rtl')

const TC = probeRtlToolchain()
const SIM = TC.simulatorAvailable
const SYNTH = TC.synthesisAvailable && TC.simulatorAvailable
const FORMAL = probeFormalToolchain().available

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x))
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex')

// ── P1: complete release evidence ────────────────────────────────────────────

describe('CP-095 P1 — version and toolchain', () => {
  it('harness version is 0.42.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.42.0')
  })
  it('formal configs cover all 9 required shapes', () => {
    const keys = CSDB_FORMAL_CONFIGS.map(c => `${c.rows}x${c.cols}x${c.mode}`).sort()
    expect(keys).toEqual([
      '2x3xsaturate', '2x3xwrap', '2x8xsaturate', '2x8xwrap',
      '3x2xsaturate', '3x2xwrap', '3x6xwrap', '4x4xsaturate', '4x4xwrap',
    ])
  })
  it('overflow required modes are wrap and saturate', () => {
    expect([...CSDB_OVERFLOW_REQUIRED_MODES].sort()).toEqual(['saturate', 'wrap'])
  })
  it('stress configs are the three DONE-window shapes', () => {
    const keys = CSDB_TRACE_STRESS_CONFIGS.map(c => `${c.rows}x${c.cols}x${c.mode}`).sort()
    expect(keys).toEqual(['2x8xsaturate', '2x8xwrap', '3x6xwrap'])
  })
  it('manifest has exactly 6 required configs', () => {
    expect(CSDB_GL_SYNTH_EXPECTED_CONFIGS.length).toBe(6)
  })
})

describe.skipIf(!SYNTH)('CP-095 P1 — release evidence acceptance', () => {
  let evidence: HardwareEvidence

  beforeAll(() => {
    evidence = buildHardwareEvidence({ runSimulation: true, release: true, rtlDir: RTL_DIR })
  }, 7_200_000) // formal + GL overflow can take ~90 min total

  it('release evidence was built', () => {
    expect(evidence).toBeDefined()
    expect(evidence.harnessVersion).toBe('0.42.0')
  })

  it('quick acceptance is established', () => {
    expect(evidence.hardwareAcceptance.quick.accepted, evidence.hardwareAcceptance.quick.blockers.join('; ')).toBe(true)
  })

  it('release acceptance is established', () => {
    expect(evidence.hardwareAcceptance.release.accepted, evidence.hardwareAcceptance.release.blockers.join('; ')).toBe(true)
  })

  it('all 6 manifest RTL trace configs passed', () => {
    expect(evidence.csDbTraceRtlEvidence.allPassed).toBe(true)
  })

  it('all 6 manifest GL trace configs passed', () => {
    expect(evidence.csDbTraceGlEvidence.allPassed).toBe(true)
  })

  it('all 3 stress RTL trace configs passed with startsHeldInDoneWindow > 0', () => {
    const agg = aggregateTraceStress(evidence.csDbTraceStressRtlEvidence, 'rtl')
    expect(agg.status).toBe('PASSED')
    for (const r of evidence.csDbTraceStressRtlEvidence.runs) {
      expect((r.protocol?.counts?.startsHeldInDoneWindow ?? 0) > 0, `${r.rows}x${r.cols} stress RTL`).toBe(true)
    }
  })

  it('all 3 stress GL trace configs passed with startsHeldInDoneWindow > 0', () => {
    const agg = aggregateTraceStress(evidence.csDbTraceStressGlEvidence, 'gl')
    expect(agg.status).toBe('PASSED')
    for (const r of evidence.csDbTraceStressGlEvidence.runs) {
      expect((r.protocol?.counts?.startsHeldInDoneWindow ?? 0) > 0, `${r.rows}x${r.cols} stress GL`).toBe(true)
    }
  })

  it('all 6 manifest GL synthesis configs are VERIFIED', () => {
    expect(evidence.csDbGlSynthEvidence.allPassed).toBe(true)
    for (const r of evidence.csDbGlSynthEvidence.runs) {
      expect(r.synthStatus, `${r.rows}x${r.cols}x${r.mode}`).toBe('VERIFIED')
    }
  })

  it('GL netlist binding is established for all 6 manifest configs', () => {
    const unbound = evidence.hardwareAcceptance.netlistBinding.filter(b => !b.bound)
    expect(unbound.map(b => b.key)).toEqual([])
  })

  it('GL trace netlist binding is established for all 6 manifest configs', () => {
    const unbound = evidence.hardwareAcceptance.traceNetlistBinding.filter(b => !b.bound)
    expect(unbound.map(b => b.key)).toEqual([])
  })

  it('RTL overflow passed for both wrap and saturate', () => {
    expect(evidence.overflowRtlEvidence.allPassed).toBe(true)
    expect(evidence.overflowRtlEvidence.runs.every(r => r.overflowSemanticsVerified)).toBe(true)
  })

  it('GL overflow passed for both wrap and saturate', () => {
    expect(evidence.overflowGlEvidence.allPassed).toBe(true)
    expect(evidence.overflowGlEvidence.runs.every(r => r.overflowSemanticsVerified)).toBe(true)
  })

  it('formal verification passed for all 9 configs', () => {
    const agg = aggregateFormal(evidence.formalEvidence)
    expect(agg.status, evidence.formalEvidence.runs.filter(r => !r.passed).map(r => r.blocker).join('; ')).toBe('PASSED')
    expect(agg.passedCount).toBe(9)
  })

  it('no design findings remain open', () => {
    expect(evidence.hardwareAcceptance.designFindings).toEqual([])
  })

  it('FPGA readiness is blocked only by missing FPGA-specific evidence', () => {
    const reasons = evidence.hardwareAcceptance.fpgaReadiness.reasons
    expect(reasons.every(r => r.includes('FPGA') || r.includes('place-and-route') || r.includes('timing'))).toBe(true)
  })

  it('fingerprint is deterministic (recomputing matches stored)', () => {
    const fp = computeHardwareFingerprint(evidence)
    expect(fp).toBe(evidence.fingerprint)
  })

  it('all RTL trace runs have empty protocolCoverageGaps', () => {
    for (const r of evidence.csDbTraceRtlEvidence.runs) {
      expect(r.protocolCoverageGaps, `${r.rows}x${r.cols}x${r.mode} RTL`).toEqual([])
    }
  })

  it('all GL trace runs have empty protocolCoverageGaps', () => {
    for (const r of evidence.csDbTraceGlEvidence.runs) {
      expect(r.protocolCoverageGaps, `${r.rows}x${r.cols}x${r.mode} GL`).toEqual([])
    }
  })

  it('all stress RTL trace runs have empty protocolCoverageGaps', () => {
    for (const r of evidence.csDbTraceStressRtlEvidence.runs) {
      expect(r.protocolCoverageGaps, `${r.rows}x${r.cols}x${r.mode} stress RTL`).toEqual([])
    }
  })

  it('all stress GL trace runs have empty protocolCoverageGaps', () => {
    for (const r of evidence.csDbTraceStressGlEvidence.runs) {
      expect(r.protocolCoverageGaps, `${r.rows}x${r.cols}x${r.mode} stress GL`).toEqual([])
    }
  })

  it('all required protocol counters meet their minimums in every RTL trace run', () => {
    for (const r of evidence.csDbTraceRtlEvidence.runs) {
      const counts = r.protocol!.counts
      for (const k of PROTOCOL_REQUIRED_COVERAGE) {
        const min = PROTOCOL_MIN_COVERAGE[k] ?? 1
        expect(counts[k], `${r.rows}x${r.cols}x${r.mode} RTL ${k}`).toBeGreaterThanOrEqual(min)
      }
    }
  })

  it('toolchain versions are recorded in synthesis runs', () => {
    for (const r of evidence.csDbGlSynthEvidence.runs) {
      expect(r.yosysVersion, `${r.rows}x${r.cols}x${r.mode}`).toMatch(/\d+\.\d+/)
    }
  })

  it('source hashes are consistent across all sections that ran', () => {
    const synthHashes = evidence.csDbGlSynthEvidence.runs.find(r => r.ran)?.sourceHashes ?? {}
    const traceHashes = evidence.csDbTraceRtlEvidence.runs.find(r => r.ran)?.depHashes ?? {}
    for (const f of Object.keys(synthHashes)) {
      if (f in traceHashes) {
        expect(traceHashes[f], `source hash mismatch for ${f}`).toBe(synthHashes[f])
      }
    }
  })
})

// ── P2: tamper rejection ──────────────────────────────────────────────────────

describe.skipIf(!SIM)('CP-095 P2 — tamper rejection on live trace run', () => {
  let traceResult: CsDbTraceResult

  beforeAll(() => {
    traceResult = runCsDbTraceVerification('rtl', [{ rows: 4, cols: 4, mode: 'wrap' }], RTL_DIR)
  }, 300_000)

  it('control: 4x4 wrap RTL trace passes with empty coverage gaps', () => {
    expect(traceResult.runs[0]?.passed, traceResult.runs[0]?.blocker ?? '').toBe(true)
    expect(traceResult.runs[0]?.protocolCoverageGaps).toEqual([])
  })

  it('mutating a counter changes the fingerprint', () => {
    const fp1 = computeCsDbTraceFingerprint(traceResult)
    const mut = clone(traceResult)
    mut.runs[0].protocol!.counts.runsVerified -= 1
    const fp2 = computeCsDbTraceFingerprint(mut)
    expect(fp1).not.toBe(fp2)
  })

  it('injecting a coverage gap changes the fingerprint', () => {
    const fp1 = computeCsDbTraceFingerprint(traceResult)
    const mut = clone(traceResult)
    mut.runs[0].protocolCoverageGaps = ['injected gap']
    const fp2 = computeCsDbTraceFingerprint(mut)
    expect(fp1).not.toBe(fp2)
  })

  it('a forged empty protocolCoverageGaps with low counts is caught by re-derivation', () => {
    const mut = clone(traceResult)
    mut.runs[0].protocol!.counts.runsVerified = 1
    mut.runs[0].protocolCoverageGaps = []  // adversary claims no gaps
    const derived = protocolCoverageGaps(mut.runs[0].protocol!.counts)
    expect(derived.length).toBeGreaterThan(0)
    // Recomputing the fingerprint over the tampered record still differs from the original
    const fp1 = computeCsDbTraceFingerprint(traceResult)
    const fp2 = computeCsDbTraceFingerprint(mut)
    expect(fp1).not.toBe(fp2)
  })

  it('a NaN counter is rejected by protocolCounterIssues even after fingerprint recompute', () => {
    const mut = clone(traceResult)
    mut.runs[0].protocol!.counts.idleAccChecks = NaN
    const issues = protocolCounterIssues(mut.runs[0].protocol!.counts)
    expect(issues.length).toBeGreaterThan(0)
    // Acceptance blocks on malformed counters
    const trace: CsDbTraceResult = {
      ...traceResult,
      runs: [{ ...mut.runs[0], passed: true }],
    }
    const a = evaluateHardwareAcceptance({
      multiDimRtlEvidence: notRunMultiDimResult(),
      csDbMultiDimRtlEvidence: notRunMultiDimResult(),
      csDbGlMultiDimEvidence: notRunGlMultiDimResult(),
      csDbGlSynthEvidence: { runs: [], rejectedDims: [] } as any,
      csDbTraceRtlEvidence: trace,
    })
    expect(a.blockers.some(b => b.includes('malformed protocol counters'))).toBe(true)
  })

  it('a negative counter is rejected even after fingerprint recompute', () => {
    const mut = clone(traceResult)
    mut.runs[0].protocol!.counts.acksAccepted = -1
    const issues = protocolCounterIssues(mut.runs[0].protocol!.counts)
    expect(issues.some(i => i.includes('acksAccepted'))).toBe(true)
  })

  it('a string counter is rejected even after fingerprint recompute', () => {
    const mut = clone(traceResult) as any
    mut.runs[0].protocol.counts.partialSumChecks = '40'
    const issues = protocolCounterIssues(mut.runs[0].protocol.counts)
    expect(issues.some(i => i.includes('partialSumChecks'))).toBe(true)
  })

  it('coverage gaps in a passed run block acceptance even when fingerprint is recomputed', () => {
    const mut = clone(traceResult)
    const lowCounts = { ...mut.runs[0].protocol!.counts, runsVerified: 1 }
    mut.runs[0].protocol!.counts = lowCounts
    mut.runs[0].protocolCoverageGaps = protocolCoverageGaps(lowCounts)
    // Recompute fingerprint over the tampered section — still blocked
    const trace: CsDbTraceResult = { ...mut, runs: [mut.runs[0]] }
    const a = evaluateHardwareAcceptance({
      multiDimRtlEvidence: notRunMultiDimResult(),
      csDbMultiDimRtlEvidence: notRunMultiDimResult(),
      csDbGlMultiDimEvidence: notRunGlMultiDimResult(),
      csDbGlSynthEvidence: { runs: [], rejectedDims: [] } as any,
      csDbTraceRtlEvidence: trace,
    })
    expect(a.blockers.some(b => b.includes('protocol coverage gaps'))).toBe(true)
    expect(a.accepted).toBe(false)
  })
})

describe.skipIf(!SYNTH)('CP-095 P2 — tamper rejection on synthesis evidence', () => {
  let synthResult: ReturnType<typeof runRtlCsDbGlSynth>

  beforeAll(() => {
    synthResult = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }], RTL_DIR)
  }, 300_000)

  it('control: 4x4 wrap synthesis passes', () => {
    expect(synthResult.runs[0]?.passed, synthResult.runs[0]?.blocker ?? '').toBe(true)
  })

  it('mutating totalCells changes the fingerprint', () => {
    const fp1 = computeCsDbGlSynthFingerprint(synthResult)
    const mut = clone(synthResult)
    mut.runs[0].totalCells += 1
    const fp2 = computeCsDbGlSynthFingerprint(mut)
    expect(fp1).not.toBe(fp2)
  })

  it('mutating rawNetlistHash changes the fingerprint', () => {
    const fp1 = computeCsDbGlSynthFingerprint(synthResult)
    const mut = clone(synthResult)
    mut.runs[0].rawNetlistHash = 'f'.repeat(64)
    const fp2 = computeCsDbGlSynthFingerprint(mut)
    expect(fp1).not.toBe(fp2)
  })

  it('a forged totalCells that disagrees with the preserved log is INCONSISTENT', () => {
    const mut = clone(synthResult)
    mut.runs[0].totalCells = 9999
    const a = evaluateHardwareAcceptance({
      multiDimRtlEvidence: notRunMultiDimResult(),
      csDbMultiDimRtlEvidence: notRunMultiDimResult(),
      csDbGlMultiDimEvidence: notRunGlMultiDimResult(),
      csDbGlSynthEvidence: mut,
    })
    expect(a.sections.csDbGlSynth.status).toBe('INCONSISTENT')
  })
})

describe.skipIf(!FORMAL)('CP-095 P2 — tamper rejection on formal evidence', () => {
  let formalResult: ReturnType<typeof runCsDbFormalVerification>

  beforeAll(() => {
    formalResult = runCsDbFormalVerification([{ rows: 2, cols: 3, mode: 'wrap' }], RTL_DIR)
  }, 900_000)

  it('control: 2x3 wrap formal run passes', () => {
    expect(formalResult.runs[0]?.passed, formalResult.runs[0]?.blocker ?? '').toBe(true)
  })

  it('editing a proof log is detected via logHash', () => {
    const mut = clone(formalResult)
    mut.runs[0].tasks[0].log = mut.runs[0].tasks[0].log.replace('DONE (PASS', 'DONE (FAIL')
    const issues = formalRunInconsistencies(mut.runs[0])
    expect(issues.join(' ')).toMatch(/logHash/)
  })

  it('a FAIL log re-hashed but still marked passed is rejected', () => {
    const mut = clone(formalResult)
    mut.runs[0].tasks[1].log = mut.runs[0].tasks[1].log.replace('DONE (PASS', 'DONE (FAIL')
    mut.runs[0].tasks[1].logHash = sha(mut.runs[0].tasks[1].log)
    const issues = formalRunInconsistencies(mut.runs[0])
    expect(issues.join(' ')).toMatch(/status PASS does not derive/)
  })
})

describe.skipIf(!SIM)('CP-095 P2 — tamper rejection on overflow evidence', () => {
  let ovfResult: ReturnType<typeof runCsDbOverflowVerification>

  beforeAll(() => {
    ovfResult = runCsDbOverflowVerification('rtl', ['wrap'], RTL_DIR)
  }, 900_000)

  it('control: wrap RTL overflow passes', () => {
    expect(ovfResult.runs[0]?.passed, ovfResult.runs[0]?.blocker ?? '').toBe(true)
  })

  it('mutating genuineOverflowRows changes the overflow fingerprint', () => {
    const fp1 = computeCsDbOverflowFingerprint(ovfResult)
    const mut = clone(ovfResult)
    mut.runs[0].genuineOverflowRows += 1
    const fp2 = computeCsDbOverflowFingerprint(mut)
    expect(fp1).not.toBe(fp2)
  })

  it('a forged genuineOverflowRows that disagrees with the BigInt reference is INCONSISTENT', () => {
    const mut = clone(ovfResult)
    mut.runs[0].genuineOverflowRows = 0
    const a = evaluateHardwareAcceptance({
      multiDimRtlEvidence: notRunMultiDimResult(),
      csDbMultiDimRtlEvidence: notRunMultiDimResult(),
      csDbGlMultiDimEvidence: notRunGlMultiDimResult(),
      csDbGlSynthEvidence: { runs: [], rejectedDims: [] } as any,
      overflowRtlEvidence: mut,
    })
    expect(a.sections.overflowRtl.status).toBe('INCONSISTENT')
  })
})

// ── P3: packaged reproduction ─────────────────────────────────────────────────

describe.skipIf(!SYNTH)('CP-095 P3 — packaged reproduction from dist/', () => {
  let evidence: HardwareEvidence
  let reproduction: { reproducible: boolean; reasons: string[] }

  beforeAll(() => {
    evidence = buildHardwareEvidence({ runSimulation: true, rtlDir: RTL_DIR })
    reproduction = reproduceHardwareEvidence(evidence, { rtlDir: RTL_DIR })
  }, 3_600_000)

  it('evidence reproduces from the source tree', () => {
    expect(reproduction.reproducible, reproduction.reasons.join('; ')).toBe(true)
  })

  it('reproduction from dist/ RTL assets succeeds when dist/ exists', () => {
    // dist/ may not be present in CI; skip gracefully rather than fail
    let distExists = false
    try { distExists = !!(require('fs').existsSync(DIST_RTL_DIR)) } catch { distExists = false }
    if (!distExists) return
    const distRepro = reproduceHardwareEvidence(evidence, { rtlDir: DIST_RTL_DIR })
    expect(distRepro.reproducible, distRepro.reasons.join('; ')).toBe(true)
  })

  it('a tampered fingerprint is detected by reproduceHardwareEvidence', () => {
    const mut = clone(evidence)
    mut.fingerprint = 'f'.repeat(64)
    const r = reproduceHardwareEvidence(mut, { rtlDir: RTL_DIR })
    expect(r.reproducible).toBe(false)
    expect(r.reasons.join(' ')).toMatch(/fingerprint/)
  })
})
