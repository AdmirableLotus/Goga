/**
 * W-07 CP-089 P5 — independent regression evidence (real toolchain).
 *
 * Written against c96e77f (CP-088) BEFORE the CP-089 fix. Static imports use only APIs that
 * exist at c96e77f; CP-089 APIs are reached through the module namespace so that at c96e77f
 * their tests fail on assertions instead of breaking the whole file. Every test asserts the
 * CORRECT behaviour and is kept unchanged after the fix. Toolchain tests skip without Icarus/Yosys.
 *
 * Defects demonstrated at c96e77f:
 *   D1  legacy CP-072 runner ignores the runs' dimensions (always compiles the 4×4 testbench)
 *   D2  legacy CP-072 runner ignores the requested mode (a 'saturate' request runs SATURATE=0 hardware)
 *   D3  legacy CP-072 runner trusts a misleading PASS line (no simulation performed)
 *   D4  legacy CP-081 GL runner ignores dimensions and mode (static 4×4 wrap netlist/testbench)
 *   D5  malformed duplicate key lines (TB_PARAMS / CLOCK_EDGES) beside well-formed ones are ignored
 *   D6  stored measurements can be altered (fingerprint-independent) and the section still PASSES
 *   D7  reproduction cannot be pointed at an RTL tree and silently ignores a missing one
 *   D8  a packaged build has no way to ship the RTL assets reproduction needs
 *   D9  no cycle-exact SW-model vs RTL event-trace verification exists
 *   D10 no genuine INT32 overflow / saturation is ever exercised (all manifest ovf flags are 0)
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'
import { execFileSync } from 'child_process'
import * as hw from '../maclab/hardware'
import {
  buildHardwareEvidence,
  reproduceHardwareEvidence,
  runRtlDoubleBufferVectorComparison,
  runRtlCsDbGlComparison,
  runRtlDoubleBufferMultiDim,
  evaluateHardwareAcceptance,
  notRunGlMultiDimResult,
} from '../maclab/hardware'
import { manifestConfigsWithRuns, verifyVecTbOutput, referenceRowOutputs, manifestRunsFor } from '../maclab/hwmanifest'
import { standardAcceleratorCases } from '../maclab/macaccelerator'
import { probeRtlToolchain } from '../maclab/rtl/toolchain'

const ROOT = path.join(__dirname, '..', '..', '..', '..')
const RTL_DIR = path.join(__dirname, '..', 'maclab', 'rtl')
const tc = probeRtlToolchain()
const SIM = tc.simulatorAvailable
const SIM_SYNTH = tc.simulatorAvailable && tc.synthesisAvailable
const H = hw as unknown as Record<string, any>

function runsFor(rows: number, cols: number) {
  return standardAcceleratorCases({ rows, cols, randomCount: 2, seed: 0xC089 }).map(c => ({ name: c.name, W: c.W, x: c.x }))
}

const tempDirs: string[] = []
function tempDir(tag: string): string { const d = fs.mkdtempSync(path.join(os.tmpdir(), `goga-cp089-${tag}-`)); tempDirs.push(d); return d }
afterAll(() => { for (const d of tempDirs) try { fs.rmSync(d, { recursive: true, force: true }) } catch { /* best effort */ } })

/** Prints a correctly-counted PASS without simulating the DUT at all. */
const MISLEADING_PASS_TB = `\`timescale 1ns/1ps
module double_buffer_vec_tb #(parameter int ROWS = 4, parameter int COLS = 4,
  parameter int ACC_W = 32, parameter bit SATURATE = 0);
  string vec_path; integer fd, r, hr, hc, n;
  initial begin
    void'($value$plusargs("vectors=%s", vec_path));
    fd = $fopen(vec_path, "r"); r = $fscanf(fd, "%d %d %d\\n", hr, hc, n); $fclose(fd);
    $display("OVERLAP_CYCLES: 7");
    $display("TB_PARAMS: rows=%0d cols=%0d saturate=%0d", ROWS, COLS, SATURATE);
    $display("PASS: DOUBLE_BUFFER_VEC %0d runs, %0d row-comparisons", n, n*ROWS);
    $display("DOUBLE_BUFFER_VEC: complete");
    $finish;
  end
endmodule
`

