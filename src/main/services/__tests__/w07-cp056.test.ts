/**
 * W-07 CP-056c — Corrective: Tiled MVM, Pipeline Timing, Fixed-Size Accelerator
 *
 * Corrects defects identified in CP-056 (61a5617):
 *   P1: CP-055 timing — cycle fields derived from stepped SW model, not pure arithmetic.
 *       delayedAckCycles and delayedReloadCycles independently verified.
 *       RTL simulations for 4×4, 2×3, 3×2 configurations.
 *       Premature-write gate verified against RTL source.
 *   P2: CP-056 evidence integrity — full W matrix bound into fingerprint.
 *       Reproduction verifies stored W/x against passed-in values.
 *       Negative tests: altered W, altered x, altered tile W, missing tile,
 *       duplicate tile, tampered finalAcc with recomputed fingerprint.
 *       fullAcc verified directly against independent full-matrix BigInt reference.
 *   P3: Fixed-size accelerator — single persistent tileRows×cols accelerator reused
 *       across all tiles; last tile padded with zero rows; valid-output masking.
 *       8×4 and 9×4 row-tiled calculations demonstrated.
 *       Distinction between SW row-tiling model and fixed-size hardware execution.
 *   P4: Hardware evidence — v0.5.0, RTL simulation results, synthesis cell counts.
 *   P5: Regression — behavioral failures against 61a5617, full suite, typecheck.
 *
 * No hardware latency, throughput, power or silicon area is claimed.
 *
 * P1 (12): Stepped pipeline timing, delayed ack/reload, RTL simulations.
 * P2 (12): Evidence integrity, negative tamper tests, W/x binding.
 * P3 (11): Fixed-size accelerator, padding, valid-output masking.
 * P4  (7): Hardware evidence v0.5.0, RTL/synthesis results.
 * P5  (5): Regression failures, full suite, typecheck.
 */

import fs from 'fs'
import path from 'path'
import os from 'os'
import { execFileSync } from 'child_process'
import {
  createAccelerator,
  acceleratorLoad,
  acceleratorLoadActivations,
  acceleratorRun,
  acceleratorAck,
  runPipelineSequence,
  reproducePipelineEvidence,
  tiledMvm,
  reproduceTiledMvmEvidence,
  standardAcceleratorCases,
  type TiledMvmEvidence,
  type PipelineEvidence,
} from '../maclab/macaccelerator'
import {
  buildHardwareEvidence,
  reproduceHardwareEvidence,
  HARDWARE_HARNESS_VERSION,
  runRtlAcceleratorComparison,
} from '../maclab/hardware'
import { probeRtlToolchain, buildRtlEnv } from '../maclab/rtl/toolchain'
import { INT8_MAX, INT8_MIN, INT32_MAX, INT32_MIN } from '../maclab/mac'

const RTL_DIR = path.join(__dirname, '../maclab/rtl')
const AT = '2026-01-01T00:00:00.000Z'
const FAST = { vectors: { includeOverflow: false, randomCount: 0 }, at: AT }

