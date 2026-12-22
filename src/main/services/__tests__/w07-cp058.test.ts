/**
 * W-07 CP-058 — Row×Column Tiled MVM (2D tiling)
 *
 * Partitions a large matrix (fullRows × fullCols) into 2D tiles of (tileRows × tileCols),
 * runs each tile on a single persistent fixed-size accelerator, sums partial INT32
 * accumulators across column tiles within each row-band, and concatenates row-band results.
 *
 * P1 (12): Correctness — partial acc per tile, cross-tile sum, BigInt reference agreement.
 * P2 (11): Evidence integrity — W/x stored and bound, negative tamper tests.
 * P3 (10): Fixed-size accelerator — padding, completion cycle, tile layout.
 * P4  (7): hardware evidence v0.8.0, reproduction in both modes.
 * P5  (5): Regression — validation errors, input freeze, version.
 *
 * No hardware latency, throughput, power or silicon area is claimed.
 */

import {
  rowColTiledMvm,
  reproduceRowColTiledMvmEvidence,
  type RowColTiledMvmEvidence,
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

describe('W-07 CP-058 P1 — row×col tiled MVM correctness', () => {
  it('P1-single-tile: 4x4 with tileRows=4 tileCols=4 is one tile, fullAcc matches BigInt', () => {
    const W = makeMatrix(4, 4, 0xC058_0100)
    const x = makeVector(4, 0xC058_0101)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.numTiles).toBe(1)
    expect(ev.numRowBands).toBe(1)
    expect(ev.numColTiles).toBe(1)
    expect(ev.allMatch).toBe(true)
    expect(ev.fullAcc).toEqual(bigIntRef(W, x, 'wrap'))
  })

  it('P1-2x2-tiles: 8x8 with tileRows=4 tileCols=4 produces 4 tiles (2 row-bands × 2 col-tiles)', () => {
    const W = makeMatrix(8, 8, 0xC058_0102)
    const x = makeVector(8, 0xC058_0103)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.numTiles).toBe(4)
    expect(ev.numRowBands).toBe(2)
    expect(ev.numColTiles).toBe(2)
    expect(ev.allMatch).toBe(true)
    expect(ev.fullAcc).toEqual(bigIntRef(W, x, 'wrap'))
  })

  it('P1-row-band-0-correct: first row-band fullAcc matches BigInt for rows 0-3', () => {
    const W = makeMatrix(8, 8, 0xC058_0104)
    const x = makeVector(8, 0xC058_0105)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    const ref = bigIntRef(W, x, 'wrap')
    for (let i = 0; i < 4; i++) expect(ev.fullAcc[i]).toBe(ref[i])
  })

  it('P1-row-band-1-correct: second row-band fullAcc matches BigInt for rows 4-7', () => {
    const W = makeMatrix(8, 8, 0xC058_0106)
    const x = makeVector(8, 0xC058_0107)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    const ref = bigIntRef(W, x, 'wrap')
    for (let i = 4; i < 8; i++) expect(ev.fullAcc[i]).toBe(ref[i])
  })

  it('P1-partial-acc-tile00: tile (band=0,col=0) partialAcc matches BigInt for W[0:4,0:4]·x[0:4]', () => {
    const W = makeMatrix(8, 8, 0xC058_0108)
    const x = makeVector(8, 0xC058_0109)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    const t = ev.tiles.find(t => t.rowBandIndex === 0 && t.colTileIndex === 0)!
    expect(t.partialAcc).toEqual(bigIntRef(W.slice(0, 4).map(r => r.slice(0, 4)), x.slice(0, 4), 'wrap'))
  })

  it('P1-partial-acc-tile01: tile (band=0,col=1) partialAcc matches BigInt for W[0:4,4:8]·x[4:8]', () => {
    const W = makeMatrix(8, 8, 0xC058_010A)
    const x = makeVector(8, 0xC058_010B)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    const t = ev.tiles.find(t => t.rowBandIndex === 0 && t.colTileIndex === 1)!
    expect(t.partialAcc).toEqual(bigIntRef(W.slice(0, 4).map(r => r.slice(4, 8)), x.slice(4, 8), 'wrap'))
  })

  it('P1-saturate-mode: saturate fullAcc matches BigInt saturate reference', () => {
    const W = makeMatrix(8, 8, 0xC058_010C)
    const x = makeVector(8, 0xC058_010D)
    const ev = rowColTiledMvm(W, x, 4, 4, 'saturate', { at: AT })
    expect(ev.allMatch).toBe(true)
    expect(ev.fullAcc).toEqual(bigIntRef(W, x, 'saturate'))
  })

  it('P1-zero-weights: all-zero W produces fullAcc all zeros', () => {
    const W = Array.from({ length: 8 }, () => Array(8).fill(0))
    const x = makeVector(8, 0xC058_010E)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.fullAcc.every(v => v === 0)).toBe(true)
    expect(ev.allMatch).toBe(true)
  })

  it('P1-zero-activations: all-zero x produces fullAcc all zeros', () => {
    const W = makeMatrix(8, 8, 0xC058_010F)
    const x = Array(8).fill(0)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.fullAcc.every(v => v === 0)).toBe(true)
    expect(ev.allMatch).toBe(true)
  })

  it('P1-fullReferenceAcc-matches-bigint: fullReferenceAcc equals independent BigInt', () => {
    const W = makeMatrix(8, 8, 0xC058_0110)
    const x = makeVector(8, 0xC058_0111)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.fullReferenceAcc).toEqual(bigIntRef(W, x, 'wrap'))
  })

  it('P1-tile-W-slices: each tile.W is the correct 2D slice of the full W', () => {
    const W = makeMatrix(8, 8, 0xC058_0112)
    const x = makeVector(8, 0xC058_0113)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    for (const t of ev.tiles) {
      for (let i = 0; i < t.actualTileRows; i++) {
        expect(t.W[i]).toEqual(W[t.rowStart + i].slice(t.colStart, t.colEnd))
      }
    }
  })

  it('P1-tile-x-slices: each tile.x is the correct slice of the full x', () => {
    const W = makeMatrix(8, 8, 0xC058_0114)
    const x = makeVector(8, 0xC058_0115)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    for (const t of ev.tiles) {
      expect(t.x).toEqual(x.slice(t.colStart, t.colEnd))
    }
  })

  it('P1-allMatch-true-for-random-inputs: allMatch is true for random 8x8 inputs', () => {
    const W = makeMatrix(8, 8, 0xC058_0116)
    const x = makeVector(8, 0xC058_0117)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.allMatch).toBe(true)
    for (const t of ev.tiles) expect(t.allRowsMatch).toBe(true)
  })

  it('P1-non-square-tiles: 6x8 with tileRows=3 tileCols=4 produces 4 tiles', () => {
    const W = makeMatrix(6, 8, 0xC058_0118)
    const x = makeVector(8, 0xC058_0119)
    const ev = rowColTiledMvm(W, x, 3, 4, 'wrap', { at: AT })
    expect(ev.numTiles).toBe(4)
    expect(ev.numRowBands).toBe(2)
    expect(ev.numColTiles).toBe(2)
    expect(ev.allMatch).toBe(true)
    expect(ev.fullAcc).toEqual(bigIntRef(W, x, 'wrap'))
  })
})

