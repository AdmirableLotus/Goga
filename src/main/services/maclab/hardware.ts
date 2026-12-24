import crypto from 'crypto'
import { execFileSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { exactHash } from '../seclab/evidence'
import {
  int8Mul, wrapInt32, bigIntWrapInt32,
  INT8_MIN, INT8_MAX, INT32_MIN, INT32_MAX,
} from './mac'
import { probeRtlToolchain, buildRtlEnv, type RtlToolchainReport } from './rtl/toolchain'
import {
  verifyMacArray, standardArrayCases, computeArrayFingerprint,
  type MacArrayReport, type ArrayTestCase,
} from './macarray'
import {
  verifyBuffer, standardBufferCases, computeBufferFingerprint, reproduceBuffer,
  type BufferReport, type BufferTestCase,
} from './macbuffer'
import {
  verifyController, standardControllerCases, computeControllerFingerprint,
  createController, controllerLoad, controllerLoadActivations, controllerStart, controllerStep,
  type ControllerReport, type ControllerTestCase,
} from './maccontroller'
import {
  verifyOutput, standardOutputCases, computeOutputFingerprint,
  type OutputReport, type OutputTestCase,
} from './macoutput'
import {
  verifyAccelerator, standardAcceleratorCases, computeAcceleratorFingerprint,
  reproduceAccelerator,
  runPipelineSequence, reproducePipelineEvidence,
  tiledMvm, reproduceTiledMvmEvidence,
  columnTiledMvm, reproduceColumnTiledMvmEvidence,
  rowColTiledMvm, reproduceRowColTiledMvmEvidence,
  persistentColTiledMvm, reproducePersistentColTiledMvmEvidence,
  rowColPersistentMvm, reproduceRowColPersistentMvmEvidence,
  combined2dTiledMvm, reproduceCombined2dTiledMvmEvidence,
  doubleBufferMvm, reproduceDoubleBufferMvmEvidence,
  clockSteppedDoubleBufferMvm, reproduceCsDbEvidence,
  type AcceleratorReport, type AcceleratorTestCase, type PipelineEvidence, type TiledMvmEvidence,
  type ColumnTiledMvmEvidence, type RowColTiledMvmEvidence, type PersistentColTiledMvmEvidence,
  type RowColPersistentMvmEvidence, type Combined2dTiledMvmEvidence, type DoubleBufferMvmEvidence,
  type CsDbEvidence,
} from './macaccelerator'

export const HARDWARE_HARNESS_VERSION = '0.35.0'

/** CP-086 P4: immutable expected configuration manifest for CsDb GL synthesis.
 *  Reproduction must validate against this manifest, not derive configs from stored runs. */
export const CSDB_GL_SYNTH_EXPECTED_CONFIGS: ReadonlyArray<{ readonly rows: number; readonly cols: number; readonly mode: 'wrap' | 'saturate' }> = [
  { rows: 4, cols: 4, mode: 'wrap' },
  { rows: 2, cols: 3, mode: 'wrap' },
  { rows: 3, cols: 2, mode: 'wrap' },
  { rows: 4, cols: 4, mode: 'saturate' },
  { rows: 2, cols: 3, mode: 'saturate' },
  { rows: 3, cols: 2, mode: 'saturate' },
] as const
export const MAX_VECTOR_CYCLES = 200_000

export interface MacCycle {
  rstN: 0 | 1
  clr: 0 | 1
  en: 0 | 1
  a: number
  b: number
}

export interface MacCycleOutput { acc: number; ovf: 0 | 1 }

function assertInt8(name: string, v: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v)) throw new Error(`${name} must be an integer (got ${String(v)})`)
  if (v < INT8_MIN || v > INT8_MAX) throw new Error(`${name} out of INT8 range [${INT8_MIN}, ${INT8_MAX}] (got ${v})`)
  return v
}

function assertBit(name: string, v: number): 0 | 1 {
  if (v !== 0 && v !== 1) throw new Error(`${name} must be 0 or 1 (got ${String(v)})`)
  return v
}

function assertCycle(c: MacCycle, i: number): MacCycle {
  assertBit(`cycle[${i}].rstN`, c.rstN); assertBit(`cycle[${i}].clr`, c.clr); assertBit(`cycle[${i}].en`, c.en)
  assertInt8(`cycle[${i}].a`, c.a); assertInt8(`cycle[${i}].b`, c.b)
  return c
}

export function modelMacCycle(state: MacCycleOutput, c: MacCycle): MacCycleOutput {
  if (!c.rstN) return { acc: 0, ovf: 0 }
  if (c.clr) return { acc: 0, ovf: 0 }
  if (c.en) {
    const prod = int8Mul(c.a, c.b)
    const sum = wrapInt32(state.acc + prod)
    const accNeg = state.acc < 0, prodNeg = prod < 0, sumNeg = sum < 0
    const overflowNow = (accNeg === prodNeg) && (sumNeg !== accNeg)
    return { acc: sum, ovf: (state.ovf || overflowNow) ? 1 : 0 }
  }
  return { acc: state.acc, ovf: state.ovf }
}

export function referenceMacCycle(state: MacCycleOutput, c: MacCycle): MacCycleOutput {
  if (!c.rstN) return { acc: 0, ovf: 0 }
  if (c.clr) return { acc: 0, ovf: 0 }
  if (c.en) {
    const prod = BigInt(assertInt8('a', c.a)) * BigInt(assertInt8('b', c.b))
    const exact = BigInt(state.acc) + prod
    const overflowNow = exact > BigInt(INT32_MAX) || exact < BigInt(INT32_MIN)
    return { acc: bigIntWrapInt32(exact), ovf: (state.ovf || overflowNow) ? 1 : 0 }
  }
  return { acc: state.acc, ovf: state.ovf }
}

export function simulateModel(ops: MacCycle[]): MacCycleOutput[] {
  let state: MacCycleOutput = { acc: 0, ovf: 0 }
  if (ops.length > MAX_VECTOR_CYCLES) throw new Error(`vector length ${ops.length} exceeds MAX_VECTOR_CYCLES (${MAX_VECTOR_CYCLES})`)
  return ops.map((c, i) => (state = modelMacCycle(state, assertCycle(c, i))))
}

export function simulateReference(ops: MacCycle[]): MacCycleOutput[] {
  let state: MacCycleOutput = { acc: 0, ovf: 0 }
  if (ops.length > MAX_VECTOR_CYCLES) throw new Error(`vector length ${ops.length} exceeds MAX_VECTOR_CYCLES (${MAX_VECTOR_CYCLES})`)
  return ops.map((c, i) => (state = referenceMacCycle(state, assertCycle(c, i))))
}