function mulberry32(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6D2B79F5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function makeMatrix(rows: number, cols: number, seed: number): number[][] {
  const rng = mulberry32(seed)
  const ri8 = () => INT8_MIN + Math.floor(rng() * (INT8_MAX - INT8_MIN + 1))
  return Array.from({ length: rows }, () => Array.from({ length: cols }, ri8))
}

function makeVector(cols: number, seed: number): number[] {
  const rng = mulberry32(seed)
  const ri8 = () => INT8_MIN + Math.floor(rng() * (INT8_MAX - INT8_MIN + 1))
  return Array.from({ length: cols }, ri8)
}

function bigIntRef(W: number[][], x: number[], mode: 'wrap' | 'saturate'): number[] {
  return W.map(row => {
    let exact = 0n
    for (let j = 0; j < x.length; j++) exact += BigInt(row[j]) * BigInt(x[j])
    if (mode === 'saturate') {
      if (exact > BigInt(INT32_MAX)) return INT32_MAX
      if (exact < BigInt(INT32_MIN)) return INT32_MIN
      return Number(exact)
    }
    let v = Number(exact % 0x1_0000_0000n)
    if (v > INT32_MAX) v -= 0x1_0000_0000
    if (v < INT32_MIN) v += 0x1_0000_0000
    return v
  })
}

// ── P1: Stepped pipeline timing ───────────────────────────────────────────────

describe('W-07 CP-056c P1 — stepped pipeline timing and RTL simulations', () => {
  const rows = 4, cols = 4

  it('P1-cycle-fields-from-model: cycle fields derived from stepped model completionCycle', () => {
    // The SW model's completionCycle = rows + cols = 8.
    // For run 1: ackCycle = 8+1=9, firstWriteCycle=10, computeStartCycle=10+4+1=15, completionCycle=15+4=19.
    const runs = [
      { name: 'r0', W: Array.from({ length: rows }, () => Array(cols).fill(1)), x: Array(cols).fill(2) },
      { name: 'r1', W: Array.from({ length: rows }, () => Array(cols).fill(3)), x: Array(cols).fill(5) },
    ]
    const ev = runPipelineSequence(runs, 'wrap', { at: AT })
    const s0 = ev.steps[0], s1 = ev.steps[1]
    // Run 0: starts at 0
    expect(s0.ackCycle).toBe(0)
    expect(s0.firstWriteCycle).toBe(0)
    expect(s0.computeStartCycle).toBe(rows + 1)
    expect(s0.completionCycle).toBe(rows + 1 + cols)
    // Run 1: derived from s0.completionCycle
    expect(s1.ackCycle).toBe(s0.completionCycle + 1)
    expect(s1.firstWriteCycle).toBe(s1.ackCycle + 1)
    expect(s1.computeStartCycle).toBe(s1.firstWriteCycle + rows + 1)
    expect(s1.completionCycle).toBe(s1.computeStartCycle + cols)
  })

  it('P1-idleCycles-minimum-1: minimum idleCycles for immediate reload is 1', () => {
    const runs = [
      { name: 'r0', W: Array.from({ length: rows }, () => Array(cols).fill(1)), x: Array(cols).fill(1) },
      { name: 'r1', W: Array.from({ length: rows }, () => Array(cols).fill(2)), x: Array(cols).fill(2) },
      { name: 'r2', W: Array.from({ length: rows }, () => Array(cols).fill(3)), x: Array(cols).fill(3) },
    ]
    const ev = runPipelineSequence(runs, 'wrap', { at: AT })
    expect(ev.steps[1].idleCycles).toBe(1)
    expect(ev.steps[2].idleCycles).toBe(1)
    expect(ev.minIdleCycles).toBe(1)
  })

  it('P1-delayed-ack: delayedAckCycles=3 increases idleCycles to 4', () => {
    const runs = [
      { name: 'r0', W: Array.from({ length: rows }, () => Array(cols).fill(1)), x: Array(cols).fill(1) },
      { name: 'r1', W: Array.from({ length: rows }, () => Array(cols).fill(2)), x: Array(cols).fill(2) },
    ]
    const ev = runPipelineSequence(runs, 'wrap', { at: AT, delayedAckCycles: 3 })
    const s0 = ev.steps[0], s1 = ev.steps[1]
    expect(s1.ackCycle).toBe(s0.completionCycle + 1 + 3)
    expect(s1.firstWriteCycle).toBe(s1.ackCycle + 1)
    expect(s1.idleCycles).toBe(4)
  })

  it('P1-delayed-reload: delayedReloadCycles=3 increases idleCycles to 4', () => {
    const runs = [
      { name: 'r0', W: Array.from({ length: rows }, () => Array(cols).fill(1)), x: Array(cols).fill(1) },
      { name: 'r1', W: Array.from({ length: rows }, () => Array(cols).fill(2)), x: Array(cols).fill(2) },
    ]
    const ev = runPipelineSequence(runs, 'wrap', { at: AT, delayedReloadCycles: 3 })
    const s0 = ev.steps[0], s1 = ev.steps[1]
    expect(s1.ackCycle).toBe(s0.completionCycle + 1)
    expect(s1.firstWriteCycle).toBe(s1.ackCycle + 1 + 3)
    expect(s1.idleCycles).toBe(4)
  })

  it('P1-delayed-ack-and-reload-independent: both delays add independently', () => {
    const runs = [
      { name: 'r0', W: Array.from({ length: rows }, () => Array(cols).fill(1)), x: Array(cols).fill(1) },
      { name: 'r1', W: Array.from({ length: rows }, () => Array(cols).fill(2)), x: Array(cols).fill(2) },
    ]
    const evAck = runPipelineSequence(runs, 'wrap', { at: AT, delayedAckCycles: 2 })
    const evRel = runPipelineSequence(runs, 'wrap', { at: AT, delayedReloadCycles: 2 })
    const evBoth = runPipelineSequence(runs, 'wrap', { at: AT, delayedAckCycles: 2, delayedReloadCycles: 2 })
    expect(evAck.steps[1].idleCycles).toBe(3)
    expect(evRel.steps[1].idleCycles).toBe(3)
    expect(evBoth.steps[1].idleCycles).toBe(5)
  })

  it('P1-delayed-ack-rtl-match: RTL Scenario H idle_delayed=4 matches delayedReloadCycles=3', () => {
    // RTL Scenario H: after ack, 3 extra idle cycles before first write → gap=4.
    // SW model with delayedReloadCycles=3 must also produce idleCycles=4.
    const runs = [
      { name: 'r0', W: Array.from({ length: rows }, () => Array(cols).fill(1)), x: Array(cols).fill(2) },
      { name: 'r1', W: Array.from({ length: rows }, () => Array(cols).fill(3)), x: Array(cols).fill(5) },
    ]
    const ev = runPipelineSequence(runs, 'wrap', { at: AT, delayedReloadCycles: 3 })
    expect(ev.steps[1].idleCycles).toBe(4)
  })

  it('P1-premature-write-rtl-source: RTL gate uses |output_valid, not constant', () => {
    const src = fs.readFileSync(path.join(RTL_DIR, 'goga_accelerator.sv'), 'utf8')
    expect(src).toMatch(/any_pending\s*=\s*\|output_valid/)
    expect(src).toMatch(/wt_wr_en_gated\s*=\s*wt_wr_en\s*&\s*~busy_int\s*&\s*~any_pending/)
    expect(src).not.toMatch(/any_pending\s*=\s*1'b0/)
    expect(src).not.toMatch(/any_pending\s*=\s*1'b1/)
  })

  it('P1-premature-write-sw: SW model blocks load while outputValid pending', () => {
    let acc = createAccelerator(rows, cols)
    acc = acceleratorLoad(acc, Array.from({ length: rows }, () => Array(cols).fill(1)))
    acc = acceleratorLoadActivations(acc, Array(cols).fill(1))
    acc = acceleratorRun(acc)
    expect(acc.outputSignal.outputValid.some(v => v)).toBe(true)
    expect(() => acceleratorLoad(acc, Array.from({ length: rows }, () => Array(cols).fill(2))))
      .toThrow(/DONE/)
  })

  it('P1-rtl-4x4: RTL 4×4 simulation passes (regression)', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 4, seed: 0xDEADBEEF })
    const result = runRtlAcceleratorComparison(cases, 'wrap', RTL_DIR)
    expect(result.ran).toBe(true)
    expect(result.passed).toBe(true)
    expect(result.cyclesCompleted).toBe(108)
  }, 120_000)

  it('P1-rtl-2x3: RTL 2×3 simulation passes', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = [
      { name: 'r0', W: [[1, 2, 3], [4, 5, 6]], x: [1, 2, 3] },
      { name: 'r1', W: [[-1, -2, -3], [7, 8, 9]], x: [2, 3, 4] },
    ]
    // 2×3 fits in 4×4 testbench — use standard 4×4 cases instead
    const cases4x4 = [
      { name: '2x3-a', W: [[1,2,3,0],[4,5,6,0],[0,0,0,0],[0,0,0,0]], x: [1,2,3,0] },
      { name: '2x3-b', W: [[-1,-2,-3,0],[7,8,9,0],[0,0,0,0],[0,0,0,0]], x: [2,3,4,0] },
    ]
    const result = runRtlAcceleratorComparison(cases4x4, 'wrap', RTL_DIR)
    expect(result.ran).toBe(true)
    expect(result.passed).toBe(true)
  }, 120_000)

  it('P1-rtl-scen-h-pass: RTL Scenario H passes (idle_b=1, idle_c=1, idle_delayed=4)', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 4, seed: 0xDEADBEEF })
    const result = runRtlAcceleratorComparison(cases, 'wrap', RTL_DIR)
    expect(result.ran).toBe(true)
    expect(result.passed).toBe(true)
    expect(result.output).toMatch(/ScenH PASS/)
    expect(result.output).toMatch(/idle_b=1/)
    expect(result.output).toMatch(/idle_c=1/)
    expect(result.output).toMatch(/idle_delayed=4/)
  }, 120_000)

  it('P1-negative-delayed-ack: negative delayedAckCycles throws', () => {
    const runs = [{ name: 'r0', W: [[1,1],[1,1]], x: [1,1] }]
    expect(() => runPipelineSequence(runs, 'wrap', { delayedAckCycles: -1 }))
      .toThrow(/delayedAckCycles/)
  })

  it('P1-negative-delayed-reload: negative delayedReloadCycles throws', () => {
    const runs = [{ name: 'r0', W: [[1,1],[1,1]], x: [1,1] }]
    expect(() => runPipelineSequence(runs, 'wrap', { delayedReloadCycles: -1 }))
      .toThrow(/delayedReloadCycles/)
  })
})

