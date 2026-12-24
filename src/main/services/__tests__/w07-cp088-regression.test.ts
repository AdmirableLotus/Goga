/**
 * W-07 CP-088 P5 — independent regression evidence (real toolchain).
 *
 * Every test in this file was written against 15535a2 BEFORE the CP-088 fix and
 * uses only APIs that exist at 15535a2. Each asserts the CORRECT behaviour, so at
 * 15535a2 the defect tests fail. They are kept unchanged after the fix as regression
 * guards. Toolchain-dependent tests skip themselves when Icarus/Yosys are absent.
 *
 * Defects demonstrated:
 *   D1  partial (missing-config) run collections report allPassed=true
 *   D2  duplicate configurations are accepted and counted
 *   D3  invalid arithmetic mode / dimension-vs-data mismatch is not rejected
 *   D4  a testbench reporting incorrect comparison counts is accepted
 *   D5  a misleading PASS (no simulation performed) is accepted
 *   D6  altered multi-dim evidence with a recomputed fingerprint reproduces
 *   D7  synthesis reproduction uses stored configs, not the authoritative manifest
 *   D8  the configuration manifest is not deep-frozen
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  CSDB_GL_SYNTH_EXPECTED_CONFIGS,
  buildHardwareEvidence,
  computeHardwareFingerprint,
  reproduceHardwareEvidence,
  runRtlDoubleBufferMultiDim,
  runRtlCsDbMultiDim,
  runRtlCsDbGlMultiDim,
  runRtlCsDbGlSynth,
  reproduceCsDbGlSynthEvidence,
} from '../maclab/hardware'
import { standardAcceleratorCases } from '../maclab/macaccelerator'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'

const RTL_DIR = path.join(__dirname, '..', 'maclab', 'rtl')
const tc = probeRtlToolchain()
const SIM = tc.simulatorAvailable
const SIM_SYNTH = tc.simulatorAvailable && tc.synthesisAvailable

type Mode = 'wrap' | 'saturate'
function runsFor(rows: number, cols: number) {
  return standardAcceleratorCases({ rows, cols, randomCount: 2, seed: 0x5EED })
    .map(c => ({ name: c.name, W: c.W, x: c.x }))
}
function cfg(rows: number, cols: number, mode: Mode) {
  return { rows, cols, mode, runs: runsFor(rows, cols) }
}

/** Copy the committed RTL dir to a temp dir and replace the vec testbench. */
function tamperedRtlDir(tbSource: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-cp088-tamper-'))
  for (const f of fs.readdirSync(RTL_DIR)) {
    const src = path.join(RTL_DIR, f)
    if (fs.statSync(src).isFile()) fs.copyFileSync(src, path.join(dir, f))
  }
  fs.writeFileSync(path.join(dir, 'double_buffer_vec_tb.sv'), tbSource)
  return dir
}

const FAKE_TB_HEADER = `\`timescale 1ns/1ps
module double_buffer_vec_tb #(parameter int ROWS = 4, parameter int COLS = 4,
  parameter int ACC_W = 32, parameter bit SATURATE = 0);
  string vec_path; integer fd, r, hr, hc, n;
  initial begin
    void'($value$plusargs("vectors=%s", vec_path));
    fd = $fopen(vec_path, "r"); r = $fscanf(fd, "%d %d %d\\n", hr, hc, n); $fclose(fd);
    $display("OVERLAP_CYCLES: 7");
    $display("TB_PARAMS: rows=%0d cols=%0d saturate=%0d", ROWS, COLS, SATURATE);
`
const FAKE_TB_FOOTER = `    $display("DOUBLE_BUFFER_VEC: complete");
    $finish;
  end
endmodule
`
/** Prints a correctly-counted PASS without simulating the DUT at all. */
const MISLEADING_PASS_TB = FAKE_TB_HEADER +
  `    $display("PASS: DOUBLE_BUFFER_VEC %0d runs, %0d row-comparisons", n, n*ROWS);\n` + FAKE_TB_FOOTER
/** Prints a PASS whose comparison counts are wrong. */
const WRONG_COUNT_TB = FAKE_TB_HEADER +
  `    $display("PASS: DOUBLE_BUFFER_VEC 1 runs, 1 row-comparisons");\n` + FAKE_TB_FOOTER

const tempDirs: string[] = []
afterAll(() => { for (const d of tempDirs) try { fs.rmSync(d, { recursive: true, force: true }) } catch { /* */ } })

// ── D8: manifest deep-freeze ────────────────────────────────────────────────────

