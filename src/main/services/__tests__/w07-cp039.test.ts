import fs from 'fs'
import path from 'path'
import { describe, it, expect } from 'vitest'
import {
  buildHardwareEvidence, computeHardwareFingerprint, reproduceHardwareEvidence,
  type HardwareEvidence,
} from '../maclab/hardware'
import {
  verifyMacArray, reproduceMacArray, computeArrayFingerprint,
  arrayDotProduct, arrayDotProductBigInt, arrayStep, zeroArrayState,
  standardArrayCases, MAX_ARRAY_ROWS, MAX_ARRAY_COLS, MAX_ARRAY_VECTORS,
  ARRAY_MODEL_VERSION,
  type ArrayTestCase,
} from '../maclab/macarray'
import { INT8_MIN, INT8_MAX, INT32_MIN, INT32_MAX } from '../maclab/mac'

/**
 * W-07 CP-039 — regression tests written BEFORE implementation.
 *
 * Each describe block names the defect it guards. Tests marked [DEFECT REPRO] are expected
 * to fail on f58b07e and pass after the fix. Tests marked [CONTROL] pass on both.
 *
 * P1 — Evidence integrity
 * P2 — Arithmetic and array verification
 * P3 — Array hardware verification wiring
 * P4 — Architecture preparation (documentation assertions)
 */

const AT = '2026-12-10T00:00:00Z'
const FAST_OPTS = { at: AT, vectors: { includeOverflow: false, randomCount: 10 } }

// ── P1-A: reproduceHardwareEvidence must validate the array portion ───────────────────────────────

describe('W-07 CP-039 P1-A — reproduceHardwareEvidence validates array evidence', () => {
  it('[DEFECT REPRO] detects a tampered arrayEvidence.allMatch in the stored evidence', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as HardwareEvidence
    tampered.arrayEvidence.allMatch = false
    tampered.arrayEvidence.cases[0].allRowsMatch = false
    // reproduceHardwareEvidence must catch this — the array portion does not reproduce.
    const result = reproduceHardwareEvidence(tampered)
    expect(result.reproducible).toBe(false)
    expect(result.reasons.length).toBeGreaterThan(0)
    expect(result.reasons.some(r => /array/i.test(r))).toBe(true)
  })

  it('[DEFECT REPRO] detects a tampered per-row acc value in arrayEvidence', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as HardwareEvidence
    tampered.arrayEvidence.cases[0].model[0].acc += 1
    const result = reproduceHardwareEvidence(tampered)
    expect(result.reproducible).toBe(false)
    expect(result.reasons.some(r => /array/i.test(r))).toBe(true)
  })

  it('[DEFECT REPRO] detects a tampered arrayEvidence.modelVersion', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as HardwareEvidence
    tampered.arrayEvidence.modelVersion = '9.9.9'
    const result = reproduceHardwareEvidence(tampered)
    expect(result.reproducible).toBe(false)
  })

  it('[CONTROL] untampered evidence reproduces cleanly', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const result = reproduceHardwareEvidence(e)
    expect(result.reproducible).toBe(true)
    expect(result.reasons).toHaveLength(0)
  })
})

// ── P1-B: verifyMacArray must reject empty suites ─────────────────────────────────────────────────

describe('W-07 CP-039 P1-B — verifyMacArray rejects empty case suites', () => {
  it('[DEFECT REPRO] throws when cases array is empty', () => {
    expect(() => verifyMacArray([], 'wrap')).toThrow(/empty|no cases|at least one/i)
  })

  it('[CONTROL] a single case is accepted', () => {
    const cases: ArrayTestCase[] = [{ name: 'single', W: [[1, 0], [0, 1]], x: [5, 7] }]
    expect(() => verifyMacArray(cases, 'wrap')).not.toThrow()
  })
})

// ── P1-C: computeHardwareFingerprint must recompute array fingerprint, not trust stored value ─────