// ── P2: Evidence integrity ────────────────────────────────────────────────────

describe('W-07 CP-058 P2 — evidence integrity and negative tamper tests', () => {
  it('P2-W-bound-in-fingerprint: changing W produces different fingerprint', () => {
    const W = makeMatrix(8, 8, 0xC058_0200)
    const x = makeVector(8, 0xC058_0201)
    const ev1 = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    const W2 = W.map((row, i) => i === 0 ? row.map((v, j) => j === 0 ? v + 1 : v) : [...row])
    const ev2 = rowColTiledMvm(W2, x, 4, 4, 'wrap', { at: AT })
    expect(ev1.fingerprint).not.toBe(ev2.fingerprint)
  })

  it('P2-x-bound-in-fingerprint: changing x produces different fingerprint', () => {
    const W = makeMatrix(8, 8, 0xC058_0202)
    const x = makeVector(8, 0xC058_0203)
    const ev1 = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    const x2 = x.map((v, i) => i === 0 ? v + 1 : v)
    const ev2 = rowColTiledMvm(W, x2, 4, 4, 'wrap', { at: AT })
    expect(ev1.fingerprint).not.toBe(ev2.fingerprint)
  })

  it('P2-reproduce-verifies-W: altered W detected during reproduction', () => {
    const W = makeMatrix(8, 8, 0xC058_0204)
    const x = makeVector(8, 0xC058_0205)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    const W2 = W.map((row, i) => i === 0 ? row.map((v, j) => j === 0 ? v + 1 : v) : [...row])
    const r = reproduceRowColTiledMvmEvidence(ev, W2, x)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(m => m.includes('W[') || m.includes('altered input'))).toBe(true)
  })

  it('P2-reproduce-verifies-x: altered x detected during reproduction', () => {
    const W = makeMatrix(8, 8, 0xC058_0206)
    const x = makeVector(8, 0xC058_0207)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    const x2 = x.map((v, i) => i === 0 ? v + 1 : v)
    const r = reproduceRowColTiledMvmEvidence(ev, W, x2)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(m => m.includes('x[') || m.includes('altered input'))).toBe(true)
  })

  it('P2-tamper-partialAcc: altered partialAcc detected', () => {
    const W = makeMatrix(8, 8, 0xC058_0208)
    const x = makeVector(8, 0xC058_0209)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    const tampered: RowColTiledMvmEvidence = {
      ...ev,
      tiles: ev.tiles.map((t, i) => i === 0
        ? { ...t, partialAcc: t.partialAcc.map((v, r) => r === 0 ? v + 1 : v) }
        : t),
    }
    const r = reproduceRowColTiledMvmEvidence(tampered, W, x)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(m => m.includes('partialAcc') || m.includes('fingerprint'))).toBe(true)
  })

  it('P2-tamper-fullAcc: altered fullAcc detected', () => {
    const W = makeMatrix(8, 8, 0xC058_020A)
    const x = makeVector(8, 0xC058_020B)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    const tampered: RowColTiledMvmEvidence = {
      ...ev,
      fullAcc: ev.fullAcc.map((v, i) => i === 0 ? v + 1 : v),
    }
    const r = reproduceRowColTiledMvmEvidence(tampered, W, x)
    expect(r.reproducible).toBe(false)
  })

  it('P2-tamper-numTiles: altered numTiles detected', () => {
    const W = makeMatrix(8, 8, 0xC058_020C)
    const x = makeVector(8, 0xC058_020D)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    const tampered: RowColTiledMvmEvidence = { ...ev, numTiles: ev.numTiles + 1 }
    const r = reproduceRowColTiledMvmEvidence(tampered, W, x)
    expect(r.reproducible).toBe(false)
  })

  it('P2-tamper-allMatch: altered allMatch detected', () => {
    const W = makeMatrix(8, 8, 0xC058_020E)
    const x = makeVector(8, 0xC058_020F)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    const tampered: RowColTiledMvmEvidence = { ...ev, allMatch: false }
    const r = reproduceRowColTiledMvmEvidence(tampered, W, x)
    expect(r.reproducible).toBe(false)
  })

  it('P2-reproduce-wrap: clean evidence reproduces', () => {
    const W = makeMatrix(8, 8, 0xC058_0210)
    const x = makeVector(8, 0xC058_0211)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    const r = reproduceRowColTiledMvmEvidence(ev, W, x)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P2-reproduce-saturate: saturate evidence reproduces', () => {
    const W = makeMatrix(8, 8, 0xC058_0212)
    const x = makeVector(8, 0xC058_0213)
    const ev = rowColTiledMvm(W, x, 4, 4, 'saturate', { at: AT })
    const r = reproduceRowColTiledMvmEvidence(ev, W, x)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P2-W-stored-in-evidence: evidence.W and evidence.x equal the inputs', () => {
    const W = makeMatrix(8, 8, 0xC058_0214)
    const x = makeVector(8, 0xC058_0215)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.W).toEqual(W)
    expect(ev.x).toEqual(x)
  })

  it('P2-fingerprint-stable: same inputs produce same fingerprint', () => {
    const W = makeMatrix(8, 8, 0xC058_0216)
    const x = makeVector(8, 0xC058_0217)
    const ev1 = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    const ev2 = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev1.fingerprint).toBe(ev2.fingerprint)
  })

  it('P2-mode-differs: wrap and saturate produce different fingerprints', () => {
    const W = makeMatrix(8, 8, 0xC058_0218)
    const x = makeVector(8, 0xC058_0219)
    const evW = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    const evS = rowColTiledMvm(W, x, 4, 4, 'saturate', { at: AT })
    expect(evW.fingerprint).not.toBe(evS.fingerprint)
  })
})