describe('CP-088 D8 manifest is deep-frozen', () => {
  it('the manifest array is frozen', () => {
    expect(Object.isFrozen(CSDB_GL_SYNTH_EXPECTED_CONFIGS)).toBe(true)
  })
  it('every manifest entry is frozen', () => {
    for (const c of CSDB_GL_SYNTH_EXPECTED_CONFIGS) expect(Object.isFrozen(c)).toBe(true)
  })
  it('a mutation attempt does not change the manifest', () => {
    const before = JSON.stringify(CSDB_GL_SYNTH_EXPECTED_CONFIGS)
    try { (CSDB_GL_SYNTH_EXPECTED_CONFIGS as any)[0].rows = 1 } catch { /* strict-mode TypeError is fine */ }
    try { (CSDB_GL_SYNTH_EXPECTED_CONFIGS as any).push({ rows: 1, cols: 1, mode: 'wrap' }) } catch { /* */ }
    expect(JSON.stringify(CSDB_GL_SYNTH_EXPECTED_CONFIGS)).toBe(before)
  })
})

// ── D1: missing configurations ──────────────────────────────────────────────────

describe('CP-088 D1 missing configurations never yield allPassed=true', () => {
  it.runIf(SIM)('double-buffer RTL multi-dim with 1 of 6 configs: allPassed=false', () => {
    const r = runRtlDoubleBufferMultiDim([cfg(4, 4, 'wrap')], RTL_DIR)
    expect(r.allPassed).toBe(false)
  }, 120_000)
  it.runIf(SIM)('CsDb RTL multi-dim with 1 of 6 configs: allPassed=false', () => {
    const r = runRtlCsDbMultiDim([cfg(4, 4, 'wrap')], RTL_DIR)
    expect(r.allPassed).toBe(false)
  }, 120_000)
  it.runIf(SIM_SYNTH)('CsDb GL multi-dim with 1 of 6 configs: allPassed=false', () => {
    const r = runRtlCsDbGlMultiDim([cfg(2, 3, 'wrap')], RTL_DIR)
    expect(r.allPassed).toBe(false)
  }, 240_000)
  it.runIf(SIM_SYNTH)('CsDb GL synthesis with 1 of 6 configs: allPassed=false', () => {
    const r = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }], RTL_DIR)
    expect(r.allPassed).toBe(false)
  }, 120_000)
  it('empty run collection: allPassed=false for every runner', () => {
    expect(runRtlDoubleBufferMultiDim([], RTL_DIR).allPassed).toBe(false)
    expect(runRtlCsDbMultiDim([], RTL_DIR).allPassed).toBe(false)
    expect(runRtlCsDbGlMultiDim([], RTL_DIR).allPassed).toBe(false)
    expect(runRtlCsDbGlSynth([], RTL_DIR).allPassed).toBe(false)
  })
})

// ── D2: duplicate configurations ────────────────────────────────────────────────

describe('CP-088 D2 duplicate configurations are rejected', () => {
  it.runIf(SIM)('double-buffer RTL multi-dim rejects a duplicate config', () => {
    const r = runRtlDoubleBufferMultiDim([cfg(2, 3, 'wrap'), cfg(2, 3, 'wrap')], RTL_DIR)
    expect(r.rejectedDims.length).toBe(1)
    expect(r.runs.length).toBe(1)
    expect(r.allPassed).toBe(false)
  }, 120_000)
  it.runIf(SIM)('CsDb RTL multi-dim rejects a duplicate config', () => {
    const r = runRtlCsDbMultiDim([cfg(2, 3, 'wrap'), cfg(2, 3, 'wrap')], RTL_DIR)
    expect(r.rejectedDims.length).toBe(1)
    expect(r.allPassed).toBe(false)
  }, 120_000)
  it.runIf(SIM_SYNTH)('CsDb GL multi-dim rejects a duplicate config', () => {
    const r = runRtlCsDbGlMultiDim([cfg(2, 3, 'wrap'), cfg(2, 3, 'wrap')], RTL_DIR)
    expect(r.rejectedDims.length).toBe(1)
    expect(r.allPassed).toBe(false)
  }, 240_000)
})

// ── D3: invalid mode / dimension mismatch ───────────────────────────────────────

describe('CP-088 D3 invalid configurations are rejected', () => {
  it('double-buffer RTL multi-dim rejects an unknown arithmetic mode', () => {
    const r = runRtlDoubleBufferMultiDim([{ ...cfg(2, 3, 'wrap'), mode: 'clamp' as any }], RTL_DIR)
    expect(r.rejectedDims.length).toBe(1)
    expect(r.runs.length).toBe(0)
  })
  it('CsDb RTL multi-dim rejects an unknown arithmetic mode', () => {
    const r = runRtlCsDbMultiDim([{ ...cfg(2, 3, 'wrap'), mode: 'clamp' as any }], RTL_DIR)
    expect(r.rejectedDims.length).toBe(1)
  })
  it('CsDb GL multi-dim rejects an unknown arithmetic mode', () => {
    const r = runRtlCsDbGlMultiDim([{ ...cfg(2, 3, 'wrap'), mode: 'clamp' as any }], RTL_DIR)
    expect(r.rejectedDims.length).toBe(1)
  })
  it('a config whose run data does not match its declared dimensions is rejected', () => {
    const r = runRtlDoubleBufferMultiDim([{ rows: 4, cols: 4, mode: 'wrap', runs: runsFor(2, 3) }], RTL_DIR)
    expect(r.rejectedDims.length).toBe(1)
    expect(r.runs.length).toBe(0)
  })
  it('a config with no runs is rejected', () => {
    const r = runRtlCsDbGlMultiDim([{ rows: 2, cols: 3, mode: 'wrap', runs: [] }], RTL_DIR)
    expect(r.rejectedDims.length).toBe(1)
  })
})

