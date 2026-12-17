/**
 * W-07 CP-060 — Row×Column Persistent Tiled MVM
 *
 * Column tiles within each row-band accumulate persistently (no SW summation).
 * Row-bands reset between them. Combines CP-058 (2D tiling) + CP-059 (persistent acc).
 *
 * P1 (12): Correctness — accAfterTile, tileContrib, fullAcc matches BigInt.
 * P2 (10): Evidence integrity — W/x bound, tamper detection.
 * P3 (10): Fixed-size accelerator — padding, overflow, sticky flags, reset isolation.
 * P4  (7): Hardware evidence v0.9.0, reproduction in both modes.
 * P5  (5): Regression — validation errors, input freeze, version.
 *
 * No hardware latency, throughput, power or silicon area is claimed.
 */

import {
  rowColPersistentMvm,
  reproduceRowColPersistentMvmEvidence,
  type RowColPersistentMvmEvidence,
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

describe('W-07 CP-060 P1 — row×col persistent MVM correctness', () => {
  it('P1-single-tile: 4x4 tileRows=4 tileCols=4 is one tile, fullAcc matches BigInt', () => {
    const W = makeMatrix(4, 4, 0xC060_0100)
    const x = makeVector(4, 0xC060_0101)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.numTiles).toBe(1)
    expect(ev.numRowBands).toBe(1)
    expect(ev.numColTiles).toBe(1)
    expect(ev.allMatch).toBe(true)
    expect(ev.fullAcc).toEqual(bigIntRef(W, x, 'wrap'))
  })

  it('P1-2x2-tiles: 8x8 tileRows=4 tileCols=4 produces 4 tiles, fullAcc matches BigInt', () => {
    const W = makeMatrix(8, 8, 0xC060_0102)
    const x = makeVector(8, 0xC060_0103)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.numTiles).toBe(4)
    expect(ev.numRowBands).toBe(2)
    expect(ev.numColTiles).toBe(2)
    expect(ev.allMatch).toBe(true)
    expect(ev.fullAcc).toEqual(bigIntRef(W, x, 'wrap'))
  })

  it('P1-band0-acc-after-col0: accAfterTile of band0/col0 equals partial BigInt W[0:4,0:4]·x[0:4]', () => {
    const W = makeMatrix(8, 8, 0xC060_0104)
    const x = makeVector(8, 0xC060_0105)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    const t = ev.tiles.find(t => t.rowBandIndex === 0 && t.colTileIndex === 0)!
    expect(t.accAfterTile).toEqual(bigIntRef(W.slice(0, 4).map(r => r.slice(0, 4)), x.slice(0, 4), 'wrap'))
  })

  it('P1-band0-acc-after-col1: accAfterTile of band0/col1 equals full BigInt for rows 0-3', () => {
    const W = makeMatrix(8, 8, 0xC060_0106)
    const x = makeVector(8, 0xC060_0107)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    const t = ev.tiles.find(t => t.rowBandIndex === 0 && t.colTileIndex === 1)!
    expect(t.accAfterTile).toEqual(bigIntRef(W.slice(0, 4), x, 'wrap'))
  })

  it('P1-band1-acc-after-col1: accAfterTile of band1/col1 equals full BigInt for rows 4-7', () => {
    const W = makeMatrix(8, 8, 0xC060_0108)
    const x = makeVector(8, 0xC060_0109)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    const t = ev.tiles.find(t => t.rowBandIndex === 1 && t.colTileIndex === 1)!
    expect(t.accAfterTile).toEqual(bigIntRef(W.slice(4, 8), x, 'wrap'))
  })

  it('P1-tile-contrib-matches-ref: tileContrib matches referenceContrib for each tile', () => {
    const W = makeMatrix(8, 8, 0xC060_010A)
    const x = makeVector(8, 0xC060_010B)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    for (const t of ev.tiles) {
      expect(t.tileContrib).toEqual(t.referenceContrib)
      expect(t.allRowsMatch).toBe(true)
    }
  })

  it('P1-fullAcc-rows0-3: fullAcc[0..3] matches BigInt for rows 0-3', () => {
    const W = makeMatrix(8, 8, 0xC060_010C)
    const x = makeVector(8, 0xC060_010D)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    const ref = bigIntRef(W, x, 'wrap')
    for (let i = 0; i < 4; i++) expect(ev.fullAcc[i]).toBe(ref[i])
  })

  it('P1-fullAcc-rows4-7: fullAcc[4..7] matches BigInt for rows 4-7', () => {
    const W = makeMatrix(8, 8, 0xC060_010E)
    const x = makeVector(8, 0xC060_010F)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    const ref = bigIntRef(W, x, 'wrap')
    for (let i = 4; i < 8; i++) expect(ev.fullAcc[i]).toBe(ref[i])
  })

  it('P1-saturate-mode: saturate fullAcc matches BigInt saturate reference', () => {
    const W = makeMatrix(8, 8, 0xC060_0110)
    const x = makeVector(8, 0xC060_0111)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'saturate', { at: AT })
    expect(ev.allMatch).toBe(true)
    expect(ev.fullAcc).toEqual(bigIntRef(W, x, 'saturate'))
  })

  it('P1-zero-weights: all-zero W produces fullAcc all zeros', () => {
    const W = Array.from({ length: 8 }, () => Array(8).fill(0))
    const x = makeVector(8, 0xC060_0112)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.fullAcc.every(v => v === 0)).toBe(true)
    expect(ev.allMatch).toBe(true)
  })

  it('P1-zero-activations: all-zero x produces fullAcc all zeros', () => {
    const W = makeMatrix(8, 8, 0xC060_0113)
    const x = Array(8).fill(0)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.fullAcc.every(v => v === 0)).toBe(true)
    expect(ev.allMatch).toBe(true)
  })

  it('P1-fullReferenceAcc-matches-bigint: fullReferenceAcc equals independent BigInt', () => {
    const W = makeMatrix(8, 8, 0xC060_0114)
    const x = makeVector(8, 0xC060_0115)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.fullReferenceAcc).toEqual(bigIntRef(W, x, 'wrap'))
  })

  it('P1-band-reset-isolation: band1 accAfterTile[col0] is NOT contaminated by band0', () => {
    const W = makeMatrix(8, 8, 0xC060_0116)
    const x = makeVector(8, 0xC060_0117)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    // band1/col0 accAfterTile should equal partial BigInt for W[4:8,0:4]·x[0:4] only
    const t = ev.tiles.find(t => t.rowBandIndex === 1 && t.colTileIndex === 0)!
    expect(t.accAfterTile).toEqual(bigIntRef(W.slice(4, 8).map(r => r.slice(0, 4)), x.slice(0, 4), 'wrap'))
  })

  it('P1-non-square: 6x8 tileRows=3 tileCols=4 produces 4 tiles, fullAcc correct', () => {
    const W = makeMatrix(6, 8, 0xC060_0118)
    const x = makeVector(8, 0xC060_0119)
    const ev = rowColPersistentMvm(W, x, 3, 4, 'wrap', { at: AT })
    expect(ev.numTiles).toBe(4)
    expect(ev.numRowBands).toBe(2)
    expect(ev.numColTiles).toBe(2)
    expect(ev.allMatch).toBe(true)
    expect(ev.fullAcc).toEqual(bigIntRef(W, x, 'wrap'))
  })
})

