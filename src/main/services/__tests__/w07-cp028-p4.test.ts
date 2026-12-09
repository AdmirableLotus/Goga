import { describe, it, expect } from 'vitest'
import {
  modelMacCycle, referenceMacCycle, simulateModel, simulateReference,
  standardComparisonVectors, emitVectorFile, parseVectorFile,
  rtlPrerequisites, synthesisPlan, buildHardwareEvidence, reproduceHardwareEvidence,
  computeHardwareFingerprint, MAX_VECTOR_CYCLES,
  type MacCycle,
} from '../maclab/hardware'
import { INT8_MIN, INT8_MAX, INT32_MAX } from '../maclab/mac'

/**
 * W-07 CP-028 P4 — Goga-MAC HARDWARE milestone.
 *
 * This is an ADDITIVE capability (new SW-vs-RTL bridge), not a correction of a base defect, so there
 * is no red-on-base reproduction — the evidence is that (1) the faithful cycle-accurate SW model and
 * an INDEPENDENT BigInt reference agree on every cycle of the comparison vectors, (2) the vectors
 * genuinely exercise reset / enable-gate / signed arithmetic / accumulation / overflow+sticky, and
 * (3) the evidence report HONESTLY reports an absent RTL toolchain as a BLOCKER and never claims an
 * RTL pass that did not happen. The frozen W-07 software (dca08fb) is not modified.
 */

const W = { rstN: 1 as const, clr: 0 as const, en: 0 as const, a: 0, b: 0 }

// ── software model vs independent reference ─────────────────────────────────────────────────────

describe('W-07 CP-028 P4 — SW model equals the independent BigInt reference', () => {
  it('agrees on acc AND sticky ovf for every cycle of the full standard vectors (incl. overflow run)', () => {
    const ops = standardComparisonVectors()                 // includes the 133,145-step overflow run
    const model = simulateModel(ops)
    const reference = simulateReference(ops)
    expect(model.length).toBe(ops.length)
    for (let i = 0; i < ops.length; i++) {
      expect(model[i].acc).toBe(reference[i].acc)
      expect(model[i].ovf).toBe(reference[i].ovf)
    }
  })

  it('agrees on 2000 deterministic random cycles (seeded, no overflow run)', () => {
    const ops = standardComparisonVectors({ includeOverflow: false, randomCount: 2000, seed: 12345 })
    const model = simulateModel(ops)
    const reference = simulateReference(ops)
    for (let i = 0; i < ops.length; i++) {
      expect(model[i]).toEqual(reference[i])
    }
  })
})

// ── the vectors exercise every required behaviour ───────────────────────────────────────────────

describe('W-07 CP-028 P4 — comparison vectors cover the required behaviours', () => {
  const ops = standardComparisonVectors()
  const exp = simulateReference(ops)

  it('RESET: the first cycle asserts reset and produces acc=0, ovf=0', () => {
    expect(ops[0].rstN).toBe(0)
    expect(exp[0]).toEqual({ acc: 0, ovf: 0 })
  })

  it('ENABLE gate: every en=0 (non-reset, non-clear) cycle holds the accumulator', () => {
    let gatedChecks = 0
    for (let i = 1; i < ops.length; i++) {
      if (ops[i].en === 0 && ops[i].clr === 0 && ops[i].rstN === 1) {
        expect(exp[i].acc).toBe(exp[i - 1].acc)
        gatedChecks++
      }
    }
    expect(gatedChecks).toBeGreaterThan(0)
  })

  it('SIGNED arithmetic: the four INT8 boundary products appear in the stimulus', () => {
    const has = (a: number, b: number) => ops.some(o => o.en === 1 && o.a === a && o.b === b)
    expect(has(INT8_MAX, INT8_MAX)).toBe(true)
    expect(has(INT8_MIN, INT8_MIN)).toBe(true)
    expect(has(INT8_MAX, INT8_MIN)).toBe(true)
    expect(has(0, 0)).toBe(true)
  })

  it('ACCUMULATION: the accumulator takes nonzero values across the run', () => {
    expect(exp.some(o => o.acc !== 0)).toBe(true)
  })

  it('OVERFLOW: the accumulator overflows INT32 at least once (sticky ovf becomes 1)', () => {
    expect(exp.some(o => o.ovf === 1)).toBe(true)
  })
})

// ── sticky overflow semantics (targeted, fast) ──────────────────────────────────────────────────

describe('W-07 CP-028 P4 — sticky overflow latches and clears (both model and reference)', () => {
  for (const [label, step] of [['model', modelMacCycle], ['reference', referenceMacCycle]] as const) {
    it(`${label}: overflow latches, survives a benign step, and is cleared by clr`, () => {
      const near = { acc: INT32_MAX - 10_000, ovf: 0 as 0 | 1 }
      const overflowed = step(near, { ...W, en: 1, a: INT8_MAX, b: INT8_MAX })   // +16129 → overflow
      expect(overflowed.ovf).toBe(1)
      const benign = step(overflowed, { ...W, en: 1, a: 1, b: 1 })               // sticky must persist
      expect(benign.ovf).toBe(1)
      const cleared = step(benign, { ...W, clr: 1 })                             // clr resets
      expect(cleared).toEqual({ acc: 0, ovf: 0 })
    })
  }
})