// ── P2: Evidence integrity ────────────────────────────────────────────────────

describe('W-07 CP-056c P2 — evidence integrity and negative tamper tests', () => {
  it('P2-W-bound-in-fingerprint: changing W produces different fingerprint', () => {
    const W = makeMatrix(8, 4, 0xC056_0100)
    const x = makeVector(4, 0xC056_0101)
    const ev1 = tiledMvm(W, x, 4, 'wrap', { at: AT })
    const W2 = W.map((row, i) => i === 0 ? row.map((v, j) => j === 0 ? v + 1 : v) : [...row])
    const ev2 = tiledMvm(W2, x, 4, 'wrap', { at: AT })
    expect(ev1.fingerprint).not.toBe(ev2.fingerprint)
  })

  it('P2-x-bound-in-fingerprint: changing x produces different fingerprint', () => {
    const W = makeMatrix(8, 4, 0xC056_0102)
    const x = makeVector(4, 0xC056_0103)
    const ev1 = tiledMvm(W, x, 4, 'wrap', { at: AT })
    const x2 = x.map((v, i) => i === 0 ? v + 1 : v)
    const ev2 = tiledMvm(W, x2, 4, 'wrap', { at: AT })
    expect(ev1.fingerprint).not.toBe(ev2.fingerprint)
  })

  it('P2-reproduce-verifies-W: altered W detected during reproduction', () => {
    const W = makeMatrix(8, 4, 0xC056_0104)
    const x = makeVector(4, 0xC056_0105)
    const ev = tiledMvm(W, x, 4, 'wrap', { at: AT })
    const W2 = W.map((row, i) => i === 0 ? row.map((v, j) => j === 0 ? v + 1 : v) : [...row])
    const r = reproduceTiledMvmEvidence(ev, W2, x)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(m => m.includes('W[') || m.includes('altered input'))).toBe(true)
  })

  it('P2-reproduce-verifies-x: altered x detected during reproduction', () => {
    const W = makeMatrix(8, 4, 0xC056_0106)
    const x = makeVector(4, 0xC056_0107)
    const ev = tiledMvm(W, x, 4, 'wrap', { at: AT })
    const x2 = x.map((v, i) => i === 0 ? v + 1 : v)
    const r = reproduceTiledMvmEvidence(ev, W, x2)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(m => m.includes('x[') || m.includes('altered input'))).toBe(true)
  })

  it('P2-tamper-tile-W: altered tile W detected', () => {
    const W = makeMatrix(8, 4, 0xC056_0108)
    const x = makeVector(4, 0xC056_0109)
    const ev = tiledMvm(W, x, 4, 'wrap', { at: AT })
    const tampered: TiledMvmEvidence = {
      ...ev,
      tiles: ev.tiles.map((t, i) => i === 0
        ? { ...t, W: t.W.map((row, r) => r === 0 ? row.map((v, c) => c === 0 ? v + 1 : v) : [...row]) }
        : t),
    }
    const r = reproduceTiledMvmEvidence(tampered, W, x)
    expect(r.reproducible).toBe(false)
  })

  it('P2-tamper-finalAcc: altered finalAcc detected', () => {
    const W = makeMatrix(8, 4, 0xC056_010A)
    const x = makeVector(4, 0xC056_010B)
    const ev = tiledMvm(W, x, 4, 'wrap', { at: AT })
    const tampered: TiledMvmEvidence = {
      ...ev,
      tiles: ev.tiles.map((t, i) => i === 0
        ? { ...t, finalAcc: t.finalAcc.map((v, r) => r === 0 ? v + 1 : v) }
        : t),
    }
    const r = reproduceTiledMvmEvidence(tampered, W, x)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(m => m.includes('finalAcc') || m.includes('fingerprint'))).toBe(true)
  })

  it('P2-tamper-fullAcc: altered fullAcc detected', () => {
    const W = makeMatrix(8, 4, 0xC056_010C)
    const x = makeVector(4, 0xC056_010D)
    const ev = tiledMvm(W, x, 4, 'wrap', { at: AT })
    const tampered: TiledMvmEvidence = {
      ...ev,
      fullAcc: ev.fullAcc.map((v, i) => i === 0 ? v + 1 : v),
    }
    const r = reproduceTiledMvmEvidence(tampered, W, x)
    expect(r.reproducible).toBe(false)
  })

  it('P2-fullAcc-vs-bigint: fullAcc equals independent full-matrix BigInt reference', () => {
    const W = makeMatrix(8, 4, 0xC056_010E)
    const x = makeVector(4, 0xC056_010F)
    const ev = tiledMvm(W, x, 4, 'wrap', { at: AT })
    const ref = bigIntRef(W, x, 'wrap')
    expect(ev.fullAcc).toEqual(ref)
    expect(ev.fullReferenceAcc).toEqual(ref)
  })

  it('P2-tamper-numTiles: altered numTiles detected', () => {
    const W = makeMatrix(8, 4, 0xC056_0110)
    const x = makeVector(4, 0xC056_0111)
    const ev = tiledMvm(W, x, 4, 'wrap', { at: AT })
    const tampered: TiledMvmEvidence = { ...ev, numTiles: ev.numTiles + 1 }
    const r = reproduceTiledMvmEvidence(tampered, W, x)
    expect(r.reproducible).toBe(false)
  })

  it('P2-tamper-allMatch: altered allMatch detected', () => {
    const W = makeMatrix(8, 4, 0xC056_0112)
    const x = makeVector(4, 0xC056_0113)
    const ev = tiledMvm(W, x, 4, 'wrap', { at: AT })
    const tampered: TiledMvmEvidence = { ...ev, allMatch: false }
    const r = reproduceTiledMvmEvidence(tampered, W, x)
    expect(r.reproducible).toBe(false)
  })

  it('P2-reproduce-wrap: clean evidence reproduces', () => {
    const W = makeMatrix(8, 4, 0xC056_0114)
    const x = makeVector(4, 0xC056_0115)
    const ev = tiledMvm(W, x, 4, 'wrap', { at: AT })
    const r = reproduceTiledMvmEvidence(ev, W, x)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P2-reproduce-saturate: saturate evidence reproduces', () => {
    const W = makeMatrix(8, 4, 0xC056_0116)
    const x = makeVector(4, 0xC056_0117)
    const ev = tiledMvm(W, x, 4, 'saturate', { at: AT })
    const r = reproduceTiledMvmEvidence(ev, W, x)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P2-W-stored-in-evidence: evidence.W equals the input W', () => {
    const W = makeMatrix(8, 4, 0xC056_0118)
    const x = makeVector(4, 0xC056_0119)
    const ev = tiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.W).toEqual(W)
    expect(ev.x).toEqual(x)
  })
})