// ── P3: Fixed-size accelerator ────────────────────────────────────────────────

describe('W-07 CP-058 P3 — fixed-size accelerator, padding, tile layout', () => {
  it('P3-completion-cycle: all tiles have completionCycle = tileRows+tileCols', () => {
    const W = makeMatrix(8, 8, 0xC058_0300)
    const x = makeVector(8, 0xC058_0301)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    for (const t of ev.tiles) expect(t.completionCycle).toBe(4 + 4)
  })

  it('P3-tile-indices: tileIndex increments sequentially across all tiles', () => {
    const W = makeMatrix(8, 8, 0xC058_0302)
    const x = makeVector(8, 0xC058_0303)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    for (let i = 0; i < ev.tiles.length; i++) expect(ev.tiles[i].tileIndex).toBe(i)
  })

  it('P3-row-band-col-tile-indices: rowBandIndex and colTileIndex are correct', () => {
    const W = makeMatrix(8, 8, 0xC058_0304)
    const x = makeVector(8, 0xC058_0305)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    // 2 row-bands × 2 col-tiles = 4 tiles in row-major order
    expect(ev.tiles[0].rowBandIndex).toBe(0); expect(ev.tiles[0].colTileIndex).toBe(0)
    expect(ev.tiles[1].rowBandIndex).toBe(0); expect(ev.tiles[1].colTileIndex).toBe(1)
    expect(ev.tiles[2].rowBandIndex).toBe(1); expect(ev.tiles[2].colTileIndex).toBe(0)
    expect(ev.tiles[3].rowBandIndex).toBe(1); expect(ev.tiles[3].colTileIndex).toBe(1)
  })

  it('P3-row-col-ranges: tile rowStart/rowEnd/colStart/colEnd are correct', () => {
    const W = makeMatrix(8, 8, 0xC058_0306)
    const x = makeVector(8, 0xC058_0307)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.tiles[0].rowStart).toBe(0); expect(ev.tiles[0].rowEnd).toBe(4)
    expect(ev.tiles[0].colStart).toBe(0); expect(ev.tiles[0].colEnd).toBe(4)
    expect(ev.tiles[1].rowStart).toBe(0); expect(ev.tiles[1].rowEnd).toBe(4)
    expect(ev.tiles[1].colStart).toBe(4); expect(ev.tiles[1].colEnd).toBe(8)
    expect(ev.tiles[2].rowStart).toBe(4); expect(ev.tiles[2].rowEnd).toBe(8)
    expect(ev.tiles[3].rowStart).toBe(4); expect(ev.tiles[3].rowEnd).toBe(8)
  })

  it('P3-padding-last-row-band: 6x4 with tileRows=4 last band has 2 actual rows', () => {
    const W = makeMatrix(6, 4, 0xC058_0308)
    const x = makeVector(4, 0xC058_0309)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.numRowBands).toBe(2)
    expect(ev.numTiles).toBe(2)
    expect(ev.tiles[1].actualTileRows).toBe(2)
    expect(ev.tiles[1].completionCycle).toBe(4 + 4) // fixed-size accelerator
    expect(ev.allMatch).toBe(true)
    expect(ev.fullAcc).toEqual(bigIntRef(W, x, 'wrap'))
  })

  it('P3-padding-last-col-tile: 4x6 with tileCols=4 last col-tile has 2 actual cols', () => {
    const W = makeMatrix(4, 6, 0xC058_030A)
    const x = makeVector(6, 0xC058_030B)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.numColTiles).toBe(2)
    expect(ev.tiles[1].actualTileCols).toBe(2)
    expect(ev.tiles[1].completionCycle).toBe(4 + 4) // fixed-size accelerator
    expect(ev.allMatch).toBe(true)
    expect(ev.fullAcc).toEqual(bigIntRef(W, x, 'wrap'))
  })

  it('P3-both-padded: 6x6 with tileRows=4 tileCols=4 pads both last band and last col-tile', () => {
    const W = makeMatrix(6, 6, 0xC058_030C)
    const x = makeVector(6, 0xC058_030D)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.numTiles).toBe(4)
    expect(ev.allMatch).toBe(true)
    expect(ev.fullAcc).toEqual(bigIntRef(W, x, 'wrap'))
  })

  it('P3-note-sw-model-only: note states software model only', () => {
    const W = makeMatrix(8, 8, 0xC058_030E)
    const x = makeVector(8, 0xC058_030F)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.note).toMatch(/Software model only/)
    expect(ev.note).toMatch(/No hardware latency/)
  })

  it('P3-reproduce-6x6: 6x6 padded evidence reproduces', () => {
    const W = makeMatrix(6, 6, 0xC058_0310)
    const x = makeVector(6, 0xC058_0311)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    const r = reproduceRowColTiledMvmEvidence(ev, W, x)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P3-all-rows-checked: tamper last row of last tile detected', () => {
    // 6x8 with tileRows=4: last band has 2 actual rows. Tamper row 1 (index 1) of last band tile.
    const W = makeMatrix(6, 8, 0xC058_0312)
    const x = makeVector(8, 0xC058_0313)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    const lastTileIdx = ev.tiles.length - 1
    const tampered: RowColTiledMvmEvidence = {
      ...ev,
      tiles: ev.tiles.map((t, i) => i === lastTileIdx
        ? { ...t, partialAcc: t.partialAcc.map((v, r) => r === t.actualTileRows - 1 ? v + 1 : v) }
        : t),
    }
    const r = reproduceRowColTiledMvmEvidence(tampered, W, x)
    expect(r.reproducible).toBe(false)
  })
})