// ── P2: Evidence integrity ────────────────────────────────────────────────────

describe('W-07 CP-060 P2 — evidence integrity and tamper detection', () => {
  it('P2-W-bound-in-fingerprint: changing W produces different fingerprint', () => {
    const W = makeMatrix(8, 8, 0xC060_0200)
    const x = makeVector(8, 0xC060_0201)
    const ev1 = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    const W2 = W.map((row, i) => i === 0 ? row.map((v, j) => j === 0 ? v + 1 : v) : [...row])
    const ev2 = rowColPersistentMvm(W2, x, 4, 4, 'wrap', { at: AT })
    expect(ev1.fingerprint).not.toBe(ev2.fingerprint)
  })

  it('P2-x-bound-in-fingerprint: changing x produces different fingerprint', () => {
    const W = makeMatrix(8, 8, 0xC060_0202)
    const x = makeVector(8, 0xC060_0203)
    const ev1 = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    const x2 = x.map((v, i) => i === 0 ? v + 1 : v)
    const ev2 = rowColPersistentMvm(W, x2, 4, 4, 'wrap', { at: AT })
    expect(ev1.fingerprint).not.toBe(ev2.fingerprint)
  })

  it('P2-reproduce-verifies-W: altered W detected during reproduction', () => {
    const W = makeMatrix(8, 8, 0xC060_0204)
    const x = makeVector(8, 0xC060_0205)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    const W2 = W.map((row, i) => i === 0 ? row.map((v, j) => j === 0 ? v + 1 : v) : [...row])
    const r = reproduceRowColPersistentMvmEvidence(ev, W2, x)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(m => m.includes('W[') || m.includes('altered input'))).toBe(true)
  })

  it('P2-reproduce-verifies-x: altered x detected during reproduction', () => {
    const W = makeMatrix(8, 8, 0xC060_0206)
    const x = makeVector(8, 0xC060_0207)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    const x2 = x.map((v, i) => i === 0 ? v + 1 : v)
    const r = reproduceRowColPersistentMvmEvidence(ev, W, x2)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(m => m.includes('x[') || m.includes('altered input'))).toBe(true)
  })

  it('P2-tamper-accAfterTile: altered accAfterTile detected', () => {
    const W = makeMatrix(8, 8, 0xC060_0208)
    const x = makeVector(8, 0xC060_0209)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    const tampered: RowColPersistentMvmEvidence = {
      ...ev,
      tiles: ev.tiles.map((t, i) => i === 0
        ? { ...t, accAfterTile: t.accAfterTile.map((v, r) => r === 0 ? v + 1 : v) }
        : t),
    }
    const r = reproduceRowColPersistentMvmEvidence(tampered, W, x)
    expect(r.reproducible).toBe(false)
    expect(r.reasons.some(m => m.includes('accAfterTile') || m.includes('fingerprint'))).toBe(true)
  })

  it('P2-tamper-fullAcc: altered fullAcc detected', () => {
    const W = makeMatrix(8, 8, 0xC060_020A)
    const x = makeVector(8, 0xC060_020B)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    const tampered: RowColPersistentMvmEvidence = {
      ...ev,
      fullAcc: ev.fullAcc.map((v, i) => i === 0 ? v + 1 : v),
    }
    const r = reproduceRowColPersistentMvmEvidence(tampered, W, x)
    expect(r.reproducible).toBe(false)
  })

  it('P2-tamper-numTiles: altered numTiles detected', () => {
    const W = makeMatrix(8, 8, 0xC060_020C)
    const x = makeVector(8, 0xC060_020D)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    const tampered: RowColPersistentMvmEvidence = { ...ev, numTiles: ev.numTiles + 1 }
    const r = reproduceRowColPersistentMvmEvidence(tampered, W, x)
    expect(r.reproducible).toBe(false)
  })

  it('P2-reproduce-wrap: clean evidence reproduces', () => {
    const W = makeMatrix(8, 8, 0xC060_020E)
    const x = makeVector(8, 0xC060_020F)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    const r = reproduceRowColPersistentMvmEvidence(ev, W, x)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P2-reproduce-saturate: saturate evidence reproduces', () => {
    const W = makeMatrix(8, 8, 0xC060_0210)
    const x = makeVector(8, 0xC060_0211)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'saturate', { at: AT })
    const r = reproduceRowColPersistentMvmEvidence(ev, W, x)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })

  it('P2-fingerprint-stable: same inputs produce same fingerprint', () => {
    const W = makeMatrix(8, 8, 0xC060_0212)
    const x = makeVector(8, 0xC060_0213)
    const ev1 = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    const ev2 = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev1.fingerprint).toBe(ev2.fingerprint)
  })

  it('P2-mode-differs: wrap and saturate produce different fingerprints', () => {
    const W = makeMatrix(8, 8, 0xC060_0214)
    const x = makeVector(8, 0xC060_0215)
    const evW = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    const evS = rowColPersistentMvm(W, x, 4, 4, 'saturate', { at: AT })
    expect(evW.fingerprint).not.toBe(evS.fingerprint)
  })
})

