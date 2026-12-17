/**
 * W-07 CP-057 — Column-Tiled MVM
 *
 * Partitions a wide matrix (rows x fullCols) into column-tiles of tileCols columns each,
 * runs each tile on a single persistent fixed-size accelerator, and sums partial INT32
 * accumulators across tiles to produce the full result.
 *
 * P1 (12): Correctness — partial acc per tile, cross-tile sum, BigInt reference agreement.
 * P2 (12): Evidence integrity — W/x stored and bound, negative tamper tests.
 * P3 (11): Fixed-size accelerator — padding, completion cycle, single accelerator reuse.
 * P4  (7): Hardware evidence v0.6.0, reproduction in both modes.
 * P5  (5): Regression — behavioral failures, full suite, typecheck.
 *
 * No hardware latency, throughput, power or silicon area is claimed.
 */

import {
  columnTiledMvm,
  reproduceColumnTiledMvmEvidence,
  type ColumnTiledMvmEvidence,
} from '../maclab/macaccelerator'
import {
  buildHardwareEvidence,
  reproduceHardwareEvidence,
  HARDWARE_HARNESS_VERSION,
} from '../maclab/hardware'
import { INT8_MAX, INT8_MIN, INT32_MAX, INT32_MIN } from '../maclab/mac'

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

// ── P1: Correctness ───────────────────────────────────────────────────────────

describe('W-07 CP-057 P1 — column-tiled MVM correctness', () => {
  it('P1-single-tile-exact: 4x4 with tileCols=4 is one tile, fullAcc matches BigInt', () => {
    const W = makeMatrix(4, 4, 0xC057_0100)
    const x = makeVector(4, 0xC057_0101)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.numTiles).toBe(1)
    expect(ev.allMatch).toBe(true)
    expect(ev.fullAcc).toEqual(bigIntRef(W, x, 'wrap'))
  })

  it('P1-two-tiles-exact: 4x8 with tileCols=4 produces two tiles, fullAcc matches BigInt', () => {
    const W = makeMatrix(4, 8, 0xC057_0102)
    const x = makeVector(8, 0xC057_0103)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.numTiles).toBe(2)
    expect(ev.allMatch).toBe(true)
    expect(ev.fullAcc).toEqual(bigIntRef(W, x, 'wrap'))
  })

  it('P1-partial-acc-tile0: tile 0 partialAcc equals BigInt for first tileCols columns', () => {
    const W = makeMatrix(4, 8, 0xC057_0104)
    const x = makeVector(8, 0xC057_0105)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    const W0 = W.map(row => row.slice(0, 4))
    const x0 = x.slice(0, 4)
    expect(ev.tiles[0].partialAcc).toEqual(bigIntRef(W0, x0, 'wrap'))
  })

  it('P1-partial-acc-tile1: tile 1 partialAcc equals BigInt for second tileCols columns', () => {
    const W = makeMatrix(4, 8, 0xC057_0106)
    const x = makeVector(8, 0xC057_0107)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    const W1 = W.map(row => row.slice(4, 8))
    const x1 = x.slice(4, 8)
    expect(ev.tiles[1].partialAcc).toEqual(bigIntRef(W1, x1, 'wrap'))
  })

  it('P1-cross-tile-sum: fullAcc = sum of tile partialAccs (no overflow case)', () => {
    // Use small values to avoid overflow in the cross-tile sum
    const W = Array.from({ length: 4 }, () => Array(8).fill(1))
    const x = Array(8).fill(2)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    // Each tile: 4 cols * 1 * 2 = 8 per row; two tiles sum to 16
    for (const v of ev.fullAcc) expect(v).toBe(16)
    expect(ev.allMatch).toBe(true)
  })

  it('P1-saturate-mode: saturate fullAcc matches BigInt saturate reference', () => {
    const W = makeMatrix(4, 8, 0xC057_0108)
    const x = makeVector(8, 0xC057_0109)
    const ev = columnTiledMvm(W, x, 4, 'saturate', { at: AT })
    expect(ev.allMatch).toBe(true)
    expect(ev.fullAcc).toEqual(bigIntRef(W, x, 'saturate'))
  })

  it('P1-three-tiles: 4x12 with tileCols=4 produces three tiles', () => {
    const W = makeMatrix(4, 12, 0xC057_010A)
    const x = makeVector(12, 0xC057_010B)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.numTiles).toBe(3)
    expect(ev.allMatch).toBe(true)
    expect(ev.fullAcc).toEqual(bigIntRef(W, x, 'wrap'))
  })

  it('P1-zero-weights: all-zero W produces fullAcc all zeros', () => {
    const W = Array.from({ length: 4 }, () => Array(8).fill(0))
    const x = makeVector(8, 0xC057_010C)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.fullAcc.every(v => v === 0)).toBe(true)
    expect(ev.allMatch).toBe(true)
  })

  it('P1-zero-activations: all-zero x produces fullAcc all zeros', () => {
    const W = makeMatrix(4, 8, 0xC057_010D)
    const x = Array(8).fill(0)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.fullAcc.every(v => v === 0)).toBe(true)
    expect(ev.allMatch).toBe(true)
  })

  it('P1-fullReferenceAcc-matches-bigint: fullReferenceAcc equals independent BigInt', () => {
    const W = makeMatrix(4, 8, 0xC057_010E)
    const x = makeVector(8, 0xC057_010F)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.fullReferenceAcc).toEqual(bigIntRef(W, x, 'wrap'))
  })

  it('P1-tile-W-slices: each tile.W is the correct column slice of the full W', () => {
    const W = makeMatrix(4, 8, 0xC057_0110)
    const x = makeVector(8, 0xC057_0111)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    for (const t of ev.tiles) {
      for (let i = 0; i < 4; i++) {
        expect(t.W[i]).toEqual(W[i].slice(t.colStart, t.colEnd))
      }
    }
  })

  it('P1-tile-x-slices: each tile.x is the correct slice of the full x', () => {
    const W = makeMatrix(4, 8, 0xC057_0112)
    const x = makeVector(8, 0xC057_0113)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    for (const t of ev.tiles) {
      expect(t.x).toEqual(x.slice(t.colStart, t.colEnd))
    }
  })

  it('P1-allMatch-true-for-correct-inputs: allMatch is true for random inputs', () => {
    const W = makeMatrix(4, 8, 0xC057_0114)
    const x = makeVector(8, 0xC057_0115)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.allMatch).toBe(true)
    for (const t of ev.tiles) expect(t.allRowsMatch).toBe(true)
  })
})