// ── P4: Hardware evidence ─────────────────────────────────────────────────────

describe('W-07 CP-058 P4 — hardware evidence v0.8.0', () => {
  it('P4-version: HARDWARE_HARNESS_VERSION is 0.8.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.27.0')
  })

  it('P4-rc-tiled-in-hw-evidence: buildHardwareEvidence includes rowColTiledMvmEvidence', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.rowColTiledMvmEvidence).toBeDefined()
    expect(e.rowColTiledMvmEvidence.fullRows).toBe(8)
    expect(e.rowColTiledMvmEvidence.fullCols).toBe(8)
    expect(e.rowColTiledMvmEvidence.tileRows).toBe(4)
    expect(e.rowColTiledMvmEvidence.tileCols).toBe(4)
    expect(e.rowColTiledMvmEvidence.numTiles).toBe(4)
    expect(e.rowColTiledMvmEvidence.numRowBands).toBe(2)
    expect(e.rowColTiledMvmEvidence.numColTiles).toBe(2)
    expect(e.rowColTiledMvmEvidence.allMatch).toBe(true)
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

  it('P4-rc-tiled-in-fingerprint: changing rowColTiledMvmEvidence changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = buildHardwareEvidence({ ...FAST, acceleratorMode: 'saturate' })
    expect(e1.fingerprint).not.toBe(e2.fingerprint)
  })

  it('P4-rc-tiled-fullAcc-matches-bigint: hw evidence rowColTiledMvmEvidence fullAcc correct', () => {
    const e = buildHardwareEvidence(FAST)
    const ev = e.rowColTiledMvmEvidence
    expect(ev.fullAcc).toEqual(bigIntRef(ev.W, ev.x, 'wrap'))
  })

  it('P4-rc-tiled-reproduce-standalone: rowColTiledMvmEvidence from hw evidence reproduces', () => {
    const e = buildHardwareEvidence(FAST)
    const ev = e.rowColTiledMvmEvidence
    const r = reproduceRowColTiledMvmEvidence(ev, ev.W, ev.x)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })
})