// ── P3: Fixed-size accelerator, overflow, padding, reset isolation ────────────

describe('W-07 CP-060 P3 — overflow, padding, reset isolation', () => {
  it('P3-completion-cycle: all tiles have completionCycle = tileRows+tileCols', () => {
    const W = makeMatrix(8, 8, 0xC060_0300)
    const x = makeVector(8, 0xC060_0301)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    for (const t of ev.tiles) expect(t.completionCycle).toBe(4 + 4)
  })

  it('P3-tile-indices: tileIndex increments sequentially', () => {
    const W = makeMatrix(8, 8, 0xC060_0302)
    const x = makeVector(8, 0xC060_0303)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    for (let i = 0; i < ev.tiles.length; i++) expect(ev.tiles[i].tileIndex).toBe(i)
  })

  it('P3-row-band-col-tile-indices: rowBandIndex and colTileIndex are correct', () => {
    const W = makeMatrix(8, 8, 0xC060_0304)
    const x = makeVector(8, 0xC060_0305)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.tiles[0].rowBandIndex).toBe(0); expect(ev.tiles[0].colTileIndex).toBe(0)
    expect(ev.tiles[1].rowBandIndex).toBe(0); expect(ev.tiles[1].colTileIndex).toBe(1)
    expect(ev.tiles[2].rowBandIndex).toBe(1); expect(ev.tiles[2].colTileIndex).toBe(0)
    expect(ev.tiles[3].rowBandIndex).toBe(1); expect(ev.tiles[3].colTileIndex).toBe(1)
  })

  it('P3-padding-last-row-band: 6x4 tileRows=4 last band has 2 actual rows', () => {
    const W = makeMatrix(6, 4, 0xC060_0306)
    const x = makeVector(4, 0xC060_0307)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.numRowBands).toBe(2)
    expect(ev.tiles[1].actualTileRows).toBe(2)
    expect(ev.tiles[1].completionCycle).toBe(4 + 4)
    expect(ev.allMatch).toBe(true)
    expect(ev.fullAcc).toEqual(bigIntRef(W, x, 'wrap'))
  })

  it('P3-padding-last-col-tile: 4x6 tileCols=4 last col-tile has 2 actual cols', () => {
    const W = makeMatrix(4, 6, 0xC060_0308)
    const x = makeVector(6, 0xC060_0309)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.numColTiles).toBe(2)
    expect(ev.tiles[1].actualTileCols).toBe(2)
    expect(ev.tiles[1].completionCycle).toBe(4 + 4)
    expect(ev.allMatch).toBe(true)
    expect(ev.fullAcc).toEqual(bigIntRef(W, x, 'wrap'))
  })

  it('P3-both-padded: 6x6 tileRows=4 tileCols=4 pads both last band and last col-tile', () => {
    const W = makeMatrix(6, 6, 0xC060_030A)
    const x = makeVector(6, 0xC060_030B)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.numTiles).toBe(4)
    expect(ev.allMatch).toBe(true)
    expect(ev.fullAcc).toEqual(bigIntRef(W, x, 'wrap'))
  })

  it('P3-all-max-inputs: all INT8_MAX W and x produces correct fullAcc', () => {
    const W = Array.from({ length: 8 }, () => Array(8).fill(INT8_MAX))
    const x = Array(8).fill(INT8_MAX)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.fullAcc).toEqual(bigIntRef(W, x, 'wrap'))
    expect(ev.allMatch).toBe(true)
  })

  it('P3-all-min-inputs: all INT8_MIN W and x produces correct fullAcc', () => {
    const W = Array.from({ length: 8 }, () => Array(8).fill(INT8_MIN))
    const x = Array(8).fill(INT8_MIN)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.fullAcc).toEqual(bigIntRef(W, x, 'wrap'))
    expect(ev.allMatch).toBe(true)
  })

  it('P3-reset-isolation: two independent calls produce independent results', () => {
    const W1 = makeMatrix(8, 8, 0xC060_030C)
    const x1 = makeVector(8, 0xC060_030D)
    const W2 = makeMatrix(8, 8, 0xC060_030E)
    const x2 = makeVector(8, 0xC060_030F)
    const ev1 = rowColPersistentMvm(W1, x1, 4, 4, 'wrap', { at: AT })
    const ev2 = rowColPersistentMvm(W2, x2, 4, 4, 'wrap', { at: AT })
    expect(ev1.fullAcc).toEqual(bigIntRef(W1, x1, 'wrap'))
    expect(ev2.fullAcc).toEqual(bigIntRef(W2, x2, 'wrap'))
    expect(ev1.fingerprint).not.toBe(ev2.fingerprint)
  })

  it('P3-note-sw-model-only: note states software model only and persistent', () => {
    const W = makeMatrix(8, 8, 0xC060_0310)
    const x = makeVector(8, 0xC060_0311)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    expect(ev.note).toMatch(/Software model only/)
    expect(ev.note).toMatch(/No hardware latency/)
    expect(ev.note).toMatch(/persist/)
  })

  it('P3-reproduce-6x6: 6x6 padded evidence reproduces', () => {
    const W = makeMatrix(6, 6, 0xC060_0312)
    const x = makeVector(6, 0xC060_0313)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    const r = reproduceRowColPersistentMvmEvidence(ev, W, x)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })
})

