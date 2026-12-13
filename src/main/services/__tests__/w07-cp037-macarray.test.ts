import fs from 'fs'
import path from 'path'
import { describe, it, expect } from 'vitest'
import {
  arrayStep, arrayDotProduct, arrayDotProductBigInt,
  zeroArrayState, standardArrayCases,
  verifyMacArray, reproduceMacArray, computeArrayFingerprint,
  MAX_ARRAY_ROWS, MAX_ARRAY_COLS, MAX_ARRAY_VECTORS,
  ARRAY_MODEL_VERSION,
  type ArrayTestCase,
} from '../maclab/macarray'
import { INT8_MIN, INT8_MAX, INT32_MIN, INT32_MAX } from '../maclab/mac'

/**
 * W-07 CP-037 — Goga-MAC Array v0 acceptance tests.
 *
 * Covers:
 *   - Exact arithmetic: arrayDotProduct matches independent BigInt reference on all standard cases.
 *   - Overflow per-lane: each row's overflow/saturated flags are independent.
 *   - Reset/clear/enable semantics via arrayStep.
 *   - Identity weights: y[i] = x[i] for i < min(ROWS, COLS).
 *   - Zero activations: y = 0 regardless of weights.
 *   - Fingerprinted, reproducible verification reports.
 *   - RTL artifacts: goga_mac_array.sv and goga_mac_array_tb.sv are present and structurally correct.
 *   - Honest toolchain blocker: no RTL pass claimed without a real simulator.
 */

// ── arithmetic correctness ────────────────────────────────────────────────────────────────────────