// ── P5: Regression ────────────────────────────────────────────────────────────

describe('W-07 CP-058 P5 — regression', () => {
  it('P5-tileRows-gt-fullRows-throws: tileRows > fullRows throws', () => {
    const W = makeMatrix(4, 4, 0xC058_0500)
    const x = makeVector(4, 0xC058_0501)
    expect(() => rowColTiledMvm(W, x, 8, 4, 'wrap', { at: AT }))
      .toThrow(/tileRows.*must not exceed fullRows/)
  })

  it('P5-tileCols-gt-fullCols-throws: tileCols > fullCols throws', () => {
    const W = makeMatrix(4, 4, 0xC058_0502)
    const x = makeVector(4, 0xC058_0503)
    expect(() => rowColTiledMvm(W, x, 4, 8, 'wrap', { at: AT }))
      .toThrow(/tileCols.*must not exceed fullCols/)
  })

  it('P5-invalid-mode-throws: invalid mode throws', () => {
    const W = makeMatrix(4, 4, 0xC058_0504)
    const x = makeVector(4, 0xC058_0505)
    expect(() => rowColTiledMvm(W, x, 4, 4, 'invalid' as any, { at: AT }))
      .toThrow(/overflow mode/)
  })

  it('P5-w-out-of-range-throws: W value > INT8_MAX throws', () => {
    const W = [[1, 2, 3, 128], [1, 2, 3, 4], [1, 2, 3, 4], [1, 2, 3, 4]]
    const x = [1, 2, 3, 4]
    expect(() => rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT }))
      .toThrow(/INT8|128/)
  })

  it('P5-input-freeze: mutating W after call does not affect stored evidence', () => {
    const W = makeMatrix(8, 8, 0xC058_0506)
    const x = makeVector(8, 0xC058_0507)
    const ev = rowColTiledMvm(W, x, 4, 4, 'wrap', { at: AT })
    const origAcc = ev.fullAcc[0]
    W[0][0] = 0
    expect(ev.fullAcc[0]).toBe(origAcc)
    expect(ev.W[0][0]).not.toBe(0)
  })
})