describe('CP-089 D1/D2/D3 legacy CP-072 runner is parameterized and exactly verified', () => {
  it.skipIf(!SIM)('D1: a 2×3 run collection executes on 2×3 hardware and passes', () => {
    const r = runRtlDoubleBufferVectorComparison(runsFor(2, 3), 'wrap', RTL_DIR)
    expect(r.ran).toBe(true)
    expect(r.passed).toBe(true)
    expect(r.rowComparisons).toBe(runsFor(2, 3).length * 2)
  }, 120_000)

  it.skipIf(!SIM)('D2: a saturate request is compiled with SATURATE=1', () => {
    const r = runRtlDoubleBufferVectorComparison(runsFor(4, 4), 'saturate', RTL_DIR)
    expect(r.passed).toBe(true)
    expect(r.output).toMatch(/^TB_PARAMS:\s*rows=4\s+cols=4\s+saturate=1\s*$/m)
  }, 120_000)

  it.skipIf(!SIM)('D3: a misleading PASS without simulation is rejected', () => {
    const dir = tempDir('fakepass')
    for (const f of fs.readdirSync(RTL_DIR)) if (fs.statSync(path.join(RTL_DIR, f)).isFile()) fs.copyFileSync(path.join(RTL_DIR, f), path.join(dir, f))
    fs.writeFileSync(path.join(dir, 'double_buffer_vec_tb.sv'), MISLEADING_PASS_TB)
    const r = runRtlDoubleBufferVectorComparison(runsFor(4, 4), 'wrap', dir)
    expect(r.passed).toBe(false)
  }, 120_000)
})

describe('CP-089 D4 legacy CP-081 GL runner synthesizes the requested configuration', () => {
  it.skipIf(!SIM_SYNTH)('D4: a 2×3 collection is synthesized and simulated as 2×3', () => {
    const r = runRtlCsDbGlComparison(runsFor(2, 3), 'wrap', RTL_DIR)
    expect(r.ran).toBe(true)
    expect(r.passed).toBe(true)
  }, 300_000)

  it.skipIf(!SIM_SYNTH)('D4: a saturate request synthesizes a SATURATE=1 netlist', () => {
    const r = runRtlCsDbGlComparison(runsFor(4, 4), 'saturate', RTL_DIR) as any
    expect(r.passed).toBe(true)
    expect(r.synthParams?.SATURATE).toBe(1)
  }, 300_000)
})

describe('CP-089 D5/D6 strict evidence validation', () => {
  let genuine: ReturnType<typeof runRtlDoubleBufferMultiDim> | null = null
  beforeAll(() => { if (SIM) genuine = runRtlDoubleBufferMultiDim(manifestConfigsWithRuns(), RTL_DIR) }, 300_000)

  function verifyLog(log: string) {
    const c = manifestConfigsWithRuns()[0]
    return verifyVecTbOutput(log, { rows: c.rows, cols: c.cols, saturate: 0, expected: referenceRowOutputs(c.runs, c.mode) })
  }

  it.skipIf(!SIM)('D5: the genuine log verifies (control)', () => {
    expect(verifyLog(genuine!.runs[0].simLog).ok).toBe(true)
  })

  it.skipIf(!SIM)('D5: a malformed duplicate TB_PARAMS line is rejected', () => {
    expect(verifyLog(genuine!.runs[0].simLog + '\nTB_PARAMS: rows=9 cols=x saturate=0').ok).toBe(false)
  })

  it.skipIf(!SIM)('D5: a malformed duplicate CLOCK_EDGES line is rejected', () => {
    expect(verifyLog(genuine!.runs[0].simLog + '\nCLOCK_EDGES: n/a').ok).toBe(false)
  })

  function sectionStatus(res: any): string {
    const empty = notRunGlMultiDimResult()
    const a = evaluateHardwareAcceptance({
      multiDimRtlEvidence: res, csDbMultiDimRtlEvidence: res,
      csDbGlMultiDimEvidence: empty, csDbGlSynthEvidence: { runs: [], rejectedDims: [] } as any,
    } as any)
    return a.sections.multiDimRtl.status
  }

  it.skipIf(!SIM)('D6: the genuine section PASSES (control)', () => {
    expect(sectionStatus(genuine)).toBe('PASSED')
  })

  it.skipIf(!SIM)('D6: an altered stored row result is detected without re-running', () => {
    const t = structuredClone(genuine!)
    t.runs[0].rowResults[0].acc += 1
    expect(sectionStatus(t)).not.toBe('PASSED')
  })

  it.skipIf(!SIM)('D6: consistently altered clock measurements are detected without re-running', () => {
    const t = structuredClone(genuine!)
    t.runs[1].clockEdges += 5
    t.runs[1].freeCyc += 5
    expect(sectionStatus(t)).not.toBe('PASSED')
  })
})

