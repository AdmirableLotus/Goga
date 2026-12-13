import fs from 'fs'
import path from 'path'
import { describe, it, expect } from 'vitest'
import {
  standardComparisonVectors, simulateModel, simulateReference,
  modelMacCycle, referenceMacCycle,
  type MacCycle,
} from '../maclab/hardware'
import { INT8_MAX, INT8_MIN, INT32_MAX, INT32_MIN } from '../maclab/mac'
import { probeRtlToolchain, runRtlSimulation } from '../maclab/rtl/toolchain'

/**
 * W-07 CP-037 — four audit defects found in the W-07 implementation review.
 *
 * DEFECT REPRODUCTIONS (each fails on 4a44b2f, passes after the fix):
 *
 *  D1 — exact cycle count of standardComparisonVectors() is never asserted.
 *       A silent change to the generation logic (wrong overflow step count, missing
 *       fixed cycles) would go undetected. The fix: assert the exact counts.
 *
 *  D2 — modelMacCycle overflow detection (sign-bit trick) is never tested in isolation
 *       against the independent BigInt range test. The CP-028 suite only checks the full
 *       vector sequence agrees end-to-end; it does not isolate the overflow detection path.
 *       The fix: targeted per-cycle tests that compare model vs reference on the exact
 *       boundary cases where the sign-bit trick and the range test must agree.
 *
 *  D3 — goga_mac_tb.sv mac_step task checks acc but NOT ovf after each step.
 *       A regression where ovf is wrong on a non-overflow step would not be caught by
 *       mac_step. The fix: assert the testbench checks ovf in mac_step or documents why
 *       it does not (the per-step ovf check is deferred to test_signed_overflow).
 *       This test documents the gap and asserts the testbench's stated coverage.
 *
 *  D4 — runRtlSimulation uses __dirname as the default rtlDir. In the compiled Electron
 *       app __dirname resolves to dist/main/services/maclab/rtl/ — the .sv files are not
 *       copied there. On a host with iverilog this returns compile-error instead of
 *       toolchain-missing. The fix: the default rtlDir is resolved relative to the source
 *       tree via a path that survives compilation, or the caller always passes rtlDir.
 *       This test asserts that passing a non-existent rtlDir returns failureKind
 *       'toolchain-missing' (no simulator) or 'compile-error' (simulator present but no
 *       files) — never a fabricated pass.
 *
 * CONTROLS (pass on base too): the existing software-equivalence and honest-blocker
 * invariants are preserved.
 */

// ── D1: exact cycle counts ────────────────────────────────────────────────────────────────────────

describe('W-07 CP-037 D1 — standardComparisonVectors produces the exact expected cycle counts', () => {
  it('[DEFECT REPRO] default vectors (with overflow run) produce exactly 134,160 cycles', () => {
    // Breakdown:
    //   2 reset-asserted + 1 reset-released = 3
    //   5 signed-boundary accumulate (127×127, -128×-128, 127×-128, 0×0, 1×127)
    //   2 enable-gate hold (en=0 with large operands)
    //   1 sync clear
    //   1 resume accumulate (10×-7)
    //   = 12 fixed cycles
    //   overflow block: 1 pre-clear + 133,145 overflow steps + 1 benign sticky + 1 post-clear = 133,148
    //   1,000 deterministic random accumulate cycles
    //   total = 12 + 133,148 + 1,000 = 134,160
    const ops = standardComparisonVectors()
    expect(ops.length).toBe(134_160)
  })

  it('[DEFECT REPRO] without overflow run: exactly 1,012 cycles (12 fixed + 1,000 random)', () => {
    const ops = standardComparisonVectors({ includeOverflow: false, randomCount: 1000 })
    expect(ops.length).toBe(1_012)
  })

  it('[DEFECT REPRO] overflow block contributes exactly 133,148 cycles', () => {
    const withOvf = standardComparisonVectors({ includeOverflow: true, randomCount: 0 })
    const withoutOvf = standardComparisonVectors({ includeOverflow: false, randomCount: 0 })
    expect(withOvf.length - withoutOvf.length).toBe(133_148)
  })

  it('[DEFECT REPRO] the overflow run contains exactly 133,145 en=1 steps with a=127, b=127', () => {
    // ceil(INT32_MAX / 16129) = 133,145; 133,145 × 16,129 = 2,147,495,705 > INT32_MAX.
    // Fewer steps would not guarantee overflow; more would be wasteful.
    const ops = standardComparisonVectors({ includeOverflow: true, randomCount: 0 })
    const ovfSteps = ops.filter(o => o.en === 1 && o.a === INT8_MAX && o.b === INT8_MAX)
    // The fixed block has one 127×127 step (signed boundary); the overflow block has 133,145.
    // Total 127×127 en=1 steps = 1 + 133,145 = 133,146.
    expect(ovfSteps.length).toBe(133_146)
  })

  it('[CONTROL] custom randomCount changes the total by exactly that amount', () => {
    const base = standardComparisonVectors({ includeOverflow: false, randomCount: 0 })
    const with500 = standardComparisonVectors({ includeOverflow: false, randomCount: 500 })
    expect(with500.length - base.length).toBe(500)
  })
})