// ── D4/D5: incorrect counts and misleading PASS ─────────────────────────────────

describe('CP-088 D4/D5 testbench output is verified, not trusted', () => {
  it.runIf(SIM)('D4: a PASS line with incorrect comparison counts is not accepted', () => {
    const dir = tamperedRtlDir(WRONG_COUNT_TB); tempDirs.push(dir)
    const r = runRtlDoubleBufferMultiDim([cfg(2, 3, 'wrap')], dir)
    expect(r.runs[0].passed).toBe(false)
  }, 120_000)
  it.runIf(SIM)('D5: a correctly-counted PASS printed without simulating the DUT is not accepted', () => {
    const dir = tamperedRtlDir(MISLEADING_PASS_TB); tempDirs.push(dir)
    const r = runRtlDoubleBufferMultiDim([cfg(2, 3, 'wrap')], dir)
    expect(r.runs[0].passed).toBe(false)
  }, 120_000)
  it.runIf(SIM)('D5: the CsDb RTL runner also rejects the misleading PASS', () => {
    const dir = tamperedRtlDir(MISLEADING_PASS_TB); tempDirs.push(dir)
    const r = runRtlCsDbMultiDim([cfg(2, 3, 'wrap')], dir)
    expect(r.runs[0].passed).toBe(false)
  }, 120_000)
})

// ── D6: altered evidence ────────────────────────────────────────────────────────

describe('CP-088 D6 altered multi-dim evidence is detected by reproduction', () => {
  let base: ReturnType<typeof buildHardwareEvidence>
  beforeAll(() => { base = buildHardwareEvidence({ at: '2026-12-23T00:00:00.000Z' }) })

  it.runIf(SIM)('tampered rowComparisons in double-buffer RTL multi-dim evidence', () => {
    const e = structuredClone(base)
    e.multiDimRtlEvidence = runRtlDoubleBufferMultiDim([cfg(2, 3, 'wrap')], RTL_DIR)
    e.multiDimRtlEvidence.runs[0].rowComparisons = 999
    e.fingerprint = computeHardwareFingerprint(e)
    expect(reproduceHardwareEvidence(e).reproducible).toBe(false)
  }, 240_000)
  it.runIf(SIM_SYNTH)('tampered glNetlistHash in CsDb GL multi-dim evidence', () => {
    const e = structuredClone(base)
    e.csDbGlMultiDimEvidence = runRtlCsDbGlMultiDim([cfg(2, 3, 'wrap')], RTL_DIR)
    e.csDbGlMultiDimEvidence.runs[0].glNetlistHash = 'f'.repeat(64)
    e.fingerprint = computeHardwareFingerprint(e)
    expect(reproduceHardwareEvidence(e).reproducible).toBe(false)
  }, 240_000)
  it('a fabricated 6-config all-pass multi-dim result (nothing ran) is detected', () => {
    const e = structuredClone(base)
    e.multiDimRtlEvidence = {
      runs: CSDB_GL_SYNTH_EXPECTED_CONFIGS.map(c => ({
        rows: c.rows, cols: c.cols, mode: c.mode, ran: true, passed: true,
        overlapCycles: 3, rowComparisons: c.rows * 7, tbParams: '', blocker: null, failureKind: null,
      })),
      allPassed: true, anyRan: true, rejectedDims: [],
    } as any
    e.fingerprint = computeHardwareFingerprint(e)
    expect(reproduceHardwareEvidence(e).reproducible).toBe(false)
  })
})

// ── D7: synthesis reproduction uses the authoritative manifest ─────────────────

describe('CP-088 D7 synthesis reproduction uses the full manifest', () => {
  it.runIf(tc.synthesisAvailable)('a 1-config stored synthesis result is not reproduced as acceptance', () => {
    const stored = runRtlCsDbGlSynth([{ rows: 4, cols: 4, mode: 'wrap' }], RTL_DIR)
    const repro = reproduceCsDbGlSynthEvidence(stored, RTL_DIR)
    expect(repro.reproducible).toBe(false)
  }, 240_000)
})