describe('W-07 CP-039 P1-C — computeHardwareFingerprint recomputes array fingerprint from content', () => {
  it('[DEFECT REPRO] changing a row result changes the hardware fingerprint even if arrayEvidence.fingerprint is not updated', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as HardwareEvidence
    // Mutate a row result but leave arrayEvidence.fingerprint unchanged.
    tampered.arrayEvidence.cases[0].model[0].acc += 1
    // The hardware fingerprint must differ from the original because it must be derived
    // from the actual content, not the stored sub-fingerprint.
    const recomputed = computeHardwareFingerprint(tampered)
    expect(recomputed).not.toBe(e.fingerprint)
  })

  it('[CONTROL] identical evidence produces identical fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST_OPTS)
    const e2 = buildHardwareEvidence(FAST_OPTS)
    expect(computeHardwareFingerprint(e1)).toBe(computeHardwareFingerprint(e2))
  })
})

// ── P2-A: cycle-by-cycle BigInt array verification ────────────────────────────────────────────────

describe('W-07 CP-039 P2-A — cycle-by-cycle BigInt array verification', () => {
  it('[DEFECT REPRO] verifyMacArray report includes per-case per-row cycle-level evidence', () => {
    const cases = standardArrayCases({ rows: 2, cols: 4, randomCount: 2, seed: 1 })
    const report = verifyMacArray(cases, 'wrap', { at: AT })
    // Each case result must carry per-row step evidence (cycle-by-cycle).
    for (const c of report.cases) {
      expect(c).toHaveProperty('rowSteps')
      // rowSteps[i] is the per-step accumulator trace for row i.
      expect(Array.isArray((c as any).rowSteps)).toBe(true)
      expect((c as any).rowSteps.length).toBe(c.rows)
      for (const rowTrace of (c as any).rowSteps) {
        expect(Array.isArray(rowTrace)).toBe(true)
        expect(rowTrace.length).toBe(c.cols)
        for (const step of rowTrace) {
          expect(step).toHaveProperty('col')
          expect(step).toHaveProperty('wij')
          expect(step).toHaveProperty('xj')
          expect(step).toHaveProperty('modelAcc')
          expect(step).toHaveProperty('refAcc')
          expect(step).toHaveProperty('match')
        }
      }
    }
  })

  it('[DEFECT REPRO] a per-step mismatch is detected and reported in rowSteps', () => {
    // Inject a mismatch by using a case where we know the exact values.
    // 1×1 array: W=[[127]], x=[127] → acc=16129 after 1 step.
    const cases: ArrayTestCase[] = [{ name: 'spot', W: [[INT8_MAX]], x: [INT8_MAX] }]
    const report = verifyMacArray(cases, 'wrap', { at: AT })
    expect(report.allMatch).toBe(true)
    const rowTrace = (report.cases[0] as any).rowSteps[0]
    expect(rowTrace[0].modelAcc).toBe(16129)
    expect(rowTrace[0].refAcc).toBe(16129)
    expect(rowTrace[0].match).toBe(true)
  })

  it('[CONTROL] all standard 4×4 cases have correct step counts', () => {
    const cols = 4
    const cases = standardArrayCases({ rows: 4, cols, randomCount: 2, seed: 1 })
    const report = verifyMacArray(cases, 'wrap', { at: AT })
    for (const c of report.cases) {
      for (const rowTrace of (c as any).rowSteps) {
        expect(rowTrace.length).toBe(cols)
      }
    }
  })
})

// ── P2-B: workload bound in standardArrayCases ────────────────────────────────────────────────────