// ── vector file round-trip ──────────────────────────────────────────────────────────────────────

describe('W-07 CP-028 P4 — vector file emit/parse round-trip', () => {
  it('emitVectorFile → parseVectorFile preserves stimulus and expectations', () => {
    const ops = standardComparisonVectors({ includeOverflow: false, randomCount: 50 })
    const text = emitVectorFile(ops)
    expect(text.split('\n')[0]).toBe(String(ops.length))   // header is the cycle count
    const { ops: ops2, expected } = parseVectorFile(text)
    expect(ops2).toEqual(ops.map(o => ({ rstN: o.rstN, clr: o.clr, en: o.en, a: o.a, b: o.b })))
    expect(expected).toEqual(simulateReference(ops))
  })

  it('a corrupted vector line is rejected', () => {
    const text = emitVectorFile(standardComparisonVectors({ includeOverflow: false, randomCount: 3 }))
    const lines = text.split('\n')
    lines[2] = '1 0 1 999 0 0 0'   // a=999 is out of INT8 range
    expect(() => parseVectorFile(lines.join('\n'))).toThrow()
  })
})

// ── prerequisites and synthesis commands ────────────────────────────────────────────────────────

describe('W-07 CP-028 P4 — prerequisites and reproducible synthesis commands', () => {
  it('names Icarus Verilog, Verilator and Yosys with probe/install/invocation', () => {
    const pre = rtlPrerequisites()
    const tools = pre.map(p => p.tool.toLowerCase()).join(' | ')
    expect(tools).toContain('icarus')
    expect(tools).toContain('verilator')
    expect(tools).toContain('yosys')
    for (const p of pre) {
      expect(p.probeCommand).toBeTruthy()
      expect(p.invocation).toBeTruthy()
      expect(p.install.windows && p.install.linux && p.install.macos).toBeTruthy()
    }
  })

  it('provides a reproducible yosys synthesis script and one-liner', () => {
    const s = synthesisPlan()
    expect(s.yosysScript.join('\n')).toContain('read_verilog')
    expect(s.yosysScript.join('\n')).toContain('stat')
    expect(s.command).toContain('yosys')
    expect(s.note.toLowerCase()).toContain('not')   // explicitly disclaims silicon / functional proof
  })
})

// ── honest evidence report: absent tools are blockers, never fabricated passes ──────────────────

describe('W-07 CP-028 P4 — hardware evidence is honest about the toolchain', () => {
  it('software equivalence holds; an absent simulator is a BLOCKER, never a claimed RTL pass', () => {
    const e = buildHardwareEvidence({ at: '2026-12-08T00:00:00Z', vectors: { randomCount: 100 } })
    expect(e.softwareEquivalent).toBe(true)
    expect(e.firstSoftwareMismatch).toBeNull()
    // On a host without iverilog/verilator (this one): no RTL run, no RTL verification, a blocker set.
    if (!e.toolchain.simulatorAvailable) {
      expect(e.rtlRan).toBe(false)
      expect(e.rtlVerified).toBe(false)
      expect(e.rtlBlocker).toBeTruthy()
    }
    // The invariant that must hold on ANY host: rtlVerified is NEVER true without a real run.
    expect(e.rtlVerified && !e.rtlRan).toBe(false)
  })

  it('evidence reproduces deterministically (software portion) and matches its fingerprint', () => {
    const e = buildHardwareEvidence({ at: '2026-12-08T00:00:00Z', vectors: { includeOverflow: false, randomCount: 200 } })
    expect(computeHardwareFingerprint(e)).toBe(e.fingerprint)
    const rep = reproduceHardwareEvidence(e)
    expect(rep.reproducible).toBe(true)
    expect(rep.reasons).toEqual([])
  })
})

// ── workload guard ───────────────────────────────────────────────────────────────────────────────

describe('W-07 CP-028 P4 — workload is bounded', () => {
  it('a vector set beyond MAX_VECTOR_CYCLES is rejected', () => {
    expect(() => standardComparisonVectors({ randomCount: MAX_VECTOR_CYCLES + 1 })).toThrow()
  })

  it('simulate* reject an over-long sequence', () => {
    const tooMany: MacCycle[] = Array.from({ length: MAX_VECTOR_CYCLES + 1 }, () => ({ ...W }))
    expect(() => simulateModel(tooMany)).toThrow()
    expect(() => simulateReference(tooMany)).toThrow()
  })
})