function mulberry32(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6D2B79F5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export interface ComparisonVectorOptions {
  includeOverflow?: boolean
  randomCount?: number
  seed?: number
}

export function standardComparisonVectors(opts: ComparisonVectorOptions = {}): MacCycle[] {
  const includeOverflow = opts.includeOverflow ?? true
  const randomCount = opts.randomCount ?? 1000
  const rng = mulberry32(opts.seed ?? 0x5A17C0DE)
  const ops: MacCycle[] = []
  const push = (c: Partial<MacCycle>) => ops.push({ rstN: 1, clr: 0, en: 0, a: 0, b: 0, ...c })

  push({ rstN: 0 }); push({ rstN: 0 }); push({ rstN: 1 })
  push({ en: 1, a: INT8_MAX, b: INT8_MAX })
  push({ en: 1, a: INT8_MIN, b: INT8_MIN })
  push({ en: 1, a: INT8_MAX, b: INT8_MIN })
  push({ en: 1, a: 0, b: 0 })
  push({ en: 1, a: 1, b: INT8_MAX })
  push({ en: 0, a: INT8_MAX, b: INT8_MAX })
  push({ en: 0, a: INT8_MIN, b: INT8_MIN })
  push({ clr: 1 })
  push({ en: 1, a: 10, b: -7 })

  if (includeOverflow) {
    push({ clr: 1 })
    for (let i = 0; i < 133145; i++) push({ en: 1, a: INT8_MAX, b: INT8_MAX })
    push({ en: 1, a: 1, b: 1 })
    push({ clr: 1 })
  }

  for (let i = 0; i < randomCount; i++) {
    const a = INT8_MIN + Math.floor(rng() * (INT8_MAX - INT8_MIN + 1))
    const b = INT8_MIN + Math.floor(rng() * (INT8_MAX - INT8_MIN + 1))
    push({ en: 1, a, b })
  }

  if (ops.length > MAX_VECTOR_CYCLES) throw new Error(`generated ${ops.length} cycles exceeds MAX_VECTOR_CYCLES (${MAX_VECTOR_CYCLES})`)
  return ops
}

export function emitVectorFile(ops: MacCycle[]): string {
  const expected = simulateReference(ops)
  const lines: string[] = [String(ops.length)]
  for (let i = 0; i < ops.length; i++) {
    const c = ops[i], e = expected[i]
    lines.push(`${c.rstN} ${c.clr} ${c.en} ${c.a} ${c.b} ${e.acc} ${e.ovf}`)
  }
  return lines.join('\n') + '\n'
}

export function parseVectorFile(text: string): { ops: MacCycle[]; expected: MacCycleOutput[] } {
  const raw = text.split('\n').filter(l => l.trim() !== '')
  if (raw.length === 0) throw new Error('empty vector file')
  const n = Number(raw[0])
  if (!Number.isInteger(n) || n < 0) throw new Error(`bad vector count "${raw[0]}"`)
  if (raw.length - 1 !== n) throw new Error(`vector count ${n} does not match ${raw.length - 1} data lines`)
  const ops: MacCycle[] = [], expected: MacCycleOutput[] = []
  for (let i = 1; i <= n; i++) {
    const f = raw[i].trim().split(/\s+/).map(Number)
    if (f.length !== 7 || f.some(x => !Number.isFinite(x))) throw new Error(`bad vector line ${i}: "${raw[i]}"`)
    ops.push({ rstN: assertBit('rstN', f[0]), clr: assertBit('clr', f[1]), en: assertBit('en', f[2]), a: assertInt8('a', f[3]), b: assertInt8('b', f[4]) })
    if (!Number.isInteger(f[5]) || f[5] < INT32_MIN || f[5] > INT32_MAX) throw new Error(`bad vector line ${i}: expAcc ${f[5]} out of INT32 range`)
    expected.push({ acc: f[5], ovf: assertBit('expOvf', f[6]) })
  }
  return { ops, expected }
}

export interface ToolPrerequisite {
  tool: string
  purpose: string
  probeCommand: string
  install: { windows: string; linux: string; macos: string }
  invocation: string
}

export function rtlPrerequisites(rtlDir = 'src/main/services/maclab/rtl'): ToolPrerequisite[] {
  return [
    {
      tool: 'Icarus Verilog (iverilog + vvp)',
      purpose: 'Compile and simulate the SystemVerilog testbenches (IEEE 1800-2012 subset).',
      probeCommand: 'iverilog --version',
      install: {
        windows: 'Install from https://bleyer.org/icarus/ , or MSYS2: pacman -S mingw-w64-x86_64-iverilog',
        linux: 'apt install iverilog   (Debian/Ubuntu)',
        macos: 'brew install icarus-verilog',
      },
      invocation: `iverilog -g2012 -o goga_mac_vec_tb.vvp ${rtlDir}/goga_mac.sv ${rtlDir}/goga_mac_vec_tb.sv && vvp goga_mac_vec_tb.vvp +vectors=goga_mac_vectors.txt`,
    },
    {
      tool: 'Verilator',
      purpose: 'Fast cycle-accurate simulation / lint of the design (alternative simulator).',
      probeCommand: 'verilator --version',
      install: {
        windows: 'MSYS2: pacman -S mingw-w64-x86_64-verilator (or WSL + apt install verilator)',
        linux: 'apt install verilator',
        macos: 'brew install verilator',
      },
      invocation: `verilator --binary --timing -j 0 -o goga_mac_tb ${rtlDir}/goga_mac.sv ${rtlDir}/goga_mac_tb.sv && ./obj_dir/goga_mac_tb`,
    },
    {
      tool: 'Yosys',
      purpose: 'Open-source synthesis â€” elaborate the design to a gate-level netlist and report cell/area stats.',
      probeCommand: 'yosys --version',
      install: {
        windows: 'OSS CAD Suite: https://github.com/YosysHQ/oss-cad-suite-build/releases (bundles yosys)',
        linux: 'apt install yosys',
        macos: 'brew install yosys',
      },
      invocation: `yosys -s ${rtlDir}/synth_goga_mac.ys`,
    },
  ]
}

export interface SynthesisPlan {
  yosysScript: string[]
  command: string
  arrayCommand: string
  note: string
}

export function synthesisPlan(rtlDir = 'src/main/services/maclab/rtl'): SynthesisPlan {
  return {
    yosysScript: [
      `read_verilog -sv ${rtlDir}/goga_mac.sv`,
      `read_verilog -sv ${rtlDir}/goga_mac_array.sv`,
      'hierarchy -top goga_mac',
      'proc; opt; fsm; opt; memory; opt',
      'techmap; opt',
      'stat',
      'check -assert',
      'write_json goga_mac_netlist.json',
    ],
    command: `yosys -p "read_verilog -sv ${rtlDir}/goga_mac.sv; read_verilog -sv ${rtlDir}/goga_mac_array.sv; hierarchy -top goga_mac; proc; opt; fsm; opt; memory; opt; techmap; opt; stat; check -assert; write_json goga_mac_netlist.json"`,
    arrayCommand: `yosys -p "read_verilog -sv ${rtlDir}/goga_mac.sv; read_verilog -sv ${rtlDir}/goga_mac_array.sv; hierarchy -top goga_mac_array; proc; opt; fsm; opt; memory; opt; techmap; opt; stat; check -assert; write_json goga_mac_array_netlist.json"`,
    note: 'Synthesis elaborates the design to generic gates and reports cell/area statistics (stat) and ' +
      'structural checks (check -assert). It does NOT fabricate silicon and is NOT a functional proof â€” ' +
      'functional equivalence is the job of the vector testbench against the SW reference.',
  }
}

export type RtlSimFailureKind = 'toolchain-missing' | 'compile-error' | 'runtime-error' | null

export interface RtlVectorSimResult {
  ran: boolean
  passed: boolean
  output: string
  blocker: string | null
  failureKind: RtlSimFailureKind
}

export function runRtlVectorComparison(ops: MacCycle[], rtlDir: string = path.join(__dirname, 'rtl')): RtlVectorSimResult {
  const tc = probeRtlToolchain()
  if (!tc.simulatorAvailable) return { ran: false, passed: false, output: '', blocker: tc.blockerMessage, failureKind: 'toolchain-missing' }
  const rtlEnv = buildRtlEnv()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-mac-vec-'))
  try {
    const vecPath = path.join(tmp, 'goga_mac_vectors.txt')
    fs.writeFileSync(vecPath, emitVectorFile(ops))
    const outBin = path.join(tmp, 'goga_mac_vec_tb.vvp')
    try {
      execFileSync('iverilog', ['-g2012', '-o', outBin, path.join(rtlDir, 'goga_mac.sv'), path.join(rtlDir, 'goga_mac_vec_tb.sv')], { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
    } catch (err) {
      return { ran: false, passed: false, output: '', blocker: `RTL compile failed: ${err instanceof Error ? err.message : String(err)}`, failureKind: 'compile-error' }
    }
    let sim: string
    try {
      sim = execFileSync('vvp', [outBin, `+vectors=${vecPath}`], { encoding: 'utf8', timeout: 300_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
    } catch (err) {
      return { ran: false, passed: false, output: '', blocker: `RTL simulation runtime error: ${err instanceof Error ? err.message : String(err)}`, failureKind: 'runtime-error' }
    }
    // CP-041: require exact cycle count in the PASS line, not just a generic PASS token.
    // Expected format: "PASS: ... N cycles ..."
    const passMatch = sim.match(/PASS[^\n]*?(\d+)\s+cycles/i)
    const hasFail = /\b(FAIL|MISMATCH|ERROR)\b/i.test(sim)
    if (!passMatch || hasFail) {
      return { ran: true, passed: false, output: sim.trim(), blocker: 'RTL vector testbench did not report a valid PASS summary with cycle count', failureKind: 'runtime-error' }
    }
    const reportedCycles = Number(passMatch[1])
    if (reportedCycles !== ops.length) {
      return { ran: true, passed: false, output: sim.trim(), blocker: `RTL vector testbench reported ${reportedCycles} cycles but expected ${ops.length}`, failureKind: 'runtime-error' }
    }
    return { ran: true, passed: true, output: sim.trim(), blocker: null, failureKind: null }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// â”€â”€ Array vector format â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// CP-040 P1: the array vector file format includes weight columns so the RTL testbench can
// drive the DUT without any hardcoded stimulus.
//
// Header line:  rows cols cycles
// Data lines (one per cycle, cycles = cols for a full MVM):
//   en  w_col[0] w_col[1] ... w_col[rows-1]  x_in
//   expAcc[0] expAcc[1] ... expAcc[rows-1]
//   expOvf[0] expOvf[1] ... expOvf[rows-1]
//
// All on one line, space-separated:
//   en w_col[0..rows-1] x_in expAcc[0..rows-1] expOvf[0..rows-1]
// Total fields per data line: 2 + 3*rows  (en + rows weights + x_in + rows accs + rows ovfs)

/** Serialize an NÃ—M array vector sequence for the vector-driven RTL testbench.
 *  Each data line: en w_col[0..rows-1] x_in expAcc[0..rows-1] expOvf[0..rows-1]
 *  Expectations come from the independent BigInt reference (per-step fold). */
export function emitArrayVectorFile(
  W: number[][], x: number[], mode: 'wrap' | 'saturate' = 'wrap',
): string {
  const rows = W.length
  const cols = x.length
  const rowAccs: bigint[] = Array(rows).fill(0n)
  const lines: string[] = [`${rows} ${cols} ${cols}`]
  for (let j = 0; j < cols; j++) {
    const xj = x[j]
    const wCol = W.map(row => row[j])
    const expAccs: number[] = []
    const expOvfs: number[] = []
    for (let i = 0; i < rows; i++) {
      rowAccs[i] += BigInt(wCol[i]) * BigInt(xj)
      const overflows = rowAccs[i] > BigInt(INT32_MAX) || rowAccs[i] < BigInt(INT32_MIN)
      const acc = mode === 'saturate'
        ? (rowAccs[i] > BigInt(INT32_MAX) ? INT32_MAX : rowAccs[i] < BigInt(INT32_MIN) ? INT32_MIN : Number(rowAccs[i]))
        : bigIntWrapInt32(rowAccs[i])
      expAccs.push(acc)
      expOvfs.push(overflows ? 1 : 0)
    }
    // en=1, w_col[0..rows-1], x_in, expAcc[0..rows-1], expOvf[0..rows-1]
    lines.push(`1 ${wCol.join(' ')} ${xj} ${expAccs.join(' ')} ${expOvfs.join(' ')}`)
  }
  return lines.join('\n') + '\n'
}

export interface ArrayVectorCycle {
  en: number
  wCol: number[]
  xIn: number
  expAcc: number[]
  expOvf: number[]
}

export interface ParsedArrayVectorFile {
  rows: number
  cols: number
  cycles: number
  cycles_data: ArrayVectorCycle[]
  /** SHA-256 of the raw file text, for evidence binding. */
  hash: string
}

/** Parse an array vector file produced by emitArrayVectorFile. Rejects malformed input. */
export function parseArrayVectorFile(text: string): ParsedArrayVectorFile {
  if (!text || text.trim() === '') throw new Error('empty or missing array vector file')
  const raw = text.split('\n').filter(l => l.trim() !== '')
  if (raw.length < 2) throw new Error('array vector file missing header or data lines')
  const hdr = raw[0].trim().split(/\s+/).map(Number)
  if (hdr.length !== 3 || hdr.some(v => !Number.isInteger(v) || v < 1))
    throw new Error(`malformed array vector file header: "${raw[0]}"`)
  const [rows, cols, cycles] = hdr
  if (raw.length - 1 !== cycles)
    throw new Error(`array vector file cycle count mismatch: header says ${cycles}, found ${raw.length - 1} data lines`)
  const expectedFields = 2 + 3 * rows  // en + w_col[rows] + x_in + expAcc[rows] + expOvf[rows]
  const cycles_data: ArrayVectorCycle[] = []
  for (let c = 1; c <= cycles; c++) {
    const f = raw[c].trim().split(/\s+/).map(Number)
    if (f.length !== expectedFields || f.some(v => !Number.isFinite(v)))
      throw new Error(`malformed array vector file line ${c}: expected ${expectedFields} fields, got ${f.length}`)
    let idx = 0
    const en = f[idx++]
    const wCol = f.slice(idx, idx + rows); idx += rows
    const xIn = f[idx++]
    const expAcc = f.slice(idx, idx + rows); idx += rows
    const expOvf = f.slice(idx, idx + rows)
    cycles_data.push({ en, wCol, xIn, expAcc, expOvf })
  }
  const hash = crypto.createHash('sha256').update(text).digest('hex')
  return { rows, cols, cycles, cycles_data, hash }
}

// â”€â”€ Accelerator vector format â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// CP-045 P1: accelerator vector file format for the integrated testbench.
//
// Header line:  rows cols n_tests
// Per-test block (one block per test case):
//   rows lines of COLS INT8 weight values (one row per line)
//   1 line of COLS INT8 activation values
//   1 line of ROWS INT32 expected accumulators
//   1 line of ROWS expected overflow flags
//   1 line: expCompletionCycle (integer)

export interface AcceleratorVectorTest {
  W: number[][]          // rows Ã— cols weight matrix
  x: number[]            // cols activation vector
  expAcc: number[]       // rows expected INT32 accumulators
  expOvf: number[]       // rows expected overflow flags
  expCompletionCycle: number
}

export interface AcceleratorVectorFile {
  rows: number
  cols: number
  nTests: number
  tests: AcceleratorVectorTest[]
  hash: string
}

/** Emit an accelerator vector file from a set of test cases.
 *  Uses the SW accelerator model to compute expected outputs and completion cycles. */
export function emitAcceleratorVectorFile(
  cases: Array<{ name: string; W: number[][]; x: number[] }>,
  mode: 'wrap' | 'saturate' = 'wrap',
): string {
  if (cases.length === 0) throw new Error('emitAcceleratorVectorFile: no cases provided')
  const rows = cases[0].W.length
  const cols = cases[0].x.length
  const lines: string[] = [`${rows} ${cols} ${cases.length}`]
  for (const c of cases) {
    // Weight rows
    for (let r = 0; r < c.W.length; r++) lines.push(c.W[r].join(' '))
    // Activations
    lines.push(c.x.join(' '))
    // Expected outputs via independent BigInt reference
    const expAcc: number[] = []
    const expOvf: number[] = []
    for (let r = 0; r < c.W.length; r++) {
      let exact = 0n
      for (let j = 0; j < c.x.length; j++) exact += BigInt(c.W[r][j]) * BigInt(c.x[j])
      const overflows = exact > BigInt(INT32_MAX) || exact < BigInt(INT32_MIN)
      expAcc.push(mode === 'saturate'
        ? (exact > BigInt(INT32_MAX) ? INT32_MAX : exact < BigInt(INT32_MIN) ? INT32_MIN : Number(exact))
        : bigIntWrapInt32(exact))
      expOvf.push(overflows ? 1 : 0)
    }
    lines.push(expAcc.join(' '))
    lines.push(expOvf.join(' '))
    // Completion cycle: rows (loading) + 1 (activation) + 1 (ready wait) + cols (RUNNING) + 1 (DONE entry)
    // = rows + cols + 3. Measured at the first cycle done=1 in the testbench.
    // The controller holds in DONE until ack_all (CP-050/CP-051 hold-until-ack).
    lines.push(String(c.W.length + 1 + c.x.length + 1 + 1))
  }
  return lines.join('\n') + '\n'
}

/** Parse an accelerator vector file produced by emitAcceleratorVectorFile. */
export function parseAcceleratorVectorFile(text: string): AcceleratorVectorFile {
  if (!text || text.trim() === '') throw new Error('empty accelerator vector file')
  const raw = text.split('\n').filter(l => l.trim() !== '')
  if (raw.length < 2) throw new Error('accelerator vector file missing header')
  const hdr = raw[0].trim().split(/\s+/).map(Number)
  if (hdr.length !== 3 || hdr.some(v => !Number.isInteger(v) || v < 1))
    throw new Error(`malformed accelerator vector file header: "${raw[0]}"`)
  const [rows, cols, nTests] = hdr
  // Each test block: rows weight lines + 1 activation line + 1 expAcc + 1 expOvf + 1 completion = rows+4
  const linesPerTest = rows + 4
  if (raw.length - 1 !== nTests * linesPerTest)
    throw new Error(`accelerator vector file test count mismatch: header says ${nTests} tests (${nTests * linesPerTest} data lines), found ${raw.length - 1}`)
  const tests: AcceleratorVectorTest[] = []
  let idx = 1
  for (let ti = 0; ti < nTests; ti++) {
    const W: number[][] = []
    for (let r = 0; r < rows; r++) {
      const row = raw[idx++].trim().split(/\s+/).map(Number)
      if (row.length !== cols) throw new Error(`test ${ti} weight row ${r}: expected ${cols} values, got ${row.length}`)
      if (row.some(v => !Number.isInteger(v) || v < -128 || v > 127))
        throw new Error(`test ${ti} weight row ${r}: values must be integers in INT8 range [-128, 127]`)
      W.push(row)
    }
    const x = raw[idx++].trim().split(/\s+/).map(Number)
    if (x.length !== cols) throw new Error(`test ${ti} activation: expected ${cols} values, got ${x.length}`)
    const expAcc = raw[idx++].trim().split(/\s+/).map(Number)
    if (expAcc.length !== rows) throw new Error(`test ${ti} expAcc: expected ${rows} values, got ${expAcc.length}`)
    if (expAcc.some(v => !Number.isInteger(v) || v < -2147483648 || v > 2147483647))
      throw new Error(`test ${ti} expAcc: values must be integers in INT32 range`)
    const expOvf = raw[idx++].trim().split(/\s+/).map(Number)
    if (expOvf.length !== rows) throw new Error(`test ${ti} expOvf: expected ${rows} values, got ${expOvf.length}`)
    const expCompletionCycle = Number(raw[idx++].trim())
    if (!Number.isInteger(expCompletionCycle) || expCompletionCycle < 1)
      throw new Error(`test ${ti} expCompletionCycle: invalid value`)
    tests.push({ W, x, expAcc, expOvf, expCompletionCycle })
  }
  const hash = crypto.createHash('sha256').update(text).digest('hex')
  return { rows, cols, nTests, tests, hash }
}

export interface ArrayRtlSimResult {
  ran: boolean
  passed: boolean
  output: string
  blocker: string | null
  failureKind: RtlSimFailureKind
  /** Number of cases attempted (all standard cases, not just arrayCases[0]). */
  casesAttempted: number
  /** Exact cycle count completed across all cases (for strict summary validation). */
  cyclesCompleted: number
  /** Exact row-comparison count completed across all cases. */
  rowComparisons: number
  /** SHA-256 hash of each vector file emitted, keyed by case name. */
  vectorHashes: Record<string, string>
  /** Raw simulator exit status (null when not run). */
  exitStatus: number | null
}

/** CP-045 P1: run the accelerator SW-vs-RTL comparison using the vector-driven testbench.
 *  Emits vector hashes before attempting simulation. NEVER fabricates a pass. */
export function runRtlAcceleratorComparison(
  cases: Array<{ name: string; W: number[][]; x: number[] }>,
  mode: 'wrap' | 'saturate' = 'wrap',
  rtlDir: string = path.join(__dirname, 'rtl'),
): ArrayRtlSimResult {
  const casesAttempted = cases.length
  // Always compute vector hashes â€” even when simulation cannot run.
  const vectorHashes: Record<string, string> = {}
  for (const c of cases) {
    try {
      const vecText = emitAcceleratorVectorFile([c], mode)
      vectorHashes[c.name] = crypto.createHash('sha256').update(vecText).digest('hex')
    } catch { vectorHashes[c.name] = '(error)' }
  }
  const noSim: ArrayRtlSimResult = {
    ran: false, passed: false, output: '', blocker: '', failureKind: 'toolchain-missing',
    casesAttempted, cyclesCompleted: 0, rowComparisons: 0, vectorHashes, exitStatus: null,
  }
  const tc = probeRtlToolchain()
  if (!tc.simulatorAvailable) return { ...noSim, blocker: tc.blockerMessage }
  const rtlEnv = buildRtlEnv()

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-acc-vec-'))
  try {
    // Emit all cases into a single vector file
    const vecText = emitAcceleratorVectorFile(cases, mode)
    const vecPath = path.join(tmp, 'goga_accelerator_vectors.txt')
    fs.writeFileSync(vecPath, vecText)

    const outBin = path.join(tmp, 'goga_accelerator_vec_tb.vvp')
    const srcFiles = [
      'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
      'goga_activation_buffer.sv', 'goga_mac_controller.sv',
      'goga_mac_output.sv', 'goga_accelerator.sv', 'goga_accelerator_vec_tb.sv',
    ].map(f => path.join(rtlDir, f))

    // CP-054: pass SATURATE=1 compile flag when mode is saturate.
    const iverilogArgs = ['-g2012']
    if (mode === 'saturate') iverilogArgs.push('-P', 'goga_accelerator_vec_tb.SATURATE=1')
    iverilogArgs.push('-o', outBin, ...srcFiles)

    try {
      execFileSync('iverilog', iverilogArgs,
        { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
    } catch (err) {
      return { ...noSim, failureKind: 'compile-error',
        blocker: `RTL accelerator compile failed: ${err instanceof Error ? err.message : String(err)}`,
        vectorHashes }
    }

    let sim: string
    let exitStatus = 0
    try {
      sim = execFileSync('vvp', [outBin, `+vectors=${vecPath}`],
        { encoding: 'utf8', timeout: 300_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
    } catch (err: any) {
      exitStatus = err?.status ?? 1
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `RTL accelerator simulation runtime error: ${err instanceof Error ? err.message : String(err)}`,
        output: err?.stdout ?? '', vectorHashes, exitStatus,
        cyclesCompleted: 0, rowComparisons: 0 }
    }

    // Require exact PASS line: "PASS: N tests, M cycles"
    const passMatch = sim.match(/PASS[^\n]*?(\d+)\s+tests[^\n]*?(\d+)\s+cycles/i)
    const hasFail = /\b(FAIL|MISMATCH|ERROR)\b/i.test(sim)
    if (!passMatch || hasFail) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: 'RTL accelerator testbench did not report a valid PASS summary',
        output: sim.trim(), vectorHashes, exitStatus: 0,
        cyclesCompleted: 0, rowComparisons: 0 }
    }
    const reportedTests = Number(passMatch[1])
    const reportedCycles = Number(passMatch[2])
    if (reportedTests !== cases.length) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `RTL accelerator testbench reported ${reportedTests} tests but expected ${cases.length}`,
        output: sim.trim(), vectorHashes, exitStatus: 0,
        cyclesCompleted: reportedCycles, rowComparisons: 0 }
    }
    // CP-051: validate reported cycle count against expected sum.
    // total_cycles = sum of Scenario A cycle_cnt per test.
    // Scenario A cycle_cnt = rows (weight loads) + 1 (activation) + 1 (ready wait)
    //   + cols (RUNNING) + 1 (done entry) + 1 (output_valid wait) = rows+cols+4.
    const rows = cases[0]?.W.length ?? 0
    const cols = cases[0]?.x.length ?? 0
    const expectedCycles = cases.reduce((s, c) => s + c.W.length + c.x.length + 4, 0)
    if (reportedCycles !== expectedCycles) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `RTL accelerator testbench reported ${reportedCycles} cycles but expected ${expectedCycles} (sum of rows+cols+4 per test)`,
        output: sim.trim(), vectorHashes, exitStatus: 0,
        cyclesCompleted: reportedCycles, rowComparisons: 0 }
    }
    return {
      ran: true, passed: true, output: sim.trim(), blocker: null, failureKind: null,
      casesAttempted, cyclesCompleted: reportedCycles,
      rowComparisons: cases.length * rows,
      vectorHashes, exitStatus: 0,
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

/** CP-040 P1: run the array SW-vs-RTL comparison using the vector-driven testbench.
 *  Runs ALL provided cases (not just the first). NEVER fabricates a pass. */
export function runRtlArrayComparison(
  cases: ArrayTestCase[],
  mode: 'wrap' | 'saturate' = 'wrap',
  rtlDir: string = path.join(__dirname, 'rtl'),
): ArrayRtlSimResult {
  const casesAttempted = cases.length
  const noSim: ArrayRtlSimResult = {
    ran: false, passed: false, output: '', blocker: '', failureKind: 'toolchain-missing',
    casesAttempted, cyclesCompleted: 0, rowComparisons: 0, vectorHashes: {}, exitStatus: null,
  }
  const tc = probeRtlToolchain()
  if (!tc.simulatorAvailable) return { ...noSim, blocker: tc.blockerMessage }
  const rtlEnv = buildRtlEnv()

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-mac-arr-'))
  try {
    let totalCycles = 0, totalRowComparisons = 0
    const vectorHashes: Record<string, string> = {}
    let allOutput = ''

    for (const c of cases) {
      const vecText = emitArrayVectorFile(c.W, c.x, mode)
      const parsed = parseArrayVectorFile(vecText)
      vectorHashes[c.name] = parsed.hash
      const vecPath = path.join(tmp, `vec_${c.name.replace(/[^a-z0-9]/gi, '_')}.txt`)
      fs.writeFileSync(vecPath, vecText)

      const outBin = path.join(tmp, `tb_${c.name.replace(/[^a-z0-9]/gi, '_')}.vvp`)
      try {
        execFileSync('iverilog', ['-g2012', '-o', outBin,
          path.join(rtlDir, 'goga_mac.sv'),
          path.join(rtlDir, 'goga_mac_array.sv'),
          path.join(rtlDir, 'goga_mac_array_vec_tb.sv'),
        ], { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
      } catch (err) {
        return { ...noSim, failureKind: 'compile-error', blocker: `RTL array compile failed: ${err instanceof Error ? err.message : String(err)}`, vectorHashes }
      }

      let sim: string
      let exitStatus = 0
      try {
        sim = execFileSync('vvp', [outBin, `+vectors=${vecPath}`], { encoding: 'utf8', timeout: 300_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
      } catch (err: any) {
        exitStatus = err?.status ?? 1
        const out = err?.stdout ?? ''
        return {
          ...noSim, failureKind: 'runtime-error',
          blocker: `RTL array simulation runtime error on case "${c.name}": ${err instanceof Error ? err.message : String(err)}`,
          output: out, vectorHashes, exitStatus,
          cyclesCompleted: totalCycles, rowComparisons: totalRowComparisons,
        }
      }

      allOutput += sim
      // CP-040 P1: strict summary validation â€” require exact counts in the PASS line.
      // Expected format: "PASS: ... N cycles ... M row-comparisons ..."
      const passMatch = sim.match(/PASS[^\n]*?(\d+)\s+cycles[^\n]*?(\d+)\s+row.comparisons/i)
      if (!passMatch || /\b(FAIL|MISMATCH|ERROR)\b/i.test(sim)) {
        return {
          ...noSim, failureKind: 'runtime-error',
          blocker: `RTL array testbench did not report a valid PASS summary for case "${c.name}"`,
          output: allOutput.trim(), vectorHashes, exitStatus: 0,
          cyclesCompleted: totalCycles, rowComparisons: totalRowComparisons,
        }
      }
      const reportedCycles = Number(passMatch[1])
      const reportedRows = Number(passMatch[2])
      if (reportedCycles !== parsed.cycles || reportedRows !== parsed.cycles * parsed.rows) {
        return {
          ...noSim, failureKind: 'runtime-error',
          blocker: `RTL array testbench reported ${reportedCycles} cycles and ${reportedRows} row-comparisons but expected ${parsed.cycles} and ${parsed.cycles * parsed.rows} for case "${c.name}"`,
          output: allOutput.trim(), vectorHashes, exitStatus: 0,
          cyclesCompleted: totalCycles, rowComparisons: totalRowComparisons,
        }
      }
      totalCycles += reportedCycles
      totalRowComparisons += reportedRows
    }

    return {
      ran: true, passed: true, output: allOutput.trim(), blocker: null, failureKind: null,
      casesAttempted, cyclesCompleted: totalCycles, rowComparisons: totalRowComparisons,
      vectorHashes, exitStatus: 0,
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// â”€â”€ Array case configuration (stored for independent reproduction) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export interface ArrayCaseConfig {
  rows: number
  cols: number
  randomCount: number
  seed: number
}

const DEFAULT_ARRAY_CASE_CONFIG: ArrayCaseConfig = { rows: 4, cols: 4, randomCount: 4, seed: 0xDEADBEEF }

// â”€â”€ Throughput evidence â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// CP-046: formalizes the cycle formula rows + 1 + cols + 1 and verifies completionCycle
// from the accelerator model matches it for every standard case.
// Formula breakdown:
//   rows   â€” one loading cycle per weight row
//   1      â€” one cycle to load the activation vector
//   cols   â€” one compute cycle per column (RUNNING state)
//   1      â€” one cycle for the DONE transition
// This is a SOFTWARE MODEL cycle count only. No hardware latency is claimed.

export interface ThroughputCaseResult {
  name: string
  rows: number
  cols: number
  /** Formula: rows + 1 + cols + 1 */
  expectedCycles: number
  /** completionCycle from the accelerator model. */
  actualCycles: number
  match: boolean
}

export interface ThroughputReport {
  id: string
  at: string
  modelVersion: string
  cases: ThroughputCaseResult[]
  allMatch: boolean
  note: string
  fingerprint: string
}

const THROUGHPUT_MODEL_VERSION = '0.1.0'
const THROUGHPUT_NOTE = 'Software model cycle counts only â€” no hardware latency, throughput, power efficiency or silicon area is claimed or implied.'

function newThroughputId(): string {
  try { return `macthr-${crypto.randomUUID()}` } catch { return `macthr-${Date.now()}` }
}

export function buildThroughputReport(
  cases: Array<{ name: string; W: number[][]; x: number[] }>,
  opts: { id?: string; at?: string } = {},
): ThroughputReport {
  if (cases.length === 0) throw new Error('buildThroughputReport requires at least one test case')
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at)))
    throw new Error(`invalid timestamp "${opts.at}"`)
  const results: ThroughputCaseResult[] = cases.map(c => {
    const rows = c.W.length
    const cols = c.x.length
    const expectedCycles = rows + cols
    let ctrl = createController(rows, cols, 'wrap')
    for (let i = 0; i < rows; i++) ctrl = controllerLoad(ctrl, i, c.W[i])
    ctrl = controllerLoadActivations(ctrl, c.x)
    ctrl = controllerStart(ctrl)
    for (let j = 0; j < cols; j++) ctrl = controllerStep(ctrl)
    const actualCycles: number = ctrl.completionCycle ?? -1
    return { name: c.name, rows, cols, expectedCycles, actualCycles, match: actualCycles === expectedCycles }
  })
  const report: ThroughputReport = {
    id: opts.id?.trim() || newThroughputId(),
    at: (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString(),
    modelVersion: THROUGHPUT_MODEL_VERSION,
    cases: results,
    allMatch: results.every(r => r.match),
    note: THROUGHPUT_NOTE,
    fingerprint: '',
  }
  report.fingerprint = computeThroughputFingerprint(report, cases)
  return report
}

export function computeThroughputFingerprint(
  report: ThroughputReport,
  cases: Array<{ name: string; W: number[][]; x: number[] }>,
): string {
  return exactHash({
    modelVersion: report.modelVersion,
    inputs: cases.map(c => ({ name: c.name, rows: c.W.length, cols: c.x.length })),
    cases: report.cases.map(c => ({
      name: c.name, rows: c.rows, cols: c.cols,
      expectedCycles: c.expectedCycles, actualCycles: c.actualCycles, match: c.match,
    })),
    allMatch: report.allMatch,
  })
}

export function reproduceThroughputReport(
  report: ThroughputReport,
  cases: Array<{ name: string; W: number[][]; x: number[] }>,
): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []
  if (computeThroughputFingerprint(report, cases) !== report.fingerprint)
    reasons.push('throughput report does not match its own fingerprint â€” it was altered after recording')
  const fresh = buildThroughputReport(cases, { at: report.at })
  if (fresh.fingerprint !== report.fingerprint) {
    reasons.push('re-running throughput verification produced a different fingerprint â€” it does not reproduce')
  } else {
    for (let ci = 0; ci < fresh.cases.length; ci++) {
      const fc = fresh.cases[ci], ec = report.cases[ci]
      if (!ec) { reasons.push(`throughput case ${ci} missing`); break }
      if (fc.actualCycles !== ec.actualCycles)
        reasons.push(`throughput case "${ec.name}" actualCycles does not reproduce â€” altered after recording`)
      if (fc.expectedCycles !== ec.expectedCycles)
        reasons.push(`throughput case "${ec.name}" expectedCycles does not reproduce â€” altered after recording`)
      if (fc.match !== ec.match)
        reasons.push(`throughput case "${ec.name}" match does not reproduce â€” altered after recording`)
      if (reasons.length > 0) break
    }
    if (fresh.allMatch !== report.allMatch)
      reasons.push('throughput allMatch does not reproduce â€” altered after recording')
  }
  return { reproducible: reasons.length === 0, reasons }
}


export interface HardwareEvidence {
  id: string
  at: string
  harnessVersion: string
  cycleCount: number
  vectorOptions: Required<ComparisonVectorOptions>
  softwareEquivalent: boolean
  firstSoftwareMismatch: number | null
  toolchain: RtlToolchainReport
  rtlSourceHashes: Record<string, string>
  rtlRan: boolean
  rtlVerified: boolean
  rtlBlocker: string | null
  prerequisites: ToolPrerequisite[]
  synthesis: SynthesisPlan
  arrayEvidence: MacArrayReport
  /** CP-040 P2: stored configuration so reproduction can regenerate the same cases. */
  arrayCaseConfig: ArrayCaseConfig
  arrayRtlEvidence: ArrayRtlSimResult
  /** CP-041: buffer model evidence. */
  bufferEvidence: BufferReport
  /** CP-042: controller execution evidence. */
  controllerEvidence: ControllerReport
  /** CP-043: output-valid signaling evidence. */
  outputEvidence: OutputReport
  /** CP-043: integrated accelerator evidence. */
  acceleratorEvidence: AcceleratorReport
  /** CP-044: accelerator RTL simulation result. */
  acceleratorRtlEvidence: ArrayRtlSimResult
  /** CP-054: overflow mode used for accelerator evidence and RTL simulation. */
  acceleratorMode: 'wrap' | 'saturate'
  /** CP-046: throughput cycle-formula evidence. */
  throughputEvidence: ThroughputReport
  /** CP-055: back-to-back MVM pipeline throughput evidence. */
  pipelineEvidence: PipelineEvidence
  /** CP-056: tiled MVM evidence (8×8 matrix split into 4×4 tiles). */
  tiledMvmEvidence: TiledMvmEvidence
  /** CP-057: column-tiled MVM evidence (4×8 matrix split into 4×4 column tiles). */
  columnTiledMvmEvidence: ColumnTiledMvmEvidence
  /** CP-058: row×column tiled MVM evidence (8×8 matrix split into 4×4 2D tiles). */
  rowColTiledMvmEvidence: RowColTiledMvmEvidence
  /** CP-059: persistent column-tiled MVM evidence (4×8 matrix, 4×4 tiles, persistent acc). */
  persistentColTiledMvmEvidence: PersistentColTiledMvmEvidence
  /** CP-060: row×column persistent tiled MVM evidence (8×8 matrix, 4×4 tiles, persistent acc per band). */
  rowColPersistentMvmEvidence: RowColPersistentMvmEvidence
  /** CP-061: RTL acc_retain testbench result (Scenario I). */
  accRetainRtlEvidence: AccRetainRtlResult
  /** CP-062: RTL acc_retain testbench result (Scenario II — reset isolation). */
  accRetainScenIIEvidence: AccRetainScenIIResult
  /** CP-064: combined 2D tiled RTL accelerator evidence with tile-dispatch execution trace. */
  combined2dTiledMvmEvidence: Combined2dTiledMvmEvidence
  /** CP-065: RTL tile-dispatch controller simulation result. */
  tileDispatchRtlEvidence: TileDispatchRtlResult
  /** CP-066: Yosys synthesis evidence for goga_tile_dispatch. */
  tileDispatchSynthEvidence: TileDispatchSynthResult
  /** CP-067: Yosys synthesis evidence for goga_accelerator SATURATE=0. */
  acceleratorSynthEvidence: AcceleratorSynthResult
  /** CP-067: Yosys synthesis evidence for goga_accelerator SATURATE=1. */
  acceleratorSynthSatEvidence: AcceleratorSynthResult
  /** CP-068: RTL tile-dispatch v2 testbench result (7 scenarios, CP-068 fix verification). */
  tileDispatchV2RtlEvidence: TileDispatchV2RtlResult
  /** CP-070: double-buffer RTL simulation result (8 scenarios). */
  doubleBufRtlEvidence: DoubleBufRtlResult
  /** CP-070: double-buffer Yosys synthesis evidence. */
  doubleBufSynthEvidence: DoubleBufSynthResult
  /** CP-071: TypeScript double-buffer software model evidence. */
  doubleBufSwEvidence: DoubleBufferMvmEvidence
  /** CP-072: double-buffer vector-driven SW-vs-RTL comparison result. */
  doubleBufVecRtlEvidence: DoubleBufVecRtlResult
  /** CP-073: extended double-buffer vec RTL result with overlap, dep hashes, config hash. */
  doubleBufVecRtlV2Evidence: DoubleBufVecRtlResultV2
  /** CP-076: multi-dimension RTL run results (4×4, 2×3, 3×2 in wrap+saturate). */
  multiDimRtlEvidence: MultiDimRtlResult
  /** CP-077: clock-stepped double-buffer SW model evidence. */
  csDbEvidence: CsDbEvidence
  /** CP-078: CsDb vector-driven SW-vs-RTL comparison result. */
  csDbVecRtlEvidence: CsDbVecRtlResult
  /** CP-079: CsDb multi-dimension RTL run results. */
  csDbMultiDimRtlEvidence: CsDbMultiDimRtlResult
  /** CP-080: CsDb Yosys synthesis evidence (goga_double_buffer_accelerator). */
  csDbSynthEvidence: DoubleBufSynthResult
  /** CP-081: CsDb gate-level simulation evidence. */
  csDbGlEvidence: CsDbGlResult
  /** CP-082: CsDb gate-level multi-dimension RTL run results. */
  csDbGlMultiDimEvidence: CsDbGlMultiDimResult
  /** CP-083: CsDb gate-level synthesis cell-count evidence (per-config). */
  csDbGlSynthEvidence: CsDbGlSynthResult
  fingerprint: string
}

// ── CP-078: CsDb vector file format and RTL comparison ──────────────────────
//
// Reuses the double-buffer vector file format (same RTL testbench double_buffer_vec_tb.sv).
// The CsDb model produces the same numerical outputs as the double-buffer model;
// the vector file binds W, x, expAcc, expOvf for each run.

export interface CsDbVecRtlResult {
  ran: boolean
  passed: boolean
  output: string
  blocker: string | null
  failureKind: RtlSimFailureKind
  runsAttempted: number
  rowComparisons: number
  vectorHash: string
  tbSourceHash: string
  /** Measured overlap cycles from free_cyc counter in the testbench. */
  overlapCycles: number
  /** SHA-256 of {rows, cols, mode} config used for this run. */
  configHash: string
  /** Testbench configuration: rows, cols, saturate. */
  tbConfig: { rows: number; cols: number; saturate: 0 | 1 }
}

/** CP-078: emit a CsDb vector file from a sequence of CsDb runs.
 *  Uses the same format as emitDoubleBufferVectorFile (reuses double_buffer_vec_tb.sv).
 *  Validates INT8 inputs strictly. */
export function emitCsDbVectorFile(
  runs: Array<{ name: string; W: number[][]; x: number[] }>,
  mode: 'wrap' | 'saturate' = 'wrap',
): string {
  return emitDoubleBufferVectorFile(runs, mode)
}

/** CP-078: parse a CsDb vector file (same format as double-buffer vector file). */
export function parseCsDbVectorFile(text: string): ParsedDoubleBufferVectorFile {
  return parseDoubleBufferVectorFile(text)
}

/** CP-078: run the CsDb SW-vs-RTL vector comparison.
 *  Reuses double_buffer_vec_tb.sv — the CsDb model produces the same numerical outputs.
 *  NEVER fabricates a pass. */
export function runRtlCsDbVectorComparison(
  runs: Array<{ name: string; W: number[][]; x: number[] }>,
  mode: 'wrap' | 'saturate' = 'wrap',
  rtlDir: string = path.join(__dirname, 'rtl'),
): CsDbVecRtlResult {
  const rows = runs[0]?.W.length ?? 4
  const cols = runs[0]?.x.length ?? 4
  const saturate: 0 | 1 = mode === 'saturate' ? 1 : 0
  const tbConfig = { rows, cols, saturate }
  const configHash = crypto.createHash('sha256').update(JSON.stringify({ rows, cols, mode })).digest('hex')

  let vectorHash = ''
  try {
    const vecText = emitCsDbVectorFile(runs, mode)
    vectorHash = crypto.createHash('sha256').update(vecText).digest('hex')
  } catch { vectorHash = '(error)' }
  const tbPath = path.join(rtlDir, 'double_buffer_vec_tb.sv')
  let tbSourceHash = '(not found)'
  try { tbSourceHash = crypto.createHash('sha256').update(fs.readFileSync(tbPath, 'utf8')).digest('hex') } catch { /* best effort */ }

  const noSim: CsDbVecRtlResult = {
    ran: false, passed: false, output: '', blocker: '', failureKind: 'toolchain-missing',
    runsAttempted: runs.length, rowComparisons: 0, vectorHash, tbSourceHash,
    overlapCycles: 0, configHash, tbConfig,
  }
  const tc = probeRtlToolchain()
  if (!tc.simulatorAvailable) return { ...noSim, blocker: tc.blockerMessage }
  const rtlEnv = buildRtlEnv()
  const depFileNames = [
    'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
    'goga_activation_buffer.sv', 'goga_mac_controller.sv',
    'goga_mac_output.sv', 'goga_accelerator.sv',
    'goga_double_buffer_accelerator.sv', 'double_buffer_vec_tb.sv',
  ]
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-csdb-vec-'))
  try {
    const vecText = emitCsDbVectorFile(runs, mode)
    const vecPath = path.join(tmp, 'csdb_vectors.txt')
    fs.writeFileSync(vecPath, vecText)
    const outBin = path.join(tmp, 'csdb_vec_tb.vvp')
    const srcFiles = depFileNames.map(f => path.join(rtlDir, f))
    const ivArgs = ['-g2012',
      '-P', `double_buffer_vec_tb.ROWS=${rows}`,
      '-P', `double_buffer_vec_tb.COLS=${cols}`,
      '-P', `double_buffer_vec_tb.SATURATE=${saturate}`,
      '-o', outBin, ...srcFiles]
    try {
      execFileSync('iverilog', ivArgs,
        { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
    } catch (err) {
      return { ...noSim, failureKind: 'compile-error',
        blocker: `RTL CsDb vec compile failed: ${err instanceof Error ? err.message : String(err)}`,
        vectorHash, tbSourceHash }
    }
    let sim: string
    try {
      sim = execFileSync('vvp', [outBin, `+vectors=${vecPath}`],
        { encoding: 'utf8', timeout: 300_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
    } catch (err: any) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `RTL CsDb vec simulation error: ${err instanceof Error ? err.message : String(err)}`,
        output: err?.stdout ?? '', vectorHash, tbSourceHash }
    }
    const hasFail = /\b(FAIL|MISMATCH|ERROR)\b/i.test(sim)
    const hasComplete = /DOUBLE_BUFFER_VEC: complete/i.test(sim)
    const passMatch = sim.match(/PASS:\s*DOUBLE_BUFFER_VEC\s+(\d+)\s+runs,\s*(\d+)\s+row-comparisons/i)
    if (!passMatch || hasFail || !hasComplete) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: 'RTL CsDb vec testbench did not report a valid PASS summary',
        output: sim.trim(), vectorHash, tbSourceHash }
    }
    const reportedRuns = Number(passMatch[1])
    const reportedRows = Number(passMatch[2])
    if (reportedRuns !== runs.length) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `RTL CsDb vec testbench reported ${reportedRuns} runs but expected ${runs.length}`,
        output: sim.trim(), vectorHash, tbSourceHash }
    }
    const expectedRowComparisons = runs.length * rows
    if (reportedRows !== expectedRowComparisons) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `RTL CsDb vec testbench reported ${reportedRows} row-comparisons but expected ${expectedRowComparisons}`,
        output: sim.trim(), vectorHash, tbSourceHash }
    }
    const overlapMatch = sim.match(/OVERLAP_CYCLES:\s*(\d+)/i)
    const overlapCycles = overlapMatch ? Number(overlapMatch[1]) : 0
    return {
      ran: true, passed: true, output: sim.trim(), blocker: null, failureKind: null,
      runsAttempted: runs.length, rowComparisons: reportedRows, vectorHash, tbSourceHash,
      overlapCycles, configHash, tbConfig,
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// ── CP-081: CsDb gate-level simulation ─────────────────────────────────────

export interface CsDbGlResult {
  ran: boolean
  passed: boolean
  output: string
  blocker: string | null
  failureKind: RtlSimFailureKind
  runsAttempted: number
  rowComparisons: number
  vectorHash: string
  glNetlistHash: string
  synthScriptHash: string
  overlapCycles: number
}

/**
 * CP-081: synthesize goga_double_buffer_accelerator to a gate-level Verilog netlist
 * using synth_goga_double_buffer_gl.ys, then compile and run double_buffer_vec_tb.sv
 * against the netlist to verify numerical equivalence.
 * NEVER fabricates a pass.
 */
export function runRtlCsDbGlComparison(
  runs: Array<{ name: string; W: number[][]; x: number[] }>,
  mode: 'wrap' | 'saturate' = 'wrap',
  rtlDir: string = path.join(__dirname, 'rtl'),
): CsDbGlResult {
  const rows = runs[0]?.W.length ?? 4
  const cols = runs[0]?.x.length ?? 4
  const saturate: 0 | 1 = mode === 'saturate' ? 1 : 0
  const synthScriptPath = path.join(rtlDir, 'synth_goga_double_buffer_gl.ys')
  const synthScriptHash = fileHash(synthScriptPath)

  let vectorHash = ''
  try {
    const vecText = emitCsDbVectorFile(runs, mode)
    vectorHash = crypto.createHash('sha256').update(vecText).digest('hex')
  } catch { vectorHash = '(error)' }

  const noSim: CsDbGlResult = {
    ran: false, passed: false, output: '', blocker: '', failureKind: 'toolchain-missing',
    runsAttempted: runs.length, rowComparisons: 0, vectorHash, glNetlistHash: '', synthScriptHash,
    overlapCycles: 0,
  }
  const tc = probeRtlToolchain()
  if (!tc.synthesisAvailable || !tc.simulatorAvailable) {
    return { ...noSim, blocker: tc.blockerMessage }
  }
  const rtlEnv = buildRtlEnv()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-csdb-gl-'))
  try {
    // Copy all RTL sources + synthesis script into tmp
    const srcFiles = [
      'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
      'goga_activation_buffer.sv', 'goga_mac_controller.sv',
      'goga_mac_output.sv', 'goga_accelerator.sv',
      'goga_double_buffer_accelerator.sv', 'synth_goga_double_buffer_gl.ys',
      'double_buffer_gl_tb.sv',
    ]
    for (const f of srcFiles) {
      try { fs.copyFileSync(path.join(rtlDir, f), path.join(tmp, f)) } catch { /* best effort */ }
    }
    // Run Yosys to produce gate-level Verilog
    let yosysOut: string
    try {
      yosysOut = execFileSync('yosys', ['-s', path.join(tmp, 'synth_goga_double_buffer_gl.ys')],
        { encoding: 'utf8', timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv, cwd: tmp })
    } catch (err: any) {
      const errOut = (err?.stdout ?? '') + (err?.stderr ?? '')
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `Yosys GL synthesis failed: ${err instanceof Error ? err.message : String(err)}`,
        output: errOut }
    }
    const glNetlistPath = path.join(tmp, 'goga_double_buffer_gl.v')
    const glNetlistHash = fileHash(glNetlistPath)
    if (glNetlistHash === '(not found)') {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: 'Yosys GL synthesis did not produce goga_double_buffer_gl.v',
        output: yosysOut.trim(), glNetlistHash, synthScriptHash }
    }
    // Copy testbench into tmp
    try { fs.copyFileSync(path.join(rtlDir, 'double_buffer_gl_tb.sv'), path.join(tmp, 'double_buffer_gl_tb.sv')) } catch { /* best effort */ }
    // Emit vector file
    const vecText = emitCsDbVectorFile(runs, mode)
    const vecPath = path.join(tmp, 'csdb_gl_vectors.txt')
    fs.writeFileSync(vecPath, vecText)
    // Compile GL netlist + GL testbench (no -P flags — parameters baked into netlist)
    const outBin = path.join(tmp, 'csdb_gl_tb.vvp')
    const ivArgs = ['-g2012',
      '-o', outBin,
      path.join(tmp, 'goga_double_buffer_gl.v'),
      path.join(tmp, 'double_buffer_gl_tb.sv'),
    ]
    try {
      execFileSync('iverilog', ivArgs,
        { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
    } catch (err) {
      return { ...noSim, failureKind: 'compile-error',
        blocker: `RTL CsDb GL compile failed: ${err instanceof Error ? err.message : String(err)}`,
        glNetlistHash, synthScriptHash }
    }
    let sim: string
    try {
      sim = execFileSync('vvp', [outBin, `+vectors=${vecPath}`],
        { encoding: 'utf8', timeout: 300_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
    } catch (err: any) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `RTL CsDb GL simulation error: ${err instanceof Error ? err.message : String(err)}`,
        output: err?.stdout ?? '', glNetlistHash, synthScriptHash }
    }
    const hasFail = /\b(FAIL|MISMATCH|ERROR)\b/i.test(sim)
    const hasComplete = /DOUBLE_BUFFER_VEC: complete/i.test(sim)
    const passMatch = sim.match(/PASS:\s*DOUBLE_BUFFER_VEC\s+(\d+)\s+runs,\s*(\d+)\s+row-comparisons/i)
    if (!passMatch || hasFail || !hasComplete) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: 'RTL CsDb GL testbench did not report a valid PASS summary',
        output: sim.trim(), glNetlistHash, synthScriptHash }
    }
    const reportedRuns = Number(passMatch[1])
    const reportedRows = Number(passMatch[2])
    if (reportedRuns !== runs.length) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `RTL CsDb GL testbench reported ${reportedRuns} runs but expected ${runs.length}`,
        output: sim.trim(), glNetlistHash, synthScriptHash }
    }
    const expectedRowComparisons = runs.length * rows
    if (reportedRows !== expectedRowComparisons) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `RTL CsDb GL testbench reported ${reportedRows} row-comparisons but expected ${expectedRowComparisons}`,
        output: sim.trim(), glNetlistHash, synthScriptHash }
    }
    const overlapMatch = sim.match(/OVERLAP_CYCLES:\s*(\d+)/i)
    const overlapCycles = overlapMatch ? Number(overlapMatch[1]) : 0
    return {
      ran: true, passed: true, output: sim.trim(), blocker: null, failureKind: null,
      runsAttempted: runs.length, rowComparisons: reportedRows, vectorHash, glNetlistHash,
      synthScriptHash, overlapCycles,
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// ── CP-082: CsDb gate-level multi-dimension RTL ────────────────────────────

export interface CsDbGlMultiDimRunResult {
  rows: number
  cols: number
  mode: 'wrap' | 'saturate'
  ran: boolean
  passed: boolean
  overlapCycles: number
  rowComparisons: number
  glNetlistHash: string
  blocker: string | null
  failureKind: RtlSimFailureKind
}

export interface CsDbGlMultiDimResult {
  runs: CsDbGlMultiDimRunResult[]
  allPassed: boolean
  anyRan: boolean
  rejectedDims: Array<{ rows: number; cols: number; reason: string }>
}

/** Generate a GL testbench source for a specific ROWS/COLS (hardcoded localparam). */
function generateGlTbSource(rows: number, cols: number): string {
  const accW = rows * 32
  const ovfW = rows
  const validW = rows
  const ackW = rows
  const ackAll = `${rows}'h${'F'.repeat(Math.ceil(rows / 4))}`
  const rowBits = Math.ceil(Math.log2(Math.max(rows, 2)))
  return `\`timescale 1ns/1ps
module double_buffer_gl_tb;
  localparam int ROWS = ${rows};
  localparam int COLS = ${cols};
  localparam int MAX_ROWS = 8;
  localparam int MAX_COLS = 8;
  logic clk, rst_n;
  logic wt_wr_en;
  logic [${rowBits - 1}:0] wt_wr_row;
  logic signed [${cols * 8 - 1}:0] wt_wr_data;
  logic act_wr_en;
  logic signed [${cols * 8 - 1}:0] act_wr_data;
  logic start, load_ready, active_busy, active_done, acc_retain;
  logic signed [${accW - 1}:0] acc;
  logic [${ovfW - 1}:0] ovf;
  logic [${validW - 1}:0] output_valid;
  logic [${ackW - 1}:0] ack;
  logic active_bank, switch_ok;
  logic [31:0] free_cyc;
  goga_double_buffer_accelerator dut (
    .clk(clk), .rst_n(rst_n),
    .wt_wr_en(wt_wr_en), .wt_wr_row(wt_wr_row), .wt_wr_data(wt_wr_data),
    .act_wr_en(act_wr_en), .act_wr_data(act_wr_data),
    .start(start), .load_ready(load_ready), .active_busy(active_busy),
    .active_done(active_done), .acc_retain(acc_retain),
    .acc(acc), .ovf(ovf), .output_valid(output_valid), .ack(ack),
    .active_bank(active_bank), .switch_ok(switch_ok), .free_cyc(free_cyc)
  );
  initial clk = 0;
  always #5 clk = ~clk;
  integer n_runs;
  byte    W_store [256][MAX_ROWS][MAX_COLS];
  byte    x_store [256][MAX_COLS];
  integer exp_acc [256][MAX_ROWS];
  integer exp_ovf [256][MAX_ROWS];
  integer fail_count, row_comparisons, runs_passed;
  integer captured_acc [256][MAX_ROWS];
  integer captured_ovf [256][MAX_ROWS];
  integer load_started [256];
  integer capture_done [256];
  integer overlap_count;
  initial overlap_count = 0;
  always @(posedge clk) begin
    if (rst_n && (wt_wr_en || act_wr_en) && active_busy)
      overlap_count = overlap_count + 1;
  end
  task automatic load_weights_task(input integer run_idx);
    for (int r = 0; r < ROWS; r++) begin
      @(posedge clk); #1;
      wt_wr_en  = 1'b1;
      wt_wr_row = ${rowBits}'(r);
      wt_wr_data = 0;
      for (int c = 0; c < COLS; c++)
        wt_wr_data[c*8 +: 8] = W_store[run_idx][r][c];
    end
    @(posedge clk); #1;
    wt_wr_en = 1'b0;
  endtask
  task automatic load_act_task(input integer run_idx);
    @(posedge clk); #1;
    act_wr_en = 1'b1;
    act_wr_data = 0;
    for (int c = 0; c < COLS; c++)
      act_wr_data[c*8 +: 8] = x_store[run_idx][c];
    @(posedge clk); #1;
    act_wr_en = 1'b0;
  endtask
  task automatic capture_and_ack(input integer run_idx);
    while (!output_valid[0]) @(posedge clk);
    for (int r = 0; r < ROWS; r++) begin
      captured_acc[run_idx][r] = acc[r*32 +: 32];
      captured_ovf[run_idx][r] = ovf[r];
    end
    @(posedge clk); #1;
    ack = ${rows}'h${'F'.repeat(Math.ceil(rows / 4))};
    @(posedge clk); #1;
    ack = ${rows}'h0;
    while (!switch_ok) @(posedge clk);
  endtask
  string vec_path;
  integer fd, scan_ret;
  integer hdr_rows, hdr_cols, hdr_runs;
  integer tmp_w, tmp_x, tmp_acc, tmp_ovf;
  initial begin
    fail_count = 0; row_comparisons = 0; runs_passed = 0;
    for (int i = 0; i < 256; i++) begin load_started[i] = 0; capture_done[i] = 0; end
    rst_n = 0; wt_wr_en = 0; act_wr_en = 0;
    start = 0; acc_retain = 0; ack = 0;
    wt_wr_row = 0; wt_wr_data = 0; act_wr_data = 0;
    if (!$value$plusargs("vectors=%s", vec_path)) begin
      $display("FAIL: DOUBLE_BUFFER_VEC no +vectors= argument"); $finish;
    end
    fd = $fopen(vec_path, "r");
    if (fd == 0) begin
      $display("FAIL: DOUBLE_BUFFER_VEC cannot open vector file %s", vec_path); $finish;
    end
    scan_ret = $fscanf(fd, "%d %d %d\\n", hdr_rows, hdr_cols, hdr_runs);
    if (scan_ret != 3 || hdr_rows != ROWS || hdr_cols != COLS) begin
      $display("FAIL: DOUBLE_BUFFER_VEC bad header"); $fclose(fd); $finish;
    end
    n_runs = hdr_runs;
    for (int ri2 = 0; ri2 < n_runs; ri2++) begin
      for (int r = 0; r < ROWS; r++)
        for (int c = 0; c < COLS; c++) begin
          scan_ret = $fscanf(fd, "%d", tmp_w);
          W_store[ri2][r][c] = byte'(tmp_w);
        end
      for (int c = 0; c < COLS; c++) begin
        scan_ret = $fscanf(fd, "%d", tmp_x);
        x_store[ri2][c] = byte'(tmp_x);
      end
      for (int r = 0; r < ROWS; r++) begin
        scan_ret = $fscanf(fd, "%d", tmp_acc);
        exp_acc[ri2][r] = tmp_acc;
      end
      for (int r = 0; r < ROWS; r++) begin
        scan_ret = $fscanf(fd, "%d", tmp_ovf);
        exp_ovf[ri2][r] = tmp_ovf;
      end
    end
    $fclose(fd);
    repeat(4) @(posedge clk); #1; rst_n = 1;
    repeat(2) @(posedge clk);
    fork
      begin
        for (int la = 0; la < n_runs; la++) begin
          if (la > 0) begin while (load_started[la-1] == 0) @(posedge clk); end
          load_weights_task(la);
          load_act_task(la);
          if (la > 0) begin while (capture_done[la-1] == 0) @(posedge clk); end
          while (!load_ready) @(posedge clk);
          @(posedge clk); #1;
          start = 1'b1; load_started[la] = 1;
          @(posedge clk); #1;
          start = 1'b0;
        end
      end
      begin
        for (int ca = 0; ca < n_runs; ca++) begin
          while (load_started[ca] == 0) @(posedge clk);
          capture_and_ack(ca);
          capture_done[ca] = 1;
        end
      end
    join
    for (int ri3 = 0; ri3 < n_runs; ri3++) begin
      integer run_ok;
      run_ok = 1;
      for (int r = 0; r < ROWS; r++) begin
        row_comparisons++;
        if (captured_acc[ri3][r] !== exp_acc[ri3][r]) begin
          $display("FAIL: DOUBLE_BUFFER_VEC run %0d row %0d acc=%0d exp=%0d",
            ri3, r, captured_acc[ri3][r], exp_acc[ri3][r]);
          run_ok = 0; fail_count++;
        end
        if (captured_ovf[ri3][r] !== exp_ovf[ri3][r]) begin
          $display("FAIL: DOUBLE_BUFFER_VEC run %0d row %0d ovf=%0d exp=%0d",
            ri3, r, captured_ovf[ri3][r], exp_ovf[ri3][r]);
          run_ok = 0; fail_count++;
        end
      end
      if (run_ok) runs_passed++;
    end
    #10;
    if (fail_count == 0 && runs_passed == n_runs) begin
      $display("OVERLAP_CYCLES: %0d", overlap_count);
      $display("PASS: DOUBLE_BUFFER_VEC %0d runs, %0d row-comparisons", runs_passed, row_comparisons);
    end else begin
      $display("FAIL: DOUBLE_BUFFER_VEC %0d/%0d runs passed, %0d failures", runs_passed, n_runs, fail_count);
    end
    $display("DOUBLE_BUFFER_VEC: complete");
    $finish;
  end
  initial begin #5_000_000; $display("FAIL: DOUBLE_BUFFER_VEC timeout"); $finish; end
endmodule
`
}

/**
 * CP-082: run the CsDb GL simulation for multiple dimension+mode combinations.
 * Each config synthesizes a fresh GL netlist with the correct parameters baked in
 * (using Yosys chparam), then compiles and runs a generated GL testbench.
 * NEVER fabricates a pass.
 */
export function runRtlCsDbGlMultiDim(
  configs: Array<{ rows: number; cols: number; mode: 'wrap' | 'saturate'; runs: Array<{ name: string; W: number[][]; x: number[] }> }>,
  rtlDir: string = path.join(__dirname, 'rtl'),
): CsDbGlMultiDimResult {
  const rejectedDims: CsDbGlMultiDimResult['rejectedDims'] = []
  const results: CsDbGlMultiDimRunResult[] = []

  const tc = probeRtlToolchain()
  const rtlEnv = buildRtlEnv()

  for (const cfg of configs) {
    const { rows, cols, mode } = cfg
    if (!Number.isInteger(rows) || rows < 1 || rows > 8) {
      rejectedDims.push({ rows, cols, reason: `rows=${rows} is not a supported integer in [1,8]` })
      continue
    }
    if (!Number.isInteger(cols) || cols < 1 || cols > 8) {
      rejectedDims.push({ rows, cols, reason: `cols=${cols} is not a supported integer in [1,8]` })
      continue
    }
    const saturate: 0 | 1 = mode === 'saturate' ? 1 : 0
    const noRun: CsDbGlMultiDimRunResult = {
      rows, cols, mode, ran: false, passed: false,
      overlapCycles: 0, rowComparisons: 0, glNetlistHash: '',
      blocker: tc.blockerMessage, failureKind: 'toolchain-missing',
    }
    if (!tc.synthesisAvailable || !tc.simulatorAvailable) { results.push(noRun); continue }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `goga-csdb-gl-${rows}x${cols}-`))
    try {
      // Copy all RTL sources
      const srcFiles = [
        'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
        'goga_activation_buffer.sv', 'goga_mac_controller.sv',
        'goga_mac_output.sv', 'goga_accelerator.sv', 'goga_double_buffer_accelerator.sv',
      ]
      for (const f of srcFiles) {
        try { fs.copyFileSync(path.join(rtlDir, f), path.join(tmp, f)) } catch { /* best effort */ }
      }
      // Generate per-config Yosys synthesis script with chparam
      const synthScript = [
        `read_verilog -sv goga_mac.sv`,
        `read_verilog -sv goga_mac_array.sv`,
        `read_verilog -sv goga_weight_buffer.sv`,
        `read_verilog -sv goga_activation_buffer.sv`,
        `read_verilog -sv goga_mac_controller.sv`,
        `read_verilog -sv goga_mac_output.sv`,
        `read_verilog -sv goga_accelerator.sv`,
        `read_verilog -sv goga_double_buffer_accelerator.sv`,
        `chparam -set ROWS ${rows} -set COLS ${cols} -set SATURATE ${saturate} goga_double_buffer_accelerator`,
        `hierarchy -top goga_double_buffer_accelerator`,
        `proc`,
        `opt`,
        `fsm`,
        `opt`,
        `memory`,
        `opt`,
        `techmap`,
        `opt`,
        `stat`,
        `write_verilog -noattr goga_double_buffer_gl.v`,
      ].join('\n') + '\n'
      const synthScriptPath = path.join(tmp, 'synth_gl.ys')
      fs.writeFileSync(synthScriptPath, synthScript)

      // Run Yosys
      let yosysOut: string
      try {
        yosysOut = execFileSync('yosys', ['-s', synthScriptPath],
          { encoding: 'utf8', timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv, cwd: tmp })
      } catch (err: any) {
        const errOut = (err?.stdout ?? '') + (err?.stderr ?? '')
        results.push({ ...noRun, failureKind: 'runtime-error',
          blocker: `Yosys GL synthesis failed ${rows}x${cols}: ${err instanceof Error ? err.message : String(err)}`,
          output: errOut } as any)
        continue
      }
      const glNetlistPath = path.join(tmp, 'goga_double_buffer_gl.v')
      const glNetlistHash = fileHash(glNetlistPath)
      if (glNetlistHash === '(not found)') {
        results.push({ ...noRun, failureKind: 'runtime-error',
          blocker: `Yosys GL synthesis did not produce netlist for ${rows}x${cols}` })
        continue
      }

      // Generate per-config GL testbench
      const tbSource = generateGlTbSource(rows, cols)
      const tbPath = path.join(tmp, 'double_buffer_gl_tb.sv')
      fs.writeFileSync(tbPath, tbSource)

      // Emit vector file
      let vecText: string
      try { vecText = emitCsDbVectorFile(cfg.runs, mode) }
      catch (err) {
        results.push({ ...noRun, failureKind: 'runtime-error',
          blocker: `vector emit failed ${rows}x${cols}: ${err instanceof Error ? err.message : String(err)}`,
          glNetlistHash })
        continue
      }
      const vecPath = path.join(tmp, 'vec.txt')
      fs.writeFileSync(vecPath, vecText)

      // Compile
      const outBin = path.join(tmp, 'tb.vvp')
      try {
        execFileSync('iverilog', ['-g2012', '-o', outBin, glNetlistPath, tbPath],
          { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
      } catch (err) {
        results.push({ ...noRun, failureKind: 'compile-error',
          blocker: `GL compile failed ${rows}x${cols}: ${err instanceof Error ? err.message : String(err)}`,
          glNetlistHash })
        continue
      }

      // Simulate
      let sim: string
      try {
        sim = execFileSync('vvp', [outBin, `+vectors=${vecPath}`],
          { encoding: 'utf8', timeout: 300_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
      } catch (err: any) {
        results.push({ ...noRun, ran: true, failureKind: 'runtime-error',
          blocker: `GL sim error ${rows}x${cols}: ${err instanceof Error ? err.message : String(err)}`,
          glNetlistHash })
        continue
      }

      const hasFail = /\b(FAIL|MISMATCH|ERROR)\b/i.test(sim)
      const hasComplete = /DOUBLE_BUFFER_VEC: complete/i.test(sim)
      const passMatch = sim.match(/PASS:\s*DOUBLE_BUFFER_VEC\s+(\d+)\s+runs,\s*(\d+)\s+row-comparisons/i)
      const overlapMatch = sim.match(/OVERLAP_CYCLES:\s*(\d+)/i)
      const overlapCycles = overlapMatch ? Number(overlapMatch[1]) : 0

      if (!passMatch || hasFail || !hasComplete) {
        results.push({ ...noRun, ran: true, failureKind: 'runtime-error',
          blocker: `GL testbench did not PASS for ${rows}x${cols} ${mode}`,
          overlapCycles, glNetlistHash })
        continue
      }
      const reportedRows = Number(passMatch[2])
      results.push({
        rows, cols, mode, ran: true, passed: true,
        overlapCycles, rowComparisons: reportedRows, glNetlistHash,
        blocker: null, failureKind: null,
      })
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  }

  const ranMD = results.filter(r => r.ran)
  return {
    runs: results,
    allPassed: ranMD.length > 0 && ranMD.every(r => r.passed),
    anyRan: ranMD.length > 0,
    rejectedDims,
  }
}

// ── CP-083/CP-084: CsDb gate-level synthesis cell-count evidence ──────────────────

/** CP-084 P1: strict synthesis acceptance status. */
export type SynthStatus = 'NOT_REQUESTED' | 'BLOCKED' | 'FAILED' | 'VERIFIED'

export interface CsDbGlSynthRunResult {
  rows: number
  cols: number
  mode: 'wrap' | 'saturate'
  ran: boolean
  passed: boolean
  totalCells: number
  glNetlistHash: string
  checkPassed: boolean
  blocker: string | null
  failureKind: RtlSimFailureKind
  /** CP-084 P1: strict status — never vacuously VERIFIED when toolchain absent. */
  synthStatus: SynthStatus
  /** CP-084 P3: SHA-256 of each RTL source file used for this synthesis run. */
  sourceHashes: Record<string, string>
  /** CP-084 P3: full synthesis script content used for this run. */
  synthScript: string
  /** CP-084 P3: synthesis parameters (ROWS, COLS, SATURATE). */
  synthParams: Record<string, number>
  /** CP-084 P3: Yosys version string. */
  yosysVersion: string
  /** CP-084 P3: raw Yosys exit code (0 = success, -1 = not run). */
  exitCode: number
  /** CP-084 P3: full Yosys stdout/stderr log. */
  synthLog: string
  /** CP-086 P5: SHA-256 of the raw gate-level Verilog netlist bytes. */
  rawNetlistHash: string
  /** CP-086 P5: SHA-256 of the netlist with comments/whitespace stripped (structural hash). */
  normalizedStructuralHash: string
  /** CP-086 P1: reasons synthesis was not accepted as VERIFIED (empty when VERIFIED). */
  failureReasons: string[]
}

export interface CsDbGlSynthResult {
  runs: CsDbGlSynthRunResult[]
  /** CP-084 P1: true only when at least one run executed AND every executed run passed. */
  allPassed: boolean
  anyRan: boolean
  rejectedDims: Array<{ rows: number; cols: number; reason: string }>
  /** CP-086 P2/P3: true when all 6 expected configs are present and passed. */
  allConfigsPresent: boolean
  /** CP-086 P3: keys of expected configs missing from the run results. */
  missingConfigs: string[]
}

/** CP-086 P5: strip comments and collapse whitespace for a structural netlist hash. */
function normalizeNetlist(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')  // block comments
    .replace(/\/\/[^\n]*/g, ' ')         // line comments
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * CP-083/CP-084/CP-086: synthesize goga_double_buffer_accelerator for multiple dimension+mode configs.
 * CP-084 P1: rejects duplicate configs and invalid modes; allPassed true only when >=1 ran AND all passed.
 * CP-084 P2: supports full 6-config matrix.
 * CP-084 P3: records source hashes, script content, params, tool versions, exit codes, logs.
 * CP-086 P1: requires check -assert to pass before marking VERIFIED.
 * CP-086 P2/P3: tracks allConfigsPresent and missingConfigs against the immutable manifest.
 * CP-086 P5: records rawNetlistHash, normalizedStructuralHash, failureReasons.
 * Does NOT run simulation — synthesis only. NEVER fabricates a pass.
 */
export function runRtlCsDbGlSynth(
  configs: Array<{ rows: number; cols: number; mode: 'wrap' | 'saturate' }>,
  rtlDir: string = path.join(__dirname, 'rtl'),
): CsDbGlSynthResult {
  const rejectedDims: CsDbGlSynthResult['rejectedDims'] = []
  const results: CsDbGlSynthRunResult[] = []
  const tc = probeRtlToolchain()
  const rtlEnv = buildRtlEnv()
  const seen = new Set<string>()
  const srcFileNames = [
    'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
    'goga_activation_buffer.sv', 'goga_mac_controller.sv',
    'goga_mac_output.sv', 'goga_accelerator.sv', 'goga_double_buffer_accelerator.sv',
  ]

  for (const cfg of configs) {
    const { rows, cols, mode } = cfg
    if (mode !== 'wrap' && mode !== 'saturate') {
      rejectedDims.push({ rows, cols, reason: `mode="${String(mode)}" is not 'wrap' or 'saturate'` })
      continue
    }
    if (!Number.isInteger(rows) || rows < 1 || rows > 8) {
      rejectedDims.push({ rows, cols, reason: `rows=${rows} is not a supported integer in [1,8]` })
      continue
    }
    if (!Number.isInteger(cols) || cols < 1 || cols > 8) {
      rejectedDims.push({ rows, cols, reason: `cols=${cols} is not a supported integer in [1,8]` })
      continue
    }
    const key = `${rows}x${cols}x${mode}`
    if (seen.has(key)) {
      rejectedDims.push({ rows, cols, reason: `duplicate config ${rows}x${cols} ${mode}` })
      continue
    }
    seen.add(key)
    const saturate: 0 | 1 = mode === 'saturate' ? 1 : 0
    const synthParams: Record<string, number> = { ROWS: rows, COLS: cols, SATURATE: saturate }
    const sourceHashes: Record<string, string> = {}
    for (const f of srcFileNames) sourceHashes[f] = fileHash(path.join(rtlDir, f))
    const noRun: CsDbGlSynthRunResult = {
      rows, cols, mode, ran: false, passed: false,
      totalCells: 0, glNetlistHash: '', checkPassed: false,
      blocker: tc.blockerMessage, failureKind: 'toolchain-missing',
      synthStatus: 'BLOCKED', sourceHashes, synthScript: '', synthParams,
      yosysVersion: '', exitCode: -1, synthLog: '',
      rawNetlistHash: '', normalizedStructuralHash: '', failureReasons: ['toolchain not available'],
    }
    if (!tc.synthesisAvailable) { results.push(noRun); continue }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `goga-csdb-glsynth-${rows}x${cols}-`))
    try {
      for (const f of srcFileNames) {
        try { fs.copyFileSync(path.join(rtlDir, f), path.join(tmp, f)) } catch { /* best effort */ }
      }
      // CP-086 P1: include check -assert so VERIFIED requires a clean structural check.
      const synthScript = [
        `read_verilog -sv goga_mac.sv`,
        `read_verilog -sv goga_mac_array.sv`,
        `read_verilog -sv goga_weight_buffer.sv`,
        `read_verilog -sv goga_activation_buffer.sv`,
        `read_verilog -sv goga_mac_controller.sv`,
        `read_verilog -sv goga_mac_output.sv`,
        `read_verilog -sv goga_accelerator.sv`,
        `read_verilog -sv goga_double_buffer_accelerator.sv`,
        `chparam -set ROWS ${rows} -set COLS ${cols} -set SATURATE ${saturate} goga_double_buffer_accelerator`,
        `hierarchy -top goga_double_buffer_accelerator`,
        `proc`, `opt`, `fsm`, `opt`, `memory`, `opt`, `techmap`, `opt`, `stat`,
        `check -assert`,
        `write_verilog -noattr goga_double_buffer_gl.v`,
      ].join('\n') + '\n'
      const synthScriptPath = path.join(tmp, 'synth_gl.ys')
      fs.writeFileSync(synthScriptPath, synthScript)

      let yosysOut: string
      let exitCode = 0
      try {
        yosysOut = execFileSync('yosys', ['-s', synthScriptPath],
          { encoding: 'utf8', timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv, cwd: tmp })
      } catch (err: any) {
        exitCode = err?.status ?? 1
        const errOut = (err?.stdout ?? '') + (err?.stderr ?? '')
        results.push({ ...noRun, failureKind: 'runtime-error', synthStatus: 'FAILED',
          blocker: `Yosys GL synth failed ${rows}x${cols}: ${err instanceof Error ? err.message : String(err)}`,
          synthScript, exitCode, synthLog: errOut, yosysVersion: extractYosysVersion(errOut),
          failureReasons: [`Yosys exited with code ${exitCode}`] })
        continue
      }
      const glNetlistPath = path.join(tmp, 'goga_double_buffer_gl.v')
      const rawNetlistHash = fileHash(glNetlistPath)
      const yosysVersion = extractYosysVersion(yosysOut)
      if (rawNetlistHash === '(not found)') {
        results.push({ ...noRun, failureKind: 'runtime-error', synthStatus: 'FAILED',
          blocker: `Yosys GL synth did not produce netlist for ${rows}x${cols}`,
          synthScript, exitCode, synthLog: yosysOut, yosysVersion,
          failureReasons: ['netlist file not produced'] })
        continue
      }
      // CP-086 P5: compute normalized structural hash
      let normalizedStructuralHash = ''
      try {
        const raw = fs.readFileSync(glNetlistPath, 'utf8')
        normalizedStructuralHash = crypto.createHash('sha256').update(normalizeNetlist(raw)).digest('hex')
      } catch { normalizedStructuralHash = '(error)' }

      const hasFail = /\b(error|assert)\b/i.test(yosysOut)
      const cellMatches = [...yosysOut.matchAll(/(\d+)\s+cells/gi)]
      const totalCells = cellMatches.length > 0 ? Number(cellMatches[cellMatches.length - 1][1]) : 0
      const checkPassed = extractCheckPassed(yosysOut)

      // CP-086 P1: collect all failure reasons before deciding status
      const failureReasons: string[] = []
      if (hasFail) failureReasons.push('Yosys output contains error/assert keyword')
      if (totalCells === 0) failureReasons.push('Yosys stat reported zero cells')
      if (!checkPassed) failureReasons.push('check -assert did not report 0 problems')

      if (failureReasons.length > 0) {
        results.push({ ...noRun, ran: true, failureKind: 'runtime-error', synthStatus: 'FAILED',
          blocker: `Yosys GL synth did not pass all checks for ${rows}x${cols}: ${failureReasons.join('; ')}`,
          totalCells, glNetlistHash: rawNetlistHash, checkPassed, synthScript, exitCode,
          synthLog: yosysOut, yosysVersion, rawNetlistHash, normalizedStructuralHash, failureReasons })
        continue
      }
      results.push({
        rows, cols, mode, ran: true, passed: true,
        totalCells, glNetlistHash: rawNetlistHash, checkPassed: true, blocker: null, failureKind: null,
        synthStatus: 'VERIFIED', sourceHashes, synthScript, synthParams,
        yosysVersion, exitCode, synthLog: yosysOut,
        rawNetlistHash, normalizedStructuralHash, failureReasons: [],
      })
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  }

  const ranRuns = results.filter(r => r.ran)
  // CP-086 P2/P3: check completeness against the immutable manifest
  const passedKeys = new Set(results.filter(r => r.passed).map(r => `${r.rows}x${r.cols}x${r.mode}`))
  const missingConfigs = CSDB_GL_SYNTH_EXPECTED_CONFIGS
    .map(c => `${c.rows}x${c.cols}x${c.mode}`)
    .filter(k => !passedKeys.has(k))
  return {
    runs: results,
    allPassed: ranRuns.length > 0 && ranRuns.every(r => r.passed),
    anyRan: ranRuns.length > 0,
    rejectedDims,
    allConfigsPresent: missingConfigs.length === 0,
    missingConfigs,
  }
}

// ── CP-085: CsDb GL synthesis reproduction ─────────────────────────────────

/**
 * CP-085 P1: compute a deterministic fingerprint over a CsDbGlSynthResult.
 * Binds all fields that matter for independent reproduction: per-run params,
 * source hashes, script, tool version, exit code, pass/fail verdict, cell count.
 * Does NOT bind synthLog (volatile tool output) or glNetlistHash (path-dependent).
 */
export function computeCsDbGlSynthFingerprint(result: CsDbGlSynthResult): string {
  return exactHash({
    allPassed: result.allPassed,
    anyRan: result.anyRan,
    allConfigsPresent: result.allConfigsPresent,
    missingConfigs: result.missingConfigs,
    rejectedDims: result.rejectedDims,
    runs: result.runs.map(r => ({
      rows: r.rows, cols: r.cols, mode: r.mode,
      ran: r.ran, passed: r.passed,
      synthStatus: r.synthStatus,
      synthParams: r.synthParams,
      sourceHashes: r.sourceHashes,
      synthScript: r.synthScript,
      yosysVersion: r.yosysVersion,
      exitCode: r.exitCode,
      totalCells: r.totalCells,
      checkPassed: r.checkPassed,
      rawNetlistHash: r.rawNetlistHash,
      normalizedStructuralHash: r.normalizedStructuralHash,
      failureReasons: r.failureReasons,
    })),
  })
}

export interface CsDbGlSynthReproduction {
  reproducible: boolean
  reasons: string[]
  /** Fingerprint of the stored result (before re-run). */
  storedFingerprint: string
  /** Fingerprint of the freshly re-run result. */
  freshFingerprint: string
}

/**
 * CP-085 P2: re-run CsDb GL synthesis for the same configs and verify the result
 * matches the stored evidence. Catches: tampered cell counts, wrong synthStatus,
 * altered source hashes, wrong params, vacuous allPassed.
 * CP-086 P4: validates allConfigsPresent/missingConfigs against the immutable manifest
 * (fingerprint already binds these fields, so dropping runs and clearing missingConfigs
 * is caught by the fingerprint mismatch). Re-runs only the configs present in stored.runs
 * so that a partial run (e.g. 1-config) reproduces correctly.
 * NEVER fabricates a pass.
 */
export function reproduceCsDbGlSynthEvidence(
  stored: CsDbGlSynthResult,
  rtlDir: string = path.join(__dirname, 'rtl'),
): CsDbGlSynthReproduction {
  const reasons: string[] = []
  const storedFingerprint = computeCsDbGlSynthFingerprint(stored)

  // CP-086 P6: reproducing a blocked result is not hardware verification.
  if (!stored.anyRan && stored.allPassed) {
    reasons.push('allPassed=true but anyRan=false — vacuous pass, not hardware verification')
  }

  // CP-086 P4: validate allConfigsPresent/missingConfigs against the immutable manifest.
  // The fingerprint already binds these fields, so an attacker who drops runs and clears
  // missingConfigs will be caught by the fingerprint mismatch below.
  // We re-run only the configs present in stored.runs (not the full manifest) so that
  // a partial run (e.g. 1-config) reproduces correctly.
  const configsToRun = stored.runs.map(r => ({ rows: r.rows, cols: r.cols, mode: r.mode }))
  const fresh = runRtlCsDbGlSynth(configsToRun, rtlDir)

  // Recompute what allConfigsPresent/missingConfigs should be for the fresh run
  // using the immutable manifest — so the fresh fingerprint is comparable.
  const freshFingerprint = computeCsDbGlSynthFingerprint(fresh)

  if (storedFingerprint !== freshFingerprint) {
    if (fresh.allPassed !== stored.allPassed)
      reasons.push(`allPassed changed: stored=${stored.allPassed} fresh=${fresh.allPassed}`)
    if (fresh.anyRan !== stored.anyRan)
      reasons.push(`anyRan changed: stored=${stored.anyRan} fresh=${fresh.anyRan}`)
    if (fresh.allConfigsPresent !== stored.allConfigsPresent)
      reasons.push(`allConfigsPresent changed: stored=${stored.allConfigsPresent} fresh=${fresh.allConfigsPresent}`)
    // Compare per-run results in stored order
    for (let i = 0; i < stored.runs.length; i++) {
      const sr = stored.runs[i]
      const key = `${sr.rows}x${sr.cols}x${sr.mode}`
      const fr = fresh.runs.find(r => `${r.rows}x${r.cols}x${r.mode}` === key)
      if (!fr) { reasons.push(`fresh result missing config ${key}`); continue }
      if (fr.synthStatus !== sr.synthStatus)
        reasons.push(`run ${key} synthStatus changed: stored=${sr.synthStatus} fresh=${fr.synthStatus}`)
      if (fr.passed !== sr.passed)
        reasons.push(`run ${key} passed changed: stored=${sr.passed} fresh=${fr.passed}`)
      if (fr.totalCells !== sr.totalCells)
        reasons.push(`run ${key} totalCells changed: stored=${sr.totalCells} fresh=${fr.totalCells}`)
      if (fr.exitCode !== sr.exitCode)
        reasons.push(`run ${key} exitCode changed: stored=${sr.exitCode} fresh=${fr.exitCode}`)
      if (JSON.stringify(fr.synthParams) !== JSON.stringify(sr.synthParams))
        reasons.push(`run ${key} synthParams changed`)
      if (JSON.stringify(fr.sourceHashes) !== JSON.stringify(sr.sourceHashes))
        reasons.push(`run ${key} sourceHashes changed — RTL sources were modified`)
      if (fr.yosysVersion !== sr.yosysVersion)
        reasons.push(`run ${key} yosysVersion changed: stored=${sr.yosysVersion} fresh=${fr.yosysVersion}`)
      if (fr.normalizedStructuralHash !== sr.normalizedStructuralHash)
        reasons.push(`run ${key} normalizedStructuralHash changed — netlist structure differs`)
    }
    if (reasons.length === 0)
      reasons.push('CsDb GL synthesis fingerprint does not reproduce — evidence was altered after recording')
  }

  return { reproducible: reasons.length === 0, storedFingerprint, freshFingerprint, reasons }
}

// ── CP-079: CsDb multi-dimension RTL ────────────────────────────────────────

export interface CsDbMultiDimRtlRunResult {
  rows: number
  cols: number
  mode: 'wrap' | 'saturate'
  ran: boolean
  passed: boolean
  overlapCycles: number
  rowComparisons: number
  blocker: string | null
  failureKind: RtlSimFailureKind
}

export interface CsDbMultiDimRtlResult {
  runs: CsDbMultiDimRtlRunResult[]
  allPassed: boolean
  anyRan: boolean
  rejectedDims: Array<{ rows: number; cols: number; reason: string }>
}

/**
 * CP-079: run the CsDb vec testbench for multiple dimension+mode combinations.
 * Reuses runRtlCsDbVectorComparison per config.
 * Explicitly rejects unsupported dimensions (rows or cols < 1, > 8, or non-integer).
 * NEVER fabricates a pass.
 */
export function runRtlCsDbMultiDim(
  configs: Array<{ rows: number; cols: number; mode: 'wrap' | 'saturate'; runs: Array<{ name: string; W: number[][]; x: number[] }> }>,
  rtlDir: string = path.join(__dirname, 'rtl'),
): CsDbMultiDimRtlResult {
  const rejectedDims: CsDbMultiDimRtlResult['rejectedDims'] = []
  const results: CsDbMultiDimRtlRunResult[] = []

  for (const cfg of configs) {
    const { rows, cols, mode } = cfg
    if (!Number.isInteger(rows) || rows < 1 || rows > 8) {
      rejectedDims.push({ rows, cols, reason: `rows=${rows} is not a supported integer in [1,8]` })
      continue
    }
    if (!Number.isInteger(cols) || cols < 1 || cols > 8) {
      rejectedDims.push({ rows, cols, reason: `cols=${cols} is not a supported integer in [1,8]` })
      continue
    }
    let vecText: string
    try { vecText = emitCsDbVectorFile(cfg.runs, mode) }
    catch (err) {
      results.push({
        rows, cols, mode, ran: false, passed: false,
        overlapCycles: 0, rowComparisons: 0,
        blocker: `vector emit failed: ${err instanceof Error ? err.message : String(err)}`,
        failureKind: 'runtime-error',
      })
      continue
    }
    const r = runRtlCsDbVectorComparison(cfg.runs, mode, rtlDir)
    results.push({
      rows, cols, mode,
      ran: r.ran, passed: r.passed,
      overlapCycles: r.overlapCycles,
      rowComparisons: r.rowComparisons,
      blocker: r.blocker,
      failureKind: r.failureKind,
    })
  }

  return {
    runs: results,
    allPassed: results.length > 0 && results.every(r => r.passed || !r.ran),
    anyRan: results.some(r => r.ran),
    rejectedDims,
  }
}

// ── CP-062: RTL acc_retain Scenario II simulation ───────────────────────────────────────────────

export interface AccRetainScenIIResult {
  ran: boolean
  passed: boolean
  output: string
  blocker: string | null
  failureKind: RtlSimFailureKind
  /** Scenarios verified: II-A through II-D. */
  scenariosPassed: string[]
  /** Number of unique PASS tokens found — must equal scenariosPassed.length. */
  scenariosCount: number
  /** SHA-256 of the testbench source file used for this run. */
  tbSourceHash: string
}

/**
 * CP-062: run the RTL acc_retain Scenario II testbench (scen_ii_reset_tb.sv).
 * Verifies that rst_n always overrides acc_retain (async reset wins), and that
 * acc_retain=1 held across a reset pulse still produces correct results because
 * the async reset clears accumulators to 0 before the next tile runs.
 * Three scenarios: II-A (reset mid-run), II-B (retain across reset), II-C (normal after reset).
 * NEVER fabricates a pass.
 */
export function runRtlAccRetainScenIIComparison(
  rtlDir: string = path.join(__dirname, 'rtl'),
): AccRetainScenIIResult {
  const tbPath = path.join(rtlDir, 'scen_ii_reset_tb.sv')
  let tbSourceHash = '(not found)'
  try { tbSourceHash = crypto.createHash('sha256').update(fs.readFileSync(tbPath, 'utf8')).digest('hex') } catch { /* best effort */ }
  const noSim: AccRetainScenIIResult = {
    ran: false, passed: false, output: '', blocker: '', failureKind: 'toolchain-missing',
    scenariosPassed: [], scenariosCount: 0, tbSourceHash,
  }
  const tc = probeRtlToolchain()
  if (!tc.simulatorAvailable) return { ...noSim, blocker: tc.blockerMessage }
  const rtlEnv = buildRtlEnv()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-retain2-'))
  try {
    const outBin = path.join(tmp, 'scen_ii_reset_tb.vvp')
    const srcFiles = [
      'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
      'goga_activation_buffer.sv', 'goga_mac_controller.sv',
      'goga_mac_output.sv', 'goga_accelerator.sv', 'scen_ii_reset_tb.sv',
    ].map(f => path.join(rtlDir, f))
    try {
      execFileSync('iverilog', ['-g2012', '-o', outBin, ...srcFiles],
        { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
    } catch (err) {
      return { ...noSim, failureKind: 'compile-error',
        blocker: `RTL acc_retain scen-II compile failed: ${err instanceof Error ? err.message : String(err)}` }
    }
    let sim: string
    try {
      sim = execFileSync('vvp', [outBin],
        { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
    } catch (err: any) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `RTL acc_retain scen-II simulation error: ${err instanceof Error ? err.message : String(err)}`,
        output: err?.stdout ?? '' }
    }
    const hasFail = /\bFAIL\b/i.test(sim)
    const hasComplete = /SCEN_II_RESET: complete/i.test(sim)
    const scenariosPassed: string[] = []
    if (/PASS II-A/i.test(sim)) scenariosPassed.push('II-A')
    if (/PASS II-B/i.test(sim)) scenariosPassed.push('II-B')
    if (/PASS II-C/i.test(sim)) scenariosPassed.push('II-C')
    if (/PASS II-D/i.test(sim)) scenariosPassed.push('II-D')
    // Count unique PASS tokens (reject duplicates and unexpected labels)
    const passTokens = (sim.match(/PASS II-[A-Z]/gi) ?? []).map(t => t.toUpperCase())
    const allowedScenII = new Set(['PASS II-A', 'PASS II-B', 'PASS II-C', 'PASS II-D'])
    const hasUnexpectedII = passTokens.some(t => !allowedScenII.has(t))
    const uniqueTokens = new Set(passTokens)
    const scenariosCount = uniqueTokens.size
    const allPass = /PASS: SCEN_II_RESET all scenarios passed/i.test(sim)
    if (!hasComplete || hasFail || !allPass || scenariosCount !== 4 || hasUnexpectedII) {
      return { ran: true, passed: false, output: sim.trim(),
        blocker: `RTL acc_retain scen-II testbench did not report all scenarios passed (unique tokens: ${scenariosCount}, unexpected: ${hasUnexpectedII})`,
        failureKind: 'runtime-error', scenariosPassed, scenariosCount, tbSourceHash }
    }
    return { ran: true, passed: true, output: sim.trim(), blocker: null,
      failureKind: null, scenariosPassed, scenariosCount, tbSourceHash }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// ── CP-061: RTL acc_retain simulation ────────────────────────────────────────────────────────────

export interface AccRetainRtlResult {
  ran: boolean
  passed: boolean
  output: string
  blocker: string | null
  failureKind: RtlSimFailureKind
  /** Scenarios verified: I-A (two-tile), I-B (standalone), I-C (three-tile). */
  scenariosPassed: string[]
  /** Number of unique PASS tokens found — must equal scenariosPassed.length. */
  scenariosCount: number
  /** SHA-256 of the testbench source file used for this run. */
  tbSourceHash: string
}

/**
 * CP-061: run the RTL acc_retain testbench (scen_i_retain_tb.sv).
 * Verifies that acc_retain=1 suppresses array_clr so accumulators persist
 * across back-to-back column tiles.  Three scenarios: two-tile (I-A),
 * standalone (I-B), three-tile (I-C).
 * NEVER fabricates a pass.
 */
export function runRtlAccRetainComparison(
  rtlDir: string = path.join(__dirname, 'rtl'),
): AccRetainRtlResult {
  const tbPath = path.join(rtlDir, 'scen_i_retain_tb.sv')
  let tbSourceHash = '(not found)'
  try { tbSourceHash = crypto.createHash('sha256').update(fs.readFileSync(tbPath, 'utf8')).digest('hex') } catch { /* best effort */ }
  const noSim: AccRetainRtlResult = {
    ran: false, passed: false, output: '', blocker: '', failureKind: 'toolchain-missing',
    scenariosPassed: [], scenariosCount: 0, tbSourceHash,
  }
  const tc = probeRtlToolchain()
  if (!tc.simulatorAvailable) return { ...noSim, blocker: tc.blockerMessage }
  const rtlEnv = buildRtlEnv()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-retain-'))
  try {
    const outBin = path.join(tmp, 'scen_i_retain_tb.vvp')
    const srcFiles = [
      'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
      'goga_activation_buffer.sv', 'goga_mac_controller.sv',
      'goga_mac_output.sv', 'goga_accelerator.sv', 'scen_i_retain_tb.sv',
    ].map(f => path.join(rtlDir, f))
    try {
      execFileSync('iverilog', ['-g2012', '-o', outBin, ...srcFiles],
        { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
    } catch (err) {
      return { ...noSim, failureKind: 'compile-error',
        blocker: `RTL acc_retain compile failed: ${err instanceof Error ? err.message : String(err)}` }
    }
    let sim: string
    try {
      sim = execFileSync('vvp', [outBin],
        { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
    } catch (err: any) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `RTL acc_retain simulation error: ${err instanceof Error ? err.message : String(err)}`,
        output: err?.stdout ?? '' }
    }
    const hasFail = /\bFAIL\b/i.test(sim)
    const hasComplete = /SCEN_I_RETAIN: complete/i.test(sim)
    const scenariosPassed: string[] = []
    if (/PASS I-A/i.test(sim)) scenariosPassed.push('I-A')
    if (/PASS I-B/i.test(sim)) scenariosPassed.push('I-B')
    if (/PASS I-C/i.test(sim)) scenariosPassed.push('I-C')
    // Count unique PASS tokens (reject duplicates and unexpected labels)
    const passTokens = (sim.match(/PASS I-[A-Z]/gi) ?? []).map(t => t.toUpperCase())
    const allowedScenI = new Set(['PASS I-A', 'PASS I-B', 'PASS I-C'])
    const hasUnexpectedI = passTokens.some(t => !allowedScenI.has(t))
    const uniqueTokens = new Set(passTokens)
    const scenariosCount = uniqueTokens.size
    const allPass = /PASS: SCEN_I_RETAIN all scenarios passed/i.test(sim)
    if (!hasComplete || hasFail || !allPass || scenariosCount !== 3 || hasUnexpectedI) {
      return { ran: true, passed: false, output: sim.trim(),
        blocker: `RTL acc_retain testbench did not report all scenarios passed (unique tokens: ${scenariosCount}, unexpected: ${hasUnexpectedI})`,
        failureKind: 'runtime-error', scenariosPassed, scenariosCount, tbSourceHash }
    }
    return { ran: true, passed: true, output: sim.trim(), blocker: null,
      failureKind: null, scenariosPassed, scenariosCount, tbSourceHash }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// ── CP-067: Yosys synthesis evidence for goga_accelerator ──────────────────

export interface AcceleratorSynthResult {
  ran: boolean
  passed: boolean
  output: string
  blocker: string | null
  failureKind: RtlSimFailureKind
  /** SATURATE parameter used for this synthesis run (0 or 1). */
  saturate: 0 | 1
  /** Total cell count reported by Yosys stat (all modules flattened). */
  totalCells: number
  /** SHA-256 of the synthesis script used for this run. */
  synthScriptHash: string
  /** SHA-256 of goga_accelerator.sv used for this run. */
  rtlSourceHash: string
  /** SHA-256 of each RTL dependency file (keyed by filename). */
  dependencyHashes: Record<string, string>
  /** SHA-256 of the generated JSON netlist file (empty string when not produced). */
  netlistHash: string
  /** Yosys version string from the synthesis output. */
  yosysVersion: string
  /** Raw process exit code (0 = success). */
  exitCode: number
  /** True when `check -assert` found 0 problems. */
  checkPassed: boolean
  /** Top module name as reported by Yosys hierarchy. */
  topModule: string
  /** Synthesis parameters (e.g. SATURATE value). */
  parameters: Record<string, string | number>
}

/** Extract Yosys version from synthesis output. */
function extractYosysVersion(out: string): string {
  const m = out.match(/Yosys\s+([^\s(]+)/i)
  return m ? m[1] : '(unknown)'
}

/** Extract top module from Yosys hierarchy output. */
function extractTopModule(out: string): string {
  const m = out.match(/hierarchy\s+-top\s+(\S+)/i) ?? out.match(/Top module:\s*(\S+)/i)
  return m ? m[1] : '(unknown)'
}

/** True when Yosys check -assert found 0 problems. */
function extractCheckPassed(out: string): boolean {
  return /Found and reported 0 problems/i.test(out)
}

/** Compute SHA-256 of a file, returning '(not found)' on error. */
function fileHash(p: string): string {
  try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') } catch { return '(not found)' }
}

/**
 * CP-067: run Yosys synthesis on goga_accelerator (SATURATE=0 or SATURATE=1).
 * Parses the total cell count from the stat output.
 * NEVER fabricates a pass.
 */
export function runYosysAcceleratorSynthesis(
  saturate: 0 | 1 = 0,
  rtlDir: string = path.join(__dirname, 'rtl'),
): AcceleratorSynthResult {
  const scriptName = saturate === 1 ? 'synth_goga_accelerator_sat.ys' : 'synth_goga_accelerator.ys'
  const netlistName = saturate === 1 ? 'goga_accelerator_sat_netlist.json' : 'goga_accelerator_netlist.json'
  const scriptPath = path.join(rtlDir, scriptName)
  const srcPath = path.join(rtlDir, 'goga_accelerator.sv')
  const depFiles = [
    'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
    'goga_activation_buffer.sv', 'goga_mac_controller.sv',
    'goga_mac_output.sv', 'goga_accelerator.sv',
  ]
  const synthScriptHash = fileHash(scriptPath)
  const rtlSourceHash = fileHash(srcPath)
  const dependencyHashes: Record<string, string> = {}
  for (const f of depFiles) dependencyHashes[f] = fileHash(path.join(rtlDir, f))
  const noSim: AcceleratorSynthResult = {
    ran: false, passed: false, output: '', blocker: '', failureKind: 'toolchain-missing',
    saturate, totalCells: 0, synthScriptHash, rtlSourceHash,
    dependencyHashes, netlistHash: '', yosysVersion: '', exitCode: -1,
    checkPassed: false, topModule: '', parameters: { SATURATE: saturate },
  }
  const tc = probeRtlToolchain()
  if (!tc.synthesisAvailable) return { ...noSim, blocker: tc.blockerMessage }
  const rtlEnv = buildRtlEnv()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `goga-acc-synth${saturate}-`))
  try {
    const srcFiles = [
      'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
      'goga_activation_buffer.sv', 'goga_mac_controller.sv',
      'goga_mac_output.sv', 'goga_accelerator.sv', scriptName,
    ]
    for (const f of srcFiles) {
      try { fs.copyFileSync(path.join(rtlDir, f), path.join(tmp, f)) } catch { /* best effort */ }
    }
    let out: string
    let exitCode = 0
    try {
      out = execFileSync('yosys', ['-s', path.join(tmp, scriptName)],
        { encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv, cwd: tmp })
    } catch (err: any) {
      exitCode = err?.status ?? 1
      const errOut = (err?.stdout ?? '') + (err?.stderr ?? '')
      return { ...noSim, failureKind: 'runtime-error', exitCode,
        blocker: `Yosys accelerator synthesis (SATURATE=${saturate}) failed: ${err instanceof Error ? err.message : String(err)}`,
        output: errOut }
    }
    const netlistPath = path.join(tmp, netlistName)
    const netlistHash = fileHash(netlistPath)
    const hasFail = /\b(error|assert)\b/i.test(out)
    const cellMatches = [...out.matchAll(/(\d+)\s+cells/gi)]
    const totalCells = cellMatches.length > 0 ? Number(cellMatches[cellMatches.length - 1][1]) : 0
    const checkPassed = extractCheckPassed(out)
    const yosysVersion = extractYosysVersion(out)
    const topModule = extractTopModule(out)
    if (hasFail || totalCells === 0) {
      return { ran: true, passed: false, output: out.trim(),
        blocker: `Yosys accelerator synthesis (SATURATE=${saturate}) reported errors or zero cells`,
        failureKind: 'runtime-error', saturate, totalCells, synthScriptHash, rtlSourceHash,
        dependencyHashes, netlistHash, yosysVersion, exitCode, checkPassed, topModule,
        parameters: { SATURATE: saturate } }
    }
    return { ran: true, passed: true, output: out.trim(), blocker: null,
      failureKind: null, saturate, totalCells, synthScriptHash, rtlSourceHash,
      dependencyHashes, netlistHash, yosysVersion, exitCode, checkPassed, topModule,
      parameters: { SATURATE: saturate } }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// ── CP-066: Yosys synthesis evidence for goga_tile_dispatch ─────────────────

export interface TileDispatchSynthResult {
  ran: boolean
  passed: boolean
  output: string
  blocker: string | null
  failureKind: RtlSimFailureKind
  /** Total cell count reported by Yosys stat (all modules flattened). */
  totalCells: number
  /** SHA-256 of the synthesis script used for this run. */
  synthScriptHash: string
  /** SHA-256 of the goga_tile_dispatch.sv source used for this run. */
  rtlSourceHash: string
  /** SHA-256 of each RTL dependency file (keyed by filename). */
  dependencyHashes: Record<string, string>
  /** SHA-256 of the generated JSON netlist file (empty string when not produced). */
  netlistHash: string
  /** Yosys version string from the synthesis output. */
  yosysVersion: string
  /** Raw process exit code (0 = success). */
  exitCode: number
  /** True when `check -assert` found 0 problems. */
  checkPassed: boolean
  /** Top module name as reported by Yosys hierarchy. */
  topModule: string
  /** Synthesis parameters (empty for tile_dispatch). */
  parameters: Record<string, string | number>
}

/**
 * CP-066: run Yosys synthesis on goga_tile_dispatch and record cell count.
 * Parses the total cell count from the stat output.
 * NEVER fabricates a pass.
 */
export function runYosysTileDispatchSynthesis(
  rtlDir: string = path.join(__dirname, 'rtl'),
): TileDispatchSynthResult {
  const scriptPath = path.join(rtlDir, 'synth_goga_tile_dispatch.ys')
  const srcPath = path.join(rtlDir, 'goga_tile_dispatch.sv')
  const depFiles = [
    'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
    'goga_activation_buffer.sv', 'goga_mac_controller.sv',
    'goga_mac_output.sv', 'goga_accelerator.sv', 'goga_tile_dispatch.sv',
  ]
  const synthScriptHash = fileHash(scriptPath)
  const rtlSourceHash = fileHash(srcPath)
  const dependencyHashes: Record<string, string> = {}
  for (const f of depFiles) dependencyHashes[f] = fileHash(path.join(rtlDir, f))
  const noSim: TileDispatchSynthResult = {
    ran: false, passed: false, output: '', blocker: '', failureKind: 'toolchain-missing',
    totalCells: 0, synthScriptHash, rtlSourceHash,
    dependencyHashes, netlistHash: '', yosysVersion: '', exitCode: -1,
    checkPassed: false, topModule: '', parameters: {},
  }
  const tc = probeRtlToolchain()
  if (!tc.synthesisAvailable) return { ...noSim, blocker: tc.blockerMessage }
  const rtlEnv = buildRtlEnv()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-tdisp-synth-'))
  try {
    const srcFiles = [
      'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
      'goga_activation_buffer.sv', 'goga_mac_controller.sv',
      'goga_mac_output.sv', 'goga_accelerator.sv', 'goga_tile_dispatch.sv',
      'synth_goga_tile_dispatch.ys',
    ]
    for (const f of srcFiles) {
      try { fs.copyFileSync(path.join(rtlDir, f), path.join(tmp, f)) } catch { /* best effort */ }
    }
    let out: string
    let exitCode = 0
    try {
      out = execFileSync('yosys', ['-s', path.join(tmp, 'synth_goga_tile_dispatch.ys')],
        { encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv, cwd: tmp })
    } catch (err: any) {
      exitCode = err?.status ?? 1
      const errOut = (err?.stdout ?? '') + (err?.stderr ?? '')
      return { ...noSim, failureKind: 'runtime-error', exitCode,
        blocker: `Yosys tile-dispatch synthesis failed: ${err instanceof Error ? err.message : String(err)}`,
        output: errOut }
    }
    const netlistPath = path.join(tmp, 'goga_tile_dispatch_netlist.json')
    const netlistHash = fileHash(netlistPath)
    const hasFail = /\b(error|assert)\b/i.test(out)
    const cellMatches = [...out.matchAll(/(\d+)\s+cells/gi)]
    const totalCells = cellMatches.length > 0 ? Number(cellMatches[cellMatches.length - 1][1]) : 0
    const checkPassed = extractCheckPassed(out)
    const yosysVersion = extractYosysVersion(out)
    const topModule = extractTopModule(out)
    if (hasFail || totalCells === 0) {
      return { ran: true, passed: false, output: out.trim(),
        blocker: `Yosys tile-dispatch synthesis reported errors or zero cells`,
        failureKind: 'runtime-error', totalCells, synthScriptHash, rtlSourceHash,
        dependencyHashes, netlistHash, yosysVersion, exitCode, checkPassed, topModule, parameters: {} }
    }
    return { ran: true, passed: true, output: out.trim(), blocker: null,
      failureKind: null, totalCells, synthScriptHash, rtlSourceHash,
      dependencyHashes, netlistHash, yosysVersion, exitCode, checkPassed, topModule, parameters: {} }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// ── CP-065: RTL tile-dispatch simulation ─────────────────────────────────────

export interface TileDispatchRtlResult {
  ran: boolean
  passed: boolean
  output: string
  blocker: string | null
  failureKind: RtlSimFailureKind
  /** Number of test cases passed (TC-A through TC-F). */
  testsPassed: number
  /** Total tiles run across all test cases. */
  tilesRun: number
  /** SHA-256 of the testbench source file used for this run. */
  tbSourceHash: string
}

/**
 * CP-065: run the RTL tile-dispatch testbench (tile_dispatch_tb.sv).
 * Verifies 2D tiled MVM on goga_tile_dispatch for 6 matrix sizes.
 * NEVER fabricates a pass.
 */
export function runRtlTileDispatchComparison(
  rtlDir: string = path.join(__dirname, 'rtl'),
): TileDispatchRtlResult {
  const tbPath = path.join(rtlDir, 'tile_dispatch_tb.sv')
  let tbSourceHash = '(not found)'
  try { tbSourceHash = crypto.createHash('sha256').update(fs.readFileSync(tbPath, 'utf8')).digest('hex') } catch { /* best effort */ }
  const noSim: TileDispatchRtlResult = {
    ran: false, passed: false, output: '', blocker: '', failureKind: 'toolchain-missing',
    testsPassed: 0, tilesRun: 0, tbSourceHash,
  }
  const tc = probeRtlToolchain()
  if (!tc.simulatorAvailable) return { ...noSim, blocker: tc.blockerMessage }
  const rtlEnv = buildRtlEnv()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-tdisp-'))
  try {
    const outBin = path.join(tmp, 'tile_dispatch_tb.vvp')
    const srcFiles = [
      'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
      'goga_activation_buffer.sv', 'goga_mac_controller.sv',
      'goga_mac_output.sv', 'goga_accelerator.sv', 'goga_tile_dispatch.sv',
      'tile_dispatch_tb.sv',
    ].map(f => path.join(rtlDir, f))
    try {
      execFileSync('iverilog', ['-g2012', '-o', outBin, ...srcFiles],
        { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
    } catch (err) {
      return { ...noSim, failureKind: 'compile-error',
        blocker: `RTL tile-dispatch compile failed: ${err instanceof Error ? err.message : String(err)}` }
    }
    let sim: string
    try {
      sim = execFileSync('vvp', [outBin],
        { encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
    } catch (err: any) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `RTL tile-dispatch simulation error: ${err instanceof Error ? err.message : String(err)}`,
        output: err?.stdout ?? '' }
    }
    const hasFail = /\bFAIL\b/i.test(sim)
    const hasComplete = /TILE_DISPATCH: complete/i.test(sim)
    // Parse: "PASS: TILE_DISPATCH N tests, M tiles"
    const passMatch = sim.match(/PASS:\s*TILE_DISPATCH\s+(\d+)\s+tests,\s*(\d+)\s+tiles/i)
    if (!passMatch || hasFail || !hasComplete) {
      return { ran: true, passed: false, output: sim.trim(),
        blocker: 'RTL tile-dispatch testbench did not report a valid PASS summary',
        failureKind: 'runtime-error', testsPassed: 0, tilesRun: 0, tbSourceHash }
    }
    const testsPassed = Number(passMatch[1])
    const tilesRun = Number(passMatch[2])
    // Count individual PASS TC-* tokens and verify no unexpected ones
    const tcTokens = (sim.match(/PASS TC-[A-Z]/gi) ?? []).map(t => t.toUpperCase())
    const allowedTc = new Set(['PASS TC-A', 'PASS TC-B', 'PASS TC-C', 'PASS TC-D', 'PASS TC-E', 'PASS TC-F'])
    const hasUnexpected = tcTokens.some(t => !allowedTc.has(t))
    const uniqueTc = new Set(tcTokens)
    if (testsPassed !== 6 || hasUnexpected || uniqueTc.size !== 6) {
      return { ran: true, passed: false, output: sim.trim(),
        blocker: `RTL tile-dispatch testbench reported ${testsPassed} tests (expected 6), unexpected: ${hasUnexpected}`,
        failureKind: 'runtime-error', testsPassed, tilesRun, tbSourceHash }
    }
    return { ran: true, passed: true, output: sim.trim(), blocker: null,
      failureKind: null, testsPassed, tilesRun, tbSourceHash }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// ── CP-068: RTL tile-dispatch v2 simulation ─────────────────────────────────

export interface TileDispatchV2RtlResult {
  ran: boolean
  passed: boolean
  output: string
  blocker: string | null
  failureKind: RtlSimFailureKind
  /** Number of scenarios passed (S1–S7). */
  scenariosPassed: number
  /** SHA-256 of the testbench source file used for this run. */
  tbSourceHash: string
}

/**
 * CP-068: run the RTL tile-dispatch v2 testbench (tile_dispatch_v2_tb.sv).
 * Verifies the CP-068 RTL fix: band_done_out/dispatch_done_out fire correctly
 * for single-tile dispatches and all multi-tile configurations.
 * NEVER fabricates a pass.
 */
export function runRtlTileDispatchV2Comparison(
  rtlDir: string = path.join(__dirname, 'rtl'),
): TileDispatchV2RtlResult {
  const tbPath = path.join(rtlDir, 'tile_dispatch_v2_tb.sv')
  let tbSourceHash = '(not found)'
  try { tbSourceHash = crypto.createHash('sha256').update(fs.readFileSync(tbPath, 'utf8')).digest('hex') } catch { /* best effort */ }
  const noSim: TileDispatchV2RtlResult = {
    ran: false, passed: false, output: '', blocker: '', failureKind: 'toolchain-missing',
    scenariosPassed: 0, tbSourceHash,
  }
  const tc = probeRtlToolchain()
  if (!tc.simulatorAvailable) return { ...noSim, blocker: tc.blockerMessage }
  const rtlEnv = buildRtlEnv()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-tdispv2-'))
  try {
    const outBin = path.join(tmp, 'tile_dispatch_v2_tb.vvp')
    const srcFiles = [
      'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
      'goga_activation_buffer.sv', 'goga_mac_controller.sv',
      'goga_mac_output.sv', 'goga_accelerator.sv', 'goga_tile_dispatch.sv',
      'tile_dispatch_v2_tb.sv',
    ].map(f => path.join(rtlDir, f))
    try {
      execFileSync('iverilog', ['-g2012', '-o', outBin, ...srcFiles],
        { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
    } catch (err) {
      return { ...noSim, failureKind: 'compile-error',
        blocker: `RTL tile-dispatch v2 compile failed: ${err instanceof Error ? err.message : String(err)}` }
    }
    let sim: string
    try {
      sim = execFileSync('vvp', [outBin],
        { encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
    } catch (err: any) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `RTL tile-dispatch v2 simulation error: ${err instanceof Error ? err.message : String(err)}`,
        output: err?.stdout ?? '' }
    }
    const hasFail = /\bFAIL\b/i.test(sim)
    const hasComplete = /TILE_DISPATCH_V2: complete/i.test(sim)
    const passMatch = sim.match(/PASS:\s*TILE_DISPATCH_V2\s+(\d+)\s+scenarios/i)
    if (!passMatch || hasFail || !hasComplete) {
      return { ran: true, passed: false, output: sim.trim(),
        blocker: 'RTL tile-dispatch v2 testbench did not report a valid PASS summary',
        failureKind: 'runtime-error', scenariosPassed: 0, tbSourceHash }
    }
    const scenariosPassed = Number(passMatch[1])
    if (scenariosPassed !== 7) {
      return { ran: true, passed: false, output: sim.trim(),
        blocker: `RTL tile-dispatch v2 testbench reported ${scenariosPassed} scenarios (expected 7)`,
        failureKind: 'runtime-error', scenariosPassed, tbSourceHash }
    }
    return { ran: true, passed: true, output: sim.trim(), blocker: null,
      failureKind: null, scenariosPassed, tbSourceHash }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// ── CP-072: Double-buffer vector file format ────────────────────────────────
//
// Header line:  rows cols n_runs
// Per-run block (one block per run):
//   rows lines of COLS INT8 weight values (one row per line)
//   1 line of COLS INT8 activation values
//   1 line of ROWS INT32 expected accumulators
//   1 line of ROWS expected overflow flags (0 or 1)

export interface DoubleBufVecRtlResult {
  ran: boolean
  passed: boolean
  output: string
  blocker: string | null
  failureKind: RtlSimFailureKind
  runsAttempted: number
  rowComparisons: number
  vectorHash: string
  tbSourceHash: string
}

// ── CP-073: DoubleBufVecRtlResultV2 ──────────────────────────────────────────────────────────────────────
//
// Extended result for the CP-073 parameterized vec testbench.
// Adds overlapCycles (measured by free_cyc), depHashes, configHash.

export interface DoubleBufVecRtlResultV2 {
  ran: boolean
  passed: boolean
  output: string
  blocker: string | null
  failureKind: RtlSimFailureKind
  runsAttempted: number
  rowComparisons: number
  vectorHash: string
  tbSourceHash: string
  /** Measured overlap cycles from free_cyc counter in the testbench. */
  overlapCycles: number
  /** SHA-256 of each RTL dependency file (keyed by filename). */
  depHashes: Record<string, string>
  /** SHA-256 of {rows, cols, mode} config used for this run. */
  configHash: string
  /** Testbench configuration: rows, cols, saturate. */
  tbConfig: { rows: number; cols: number; saturate: 0 | 1 }
  /** CP-075: TB_PARAMS line emitted by the testbench confirming compile-time parameters. */
  tbParams: string
}

// ── CP-076: Multi-dimension RTL result ──────────────────────────────────────

export interface MultiDimRtlRunResult {
  rows: number
  cols: number
  mode: 'wrap' | 'saturate'
  ran: boolean
  passed: boolean
  overlapCycles: number
  rowComparisons: number
  tbParams: string
  blocker: string | null
  failureKind: RtlSimFailureKind
}

export interface MultiDimRtlResult {
  /** All individual dimension+mode run results. */
  runs: MultiDimRtlRunResult[]
  /** True when every run passed (or toolchain absent — all skipped). */
  allPassed: boolean
  /** True when toolchain was present and at least one run executed. */
  anyRan: boolean
  /** Dimensions that were rejected (unsupported). */
  rejectedDims: Array<{ rows: number; cols: number; reason: string }>
}

/**
 * CP-076 P1: run the parameterized double-buffer vec testbench for multiple
 * dimension+mode combinations.  Explicitly rejects unsupported dimensions
 * (rows or cols < 1, > 8, or non-integer).
 * NEVER fabricates a pass.
 */
export function runRtlDoubleBufferMultiDim(
  configs: Array<{ rows: number; cols: number; mode: 'wrap' | 'saturate'; runs: Array<{ name: string; W: number[][]; x: number[] }> }>,
  rtlDir: string = path.join(__dirname, 'rtl'),
): MultiDimRtlResult {
  const rejectedDims: MultiDimRtlResult['rejectedDims'] = []
  const results: MultiDimRtlRunResult[] = []

  const tc = probeRtlToolchain()
  const rtlEnv = buildRtlEnv()

  for (const cfg of configs) {
    const { rows, cols, mode } = cfg
    // Validate dimensions
    if (!Number.isInteger(rows) || rows < 1 || rows > 8) {
      rejectedDims.push({ rows, cols, reason: `rows=${rows} is not a supported integer in [1,8]` })
      continue
    }
    if (!Number.isInteger(cols) || cols < 1 || cols > 8) {
      rejectedDims.push({ rows, cols, reason: `cols=${cols} is not a supported integer in [1,8]` })
      continue
    }
    const saturate: 0 | 1 = mode === 'saturate' ? 1 : 0
    const noRun: MultiDimRtlRunResult = {
      rows, cols, mode, ran: false, passed: false,
      overlapCycles: 0, rowComparisons: 0, tbParams: '',
      blocker: tc.blockerMessage, failureKind: 'toolchain-missing',
    }
    if (!tc.simulatorAvailable) { results.push(noRun); continue }

    const depFileNames = [
      'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
      'goga_activation_buffer.sv', 'goga_mac_controller.sv',
      'goga_mac_output.sv', 'goga_accelerator.sv',
      'goga_double_buffer_accelerator.sv', 'double_buffer_vec_tb.sv',
    ]
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `goga-db-${rows}x${cols}-`))
    try {
      let vecText: string
      try { vecText = emitDoubleBufferVectorFile(cfg.runs, mode) }
      catch (err) {
        results.push({ ...noRun, failureKind: 'runtime-error',
          blocker: `vector emit failed: ${err instanceof Error ? err.message : String(err)}` })
        continue
      }
      const vecPath = path.join(tmp, 'vec.txt')
      fs.writeFileSync(vecPath, vecText)
      const outBin = path.join(tmp, 'tb.vvp')
      const srcFiles = depFileNames.map(f => path.join(rtlDir, f))
      const ivArgs = ['-g2012',
        '-P', `double_buffer_vec_tb.ROWS=${rows}`,
        '-P', `double_buffer_vec_tb.COLS=${cols}`,
        '-P', `double_buffer_vec_tb.SATURATE=${saturate}`,
        '-o', outBin, ...srcFiles]
      try {
        execFileSync('iverilog', ivArgs,
          { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
      } catch (err) {
        results.push({ ...noRun, failureKind: 'compile-error',
          blocker: `compile failed ${rows}x${cols}: ${err instanceof Error ? err.message : String(err)}` })
        continue
      }
      let sim: string
      try {
        sim = execFileSync('vvp', [outBin, `+vectors=${vecPath}`],
          { encoding: 'utf8', timeout: 300_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
      } catch (err: any) {
        results.push({ ...noRun, failureKind: 'runtime-error',
          blocker: `sim error ${rows}x${cols}: ${err instanceof Error ? err.message : String(err)}`,
          tbParams: '' })
        continue
      }
      const hasFail = /\b(FAIL|MISMATCH|ERROR)\b/i.test(sim)
      const hasComplete = /DOUBLE_BUFFER_VEC: complete/i.test(sim)
      const passMatch = sim.match(/PASS:\s*DOUBLE_BUFFER_VEC\s+(\d+)\s+runs,\s*(\d+)\s+row-comparisons/i)
      const overlapMatch = sim.match(/OVERLAP_CYCLES:\s*(\d+)/i)
      const tbParamsMatch = sim.match(/TB_PARAMS:[^\n]*/i)
      const overlapCycles = overlapMatch ? Number(overlapMatch[1]) : 0
      const tbParams = tbParamsMatch ? tbParamsMatch[0].trim() : ''
      if (!passMatch || hasFail || !hasComplete) {
        results.push({ ...noRun, ran: true, failureKind: 'runtime-error',
          blocker: `testbench did not PASS for ${rows}x${cols} ${mode}`,
          overlapCycles, tbParams })
        continue
      }
      const reportedRows = Number(passMatch[2])
      results.push({
        rows, cols, mode, ran: true, passed: true,
        overlapCycles, rowComparisons: reportedRows, tbParams,
        blocker: null, failureKind: null,
      })
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  }

  return {
    runs: results,
    allPassed: results.length > 0 && results.every(r => r.passed || !r.ran),
    anyRan: results.some(r => r.ran),
    rejectedDims,
  }
}

/** CP-072: emit a double-buffer vector file from a sequence of runs.
 *  Uses the independent BigInt reference for expected outputs.
 *  CP-076: strict validation — rejects fractional values, out-of-range INT8/INT32, invalid ovf flags. */
export function emitDoubleBufferVectorFile(
  runs: Array<{ name: string; W: number[][]; x: number[] }>,
  mode: 'wrap' | 'saturate' = 'wrap',
): string {
  if (runs.length === 0) throw new Error('emitDoubleBufferVectorFile: no runs provided')
  const rows = runs[0].W.length
  const cols = runs[0].x.length
  if (!Number.isInteger(rows) || rows < 1) throw new Error(`emitDoubleBufferVectorFile: invalid rows=${rows}`)
  if (!Number.isInteger(cols) || cols < 1) throw new Error(`emitDoubleBufferVectorFile: invalid cols=${cols}`)
  const lines: string[] = [`${rows} ${cols} ${runs.length}`]
  for (const run of runs) {
    if (run.W.length !== rows || run.x.length !== cols)
      throw new Error('emitDoubleBufferVectorFile: all runs must have the same dimensions')
    for (let r = 0; r < rows; r++) {
      for (let j = 0; j < cols; j++) {
        const v = run.W[r][j]
        if (typeof v !== 'number' || !Number.isInteger(v))
          throw new Error(`emitDoubleBufferVectorFile: W[${r}][${j}]=${String(v)} is not an integer`)
        if (v < INT8_MIN || v > INT8_MAX)
          throw new Error(`emitDoubleBufferVectorFile: W[${r}][${j}]=${v} out of INT8 range`)
      }
    }
    for (let j = 0; j < cols; j++) {
      const v = run.x[j]
      if (typeof v !== 'number' || !Number.isInteger(v))
        throw new Error(`emitDoubleBufferVectorFile: x[${j}]=${String(v)} is not an integer`)
      if (v < INT8_MIN || v > INT8_MAX)
        throw new Error(`emitDoubleBufferVectorFile: x[${j}]=${v} out of INT8 range`)
    }
    for (let r = 0; r < rows; r++) lines.push(run.W[r].join(' '))
    lines.push(run.x.join(' '))
    const expAcc: number[] = []
    const expOvf: number[] = []
    for (let r = 0; r < rows; r++) {
      let exact = 0n
      for (let j = 0; j < cols; j++) exact += BigInt(run.W[r][j]) * BigInt(run.x[j])
      const overflows = exact > BigInt(INT32_MAX) || exact < BigInt(INT32_MIN)
      expAcc.push(mode === 'saturate'
        ? (exact > BigInt(INT32_MAX) ? INT32_MAX : exact < BigInt(INT32_MIN) ? INT32_MIN : Number(exact))
        : bigIntWrapInt32(exact))
      expOvf.push(overflows ? 1 : 0)
    }
    lines.push(expAcc.join(' '))
    lines.push(expOvf.join(' '))
  }
  return lines.join('\n') + '\n'
}

export interface ParsedDoubleBufferVectorFile {
  rows: number
  cols: number
  nRuns: number
  runs: Array<{
    W: number[][]
    x: number[]
    expAcc: number[]
    expOvf: number[]
  }>
  hash: string
}

/** CP-072: parse a double-buffer vector file produced by emitDoubleBufferVectorFile. */
export function parseDoubleBufferVectorFile(text: string): ParsedDoubleBufferVectorFile {
  if (!text || text.trim() === '') throw new Error('empty double-buffer vector file')
  const raw = text.split('\n').filter(l => l.trim() !== '')
  if (raw.length < 2) throw new Error('double-buffer vector file missing header')
  const hdr = raw[0].trim().split(/\s+/).map(Number)
  if (hdr.length !== 3 || hdr.some(v => !Number.isInteger(v) || v < 1))
    throw new Error(`malformed double-buffer vector file header: "${raw[0]}"`)
  const [rows, cols, nRuns] = hdr
  // Each run block: rows weight lines + 1 activation + 1 expAcc + 1 expOvf = rows + 3
  const linesPerRun = rows + 3
  if (raw.length - 1 !== nRuns * linesPerRun)
    throw new Error(`double-buffer vector file run count mismatch: header says ${nRuns} runs (${nRuns * linesPerRun} data lines), found ${raw.length - 1}`)
  const runs: ParsedDoubleBufferVectorFile['runs'] = []
  let idx = 1
  for (let ri = 0; ri < nRuns; ri++) {
    const W: number[][] = []
    for (let r = 0; r < rows; r++) {
      const row = raw[idx++].trim().split(/\s+/).map(Number)
      if (row.length !== cols) throw new Error(`run ${ri} weight row ${r}: expected ${cols} values, got ${row.length}`)
      W.push(row)
    }
    const x = raw[idx++].trim().split(/\s+/).map(Number)
    if (x.length !== cols) throw new Error(`run ${ri} activation: expected ${cols} values, got ${x.length}`)
    const expAcc = raw[idx++].trim().split(/\s+/).map(Number)
    if (expAcc.length !== rows) throw new Error(`run ${ri} expAcc: expected ${rows} values, got ${expAcc.length}`)
    if (expAcc.some(v => !Number.isInteger(v) || v < -2147483648 || v > 2147483647))
      throw new Error(`run ${ri} expAcc: values must be integers in INT32 range`)
    const expOvf = raw[idx++].trim().split(/\s+/).map(Number)
    if (expOvf.length !== rows) throw new Error(`run ${ri} expOvf: expected ${rows} values, got ${expOvf.length}`)
    if (expOvf.some(v => v !== 0 && v !== 1))
      throw new Error(`run ${ri} expOvf: values must be 0 or 1`)
    runs.push({ W, x, expAcc, expOvf })
  }
  const hash = crypto.createHash('sha256').update(text).digest('hex')
  return { rows, cols, nRuns, runs, hash }
}

/** CP-073: run the extended double-buffer SW-vs-RTL vector comparison.
 *  Adds overlapCycles (parsed from OVERLAP line), depHashes, configHash.
 *  NEVER fabricates a pass. */
export function runRtlDoubleBufferVectorComparisonV2(
  runs: Array<{ name: string; W: number[][]; x: number[] }>,
  mode: 'wrap' | 'saturate' = 'wrap',
  rtlDir: string = path.join(__dirname, 'rtl'),
): DoubleBufVecRtlResultV2 {
  const rows = runs[0]?.W.length ?? 4
  const cols = runs[0]?.x.length ?? 4
  const saturate: 0 | 1 = mode === 'saturate' ? 1 : 0
  const tbConfig = { rows, cols, saturate }
  const configHash = crypto.createHash('sha256').update(JSON.stringify({ rows, cols, mode })).digest('hex')
  const depFileNames = [
    'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
    'goga_activation_buffer.sv', 'goga_mac_controller.sv',
    'goga_mac_output.sv', 'goga_accelerator.sv',
    'goga_double_buffer_accelerator.sv', 'double_buffer_vec_tb.sv',
  ]
  const depHashes: Record<string, string> = {}
  for (const f of depFileNames) depHashes[f] = fileHash(path.join(rtlDir, f))

  let vectorHash = ''
  try {
    const vecText = emitDoubleBufferVectorFile(runs, mode)
    vectorHash = crypto.createHash('sha256').update(vecText).digest('hex')
  } catch { vectorHash = '(error)' }
  const tbPath = path.join(rtlDir, 'double_buffer_vec_tb.sv')
  let tbSourceHash = '(not found)'
  try { tbSourceHash = crypto.createHash('sha256').update(fs.readFileSync(tbPath, 'utf8')).digest('hex') } catch { /* best effort */ }

  const noSim: DoubleBufVecRtlResultV2 = {
    ran: false, passed: false, output: '', blocker: '', failureKind: 'toolchain-missing',
    runsAttempted: runs.length, rowComparisons: 0, vectorHash, tbSourceHash,
    overlapCycles: 0, depHashes, configHash, tbConfig, tbParams: '',
  }
  const tc = probeRtlToolchain()
  if (!tc.simulatorAvailable) return { ...noSim, blocker: tc.blockerMessage }
  const rtlEnv = buildRtlEnv()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-dblbuf-v2-'))
  try {
    const vecText = emitDoubleBufferVectorFile(runs, mode)
    const vecPath = path.join(tmp, 'double_buffer_vectors.txt')
    fs.writeFileSync(vecPath, vecText)
    const outBin = path.join(tmp, 'double_buffer_vec_tb.vvp')
    const srcFiles = depFileNames.map(f => path.join(rtlDir, f))
    const ivArgs = ['-g2012',
      '-P', `double_buffer_vec_tb.ROWS=${rows}`,
      '-P', `double_buffer_vec_tb.COLS=${cols}`,
      '-P', `double_buffer_vec_tb.SATURATE=${saturate}`,
      '-o', outBin, ...srcFiles]
    try {
      execFileSync('iverilog', ivArgs,
        { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
    } catch (err) {
      return { ...noSim, failureKind: 'compile-error',
        blocker: `RTL double-buffer v2 vec compile failed: ${err instanceof Error ? err.message : String(err)}`,
        vectorHash, tbSourceHash }
    }
    let sim: string
    try {
      sim = execFileSync('vvp', [outBin, `+vectors=${vecPath}`],
        { encoding: 'utf8', timeout: 300_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
    } catch (err: any) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `RTL double-buffer v2 vec simulation error: ${err instanceof Error ? err.message : String(err)}`,
        output: err?.stdout ?? '', vectorHash, tbSourceHash }
    }
    const hasFail = /\b(FAIL|MISMATCH|ERROR)\b/i.test(sim)
    const hasComplete = /DOUBLE_BUFFER_VEC: complete/i.test(sim)
    const passMatch = sim.match(/PASS:\s*DOUBLE_BUFFER_VEC\s+(\d+)\s+runs,\s*(\d+)\s+row-comparisons/i)
    if (!passMatch || hasFail || !hasComplete) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: 'RTL double-buffer v2 vec testbench did not report a valid PASS summary',
        output: sim.trim(), vectorHash, tbSourceHash }
    }
    const reportedRuns = Number(passMatch[1])
    const reportedRows = Number(passMatch[2])
    if (reportedRuns !== runs.length) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `RTL double-buffer v2 vec testbench reported ${reportedRuns} runs but expected ${runs.length}`,
        output: sim.trim(), vectorHash, tbSourceHash }
    }
    const expectedRowComparisons = runs.length * rows
    if (reportedRows !== expectedRowComparisons) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `RTL double-buffer v2 vec testbench reported ${reportedRows} row-comparisons but expected ${expectedRowComparisons}`,
        output: sim.trim(), vectorHash, tbSourceHash }
    }
    // Parse overlap cycles from output: "OVERLAP_CYCLES: N"
    const overlapMatch = sim.match(/OVERLAP_CYCLES:\s*(\d+)/i)
    const overlapCycles = overlapMatch ? Number(overlapMatch[1]) : 0
    const tbParamsMatch = sim.match(/TB_PARAMS:[^\n]*/i)
    const tbParams = tbParamsMatch ? tbParamsMatch[0].trim() : ''
    return {
      ran: true, passed: true, output: sim.trim(), blocker: null, failureKind: null,
      runsAttempted: runs.length, rowComparisons: reportedRows, vectorHash, tbSourceHash,
      overlapCycles, depHashes, configHash, tbConfig, tbParams,
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

/** CP-072: run the double-buffer SW-vs-RTL vector comparison.
 *  NEVER fabricates a pass. */
export function runRtlDoubleBufferVectorComparison(
  runs: Array<{ name: string; W: number[][]; x: number[] }>,
  mode: 'wrap' | 'saturate' = 'wrap',
  rtlDir: string = path.join(__dirname, 'rtl'),
): DoubleBufVecRtlResult {
  const runsAttempted = runs.length
  let vectorHash = ''
  try {
    const vecText = emitDoubleBufferVectorFile(runs, mode)
    vectorHash = crypto.createHash('sha256').update(vecText).digest('hex')
  } catch { vectorHash = '(error)' }
  const tbPath = path.join(rtlDir, 'double_buffer_vec_tb.sv')
  let tbSourceHash = '(not found)'
  try { tbSourceHash = crypto.createHash('sha256').update(fs.readFileSync(tbPath, 'utf8')).digest('hex') } catch { /* best effort */ }
  const noSim: DoubleBufVecRtlResult = {
    ran: false, passed: false, output: '', blocker: '', failureKind: 'toolchain-missing',
    runsAttempted, rowComparisons: 0, vectorHash, tbSourceHash,
  }
  const tc = probeRtlToolchain()
  if (!tc.simulatorAvailable) return { ...noSim, blocker: tc.blockerMessage }
  const rtlEnv = buildRtlEnv()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-dblbuf-vec-'))
  try {
    const vecText = emitDoubleBufferVectorFile(runs, mode)
    const vecPath = path.join(tmp, 'double_buffer_vectors.txt')
    fs.writeFileSync(vecPath, vecText)
    const outBin = path.join(tmp, 'double_buffer_vec_tb.vvp')
    const srcFiles = [
      'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
      'goga_activation_buffer.sv', 'goga_mac_controller.sv',
      'goga_mac_output.sv', 'goga_accelerator.sv',
      'goga_double_buffer_accelerator.sv', 'double_buffer_vec_tb.sv',
    ].map(f => path.join(rtlDir, f))
    try {
      execFileSync('iverilog', ['-g2012', '-o', outBin, ...srcFiles],
        { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
    } catch (err) {
      return { ...noSim, failureKind: 'compile-error',
        blocker: `RTL double-buffer vec compile failed: ${err instanceof Error ? err.message : String(err)}`,
        vectorHash, tbSourceHash }
    }
    let sim: string
    try {
      sim = execFileSync('vvp', [outBin, `+vectors=${vecPath}`],
        { encoding: 'utf8', timeout: 300_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
    } catch (err: any) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `RTL double-buffer vec simulation error: ${err instanceof Error ? err.message : String(err)}`,
        output: err?.stdout ?? '', vectorHash, tbSourceHash }
    }
    const hasFail = /\b(FAIL|MISMATCH|ERROR)\b/i.test(sim)
    const hasComplete = /DOUBLE_BUFFER_VEC: complete/i.test(sim)
    const passMatch = sim.match(/PASS:\s*DOUBLE_BUFFER_VEC\s+(\d+)\s+runs,\s*(\d+)\s+row-comparisons/i)
    if (!passMatch || hasFail || !hasComplete) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: 'RTL double-buffer vec testbench did not report a valid PASS summary',
        output: sim.trim(), vectorHash, tbSourceHash }
    }
    const reportedRuns = Number(passMatch[1])
    const reportedRows = Number(passMatch[2])
    if (reportedRuns !== runs.length) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `RTL double-buffer vec testbench reported ${reportedRuns} runs but expected ${runs.length}`,
        output: sim.trim(), vectorHash, tbSourceHash }
    }
    const rows = runs[0]?.W.length ?? 0
    const expectedRowComparisons = runs.length * rows
    if (reportedRows !== expectedRowComparisons) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `RTL double-buffer vec testbench reported ${reportedRows} row-comparisons but expected ${expectedRowComparisons}`,
        output: sim.trim(), vectorHash, tbSourceHash }
    }
    return {
      ran: true, passed: true, output: sim.trim(), blocker: null, failureKind: null,
      runsAttempted, rowComparisons: reportedRows, vectorHash, tbSourceHash,
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// ── CP-070: Double-buffer RTL simulation ─────────────────────────────────────

export interface DoubleBufRtlResult {
  ran: boolean
  passed: boolean
  output: string
  blocker: string | null
  failureKind: RtlSimFailureKind
  scenariosPassed: number
  perfTotalCycles: number
  tbSourceHash: string
}

export function runRtlDoubleBufComparison(
  rtlDir: string = path.join(__dirname, 'rtl'),
): DoubleBufRtlResult {
  const tbPath = path.join(rtlDir, 'double_buffer_tb.sv')
  let tbSourceHash = '(not found)'
  try { tbSourceHash = crypto.createHash('sha256').update(fs.readFileSync(tbPath, 'utf8')).digest('hex') } catch { /* best effort */ }
  const noSim: DoubleBufRtlResult = {
    ran: false, passed: false, output: '', blocker: '', failureKind: 'toolchain-missing',
    scenariosPassed: 0, perfTotalCycles: 0, tbSourceHash,
  }
  const tc = probeRtlToolchain()
  if (!tc.simulatorAvailable) return { ...noSim, blocker: tc.blockerMessage }
  const rtlEnv = buildRtlEnv()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-dblbuf-'))
  try {
    const outBin = path.join(tmp, 'double_buffer_tb.vvp')
    const srcFiles = [
      'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
      'goga_activation_buffer.sv', 'goga_mac_controller.sv',
      'goga_mac_output.sv', 'goga_accelerator.sv',
      'goga_double_buffer_accelerator.sv', 'double_buffer_tb.sv',
    ].map(f => path.join(rtlDir, f))
    try {
      execFileSync('iverilog', ['-g2012', '-o', outBin, ...srcFiles],
        { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
    } catch (err) {
      return { ...noSim, failureKind: 'compile-error',
        blocker: `RTL double-buffer compile failed: ${err instanceof Error ? err.message : String(err)}` }
    }
    let sim: string
    try {
      sim = execFileSync('vvp', [outBin],
        { encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
    } catch (err: any) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `RTL double-buffer simulation error: ${err instanceof Error ? err.message : String(err)}`,
        output: err?.stdout ?? '' }
    }
    const hasFail = /\bFAIL\b/i.test(sim)
    const hasComplete = /DOUBLE_BUFFER: complete/i.test(sim)
    const passMatch = sim.match(/PASS:\s*DOUBLE_BUFFER\s+(\d+)\s+scenarios/i)
    if (!passMatch || hasFail || !hasComplete) {
      return { ran: true, passed: false, output: sim.trim(),
        blocker: 'RTL double-buffer testbench did not report a valid PASS summary',
        failureKind: 'runtime-error', scenariosPassed: 0, perfTotalCycles: 0, tbSourceHash }
    }
    const scenariosPassed = Number(passMatch[1])
    const perfMatch = sim.match(/PASS S8:.*?total_cycles=(\d+)/i)
    const perfTotalCycles = perfMatch ? Number(perfMatch[1]) : 0
    if (scenariosPassed !== 8) {
      return { ran: true, passed: false, output: sim.trim(),
        blocker: `RTL double-buffer testbench reported ${scenariosPassed} scenarios (expected 8)`,
        failureKind: 'runtime-error', scenariosPassed, perfTotalCycles, tbSourceHash }
    }
    return { ran: true, passed: true, output: sim.trim(), blocker: null,
      failureKind: null, scenariosPassed, perfTotalCycles, tbSourceHash }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

// ── CP-070: Double-buffer Yosys synthesis ────────────────────────────────────

export interface DoubleBufSynthResult {
  ran: boolean
  passed: boolean
  output: string
  blocker: string | null
  failureKind: RtlSimFailureKind
  totalCells: number
  synthScriptHash: string
  rtlSourceHash: string
  dependencyHashes: Record<string, string>
  netlistHash: string
  yosysVersion: string
  exitCode: number
  checkPassed: boolean
  topModule: string
}

export function runYosysDoubleBufSynthesis(
  rtlDir: string = path.join(__dirname, 'rtl'),
): DoubleBufSynthResult {
  const scriptPath = path.join(rtlDir, 'synth_goga_double_buffer.ys')
  const srcPath = path.join(rtlDir, 'goga_double_buffer_accelerator.sv')
  const depFiles = [
    'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
    'goga_activation_buffer.sv', 'goga_mac_controller.sv',
    'goga_mac_output.sv', 'goga_accelerator.sv', 'goga_double_buffer_accelerator.sv',
  ]
  const synthScriptHash = fileHash(scriptPath)
  const rtlSourceHash = fileHash(srcPath)
  const dependencyHashes: Record<string, string> = {}
  for (const f of depFiles) dependencyHashes[f] = fileHash(path.join(rtlDir, f))
  const noSim: DoubleBufSynthResult = {
    ran: false, passed: false, output: '', blocker: '', failureKind: 'toolchain-missing',
    totalCells: 0, synthScriptHash, rtlSourceHash,
    dependencyHashes, netlistHash: '', yosysVersion: '', exitCode: -1,
    checkPassed: false, topModule: '',
  }
  const tc = probeRtlToolchain()
  if (!tc.synthesisAvailable) return { ...noSim, blocker: tc.blockerMessage }
  const rtlEnv = buildRtlEnv()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-dblbuf-synth-'))
  try {
    const srcFiles = [
      'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
      'goga_activation_buffer.sv', 'goga_mac_controller.sv',
      'goga_mac_output.sv', 'goga_accelerator.sv',
      'goga_double_buffer_accelerator.sv', 'synth_goga_double_buffer.ys',
    ]
    for (const f of srcFiles) {
      try { fs.copyFileSync(path.join(rtlDir, f), path.join(tmp, f)) } catch { /* best effort */ }
    }
    let out: string
    let exitCode = 0
    try {
      out = execFileSync('yosys', ['-s', path.join(tmp, 'synth_goga_double_buffer.ys')],
        { encoding: 'utf8', timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv, cwd: tmp })
    } catch (err: any) {
      exitCode = err?.status ?? 1
      const errOut = (err?.stdout ?? '') + (err?.stderr ?? '')
      return { ...noSim, failureKind: 'runtime-error', exitCode,
        blocker: `Yosys double-buffer synthesis failed: ${err instanceof Error ? err.message : String(err)}`,
        output: errOut }
    }
    const netlistPath = path.join(tmp, 'goga_double_buffer_netlist.json')
    const netlistHash = fileHash(netlistPath)
    const hasFail = /\b(error|assert)\b/i.test(out)
    const cellMatches = [...out.matchAll(/(\d+)\s+cells/gi)]
    const totalCells = cellMatches.length > 0 ? Number(cellMatches[cellMatches.length - 1][1]) : 0
    const checkPassed = extractCheckPassed(out)
    const yosysVersion = extractYosysVersion(out)
    const topModule = extractTopModule(out)
    if (hasFail || totalCells === 0) {
      return { ran: true, passed: false, output: out.trim(),
        blocker: 'Yosys double-buffer synthesis reported errors or zero cells',
        failureKind: 'runtime-error', totalCells, synthScriptHash, rtlSourceHash,
        dependencyHashes, netlistHash, yosysVersion, exitCode, checkPassed, topModule }
    }
    return { ran: true, passed: true, output: out.trim(), blocker: null,
      failureKind: null, totalCells, synthScriptHash, rtlSourceHash,
      dependencyHashes, netlistHash, yosysVersion, exitCode, checkPassed, topModule }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

function newId(given?: string): string {
  if (given && given.trim()) return given.trim()
  try { return `machw-${crypto.randomUUID()}` } catch { return `machw-${Date.now()}` }
}

export function buildHardwareEvidence(opts: {
  id?: string; at?: string; vectors?: ComparisonVectorOptions; runSimulation?: boolean; rtlDir?: string
  acceleratorMode?: 'wrap' | 'saturate'
} = {}): HardwareEvidence {
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at))) throw new Error(`invalid timestamp "${opts.at}"`)
  const vectorOptions: Required<ComparisonVectorOptions> = {
    includeOverflow: opts.vectors?.includeOverflow ?? true,
    randomCount: opts.vectors?.randomCount ?? 1000,
    seed: opts.vectors?.seed ?? 0x5A17C0DE,
  }
  const ops = standardComparisonVectors(vectorOptions)
  const model = simulateModel(ops)
  const reference = simulateReference(ops)
  let firstSoftwareMismatch: number | null = null
  for (let i = 0; i < ops.length; i++) {
    if (model[i].acc !== reference[i].acc || model[i].ovf !== reference[i].ovf) { firstSoftwareMismatch = i; break }
  }
  const softwareEquivalent = firstSoftwareMismatch === null

  const toolchain = probeRtlToolchain()
  const rtlDir = opts.rtlDir ?? path.join(__dirname, 'rtl')
  const rtlSourceHashes: Record<string, string> = {}
  for (const name of [
    'goga_mac.sv', 'goga_mac_vec_tb.sv', 'synth_goga_mac.ys', 'synth_goga_mac_array.ys',
    'goga_mac_array.sv', 'goga_mac_array_tb.sv', 'goga_mac_array_vec_tb.sv',
    'goga_weight_buffer.sv', 'goga_activation_buffer.sv', 'goga_mac_controller.sv',
    'goga_mac_output.sv', 'goga_accelerator.sv', 'goga_accelerator_vec_tb.sv',
    'synth_goga_accelerator.ys',
  ]) {
    try {
      const content = fs.readFileSync(path.join(rtlDir, name), 'utf8')
      rtlSourceHashes[name] = crypto.createHash('sha256').update(content).digest('hex')
    } catch { rtlSourceHashes[name] = '(not found)' }
  }
  let rtlRan = false, rtlVerified = false, rtlBlocker: string | null = toolchain.blockerMessage
  if (opts.runSimulation) {
    const sim = runRtlVectorComparison(ops, rtlDir)
    rtlRan = sim.ran; rtlVerified = sim.passed
    rtlBlocker = sim.ran ? (sim.passed ? null : sim.blocker) : sim.blocker
  } else if (toolchain.simulatorAvailable) {
    rtlBlocker = 'a simulator is present but runSimulation was not requested â€” RTL not run in this report'
  }

  const at = (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString()
  const arrayCaseConfig = DEFAULT_ARRAY_CASE_CONFIG
  const arrayCases = standardArrayCases(arrayCaseConfig)
  const arrayEvidence = verifyMacArray(arrayCases, 'wrap', { at })
  const bufferCases = standardBufferCases({ rows: arrayCaseConfig.rows, cols: arrayCaseConfig.cols, randomCount: arrayCaseConfig.randomCount, seed: arrayCaseConfig.seed })
  const bufferEvidence = verifyBuffer(bufferCases, 'wrap', { at })
  const controllerCases = standardControllerCases({ rows: arrayCaseConfig.rows, cols: arrayCaseConfig.cols, randomCount: arrayCaseConfig.randomCount, seed: arrayCaseConfig.seed })
  const controllerEvidence = verifyController(controllerCases, 'wrap', { at })
  const outputCases = standardOutputCases({ rows: arrayCaseConfig.rows, cols: arrayCaseConfig.cols, randomCount: arrayCaseConfig.randomCount, seed: arrayCaseConfig.seed })
  const outputEvidence = verifyOutput(outputCases, 'wrap', { at })
  const acceleratorCases = standardAcceleratorCases({ rows: arrayCaseConfig.rows, cols: arrayCaseConfig.cols, randomCount: arrayCaseConfig.randomCount, seed: arrayCaseConfig.seed })
  const acceleratorMode = opts.acceleratorMode ?? 'wrap'
  const acceleratorEvidence = verifyAccelerator(acceleratorCases, acceleratorMode, { at })

  let arrayRtlEvidence: ArrayRtlSimResult
  if (opts.runSimulation) {
    arrayRtlEvidence = runRtlArrayComparison(arrayCases, 'wrap', rtlDir)
  } else {
    arrayRtlEvidence = {
      ran: false, passed: false, output: '',
      blocker: toolchain.blockerMessage ?? 'runSimulation not requested',
      failureKind: toolchain.simulatorAvailable ? null : 'toolchain-missing',
      casesAttempted: arrayCases.length,
      cyclesCompleted: 0, rowComparisons: 0, vectorHashes: {}, exitStatus: null,
    }
  }

  const pipelineRuns = acceleratorCases.map(c => ({ name: c.name, W: c.W, x: c.x }))
  const pipelineEvidence = runPipelineSequence(pipelineRuns, acceleratorMode, { at })

  // CP-056: tiled MVM — 8×8 matrix split into 4×4 tiles.
  const tiledRows = 8, tiledCols = 8, tiledTileRows = 4
  const tiledRng = (() => { let s = 0xC056_0001 >>> 0; return () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } })()
  const ri8 = () => -128 + Math.floor(tiledRng() * 256)
  const tiledW = Array.from({ length: tiledRows }, () => Array.from({ length: tiledCols }, ri8))
  const tiledX = Array.from({ length: tiledCols }, ri8)
  const tiledMvmEvidence = tiledMvm(tiledW, tiledX, tiledTileRows, acceleratorMode, { at })

  // CP-057: column-tiled MVM — 4×8 matrix split into 4×4 column tiles.
  const colTiledRows = 4, colTiledFullCols = 8, colTiledTileCols = 4
  const colTiledRng = (() => { let s = 0xC057_0001 >>> 0; return () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } })()
  const ri8c = () => -128 + Math.floor(colTiledRng() * 256)
  const colTiledW = Array.from({ length: colTiledRows }, () => Array.from({ length: colTiledFullCols }, ri8c))
  const colTiledX = Array.from({ length: colTiledFullCols }, ri8c)
  const columnTiledMvmEvidence = columnTiledMvm(colTiledW, colTiledX, colTiledTileCols, acceleratorMode, { at })

  // CP-058: row×column tiled MVM — 8×8 matrix split into 4×4 2D tiles.
  const rcRng = (() => { let s = 0xC058_0001 >>> 0; return () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } })()
  const ri8rc = () => -128 + Math.floor(rcRng() * 256)
  const rcW = Array.from({ length: 8 }, () => Array.from({ length: 8 }, ri8rc))
  const rcX = Array.from({ length: 8 }, ri8rc)
  const rowColTiledMvmEvidence = rowColTiledMvm(rcW, rcX, 4, 4, acceleratorMode, { at })

  // CP-059: persistent column-tiled MVM — 4×8 matrix, 4×4 tiles, persistent accumulator.
  const pctRng = (() => { let s = 0xC059_0001 >>> 0; return () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } })()
  const ri8pct = () => -128 + Math.floor(pctRng() * 256)
  const pctW = Array.from({ length: 4 }, () => Array.from({ length: 8 }, ri8pct))
  const pctX = Array.from({ length: 8 }, ri8pct)
  const persistentColTiledMvmEvidence = persistentColTiledMvm(pctW, pctX, 4, acceleratorMode, { at })

  // CP-060: row×column persistent tiled MVM — 8×8 matrix, 4×4 tiles, persistent acc per band.
  const rcpRng = (() => { let s = 0xC060_0001 >>> 0; return () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } })()
  const ri8rcp = () => -128 + Math.floor(rcpRng() * 256)
  const rcpW = Array.from({ length: 8 }, () => Array.from({ length: 8 }, ri8rcp))
  const rcpX = Array.from({ length: 8 }, ri8rcp)
  const rowColPersistentMvmEvidence = rowColPersistentMvm(rcpW, rcpX, 4, 4, acceleratorMode, { at })

  // CP-064: combined 2D tiled MVM — 8×8 matrix, 4×4 tiles, with tile-dispatch execution trace.
  const c2dRng = (() => { let s = 0xC064_0001 >>> 0; return () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } })()
  const ri8c2d = () => -128 + Math.floor(c2dRng() * 256)
  const c2dW = Array.from({ length: 8 }, () => Array.from({ length: 8 }, ri8c2d))
  const c2dX = Array.from({ length: 8 }, ri8c2d)
  const combined2dTiledMvmEvidence = combined2dTiledMvm(c2dW, c2dX, 4, 4, acceleratorMode, { at })

  const evidence: HardwareEvidence = {
    id: newId(opts.id),
    at,
    harnessVersion: HARDWARE_HARNESS_VERSION,
    cycleCount: ops.length,
    vectorOptions,
    softwareEquivalent,
    firstSoftwareMismatch,
    toolchain,
    rtlSourceHashes,
    rtlRan,
    rtlVerified,
    rtlBlocker,
    prerequisites: rtlPrerequisites(opts.rtlDir ? opts.rtlDir : undefined),
    synthesis: synthesisPlan(opts.rtlDir ? opts.rtlDir : undefined),
    arrayEvidence,
    arrayCaseConfig,
    arrayRtlEvidence,
    bufferEvidence,
    controllerEvidence,
    outputEvidence,
    acceleratorEvidence,
    acceleratorRtlEvidence: opts.runSimulation
      ? runRtlAcceleratorComparison(acceleratorCases, acceleratorMode, rtlDir)
      : {
          ran: false, passed: false, output: '',
          blocker: toolchain.blockerMessage ?? 'runSimulation not requested',
          failureKind: toolchain.simulatorAvailable ? null : 'toolchain-missing',
          casesAttempted: acceleratorCases.length,
          cyclesCompleted: 0, rowComparisons: 0,
          vectorHashes: (() => {
            const vh: Record<string, string> = {}
            for (const c of acceleratorCases) {
              try {
                const t = emitAcceleratorVectorFile([c], acceleratorMode)
                vh[c.name] = crypto.createHash('sha256').update(t).digest('hex')
              } catch { vh[c.name] = '(error)' }
            }
            return vh
          })(),
          exitStatus: null,
        },
    throughputEvidence: buildThroughputReport(acceleratorCases, { at }),
    acceleratorMode,
    pipelineEvidence,
    tiledMvmEvidence,
    columnTiledMvmEvidence,
    rowColTiledMvmEvidence,
    persistentColTiledMvmEvidence,
    rowColPersistentMvmEvidence,
    accRetainRtlEvidence: opts.runSimulation
      ? runRtlAccRetainComparison(rtlDir)
      : (() => {
          const tbPath = path.join(rtlDir, 'scen_i_retain_tb.sv')
          let tbSourceHash = '(not found)'
          try { tbSourceHash = crypto.createHash('sha256').update(fs.readFileSync(tbPath, 'utf8')).digest('hex') } catch { /* best effort */ }
          return {
            ran: false, passed: false, output: '',
            blocker: toolchain.simulatorAvailable ? 'runSimulation not requested' : toolchain.blockerMessage,
            failureKind: toolchain.simulatorAvailable ? null : 'toolchain-missing',
            scenariosPassed: [], scenariosCount: 0, tbSourceHash,
          }
        })(),
    accRetainScenIIEvidence: opts.runSimulation
      ? runRtlAccRetainScenIIComparison(rtlDir)
      : (() => {
          const tbPath = path.join(rtlDir, 'scen_ii_reset_tb.sv')
          let tbSourceHash = '(not found)'
          try { tbSourceHash = crypto.createHash('sha256').update(fs.readFileSync(tbPath, 'utf8')).digest('hex') } catch { /* best effort */ }
          return {
            ran: false, passed: false, output: '',
            blocker: toolchain.simulatorAvailable ? 'runSimulation not requested' : toolchain.blockerMessage,
            failureKind: toolchain.simulatorAvailable ? null : 'toolchain-missing',
            scenariosPassed: [], scenariosCount: 0, tbSourceHash,
          }
        })(),
    combined2dTiledMvmEvidence,
    tileDispatchRtlEvidence: opts.runSimulation
      ? runRtlTileDispatchComparison(rtlDir)
      : (() => {
          const tbPath = path.join(rtlDir, 'tile_dispatch_tb.sv')
          let tbSourceHash = '(not found)'
          try { tbSourceHash = crypto.createHash('sha256').update(fs.readFileSync(tbPath, 'utf8')).digest('hex') } catch { /* best effort */ }
          return {
            ran: false, passed: false, output: '',
            blocker: toolchain.simulatorAvailable ? 'runSimulation not requested' : toolchain.blockerMessage,
            failureKind: toolchain.simulatorAvailable ? null : 'toolchain-missing',
            testsPassed: 0, tilesRun: 0, tbSourceHash,
          } as TileDispatchRtlResult
        })(),
    tileDispatchSynthEvidence: opts.runSimulation
      ? runYosysTileDispatchSynthesis(rtlDir)
      : (() => {
          const scriptPath = path.join(rtlDir, 'synth_goga_tile_dispatch.ys')
          const srcPath = path.join(rtlDir, 'goga_tile_dispatch.sv')
          let synthScriptHash = '(not found)'
          let rtlSourceHash = '(not found)'
          try { synthScriptHash = crypto.createHash('sha256').update(fs.readFileSync(scriptPath, 'utf8')).digest('hex') } catch { /* best effort */ }
          try { rtlSourceHash = crypto.createHash('sha256').update(fs.readFileSync(srcPath, 'utf8')).digest('hex') } catch { /* best effort */ }
          const depFiles = [
            'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
            'goga_activation_buffer.sv', 'goga_mac_controller.sv',
            'goga_mac_output.sv', 'goga_accelerator.sv', 'goga_tile_dispatch.sv',
          ]
          const dependencyHashes: Record<string, string> = {}
          for (const f of depFiles) dependencyHashes[f] = fileHash(path.join(rtlDir, f))
          return {
            ran: false, passed: false, output: '',
            blocker: toolchain.synthesisAvailable ? 'runSimulation not requested' : toolchain.blockerMessage,
            failureKind: toolchain.synthesisAvailable ? null : 'toolchain-missing',
            totalCells: 0, synthScriptHash, rtlSourceHash,
            dependencyHashes, netlistHash: '', yosysVersion: '', exitCode: -1,
            checkPassed: false, topModule: '', parameters: {},
          } as TileDispatchSynthResult
        })(),
    acceleratorSynthEvidence: opts.runSimulation
      ? runYosysAcceleratorSynthesis(0, rtlDir)
      : (() => {
          const scriptPath = path.join(rtlDir, 'synth_goga_accelerator.ys')
          const srcPath = path.join(rtlDir, 'goga_accelerator.sv')
          let synthScriptHash = '(not found)'
          let rtlSourceHash = '(not found)'
          try { synthScriptHash = crypto.createHash('sha256').update(fs.readFileSync(scriptPath, 'utf8')).digest('hex') } catch { /* best effort */ }
          try { rtlSourceHash = crypto.createHash('sha256').update(fs.readFileSync(srcPath, 'utf8')).digest('hex') } catch { /* best effort */ }
          const depFiles0 = [
            'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
            'goga_activation_buffer.sv', 'goga_mac_controller.sv',
            'goga_mac_output.sv', 'goga_accelerator.sv',
          ]
          const dependencyHashes0: Record<string, string> = {}
          for (const f of depFiles0) dependencyHashes0[f] = fileHash(path.join(rtlDir, f))
          return {
            ran: false, passed: false, output: '',
            blocker: toolchain.synthesisAvailable ? 'runSimulation not requested' : toolchain.blockerMessage,
            failureKind: toolchain.synthesisAvailable ? null : 'toolchain-missing',
            saturate: 0 as 0 | 1, totalCells: 0, synthScriptHash, rtlSourceHash,
            dependencyHashes: dependencyHashes0, netlistHash: '', yosysVersion: '', exitCode: -1,
            checkPassed: false, topModule: '', parameters: { SATURATE: 0 },
          } as AcceleratorSynthResult
        })(),
    acceleratorSynthSatEvidence: opts.runSimulation
      ? runYosysAcceleratorSynthesis(1, rtlDir)
      : (() => {
          const scriptPath = path.join(rtlDir, 'synth_goga_accelerator_sat.ys')
          const srcPath = path.join(rtlDir, 'goga_accelerator.sv')
          let synthScriptHash = '(not found)'
          let rtlSourceHash = '(not found)'
          try { synthScriptHash = crypto.createHash('sha256').update(fs.readFileSync(scriptPath, 'utf8')).digest('hex') } catch { /* best effort */ }
          try { rtlSourceHash = crypto.createHash('sha256').update(fs.readFileSync(srcPath, 'utf8')).digest('hex') } catch { /* best effort */ }
          const depFiles1 = [
            'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
            'goga_activation_buffer.sv', 'goga_mac_controller.sv',
            'goga_mac_output.sv', 'goga_accelerator.sv',
          ]
          const dependencyHashes1: Record<string, string> = {}
          for (const f of depFiles1) dependencyHashes1[f] = fileHash(path.join(rtlDir, f))
          return {
            ran: false, passed: false, output: '',
            blocker: toolchain.synthesisAvailable ? 'runSimulation not requested' : toolchain.blockerMessage,
            failureKind: toolchain.synthesisAvailable ? null : 'toolchain-missing',
            saturate: 1 as 0 | 1, totalCells: 0, synthScriptHash, rtlSourceHash,
            dependencyHashes: dependencyHashes1, netlistHash: '', yosysVersion: '', exitCode: -1,
            checkPassed: false, topModule: '', parameters: { SATURATE: 1 },
          } as AcceleratorSynthResult
        })(),
    tileDispatchV2RtlEvidence: opts.runSimulation
      ? runRtlTileDispatchV2Comparison(rtlDir)
      : (() => {
          const tbPath = path.join(rtlDir, 'tile_dispatch_v2_tb.sv')
          let tbSourceHash = '(not found)'
          try { tbSourceHash = crypto.createHash('sha256').update(fs.readFileSync(tbPath, 'utf8')).digest('hex') } catch { /* best effort */ }
          return {
            ran: false, passed: false, output: '',
            blocker: toolchain.simulatorAvailable ? 'runSimulation not requested' : toolchain.blockerMessage,
            failureKind: toolchain.simulatorAvailable ? null : 'toolchain-missing',
            scenariosPassed: 0, tbSourceHash,
          } as TileDispatchV2RtlResult
        })(),
    doubleBufRtlEvidence: opts.runSimulation
      ? runRtlDoubleBufComparison(rtlDir)
      : (() => {
          const tbPath = path.join(rtlDir, 'double_buffer_tb.sv')
          let tbSourceHash = '(not found)'
          try { tbSourceHash = crypto.createHash('sha256').update(fs.readFileSync(tbPath, 'utf8')).digest('hex') } catch { /* best effort */ }
          return {
            ran: false, passed: false, output: '',
            blocker: toolchain.simulatorAvailable ? 'runSimulation not requested' : toolchain.blockerMessage,
            failureKind: toolchain.simulatorAvailable ? null : 'toolchain-missing',
            scenariosPassed: 0, perfTotalCycles: 0, tbSourceHash,
          } as DoubleBufRtlResult
        })(),
    doubleBufSynthEvidence: opts.runSimulation
      ? runYosysDoubleBufSynthesis(rtlDir)
      : (() => {
          const depFiles = [
            'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
            'goga_activation_buffer.sv', 'goga_mac_controller.sv',
            'goga_mac_output.sv', 'goga_accelerator.sv', 'goga_double_buffer_accelerator.sv',
          ]
          const dependencyHashes: Record<string, string> = {}
          for (const f of depFiles) dependencyHashes[f] = fileHash(path.join(rtlDir, f))
          return {
            ran: false, passed: false, output: '',
            blocker: toolchain.synthesisAvailable ? 'runSimulation not requested' : toolchain.blockerMessage,
            failureKind: toolchain.synthesisAvailable ? null : 'toolchain-missing',
            totalCells: 0,
            synthScriptHash: fileHash(path.join(rtlDir, 'synth_goga_double_buffer.ys')),
            rtlSourceHash: fileHash(path.join(rtlDir, 'goga_double_buffer_accelerator.sv')),
            dependencyHashes, netlistHash: '', yosysVersion: '', exitCode: -1,
            checkPassed: false, topModule: '',
          } as DoubleBufSynthResult
        })(),
    doubleBufSwEvidence: (() => {
      const dbRuns = acceleratorCases.map(c => ({ name: c.name, W: c.W, x: c.x }))
      return doubleBufferMvm(dbRuns, acceleratorMode, { at })
    })(),
    doubleBufVecRtlEvidence: opts.runSimulation
      ? runRtlDoubleBufferVectorComparison(
          acceleratorCases.map(c => ({ name: c.name, W: c.W, x: c.x })),
          acceleratorMode, rtlDir)
      : (() => {
          const dbRuns = acceleratorCases.map(c => ({ name: c.name, W: c.W, x: c.x }))
          let vectorHash = ''
          try {
            const vecText = emitDoubleBufferVectorFile(dbRuns, acceleratorMode)
            vectorHash = crypto.createHash('sha256').update(vecText).digest('hex')
          } catch { vectorHash = '(error)' }
          const tbPath = path.join(rtlDir, 'double_buffer_vec_tb.sv')
          let tbSourceHash = '(not found)'
          try { tbSourceHash = crypto.createHash('sha256').update(fs.readFileSync(tbPath, 'utf8')).digest('hex') } catch { /* best effort */ }
          return {
            ran: false, passed: false, output: '',
            blocker: toolchain.simulatorAvailable ? 'runSimulation not requested' : toolchain.blockerMessage,
            failureKind: toolchain.simulatorAvailable ? null : 'toolchain-missing',
            runsAttempted: dbRuns.length, rowComparisons: 0, vectorHash, tbSourceHash,
          } as DoubleBufVecRtlResult
        })(),
    doubleBufVecRtlV2Evidence: opts.runSimulation
      ? runRtlDoubleBufferVectorComparisonV2(
          acceleratorCases.map(c => ({ name: c.name, W: c.W, x: c.x })),
          acceleratorMode, rtlDir)
      : (() => {
          const dbRuns = acceleratorCases.map(c => ({ name: c.name, W: c.W, x: c.x }))
          const rows = dbRuns[0]?.W.length ?? 4
          const cols = dbRuns[0]?.x.length ?? 4
          const saturate: 0 | 1 = acceleratorMode === 'saturate' ? 1 : 0
          let vectorHash = ''
          try {
            const vecText = emitDoubleBufferVectorFile(dbRuns, acceleratorMode)
            vectorHash = crypto.createHash('sha256').update(vecText).digest('hex')
          } catch { vectorHash = '(error)' }
          const tbPath = path.join(rtlDir, 'double_buffer_vec_tb.sv')
          let tbSourceHash = '(not found)'
          try { tbSourceHash = crypto.createHash('sha256').update(fs.readFileSync(tbPath, 'utf8')).digest('hex') } catch { /* best effort */ }
          const depFileNames = [
            'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
            'goga_activation_buffer.sv', 'goga_mac_controller.sv',
            'goga_mac_output.sv', 'goga_accelerator.sv',
            'goga_double_buffer_accelerator.sv', 'double_buffer_vec_tb.sv',
          ]
          const depHashes: Record<string, string> = {}
          for (const f of depFileNames) depHashes[f] = fileHash(path.join(rtlDir, f))
          const configHash = crypto.createHash('sha256').update(JSON.stringify({ rows, cols, mode: acceleratorMode })).digest('hex')
          return {
            ran: false, passed: false, output: '',
            blocker: toolchain.simulatorAvailable ? 'runSimulation not requested' : toolchain.blockerMessage,
            failureKind: toolchain.simulatorAvailable ? null : 'toolchain-missing',
            runsAttempted: dbRuns.length, rowComparisons: 0, vectorHash, tbSourceHash,
            overlapCycles: 0, depHashes, configHash, tbConfig: { rows, cols, saturate }, tbParams: '',
          } as DoubleBufVecRtlResultV2
        })(),
    multiDimRtlEvidence: opts.runSimulation
      ? runRtlDoubleBufferMultiDim([
          { rows: 4, cols: 4, mode: 'wrap',     runs: acceleratorCases.map(c => ({ name: c.name, W: c.W, x: c.x })) },
          { rows: 2, cols: 3, mode: 'wrap',     runs: acceleratorCases.slice(0, 3).map((c, i) => ({ name: `r${i}`, W: c.W.slice(0,2).map(r=>r.slice(0,3)), x: c.x.slice(0,3) })) },
          { rows: 3, cols: 2, mode: 'wrap',     runs: acceleratorCases.slice(0, 3).map((c, i) => ({ name: `r${i}`, W: c.W.slice(0,3).map(r=>r.slice(0,2)), x: c.x.slice(0,2) })) },
          { rows: 4, cols: 4, mode: 'saturate', runs: acceleratorCases.map(c => ({ name: c.name, W: c.W, x: c.x })) },
        ], rtlDir)
      : { runs: [], allPassed: false, anyRan: false, rejectedDims: [] },
    csDbEvidence: clockSteppedDoubleBufferMvm(
      acceleratorCases.map(c => ({ name: c.name, W: c.W, x: c.x })),
      acceleratorMode, { at }),
    csDbVecRtlEvidence: opts.runSimulation
      ? runRtlCsDbVectorComparison(
          acceleratorCases.map(c => ({ name: c.name, W: c.W, x: c.x })),
          acceleratorMode, rtlDir)
      : (() => {
          const csDbRuns = acceleratorCases.map(c => ({ name: c.name, W: c.W, x: c.x }))
          const rows = csDbRuns[0]?.W.length ?? 4
          const cols = csDbRuns[0]?.x.length ?? 4
          const saturate: 0 | 1 = acceleratorMode === 'saturate' ? 1 : 0
          let vectorHash = ''
          try {
            const vecText = emitCsDbVectorFile(csDbRuns, acceleratorMode)
            vectorHash = crypto.createHash('sha256').update(vecText).digest('hex')
          } catch { vectorHash = '(error)' }
          const tbPath = path.join(rtlDir, 'double_buffer_vec_tb.sv')
          let tbSourceHash = '(not found)'
          try { tbSourceHash = crypto.createHash('sha256').update(fs.readFileSync(tbPath, 'utf8')).digest('hex') } catch { /* best effort */ }
          const configHash = crypto.createHash('sha256').update(JSON.stringify({ rows, cols, mode: acceleratorMode })).digest('hex')
          return {
            ran: false, passed: false, output: '',
            blocker: toolchain.simulatorAvailable ? 'runSimulation not requested' : toolchain.blockerMessage,
            failureKind: toolchain.simulatorAvailable ? null : 'toolchain-missing',
            runsAttempted: csDbRuns.length, rowComparisons: 0, vectorHash, tbSourceHash,
            overlapCycles: 0, configHash, tbConfig: { rows, cols, saturate },
          } as CsDbVecRtlResult
        })(),
    csDbMultiDimRtlEvidence: opts.runSimulation
      ? runRtlCsDbMultiDim([
          { rows: 4, cols: 4, mode: 'wrap',     runs: acceleratorCases.map(c => ({ name: c.name, W: c.W, x: c.x })) },
          { rows: 2, cols: 3, mode: 'wrap',     runs: acceleratorCases.slice(0, 3).map((c, i) => ({ name: `r${i}`, W: c.W.slice(0,2).map(r=>r.slice(0,3)), x: c.x.slice(0,3) })) },
          { rows: 3, cols: 2, mode: 'wrap',     runs: acceleratorCases.slice(0, 3).map((c, i) => ({ name: `r${i}`, W: c.W.slice(0,3).map(r=>r.slice(0,2)), x: c.x.slice(0,2) })) },
          { rows: 4, cols: 4, mode: 'saturate', runs: acceleratorCases.map(c => ({ name: c.name, W: c.W, x: c.x })) },
        ], rtlDir)
      : { runs: [], allPassed: false, anyRan: false, rejectedDims: [] },
    csDbSynthEvidence: opts.runSimulation
      ? runYosysDoubleBufSynthesis(rtlDir)
      : (() => {
          const depFiles = [
            'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
            'goga_activation_buffer.sv', 'goga_mac_controller.sv',
            'goga_mac_output.sv', 'goga_accelerator.sv', 'goga_double_buffer_accelerator.sv',
          ]
          const dependencyHashes: Record<string, string> = {}
          for (const f of depFiles) dependencyHashes[f] = fileHash(path.join(rtlDir, f))
          return {
            ran: false, passed: false, output: '',
            blocker: toolchain.synthesisAvailable ? 'runSimulation not requested' : toolchain.blockerMessage,
            failureKind: toolchain.synthesisAvailable ? null : 'toolchain-missing',
            totalCells: 0,
            synthScriptHash: fileHash(path.join(rtlDir, 'synth_goga_double_buffer.ys')),
            rtlSourceHash: fileHash(path.join(rtlDir, 'goga_double_buffer_accelerator.sv')),
            dependencyHashes, netlistHash: '', yosysVersion: '', exitCode: -1,
            checkPassed: false, topModule: '',
          } as DoubleBufSynthResult
        })(),
    csDbGlEvidence: opts.runSimulation
      ? runRtlCsDbGlComparison(
          acceleratorCases.map(c => ({ name: c.name, W: c.W, x: c.x })),
          acceleratorMode, rtlDir)
      : (() => {
          const csDbRuns = acceleratorCases.map(c => ({ name: c.name, W: c.W, x: c.x }))
          let vectorHash = ''
          try {
            const vecText = emitCsDbVectorFile(csDbRuns, acceleratorMode)
            vectorHash = crypto.createHash('sha256').update(vecText).digest('hex')
          } catch { vectorHash = '(error)' }
          return {
            ran: false, passed: false, output: '',
            blocker: (toolchain.synthesisAvailable && toolchain.simulatorAvailable) ? 'runSimulation not requested' : toolchain.blockerMessage,
            failureKind: (toolchain.synthesisAvailable && toolchain.simulatorAvailable) ? null : 'toolchain-missing',
            runsAttempted: csDbRuns.length, rowComparisons: 0, vectorHash,
            glNetlistHash: '', synthScriptHash: fileHash(path.join(rtlDir, 'synth_goga_double_buffer_gl.ys')),
            overlapCycles: 0,
          } as CsDbGlResult
        })(),
    csDbGlMultiDimEvidence: opts.runSimulation
      ? runRtlCsDbGlMultiDim([
          { rows: 4, cols: 4, mode: 'wrap',     runs: acceleratorCases.map(c => ({ name: c.name, W: c.W, x: c.x })) },
          { rows: 2, cols: 3, mode: 'wrap',     runs: acceleratorCases.slice(0, 3).map((c, i) => ({ name: `r${i}`, W: c.W.slice(0,2).map(r=>r.slice(0,3)), x: c.x.slice(0,3) })) },
          { rows: 3, cols: 2, mode: 'wrap',     runs: acceleratorCases.slice(0, 3).map((c, i) => ({ name: `r${i}`, W: c.W.slice(0,3).map(r=>r.slice(0,2)), x: c.x.slice(0,2) })) },
          { rows: 4, cols: 4, mode: 'saturate', runs: acceleratorCases.map(c => ({ name: c.name, W: c.W, x: c.x })) },
        ], rtlDir)
      : { runs: [], allPassed: false, anyRan: false, rejectedDims: [] },
    csDbGlSynthEvidence: opts.runSimulation
      ? runRtlCsDbGlSynth([
          { rows: 4, cols: 4, mode: 'wrap' },
          { rows: 2, cols: 3, mode: 'wrap' },
          { rows: 3, cols: 2, mode: 'wrap' },
          { rows: 4, cols: 4, mode: 'saturate' },
          { rows: 2, cols: 3, mode: 'saturate' },
          { rows: 3, cols: 2, mode: 'saturate' },
        ], rtlDir)
      : { runs: [], allPassed: false, anyRan: false, rejectedDims: [], allConfigsPresent: false, missingConfigs: CSDB_GL_SYNTH_EXPECTED_CONFIGS.map(c => `${c.rows}x${c.cols}x${c.mode}`) },
    fingerprint: '',
  }
  evidence.fingerprint = computeHardwareFingerprint(evidence)
  return evidence
}

export function computeHardwareFingerprint(e: HardwareEvidence): string {
  return exactHash({
    harnessVersion: e.harnessVersion,
    cycleCount: e.cycleCount,
    vectorOptions: e.vectorOptions,
    softwareEquivalent: e.softwareEquivalent,
    firstSoftwareMismatch: e.firstSoftwareMismatch,
    simulatorAvailable: e.toolchain.simulatorAvailable,
    synthesisAvailable: e.toolchain.synthesisAvailable,
    toolVersions: e.toolchain.probes.map(p => ({ name: p.name, version: p.version })),
    rtlSourceHashes: e.rtlSourceHashes,
    rtlRan: e.rtlRan,
    rtlVerified: e.rtlVerified,
    arrayCaseConfig: e.arrayCaseConfig,
    // Bind full array evidence content â€” not the stored sub-fingerprint.
    arrayEvidenceContent: {
      modelVersion: e.arrayEvidence.modelVersion,
      mode: e.arrayEvidence.mode,
      allMatch: e.arrayEvidence.allMatch,
      cases: e.arrayEvidence.cases.map(c => ({
        name: c.name, rows: c.rows, cols: c.cols,
        model: c.model, reference: c.reference,
        allRowsMatch: c.allRowsMatch, firstMismatchRow: c.firstMismatchRow,
        rowSteps: c.rowSteps,
      })),
    },
    arrayRtlRan: e.arrayRtlEvidence.ran,
    arrayRtlPassed: e.arrayRtlEvidence.passed,
    arrayRtlCasesAttempted: e.arrayRtlEvidence.casesAttempted,
    // CP-045: bind full accelerator RTL evidence.
    acceleratorRtlRan: e.acceleratorRtlEvidence.ran,
    acceleratorRtlPassed: e.acceleratorRtlEvidence.passed,
    acceleratorRtlCasesAttempted: e.acceleratorRtlEvidence.casesAttempted,
    acceleratorRtlCyclesCompleted: e.acceleratorRtlEvidence.cyclesCompleted,
    acceleratorRtlRowComparisons: e.acceleratorRtlEvidence.rowComparisons,
    acceleratorRtlVectorHashes: e.acceleratorRtlEvidence.vectorHashes,
    // CP-041: bind full buffer evidence content.
    bufferEvidenceContent: {
      modelVersion: e.bufferEvidence.modelVersion,
      mode: e.bufferEvidence.mode,
      allMatch: e.bufferEvidence.allMatch,
      cases: e.bufferEvidence.cases.map(c => ({
        name: c.name, rows: c.rows, cols: c.cols,
        model: c.model, reference: c.reference,
        allRowsMatch: c.allRowsMatch, firstMismatchRow: c.firstMismatchRow,
        steps: c.steps,
      })),
    },
    // CP-042: bind full controller evidence content.
    controllerEvidenceContent: {
      modelVersion: e.controllerEvidence.modelVersion,
      mode: e.controllerEvidence.mode,
      allMatch: e.controllerEvidence.allMatch,
      cases: e.controllerEvidence.cases.map(c => ({
        name: c.name, rows: c.rows, cols: c.cols,
        finalAcc: c.finalAcc, referenceAcc: c.referenceAcc,
        allRowsMatch: c.allRowsMatch, firstMismatchRow: c.firstMismatchRow,
        loadingCycles: c.loadingCycles, computeCycles: c.computeCycles,
        completionCycle: c.completionCycle, transitions: c.transitions,
      })),
    },
    // CP-043: bind output evidence content.
    outputEvidenceContent: {
      modelVersion: e.outputEvidence.modelVersion,
      mode: e.outputEvidence.mode,
      allMatch: e.outputEvidence.allMatch,
      cases: e.outputEvidence.cases.map(c => ({
        name: c.name, rows: c.rows, cols: c.cols,
        outputValid: c.outputValid, validAtCycle: c.validAtCycle,
        completionCycle: c.completionCycle, finalAcc: c.finalAcc,
        referenceAcc: c.referenceAcc, allRowsMatch: c.allRowsMatch,
      })),
    },
    // CP-043/CP-048: bind accelerator evidence content including outputChecksum.
    acceleratorEvidenceContent: {
      modelVersion: e.acceleratorEvidence.modelVersion,
      mode: e.acceleratorEvidence.mode,
      allMatch: e.acceleratorEvidence.allMatch,
      outputChecksum: e.acceleratorEvidence.outputChecksum,
      cases: e.acceleratorEvidence.cases.map(c => ({
        name: c.name, rows: c.rows, cols: c.cols,
        finalAcc: c.finalAcc, referenceAcc: c.referenceAcc,
        overflowFlags: c.overflowFlags,
        outputValid: c.outputValid, validAtCycle: c.validAtCycle,
        completionCycle: c.completionCycle, allRowsMatch: c.allRowsMatch,
      })),
    },
    // CP-054: bind accelerator overflow mode.
    acceleratorMode: e.acceleratorMode,
    // CP-056: bind tiled MVM evidence.
    tiledMvmEvidenceContent: {
      modelVersion: e.tiledMvmEvidence.modelVersion,
      mode: e.tiledMvmEvidence.mode,
      fullRows: e.tiledMvmEvidence.fullRows,
      cols: e.tiledMvmEvidence.cols,
      tileRows: e.tiledMvmEvidence.tileRows,
      numTiles: e.tiledMvmEvidence.numTiles,
      W: e.tiledMvmEvidence.W,
      x: e.tiledMvmEvidence.x,
      allMatch: e.tiledMvmEvidence.allMatch,
      sequenceChecksum: e.tiledMvmEvidence.sequenceChecksum,
      tiles: e.tiledMvmEvidence.tiles.map(t => ({
        tileIndex: t.tileIndex, rowStart: t.rowStart, rowEnd: t.rowEnd,
        tileRows: t.tileRows,
        W: t.W,
        finalAcc: t.finalAcc, referenceAcc: t.referenceAcc,
        overflowFlags: t.overflowFlags, allRowsMatch: t.allRowsMatch,
        completionCycle: t.completionCycle,
      })),
      fullAcc: e.tiledMvmEvidence.fullAcc,
      fullReferenceAcc: e.tiledMvmEvidence.fullReferenceAcc,
    },
    // CP-057: bind column-tiled MVM evidence.
    columnTiledMvmEvidenceContent: {
      modelVersion: e.columnTiledMvmEvidence.modelVersion,
      mode: e.columnTiledMvmEvidence.mode,
      rows: e.columnTiledMvmEvidence.rows,
      fullCols: e.columnTiledMvmEvidence.fullCols,
      tileCols: e.columnTiledMvmEvidence.tileCols,
      numTiles: e.columnTiledMvmEvidence.numTiles,
      W: e.columnTiledMvmEvidence.W,
      x: e.columnTiledMvmEvidence.x,
      allMatch: e.columnTiledMvmEvidence.allMatch,
      sequenceChecksum: e.columnTiledMvmEvidence.sequenceChecksum,
      tiles: e.columnTiledMvmEvidence.tiles.map(t => ({
        tileIndex: t.tileIndex, colStart: t.colStart, colEnd: t.colEnd,
        tileCols: t.tileCols,
        W: t.W, x: t.x,
        partialAcc: t.partialAcc, referencePartialAcc: t.referencePartialAcc,
        overflowFlags: t.overflowFlags, allRowsMatch: t.allRowsMatch,
        completionCycle: t.completionCycle,
      })),
      fullAcc: e.columnTiledMvmEvidence.fullAcc,
      fullReferenceAcc: e.columnTiledMvmEvidence.fullReferenceAcc,
    },
    // CP-060: bind row×column persistent tiled MVM evidence.
    rowColPersistentMvmEvidenceContent: {
      modelVersion: e.rowColPersistentMvmEvidence.modelVersion,
      mode: e.rowColPersistentMvmEvidence.mode,
      fullRows: e.rowColPersistentMvmEvidence.fullRows,
      fullCols: e.rowColPersistentMvmEvidence.fullCols,
      tileRows: e.rowColPersistentMvmEvidence.tileRows,
      tileCols: e.rowColPersistentMvmEvidence.tileCols,
      numRowBands: e.rowColPersistentMvmEvidence.numRowBands,
      numColTiles: e.rowColPersistentMvmEvidence.numColTiles,
      numTiles: e.rowColPersistentMvmEvidence.numTiles,
      W: e.rowColPersistentMvmEvidence.W,
      x: e.rowColPersistentMvmEvidence.x,
      allMatch: e.rowColPersistentMvmEvidence.allMatch,
      sequenceChecksum: e.rowColPersistentMvmEvidence.sequenceChecksum,
      tiles: e.rowColPersistentMvmEvidence.tiles.map(t => ({
        tileIndex: t.tileIndex, rowBandIndex: t.rowBandIndex, colTileIndex: t.colTileIndex,
        rowStart: t.rowStart, rowEnd: t.rowEnd, colStart: t.colStart, colEnd: t.colEnd,
        actualTileRows: t.actualTileRows, actualTileCols: t.actualTileCols,
        W: t.W, x: t.x,
        accAfterTile: t.accAfterTile, tileContrib: t.tileContrib,
        referenceContrib: t.referenceContrib,
        overflowFlags: t.overflowFlags, allRowsMatch: t.allRowsMatch,
        completionCycle: t.completionCycle,
      })),
      fullAcc: e.rowColPersistentMvmEvidence.fullAcc,
      fullReferenceAcc: e.rowColPersistentMvmEvidence.fullReferenceAcc,
    },
    // CP-061/CP-063: bind acc_retain RTL evidence.
    accRetainRtlRan: e.accRetainRtlEvidence.ran,
    accRetainRtlPassed: e.accRetainRtlEvidence.passed,
    accRetainRtlScenariosPassed: e.accRetainRtlEvidence.scenariosPassed,
    accRetainRtlScenariosCount: e.accRetainRtlEvidence.scenariosCount,
    accRetainRtlTbSourceHash: e.accRetainRtlEvidence.tbSourceHash,
    // CP-062/CP-063: bind acc_retain Scenario II RTL evidence.
    accRetainScenIIRan: e.accRetainScenIIEvidence.ran,
    accRetainScenIIPassed: e.accRetainScenIIEvidence.passed,
    accRetainScenIIScenariosPassed: e.accRetainScenIIEvidence.scenariosPassed,
    accRetainScenIIScenariosCount: e.accRetainScenIIEvidence.scenariosCount,
    accRetainScenIITbSourceHash: e.accRetainScenIIEvidence.tbSourceHash,
    // CP-064: bind combined 2D tiled MVM evidence.
    combined2dTiledMvmEvidenceContent: {
      modelVersion: e.combined2dTiledMvmEvidence.modelVersion,
      mode: e.combined2dTiledMvmEvidence.mode,
      fullRows: e.combined2dTiledMvmEvidence.fullRows,
      fullCols: e.combined2dTiledMvmEvidence.fullCols,
      tileRows: e.combined2dTiledMvmEvidence.tileRows,
      tileCols: e.combined2dTiledMvmEvidence.tileCols,
      numRowBands: e.combined2dTiledMvmEvidence.numRowBands,
      numColTiles: e.combined2dTiledMvmEvidence.numColTiles,
      numTiles: e.combined2dTiledMvmEvidence.numTiles,
      W: e.combined2dTiledMvmEvidence.W,
      x: e.combined2dTiledMvmEvidence.x,
      allMatch: e.combined2dTiledMvmEvidence.allMatch,
      totalDispatchCycles: e.combined2dTiledMvmEvidence.totalDispatchCycles,
      minInterTileGap: e.combined2dTiledMvmEvidence.minInterTileGap,
      sequenceChecksum: e.combined2dTiledMvmEvidence.sequenceChecksum,
      tiles: e.combined2dTiledMvmEvidence.tiles.map(t => ({
        tileIndex: t.tileIndex, rowBandIndex: t.rowBandIndex, colTileIndex: t.colTileIndex,
        rowStart: t.rowStart, rowEnd: t.rowEnd, colStart: t.colStart, colEnd: t.colEnd,
        actualTileRows: t.actualTileRows, actualTileCols: t.actualTileCols,
        W: t.W, x: t.x,
        accAfterTile: t.accAfterTile, tileContrib: t.tileContrib,
        referenceContrib: t.referenceContrib,
        overflowFlags: t.overflowFlags, allRowsMatch: t.allRowsMatch,
        completionCycle: t.completionCycle,
        acceptedWriteCycle: t.acceptedWriteCycle, tileStartCycle: t.tileStartCycle,
        tileDoneCycle: t.tileDoneCycle, interTileGap: t.interTileGap,
      })),
      fullAcc: e.combined2dTiledMvmEvidence.fullAcc,
      fullReferenceAcc: e.combined2dTiledMvmEvidence.fullReferenceAcc,
    },
    // CP-065: bind tile-dispatch RTL evidence.
    tileDispatchRtlRan: e.tileDispatchRtlEvidence.ran,
    tileDispatchRtlPassed: e.tileDispatchRtlEvidence.passed,
    tileDispatchRtlTestsPassed: e.tileDispatchRtlEvidence.testsPassed,
    tileDispatchRtlTilesRun: e.tileDispatchRtlEvidence.tilesRun,
    tileDispatchRtlTbSourceHash: e.tileDispatchRtlEvidence.tbSourceHash,
    // CP-068: bind tile-dispatch v2 RTL evidence.
    tileDispatchV2RtlRan: e.tileDispatchV2RtlEvidence.ran,
    tileDispatchV2RtlPassed: e.tileDispatchV2RtlEvidence.passed,
    tileDispatchV2RtlScenariosPassed: e.tileDispatchV2RtlEvidence.scenariosPassed,
    tileDispatchV2RtlTbSourceHash: e.tileDispatchV2RtlEvidence.tbSourceHash,
    // CP-066: bind tile-dispatch synthesis evidence.
    tileDispatchSynthRan: e.tileDispatchSynthEvidence.ran,
    tileDispatchSynthPassed: e.tileDispatchSynthEvidence.passed,
    tileDispatchSynthTotalCells: e.tileDispatchSynthEvidence.totalCells,
    tileDispatchSynthScriptHash: e.tileDispatchSynthEvidence.synthScriptHash,
    tileDispatchSynthRtlSourceHash: e.tileDispatchSynthEvidence.rtlSourceHash,
    tileDispatchSynthDependencyHashes: e.tileDispatchSynthEvidence.dependencyHashes,
    tileDispatchSynthNetlistHash: e.tileDispatchSynthEvidence.netlistHash,
    tileDispatchSynthYosysVersion: e.tileDispatchSynthEvidence.yosysVersion,
    tileDispatchSynthExitCode: e.tileDispatchSynthEvidence.exitCode,
    tileDispatchSynthCheckPassed: e.tileDispatchSynthEvidence.checkPassed,
    tileDispatchSynthTopModule: e.tileDispatchSynthEvidence.topModule,
    tileDispatchSynthParameters: e.tileDispatchSynthEvidence.parameters,
    // CP-067: bind accelerator synthesis evidence (wrap and saturate).
    acceleratorSynthRan: e.acceleratorSynthEvidence.ran,
    acceleratorSynthPassed: e.acceleratorSynthEvidence.passed,
    acceleratorSynthTotalCells: e.acceleratorSynthEvidence.totalCells,
    acceleratorSynthScriptHash: e.acceleratorSynthEvidence.synthScriptHash,
    acceleratorSynthRtlSourceHash: e.acceleratorSynthEvidence.rtlSourceHash,
    acceleratorSynthDependencyHashes: e.acceleratorSynthEvidence.dependencyHashes,
    acceleratorSynthNetlistHash: e.acceleratorSynthEvidence.netlistHash,
    acceleratorSynthYosysVersion: e.acceleratorSynthEvidence.yosysVersion,
    acceleratorSynthExitCode: e.acceleratorSynthEvidence.exitCode,
    acceleratorSynthCheckPassed: e.acceleratorSynthEvidence.checkPassed,
    acceleratorSynthTopModule: e.acceleratorSynthEvidence.topModule,
    acceleratorSynthParameters: e.acceleratorSynthEvidence.parameters,
    acceleratorSynthSatRan: e.acceleratorSynthSatEvidence.ran,
    acceleratorSynthSatPassed: e.acceleratorSynthSatEvidence.passed,
    acceleratorSynthSatTotalCells: e.acceleratorSynthSatEvidence.totalCells,
    acceleratorSynthSatScriptHash: e.acceleratorSynthSatEvidence.synthScriptHash,
    acceleratorSynthSatRtlSourceHash: e.acceleratorSynthSatEvidence.rtlSourceHash,
    acceleratorSynthSatDependencyHashes: e.acceleratorSynthSatEvidence.dependencyHashes,
    acceleratorSynthSatNetlistHash: e.acceleratorSynthSatEvidence.netlistHash,
    acceleratorSynthSatYosysVersion: e.acceleratorSynthSatEvidence.yosysVersion,
    acceleratorSynthSatExitCode: e.acceleratorSynthSatEvidence.exitCode,
    acceleratorSynthSatCheckPassed: e.acceleratorSynthSatEvidence.checkPassed,
    acceleratorSynthSatTopModule: e.acceleratorSynthSatEvidence.topModule,
    acceleratorSynthSatParameters: e.acceleratorSynthSatEvidence.parameters,
    // CP-059: bind persistent column-tiled MVM evidence.
    persistentColTiledMvmEvidenceContent: {
      modelVersion: e.persistentColTiledMvmEvidence.modelVersion,
      mode: e.persistentColTiledMvmEvidence.mode,
      rows: e.persistentColTiledMvmEvidence.rows,
      fullCols: e.persistentColTiledMvmEvidence.fullCols,
      tileCols: e.persistentColTiledMvmEvidence.tileCols,
      numTiles: e.persistentColTiledMvmEvidence.numTiles,
      W: e.persistentColTiledMvmEvidence.W,
      x: e.persistentColTiledMvmEvidence.x,
      allMatch: e.persistentColTiledMvmEvidence.allMatch,
      sequenceChecksum: e.persistentColTiledMvmEvidence.sequenceChecksum,
      tiles: e.persistentColTiledMvmEvidence.tiles.map(t => ({
        tileIndex: t.tileIndex, colStart: t.colStart, colEnd: t.colEnd,
        actualTileCols: t.actualTileCols,
        W: t.W, x: t.x,
        accAfterTile: t.accAfterTile, tileContrib: t.tileContrib,
        referenceContrib: t.referenceContrib,
        overflowFlags: t.overflowFlags, allRowsMatch: t.allRowsMatch,
        completionCycle: t.completionCycle,
      })),
      fullAcc: e.persistentColTiledMvmEvidence.fullAcc,
      fullReferenceAcc: e.persistentColTiledMvmEvidence.fullReferenceAcc,
    },
    // CP-058: bind row×column tiled MVM evidence.
    rowColTiledMvmEvidenceContent: {
      modelVersion: e.rowColTiledMvmEvidence.modelVersion,
      mode: e.rowColTiledMvmEvidence.mode,
      fullRows: e.rowColTiledMvmEvidence.fullRows,
      fullCols: e.rowColTiledMvmEvidence.fullCols,
      tileRows: e.rowColTiledMvmEvidence.tileRows,
      tileCols: e.rowColTiledMvmEvidence.tileCols,
      numRowBands: e.rowColTiledMvmEvidence.numRowBands,
      numColTiles: e.rowColTiledMvmEvidence.numColTiles,
      numTiles: e.rowColTiledMvmEvidence.numTiles,
      W: e.rowColTiledMvmEvidence.W,
      x: e.rowColTiledMvmEvidence.x,
      allMatch: e.rowColTiledMvmEvidence.allMatch,
      sequenceChecksum: e.rowColTiledMvmEvidence.sequenceChecksum,
      tiles: e.rowColTiledMvmEvidence.tiles.map(t => ({
        tileIndex: t.tileIndex, rowBandIndex: t.rowBandIndex, colTileIndex: t.colTileIndex,
        rowStart: t.rowStart, rowEnd: t.rowEnd, colStart: t.colStart, colEnd: t.colEnd,
        actualTileRows: t.actualTileRows, actualTileCols: t.actualTileCols,
        W: t.W, x: t.x,
        partialAcc: t.partialAcc, referencePartialAcc: t.referencePartialAcc,
        overflowFlags: t.overflowFlags, allRowsMatch: t.allRowsMatch,
        completionCycle: t.completionCycle,
      })),
      fullAcc: e.rowColTiledMvmEvidence.fullAcc,
      fullReferenceAcc: e.rowColTiledMvmEvidence.fullReferenceAcc,
    },
    // CP-055: bind pipeline evidence.
    pipelineEvidenceContent: {
      modelVersion: e.pipelineEvidence.modelVersion,
      mode: e.pipelineEvidence.mode,
      rows: e.pipelineEvidence.rows,
      cols: e.pipelineEvidence.cols,
      delayedAckCycles: e.pipelineEvidence.delayedAckCycles,
      delayedReloadCycles: e.pipelineEvidence.delayedReloadCycles,
      allMatch: e.pipelineEvidence.allMatch,
      totalCycles: e.pipelineEvidence.totalCycles,
      minIdleCycles: e.pipelineEvidence.minIdleCycles,
      sequenceChecksum: e.pipelineEvidence.sequenceChecksum,
      steps: e.pipelineEvidence.steps.map(s => ({
        runIndex: s.runIndex, name: s.name,
        finalAcc: s.finalAcc, referenceAcc: s.referenceAcc,
        overflowFlags: s.overflowFlags,
        ackCycle: s.ackCycle, firstWriteCycle: s.firstWriteCycle,
        computeStartCycle: s.computeStartCycle, completionCycle: s.completionCycle,
        idleCycles: s.idleCycles, allRowsMatch: s.allRowsMatch,
      })),
    },
    // CP-046: bind throughput evidence.
    throughputEvidenceContent: {
      modelVersion: e.throughputEvidence.modelVersion,
      allMatch: e.throughputEvidence.allMatch,
      cases: e.throughputEvidence.cases.map(c => ({
        name: c.name, rows: c.rows, cols: c.cols,
        expectedCycles: c.expectedCycles, actualCycles: c.actualCycles, match: c.match,
      })),
    },
    // CP-070: bind double-buffer RTL and synthesis evidence.
    doubleBufRtlRan: e.doubleBufRtlEvidence.ran,
    doubleBufRtlPassed: e.doubleBufRtlEvidence.passed,
    doubleBufRtlScenariosPassed: e.doubleBufRtlEvidence.scenariosPassed,
    doubleBufRtlPerfTotalCycles: e.doubleBufRtlEvidence.perfTotalCycles,
    doubleBufRtlTbSourceHash: e.doubleBufRtlEvidence.tbSourceHash,
    doubleBufSynthRan: e.doubleBufSynthEvidence.ran,
    doubleBufSynthPassed: e.doubleBufSynthEvidence.passed,
    doubleBufSynthTotalCells: e.doubleBufSynthEvidence.totalCells,
    doubleBufSynthScriptHash: e.doubleBufSynthEvidence.synthScriptHash,
    doubleBufSynthRtlSourceHash: e.doubleBufSynthEvidence.rtlSourceHash,
    doubleBufSynthDependencyHashes: e.doubleBufSynthEvidence.dependencyHashes,
    doubleBufSynthNetlistHash: e.doubleBufSynthEvidence.netlistHash,
    doubleBufSynthCheckPassed: e.doubleBufSynthEvidence.checkPassed,
    doubleBufSynthTopModule: e.doubleBufSynthEvidence.topModule,
    // CP-071: bind double-buffer SW model evidence.
    doubleBufSwAllMatch: e.doubleBufSwEvidence.allMatch,
    doubleBufSwTotalCycles: e.doubleBufSwEvidence.totalCycles,
    doubleBufSwTotalParallelLoadCycles: e.doubleBufSwEvidence.totalParallelLoadCycles,
    doubleBufSwSequenceChecksum: e.doubleBufSwEvidence.sequenceChecksum,
    doubleBufSwFingerprint: e.doubleBufSwEvidence.fingerprint,
    // CP-073: bind inputHash and configHash from stepped FSM steps.
    doubleBufSwStepInputHashes: e.doubleBufSwEvidence.steps.map(s => s.inputHash),
    doubleBufSwStepConfigHashes: e.doubleBufSwEvidence.steps.map(s => s.configHash),
    // CP-072: bind double-buffer vector RTL evidence.
    doubleBufVecRtlRan: e.doubleBufVecRtlEvidence.ran,
    doubleBufVecRtlPassed: e.doubleBufVecRtlEvidence.passed,
    doubleBufVecRtlRunsAttempted: e.doubleBufVecRtlEvidence.runsAttempted,
    doubleBufVecRtlRowComparisons: e.doubleBufVecRtlEvidence.rowComparisons,
    doubleBufVecRtlVectorHash: e.doubleBufVecRtlEvidence.vectorHash,
    doubleBufVecRtlTbSourceHash: e.doubleBufVecRtlEvidence.tbSourceHash,
    // CP-073: bind extended double-buffer vec RTL evidence.
    doubleBufVecRtlV2Ran: e.doubleBufVecRtlV2Evidence.ran,
    doubleBufVecRtlV2Passed: e.doubleBufVecRtlV2Evidence.passed,
    doubleBufVecRtlV2RunsAttempted: e.doubleBufVecRtlV2Evidence.runsAttempted,
    doubleBufVecRtlV2RowComparisons: e.doubleBufVecRtlV2Evidence.rowComparisons,
    doubleBufVecRtlV2VectorHash: e.doubleBufVecRtlV2Evidence.vectorHash,
    doubleBufVecRtlV2TbSourceHash: e.doubleBufVecRtlV2Evidence.tbSourceHash,
    doubleBufVecRtlV2OverlapCycles: e.doubleBufVecRtlV2Evidence.overlapCycles,
    doubleBufVecRtlV2DepHashes: e.doubleBufVecRtlV2Evidence.depHashes,
    doubleBufVecRtlV2ConfigHash: e.doubleBufVecRtlV2Evidence.configHash,
    doubleBufVecRtlV2TbConfig: e.doubleBufVecRtlV2Evidence.tbConfig,
    doubleBufVecRtlV2TbParams: e.doubleBufVecRtlV2Evidence.tbParams,
    // CP-076: bind multi-dimension RTL evidence.
    multiDimRtlAnyRan: e.multiDimRtlEvidence.anyRan,
    multiDimRtlAllPassed: e.multiDimRtlEvidence.allPassed,
    multiDimRtlRejectedDims: e.multiDimRtlEvidence.rejectedDims,
    multiDimRtlRuns: e.multiDimRtlEvidence.runs.map(r => ({
      rows: r.rows, cols: r.cols, mode: r.mode,
      ran: r.ran, passed: r.passed,
      overlapCycles: r.overlapCycles, rowComparisons: r.rowComparisons,
      tbParams: r.tbParams,
    })),
    // CP-077: bind clock-stepped double-buffer evidence.
    csDbAllMatch: e.csDbEvidence.allMatch,
    csDbTotalCycles: e.csDbEvidence.totalCycles,
    csDbTotalOverlapCycles: e.csDbEvidence.totalOverlapCycles,
    csDbSequenceChecksum: e.csDbEvidence.sequenceChecksum,
    csDbFingerprint: e.csDbEvidence.fingerprint,
    csDbRuns: e.csDbEvidence.runs.map(r => ({
      runIndex: r.runIndex, name: r.name,
      finalAcc: r.finalAcc, referenceAcc: r.referenceAcc,
      overflowFlags: r.overflowFlags,
      firstWriteCycle: r.firstWriteCycle, activationCycle: r.activationCycle,
      switchCycle: r.switchCycle, doneCycle: r.doneCycle, ackCycle: r.ackCycle,
      overlapCycles: r.overlapCycles, allRowsMatch: r.allRowsMatch,
    })),
    // CP-078: bind CsDb vector RTL evidence.
    csDbVecRtlRan: e.csDbVecRtlEvidence.ran,
    csDbVecRtlPassed: e.csDbVecRtlEvidence.passed,
    csDbVecRtlRunsAttempted: e.csDbVecRtlEvidence.runsAttempted,
    csDbVecRtlRowComparisons: e.csDbVecRtlEvidence.rowComparisons,
    csDbVecRtlVectorHash: e.csDbVecRtlEvidence.vectorHash,
    csDbVecRtlTbSourceHash: e.csDbVecRtlEvidence.tbSourceHash,
    csDbVecRtlOverlapCycles: e.csDbVecRtlEvidence.overlapCycles,
    csDbVecRtlConfigHash: e.csDbVecRtlEvidence.configHash,
    csDbVecRtlTbConfig: e.csDbVecRtlEvidence.tbConfig,
    // CP-079: bind CsDb multi-dimension RTL evidence.
    csDbMultiDimRtlAnyRan: e.csDbMultiDimRtlEvidence.anyRan,
    csDbMultiDimRtlAllPassed: e.csDbMultiDimRtlEvidence.allPassed,
    csDbMultiDimRtlRejectedDims: e.csDbMultiDimRtlEvidence.rejectedDims,
    csDbMultiDimRtlRuns: e.csDbMultiDimRtlEvidence.runs.map(r => ({
      rows: r.rows, cols: r.cols, mode: r.mode,
      ran: r.ran, passed: r.passed,
      overlapCycles: r.overlapCycles, rowComparisons: r.rowComparisons,
    })),
    // CP-080: bind CsDb synthesis evidence.
    csDbSynthRan: e.csDbSynthEvidence.ran,
    csDbSynthPassed: e.csDbSynthEvidence.passed,
    csDbSynthTotalCells: e.csDbSynthEvidence.totalCells,
    csDbSynthScriptHash: e.csDbSynthEvidence.synthScriptHash,
    csDbSynthRtlSourceHash: e.csDbSynthEvidence.rtlSourceHash,
    csDbSynthDependencyHashes: e.csDbSynthEvidence.dependencyHashes,
    csDbSynthNetlistHash: e.csDbSynthEvidence.netlistHash,
    csDbSynthCheckPassed: e.csDbSynthEvidence.checkPassed,
    csDbSynthTopModule: e.csDbSynthEvidence.topModule,
    // CP-081: bind CsDb gate-level simulation evidence.
    csDbGlRan: e.csDbGlEvidence.ran,
    csDbGlPassed: e.csDbGlEvidence.passed,
    csDbGlRunsAttempted: e.csDbGlEvidence.runsAttempted,
    csDbGlRowComparisons: e.csDbGlEvidence.rowComparisons,
    csDbGlVectorHash: e.csDbGlEvidence.vectorHash,
    csDbGlNetlistHash: e.csDbGlEvidence.glNetlistHash,
    csDbGlSynthScriptHash: e.csDbGlEvidence.synthScriptHash,
    csDbGlOverlapCycles: e.csDbGlEvidence.overlapCycles,
    // CP-082: bind CsDb GL multi-dimension evidence.
    csDbGlMultiDimAnyRan: e.csDbGlMultiDimEvidence.anyRan,
    csDbGlMultiDimAllPassed: e.csDbGlMultiDimEvidence.allPassed,
    csDbGlMultiDimRejectedDims: e.csDbGlMultiDimEvidence.rejectedDims,
    csDbGlMultiDimRuns: e.csDbGlMultiDimEvidence.runs.map(r => ({
      rows: r.rows, cols: r.cols, mode: r.mode,
      ran: r.ran, passed: r.passed,
      overlapCycles: r.overlapCycles, rowComparisons: r.rowComparisons,
      glNetlistHash: r.glNetlistHash,
    })),
    // CP-083/CP-084: bind CsDb GL synthesis evidence.
    csDbGlSynthAnyRan: e.csDbGlSynthEvidence.anyRan,
    csDbGlSynthAllPassed: e.csDbGlSynthEvidence.allPassed,
    csDbGlSynthRejectedDims: e.csDbGlSynthEvidence.rejectedDims,
    csDbGlSynthRuns: e.csDbGlSynthEvidence.runs.map(r => ({
      rows: r.rows, cols: r.cols, mode: r.mode,
      ran: r.ran, passed: r.passed,
      totalCells: r.totalCells, glNetlistHash: r.glNetlistHash, checkPassed: r.checkPassed,
      synthStatus: r.synthStatus, sourceHashes: r.sourceHashes, synthParams: r.synthParams,
      yosysVersion: r.yosysVersion, exitCode: r.exitCode,
      rawNetlistHash: r.rawNetlistHash, normalizedStructuralHash: r.normalizedStructuralHash,
      failureReasons: r.failureReasons,
    })),
    csDbGlSynthAllConfigsPresent: e.csDbGlSynthEvidence.allConfigsPresent,
    csDbGlSynthMissingConfigs: e.csDbGlSynthEvidence.missingConfigs,
  })
}

/** CP-040 P2: reproduce validates both scalar and array evidence independently.
 *  Re-runs verifyMacArray from the stored arrayCaseConfig and checks the nested fingerprint. */
export function reproduceHardwareEvidence(e: HardwareEvidence): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []

  // Scalar SW equivalence.
  const ops = standardComparisonVectors(e.vectorOptions)
  if (ops.length !== e.cycleCount) reasons.push(`cycle count ${ops.length} != recorded ${e.cycleCount}`)
  const model = simulateModel(ops)
  const reference = simulateReference(ops)
  let firstMismatch: number | null = null
  for (let i = 0; i < ops.length; i++) {
    if (model[i].acc !== reference[i].acc || model[i].ovf !== reference[i].ovf) { firstMismatch = i; break }
  }
  if ((firstMismatch === null) !== e.softwareEquivalent) reasons.push('software-equivalence verdict does not reproduce')
  if (firstMismatch !== e.firstSoftwareMismatch) reasons.push('first software mismatch index does not reproduce')

  // CP-040 P2: independently re-run verifyMacArray from the stored config and compare fingerprints.
  // Also compare allMatch and per-case verdicts directly so a tampered row result is caught
  // even when the stored arrayEvidence.fingerprint has not been updated.
  try {
    const freshCases = standardArrayCases(e.arrayCaseConfig)
    const freshArray = verifyMacArray(freshCases, e.arrayEvidence.mode, { at: e.at })
    if (freshArray.fingerprint !== e.arrayEvidence.fingerprint) {
      reasons.push('array evidence nested fingerprint does not reproduce â€” array evidence was altered after recording')
    } else if (freshArray.allMatch !== e.arrayEvidence.allMatch) {
      reasons.push('array evidence allMatch verdict does not reproduce â€” array evidence was altered after recording')
    } else {
      // Compare per-case per-row model results AND rowSteps directly.
      // This catches tampering of rowSteps or model results even when the stored nested
      // fingerprint was not updated (attacker only recomputed the parent fingerprint).
      for (let ci = 0; ci < freshArray.cases.length; ci++) {
        const fc = freshArray.cases[ci]
        const ec = e.arrayEvidence.cases[ci]
        if (!ec) { reasons.push(`array evidence case ${ci} missing`); break }
        for (let ri = 0; ri < fc.model.length; ri++) {
          const fm = fc.model[ri], em = ec.model[ri]
          if (!em || fm.acc !== em.acc || fm.overflow !== em.overflow || fm.saturated !== em.saturated) {
            reasons.push(`array evidence case "${ec.name}" row ${ri} model result does not reproduce â€” array evidence was altered after recording`)
            break
          }
        }
        if (reasons.length > 0) break
        // Compare rowSteps directly.
        for (let ri = 0; ri < fc.rowSteps.length; ri++) {
          const frs = fc.rowSteps[ri], ers = ec.rowSteps[ri]
          if (!ers || frs.length !== ers.length) {
            reasons.push(`array evidence case "${ec.name}" row ${ri} rowSteps length mismatch â€” array evidence was altered after recording`)
            break
          }
          for (let si = 0; si < frs.length; si++) {
            if (frs[si].modelAcc !== ers[si].modelAcc ||
                frs[si].overflow !== ers[si].overflow ||
                frs[si].refAcc !== ers[si].refAcc) {
              reasons.push(`array evidence case "${ec.name}" row ${ri} step ${si} rowStep does not reproduce â€” array evidence was altered after recording`)
              break
            }
          }
          if (reasons.length > 0) break
        }
        if (reasons.length > 0) break
      }
    }
  } catch (err) {
    reasons.push(`array evidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-041: independently re-run buffer verification and compare fingerprints.
  try {
    const freshBufCases = standardBufferCases({
      rows: e.arrayCaseConfig.rows, cols: e.arrayCaseConfig.cols,
      randomCount: e.arrayCaseConfig.randomCount, seed: e.arrayCaseConfig.seed,
    })
    const freshBuf = verifyBuffer(freshBufCases, e.bufferEvidence.mode, { at: e.at })
    if (freshBuf.fingerprint !== e.bufferEvidence.fingerprint) {
      reasons.push('buffer evidence fingerprint does not reproduce â€” buffer evidence was altered after recording')
    } else {
      for (let ci = 0; ci < freshBuf.cases.length; ci++) {
        const fc = freshBuf.cases[ci]
        const ec = e.bufferEvidence.cases[ci]
        if (!ec) { reasons.push(`buffer evidence case ${ci} missing`); break }
        for (let ri = 0; ri < fc.model.length; ri++) {
          const fm = fc.model[ri], em = ec.model[ri]
          if (!em || fm.acc !== em.acc || fm.overflow !== em.overflow || fm.saturated !== em.saturated) {
            reasons.push(`buffer evidence case "${ec.name}" row ${ri} model result does not reproduce`)
            break
          }
        }
        if (reasons.length > 0) break
      }
    }
  } catch (err) {
    reasons.push(`buffer evidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-042: independently re-run controller verification and compare fingerprints.
  try {
    const freshCtrlCases = standardControllerCases({
      rows: e.arrayCaseConfig.rows, cols: e.arrayCaseConfig.cols,
      randomCount: e.arrayCaseConfig.randomCount, seed: e.arrayCaseConfig.seed,
    })
    const freshCtrl = verifyController(freshCtrlCases, e.controllerEvidence.mode, { at: e.at })
    if (freshCtrl.fingerprint !== e.controllerEvidence.fingerprint) {
      reasons.push('controller evidence fingerprint does not reproduce â€” controller evidence was altered after recording')
    } else {
      for (let ci = 0; ci < freshCtrl.cases.length; ci++) {
        const fc = freshCtrl.cases[ci], ec = e.controllerEvidence.cases[ci]
        if (!ec) { reasons.push(`controller evidence case ${ci} missing`); break }
        for (let ri = 0; ri < fc.finalAcc.length; ri++) {
          if (fc.finalAcc[ri] !== ec.finalAcc[ri]) {
            reasons.push(`controller evidence case "${ec.name}" row ${ri} finalAcc does not reproduce â€” controller evidence was altered after recording`)
            break
          }
        }
        if (reasons.length > 0) break
      }
    }
  } catch (err) {
    reasons.push(`controller evidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-043: independently re-run output verification.
  try {
    const freshOutCases = standardOutputCases({
      rows: e.arrayCaseConfig.rows, cols: e.arrayCaseConfig.cols,
      randomCount: e.arrayCaseConfig.randomCount, seed: e.arrayCaseConfig.seed,
    })
    const freshOut = verifyOutput(freshOutCases, e.outputEvidence.mode, { at: e.at })
    if (freshOut.fingerprint !== e.outputEvidence.fingerprint) {
      reasons.push('output evidence fingerprint does not reproduce â€” output evidence was altered after recording')
    } else {
      for (let ci = 0; ci < freshOut.cases.length; ci++) {
        const fc = freshOut.cases[ci], ec = e.outputEvidence.cases[ci]
        if (!ec) { reasons.push(`output evidence case ${ci} missing`); break }
        for (let ri = 0; ri < fc.validAtCycle.length; ri++) {
          if (fc.validAtCycle[ri] !== ec.validAtCycle[ri]) {
            reasons.push(`output evidence case "${ec.name}" row ${ri} validAtCycle does not reproduce â€” output evidence was altered after recording`)
            break
          }
        }
        if (reasons.length > 0) break
      }
    }
  } catch (err) {
    reasons.push(`output evidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-043/CP-048: reuse reproduceAccelerator for accelerator evidence check.
  // This catches tampered finalAcc, referenceAcc, overflowFlags, outputChecksum, and nested fingerprint.
  try {
    const freshAccCases = standardAcceleratorCases({
      rows: e.arrayCaseConfig.rows, cols: e.arrayCaseConfig.cols,
      randomCount: e.arrayCaseConfig.randomCount, seed: e.arrayCaseConfig.seed,
    })
    const accResult = reproduceAccelerator(e.acceleratorEvidence, freshAccCases)
    if (!accResult.reproducible) {
      for (const r of accResult.reasons) reasons.push(`accelerator evidence: ${r}`)
    }
  } catch (err) {
    reasons.push(`accelerator evidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

    // CP-045: verify acceleratorRtlEvidence against independent re-run.
  // When stored ran=true: exact comparison (both ran and passed must match fresh run).
  // When stored ran=false: fabrication-only (stored=true but fresh=false is fabrication;
  //   stored=false with fresh=true is not a tamper — toolchain may have become available).
  try {
    const freshAccRtl = runRtlAcceleratorComparison(
      standardAcceleratorCases({
        rows: e.arrayCaseConfig.rows, cols: e.arrayCaseConfig.cols,
        randomCount: e.arrayCaseConfig.randomCount, seed: e.arrayCaseConfig.seed,
      }),
      e.acceleratorMode ?? 'wrap',
    )
    if (e.acceleratorRtlEvidence.ran) {
      // Evidence was built with simulation: exact comparison catches tampered ran/passed
      if (freshAccRtl.ran !== e.acceleratorRtlEvidence.ran) {
        reasons.push('acceleratorRtlEvidence.ran does not reproduce — evidence was altered after recording')
      }
      if (freshAccRtl.passed !== e.acceleratorRtlEvidence.passed) {
        reasons.push('acceleratorRtlEvidence.passed does not reproduce — evidence was altered after recording')
      }
    } else {
      // Evidence was built without simulation: only catch fabrication
      if (e.acceleratorRtlEvidence.passed) {
        reasons.push('acceleratorRtlEvidence.passed=true but ran=false — fabricated result')
      }
    }
  } catch (err) {
    reasons.push(`acceleratorRtlEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-057: independently regenerate the column-tiled seed matrix and re-run evidence.
  // Uses the same deterministic seed (0xC057_0001) as buildHardwareEvidence.
  // This rejects substituted evidence even when its fingerprints have been recomputed.
  try {
    const colTiledRows = 4, colTiledFullCols = 8, colTiledTileCols = 4
    const colTiledRng = (() => { let s = 0xC057_0001 >>> 0; return () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } })()
    const ri8c = () => -128 + Math.floor(colTiledRng() * 256)
    const freshColW = Array.from({ length: colTiledRows }, () => Array.from({ length: colTiledFullCols }, ri8c))
    const freshColX = Array.from({ length: colTiledFullCols }, ri8c)
    const colTileResult = reproduceColumnTiledMvmEvidence(
      e.columnTiledMvmEvidence,
      freshColW,
      freshColX,
    )
    if (!colTileResult.reproducible) {
      for (const r of colTileResult.reasons) reasons.push(`columnTiledMvmEvidence: ${r}`)
    }
  } catch (err) {
    reasons.push(`columnTiledMvmEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-061/CP-063: verify accRetainRtlEvidence — fabrication guard only.
  try {
    if (e.accRetainRtlEvidence.ran) {
      const freshRetain = runRtlAccRetainComparison()
      if (freshRetain.ran !== e.accRetainRtlEvidence.ran)
        reasons.push('accRetainRtlEvidence.ran does not reproduce — evidence was altered after recording')
      if (freshRetain.passed !== e.accRetainRtlEvidence.passed)
        reasons.push('accRetainRtlEvidence.passed does not reproduce — evidence was altered after recording')
      if (freshRetain.scenariosCount !== e.accRetainRtlEvidence.scenariosCount)
        reasons.push('accRetainRtlEvidence.scenariosCount does not reproduce — evidence was altered after recording')
    } else {
      if (e.accRetainRtlEvidence.passed)
        reasons.push('accRetainRtlEvidence.passed=true but ran=false — fabricated result')
    }
  } catch (err) {
    reasons.push(`accRetainRtlEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-062/CP-063: verify accRetainScenIIEvidence — fabrication guard only.
  try {
    if (e.accRetainScenIIEvidence.ran) {
      const freshII = runRtlAccRetainScenIIComparison()
      if (freshII.ran !== e.accRetainScenIIEvidence.ran)
        reasons.push('accRetainScenIIEvidence.ran does not reproduce — evidence was altered after recording')
      if (freshII.passed !== e.accRetainScenIIEvidence.passed)
        reasons.push('accRetainScenIIEvidence.passed does not reproduce — evidence was altered after recording')
      if (freshII.scenariosCount !== e.accRetainScenIIEvidence.scenariosCount)
        reasons.push('accRetainScenIIEvidence.scenariosCount does not reproduce — evidence was altered after recording')
    } else {
      if (e.accRetainScenIIEvidence.passed)
        reasons.push('accRetainScenIIEvidence.passed=true but ran=false — fabricated result')
    }
  } catch (err) {
    reasons.push(`accRetainScenIIEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-065: verify tileDispatchRtlEvidence — fabrication guard.
  try {
    if (e.tileDispatchRtlEvidence.ran) {
      const freshTd = runRtlTileDispatchComparison()
      if (freshTd.ran !== e.tileDispatchRtlEvidence.ran)
        reasons.push('tileDispatchRtlEvidence.ran does not reproduce — evidence was altered after recording')
      if (freshTd.passed !== e.tileDispatchRtlEvidence.passed)
        reasons.push('tileDispatchRtlEvidence.passed does not reproduce — evidence was altered after recording')
      if (freshTd.testsPassed !== e.tileDispatchRtlEvidence.testsPassed)
        reasons.push('tileDispatchRtlEvidence.testsPassed does not reproduce — evidence was altered after recording')
    } else {
      if (e.tileDispatchRtlEvidence.passed)
        reasons.push('tileDispatchRtlEvidence.passed=true but ran=false — fabricated result')
    }
  } catch (err) {
    reasons.push(`tileDispatchRtlEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-068: verify tileDispatchV2RtlEvidence — fabrication guard.
  try {
    if (e.tileDispatchV2RtlEvidence.ran) {
      const freshV2 = runRtlTileDispatchV2Comparison()
      if (freshV2.ran !== e.tileDispatchV2RtlEvidence.ran)
        reasons.push('tileDispatchV2RtlEvidence.ran does not reproduce — evidence was altered after recording')
      if (freshV2.passed !== e.tileDispatchV2RtlEvidence.passed)
        reasons.push('tileDispatchV2RtlEvidence.passed does not reproduce — evidence was altered after recording')
      if (freshV2.scenariosPassed !== e.tileDispatchV2RtlEvidence.scenariosPassed)
        reasons.push('tileDispatchV2RtlEvidence.scenariosPassed does not reproduce — evidence was altered after recording')
    } else {
      if (e.tileDispatchV2RtlEvidence.passed)
        reasons.push('tileDispatchV2RtlEvidence.passed=true but ran=false — fabricated result')
    }
  } catch (err) {
    reasons.push(`tileDispatchV2RtlEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-067: verify acceleratorSynthEvidence — fabrication guard + extended field check.
  try {
    if (e.acceleratorSynthEvidence.ran) {
      const freshAccSynth = runYosysAcceleratorSynthesis(0)
      if (freshAccSynth.ran !== e.acceleratorSynthEvidence.ran)
        reasons.push('acceleratorSynthEvidence.ran does not reproduce — evidence was altered after recording')
      if (freshAccSynth.passed !== e.acceleratorSynthEvidence.passed)
        reasons.push('acceleratorSynthEvidence.passed does not reproduce — evidence was altered after recording')
      if (freshAccSynth.totalCells !== e.acceleratorSynthEvidence.totalCells)
        reasons.push('acceleratorSynthEvidence.totalCells does not reproduce — evidence was altered after recording')
      if (freshAccSynth.netlistHash !== e.acceleratorSynthEvidence.netlistHash)
        reasons.push('acceleratorSynthEvidence.netlistHash does not reproduce — evidence was altered after recording')
      if (freshAccSynth.checkPassed !== e.acceleratorSynthEvidence.checkPassed)
        reasons.push('acceleratorSynthEvidence.checkPassed does not reproduce — evidence was altered after recording')
      if (freshAccSynth.topModule !== e.acceleratorSynthEvidence.topModule)
        reasons.push('acceleratorSynthEvidence.topModule does not reproduce — evidence was altered after recording')
    } else {
      if (e.acceleratorSynthEvidence.passed)
        reasons.push('acceleratorSynthEvidence.passed=true but ran=false — fabricated result')
    }
  } catch (err) {
    reasons.push(`acceleratorSynthEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-067: verify acceleratorSynthSatEvidence — fabrication guard + extended field check.
  try {
    if (e.acceleratorSynthSatEvidence.ran) {
      const freshAccSynthSat = runYosysAcceleratorSynthesis(1)
      if (freshAccSynthSat.ran !== e.acceleratorSynthSatEvidence.ran)
        reasons.push('acceleratorSynthSatEvidence.ran does not reproduce — evidence was altered after recording')
      if (freshAccSynthSat.passed !== e.acceleratorSynthSatEvidence.passed)
        reasons.push('acceleratorSynthSatEvidence.passed does not reproduce — evidence was altered after recording')
      if (freshAccSynthSat.totalCells !== e.acceleratorSynthSatEvidence.totalCells)
        reasons.push('acceleratorSynthSatEvidence.totalCells does not reproduce — evidence was altered after recording')
      if (freshAccSynthSat.netlistHash !== e.acceleratorSynthSatEvidence.netlistHash)
        reasons.push('acceleratorSynthSatEvidence.netlistHash does not reproduce — evidence was altered after recording')
      if (freshAccSynthSat.checkPassed !== e.acceleratorSynthSatEvidence.checkPassed)
        reasons.push('acceleratorSynthSatEvidence.checkPassed does not reproduce — evidence was altered after recording')
      if (freshAccSynthSat.topModule !== e.acceleratorSynthSatEvidence.topModule)
        reasons.push('acceleratorSynthSatEvidence.topModule does not reproduce — evidence was altered after recording')
    } else {
      if (e.acceleratorSynthSatEvidence.passed)
        reasons.push('acceleratorSynthSatEvidence.passed=true but ran=false — fabricated result')
    }
  } catch (err) {
    reasons.push(`acceleratorSynthSatEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-066: verify tileDispatchSynthEvidence — fabrication guard + extended field check.
  try {
    if (e.tileDispatchSynthEvidence.ran) {
      const freshSynth = runYosysTileDispatchSynthesis()
      if (freshSynth.ran !== e.tileDispatchSynthEvidence.ran)
        reasons.push('tileDispatchSynthEvidence.ran does not reproduce — evidence was altered after recording')
      if (freshSynth.passed !== e.tileDispatchSynthEvidence.passed)
        reasons.push('tileDispatchSynthEvidence.passed does not reproduce — evidence was altered after recording')
      if (freshSynth.totalCells !== e.tileDispatchSynthEvidence.totalCells)
        reasons.push('tileDispatchSynthEvidence.totalCells does not reproduce — evidence was altered after recording')
      if (freshSynth.netlistHash !== e.tileDispatchSynthEvidence.netlistHash)
        reasons.push('tileDispatchSynthEvidence.netlistHash does not reproduce — evidence was altered after recording')
      if (freshSynth.checkPassed !== e.tileDispatchSynthEvidence.checkPassed)
        reasons.push('tileDispatchSynthEvidence.checkPassed does not reproduce — evidence was altered after recording')
      if (freshSynth.topModule !== e.tileDispatchSynthEvidence.topModule)
        reasons.push('tileDispatchSynthEvidence.topModule does not reproduce — evidence was altered after recording')
    } else {
      if (e.tileDispatchSynthEvidence.passed)
        reasons.push('tileDispatchSynthEvidence.passed=true but ran=false — fabricated result')
    }
  } catch (err) {
    reasons.push(`tileDispatchSynthEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-064: independently regenerate the combined 2D tiled seed matrix and re-run evidence.
  try {
    const c2dRng = (() => { let s = 0xC064_0001 >>> 0; return () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } })()
    const ri8c2d = () => -128 + Math.floor(c2dRng() * 256)
    const freshC2dW = Array.from({ length: 8 }, () => Array.from({ length: 8 }, ri8c2d))
    const freshC2dX = Array.from({ length: 8 }, ri8c2d)
    const c2dResult = reproduceCombined2dTiledMvmEvidence(e.combined2dTiledMvmEvidence, freshC2dW, freshC2dX)
    if (!c2dResult.reproducible) {
      for (const r of c2dResult.reasons) reasons.push(`combined2dTiledMvmEvidence: ${r}`)
    }
  } catch (err) {
    reasons.push(`combined2dTiledMvmEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-060: independently regenerate the row×col persistent seed matrix and re-run evidence.
  try {
    const rcpRng = (() => { let s = 0xC060_0001 >>> 0; return () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } })()
    const ri8rcp = () => -128 + Math.floor(rcpRng() * 256)
    const freshRcpW = Array.from({ length: 8 }, () => Array.from({ length: 8 }, ri8rcp))
    const freshRcpX = Array.from({ length: 8 }, ri8rcp)
    const rcpResult = reproduceRowColPersistentMvmEvidence(e.rowColPersistentMvmEvidence, freshRcpW, freshRcpX)
    if (!rcpResult.reproducible) {
      for (const r of rcpResult.reasons) reasons.push(`rowColPersistentMvmEvidence: ${r}`)
    }
  } catch (err) {
    reasons.push(`rowColPersistentMvmEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-059: independently regenerate the persistent col-tiled seed matrix and re-run evidence.
  try {
    const pctRng = (() => { let s = 0xC059_0001 >>> 0; return () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } })()
    const ri8pct = () => -128 + Math.floor(pctRng() * 256)
    const freshPctW = Array.from({ length: 4 }, () => Array.from({ length: 8 }, ri8pct))
    const freshPctX = Array.from({ length: 8 }, ri8pct)
    const pctResult = reproducePersistentColTiledMvmEvidence(e.persistentColTiledMvmEvidence, freshPctW, freshPctX)
    if (!pctResult.reproducible) {
      for (const r of pctResult.reasons) reasons.push(`persistentColTiledMvmEvidence: ${r}`)
    }
  } catch (err) {
    reasons.push(`persistentColTiledMvmEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-058: independently regenerate the row×col tiled seed matrix and re-run evidence.
  try {
    const rcRng = (() => { let s = 0xC058_0001 >>> 0; return () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } })()
    const ri8rc = () => -128 + Math.floor(rcRng() * 256)
    const freshRcW = Array.from({ length: 8 }, () => Array.from({ length: 8 }, ri8rc))
    const freshRcX = Array.from({ length: 8 }, ri8rc)
    const rcResult = reproduceRowColTiledMvmEvidence(e.rowColTiledMvmEvidence, freshRcW, freshRcX)
    if (!rcResult.reproducible) {
      for (const r of rcResult.reasons) reasons.push(`rowColTiledMvmEvidence: ${r}`)
    }
  } catch (err) {
    reasons.push(`rowColTiledMvmEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-056: independently re-run tiled MVM evidence using the stored W and x.
  try {
    const tileResult = reproduceTiledMvmEvidence(
      e.tiledMvmEvidence,
      e.tiledMvmEvidence.W,
      e.tiledMvmEvidence.x,
    )
    if (!tileResult.reproducible) {
      for (const r of tileResult.reasons) reasons.push(`tiledMvmEvidence: ${r}`)
    }
  } catch (err) {
    reasons.push(`tiledMvmEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-055: independently re-run pipeline evidence and compare fingerprints.
  try {
    const pipeRuns = standardAcceleratorCases({
      rows: e.arrayCaseConfig.rows, cols: e.arrayCaseConfig.cols,
      randomCount: e.arrayCaseConfig.randomCount, seed: e.arrayCaseConfig.seed,
    }).map(c => ({ name: c.name, W: c.W, x: c.x }))
    const pipeResult = reproducePipelineEvidence(e.pipelineEvidence, pipeRuns)
    if (!pipeResult.reproducible) {
      for (const r of pipeResult.reasons) reasons.push(`pipelineEvidence: ${r}`)
    }
  } catch (err) {
    reasons.push(`pipelineEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

    // CP-046/CP-047: reuse reproduceThroughputReport for throughput evidence check.
  // This catches tampered nested fingerprints that the inline check missed.
  try {
    const thrCases = standardAcceleratorCases({
      rows: e.arrayCaseConfig.rows, cols: e.arrayCaseConfig.cols,
      randomCount: e.arrayCaseConfig.randomCount, seed: e.arrayCaseConfig.seed,
    })
    const thrResult = reproduceThroughputReport(e.throughputEvidence, thrCases)
    if (!thrResult.reproducible) {
      for (const r of thrResult.reasons) reasons.push(r)
    }
  } catch (err) {
    reasons.push('throughputEvidence reproduction failed: ' + String(err instanceof Error ? err.message : String(err)))
  }
  // CP-070: verify doubleBufRtlEvidence and doubleBufSynthEvidence -- fabrication guard.
  try {
    if (e.doubleBufRtlEvidence.ran) {
      const freshDb = runRtlDoubleBufComparison()
      if (freshDb.ran !== e.doubleBufRtlEvidence.ran)
        reasons.push('doubleBufRtlEvidence.ran does not reproduce -- evidence was altered after recording')
      if (freshDb.passed !== e.doubleBufRtlEvidence.passed)
        reasons.push('doubleBufRtlEvidence.passed does not reproduce -- evidence was altered after recording')
      if (freshDb.scenariosPassed !== e.doubleBufRtlEvidence.scenariosPassed)
        reasons.push('doubleBufRtlEvidence.scenariosPassed does not reproduce -- evidence was altered after recording')
    } else {
      if (e.doubleBufRtlEvidence.passed)
        reasons.push('doubleBufRtlEvidence.passed=true but ran=false -- fabricated result')
    }
  } catch (err) {
    reasons.push("doubleBufRtlEvidence reproduction failed: " + (err instanceof Error ? err.message : String(err)))
  }
  try {
    if (e.doubleBufSynthEvidence.ran) {
      const freshDbS = runYosysDoubleBufSynthesis()
      if (freshDbS.ran !== e.doubleBufSynthEvidence.ran)
        reasons.push('doubleBufSynthEvidence.ran does not reproduce -- evidence was altered after recording')
      if (freshDbS.passed !== e.doubleBufSynthEvidence.passed)
        reasons.push('doubleBufSynthEvidence.passed does not reproduce -- evidence was altered after recording')
      if (freshDbS.totalCells !== e.doubleBufSynthEvidence.totalCells)
        reasons.push('doubleBufSynthEvidence.totalCells does not reproduce -- evidence was altered after recording')
      if (freshDbS.netlistHash !== e.doubleBufSynthEvidence.netlistHash)
        reasons.push('doubleBufSynthEvidence.netlistHash does not reproduce -- evidence was altered after recording')
    } else {
      if (e.doubleBufSynthEvidence.passed)
        reasons.push('doubleBufSynthEvidence.passed=true but ran=false -- fabricated result')
    }
  } catch (err) {
    reasons.push("doubleBufSynthEvidence reproduction failed: " + (err instanceof Error ? err.message : String(err)))
  }
  // CP-072: verify doubleBufVecRtlEvidence -- fabrication guard.
  try {
    if (e.doubleBufVecRtlEvidence.ran) {
      const freshVec = runRtlDoubleBufferVectorComparison(
        standardAcceleratorCases({
          rows: e.arrayCaseConfig.rows, cols: e.arrayCaseConfig.cols,
          randomCount: e.arrayCaseConfig.randomCount, seed: e.arrayCaseConfig.seed,
        }).map(c => ({ name: c.name, W: c.W, x: c.x })),
        e.acceleratorMode ?? 'wrap',
      )
      if (freshVec.ran !== e.doubleBufVecRtlEvidence.ran)
        reasons.push('doubleBufVecRtlEvidence.ran does not reproduce -- evidence was altered after recording')
      if (freshVec.passed !== e.doubleBufVecRtlEvidence.passed)
        reasons.push('doubleBufVecRtlEvidence.passed does not reproduce -- evidence was altered after recording')
      if (freshVec.rowComparisons !== e.doubleBufVecRtlEvidence.rowComparisons)
        reasons.push('doubleBufVecRtlEvidence.rowComparisons does not reproduce -- evidence was altered after recording')
    } else {
      if (e.doubleBufVecRtlEvidence.passed)
        reasons.push('doubleBufVecRtlEvidence.passed=true but ran=false -- fabricated result')
    }
  } catch (err) {
    reasons.push(`doubleBufVecRtlEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-071: verify doubleBufSwEvidence -- independent re-run.
  try {
    const dbRuns = standardAcceleratorCases({
      rows: e.arrayCaseConfig.rows, cols: e.arrayCaseConfig.cols,
      randomCount: e.arrayCaseConfig.randomCount, seed: e.arrayCaseConfig.seed,
    }).map(c => ({ name: c.name, W: c.W, x: c.x }))
    const dbResult = reproduceDoubleBufferMvmEvidence(e.doubleBufSwEvidence, dbRuns)
    if (!dbResult.reproducible) {
      for (const r of dbResult.reasons) reasons.push(`doubleBufSwEvidence: ${r}`)
    }
  } catch (err) {
    reasons.push(`doubleBufSwEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-073: verify doubleBufVecRtlV2Evidence -- fabrication guard.
  try {
    if (e.doubleBufVecRtlV2Evidence.ran) {
      const freshV2 = runRtlDoubleBufferVectorComparisonV2(
        standardAcceleratorCases({
          rows: e.arrayCaseConfig.rows, cols: e.arrayCaseConfig.cols,
          randomCount: e.arrayCaseConfig.randomCount, seed: e.arrayCaseConfig.seed,
        }).map(c => ({ name: c.name, W: c.W, x: c.x })),
        e.acceleratorMode ?? 'wrap',
      )
      if (freshV2.ran !== e.doubleBufVecRtlV2Evidence.ran)
        reasons.push('doubleBufVecRtlV2Evidence.ran does not reproduce -- evidence was altered after recording')
      if (freshV2.passed !== e.doubleBufVecRtlV2Evidence.passed)
        reasons.push('doubleBufVecRtlV2Evidence.passed does not reproduce -- evidence was altered after recording')
      if (freshV2.rowComparisons !== e.doubleBufVecRtlV2Evidence.rowComparisons)
        reasons.push('doubleBufVecRtlV2Evidence.rowComparisons does not reproduce -- evidence was altered after recording')
    } else {
      if (e.doubleBufVecRtlV2Evidence.passed)
        reasons.push('doubleBufVecRtlV2Evidence.passed=true but ran=false -- fabricated result')
    }
  } catch (err) {
    reasons.push(`doubleBufVecRtlV2Evidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-076: verify multiDimRtlEvidence — fabrication guard.
  try {
    if (!e.multiDimRtlEvidence.anyRan && e.multiDimRtlEvidence.allPassed)
      reasons.push('multiDimRtlEvidence.allPassed=true but anyRan=false — fabricated result')
    for (const run of e.multiDimRtlEvidence.runs) {
      if (!run.ran && run.passed)
        reasons.push(`multiDimRtlEvidence run ${run.rows}x${run.cols} ${run.mode}: passed=true but ran=false — fabricated result`)
    }
  } catch (err) {
    reasons.push(`multiDimRtlEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-077: independently re-run csDbEvidence and compare.
  try {
    const csDbRuns = standardAcceleratorCases({
      rows: e.arrayCaseConfig.rows, cols: e.arrayCaseConfig.cols,
      randomCount: e.arrayCaseConfig.randomCount, seed: e.arrayCaseConfig.seed,
    }).map(c => ({ name: c.name, W: c.W, x: c.x }))
    const csDbResult = reproduceCsDbEvidence(e.csDbEvidence, csDbRuns)
    if (!csDbResult.reproducible) {
      for (const r of csDbResult.reasons) reasons.push(`csDbEvidence: ${r}`)
    }
  } catch (err) {
    reasons.push(`csDbEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-079: verify csDbMultiDimRtlEvidence — fabrication guard.
  try {
    if (!e.csDbMultiDimRtlEvidence.anyRan && e.csDbMultiDimRtlEvidence.allPassed)
      reasons.push('csDbMultiDimRtlEvidence.allPassed=true but anyRan=false — fabricated result')
    for (const run of e.csDbMultiDimRtlEvidence.runs) {
      if (!run.ran && run.passed)
        reasons.push(`csDbMultiDimRtlEvidence run ${run.rows}x${run.cols} ${run.mode}: passed=true but ran=false — fabricated result`)
    }
  } catch (err) {
    reasons.push(`csDbMultiDimRtlEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-080: verify csDbSynthEvidence — fabrication guard + extended field check.
  try {
    if (e.csDbSynthEvidence.ran) {
      const freshCsDbSynth = runYosysDoubleBufSynthesis()
      if (freshCsDbSynth.ran !== e.csDbSynthEvidence.ran)
        reasons.push('csDbSynthEvidence.ran does not reproduce — evidence was altered after recording')
      if (freshCsDbSynth.passed !== e.csDbSynthEvidence.passed)
        reasons.push('csDbSynthEvidence.passed does not reproduce — evidence was altered after recording')
      if (freshCsDbSynth.totalCells !== e.csDbSynthEvidence.totalCells)
        reasons.push('csDbSynthEvidence.totalCells does not reproduce — evidence was altered after recording')
      if (freshCsDbSynth.netlistHash !== e.csDbSynthEvidence.netlistHash)
        reasons.push('csDbSynthEvidence.netlistHash does not reproduce — evidence was altered after recording')
      if (freshCsDbSynth.checkPassed !== e.csDbSynthEvidence.checkPassed)
        reasons.push('csDbSynthEvidence.checkPassed does not reproduce — evidence was altered after recording')
      if (freshCsDbSynth.topModule !== e.csDbSynthEvidence.topModule)
        reasons.push('csDbSynthEvidence.topModule does not reproduce — evidence was altered after recording')
    } else {
      if (e.csDbSynthEvidence.passed)
        reasons.push('csDbSynthEvidence.passed=true but ran=false — fabricated result')
    }
  } catch (err) {
    reasons.push(`csDbSynthEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-081: verify csDbGlEvidence — fabrication guard + exact comparison when ran.
  try {
    if (e.csDbGlEvidence.ran) {
      const freshCsDbGl = runRtlCsDbGlComparison(
        standardAcceleratorCases({
          rows: e.arrayCaseConfig.rows, cols: e.arrayCaseConfig.cols,
          randomCount: e.arrayCaseConfig.randomCount, seed: e.arrayCaseConfig.seed,
        }).map(c => ({ name: c.name, W: c.W, x: c.x })),
        e.acceleratorMode ?? 'wrap',
      )
      if (freshCsDbGl.ran !== e.csDbGlEvidence.ran)
        reasons.push('csDbGlEvidence.ran does not reproduce — evidence was altered after recording')
      if (freshCsDbGl.passed !== e.csDbGlEvidence.passed)
        reasons.push('csDbGlEvidence.passed does not reproduce — evidence was altered after recording')
      if (freshCsDbGl.rowComparisons !== e.csDbGlEvidence.rowComparisons)
        reasons.push('csDbGlEvidence.rowComparisons does not reproduce — evidence was altered after recording')
    } else {
      if (e.csDbGlEvidence.passed)
        reasons.push('csDbGlEvidence.passed=true but ran=false — fabricated result')
    }
  } catch (err) {
    reasons.push(`csDbGlEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-082: verify csDbGlMultiDimEvidence -- fabrication guard.
  try {
    if (!e.csDbGlMultiDimEvidence.anyRan && e.csDbGlMultiDimEvidence.allPassed)
      reasons.push('csDbGlMultiDimEvidence.allPassed=true but anyRan=false -- fabricated result')
    for (const r of e.csDbGlMultiDimEvidence.runs) {
      if (!r.ran && r.passed)
        reasons.push(`csDbGlMultiDimEvidence run ${r.rows}x${r.cols} ${r.mode}: passed=true but ran=false -- fabricated result`)
    }
  } catch (err) {
    reasons.push(`csDbGlMultiDimEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-085/CP-086: verify csDbGlSynthEvidence.
  // When anyRan=true: full fingerprint reproduction (catches tampered cell counts, status, etc.).
  // When anyRan=false: fabrication guard only — the not-run stub has runs:[] which differs from
  //   fresh BLOCKED runs; full reproduction is only meaningful when synthesis actually ran.
  try {
    if (e.csDbGlSynthEvidence.anyRan) {
      const csDbGlSynthRepro = reproduceCsDbGlSynthEvidence(e.csDbGlSynthEvidence)
      if (!csDbGlSynthRepro.reproducible) {
        for (const r of csDbGlSynthRepro.reasons) reasons.push(`csDbGlSynthEvidence: ${r}`)
      }
    } else {
      if (e.csDbGlSynthEvidence.allPassed)
        reasons.push('csDbGlSynthEvidence.allPassed=true but anyRan=false — fabricated result')
      if (e.csDbGlSynthEvidence.allConfigsPresent)
        reasons.push('csDbGlSynthEvidence.allConfigsPresent=true but anyRan=false — fabricated result')
      for (const r of e.csDbGlSynthEvidence.runs) {
        if (r.passed)
          reasons.push(`csDbGlSynthEvidence run ${r.rows}x${r.cols} ${r.mode}: passed=true but ran=false — fabricated result`)
      }
    }
  } catch (err) {
    reasons.push(`csDbGlSynthEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-078: verify csDbVecRtlEvidence — fabrication guard.
  try {
    if (e.csDbVecRtlEvidence.ran) {
      const freshCsDbVec = runRtlCsDbVectorComparison(
        standardAcceleratorCases({
          rows: e.arrayCaseConfig.rows, cols: e.arrayCaseConfig.cols,
          randomCount: e.arrayCaseConfig.randomCount, seed: e.arrayCaseConfig.seed,
        }).map(c => ({ name: c.name, W: c.W, x: c.x })),
        e.acceleratorMode ?? 'wrap',
      )
      if (freshCsDbVec.ran !== e.csDbVecRtlEvidence.ran)
        reasons.push('csDbVecRtlEvidence.ran does not reproduce -- evidence was altered after recording')
      if (freshCsDbVec.passed !== e.csDbVecRtlEvidence.passed)
        reasons.push('csDbVecRtlEvidence.passed does not reproduce -- evidence was altered after recording')
      if (freshCsDbVec.rowComparisons !== e.csDbVecRtlEvidence.rowComparisons)
        reasons.push('csDbVecRtlEvidence.rowComparisons does not reproduce -- evidence was altered after recording')
    } else {
      if (e.csDbVecRtlEvidence.passed)
        reasons.push('csDbVecRtlEvidence.passed=true but ran=false -- fabricated result')
    }
  } catch (err) {
    reasons.push(`csDbVecRtlEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // Hardware fingerprint self-consistency (catches tampered fields not covered above).
  const recomputedFp = computeHardwareFingerprint(e)
  if (recomputedFp !== e.fingerprint) {
    reasons.push('hardware fingerprint does not match stored value â€” evidence was altered after recording')
  }

  return { reproducible: reasons.length === 0, reasons }
}