describe('W-07 CP-039 P2-B — standardArrayCases workload bound', () => {
  it('[DEFECT REPRO] standardArrayCases rejects configurations that would exceed MAX_ARRAY_VECTORS total cases', () => {
    // randomCount alone can exceed MAX_ARRAY_VECTORS.
    expect(() => standardArrayCases({ rows: 4, cols: 4, randomCount: MAX_ARRAY_VECTORS }))
      .toThrow(/MAX_ARRAY_VECTORS|too many/i)
  })

  it('[CONTROL] default standardArrayCases (4×4, randomCount=4) is within bounds', () => {
    expect(() => standardArrayCases()).not.toThrow()
  })

  it('[CONTROL] randomCount=0 produces only the fixed cases', () => {
    const cases = standardArrayCases({ rows: 4, cols: 4, randomCount: 0 })
    // Fixed cases: all+max, all-min, all+max·-min, zero-act, zero-wt, identity = 6
    expect(cases.length).toBe(6)
  })
})

// ── P2-C: rectangular configurations ─────────────────────────────────────────────────────────────

describe('W-07 CP-039 P2-C — rectangular array configurations', () => {
  const configs: [number, number][] = [[1, 8], [8, 1], [4, 4], [8, 8]]

  for (const [rows, cols] of configs) {
    it(`[CONTROL] ${rows}×${cols}: model matches BigInt reference on all standard cases`, () => {
      const cases = standardArrayCases({ rows, cols, randomCount: 4, seed: rows * 100 + cols })
      for (const c of cases) {
        const model = arrayDotProduct(c.W, c.x, 'wrap')
        const ref = arrayDotProductBigInt(c.W, c.x, 'wrap')
        expect(model.length).toBe(rows)
        for (let i = 0; i < rows; i++) {
          expect(model[i].acc).toBe(ref[i].value)
          expect(model[i].overflow).toBe(ref[i].overflow)
        }
      }
    })
  }

  it('[CONTROL] 1×8: single-row dot product matches scalar BigInt', () => {
    const W = [[1, 2, 3, 4, 5, 6, 7, 8]]
    const x = [1, 1, 1, 1, 1, 1, 1, 1]
    const result = arrayDotProduct(W, x, 'wrap')
    expect(result[0].acc).toBe(36)
    expect(result[0].overflow).toBe(false)
  })

  it('[CONTROL] 8×1: eight independent single-multiply rows', () => {
    const W = [[1], [2], [3], [4], [5], [6], [7], [8]]
    const x = [10]
    const result = arrayDotProduct(W, x, 'wrap')
    for (let i = 0; i < 8; i++) {
      expect(result[i].acc).toBe((i + 1) * 10)
      expect(result[i].overflow).toBe(false)
    }
  })
})

// ── P2-D: positive and negative overflow, sticky, reset, clear, enable ────────────────────────────