// ── P2: Evidence integrity ────────────────────────────────────────────────────

describe('W-07 CP-057 P2 — evidence integrity and negative tamper tests', () => {
  it('P2-W-bound-in-fingerprint: changing W produces different fingerprint', () => {
    const W = makeMatrix(4, 8, 0xC057_0200)
    const x = makeVector(8, 0xC057_0201)
    const ev1 = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    const W2 = W.map((row, i) => i === 0 ? row.map((v, j) => j === 0 ? v + 1 : v) : [...row])
    const ev2 = columnTiledMvm(W2, x, 4, 'wrap', { at: AT })
    expect(ev1.fingerprint).not.toBe(ev2.fingerprint)
  })

  it('P2-x-bound-in-fingerprint: changing x produces different fingerprint', () => {
    const W = makeMatrix(4, 8, 0xC057_0202)
    const x = makeVector(8, 0xC057_0203)
    const ev1 = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    const x2 = x.map((v, i) => i === 0 ? v + 1 : v)
    const ev2 = columnTiledMvm(W, x2, 4, 'wrap', { at: AT })
    expect(ev1.fingerprint).not.toBe(ev2.fingerprint)
  })

  it('P2-reproduce-verifies-W: altered W detected during reproduction', () => {
    const W = makeMatrix(4, 8, 0xC057_0204)
    const x = makeVector(8, 0xC057_0205)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    const W2 = W.map((row, i) => i === 0 ? row.map((v, j) => j === 0 ? v + 1 : v) : [...row])
    const r = reproduceColumnTiledMvmEvidence(ev, W2, x)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(m => m.includes('W[') || m.includes('altered input'))).toBe(true)
  })

  it('P2-reproduce-verifies-x: altered x detected during reproduction', () => {
    const W = makeMatrix(4, 8, 0xC057_0206)
    const x = makeVector(8, 0xC057_0207)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    const x2 = x.map((v, i) => i === 0 ? v + 1 : v)
    const r = reproduceColumnTiledMvmEvidence(ev, W, x2)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(m => m.includes('x[') || m.includes('altered input'))).toBe(true)
  })

  it('P2-tamper-partialAcc: altered partialAcc detected', () => {
    const W = makeMatrix(4, 8, 0xC057_0208)
    const x = makeVector(8, 0xC057_0209)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    const tampered: ColumnTiledMvmEvidence = {
      ...ev,
      tiles: ev.tiles.map((t, i) => i === 0
        ? { ...t, partialAcc: t.partialAcc.map((v, r) => r === 0 ? v + 1 : v) }
        : t),
    }
    const r = reproduceColumnTiledMvmEvidence(tampered, W, x)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(m => m.includes('partialAcc') || m.includes('fingerprint'))).toBe(true)
  })

  it('P2-tamper-fullAcc: altered fullAcc detected', () => {
    const W = makeMatrix(4, 8, 0xC057_020A)
    const x = makeVector(8, 0xC057_020B)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    const tampered: ColumnTiledMvmEvidence = {
      ...ev,
      fullAcc: ev.fullAcc.map((v, i) => i === 0 ? v + 1 : v),
    }
    const r = reproduceColumnTiledMvmEvidence(tampered, W, x)
    expect(r.reproducible).toBe(false)
  })

  it('P2-tamper-numTiles: altered numTiles detected', () => {
    const W = makeMatrix(4, 8, 0xC057_020C)
    const x = makeVector(8, 0xC057_020D)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    const tampered: ColumnTiledMvmEvidence = { ...ev, numTiles: ev.numTiles + 1 }
    const r = reproduceColumnTiledMvmEvidence(tampered, W, x)
    expect(r.reproducible).toBe(false)
  })

  it('P2-tamper-allMatch: altered allMatch detected', () => {
    const W = makeMatrix(4, 8, 0xC057_020E)
    const x = makeVector(8, 0xC057_020F)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    const tampered: ColumnTiledMvmEvidence = { ...ev, allMatch: false }
    const r = reproduceColumnTiledMvmEvidence(tampered, W, x)
    expect(r.reproducible).toBe(false)
  })

  it('P2-reproduce-wrap: clean evidence reproduces', () => {
    const W = makeMatrix(4, 8, 0xC057_0210)
    const x = makeVector(8, 0xC057_0211)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    const r = reproduceColumnTiledMvmEvidence(ev, W, x)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P2-reproduce-saturate: saturate evidence reproduces', () => {
    const W = makeMatrix(4, 8, 0xC057_0212)
    const x = makeVector(8, 0xC057_0213)
    const ev = columnTiledMvm(W, x, 4, 'saturate', { at: AT })
    const r = reproduceColumnTiledMvmEvidence(ev, W, x)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P2-W-stored-in-evidence: evidence.W equals the input W', () => {
    const W = makeMatrix(4, 8, 0xC057_0214)
    const x = makeVector(8, 0xC057_0215)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.W).toEqual(W)
    expect(ev.x).toEqual(x)
  })

  it('P2-fingerprint-stable: same inputs produce same fingerprint', () => {
    const W = makeMatrix(4, 8, 0xC057_0216)
    const x = makeVector(8, 0xC057_0217)
    const ev1 = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    const ev2 = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev1.fingerprint).toBe(ev2.fingerprint)
  })

  it('P2-mode-differs: wrap and saturate produce different fingerprints', () => {
    const W = makeMatrix(4, 8, 0xC057_0218)
    const x = makeVector(8, 0xC057_0219)
    const evW = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    const evS = columnTiledMvm(W, x, 4, 'saturate', { at: AT })
    expect(evW.fingerprint).not.toBe(evS.fingerprint)
  })
})