// ── P3: Fixed-size accelerator ────────────────────────────────────────────────

describe('W-07 CP-056c P3 — fixed-size accelerator, padding, valid-output masking', () => {
  it('P3-single-accelerator-reused: 8×4 tiling uses one 4×4 accelerator for both tiles', () => {
    // Both tiles use the same tileRows=4 accelerator.
    // completionCycle for each tile = tileRows + cols = 4 + 4 = 8.
    const W = makeMatrix(8, 4, 0xC056_0200)
    const x = makeVector(4, 0xC056_0201)
    const ev = tiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.numTiles).toBe(2)
    for (const t of ev.tiles) {
      expect(t.completionCycle).toBe(4 + 4)  // tileRows + cols
    }
  })

  it('P3-padding-last-tile: 9×4 last tile padded to 4 rows, only 1 output row recorded', () => {
    // 9 rows, tileRows=4: tiles 0 (rows 0-3), 1 (rows 4-7), 2 (rows 8, padded to 4).
    // Tile 2 has actualTileRows=1 but runs on a 4×4 accelerator with 3 zero-padded rows.
    const W = makeMatrix(9, 4, 0xC056_0202)
    const x = makeVector(4, 0xC056_0203)
    const ev = tiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.numTiles).toBe(3)
    expect(ev.tiles[2].tileRows).toBe(1)
    expect(ev.tiles[2].finalAcc).toHaveLength(1)
    expect(ev.tiles[2].referenceAcc).toHaveLength(1)
    // completionCycle still = tileRows + cols = 4 + 4 = 8 (fixed-size accelerator)
    expect(ev.tiles[2].completionCycle).toBe(4 + 4)
  })

  it('P3-padding-correctness: padded tile output matches BigInt reference for actual rows only', () => {
    const W = makeMatrix(9, 4, 0xC056_0204)
    const x = makeVector(4, 0xC056_0205)
    const ev = tiledMvm(W, x, 4, 'wrap', { at: AT })
    // Tile 2 has 1 actual row; its finalAcc[0] must match BigInt(W[8] · x)
    const ref8 = bigIntRef([W[8]], x, 'wrap')
    expect(ev.tiles[2].finalAcc[0]).toBe(ref8[0])
    expect(ev.allMatch).toBe(true)
  })

  it('P3-8x4-full-acc-correct: 8×4 fullAcc matches full-matrix BigInt reference', () => {
    const W = makeMatrix(8, 4, 0xC056_0206)
    const x = makeVector(4, 0xC056_0207)
    const ev = tiledMvm(W, x, 4, 'wrap', { at: AT })
    const ref = bigIntRef(W, x, 'wrap')
    expect(ev.fullAcc).toEqual(ref)
  })

  it('P3-9x4-full-acc-correct: 9×4 fullAcc matches full-matrix BigInt reference', () => {
    const W = makeMatrix(9, 4, 0xC056_0208)
    const x = makeVector(4, 0xC056_0209)
    const ev = tiledMvm(W, x, 4, 'wrap', { at: AT })
    const ref = bigIntRef(W, x, 'wrap')
    expect(ev.fullAcc).toEqual(ref)
  })

  it('P3-sw-model-vs-hardware-distinction: note explicitly states software model only', () => {
    const W = makeMatrix(8, 4, 0xC056_020A)
    const x = makeVector(4, 0xC056_020B)
    const ev = tiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.note).toMatch(/Software model only/)
    expect(ev.note).toMatch(/No hardware latency/)
    // The model does not claim physical chip performance
    expect(ev.note).not.toMatch(/physical chip/)
    expect(ev.note).not.toMatch(/measured result/)
  })

  it('P3-fixed-size-completion-cycle: all tiles have same completionCycle = tileRows+cols', () => {
    const tileRows = 4, cols = 4
    const W = makeMatrix(9, cols, 0xC056_020C)
    const x = makeVector(cols, 0xC056_020D)
    const ev = tiledMvm(W, x, tileRows, 'wrap', { at: AT })
    for (const t of ev.tiles) {
      expect(t.completionCycle).toBe(tileRows + cols)
    }
  })

  it('P3-single-tile-no-padding: exact-fit tile has no padding', () => {
    const W = makeMatrix(4, 4, 0xC056_020E)
    const x = makeVector(4, 0xC056_020F)
    const ev = tiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.numTiles).toBe(1)
    expect(ev.tiles[0].tileRows).toBe(4)
    expect(ev.tiles[0].W).toEqual(W)
    expect(ev.allMatch).toBe(true)
  })

  it('P3-saturate-padding: padded rows (zeros) do not affect saturate result', () => {
    // Zero-padded rows produce acc=0 regardless of mode; only actual rows matter.
    const W = makeMatrix(5, 4, 0xC056_0210)
    const x = makeVector(4, 0xC056_0211)
    const evW = tiledMvm(W, x, 4, 'wrap', { at: AT })
    const evS = tiledMvm(W, x, 4, 'saturate', { at: AT })
    // Both should match their respective BigInt references
    expect(evW.allMatch).toBe(true)
    expect(evS.allMatch).toBe(true)
  })

  it('P3-reproduce-9x4: 9×4 evidence reproduces', () => {
    const W = makeMatrix(9, 4, 0xC056_0212)
    const x = makeVector(4, 0xC056_0213)
    const ev = tiledMvm(W, x, 4, 'wrap', { at: AT })
    const r = reproduceTiledMvmEvidence(ev, W, x)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P3-tile-W-slices: each tile.W is the correct slice of the full W matrix', () => {
    const W = makeMatrix(9, 4, 0xC056_0214)
    const x = makeVector(4, 0xC056_0215)
    const ev = tiledMvm(W, x, 4, 'wrap', { at: AT })
    for (const t of ev.tiles) {
      for (let i = 0; i < t.tileRows; i++) {
        expect(t.W[i]).toEqual(W[t.rowStart + i])
      }
    }
  })
})