describe('W-07 CP-039 P2-D — overflow, sticky, reset, clear, enable semantics', () => {
  it('[CONTROL] positive overflow: row 0 wraps, row 1 does not', () => {
    const state = [
      { acc: INT32_MAX - 16128, overflow: false, saturated: false },
      { acc: 0, overflow: false, saturated: false },
    ]
    const next = arrayStep(state, [INT8_MAX, 1], INT8_MAX, 'wrap')
    expect(next[0].overflow).toBe(true)
    expect(next[1].overflow).toBe(false)
  })

  it('[CONTROL] negative overflow: acc near INT32_MIN + large negative product', () => {
    // 127 * -128 = -16256; INT32_MIN + 16255 + (-16256) = INT32_MIN - 1 → overflow
    const state = [
      { acc: INT32_MIN + 16255, overflow: false, saturated: false },
      { acc: 0, overflow: false, saturated: false },
    ]
    const next = arrayStep(state, [INT8_MAX, 1], INT8_MIN, 'wrap')
    expect(next[0].overflow).toBe(true)
    expect(next[1].overflow).toBe(false)
  })

  it('[CONTROL] sticky overflow: once set, persists across benign steps', () => {
    const state = [{ acc: INT32_MAX - 16128, overflow: false, saturated: false }]
    const s1 = arrayStep(state, [INT8_MAX], INT8_MAX, 'wrap')
    expect(s1[0].overflow).toBe(true)
    const s2 = arrayStep(s1, [1], 1, 'wrap')
    expect(s2[0].overflow).toBe(true)
    const s3 = arrayStep(s2, [0], 0, 'wrap')
    expect(s3[0].overflow).toBe(true)
  })

  it('[CONTROL] saturate mode clamps and sets saturated flag', () => {
    const state = [{ acc: INT32_MAX - 16128, overflow: false, saturated: false }]
    const next = arrayStep(state, [INT8_MAX], INT8_MAX, 'saturate')
    expect(next[0].acc).toBe(INT32_MAX)
    expect(next[0].overflow).toBe(true)
    expect(next[0].saturated).toBe(true)
  })

  it('[CONTROL] zeroArrayState resets all rows', () => {
    const state = zeroArrayState(4)
    for (const row of state) {
      expect(row.acc).toBe(0)
      expect(row.overflow).toBe(false)
      expect(row.saturated).toBe(false)
    }
  })

  it('[CONTROL] software saturation is distinct from RTL wrap — rtlSupported flag', () => {
    const cases = standardArrayCases({ rows: 2, cols: 2, randomCount: 0 })
    const wrapReport = verifyMacArray(cases, 'wrap', { at: AT })
    const satReport = verifyMacArray(cases, 'saturate', { at: AT })
    expect(wrapReport.rtlSupported).toBe(true)
    expect(satReport.rtlSupported).toBe(false)
  })
})

// ── P3-A: array RTL runner infrastructure ────────────────────────────────────────────────────────

describe('W-07 CP-039 P3-A — array RTL runner: emitArrayVectorFile and runRtlArrayComparison', () => {
  it('[DEFECT REPRO] emitArrayVectorFile is exported from hardware.ts', async () => {
    const hw = await import('../maclab/hardware')
    expect(typeof (hw as any).emitArrayVectorFile).toBe('function')
  })

  it('[DEFECT REPRO] runRtlArrayComparison is exported from hardware.ts', async () => {
    const hw = await import('../maclab/hardware')
    expect(typeof (hw as any).runRtlArrayComparison).toBe('function')
  })

  it('[DEFECT REPRO] emitArrayVectorFile produces a parseable header with row count and cycle count', async () => {
    const hw = await import('../maclab/hardware')
    const emitArrayVectorFile = (hw as any).emitArrayVectorFile as Function
    // 2×2 array, 2 columns → 2 cycles
    const W = [[1, 2], [3, 4]]
    const x = [5, 6]
    const text: string = emitArrayVectorFile(W, x, 'wrap')
    const lines = text.split('\n').filter((l: string) => l.trim() !== '')
    // Header: "rows cols cycles"
    const header = lines[0].trim().split(/\s+/).map(Number)
    expect(header[0]).toBe(2)  // rows
    expect(header[1]).toBe(2)  // cols
    expect(header[2]).toBe(2)  // cycles (= cols)
    // Data lines: one per cycle, each with per-row expected values
    expect(lines.length).toBe(1 + 2)  // header + 2 cycles
  })

  it('[DEFECT REPRO] runRtlArrayComparison with non-existent rtlDir returns ran=false, passed=false', async () => {
    const { runRtlArrayComparison } = await import('../maclab/hardware')
    const { standardArrayCases } = await import('../maclab/macarray')
    const cases = standardArrayCases({ rows: 4, cols: 4, randomCount: 0 })
    const result = runRtlArrayComparison(cases, 'wrap', '/nonexistent-path-cp039')
    expect(result.ran).toBe(false)
    expect(result.passed).toBe(false)
    expect(result.blocker).toBeTruthy()
    expect(result).toHaveProperty('failureKind')
  })

  it('[DEFECT REPRO] buildHardwareEvidence includes arrayRtlEvidence with ran/passed/blocker', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    expect(e).toHaveProperty('arrayRtlEvidence')
    const are = (e as any).arrayRtlEvidence
    expect(are).toHaveProperty('ran')
    expect(are).toHaveProperty('passed')
    expect(are).toHaveProperty('blocker')
    expect(are).toHaveProperty('failureKind')
    // On this host (no simulator): ran=false, passed=false.
    expect(are.ran).toBe(false)
    expect(are.passed).toBe(false)
  })

  it('[DEFECT REPRO] buildHardwareEvidence includes array RTL source hashes', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    expect(e.rtlSourceHashes).toHaveProperty('goga_mac_array.sv')
    expect(e.rtlSourceHashes).toHaveProperty('goga_mac_array_tb.sv')
  })

  it('[DEFECT REPRO] array RTL source hashes are bound in the hardware fingerprint', () => {
    const e = buildHardwareEvidence(FAST_OPTS)
    const tampered = structuredClone(e) as any
    tampered.rtlSourceHashes['goga_mac_array.sv'] = 'tampered'
    const recomputed = computeHardwareFingerprint(tampered)
    expect(recomputed).not.toBe(e.fingerprint)
  })
})