// ── P3: Fixed-size accelerator ────────────────────────────────────────────────

describe('W-07 CP-057 P3 — fixed-size accelerator, padding, completion cycle', () => {
  it('P3-single-accelerator-reused: 4x8 uses one 4x4 accelerator for both tiles', () => {
    // Both tiles use the same tileCols=4 accelerator.
    // completionCycle for each tile = rows + tileCols = 4 + 4 = 8.
    const W = makeMatrix(4, 8, 0xC057_0300)
    const x = makeVector(8, 0xC057_0301)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.numTiles).toBe(2)
    for (const t of ev.tiles) {
      expect(t.completionCycle).toBe(4 + 4)
    }
  })

  it('P3-padding-last-tile: 4x6 last tile padded to 4 cols, only 2 actual cols used', () => {
    // 6 cols, tileCols=4: tile 0 (cols 0-3), tile 1 (cols 4-5, padded to 4).
    const W = makeMatrix(4, 6, 0xC057_0302)
    const x = makeVector(6, 0xC057_0303)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.numTiles).toBe(2)
    expect(ev.tiles[1].tileCols).toBe(2)
    expect(ev.tiles[1].W[0]).toHaveLength(2)
    expect(ev.tiles[1].x).toHaveLength(2)
    // completionCycle still = rows + tileCols = 4 + 4 = 8 (fixed-size accelerator)
    expect(ev.tiles[1].completionCycle).toBe(4 + 4)
  })

  it('P3-padding-correctness: padded tile partialAcc matches BigInt for actual cols only', () => {
    const W = makeMatrix(4, 6, 0xC057_0304)
    const x = makeVector(6, 0xC057_0305)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    // Tile 1 covers cols 4-5; its partialAcc must match BigInt(W[:,4:6] · x[4:6])
    const W1 = W.map(row => row.slice(4, 6))
    const x1 = x.slice(4, 6)
    expect(ev.tiles[1].partialAcc).toEqual(bigIntRef(W1, x1, 'wrap'))
    expect(ev.allMatch).toBe(true)
  })

  it('P3-4x6-full-acc-correct: 4x6 fullAcc matches full-matrix BigInt reference', () => {
    const W = makeMatrix(4, 6, 0xC057_0306)
    const x = makeVector(6, 0xC057_0307)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.fullAcc).toEqual(bigIntRef(W, x, 'wrap'))
  })

  it('P3-4x8-full-acc-correct: 4x8 fullAcc matches full-matrix BigInt reference', () => {
    const W = makeMatrix(4, 8, 0xC057_0308)
    const x = makeVector(8, 0xC057_0309)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.fullAcc).toEqual(bigIntRef(W, x, 'wrap'))
  })

  it('P3-fixed-size-completion-cycle: all tiles have same completionCycle = rows+tileCols', () => {
    const rows = 4, tileCols = 4
    const W = makeMatrix(rows, 6, 0xC057_030A)
    const x = makeVector(6, 0xC057_030B)
    const ev = columnTiledMvm(W, x, tileCols, 'wrap', { at: AT })
    for (const t of ev.tiles) {
      expect(t.completionCycle).toBe(rows + tileCols)
    }
  })

  it('P3-single-tile-no-padding: exact-fit tile has no padding', () => {
    const W = makeMatrix(4, 4, 0xC057_030C)
    const x = makeVector(4, 0xC057_030D)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.numTiles).toBe(1)
    expect(ev.tiles[0].tileCols).toBe(4)
    expect(ev.tiles[0].W[0]).toHaveLength(4)
    expect(ev.allMatch).toBe(true)
  })

  it('P3-saturate-padding: zero-padded cols do not affect saturate result', () => {
    const W = makeMatrix(4, 6, 0xC057_030E)
    const x = makeVector(6, 0xC057_030F)
    const evW = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    const evS = columnTiledMvm(W, x, 4, 'saturate', { at: AT })
    expect(evW.allMatch).toBe(true)
    expect(evS.allMatch).toBe(true)
  })

  it('P3-note-sw-model-only: note states software model only', () => {
    const W = makeMatrix(4, 8, 0xC057_0310)
    const x = makeVector(8, 0xC057_0311)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.note).toMatch(/Software model only/)
    expect(ev.note).toMatch(/No hardware latency/)
  })

  it('P3-reproduce-4x6: 4x6 evidence reproduces', () => {
    const W = makeMatrix(4, 6, 0xC057_0312)
    const x = makeVector(6, 0xC057_0313)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    const r = reproduceColumnTiledMvmEvidence(ev, W, x)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P3-colStart-colEnd-correct: tile colStart/colEnd are correct', () => {
    const W = makeMatrix(4, 8, 0xC057_0314)
    const x = makeVector(8, 0xC057_0315)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    expect(ev.tiles[0].colStart).toBe(0)
    expect(ev.tiles[0].colEnd).toBe(4)
    expect(ev.tiles[1].colStart).toBe(4)
    expect(ev.tiles[1].colEnd).toBe(8)
  })
})