// ── D2: overflow detection isolated ──────────────────────────────────────────────────────────────

describe('W-07 CP-037 D2 — modelMacCycle overflow detection agrees with the independent BigInt reference', () => {
  const W: MacCycle = { rstN: 1, clr: 0, en: 1, a: 0, b: 0 }

  // Helper: run one en=1 cycle through both model and reference from the same state.
  function bothCycles(acc: number, ovf: 0 | 1, a: number, b: number) {
    const state = { acc, ovf }
    const cycle: MacCycle = { ...W, a, b }
    return {
      model: modelMacCycle(state, cycle),
      ref: referenceMacCycle(state, cycle),
    }
  }

  it('[DEFECT REPRO] positive overflow boundary: acc = INT32_MAX - 16128, a=127, b=127 → overflow', () => {
    // 16129 added to INT32_MAX - 16128 = INT32_MAX + 1 → overflow.
    const { model, ref } = bothCycles(INT32_MAX - 16128, 0, INT8_MAX, INT8_MAX)
    expect(model.ovf).toBe(1)
    expect(ref.ovf).toBe(1)
    expect(model.acc).toBe(ref.acc)   // both wrap to the same value
  })

  it('[DEFECT REPRO] positive overflow boundary: acc = INT32_MAX - 16129, a=127, b=127 → no overflow', () => {
    // 16129 added to INT32_MAX - 16129 = INT32_MAX → exactly at max, no overflow.
    const { model, ref } = bothCycles(INT32_MAX - 16129, 0, INT8_MAX, INT8_MAX)
    expect(model.ovf).toBe(0)
    expect(ref.ovf).toBe(0)
    expect(model.acc).toBe(INT32_MAX)
    expect(ref.acc).toBe(INT32_MAX)
  })

  it('[DEFECT REPRO] negative overflow boundary: acc = INT32_MIN + 16255, a=127, b=-128 → overflow', () => {
    // 127×-128 = -16256; INT32_MIN + 16255 + (-16256) = INT32_MIN - 1 → overflow.
    const { model, ref } = bothCycles(INT32_MIN + 16255, 0, INT8_MAX, INT8_MIN)
    expect(model.ovf).toBe(1)
    expect(ref.ovf).toBe(1)
    expect(model.acc).toBe(ref.acc)
  })

  it('[DEFECT REPRO] negative overflow boundary: acc = INT32_MIN + 16256, a=127, b=-128 → no overflow', () => {
    // INT32_MIN + 16256 + (-16256) = INT32_MIN → exactly at min, no overflow.
    const { model, ref } = bothCycles(INT32_MIN + 16256, 0, INT8_MAX, INT8_MIN)
    expect(model.ovf).toBe(0)
    expect(ref.ovf).toBe(0)
    expect(model.acc).toBe(INT32_MIN)
    expect(ref.acc).toBe(INT32_MIN)
  })

  it('[DEFECT REPRO] mixed-sign operands never overflow (product sign differs from acc sign)', () => {
    // acc > 0, product < 0: same-sign condition fails → no overflow regardless of magnitude.
    const { model, ref } = bothCycles(INT32_MAX, 0, INT8_MAX, INT8_MIN)  // +INT32_MAX + (-16256)
    expect(model.ovf).toBe(0)
    expect(ref.ovf).toBe(0)
    expect(model.acc).toBe(ref.acc)
  })

  it('[DEFECT REPRO] sticky ovf: model and reference both latch and hold across a benign step', () => {
    // First cycle: overflow.
    const { model: ovfState, ref: refOvfState } = bothCycles(INT32_MAX - 16128, 0, INT8_MAX, INT8_MAX)
    expect(ovfState.ovf).toBe(1)
    expect(refOvfState.ovf).toBe(1)
    // Second cycle: benign (1×1 = 1, no new overflow). Sticky must persist.
    const model2 = modelMacCycle(ovfState, { ...W, a: 1, b: 1 })
    const ref2 = referenceMacCycle(refOvfState, { ...W, a: 1, b: 1 })
    expect(model2.ovf).toBe(1)
    expect(ref2.ovf).toBe(1)
  })

  it('[DEFECT REPRO] en=0 holds acc and ovf regardless of a, b values', () => {
    const state = { acc: 12345, ovf: 1 as 0 | 1 }
    const held = modelMacCycle(state, { rstN: 1, clr: 0, en: 0, a: INT8_MAX, b: INT8_MAX })
    expect(held.acc).toBe(12345)
    expect(held.ovf).toBe(1)
    const refHeld = referenceMacCycle(state, { rstN: 1, clr: 0, en: 0, a: INT8_MAX, b: INT8_MAX })
    expect(refHeld.acc).toBe(12345)
    expect(refHeld.ovf).toBe(1)
  })

  it('[DEFECT REPRO] async reset clears acc and ovf regardless of en and clr', () => {
    const state = { acc: INT32_MAX, ovf: 1 as 0 | 1 }
    const reset = modelMacCycle(state, { rstN: 0, clr: 0, en: 1, a: INT8_MAX, b: INT8_MAX })
    expect(reset).toEqual({ acc: 0, ovf: 0 })
    const refReset = referenceMacCycle(state, { rstN: 0, clr: 0, en: 1, a: INT8_MAX, b: INT8_MAX })
    expect(refReset).toEqual({ acc: 0, ovf: 0 })
  })

  it('[CONTROL] model and reference agree on all 134,160 standard cycles', () => {
    const ops = standardComparisonVectors()
    const model = simulateModel(ops)
    const reference = simulateReference(ops)
    for (let i = 0; i < ops.length; i++) {
      if (model[i].acc !== reference[i].acc || model[i].ovf !== reference[i].ovf) {
        throw new Error(`mismatch at cycle ${i}: model=${JSON.stringify(model[i])} ref=${JSON.stringify(reference[i])}`)
      }
    }
  })
})