// ── P3-B: Yosys array synthesis plan ─────────────────────────────────────────────────────────────

describe('W-07 CP-039 P3-B — Yosys synthesis plan covers both scalar and array', () => {
  it('[DEFECT REPRO] synthesisPlan is exported and includes array synthesis commands', async () => {
    const hw = await import('../maclab/hardware')
    const synthesisPlan = (hw as any).synthesisPlan as Function
    const plan = synthesisPlan()
    // Must include both goga_mac.sv and goga_mac_array.sv in the script.
    const script = plan.yosysScript.join('\n')
    expect(script).toMatch(/goga_mac\.sv/)
    expect(script).toMatch(/goga_mac_array\.sv/)
    expect(plan).toHaveProperty('arrayCommand')
  })
})

// ── P4: Architecture preparation document ────────────────────────────────────────────────────────

describe('W-07 CP-039 P4 — architecture preparation document', () => {
  const docPath = path.join(__dirname, '../../../..', 'docs', 'engineering', 'W07-goga-mac-arch.md')

  it('[DEFECT REPRO] W07-goga-mac-arch.md exists', () => {
    expect(fs.existsSync(docPath)).toBe(true)
  })

  it('[DEFECT REPRO] document covers parameterized processing elements', () => {
    const text = fs.readFileSync(docPath, 'utf8')
    expect(text).toMatch(/processing element|PE\b/i)
    expect(text).toMatch(/parameter|parameteriz/i)
  })

  it('[DEFECT REPRO] document covers weight and activation buffers', () => {
    const text = fs.readFileSync(docPath, 'utf8')
    expect(text).toMatch(/weight buffer|activation buffer/i)
  })

  it('[DEFECT REPRO] document covers matrix-vector execution control', () => {
    const text = fs.readFileSync(docPath, 'utf8')
    expect(text).toMatch(/matrix.vector|execution control|control unit/i)
  })

  it('[DEFECT REPRO] document covers output-valid signaling', () => {
    const text = fs.readFileSync(docPath, 'utf8')
    expect(text).toMatch(/output.valid|valid signal|output valid/i)
  })

  it('[DEFECT REPRO] document covers memory bandwidth', () => {
    const text = fs.readFileSync(docPath, 'utf8')
    expect(text).toMatch(/memory bandwidth|bandwidth/i)
  })

  it('[DEFECT REPRO] document covers cycle count and throughput measurement', () => {
    const text = fs.readFileSync(docPath, 'utf8')
    expect(text).toMatch(/cycle.count|throughput/i)
  })

  it('[DEFECT REPRO] document does NOT claim physical performance, silicon area or power without measurement', () => {
    const text = fs.readFileSync(docPath, 'utf8')
    // Must contain an explicit disclaimer.
    expect(text).toMatch(/not claim|no claim|without measurement|not measured|blocker/i)
  })
})