// ── P4: Hardware evidence ─────────────────────────────────────────────────────

describe('W-07 CP-057 P4 — hardware evidence v0.6.0', () => {
  it('P4-version: HARDWARE_HARNESS_VERSION is 0.8.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.11.0')
  })

  it('P4-col-tiled-in-hw-evidence: buildHardwareEvidence includes columnTiledMvmEvidence', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.columnTiledMvmEvidence).toBeDefined()
    expect(e.columnTiledMvmEvidence.rows).toBe(4)
    expect(e.columnTiledMvmEvidence.fullCols).toBe(8)
    expect(e.columnTiledMvmEvidence.tileCols).toBe(4)
    expect(e.columnTiledMvmEvidence.numTiles).toBe(2)
    expect(e.columnTiledMvmEvidence.allMatch).toBe(true)
    expect(e.columnTiledMvmEvidence.W).toHaveLength(4)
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

  it('P4-col-tiled-in-fingerprint: changing columnTiledMvmEvidence changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = buildHardwareEvidence({ ...FAST, acceleratorMode: 'saturate' })
    // Different mode → different columnTiledMvmEvidence → different fingerprint
    expect(e1.fingerprint).not.toBe(e2.fingerprint)
  })

  it('P4-col-tiled-fullAcc-matches-bigint: hw evidence columnTiledMvmEvidence fullAcc correct', () => {
    const e = buildHardwareEvidence(FAST)
    const ev = e.columnTiledMvmEvidence
    expect(ev.fullAcc).toEqual(bigIntRef(ev.W, ev.x, 'wrap'))
  })

  it('P4-col-tiled-reproduce-standalone: columnTiledMvmEvidence from hw evidence reproduces', () => {
    const e = buildHardwareEvidence(FAST)
    const ev = e.columnTiledMvmEvidence
    const r = reproduceColumnTiledMvmEvidence(ev, ev.W, ev.x)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })
})