describe('CP-089 D7/D8 packaged reproduction', () => {
  const FAST = { runSimulation: false, vectors: { randomCount: 20 }, at: '2026-12-24T00:00:00.000Z' }

  it('D7: reproduction against an empty RTL tree is refused with a clear reason', () => {
    const e = buildHardwareEvidence(FAST)
    const empty = tempDir('empty-rtl')
    const r = (reproduceHardwareEvidence as any)(e, { rtlDir: empty })
    expect(r.reproducible).toBe(false)
    expect(r.reasons.join('\n')).toMatch(/RTL sources not found/)
  }, 300_000)

  it('D8: scripts/copy-rtl-assets.js ships every RTL asset byte-identically', () => {
    const script = path.join(ROOT, 'scripts', 'copy-rtl-assets.js')
    expect(fs.existsSync(script)).toBe(true)
    const out = tempDir('assets')
    execFileSync(process.execPath, [script, '--out', out], { encoding: 'utf8' })
    const assets = fs.readdirSync(RTL_DIR).filter(f => /\.(sv|v|ys)$/.test(f))
    expect(assets.length).toBeGreaterThan(10)
    const sha = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
    for (const f of assets) expect(sha(path.join(out, f))).toBe(sha(path.join(RTL_DIR, f)))
  })

  it('D8: the build script runs the asset copy after compiling', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
    expect(pkg.scripts['build:main']).toMatch(/copy-rtl-assets/)
  })
})

describe('CP-089 D9 cycle-exact SW-model vs RTL event trace', () => {
  it('D9: the harness exposes trace verification and evidence carries it', () => {
    expect(typeof H.runCsDbTraceVerification).toBe('function')
    const e = buildHardwareEvidence({ runSimulation: false, vectors: { randomCount: 20 } }) as any
    expect(e.csDbTraceRtlEvidence).toBeDefined()
    expect(e.csDbTraceGlEvidence).toBeDefined()
  }, 300_000)

  it.skipIf(!SIM)('D9: the RTL reproduces the SW model trace for 4×4 wrap, every field of every cycle', () => {
    expect(typeof H.runCsDbTraceVerification).toBe('function')
    const res = H.runCsDbTraceVerification('rtl', [{ rows: 4, cols: 4, mode: 'wrap' }], RTL_DIR)
    const run = res.runs[0]
    expect(run.passed).toBe(true)
    expect(run.mismatchedCycles).toBe(0)
    expect(run.cyclesCompared).toBe(run.cyclesSimulated)
    expect(run.cyclesSimulated).toBeGreaterThan(200)
  }, 300_000)
})

describe('CP-089 D10 genuine INT32 overflow and saturation', () => {
  it.skipIf(!SIM)('D10: the CP-088 manifest never sets an overflow flag (why a dedicated test is needed)', () => {
    // Holds at c96e77f AND after the fix: a single tile cannot overflow INT32.
    for (const c of manifestConfigsWithRuns())
      for (const run of referenceRowOutputs(c.runs, c.mode)) for (const row of run) expect(row.ovf).toBe(0)
    expect(manifestRunsFor({ rows: 4, cols: 4 }).length).toBeGreaterThan(0)
  })

  it.skipIf(!SIM)('D10: the RTL genuinely saturates retained accumulators at INT32_MAX/INT32_MIN', () => {
    expect(typeof H.runCsDbOverflowVerification).toBe('function')
    const res = H.runCsDbOverflowVerification('rtl', ['saturate'], RTL_DIR)
    const run = res.runs[0]
    expect(run.passed).toBe(true)
    expect(run.genuineOverflowRows).toBeGreaterThan(0)
    // CP-090: the driver now ends with post-reset runs; take the main phase's last two runs.
    const finals = run.measured.filter((c: any) => c.run >= run.runs - 2 && c.run < run.runs).flatMap((c: any) => c.acc)
    expect(finals).toContain(2147483647)
    expect(finals).toContain(-2147483648)
  }, 300_000)
})