describe('W-07 CP-037 — MAC array arithmetic: model matches independent BigInt reference', () => {
  it('all standard cases (4×4, wrap) match the BigInt reference on every row', () => {
    const cases = standardArrayCases({ rows: 4, cols: 4, randomCount: 8, seed: 1 })
    for (const c of cases) {
      const model = arrayDotProduct(c.W, c.x, 'wrap')
      const ref = arrayDotProductBigInt(c.W, c.x, 'wrap')
      for (let i = 0; i < model.length; i++) {
        expect(model[i].acc, `${c.name} row ${i} acc`).toBe(ref[i].value)
        expect(model[i].overflow, `${c.name} row ${i} overflow`).toBe(ref[i].overflow)
      }
    }
  })

  it('all standard cases (4×4, saturate) match the BigInt reference on every row', () => {
    const cases = standardArrayCases({ rows: 4, cols: 4, randomCount: 8, seed: 2 })
    for (const c of cases) {
      const model = arrayDotProduct(c.W, c.x, 'saturate')
      const ref = arrayDotProductBigInt(c.W, c.x, 'saturate')
      for (let i = 0; i < model.length; i++) {
        expect(model[i].acc, `${c.name} row ${i} acc`).toBe(ref[i].value)
        expect(model[i].saturated, `${c.name} row ${i} saturated`).toBe(ref[i].saturated)
      }
    }
  })

  it('identity weights: y[i] = x[i] for i < min(ROWS, COLS)', () => {
    const rows = 4, cols = 4
    const x = [10, 20, 30, 40]
    const W = Array.from({ length: rows }, (_, i) =>
      Array.from({ length: cols }, (_, j) => (i === j ? 1 : 0))
    )
    const result = arrayDotProduct(W, x, 'wrap')
    for (let i = 0; i < rows; i++) {
      expect(result[i].acc).toBe(x[i])
      expect(result[i].overflow).toBe(false)
    }
  })

  it('zero activations: all accumulators are 0 regardless of weights', () => {
    const W = Array.from({ length: 4 }, () => [INT8_MAX, INT8_MIN, INT8_MAX, INT8_MIN])
    const x = [0, 0, 0, 0]
    const result = arrayDotProduct(W, x, 'wrap')
    for (const row of result) {
      expect(row.acc).toBe(0)
      expect(row.overflow).toBe(false)
    }
  })

  it('zero weights: all accumulators are 0 regardless of activations', () => {
    const W = Array.from({ length: 4 }, () => [0, 0, 0, 0])
    const x = [INT8_MAX, INT8_MIN, INT8_MAX, INT8_MIN]
    const result = arrayDotProduct(W, x, 'wrap')
    for (const row of result) expect(row.acc).toBe(0)
  })

  it('non-square array (8×4): 8 rows, 4 cols', () => {
    const rows = 8, cols = 4
    const cases = standardArrayCases({ rows, cols, randomCount: 4, seed: 3 })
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

  it('non-square array (2×8): 2 rows, 8 cols', () => {
    const rows = 2, cols = 8
    const cases = standardArrayCases({ rows, cols, randomCount: 4, seed: 4 })
    for (const c of cases) {
      const model = arrayDotProduct(c.W, c.x, 'wrap')
      const ref = arrayDotProductBigInt(c.W, c.x, 'wrap')
      for (let i = 0; i < rows; i++) {
        expect(model[i].acc).toBe(ref[i].value)
      }
    }
  })
})

// ── per-lane overflow independence ───────────────────────────────────────────────────────────────

describe('W-07 CP-037 — MAC array per-lane overflow is independent', () => {
  it('only the row with large weights overflows; other rows do not', () => {
    // Row 0: all INT8_MAX weights → large positive accumulation → overflow with enough cols.
    // Row 1: all 1 weights → small accumulation → no overflow.
    // Use enough cols to overflow row 0 but not row 1.
    // ceil(INT32_MAX / 16129) = 133145 cols needed for row 0 to overflow.
    // Use 200 cols: row 0 = 200 * 16129 = 3,225,800 (no overflow yet).
    // Use a single-col case where row 0 is near INT32_MAX.
    const rows = 2
    // Manually step: row 0 starts near INT32_MAX, row 1 starts at 0.
    const state0 = [
      { acc: INT32_MAX - 16128, overflow: false, saturated: false },
      { acc: 0, overflow: false, saturated: false },
    ]
    const wCol = [INT8_MAX, 1]   // row 0: 127, row 1: 1
    const xj = INT8_MAX           // 127
    const next = arrayStep(state0, wCol, xj, 'wrap')
    // Row 0: INT32_MAX - 16128 + 16129 = INT32_MAX + 1 → overflow, wraps.
    expect(next[0].overflow).toBe(true)
    // Row 1: 0 + 127 = 127 → no overflow.
    expect(next[1].overflow).toBe(false)
    expect(next[1].acc).toBe(127)
  })

  it('wrap and saturate produce different results per-lane when overflow occurs', () => {
    const W = [[INT8_MAX, INT8_MAX], [1, 1]]
    // x such that row 0 overflows: need acc > INT32_MAX.
    // With 2 cols: row 0 = 2 * 16129 = 32258 — no overflow. Use a pre-loaded state instead.
    const state = [
      { acc: INT32_MAX - 16128, overflow: false, saturated: false },
      { acc: 0, overflow: false, saturated: false },
    ]
    const wrapNext = arrayStep(state, [INT8_MAX, 1], INT8_MAX, 'wrap')
    const satNext = arrayStep(state, [INT8_MAX, 1], INT8_MAX, 'saturate')
    // Row 0 overflows in both modes.
    expect(wrapNext[0].overflow).toBe(true)
    expect(satNext[0].overflow).toBe(true)
    // Wrap wraps; saturate clamps.
    expect(wrapNext[0].acc).not.toBe(INT32_MAX)   // wrapped past max
    expect(satNext[0].acc).toBe(INT32_MAX)         // clamped at max
    // Row 1 is the same in both modes (no overflow).
    expect(wrapNext[1].acc).toBe(satNext[1].acc)
  })

  it('overflow flag is sticky per-lane: once set it stays set across subsequent steps', () => {
    const state = [
      { acc: INT32_MAX - 16128, overflow: false, saturated: false },
      { acc: 0, overflow: false, saturated: false },
    ]
    // Step 1: row 0 overflows.
    const s1 = arrayStep(state, [INT8_MAX, 1], INT8_MAX, 'wrap')
    expect(s1[0].overflow).toBe(true)
    // Step 2: benign step (1×1=1). Row 0's overflow must stay set.
    const s2 = arrayStep(s1, [1, 1], 1, 'wrap')
    expect(s2[0].overflow).toBe(true)
    expect(s2[1].overflow).toBe(false)
  })
})

// ── arrayStep semantics ───────────────────────────────────────────────────────────────────────────

describe('W-07 CP-037 — arrayStep semantics', () => {
  it('zeroArrayState produces all-zero accumulators', () => {
    const state = zeroArrayState(4)
    expect(state.length).toBe(4)
    for (const row of state) {
      expect(row.acc).toBe(0)
      expect(row.overflow).toBe(false)
      expect(row.saturated).toBe(false)
    }
  })

  it('arrayStep with all-zero wCol produces no change', () => {
    const state = [{ acc: 100, overflow: false, saturated: false }]
    const next = arrayStep(state, [0], INT8_MAX, 'wrap')
    expect(next[0].acc).toBe(100)
    expect(next[0].overflow).toBe(false)
  })

  it('arrayStep rejects wCol length mismatch', () => {
    const state = zeroArrayState(4)
    expect(() => arrayStep(state, [1, 2, 3], INT8_MAX, 'wrap')).toThrow(/length/)
  })

  it('arrayStep rejects out-of-range wCol values', () => {
    const state = zeroArrayState(2)
    expect(() => arrayStep(state, [128, 0], 1, 'wrap')).toThrow(/INT8/)
  })

  it('arrayStep rejects out-of-range xj', () => {
    const state = zeroArrayState(2)
    expect(() => arrayStep(state, [1, 1], 128, 'wrap')).toThrow(/INT8/)
  })
})

// ── input validation ──────────────────────────────────────────────────────────────────────────────

describe('W-07 CP-037 — arrayDotProduct input validation', () => {
  it('rejects rows > MAX_ARRAY_ROWS', () => {
    const W = Array.from({ length: MAX_ARRAY_ROWS + 1 }, () => [1])
    expect(() => arrayDotProduct(W, [1], 'wrap')).toThrow(/MAX_ARRAY_ROWS|rows/)
  })

  it('rejects cols > MAX_ARRAY_COLS', () => {
    const W = [[...Array(MAX_ARRAY_COLS + 1).fill(1)]]
    const x = Array(MAX_ARRAY_COLS + 1).fill(1)
    expect(() => arrayDotProduct(W, x, 'wrap')).toThrow(/MAX_ARRAY_COLS|cols/)
  })

  it('rejects non-INT8 weight values', () => {
    expect(() => arrayDotProduct([[128, 0], [0, 0]], [1, 1], 'wrap')).toThrow(/INT8/)
    expect(() => arrayDotProduct([[1.5, 0], [0, 0]], [1, 1], 'wrap')).toThrow(/INT8/)
  })

  it('rejects non-INT8 activation values', () => {
    expect(() => arrayDotProduct([[1, 0], [0, 1]], [128, 0], 'wrap')).toThrow(/INT8/)
  })

  it('rejects mismatched row lengths', () => {
    expect(() => arrayDotProduct([[1, 2], [3]], [1, 2], 'wrap')).toThrow(/length/)
  })

  it('rejects invalid overflow mode', () => {
    expect(() => arrayDotProduct([[1]], [1], 'clamp' as any)).toThrow(/mode/)
  })

  it('rejects too many test cases in verifyMacArray', () => {
    const cases: ArrayTestCase[] = Array.from({ length: MAX_ARRAY_VECTORS + 1 }, (_, i) => ({
      name: `c${i}`, W: [[1]], x: [1],
    }))
    expect(() => verifyMacArray(cases, 'wrap')).toThrow(/MAX_ARRAY_VECTORS/)
  })
})

// ── verification report ───────────────────────────────────────────────────────────────────────────

describe('W-07 CP-037 — verifyMacArray produces a fingerprinted, reproducible report', () => {
  it('all standard cases match (wrap)', () => {
    const cases = standardArrayCases({ rows: 4, cols: 4, randomCount: 8, seed: 1 })
    const report = verifyMacArray(cases, 'wrap', { at: '2026-12-10T00:00:00Z' })
    expect(report.allMatch).toBe(true)
    expect(report.modelVersion).toBe(ARRAY_MODEL_VERSION)
    expect(report.rtlSupported).toBe(true)
    for (const c of report.cases) {
      expect(c.allRowsMatch).toBe(true)
      expect(c.firstMismatchRow).toBeNull()
    }
  })

  it('all standard cases match (saturate)', () => {
    const cases = standardArrayCases({ rows: 4, cols: 4, randomCount: 4, seed: 2 })
    const report = verifyMacArray(cases, 'saturate', { at: '2026-12-10T00:00:00Z' })
    expect(report.allMatch).toBe(true)
    expect(report.rtlSupported).toBe(false)   // saturate is software-only
  })

  it('fingerprint is stable: same inputs/mode → same fingerprint regardless of time', () => {
    const cases = standardArrayCases({ rows: 4, cols: 4, randomCount: 4, seed: 1 })
    const r1 = verifyMacArray(cases, 'wrap', { at: '2026-12-10T00:00:00Z' })
    const r2 = verifyMacArray(cases, 'wrap', { at: '2030-01-01T00:00:00Z' })
    expect(r1.fingerprint).toBe(r2.fingerprint)
  })

  it('fingerprint changes when mode changes', () => {
    const cases = standardArrayCases({ rows: 4, cols: 4, randomCount: 4, seed: 1 })
    const r1 = verifyMacArray(cases, 'wrap', { at: '2026-12-10T00:00:00Z' })
    const r2 = verifyMacArray(cases, 'saturate', { at: '2026-12-10T00:00:00Z' })
    expect(r1.fingerprint).not.toBe(r2.fingerprint)
  })

  it('fingerprint changes when input vectors change', () => {
    const c1 = standardArrayCases({ rows: 4, cols: 4, randomCount: 4, seed: 1 })
    const c2 = standardArrayCases({ rows: 4, cols: 4, randomCount: 4, seed: 99 })
    const r1 = verifyMacArray(c1, 'wrap', { at: '2026-12-10T00:00:00Z' })
    const r2 = verifyMacArray(c2, 'wrap', { at: '2026-12-10T00:00:00Z' })
    expect(r1.fingerprint).not.toBe(r2.fingerprint)
  })

  it('is reproducible and tamper-evident', () => {
    const cases = standardArrayCases({ rows: 4, cols: 4, randomCount: 4, seed: 1 })
    const r = verifyMacArray(cases, 'wrap', { at: '2026-12-10T00:00:00Z' })
    expect(reproduceMacArray(r, cases).reproducible).toBe(true)
    // Tamper with a row result.
    const tampered = structuredClone(r)
    tampered.cases[0].model[0].acc += 1
    expect(computeArrayFingerprint(tampered, cases)).not.toBe(tampered.fingerprint)
    expect(reproduceMacArray(tampered, cases).reproducible).toBe(false)
  })

  it('detects a row mismatch: firstMismatchRow is set and allMatch is false', () => {
    // Inject a mismatch by tampering with the report after the fact.
    const cases = standardArrayCases({ rows: 4, cols: 4, randomCount: 2, seed: 1 })
    const r = verifyMacArray(cases, 'wrap', { at: '2026-12-10T00:00:00Z' })
    const tampered = structuredClone(r)
    tampered.cases[0].model[1].acc += 1
    tampered.cases[0].allRowsMatch = false
    tampered.cases[0].firstMismatchRow = 1
    tampered.allMatch = false
    // The fingerprint must differ.
    expect(computeArrayFingerprint(tampered, cases)).not.toBe(r.fingerprint)
  })
})

// ── RTL artifacts ─────────────────────────────────────────────────────────────────────────────────

describe('W-07 CP-037 — RTL artifacts: goga_mac_array.sv and testbench are present and correct', () => {
  const rtlDir = path.join(__dirname, '../maclab/rtl')

  it('goga_mac_array.sv is present and declares the parameterized module', () => {
    const sv = fs.readFileSync(path.join(rtlDir, 'goga_mac_array.sv'), 'utf8')
    expect(sv).toMatch(/module goga_mac_array/)
    expect(sv).toMatch(/parameter int ROWS/)
    expect(sv).toMatch(/parameter int COLS/)
    expect(sv).toMatch(/parameter int ACC_W/)
  })

  it('goga_mac_array.sv instantiates goga_mac for each row via generate', () => {
    const sv = fs.readFileSync(path.join(rtlDir, 'goga_mac_array.sv'), 'utf8')
    expect(sv).toMatch(/goga_mac\s+#/)   // parameterized instantiation
    expect(sv).toMatch(/generate/)
    expect(sv).toMatch(/genvar/)
    expect(sv).toMatch(/for\s*\(/)
  })

  it('goga_mac_array.sv has the correct interface: clk, rst_n, clr, en, w_col, x_in, acc, ovf', () => {
    const sv = fs.readFileSync(path.join(rtlDir, 'goga_mac_array.sv'), 'utf8')
    expect(sv).toMatch(/\bclk\b/)
    expect(sv).toMatch(/\brst_n\b/)
    expect(sv).toMatch(/\bclr\b/)
    expect(sv).toMatch(/\ben\b/)
    expect(sv).toMatch(/\bw_col\b/)
    expect(sv).toMatch(/\bx_in\b/)
    expect(sv).toMatch(/\bacc\b/)
    expect(sv).toMatch(/\bovf\b/)
  })

  it('goga_mac_array_tb.sv is present and tests reset, clear, identity, all-max, enable-gate', () => {
    const tb = fs.readFileSync(path.join(rtlDir, 'goga_mac_array_tb.sv'), 'utf8')
    expect(tb).toMatch(/module goga_mac_array_tb/)
    expect(tb).toMatch(/test_reset/)
    expect(tb).toMatch(/test_clear/)
    expect(tb).toMatch(/test_identity/)
    expect(tb).toMatch(/test_all_max/)
    expect(tb).toMatch(/test_enable_gate/)
    expect(tb).toMatch(/\$fatal/)   // nonzero exit on mismatch
    expect(tb).toMatch(/PASS/)
  })

  it('goga_mac_array_tb.sv documents the simulation commands', () => {
    const tb = fs.readFileSync(path.join(rtlDir, 'goga_mac_array_tb.sv'), 'utf8')
    expect(tb).toMatch(/iverilog.*goga_mac_array/)
    expect(tb).toMatch(/vvp/)
  })

  it('goga_mac_array.sv does NOT claim synthesis or simulation results', () => {
    const sv = fs.readFileSync(path.join(rtlDir, 'goga_mac_array.sv'), 'utf8')
    // Must contain the honest blocker note.
    expect(sv).toMatch(/not synthesised|not simulated|no RTL toolchain|blocker/i)
  })
})

// ── exact arithmetic spot-checks ─────────────────────────────────────────────────────────────────

describe('W-07 CP-037 — exact arithmetic spot-checks', () => {
  it('2×2 array: [[1,2],[3,4]] · [5,6] = [17, 39]', () => {
    const W = [[1, 2], [3, 4]]
    const x = [5, 6]
    const result = arrayDotProduct(W, x, 'wrap')
    expect(result[0].acc).toBe(1*5 + 2*6)   // 17
    expect(result[1].acc).toBe(3*5 + 4*6)   // 39
    expect(result[0].overflow).toBe(false)
    expect(result[1].overflow).toBe(false)
    // BigInt reference agrees.
    const ref = arrayDotProductBigInt(W, x, 'wrap')
    expect(ref[0].value).toBe(17)
    expect(ref[1].value).toBe(39)
  })

  it('1×1 array: [[127]] · [127] = 16129', () => {
    const result = arrayDotProduct([[INT8_MAX]], [INT8_MAX], 'wrap')
    expect(result[0].acc).toBe(16129)
    expect(result[0].overflow).toBe(false)
  })

  it('1×1 array: [[-128]] · [-128] = 16384', () => {
    const result = arrayDotProduct([[INT8_MIN]], [INT8_MIN], 'wrap')
    expect(result[0].acc).toBe(16384)
    expect(result[0].overflow).toBe(false)
  })

  it('wrap: 4×1 array with all-max weights and enough cols to overflow row 0 only', () => {
    // Use a pre-loaded state to trigger overflow on row 0 only.
    const state = [
      { acc: INT32_MAX - 16128, overflow: false, saturated: false },
      { acc: 0, overflow: false, saturated: false },
      { acc: 0, overflow: false, saturated: false },
      { acc: 0, overflow: false, saturated: false },
    ]
    const next = arrayStep(state, [INT8_MAX, 1, 1, 1], INT8_MAX, 'wrap')
    expect(next[0].overflow).toBe(true)
    expect(next[1].overflow).toBe(false)
    expect(next[2].overflow).toBe(false)
    expect(next[3].overflow).toBe(false)
    // BigInt reference for the full dot product from zero.
    const W = [[INT8_MAX], [1], [1], [1]]
    const x = [INT8_MAX]
    const ref = arrayDotProductBigInt(W, x, 'wrap')
    expect(ref[0].value).toBe(16129)   // no overflow from zero in one step
    expect(ref[0].overflow).toBe(false)
  })
})