// ── P4: Hardware evidence v0.9.0 ─────────────────────────────────────────────

describe('W-07 CP-060 P4 — hardware evidence v0.9.0', () => {
  it('P4-version: HARDWARE_HARNESS_VERSION is 0.9.0', () => {
    expect(HARDWARE_HARNESS_VERSION).toBe('0.12.0')
  })

  it('P4-rc-persistent-in-hw-evidence: buildHardwareEvidence includes rowColPersistentMvmEvidence', () => {
    const e = buildHardwareEvidence(FAST)
    expect(e.rowColPersistentMvmEvidence).toBeDefined()
    expect(e.rowColPersistentMvmEvidence.fullRows).toBe(8)
    expect(e.rowColPersistentMvmEvidence.fullCols).toBe(8)
    expect(e.rowColPersistentMvmEvidence.tileRows).toBe(4)
    expect(e.rowColPersistentMvmEvidence.tileCols).toBe(4)
    expect(e.rowColPersistentMvmEvidence.numTiles).toBe(4)
    expect(e.rowColPersistentMvmEvidence.numRowBands).toBe(2)
    expect(e.rowColPersistentMvmEvidence.numColTiles).toBe(2)
    expect(e.rowColPersistentMvmEvidence.allMatch).toBe(true)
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

  it('P4-rc-persistent-in-fingerprint: changing rowColPersistentMvmEvidence changes hw fingerprint', () => {
    const e1 = buildHardwareEvidence(FAST)
    const e2 = buildHardwareEvidence({ ...FAST, acceleratorMode: 'saturate' })
    expect(e1.fingerprint).not.toBe(e2.fingerprint)
  })

  it('P4-rc-persistent-fullAcc-matches-bigint: hw evidence rowColPersistentMvmEvidence fullAcc correct', () => {
    const e = buildHardwareEvidence(FAST)
    const ev = e.rowColPersistentMvmEvidence
    expect(ev.fullAcc).toEqual(bigIntRef(ev.W, ev.x, 'wrap'))
  })

  it('P4-rc-persistent-reproduce-standalone: rowColPersistentMvmEvidence from hw evidence reproduces', () => {
    const e = buildHardwareEvidence(FAST)
    const ev = e.rowColPersistentMvmEvidence
    const r = reproduceRowColPersistentMvmEvidence(ev, ev.W, ev.x)
    expect(r.reproducible).toBe(true)
    expect(r.reasons).toHaveLength(0)
  })
})

// ── P5: Regression ────────────────────────────────────────────────────────────

describe('W-07 CP-060 P5 — regression', () => {
  it('P5-tileRows-gt-fullRows-throws: tileRows > fullRows throws', () => {
    const W = makeMatrix(4, 4, 0xC060_0500)
    const x = makeVector(4, 0xC060_0501)
    expect(() => rowColPersistentMvm(W, x, 8, 4, 'wrap', { at: AT }))
      .toThrow(/tileRows.*must not exceed fullRows/)
  })

  it('P5-tileCols-gt-fullCols-throws: tileCols > fullCols throws', () => {
    const W = makeMatrix(4, 4, 0xC060_0502)
    const x = makeVector(4, 0xC060_0503)
    expect(() => rowColPersistentMvm(W, x, 4, 8, 'wrap', { at: AT }))
      .toThrow(/tileCols.*must not exceed fullCols/)
  })

  it('P5-invalid-mode-throws: invalid mode throws', () => {
    const W = makeMatrix(4, 4, 0xC060_0504)
    const x = makeVector(4, 0xC060_0505)
    expect(() => rowColPersistentMvm(W, x, 4, 4, 'invalid' as any, { at: AT }))
      .toThrow(/overflow mode/)
  })

  it('P5-w-out-of-range-throws: W value > INT8_MAX throws', () => {
    const W = [[1, 2, 3, 128], [1, 2, 3, 4], [1, 2, 3, 4], [1, 2, 3, 4]]
    const x = [1, 2, 3, 4]
    expect(() => rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT }))
      .toThrow(/INT8|128/)
  })

  it('P5-input-freeze: mutating W after call does not affect stored evidence', () => {
    const W = makeMatrix(8, 8, 0xC060_0506)
    const x = makeVector(8, 0xC060_0507)
    const ev = rowColPersistentMvm(W, x, 4, 4, 'wrap', { at: AT })
    const origAcc = ev.fullAcc[0]
    W[0][0] = 0
    expect(ev.fullAcc[0]).toBe(origAcc)
    expect(ev.W[0][0]).not.toBe(0)
  })
})