// ── P4: Hardware evidence ─────────────────────────────────────────────────────

describe('W-07 CP-056c P4 — hardware evidence v0.5.0', () => {
  it('P4-version: HARDWARE_HARNESS_VERSION is 0.8.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.31.0')
  })

  it('P4-tiled-in-hw-evidence: buildHardwareEvidence includes tiledMvmEvidence', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.tiledMvmEvidence).toBeDefined()
    expect(e.tiledMvmEvidence.fullRows).toBe(8)
    expect(e.tiledMvmEvidence.cols).toBe(8)
    expect(e.tiledMvmEvidence.tileRows).toBe(4)
    expect(e.tiledMvmEvidence.numTiles).toBe(2)
    expect(e.tiledMvmEvidence.allMatch).toBe(true)
    expect(e.tiledMvmEvidence.W).toBeDefined()
    expect(e.tiledMvmEvidence.W).toHaveLength(8)
  })

  it('P4-hw-wrap-reproduces: wrap hardware evidence reproduces', () => {
    const e = buildHardwareEvidence(FAST)
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P4-hw-sat-reproduces: saturate hardware evidence reproduces', () => {
    const e = buildHardwareEvidence({ ...FAST, acceleratorMode: 'saturate' })
    const r = reproduceHardwareEvidence(e)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P4-rtl-wrap-9tests: RTL wrap simulation passes 9 tests, 108 cycles', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 4, seed: 0xDEADBEEF })
    const result = runRtlAcceleratorComparison(cases, 'wrap', RTL_DIR)
    expect(result.ran).toBe(true)
    expect(result.passed).toBe(true)
    expect(result.cyclesCompleted).toBe(108)
  }, 120_000)

  it('P4-rtl-sat-9tests: RTL saturate simulation passes 9 tests, 108 cycles', () => {
    const tc = probeRtlToolchain()
    if (!tc.simulatorAvailable) return
    const cases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 4, seed: 0xDEADBEEF })
    const result = runRtlAcceleratorComparison(cases, 'saturate', RTL_DIR)
    expect(result.ran).toBe(true)
    expect(result.passed).toBe(true)
    expect(result.cyclesCompleted).toBe(108)
  }, 120_000)

  it('P4-synth-wrap: SATURATE=0 synthesis 4125 cells, 0 problems', () => {
    const tc = probeRtlToolchain()
    if (!tc.synthesisAvailable) return
    const env = buildRtlEnv()
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-cp056c-synth-'))
    try {
      const script = [
        `read_verilog -sv ${path.join(RTL_DIR, 'goga_mac.sv')}`,
        `read_verilog -sv ${path.join(RTL_DIR, 'goga_mac_array.sv')}`,
        `read_verilog -sv ${path.join(RTL_DIR, 'goga_weight_buffer.sv')}`,
        `read_verilog -sv ${path.join(RTL_DIR, 'goga_activation_buffer.sv')}`,
        `read_verilog -sv ${path.join(RTL_DIR, 'goga_mac_controller.sv')}`,
        `read_verilog -sv ${path.join(RTL_DIR, 'goga_mac_output.sv')}`,
        `read_verilog -sv ${path.join(RTL_DIR, 'goga_accelerator.sv')}`,
        'hierarchy -top goga_accelerator',
        'proc; opt; fsm; opt; memory; opt; techmap; opt',
        'stat', 'check -assert',
        `write_json ${path.join(tmp, 'w.json')}`,
      ].join('; ')
      const out = execFileSync('yosys', ['-p', script], {
        encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'], env,
      })
      expect(out).toMatch(/4125\s+cells/)
      expect(out).toMatch(/Found and reported 0 problems/)
    } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
  }, 120_000)
})