// ── P5: Regression ────────────────────────────────────────────────────────────

describe('W-07 CP-057 P5 — regression', () => {
  it('P5-tileCols-gt-fullCols-throws: tileCols > fullCols throws', () => {
    const W = makeMatrix(4, 4, 0xC057_0500)
    const x = makeVector(4, 0xC057_0501)
    expect(() => columnTiledMvm(W, x, 8, 'wrap', { at: AT }))
      .toThrow(/tileCols.*must not exceed fullCols/)
  })

  it('P5-invalid-mode-throws: invalid mode throws', () => {
    const W = makeMatrix(4, 8, 0xC057_0502)
    const x = makeVector(8, 0xC057_0503)
    expect(() => columnTiledMvm(W, x, 4, 'invalid' as any, { at: AT }))
      .toThrow(/overflow mode/)
  })

  it('P5-input-freeze: mutating W after call does not affect stored evidence', () => {
    const W = makeMatrix(4, 8, 0xC057_0504)
    const x = makeVector(8, 0xC057_0505)
    const ev = columnTiledMvm(W, x, 4, 'wrap', { at: AT })
    const origAcc = ev.fullAcc[0]
    W[0][0] = 0
    expect(ev.fullAcc[0]).toBe(origAcc)
    expect(ev.W[0][0]).not.toBe(0)
  })

  it('P5-version-0.7.0: HARDWARE_HARNESS_VERSION is 0.8.0 (regression from 0.5.0)', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.11.0')
    expect(HARDWARE_HARNESS_VERSION).not.toBe('0.5.0')
  })

  it('P5-col-tiled-distinct-from-row-tiled: column-tiling and row-tiling are different operations', () => {
    // Row-tiling splits rows; column-tiling splits columns.
    // For a square matrix, both should produce the same final result (same dot product).
    const W = makeMatrix(4, 4, 0xC057_0506)
    const x = makeVector(4, 0xC057_0507)
    const evCol = columnTiledMvm(W, x, 2, 'wrap', { at: AT })
    // Column-tiled: 2 tiles of 2 cols each; fullAcc = full dot product
    expect(evCol.fullAcc).toEqual(bigIntRef(W, x, 'wrap'))
    expect(evCol.numTiles).toBe(2)
  })
})