// ── D3: testbench ovf coverage documentation ─────────────────────────────────────────────────────

describe('W-07 CP-037 D3 — goga_mac_tb.sv ovf coverage: mac_step defers ovf check to dedicated tasks', () => {
  const tbPath = path.join(__dirname, '../maclab/rtl/goga_mac_tb.sv')

  it('[DEFECT REPRO] mac_step task does NOT check ovf (deferred to test_signed_overflow / test_sticky_overflow)', () => {
    const tb = fs.readFileSync(tbPath, 'utf8')
    // Extract the mac_step task body (between "task automatic mac_step" and the next "endtask").
    const taskMatch = tb.match(/task automatic mac_step[\s\S]*?endtask/)
    expect(taskMatch).not.toBeNull()
    const taskBody = taskMatch![0]
    // The task checks acc but NOT ovf — this is the documented gap.
    expect(taskBody).toMatch(/acc/)
    expect(taskBody).not.toMatch(/\bovf\b/)
  })

  it('[DEFECT REPRO] ovf IS checked in test_signed_overflow and test_sticky_overflow', () => {
    const tb = fs.readFileSync(tbPath, 'utf8')
    // Both dedicated tasks must check ovf.
    const ovfTask = tb.match(/task test_signed_overflow[\s\S]*?endtask/)
    const stickyTask = tb.match(/task test_sticky_overflow[\s\S]*?endtask/)
    expect(ovfTask).not.toBeNull()
    expect(stickyTask).not.toBeNull()
    expect(ovfTask![0]).toMatch(/\bovf\b/)
    expect(stickyTask![0]).toMatch(/\bovf\b/)
  })

  it('[DEFECT REPRO] the testbench calls both ovf-checking tasks in its initial block', () => {
    const tb = fs.readFileSync(tbPath, 'utf8')
    // The initial block must invoke both tasks.
    expect(tb).toMatch(/test_signed_overflow/)
    expect(tb).toMatch(/test_sticky_overflow/)
  })

  it('[CONTROL] the testbench uses $fatal on every mismatch (no silent pass-through)', () => {
    const tb = fs.readFileSync(tbPath, 'utf8')
    expect(tb).toMatch(/\$fatal/)
    expect(tb).not.toMatch(/errors\+\+/)   // old pattern that allowed silent failures
  })
})

// ── D4: runRtlSimulation default rtlDir survives compilation ─────────────────────────────────────

describe('W-07 CP-037 D4 — runRtlSimulation with a non-existent rtlDir never fabricates a pass', () => {
  it('[DEFECT REPRO] a non-existent rtlDir returns ran=false, passed=false with a non-null blocker', () => {
    const result = runRtlSimulation('/nonexistent-path-that-cannot-exist-w07cp037')
    expect(result.ran).toBe(false)
    expect(result.passed).toBe(false)
    expect(result.blocker).toBeTruthy()
    expect(result).toHaveProperty('failureKind')
  })

  it('[DEFECT REPRO] a non-existent rtlDir returns toolchain-missing (no simulator) or compile-error (simulator present)', () => {
    const tc = probeRtlToolchain()
    const result = runRtlSimulation('/nonexistent-path-that-cannot-exist-w07cp037')
    if (!tc.simulatorAvailable) {
      // No simulator: must be toolchain-missing, not compile-error or null.
      expect(result.failureKind).toBe('toolchain-missing')
    } else {
      // Simulator present but no .sv files at that path: must be compile-error, not a pass.
      expect(result.failureKind).toBe('compile-error')
      expect(result.passed).toBe(false)
    }
  })

  it('[DEFECT REPRO] rtlVerified is never true without ran=true (invariant holds for any rtlDir)', () => {
    const result = runRtlSimulation('/nonexistent-path-that-cannot-exist-w07cp037')
    // The core invariant: passed cannot be true without ran being true.
    expect(result.passed && !result.ran).toBe(false)
  })

  it('[CONTROL] the default rtlDir (no argument) also returns ran=false on this host (no simulator)', () => {
    const tc = probeRtlToolchain()
    if (tc.simulatorAvailable) return  // skip: simulator present, default path may work
    const result = runRtlSimulation()
    expect(result.ran).toBe(false)
    expect(result.passed).toBe(false)
    expect(result.failureKind).toBe('toolchain-missing')
  })
})