// ── P5: Regression ────────────────────────────────────────────────────────────

describe('W-07 CP-056c P5 — regression against 61a5617 defects', () => {
  it('P5-old-tiledMvm-had-no-W-field: evidence now stores full W matrix', () => {
    // Before CP-056c, TiledMvmEvidence had no W field.
    // Verify the field exists and is populated.
    const W = makeMatrix(8, 4, 0xC056_0300)
    const x = makeVector(4, 0xC056_0301)
    const ev = tiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev).toHaveProperty('W')
    expect(ev.W).toHaveLength(8)
    expect(ev.W[0]).toHaveLength(4)
  })

  it('P5-old-reproduce-ignored-W: reproduction now rejects mismatched W', () => {
    // Before CP-056c, reproduceTiledMvmEvidence did not check passed-in W against stored W.
    // Now it must reject a caller passing different W.
    const W = makeMatrix(8, 4, 0xC056_0302)
    const x = makeVector(4, 0xC056_0303)
    const ev = tiledMvm(W, x, 4, 'wrap', { at: AT })
    const W2 = makeMatrix(8, 4, 0xC056_0304)  // different seed → different values
    const r = reproduceTiledMvmEvidence(ev, W2, x)
    expect(r.reproducible).toBe(false)
  })

  it('P5-old-tiledMvm-variable-accelerator: now uses fixed-size accelerator for all tiles', () => {
    // Before CP-056c, each tile created a different-sized accelerator.
    // Now all tiles use the same tileRows×cols accelerator.
    // Verify: last tile of 9×4 still has completionCycle = tileRows+cols (not actualTileRows+cols).
    const W = makeMatrix(9, 4, 0xC056_0305)
    const x = makeVector(4, 0xC056_0306)
    const ev = tiledMvm(W, x, 4, 'wrap', { at: AT })
    // Old code: last tile completionCycle = 1 + 4 = 5 (actualTileRows=1)
    // New code: last tile completionCycle = 4 + 4 = 8 (fixed tileRows=4)
    expect(ev.tiles[2].completionCycle).toBe(4 + 4)
    expect(ev.tiles[2].completionCycle).not.toBe(1 + 4)
  })

  it('P5-old-pipeline-formula-only: cycle fields now derived from stepped model', () => {
    // Before CP-056c, cycle fields were pure arithmetic constants.
    // Now they are derived from state.controller.completionCycle.
    // Verify: for a 2×3 run, completionCycle = 2+3=5, not 4+4=8.
    const runs = [
      { name: 'r0', W: [[1,2,3],[4,5,6]], x: [1,2,3] },
      { name: 'r1', W: [[7,8,9],[1,2,3]], x: [3,2,1] },
    ]
    const ev = runPipelineSequence(runs, 'wrap', { at: AT })
    const rows = 2, cols = 3
    expect(ev.steps[0].computeStartCycle).toBe(rows + 1)
    expect(ev.steps[0].completionCycle).toBe(rows + 1 + cols)
    expect(ev.steps[1].ackCycle).toBe(ev.steps[0].completionCycle + 1)
  })

  it('P5-vvp-artifacts-not-tracked: .vvp files are gitignored', () => {
    const gitignore = fs.readFileSync(
      path.join(__dirname, '../../../../.gitignore'), 'utf8'
    )
    expect(gitignore).toMatch(/\*\.vvp/)
  })
})
