import crypto from 'crypto'
import { execFileSync, spawnSync } from 'child_process'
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
import {
  HW_REQUIRED_CONFIGS, HW_REQUIRED_KEYS, HW_MANIFEST_VERSION,
  hwConfigKey, screenConfigs, aggregateHwRuns, checkStoredAggregate, verifyManifestIntegrity, hwRecordShapeIssue,
  manifestConfigsWithRuns, manifestRunsFor, referenceRowOutputs, verifyVecTbOutput,
  type HwAggregate, type HwAggregateStatus, type HwScope, type HwRun, type HwConfigWithRuns,
  type RowResult, type RunTiming,
} from './hwmanifest'
import {
  CSDB_CYCLE_MODEL_VERSION, CSDB_TRACE_MIN_DIM, buildCsDbTracePlan, emitTraceStimulus, traceDigest,
  countTraceEvents, verifyTraceOutput, buildOverflowPlan, runOverflowOnCycleModel, emitOverflowVectors,
  verifyOverflowOutput,
  type CsDbTracePlan, type TraceEventCounts, type OverflowPlan, type OverflowCapture, type OverflowState,
  type ProtocolReport, type ProtocolCounts, protocolCoverageGaps, protocolCounterIssues,
} from './csdbcycle'
import { encodePreservedNetlist, decodePreservedNetlist, deriveFromNetlist, crossCheckSynthEvidence, parseYosysStat, sha256Hex, type NetlistDerivation, analyzeJsonNetlist, crossCheckJsonSynthEvidence, yosysFilesRead, JsonNetlistDerivation } from './synthevidence'

export { decodePreservedNetlist, encodePreservedNetlist } from './synthevidence'
export { protocolCoverageGaps, protocolCounterIssues } from './csdbcycle'

export const HARDWARE_HARNESS_VERSION = '0.40.0'

/** CP-086 P4 / CP-088 P2: the authoritative, deep-frozen six-configuration manifest
 *  (alias of HW_REQUIRED_CONFIGS). Reproduction always uses the complete manifest. */
export const CSDB_GL_SYNTH_EXPECTED_CONFIGS: ReadonlyArray<{ readonly rows: number; readonly cols: number; readonly mode: 'wrap' | 'saturate' }> = HW_REQUIRED_CONFIGS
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

export type RtlSimFailureKind = 'toolchain-missing' | 'compile-error' | 'runtime-error' | 'invalid-input' | null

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
  /** CP-089: cycle-exact SW-model vs RTL event trace (all six manifest configs, internal probes). */
  csDbTraceRtlEvidence: CsDbTraceResult
  /** CP-089: cycle-exact SW-model vs synthesized-netlist event trace (all six manifest configs, ports). */
  csDbTraceGlEvidence: CsDbTraceResult
  /** CP-090 P1: RTL traces on the stress shapes that reach the DONE-before-output-valid window. */
  csDbTraceStressRtlEvidence: CsDbTraceResult
  /** CP-091 P1: the same stress traces replayed on the synthesized gate-level netlist. */
  csDbTraceStressGlEvidence: CsDbTraceResult
  /** CP-091 P4: SymbiYosys proofs, bounded checks and covers of the protocol (release evidence only). */
  formalEvidence: CsDbFormalResult
  /** CP-089: genuine INT32 overflow and saturation on the RTL (4×4, wrap and saturate). */
  overflowRtlEvidence: CsDbOverflowResult
  /** CP-089: extended — genuine overflow on the synthesized netlist (only when opts.glOverflow). */
  overflowGlEvidence: CsDbOverflowResult
  /** CP-088/CP-089: hardware acceptance, derived from every required section's run records. */
  hardwareAcceptance: HardwareAcceptance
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
    // CP-088 P3: exact row-level verification against the BigInt reference + measured clock events.
    const exactV = verifyVecTbOutput(sim, { rows, cols, saturate, expected: referenceRowOutputs(runs, mode) })
    if (!exactV.ok) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `RTL CsDb vec testbench output failed exact verification: ${exactV.reasons.slice(0, 3).join('; ')}`,
        output: sim.trim(), vectorHash, tbSourceHash }
    }
    // CP-090 P4: the bounded, exactly-verified measurement — never a default.
    const overlapCycles = exactV.overlapCycles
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
  /** CP-089: synthesis parameters actually used, and the hash of the netlist bytes simulated. */
  synthParams?: Record<string, number>
  compiledNetlistHash?: string
  tbParams?: string
  validationReasons?: string[]
}

/**
 * CP-081 / CP-089: synthesize goga_double_buffer_accelerator to a gate-level netlist and verify
 * ONE configuration against it. CP-089: routed through the CP-088 GL path — the netlist is
 * synthesized with the runs' own ROWS/COLS and the requested SATURATE using the authoritative
 * script (previously a static 4×4 wrap script/testbench was used for every request), the
 * compiled netlist is hash-bound, and every row is checked exactly. NEVER fabricates a pass.
 */
export function runRtlCsDbGlComparison(
  runs: Array<{ name: string; W: number[][]; x: number[] }>,
  mode: 'wrap' | 'saturate' = 'wrap',
  rtlDir: string = path.join(__dirname, 'rtl'),
): CsDbGlResult {
  const list = Array.isArray(runs) ? runs : []
  const rows = Array.isArray(list[0]?.W) ? list[0].W.length : 0
  const cols = Array.isArray(list[0]?.x) ? list[0].x.length : 0
  const sat: 0 | 1 = mode === 'saturate' ? 1 : 0
  let vectorHash = ''
  try { vectorHash = sha256Text(emitCsDbVectorFile(list, mode)) } catch { vectorHash = '(error)' }
  const res = runRtlCsDbGlMultiDim([{ rows, cols, mode, runs: list }], rtlDir)
  const r = res.runs[0]
  if (!r) {
    return {
      ran: false, passed: false, output: '', failureKind: 'invalid-input',
      blocker: `rejected before execution: ${res.rejectedDims.map(d => d.reason).join('; ') || 'no valid configuration'}`,
      runsAttempted: list.length, rowComparisons: 0, vectorHash, glNetlistHash: '',
      synthScriptHash: rows > 0 && cols > 0 ? sha256Text(buildCsDbGlSynthScript(rows, cols, sat)) : '(invalid)',
      overlapCycles: 0, synthParams: { ROWS: rows, COLS: cols, SATURATE: sat }, compiledNetlistHash: '', tbParams: '', validationReasons: [],
    }
  }
  return {
    ran: r.ran, passed: r.passed, output: r.simLog, blocker: r.blocker, failureKind: r.failureKind,
    runsAttempted: r.runsAttempted, rowComparisons: Math.max(0, r.rowComparisons), vectorHash: r.vectorHash,
    glNetlistHash: r.glNetlistHash, synthScriptHash: r.synthScriptHash, overlapCycles: Math.max(0, r.overlapCycles),
    synthParams: r.synthParams, compiledNetlistHash: r.compiledNetlistHash, tbParams: r.tbParams,
    validationReasons: r.validationReasons,
  }
}

// ── CP-082/CP-088: CsDb gate-level multi-dimension ─────────────────────────

/** CP-088: a GL run binds the exact synthesized netlist it simulated. */
export interface CsDbGlMultiDimRunResult extends VecSimRunRecord {
  /** SHA-256 of the raw netlist bytes Yosys wrote. */
  glNetlistHash: string
  /** SHA-256 of the netlist file re-read immediately before it was compiled for simulation. */
  compiledNetlistHash: string
  normalizedStructuralHash: string
  synthScript: string
  synthScriptHash: string
  synthParams: Record<string, number>
  yosysVersion: string
  synthExitCode: number
  checkPassed: boolean
  totalCells: number
  /** Raw Yosys log — preserved, never part of a fingerprint. */
  synthLog: string
  synthLogHash: string
}

export interface CsDbGlMultiDimResult {
  runs: CsDbGlMultiDimRunResult[]
  allPassed: boolean
  anyRan: boolean
  rejectedDims: Array<{ rows: number; cols: number; reason: string }>
  aggregate: HwAggregate
  manifestVersion: string
}

/** CP-088: the single synthesis script used by BOTH GL synthesis evidence and GL simulation. */
export function buildCsDbGlSynthScript(rows: number, cols: number, saturate: 0 | 1): string {
  return [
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
    `tee -q -o goga_double_buffer_stat.json stat -json`,
    `check -assert`,
    `write_verilog -noattr goga_double_buffer_gl.v`,
    `write_json goga_double_buffer_gl.json`,
  ].join('\n') + '\n'
}

/** CP-088: structural acceptance checks on a Yosys log (shared by synthesis and GL simulation). */
function assessYosysSynth(yosysOut: string): { totalCells: number; checkPassed: boolean; failureReasons: string[] } {
  const hasFail = /\b(error|assert)\b/i.test(yosysOut)
  const cellMatches = [...yosysOut.matchAll(/(\d+)\s+cells/gi)]
  const totalCells = cellMatches.length > 0 ? Number(cellMatches[cellMatches.length - 1][1]) : 0
  const checkPassed = extractCheckPassed(yosysOut)
  const failureReasons: string[] = []
  if (hasFail) failureReasons.push('Yosys output contains error/assert keyword')
  if (totalCells === 0) failureReasons.push('Yosys stat reported zero cells')
  if (!checkPassed) failureReasons.push('check -assert did not report 0 problems')
  return { totalCells, checkPassed, failureReasons }
}

/** Generate a GL testbench source for a specific ROWS/COLS (hardcoded localparam). */
function generateGlTbSource(rows: number, cols: number, saturate: 0 | 1 = 0): string {
  const accW = rows * 32
  const ovfW = rows
  const validW = rows
  const ackW = rows
  const ackAll = `${rows}'b${'1'.repeat(rows)}`
  const rowBits = Math.ceil(Math.log2(Math.max(rows, 2)))
  return `\`timescale 1ns/1ps
module double_buffer_gl_tb;
  localparam int ROWS = ${rows};
  localparam int COLS = ${cols};
  localparam int SATURATE = ${saturate};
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
  // CP-088: measured clock events (not assigned constants).
  integer clk_edges;
  initial clk_edges = 0;
  always @(posedge clk) if (rst_n) clk_edges <= clk_edges + 1;
  integer start_edge   [256];
  integer capture_edge [256];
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
    capture_edge[run_idx] = clk_edges;
    for (int r = 0; r < ROWS; r++) begin
      captured_acc[run_idx][r] = acc[r*32 +: 32];
      captured_ovf[run_idx][r] = ovf[r];
    end
    @(posedge clk); #1;
    ack = ${ackAll};
    @(posedge clk); #1;
    ack = ${rows}'b0;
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
          start = 1'b1; start_edge[la] = clk_edges; load_started[la] = 1;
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
      $display("RUN_TIMING: run=%0d start_edge=%0d capture_edge=%0d", ri3, start_edge[ri3], capture_edge[ri3]);
      for (int r = 0; r < ROWS; r++) begin
        row_comparisons++;
        $display("ROW_RESULT: run=%0d row=%0d acc=%0d ovf=%0d", ri3, r, captured_acc[ri3][r], captured_ovf[ri3][r]);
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
    @(posedge clk); #1;
    $display("CLOCK_EDGES: %0d", clk_edges);
    $display("FREE_CYC: %0d", free_cyc);
    $display("OVERLAP_CYCLES: %0d", overlap_count);
    $display("TB_PARAMS: rows=%0d cols=%0d saturate=%0d", ROWS, COLS, SATURATE);
    if (fail_count == 0 && runs_passed == n_runs) begin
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
 * CP-082 / CP-088 P4: for every accepted configuration, synthesize a gate-level netlist with
 * the SAME script used by the GL synthesis evidence (structural checks required), re-hash the
 * exact netlist file immediately before compiling it, simulate it with a generated testbench,
 * and verify the output exactly. allPassed requires the complete manifest. NEVER fabricates a pass.
 */
export function runRtlCsDbGlMultiDim(
  configs: Array<{ rows: number; cols: number; mode: 'wrap' | 'saturate'; runs: Array<{ name: string; W: number[][]; x: number[] }> }>,
  rtlDir: string = path.join(__dirname, 'rtl'),
): CsDbGlMultiDimResult {
  const { accepted, rejectedDims } = screenConfigs(configs, true)
  const tc = probeRtlToolchain()
  const rtlEnv = buildRtlEnv()
  const depHashes: Record<string, string> = {}
  for (const f of CSDB_RTL_SOURCE_FILES) depHashes[f] = fileHash(path.join(rtlDir, f))
  const runs: CsDbGlMultiDimRunResult[] = []

  for (const cfg of accepted) {
    const { rows, cols, mode } = cfg
    const key = hwConfigKey(cfg)
    const saturate: 0 | 1 = mode === 'saturate' ? 1 : 0
    const tbSource = generateGlTbSource(rows, cols, saturate)
    const synthScript = buildCsDbGlSynthScript(rows, cols, saturate)
    const toolsOk = tc.synthesisAvailable && tc.simulatorAvailable
    const base: CsDbGlMultiDimRunResult = {
      ...blankVecRecord(cfg, toolsOk ? '' : (tc.blockerMessage || 'RTL synthesis/simulation toolchain unavailable'),
        toolsOk ? null : 'toolchain-missing', { tbSourceHash: sha256Text(tbSource), depHashes }),
      glNetlistHash: '', compiledNetlistHash: '', normalizedStructuralHash: '',
      synthScript, synthScriptHash: sha256Text(synthScript),
      synthParams: { ROWS: rows, COLS: cols, SATURATE: saturate },
      yosysVersion: '', synthExitCode: -1, checkPassed: false, totalCells: 0, synthLog: '', synthLogHash: '',
    }
    if (!toolsOk) { runs.push(base); continue }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `goga-csdb-gl-${rows}x${cols}-`))
    try {
      for (const f of CSDB_RTL_SOURCE_FILES) fs.copyFileSync(path.join(rtlDir, f), path.join(tmp, f))
      const synthScriptPath = path.join(tmp, 'synth_gl.ys')
      fs.writeFileSync(synthScriptPath, synthScript)
      let yosysOut: string
      try {
        yosysOut = execFileSync('yosys', ['-s', synthScriptPath],
          { encoding: 'utf8', timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv, cwd: tmp })
      } catch (err: any) {
        const log = String(err?.stdout ?? '') + String(err?.stderr ?? '')
        runs.push({ ...base, failureKind: 'runtime-error', synthExitCode: err?.status ?? 1,
          blocker: `Yosys GL synthesis failed ${key}: ${errText(err)}`,
          synthLog: log, synthLogHash: sha256Text(log), yosysVersion: extractYosysVersion(log) })
        continue
      }
      const synthChecks = assessYosysSynth(yosysOut)
      const glNetlistPath = path.join(tmp, 'goga_double_buffer_gl.v')
      const glNetlistHash = fileHash(glNetlistPath)
      let normalizedStructuralHash = ''
      try { normalizedStructuralHash = sha256Text(normalizeNetlist(fs.readFileSync(glNetlistPath, 'utf8'))) } catch { normalizedStructuralHash = '(error)' }
      const synthPart = {
        glNetlistHash, normalizedStructuralHash, synthExitCode: 0,
        yosysVersion: extractYosysVersion(yosysOut), checkPassed: synthChecks.checkPassed,
        totalCells: synthChecks.totalCells, synthLog: yosysOut, synthLogHash: sha256Text(yosysOut),
      }
      if (glNetlistHash === '(not found)') {
        runs.push({ ...base, ...synthPart, failureKind: 'runtime-error', blocker: `Yosys did not produce a netlist for ${key}` })
        continue
      }
      if (synthChecks.failureReasons.length > 0) {
        runs.push({ ...base, ...synthPart, failureKind: 'runtime-error',
          blocker: `GL synthesis structural checks failed for ${key}: ${synthChecks.failureReasons.join('; ')}` })
        continue
      }
      const tbPath = path.join(tmp, 'double_buffer_gl_tb.sv')
      fs.writeFileSync(tbPath, tbSource)
      // Bind the EXACT bytes handed to the simulator to the synthesized netlist.
      const compiledNetlistHash = fileHash(glNetlistPath)
      if (compiledNetlistHash !== glNetlistHash) {
        runs.push({ ...base, ...synthPart, compiledNetlistHash, failureKind: 'runtime-error',
          blocker: `netlist changed between synthesis and simulation for ${key}` })
        continue
      }
      const sim = executeVecSim({
        cfg, tmp, rtlEnv, ivPreArgs: [], srcFiles: [glNetlistPath, tbPath],
        base: { ...base, blocker: null, failureKind: null },
      })
      runs.push({ ...base, ...sim, ...synthPart, compiledNetlistHash,
        tbSourceHash: base.tbSourceHash, depHashes: base.depHashes })
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  }

  const aggregate = aggregateHwRuns(runs, rejectedDims, glRunInconsistencies)
  return { runs, allPassed: aggregate.allPassed, anyRan: aggregate.anyRan, rejectedDims, aggregate, manifestVersion: HW_MANIFEST_VERSION }
}

/** CP-088: GL-specific per-run consistency on top of the vector-sim rules. */
function glRunInconsistencies(r: CsDbGlMultiDimRunResult): string[] {
  const out = vecRunInconsistencies(r)
  if (r.synthLog && r.synthLogHash !== sha256Text(r.synthLog)) out.push('synthLogHash does not match synthLog')
  if (!r.passed) return out
  if (!/^[0-9a-f]{64}$/.test(r.glNetlistHash ?? '')) out.push('passed without a synthesized netlist hash')
  if (r.compiledNetlistHash !== r.glNetlistHash) out.push('simulated netlist hash differs from synthesized netlist hash')
  if (!r.checkPassed) out.push('passed without a clean structural check')
  if (!(r.totalCells > 0)) out.push('passed with zero synthesized cells')
  if (r.synthExitCode !== 0) out.push(`passed with synthesis exit code ${String(r.synthExitCode)}`)
  if (r.synthScriptHash !== sha256Text(r.synthScript ?? '')) out.push('synthScriptHash does not match synthScript')
  const sat: 0 | 1 = r.mode === 'saturate' ? 1 : 0
  if (r.synthScript !== buildCsDbGlSynthScript(r.rows, r.cols, sat)) out.push('synthScript is not the authoritative GL synthesis script')
  // CP-090 P4: synthesis measurements re-derive from the preserved log.
  if (!r.synthLog) { out.push('passed without a preserved synthesis log'); return out }
  const fromLog = assessYosysSynth(r.synthLog)
  if (fromLog.totalCells !== r.totalCells) out.push(`totalCells=${String(r.totalCells)} is not what the preserved synthesis log reports (${fromLog.totalCells})`)
  if (fromLog.checkPassed !== r.checkPassed) out.push('checkPassed does not derive from the preserved synthesis log')
  if (extractYosysVersion(r.synthLog) !== r.yosysVersion) out.push(`yosysVersion=${String(r.yosysVersion)} is not what the preserved synthesis log reports`)
  const st = parseYosysStat(r.synthLog)
  if (!st.hierarchy || st.hierarchy.cells !== r.totalCells) out.push('preserved synthesis log has no design hierarchy total matching totalCells')
  return out
}

export function notRunGlMultiDimResult(): CsDbGlMultiDimResult {
  const aggregate = aggregateHwRuns([], [])
  return { runs: [], allPassed: aggregate.allPassed, anyRan: aggregate.anyRan, rejectedDims: [], aggregate, manifestVersion: HW_MANIFEST_VERSION }
}

function glRunStable(r: CsDbGlMultiDimRunResult) {
  return {
    ...vecRunStable(r),
    glNetlistHash: r.glNetlistHash, compiledNetlistHash: r.compiledNetlistHash,
    normalizedStructuralHash: r.normalizedStructuralHash, synthScriptHash: r.synthScriptHash,
    synthParams: r.synthParams, yosysVersion: r.yosysVersion, synthExitCode: r.synthExitCode,
    checkPassed: r.checkPassed, totalCells: r.totalCells,
  }
}

/** CP-088 P4: deterministic fingerprint of the GL multi-dim section (logs excluded). */
export function computeCsDbGlMultiDimFingerprint(res: CsDbGlMultiDimResult): string {
  return exactHash({
    manifestVersion: res.manifestVersion ?? null,
    allPassed: res.allPassed, anyRan: res.anyRan, aggregate: res.aggregate ?? null,
    rejectedDims: (res.rejectedDims ?? []).map(d => d.reason),
    runs: (res.runs ?? []).map(glRunStable),
  })
}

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
  /** CP-084 P3: full Yosys stdout/stderr log — preserved, never part of a fingerprint. */
  synthLog: string
  /** CP-088 P4: SHA-256 of synthLog (preserved separately from deterministic results). */
  synthLogHash: string
  /** CP-088 P4: SHA-256 of synthScript. */
  synthScriptHash: string
  /** CP-086 P5: SHA-256 of the raw gate-level Verilog netlist bytes. */
  rawNetlistHash: string
  /** CP-086 P5: SHA-256 of the netlist with comments/whitespace stripped (structural hash). */
  normalizedStructuralHash: string
  /** CP-086 P1: reasons synthesis was not accepted as VERIFIED (empty when VERIFIED). */
  failureReasons: string[]
  /**
   * CP-090 P4: the gate-level netlist itself, preserved as gzip + base64 (decodePreservedNetlist).
   * Preserved like the log — never part of a fingerprint; rawNetlistHash binds its bytes.
   */
  netlist: string
  /** CP-090 P4: structural measurements re-derived from the preserved netlist (null until synthesized). */
  derivedFromNetlist: NetlistDerivation | null
  /** CP-091 P3: Yosys write_json netlist, preserved as gzip + base64 (never fingerprinted). */
  jsonNetlist: string
  /** CP-091 P3: SHA-256 of the JSON netlist text. */
  jsonNetlistHash: string
  /** CP-091 P3: Yosys `stat -json` output, preserved (never fingerprinted). */
  statJson: string
  statJsonHash: string
  /** CP-091 P3: cells, flops, port directions, connectivity and cell library derived from the JSON netlist. */
  derivedFromJson: JsonNetlistDerivation | null
  /** CP-091 P3: source files Yosys actually read, from the preserved log. */
  filesRead: string[]
  /** CP-091 P3: SHA-256 over the sorted (file, hash) dependency list. */
  rtlDependencyHash: string
}

export interface CsDbGlSynthResult {
  runs: CsDbGlSynthRunResult[]
  /** CP-088 P1: true only when all six manifest configs executed and are VERIFIED. */
  allPassed: boolean
  anyRan: boolean
  rejectedDims: Array<{ rows: number; cols: number; reason: string }>
  /** CP-086 P2/P3: true when all 6 expected configs are present and passed. */
  allConfigsPresent: boolean
  /** CP-086 P3: keys of expected configs missing (or not passed) from the run results. */
  missingConfigs: string[]
  /** CP-088: aggregate derived from the run records against the authoritative manifest. */
  aggregate: HwAggregate
  manifestVersion: string
}

/** CP-086 P5: strip comments and collapse whitespace for a structural netlist hash. */
function normalizeNetlist(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')  // block comments
    .replace(/\/\/[^\n]*/g, ' ')         // line comments
    .replace(/\s+/g, ' ')
    .trim()
}

/** CP-091 P3: canonical hash over a (file -> sha256) dependency map. */
export function rtlDependencyHash(hashes: Record<string, string> | undefined | null): string {
  const entries = Object.entries(hashes ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return sha256Text(JSON.stringify(entries))
}

/** CP-091 P3: a dependency map must name exactly the RTL sources, each with a SHA-256. */
export function dependencyIssues(hashes: unknown, required: ReadonlyArray<string>, filesRead?: ReadonlyArray<string>): string[] {
  const out: string[] = []
  if (!hashes || typeof hashes !== 'object' || Array.isArray(hashes)) return ['dependency hashes are missing']
  const h = hashes as Record<string, unknown>
  for (const f of required) {
    if (!(f in h)) out.push(`dependency ${f} has no recorded hash`)
    else if (typeof h[f] !== 'string' || !/^[0-9a-f]{64}$/.test(h[f] as string)) out.push(`dependency ${f} hash ${JSON.stringify(h[f])} is not a SHA-256`)
  }
  for (const f of Object.keys(h)) if (!required.includes(f)) out.push(`unexpected dependency ${f}`)
  if (filesRead) {
    const want = [...required].sort()
    for (const f of want) if (!filesRead.includes(f)) out.push(`Yosys did not read dependency ${f}`)
    for (const f of filesRead) if (!want.includes(f)) out.push(`Yosys read ${f}, which is not a recorded dependency`)
  }
  return out
}

/** CP-088: synthesis-specific per-run consistency rules. */
function synthRunInconsistencies(r: CsDbGlSynthRunResult): string[] {
  const out: string[] = []
  if (r.synthLog && r.synthLogHash !== sha256Text(r.synthLog)) out.push('synthLogHash does not match synthLog')
  if (r.synthStatus === 'VERIFIED' && !r.passed) out.push('synthStatus=VERIFIED but passed=false')
  if (!r.passed) return out
  if (r.synthStatus !== 'VERIFIED') out.push(`passed=true but synthStatus=${String(r.synthStatus)}`)
  if (!r.checkPassed) out.push('passed without a clean structural check')
  if (!(r.totalCells > 0)) out.push('passed with zero cells')
  if (r.exitCode !== 0) out.push(`passed with exit code ${String(r.exitCode)}`)
  if (!/^[0-9a-f]{64}$/.test(r.rawNetlistHash ?? '')) out.push('passed without a netlist hash')
  if (r.glNetlistHash !== r.rawNetlistHash) out.push('glNetlistHash differs from rawNetlistHash')
  if (Array.isArray(r.failureReasons) && r.failureReasons.length > 0) out.push('passed despite failure reasons')
  const sat: 0 | 1 = r.mode === 'saturate' ? 1 : 0
  if (r.synthScript !== buildCsDbGlSynthScript(r.rows, r.cols, sat)) out.push('synthScript is not the authoritative GL synthesis script')
  if (!r.synthParams || r.synthParams.ROWS !== r.rows || r.synthParams.COLS !== r.cols || r.synthParams.SATURATE !== sat)
    out.push('synthParams do not match the declared configuration')
  if (!r.synthLog) { out.push('passed without a preserved synthesis log'); return out }
  // CP-090 P4: every measurement re-derives from the preserved log and the preserved netlist.
  const fromLog = assessYosysSynth(r.synthLog)
  if (fromLog.totalCells !== r.totalCells) out.push(`totalCells=${String(r.totalCells)} is not what the preserved log reports (${fromLog.totalCells})`)
  if (fromLog.checkPassed !== r.checkPassed) out.push('checkPassed does not derive from the preserved log')
  if (fromLog.failureReasons.length > 0) out.push(`preserved log does not pass the structural checks: ${fromLog.failureReasons.join('; ')}`)
  if (extractYosysVersion(r.synthLog) !== r.yosysVersion) out.push(`yosysVersion=${String(r.yosysVersion)} is not what the preserved log reports`)
  let net = ''
  try { net = decodePreservedNetlist(r.netlist) } catch (err) { out.push(`passed without a decodable preserved netlist: ${errText(err)}`); return out }
  if (sha256Hex(net) !== r.rawNetlistHash) out.push('preserved netlist does not hash to rawNetlistHash')
  if (sha256Text(normalizeNetlist(net)) !== r.normalizedStructuralHash) out.push('normalizedStructuralHash does not derive from the preserved netlist')
  let derived: NetlistDerivation | null = null
  try { derived = deriveFromNetlist(net) } catch (err) { out.push(`preserved netlist cannot be analysed: ${errText(err)}`) }
  if (derived && JSON.stringify(derived) !== JSON.stringify(r.derivedFromNetlist)) out.push('derivedFromNetlist does not derive from the preserved netlist')
  for (const x of crossCheckSynthEvidence(r.synthLog, net, r.rows, r.cols)) out.push(`log/netlist cross-check: ${x}`)
  // CP-091 P3: dependencies, and the machine-readable netlist and statistics.
  for (const x of dependencyIssues(r.sourceHashes, CSDB_RTL_SOURCE_FILES, r.filesRead)) out.push(x)
  if (JSON.stringify(yosysFilesRead(r.synthLog)) !== JSON.stringify(r.filesRead)) out.push('filesRead does not derive from the preserved log')
  if (r.rtlDependencyHash !== rtlDependencyHash(r.sourceHashes)) out.push('rtlDependencyHash does not derive from sourceHashes')
  let json = ''
  try { json = decodePreservedNetlist(r.jsonNetlist) } catch (err) { out.push(`passed without a decodable machine-readable netlist: ${errText(err)}`); return out }
  if (sha256Hex(json) !== r.jsonNetlistHash) out.push('preserved JSON netlist does not hash to jsonNetlistHash')
  if (typeof r.statJson !== 'string' || !r.statJson) { out.push('passed without preserved stat -json output'); return out }
  if (sha256Hex(r.statJson) !== r.statJsonHash) out.push('preserved stat -json does not hash to statJsonHash')
  let dj: JsonNetlistDerivation | null = null
  try { dj = analyzeJsonNetlist(json) } catch (err) { out.push(`preserved JSON netlist cannot be analysed: ${errText(err)}`) }
  if (dj && JSON.stringify(dj) !== JSON.stringify(r.derivedFromJson)) out.push('derivedFromJson does not derive from the preserved JSON netlist')
  if (dj && dj.totalCells !== r.totalCells) out.push(`totalCells=${String(r.totalCells)} differs from the JSON netlist (${dj.totalCells})`)
  for (const x of crossCheckJsonSynthEvidence(json, r.statJson, r.synthLog, net, r.rows, r.cols)) out.push(`machine-readable cross-check: ${x}`)
  return out
}


function synthCompleteness(runs: CsDbGlSynthRunResult[]): { allConfigsPresent: boolean; missingConfigs: string[] } {
  const passedKeys = new Set(runs.filter(r => r.passed).map(r => hwConfigKey(r)))
  const missingConfigs = HW_REQUIRED_KEYS.filter(k => !passedKeys.has(k))
  return { allConfigsPresent: missingConfigs.length === 0, missingConfigs }
}

export function notRunGlSynthResult(): CsDbGlSynthResult {
  const aggregate = aggregateHwRuns([], [])
  return { runs: [], allPassed: false, anyRan: false, rejectedDims: [], ...synthCompleteness([]), aggregate, manifestVersion: HW_MANIFEST_VERSION }
}

/**
 * CP-083/CP-084/CP-086/CP-088: synthesize goga_double_buffer_accelerator for multiple configs.
 * Rejects invalid, duplicate configs. VERIFIED requires exit 0, cells > 0 and `check -assert`.
 * CP-088 P1: allPassed requires EVERY manifest config to execute and be VERIFIED; a partial
 * collection is diagnostic only. Logs and their hashes are preserved but not fingerprinted.
 * Synthesis only (no simulation). NEVER fabricates a pass.
 */
export function runRtlCsDbGlSynth(
  configs: Array<{ rows: number; cols: number; mode: 'wrap' | 'saturate' }>,
  rtlDir: string = path.join(__dirname, 'rtl'),
): CsDbGlSynthResult {
  const { accepted, rejectedDims } = screenConfigs(configs, false)
  const results: CsDbGlSynthRunResult[] = []
  const tc = probeRtlToolchain()
  const rtlEnv = buildRtlEnv()

  for (const cfg of accepted) {
    const { rows, cols, mode } = cfg
    const key = hwConfigKey(cfg)
    const saturate: 0 | 1 = mode === 'saturate' ? 1 : 0
    const synthParams: Record<string, number> = { ROWS: rows, COLS: cols, SATURATE: saturate }
    const sourceHashes: Record<string, string> = {}
    for (const f of CSDB_RTL_SOURCE_FILES) sourceHashes[f] = fileHash(path.join(rtlDir, f))
    const synthScript = buildCsDbGlSynthScript(rows, cols, saturate)
    const noRun: CsDbGlSynthRunResult = {
      rows, cols, mode, ran: false, passed: false,
      totalCells: 0, glNetlistHash: '', checkPassed: false,
      blocker: tc.blockerMessage || 'Yosys unavailable', failureKind: 'toolchain-missing',
      synthStatus: 'BLOCKED', sourceHashes, synthScript: '', synthParams,
      yosysVersion: '', exitCode: -1, synthLog: '', synthLogHash: '', synthScriptHash: '',
      rawNetlistHash: '', normalizedStructuralHash: '', failureReasons: ['toolchain not available'],
      netlist: '', derivedFromNetlist: null,
      jsonNetlist: '', jsonNetlistHash: '', statJson: '', statJsonHash: '', derivedFromJson: null, filesRead: [],
      rtlDependencyHash: rtlDependencyHash(sourceHashes),
    }
    if (!tc.synthesisAvailable) { results.push(noRun); continue }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `goga-csdb-glsynth-${rows}x${cols}-`))
    try {
      for (const f of CSDB_RTL_SOURCE_FILES) fs.copyFileSync(path.join(rtlDir, f), path.join(tmp, f))
      const synthScriptPath = path.join(tmp, 'synth_gl.ys')
      fs.writeFileSync(synthScriptPath, synthScript)
      const scriptPart = { synthScript, synthScriptHash: sha256Text(synthScript) }

      let yosysOut: string
      try {
        yosysOut = execFileSync('yosys', ['-s', synthScriptPath],
          { encoding: 'utf8', timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv, cwd: tmp })
      } catch (err: any) {
        const exitCode = err?.status ?? 1
        const errOut = String(err?.stdout ?? '') + String(err?.stderr ?? '')
        results.push({ ...noRun, ...scriptPart, ran: true, failureKind: 'runtime-error', synthStatus: 'FAILED',
          blocker: `Yosys GL synth failed ${key}: ${errText(err)}`,
          exitCode, synthLog: errOut, synthLogHash: sha256Text(errOut), yosysVersion: extractYosysVersion(errOut),
          failureReasons: [`Yosys exited with code ${exitCode}`] })
        continue
      }
      const glNetlistPath = path.join(tmp, 'goga_double_buffer_gl.v')
      const rawNetlistHash = fileHash(glNetlistPath)
      const yosysVersion = extractYosysVersion(yosysOut)
      const logPart = { synthLog: yosysOut, synthLogHash: sha256Text(yosysOut), yosysVersion, exitCode: 0 }
      if (rawNetlistHash === '(not found)') {
        results.push({ ...noRun, ...scriptPart, ...logPart, ran: true, failureKind: 'runtime-error', synthStatus: 'FAILED',
          blocker: `Yosys GL synth did not produce netlist for ${key}`,
          failureReasons: ['netlist file not produced'] })
        continue
      }
      let normalizedStructuralHash = ''
      let netlistText = ''
      try { netlistText = fs.readFileSync(glNetlistPath, 'utf8'); normalizedStructuralHash = sha256Text(normalizeNetlist(netlistText)) }
      catch { normalizedStructuralHash = '(error)' }
      const { totalCells, checkPassed, failureReasons } = assessYosysSynth(yosysOut)
      // CP-090 P4: preserve the netlist and cross-check it against the log and the configuration.
      const netPart = { netlist: netlistText ? encodePreservedNetlist(netlistText) : '', derivedFromNetlist: null as NetlistDerivation | null }
      try { netPart.derivedFromNetlist = deriveFromNetlist(netlistText) } catch { netPart.derivedFromNetlist = null }
      if (sha256Hex(netlistText) !== rawNetlistHash) failureReasons.push('netlist text read back does not match the netlist file hash')
      for (const x of crossCheckSynthEvidence(yosysOut, netlistText, rows, cols)) failureReasons.push(`log/netlist cross-check: ${x}`)
      // CP-091 P3: machine-readable netlist + statistics, cross-checked; dependencies verified.
      let jsonText = '', statText = ''
      try { jsonText = fs.readFileSync(path.join(tmp, 'goga_double_buffer_gl.json'), 'utf8') } catch { jsonText = '' }
      try { statText = fs.readFileSync(path.join(tmp, 'goga_double_buffer_stat.json'), 'utf8') } catch { statText = '' }
      const jsonPart = {
        jsonNetlist: jsonText ? encodePreservedNetlist(jsonText) : '', jsonNetlistHash: jsonText ? sha256Hex(jsonText) : '',
        statJson: statText, statJsonHash: statText ? sha256Hex(statText) : '',
        derivedFromJson: null as JsonNetlistDerivation | null, filesRead: yosysFilesRead(yosysOut),
      }
      if (!jsonText) failureReasons.push('machine-readable JSON netlist was not produced')
      if (!statText) failureReasons.push('stat -json output was not produced')
      try { jsonPart.derivedFromJson = analyzeJsonNetlist(jsonText) } catch { jsonPart.derivedFromJson = null }
      if (jsonText && statText) for (const x of crossCheckJsonSynthEvidence(jsonText, statText, yosysOut, netlistText, rows, cols)) failureReasons.push(`machine-readable cross-check: ${x}`)
      if (jsonPart.derivedFromJson && jsonPart.derivedFromJson.totalCells !== totalCells) failureReasons.push('JSON netlist cell count differs from the log')
      for (const x of dependencyIssues(sourceHashes, CSDB_RTL_SOURCE_FILES, jsonPart.filesRead)) failureReasons.push(x)
      if (failureReasons.length > 0) {
        results.push({ ...noRun, ...scriptPart, ...logPart, ...netPart, ...jsonPart, ran: true, failureKind: 'runtime-error', synthStatus: 'FAILED',
          blocker: `Yosys GL synth did not pass all checks for ${key}: ${failureReasons.join('; ')}`,
          totalCells, glNetlistHash: rawNetlistHash, checkPassed, rawNetlistHash, normalizedStructuralHash, failureReasons })
        continue
      }
      results.push({
        rows, cols, mode, ran: true, passed: true,
        totalCells, glNetlistHash: rawNetlistHash, checkPassed: true, blocker: null, failureKind: null,
        synthStatus: 'VERIFIED', sourceHashes, synthParams, ...scriptPart, ...logPart,
        rawNetlistHash, normalizedStructuralHash, failureReasons: [], ...netPart, ...jsonPart,
        rtlDependencyHash: rtlDependencyHash(sourceHashes),
      })
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  }

  const aggregate = aggregateHwRuns(results, rejectedDims, synthRunInconsistencies)
  return {
    runs: results, allPassed: aggregate.allPassed, anyRan: aggregate.anyRan, rejectedDims,
    ...synthCompleteness(results), aggregate, manifestVersion: HW_MANIFEST_VERSION,
  }
}

// ── CP-085/CP-088: CsDb GL synthesis reproduction ───────────────────────────

/**
 * CP-085 P1 / CP-088 P4: deterministic fingerprint over a CsDbGlSynthResult. Binds source
 * dependencies, parameters, the script and its hash, tool version, exit code, verdicts, cell
 * count, netlist hashes and the derived aggregate. Logs and log hashes are NOT bound.
 */
export function computeCsDbGlSynthFingerprint(result: CsDbGlSynthResult): string {
  return exactHash({
    manifestVersion: result.manifestVersion ?? null,
    allPassed: result.allPassed,
    anyRan: result.anyRan,
    aggregate: result.aggregate ?? null,
    allConfigsPresent: result.allConfigsPresent,
    missingConfigs: result.missingConfigs,
    rejectedDims: (result.rejectedDims ?? []).map(d => d.reason),
    runs: (result.runs ?? []).map(synthRunStable),
  })
}

function synthRunStable(r: CsDbGlSynthRunResult) {
  return {
    rows: r.rows, cols: r.cols, mode: r.mode,
    ran: r.ran, passed: r.passed,
    synthStatus: r.synthStatus,
    synthParams: r.synthParams,
    sourceHashes: r.sourceHashes,
    synthScript: r.synthScript,
    synthScriptHash: r.synthScriptHash,
    yosysVersion: r.yosysVersion,
    exitCode: r.exitCode,
    totalCells: r.totalCells,
    checkPassed: r.checkPassed,
    rawNetlistHash: r.rawNetlistHash,
    normalizedStructuralHash: r.normalizedStructuralHash,
    failureReasons: r.failureReasons,
    derivedFromNetlist: r.derivedFromNetlist ?? null,
    jsonNetlistHash: r.jsonNetlistHash ?? '',
    statJsonHash: r.statJsonHash ?? '',
    derivedFromJson: r.derivedFromJson ?? null,
    filesRead: r.filesRead ?? [],
    rtlDependencyHash: r.rtlDependencyHash ?? '',
  }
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
 * CP-085 P2 / CP-088 P2: re-run CsDb GL synthesis for the COMPLETE authoritative manifest
 * (never just the configs the stored evidence chose to include) and verify the stored result.
 * The stored aggregate must derive from its runs; stored evidence that does not cover the
 * manifest is reported as not reproducible as acceptance. NEVER fabricates a pass.
 */
export function reproduceCsDbGlSynthEvidence(
  stored: CsDbGlSynthResult,
  rtlDir: string = path.join(__dirname, 'rtl'),
): CsDbGlSynthReproduction {
  const reasons: string[] = []
  const storedFingerprint = computeCsDbGlSynthFingerprint(stored)

  if (!stored.anyRan && stored.allPassed)
    reasons.push('allPassed=true but anyRan=false — vacuous pass, not hardware verification')

  const derived = aggregateHwRuns(stored.runs ?? [], stored.rejectedDims ?? [], synthRunInconsistencies)
  if (stored.allPassed !== derived.allPassed)
    reasons.push(`allPassed=${String(stored.allPassed)} does not derive from the run records (derived ${derived.allPassed})`)
  if (stored.anyRan !== derived.anyRan)
    reasons.push(`anyRan=${String(stored.anyRan)} does not derive from the run records (derived ${derived.anyRan})`)
  if (!stored.aggregate) reasons.push('aggregate is missing — aggregate status must be derived from run records')
  else reasons.push(...checkStoredAggregate('aggregate', stored.aggregate, derived))
  const completeness = synthCompleteness(stored.runs ?? [])
  if (stored.allConfigsPresent !== completeness.allConfigsPresent || JSON.stringify(stored.missingConfigs) !== JSON.stringify(completeness.missingConfigs))
    reasons.push('allConfigsPresent/missingConfigs do not derive from the run records')
  if (derived.scope !== 'acceptance')
    reasons.push(`stored synthesis evidence covers ${stored.runs?.length ?? 0} config(s) (missing: ${derived.missingConfigs.join(', ') || 'none'}); ` +
      `reproduction requires the complete authoritative manifest of ${HW_REQUIRED_KEYS.length}`)

  const fresh = runRtlCsDbGlSynth(HW_REQUIRED_CONFIGS.map(c => ({ rows: c.rows, cols: c.cols, mode: c.mode })), rtlDir)
  const freshFingerprint = computeCsDbGlSynthFingerprint(fresh)

  if (storedFingerprint !== freshFingerprint) {
    reasons.push('CsDb GL synthesis fingerprint does not reproduce against the authoritative manifest')
    if (fresh.allPassed !== stored.allPassed)
      reasons.push(`allPassed changed: stored=${stored.allPassed} fresh=${fresh.allPassed}`)
    if (fresh.anyRan !== stored.anyRan)
      reasons.push(`anyRan changed: stored=${stored.anyRan} fresh=${fresh.anyRan}`)
    if (fresh.allConfigsPresent !== stored.allConfigsPresent)
      reasons.push(`allConfigsPresent changed: stored=${stored.allConfigsPresent} fresh=${fresh.allConfigsPresent}`)
    for (const key of HW_REQUIRED_KEYS) {
      const sr = (stored.runs ?? []).find(r => hwConfigKey(r) === key)
      const fr = fresh.runs.find(r => hwConfigKey(r) === key)
      if (!sr) { reasons.push(`stored evidence missing manifest config ${key}`); continue }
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
      if (fr.synthScript !== sr.synthScript)
        reasons.push(`run ${key} synthScript changed`)
      if (fr.yosysVersion !== sr.yosysVersion)
        reasons.push(`run ${key} yosysVersion changed: stored=${sr.yosysVersion} fresh=${fr.yosysVersion}`)
      if (fr.rawNetlistHash !== sr.rawNetlistHash)
        reasons.push(`run ${key} rawNetlistHash changed — netlist bytes differ`)
      if (fr.normalizedStructuralHash !== sr.normalizedStructuralHash)
        reasons.push(`run ${key} normalizedStructuralHash changed — netlist structure differs`)
    }
  }

  return { reproducible: reasons.length === 0, storedFingerprint, freshFingerprint, reasons }
}

// ── CP-088: hardware acceptance (derived, never assigned) ───────────────────

export type HwSectionName = 'multiDimRtl' | 'csDbMultiDimRtl' | 'csDbGlMultiDim' | 'csDbGlSynth'
  | 'csDbTraceRtl' | 'csDbTraceGl' | 'csDbTraceStressRtl' | 'csDbTraceStressGl' | 'overflowRtl'

export interface HardwareAcceptance {
  /**
   * TRUE only when every required section PASSED on the full manifest and every GL netlist is bound.
   * CP-091: this is QUICK (diagnostic) acceptance — see `release` for hardware release acceptance.
   */
  accepted: boolean
  /** CP-091 P3: quick diagnostic acceptance (simulation + synthesis sections; formal and GL overflow not required). */
  quick: { accepted: boolean; blockers: string[] }
  /** CP-091 P3: full hardware release acceptance — quick acceptance + formal proofs + gate-level overflow. */
  release: { accepted: boolean; blockers: string[] }
  manifestVersion: string
  requiredConfigs: string[]
  sections: Record<HwSectionName, {
    status: HwAggregateStatus; scope: HwScope; executedCount: number; passedCount: number
    missingConfigs: string[]
  }>
  /** Per config: the GL simulation used the exact netlist covered by the synthesis evidence. */
  netlistBinding: Array<{
    key: string; synthNetlistHash: string; glNetlistHash: string; compiledNetlistHash: string; bound: boolean
  }>
  /** CP-089: the GL trace replayed the same netlist bytes as the GL equivalence evidence. */
  traceNetlistBinding: Array<{ key: string; glNetlistHash: string; traceNetlistHash: string; bound: boolean }>
  /** CP-089: extended evidence (reported, not required). */
  extended: {
    overflowGl: { status: HwAggregateStatus; note: string }
    /** CP-091 P4: formal verification verdict (required for release acceptance). */
    formal: { status: HwAggregateStatus; passedCount: number; requiredCount: number; missingConfigs: string[]; note: string }
  }
  /**
   * CP-089: RTL design hazards exercised by the SW model and reproduced cycle-exactly by the RTL.
   * Acceptance means software, RTL and netlist AGREE; it does not mean the design is hazard-free.
   */
  designFindings: Array<{ kind: string; configs: string[]; description: string }>
  /**
   * CP-089/CP-090: FPGA implementation must not start while design findings are open. CP-090:
   * also never ready while FPGA-specific evidence (target synthesis, place-and-route, timing)
   * does not exist — acceptance is simulation and generic-gate evidence only.
   */
  fpgaReadiness: { ready: boolean; reasons: string[] }
  blockers: string[]
}

/** CP-090: FPGA-specific evidence this harness does not produce (FPGA work is out of scope). */
export const FPGA_EVIDENCE_NOT_PRESENT: ReadonlyArray<string> = Object.freeze([
  'no FPGA-target synthesis, place-and-route or static timing analysis evidence exists',
])

/** CP-090/CP-091: a stress-trace section (RTL or GL) as an acceptance section. */
function stressSection(name: HwSectionName, res: CsDbTraceResult | undefined, level: HwLevel, blockers: string[]) {
  const a = aggregateTraceStress(res, level)
  if (res && res.level !== level) blockers.push(`${name}: section level is not ${level}`)
  if (a.status !== 'PASSED') {
    const first = (Array.isArray(res?.runs) ? res!.runs : []).find(r => r && typeof r === 'object' && r.passed !== true)?.blocker
    blockers.push(`${name}: ${a.status} (${a.passedCount}/${STRESS_KEYS.length} stress configs passed` +
      `${a.missingConfigs.length ? `; missing ${a.missingConfigs.join(', ')}` : ''}` +
      `${a.inconsistencies.length ? `; ${a.inconsistencies[0].slice(0, 200)}` : ''}${first ? `; first blocker: ${String(first).slice(0, 200)}` : ''})`)
  }
  return { status: a.status, scope: (a.status === 'PASSED' ? 'acceptance' : 'diagnostic') as HwScope,
    executedCount: a.executedCount, passedCount: a.passedCount, missingConfigs: a.missingConfigs }
}

/** CP-091 P3: each RTL source must carry one hash across every run of every section that executed. */
function crossSectionDependencyIssues(sections: ReadonlyArray<[string, ReadonlyArray<unknown>, string]>): string[] {
  const seen = new Map<string, Map<string, string[]>>()
  for (const [name, runs, field] of sections) {
    for (const r of Array.isArray(runs) ? runs : []) {
      if (!r || typeof r !== 'object') continue
      const rec = r as Record<string, any>
      if (rec.ran !== true) continue
      const h = rec[field]
      if (!h || typeof h !== 'object') continue
      for (const f of CSDB_RTL_SOURCE_FILES) {
        if (!(f in h)) continue
        const v = String(h[f])
        if (!seen.has(f)) seen.set(f, new Map())
        const m = seen.get(f)!
        if (!m.has(v)) m.set(v, [])
        if (!m.get(v)!.includes(name)) m.get(v)!.push(name)
      }
    }
  }
  const out: string[] = []
  for (const [f, m] of seen) if (m.size > 1)
    out.push(`${f} has ${m.size} different hashes across sections (${[...m.values()].map(v => v.join('+')).join(' vs ')})`)
  return out
}

/** CP-088: derive hardware acceptance from the run records of all four sections. */
export function evaluateHardwareAcceptance(e: {
  multiDimRtlEvidence: MultiDimRtlResult
  csDbMultiDimRtlEvidence: CsDbMultiDimRtlResult
  csDbGlMultiDimEvidence: CsDbGlMultiDimResult
  csDbGlSynthEvidence: CsDbGlSynthResult
  csDbTraceRtlEvidence?: CsDbTraceResult
  csDbTraceGlEvidence?: CsDbTraceResult
  csDbTraceStressRtlEvidence?: CsDbTraceResult
  csDbTraceStressGlEvidence?: CsDbTraceResult
  overflowRtlEvidence?: CsDbOverflowResult
  overflowGlEvidence?: CsDbOverflowResult
  formalEvidence?: CsDbFormalResult
}): HardwareAcceptance {
  const blockers: string[] = []
  for (const r of verifyManifestIntegrity()) blockers.push(`manifest: ${r}`)
  const derive = (name: HwSectionName, res: { runs: any[]; rejectedDims: any[] }, perRun: (r: any) => string[]) => {
    const a = aggregateHwRuns(res?.runs ?? [], res?.rejectedDims ?? [], perRun)
    if (a.status !== 'PASSED') {
      const firstBlocker = (res?.runs ?? []).find((r: any) => r && !r.passed)?.blocker
      blockers.push(`${name}: ${a.status} (${a.passedCount}/${HW_REQUIRED_KEYS.length} manifest configs passed` +
        `${a.missingConfigs.length ? `; missing ${a.missingConfigs.join(', ')}` : ''}` +
        `${firstBlocker ? `; first blocker: ${String(firstBlocker).slice(0, 200)}` : ''})`)
    }
    return { status: a.status, scope: a.scope, executedCount: a.executedCount, passedCount: a.passedCount, missingConfigs: a.missingConfigs }
  }
  const sections = {
    multiDimRtl: derive('multiDimRtl', e.multiDimRtlEvidence, vecAcceptanceInconsistencies),
    csDbMultiDimRtl: derive('csDbMultiDimRtl', e.csDbMultiDimRtlEvidence, vecAcceptanceInconsistencies),
    csDbGlMultiDim: derive('csDbGlMultiDim', e.csDbGlMultiDimEvidence, (r: any) => [...glRunInconsistencies(r), ...vecAcceptanceInconsistencies(r).filter(x => !vecRunInconsistencies(r).includes(x))]),
    csDbGlSynth: derive('csDbGlSynth', e.csDbGlSynthEvidence, synthRunInconsistencies),
    csDbTraceRtl: derive('csDbTraceRtl', e.csDbTraceRtlEvidence ?? { runs: [], rejectedDims: [] }, traceRunInconsistencies),
    csDbTraceGl: derive('csDbTraceGl', e.csDbTraceGlEvidence ?? { runs: [], rejectedDims: [] }, traceRunInconsistencies),
    csDbTraceStressRtl: stressSection('csDbTraceStressRtl', e.csDbTraceStressRtlEvidence, 'rtl', blockers),
    csDbTraceStressGl: stressSection('csDbTraceStressGl', e.csDbTraceStressGlEvidence, 'gl', blockers),
    overflowRtl: (() => {
      const runs = e.overflowRtlEvidence?.runs ?? []
      const a = aggregateOverflow(runs, CSDB_OVERFLOW_RUNS)
      const missingConfigs = a.missingModes.map(m => `${CSDB_OVERFLOW_SHAPE.rows}x${CSDB_OVERFLOW_SHAPE.cols}x${m}`)
      if (e.overflowRtlEvidence && e.overflowRtlEvidence.level !== 'rtl') blockers.push('overflowRtl: section level is not rtl')
      const ok = (r: any) => r !== null && typeof r === 'object'
      if (a.status !== 'PASSED') {
        const first = runs.find(r => ok(r) && r.passed !== true)?.blocker
        blockers.push(`overflowRtl: ${a.status} (${runs.filter(r => ok(r) && r.passed === true).length}/${CSDB_OVERFLOW_REQUIRED_MODES.length} modes passed` +
          `${missingConfigs.length ? `; missing ${missingConfigs.join(', ')}` : ''}` +
          `${a.inconsistencies.length ? `; ${a.inconsistencies[0].slice(0, 200)}` : ''}${first ? `; first blocker: ${String(first).slice(0, 200)}` : ''})`)
      }
      return { status: a.status, scope: (a.status === 'PASSED' ? 'acceptance' : 'diagnostic') as HwScope,
        executedCount: runs.filter(r => ok(r) && r.ran === true).length,
        passedCount: runs.filter(r => ok(r) && r.ran === true && r.passed === true).length, missingConfigs }
    })(),
  }
  if (e.csDbTraceRtlEvidence && e.csDbTraceRtlEvidence.level !== 'rtl') blockers.push('csDbTraceRtl: section level is not rtl')
  if (e.csDbTraceGlEvidence && e.csDbTraceGlEvidence.level !== 'gl') blockers.push('csDbTraceGl: section level is not gl')
  for (const r of e.csDbTraceRtlEvidence?.runs ?? []) if (r && r.level !== 'rtl') blockers.push(`csDbTraceRtl: run ${hwConfigKey(r)} is not an RTL run`)
  for (const r of e.csDbTraceGlEvidence?.runs ?? []) if (r && r.level !== 'gl') blockers.push(`csDbTraceGl: run ${hwConfigKey(r)} is not a gate-level run`)
  // CP-092 C3: protocol coverage gaps in any passed trace run block quick acceptance.
  for (const [label, runs] of [
    ['csDbTraceRtl', e.csDbTraceRtlEvidence?.runs ?? []],
    ['csDbTraceGl', e.csDbTraceGlEvidence?.runs ?? []],
    ['csDbTraceStressRtl', e.csDbTraceStressRtlEvidence?.runs ?? []],
    ['csDbTraceStressGl', e.csDbTraceStressGlEvidence?.runs ?? []],
  ] as Array<[string, TraceRunRecord[]]>) {
    for (const r of runs) {
      if (!r || !r.passed) continue
      const gaps = Array.isArray(r.protocolCoverageGaps) ? r.protocolCoverageGaps : []
      if (gaps.length > 0)
        blockers.push(`${label}: run ${hwConfigKey(r)} has protocol coverage gaps: ${gaps.slice(0, 2).join('; ')}`)
      // C6: reject malformed counters in passed runs
      if (r.protocol?.counts) {
        const ci = protocolCounterIssues(r.protocol.counts)
        if (ci.length > 0) blockers.push(`${label}: run ${hwConfigKey(r)} has malformed protocol counters: ${ci[0]}`)
      }
    }
  }
  // CP-091 P3: every section must have been produced from the same RTL sources.
  for (const x of crossSectionDependencyIssues([
    ['csDbGlSynth', e.csDbGlSynthEvidence?.runs ?? [], 'sourceHashes'],
    ['csDbTraceRtl', e.csDbTraceRtlEvidence?.runs ?? [], 'depHashes'],
    ['csDbTraceGl', e.csDbTraceGlEvidence?.runs ?? [], 'depHashes'],
    ['csDbTraceStressRtl', e.csDbTraceStressRtlEvidence?.runs ?? [], 'depHashes'],
    ['csDbTraceStressGl', e.csDbTraceStressGlEvidence?.runs ?? [], 'depHashes'],
    ['overflowRtl', e.overflowRtlEvidence?.runs ?? [], 'depHashes'],
    ['overflowGl', e.overflowGlEvidence?.runs ?? [], 'depHashes'],
    ['formal', e.formalEvidence?.runs ?? [], 'depHashes'],
  ])) blockers.push(`dependencies: ${x}`)
  const netlistBinding = HW_REQUIRED_KEYS.map(key => {
    const s = (e.csDbGlSynthEvidence?.runs ?? []).find(r => hwConfigKey(r) === key)
    const g = (e.csDbGlMultiDimEvidence?.runs ?? []).find(r => hwConfigKey(r) === key)
    const synthNetlistHash = s?.passed ? s.rawNetlistHash : ''
    const glNetlistHash = g?.passed ? g.glNetlistHash : ''
    const compiledNetlistHash = g?.passed ? g.compiledNetlistHash : ''
    const bound = synthNetlistHash !== '' && synthNetlistHash === glNetlistHash && glNetlistHash === compiledNetlistHash
    return { key, synthNetlistHash, glNetlistHash, compiledNetlistHash, bound }
  })
  const unbound = netlistBinding.filter(b => !b.bound).map(b => b.key)
  if (unbound.length > 0) blockers.push(`GL netlist binding not established for: ${unbound.join(', ')}`)
  const traceNetlistBinding = HW_REQUIRED_KEYS.map(key => {
    const g = (e.csDbGlMultiDimEvidence?.runs ?? []).find(r => hwConfigKey(r) === key)
    const t = (e.csDbTraceGlEvidence?.runs ?? []).find(r => hwConfigKey(r) === key)
    const glNetlistHash = g?.passed ? g.glNetlistHash : ''
    const traceNetlistHash = t?.passed ? t.gl.compiledNetlistHash : ''
    return { key, glNetlistHash, traceNetlistHash, bound: glNetlistHash !== '' && glNetlistHash === traceNetlistHash }
  })
  const traceUnbound = traceNetlistBinding.filter(b => !b.bound).map(b => b.key)
  if (traceUnbound.length > 0) blockers.push(`GL trace netlist binding not established for: ${traceUnbound.join(', ')}`)
  const ext = e.overflowGlEvidence
  const extAgg = aggregateOverflow(ext?.runs ?? [], CSDB_OVERFLOW_RUNS)
  // CP-091 P3: gate-level overflow evidence that is PRESENT must be genuine and passing — failed or
  // inconsistent GL overflow evidence blocks even quick acceptance; absent evidence blocks release only.
  if (ext && ext.level !== 'gl') blockers.push(`overflowGl: section level ${JSON.stringify(ext.level)} is not gl`)
  if (ext && Array.isArray(ext.runs) && ext.runs.length > 0 && extAgg.status !== 'PASSED' && extAgg.status !== 'BLOCKED') {
    const first = ext.runs.find((r: any) => r && typeof r === 'object' && r.passed !== true)?.blocker
    blockers.push(`overflowGl: ${extAgg.status} gate-level overflow evidence` +
      `${extAgg.inconsistencies.length ? `; ${extAgg.inconsistencies[0].slice(0, 200)}` : ''}${first ? `; first blocker: ${String(first).slice(0, 200)}` : ''}`)
  }
  const fAgg = aggregateFormal(e.formalEvidence)
  // A formal run that executed and FAILED (or whose records are inconsistent) is a design defect
  // or tampering: it blocks quick acceptance too. A formal section that did not run blocks release only.
  if (fAgg.status === 'FAILED' || fAgg.status === 'INCONSISTENT') {
    const first = (e.formalEvidence?.runs ?? []).find((r: any) => r && typeof r === 'object' && r.passed !== true)
    blockers.push(`formal: ${fAgg.status}` +
      `${fAgg.inconsistencies.length ? `; ${fAgg.inconsistencies[0].slice(0, 200)}` : ''}` +
      `${first?.blocker ? `; first blocker: ${String(first.blocker).slice(0, 200)}` : ''}`)
  }
  const extended = {
    overflowGl: { status: extAgg.status, note: ext?.note ?? 'not present' },
    formal: { status: fAgg.status, passedCount: fAgg.passedCount, requiredCount: FORMAL_KEYS.length,
      missingConfigs: fAgg.missingConfigs, note: e.formalEvidence?.note ?? 'not present' },
  }
  const accepted = blockers.length === 0 && Object.values(sections).every(s => s.status === 'PASSED')
  const quick = { accepted, blockers: [...blockers] }
  const releaseBlockers = [...blockers]
  if (!accepted && blockers.length === 0) releaseBlockers.push('quick acceptance is not established')
  if (fAgg.status !== 'PASSED')
    releaseBlockers.push(`formal verification: ${fAgg.status} (${fAgg.passedCount}/${FORMAL_KEYS.length} configs proved` +
      `${fAgg.missingConfigs.length ? `; missing ${fAgg.missingConfigs.join(', ')}` : ''}; ${e.formalEvidence?.note || 'no formal evidence'})`)
  if (extAgg.status !== 'PASSED')
    releaseBlockers.push(`overflowGl: gate-level overflow ${extAgg.status} (${ext?.note || 'no gate-level overflow evidence'})`)
  const release = { accepted: accepted && releaseBlockers.length === 0, blockers: releaseBlockers }
  const designFindings = deriveDesignFindings(e.csDbTraceRtlEvidence)
  const fpgaReasons: string[] = []
  if (!accepted) fpgaReasons.push('hardware evidence is not accepted')
  for (const f of designFindings) fpgaReasons.push(`open design finding ${f.kind} (${f.configs.length} configs)`)
  for (const x of FPGA_EVIDENCE_NOT_PRESENT) fpgaReasons.push(x)
  return {
    accepted, quick, release, manifestVersion: HW_MANIFEST_VERSION, requiredConfigs: [...HW_REQUIRED_KEYS],
    sections, netlistBinding, traceNetlistBinding, extended, designFindings,
    fpgaReadiness: { ready: fpgaReasons.length === 0, reasons: fpgaReasons }, blockers,
  }
}

// ── CP-079/CP-088: CsDb multi-dimension RTL ────────────────────────────────

export type CsDbMultiDimRtlRunResult = VecSimRunRecord
export type CsDbMultiDimRtlResult = MultiDimRtlResult

/**
 * CP-079 / CP-088 P1: run the CsDb vec testbench for multiple dimension+mode combinations,
 * with the same screening, exact verification and manifest-complete aggregation as
 * runRtlDoubleBufferMultiDim. NEVER fabricates a pass.
 */
export function runRtlCsDbMultiDim(
  configs: Array<{ rows: number; cols: number; mode: 'wrap' | 'saturate'; runs: Array<{ name: string; W: number[][]; x: number[] }> }>,
  rtlDir: string = path.join(__dirname, 'rtl'),
): CsDbMultiDimRtlResult {
  return runVecRtlMultiDim(configs, rtlDir)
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

/** Extract Yosys version from synthesis output.
 *  CP-088: require a numeric version token, so the banner "yosys -- Yosys Open SYnthesis Suite"
 *  is not mistaken for the version (it previously yielded "--", binding no tool version at all).
 *  Captures e.g. "0.71+245 (git sha1 db1aa28dd)". */
function extractYosysVersion(out: string): string {
  const m = out.match(/\bYosys\s+(\d+\.\d+[^\s(,]*)(?:\s+\(git sha1 ([0-9a-f]+))?/i)
  return m ? (m[2] ? `${m[1]} (git sha1 ${m[2]})` : m[1]) : '(unknown)'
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
  /** CP-089: compile-time parameters actually used. */
  params?: { ROWS: number; COLS: number; SATURATE: 0 | 1 }
  tbParams?: string
  rowResults?: RowResult[]
  validationReasons?: string[]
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

// ── CP-076/CP-088: Multi-dimension RTL result ──────────────────────────────

/** CP-088: one configuration's vector-driven simulation record (RTL or gate-level). */
export interface VecSimRunRecord {
  rows: number
  cols: number
  mode: 'wrap' | 'saturate'
  ran: boolean
  passed: boolean
  /** Measured by the testbench (-1 when the measurement was absent). */
  overlapCycles: number
  /** Row comparisons reported by the PASS summary (-1 when absent). */
  rowComparisons: number
  tbParams: string
  blocker: string | null
  failureKind: RtlSimFailureKind
  /** CP-088: number of runs written to the vector file. */
  runsAttempted: number
  /** CP-088: runs reported by the PASS summary (-1 when absent). */
  reportedRuns: number
  /** CP-088: every captured row, verified against the independent BigInt reference. */
  rowResults: RowResult[]
  /** CP-088: per-run start/capture clock edges measured during simulation. */
  runTiming: RunTiming[]
  /** CP-088: rising clock edges after reset release, counted by the testbench (-1 when absent). */
  clockEdges: number
  /** CP-088: DUT free_cyc counter sampled at the same instant as clockEdges (-1 when absent). */
  freeCyc: number
  vectorHash: string
  tbSourceHash: string
  /** CP-088: SHA-256 of every compiled RTL dependency, keyed by filename. */
  depHashes: Record<string, string>
  params: { ROWS: number; COLS: number; SATURATE: 0 | 1 }
  /** CP-088: reasons exact verification rejected the run (empty when passed). */
  validationReasons: string[]
  /** CP-088: raw simulator log — preserved, never part of a fingerprint. */
  simLog: string
  simLogHash: string
}

export type MultiDimRtlRunResult = VecSimRunRecord

export interface MultiDimRtlResult {
  /** Individual dimension+mode run results (one per accepted config). */
  runs: MultiDimRtlRunResult[]
  /** CP-088: TRUE only when exactly the six manifest configs executed and passed. */
  allPassed: boolean
  /** True when at least one configuration executed. */
  anyRan: boolean
  /** Configurations rejected before execution (invalid, duplicate, data mismatch). */
  rejectedDims: Array<{ rows: number; cols: number; reason: string }>
  /** CP-088: aggregate derived from the run records against the authoritative manifest. */
  aggregate: HwAggregate
  manifestVersion: string
}

const VEC_TB_DEP_FILES = [
  'goga_mac.sv', 'goga_mac_array.sv', 'goga_weight_buffer.sv',
  'goga_activation_buffer.sv', 'goga_mac_controller.sv',
  'goga_mac_output.sv', 'goga_accelerator.sv',
  'goga_double_buffer_accelerator.sv', 'double_buffer_vec_tb.sv',
]
const CSDB_RTL_SOURCE_FILES = VEC_TB_DEP_FILES.slice(0, 8)

function sha256Text(s: string): string { return crypto.createHash('sha256').update(s).digest('hex') }

function errText(err: unknown): string { return err instanceof Error ? err.message : String(err) }

/** CP-088: a not-yet-executed record. Every measurement is explicitly absent (-1 / empty). */
function blankVecRecord(
  cfg: HwConfigWithRuns, blocker: string, failureKind: RtlSimFailureKind,
  hashes: { tbSourceHash: string; depHashes: Record<string, string> },
): VecSimRunRecord {
  let vectorHash = ''
  try { vectorHash = sha256Text(emitDoubleBufferVectorFile(cfg.runs, cfg.mode)) } catch { vectorHash = '(error)' }
  return {
    rows: cfg.rows, cols: cfg.cols, mode: cfg.mode, ran: false, passed: false,
    overlapCycles: -1, rowComparisons: -1, tbParams: '', blocker, failureKind,
    runsAttempted: cfg.runs.length, reportedRuns: -1, rowResults: [], runTiming: [],
    clockEdges: -1, freeCyc: -1, vectorHash, tbSourceHash: hashes.tbSourceHash,
    depHashes: hashes.depHashes,
    params: { ROWS: cfg.rows, COLS: cfg.cols, SATURATE: cfg.mode === 'saturate' ? 1 : 0 },
    validationReasons: [], simLog: '', simLogHash: '',
  }
}

/**
 * CP-088 P3: compile + simulate one validated config and verify the output EXACTLY
 * (row values, overflow flags, counts, params, measured clock events). NEVER fabricates a pass.
 */
function executeVecSim(o: {
  cfg: HwConfigWithRuns; tmp: string; rtlEnv: NodeJS.ProcessEnv
  ivPreArgs: string[]; srcFiles: string[]; base: VecSimRunRecord
}): VecSimRunRecord {
  const { cfg, tmp, base } = o
  const key = hwConfigKey(cfg)
  let vecText: string
  try { vecText = emitDoubleBufferVectorFile(cfg.runs, cfg.mode) }
  catch (err) { return { ...base, failureKind: 'runtime-error', blocker: `vector emit failed ${key}: ${errText(err)}` } }
  const vecPath = path.join(tmp, 'vec.txt')
  fs.writeFileSync(vecPath, vecText)
  const outBin = path.join(tmp, 'tb.vvp')
  try {
    execFileSync('iverilog', ['-g2012', ...o.ivPreArgs, '-o', outBin, ...o.srcFiles],
      { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], env: o.rtlEnv })
  } catch (err) {
    return { ...base, failureKind: 'compile-error', blocker: `compile failed ${key}: ${errText(err)}` }
  }
  let sim: string
  try {
    sim = execFileSync('vvp', [outBin, `+vectors=${vecPath}`],
      { encoding: 'utf8', timeout: 300_000, stdio: ['ignore', 'pipe', 'pipe'], env: o.rtlEnv })
  } catch (err: any) {
    const log = String(err?.stdout ?? '')
    return { ...base, ran: true, failureKind: 'runtime-error', blocker: `simulation error ${key}: ${errText(err)}`,
      simLog: log, simLogHash: sha256Text(log) }
  }
  const saturate: 0 | 1 = cfg.mode === 'saturate' ? 1 : 0
  const v = verifyVecTbOutput(sim, {
    rows: cfg.rows, cols: cfg.cols, saturate, expected: referenceRowOutputs(cfg.runs, cfg.mode),
  })
  return {
    ...base,
    ran: true, passed: v.ok,
    overlapCycles: v.overlapCycles, rowComparisons: v.reportedRowComparisons, tbParams: v.tbParams,
    blocker: v.ok ? null : `testbench output failed exact verification for ${key}: ${v.reasons.slice(0, 3).join('; ')}`,
    failureKind: v.ok ? null : 'runtime-error',
    reportedRuns: v.reportedRuns, rowResults: v.rowResults, runTiming: v.runTiming,
    clockEdges: v.clockEdges, freeCyc: v.freeCyc, vectorHash: sha256Text(vecText),
    validationReasons: v.reasons, simLog: sim.trim(), simLogHash: sha256Text(sim.trim()),
  }
}

/** CP-088: per-run consistency rules for a vector-sim record (used when re-deriving aggregates). */
function vecRunInconsistencies(r: VecSimRunRecord): string[] {
  const out: string[] = []
  if (r.simLog && r.simLogHash !== sha256Text(r.simLog)) out.push('simLogHash does not match simLog')
  if (!r.passed) return out
  const rows = r.rows
  if (!Number.isInteger(r.runsAttempted) || r.runsAttempted < 1) out.push(`runsAttempted=${String(r.runsAttempted)} is not a positive integer`)
  if (r.reportedRuns !== r.runsAttempted) out.push(`reportedRuns=${String(r.reportedRuns)} != runsAttempted=${String(r.runsAttempted)}`)
  if (r.rowComparisons !== r.runsAttempted * rows) out.push(`rowComparisons=${String(r.rowComparisons)} != runsAttempted*rows=${r.runsAttempted * rows}`)
  if (!Array.isArray(r.rowResults) || r.rowResults.length !== r.rowComparisons) out.push('rowResults count does not equal rowComparisons')
  if (!Array.isArray(r.runTiming) || r.runTiming.length !== r.runsAttempted) out.push('runTiming count does not equal runsAttempted')
  if (!(r.clockEdges > 0)) out.push('no measured clock edges')
  if (r.freeCyc !== r.clockEdges) out.push(`freeCyc=${String(r.freeCyc)} != clockEdges=${String(r.clockEdges)}`)
  if (Array.isArray(r.validationReasons) && r.validationReasons.length > 0) out.push('passed despite validation reasons')
  if (!r.params || r.params.ROWS !== r.rows || r.params.COLS !== r.cols || r.params.SATURATE !== (r.mode === 'saturate' ? 1 : 0))
    out.push('params do not match the declared configuration')
  if (!r.simLog) { out.push('passed without a preserved simulator log'); return out }
  // CP-089: every stored measurement must derive from the preserved log (tampering with a value
  // and recomputing fingerprints is detected without re-running the simulator).
  const grid: Array<Array<{ acc: number; ovf: number }>> = Array.from({ length: Math.max(0, r.runsAttempted | 0) },
    () => Array.from({ length: rows }, () => ({ acc: NaN, ovf: NaN })))
  for (const rr of Array.isArray(r.rowResults) ? r.rowResults : [])
    if (grid[rr.run] && grid[rr.run][rr.row]) grid[rr.run][rr.row] = { acc: rr.acc, ovf: rr.ovf }
  const v = verifyVecTbOutput(r.simLog, { rows, cols: r.cols, saturate: r.mode === 'saturate' ? 1 : 0, expected: grid })
  if (!v.ok) out.push(`preserved simulator log does not verify against the stored row results: ${v.reasons.slice(0, 2).join('; ')}`)
  const derived: Array<[string, unknown, unknown]> = [
    ['rowResults', v.rowResults, r.rowResults], ['runTiming', v.runTiming, r.runTiming],
    ['clockEdges', v.clockEdges, r.clockEdges], ['freeCyc', v.freeCyc, r.freeCyc],
    ['overlapCycles', v.overlapCycles, r.overlapCycles], ['reportedRuns', v.reportedRuns, r.reportedRuns],
    ['rowComparisons', v.reportedRowComparisons, r.rowComparisons], ['tbParams', v.tbParams, r.tbParams],
  ]
  for (const [k, a, b] of derived) if (JSON.stringify(a) !== JSON.stringify(b)) out.push(`${k} does not derive from the preserved simulator log`)
  return out
}

/** CP-089: acceptance-only rule — a manifest config must carry the manifest stimulus and its reference results. */
function vecAcceptanceInconsistencies(r: VecSimRunRecord): string[] {
  const out = vecRunInconsistencies(r)
  if (!r.passed || !HW_REQUIRED_KEYS.includes(hwConfigKey(r))) return out
  const runs = manifestRunsFor(r)
  if (r.vectorHash !== sha256Text(emitDoubleBufferVectorFile(runs, r.mode))) out.push('vectorHash is not the manifest stimulus')
  const ref = referenceRowOutputs(runs, r.mode)
  const bad = (r.rowResults ?? []).filter(x => !ref[x.run] || !ref[x.run][x.row] || ref[x.run][x.row].acc !== x.acc || ref[x.run][x.row].ovf !== x.ovf)
  if (bad.length > 0 || (r.rowResults ?? []).length !== runs.length * r.rows) out.push('rowResults are not the reference results of the manifest stimulus')
  return out
}

/** CP-088: shared multi-config RTL runner for the double-buffer vec testbench. */
function runVecRtlMultiDim(
  configs: Array<{ rows: number; cols: number; mode: 'wrap' | 'saturate'; runs: HwRun[] }>,
  rtlDir: string,
): MultiDimRtlResult {
  const { accepted, rejectedDims } = screenConfigs(configs, true)
  const tc = probeRtlToolchain()
  const rtlEnv = buildRtlEnv()
  const depHashes: Record<string, string> = {}
  for (const f of VEC_TB_DEP_FILES) depHashes[f] = fileHash(path.join(rtlDir, f))
  const tbSourceHash = depHashes['double_buffer_vec_tb.sv']
  const runs: MultiDimRtlRunResult[] = []
  for (const cfg of accepted) {
    const base = blankVecRecord(cfg, tc.blockerMessage || 'RTL simulator unavailable', 'toolchain-missing', { tbSourceHash, depHashes })
    if (!tc.simulatorAvailable) { runs.push(base); continue }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `goga-db-${cfg.rows}x${cfg.cols}-`))
    try {
      const sat = cfg.mode === 'saturate' ? 1 : 0
      runs.push(executeVecSim({
        cfg, tmp, rtlEnv, base: { ...base, blocker: null, failureKind: null },
        ivPreArgs: ['-P', `double_buffer_vec_tb.ROWS=${cfg.rows}`, '-P', `double_buffer_vec_tb.COLS=${cfg.cols}`,
          '-P', `double_buffer_vec_tb.SATURATE=${sat}`],
        srcFiles: VEC_TB_DEP_FILES.map(f => path.join(rtlDir, f)),
      }))
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  }
  const aggregate = aggregateHwRuns(runs, rejectedDims, vecRunInconsistencies)
  return { runs, allPassed: aggregate.allPassed, anyRan: aggregate.anyRan, rejectedDims, aggregate, manifestVersion: HW_MANIFEST_VERSION }
}

/** CP-088: an honest not-run section (nothing executed; never acceptance). */
export function notRunMultiDimResult(): MultiDimRtlResult {
  const aggregate = aggregateHwRuns([], [])
  return { runs: [], allPassed: aggregate.allPassed, anyRan: aggregate.anyRan, rejectedDims: [], aggregate, manifestVersion: HW_MANIFEST_VERSION }
}

/**
 * CP-076 P1 / CP-088 P1: run the parameterized double-buffer vec testbench for multiple
 * dimension+mode combinations. Rejects invalid, duplicate and data-mismatched configs.
 * allPassed is true only when every manifest configuration executed and passed exact
 * verification. A partial collection is diagnostic, never acceptance. NEVER fabricates a pass.
 */
export function runRtlDoubleBufferMultiDim(
  configs: Array<{ rows: number; cols: number; mode: 'wrap' | 'saturate'; runs: Array<{ name: string; W: number[][]; x: number[] }> }>,
  rtlDir: string = path.join(__dirname, 'rtl'),
): MultiDimRtlResult {
  return runVecRtlMultiDim(configs, rtlDir)
}

/** CP-088: stable (deterministic) fields of a vector-sim record — logs are excluded. */
function vecRunStable(r: VecSimRunRecord) {
  return {
    rows: r.rows, cols: r.cols, mode: r.mode, ran: r.ran, passed: r.passed, failureKind: r.failureKind,
    runsAttempted: r.runsAttempted, reportedRuns: r.reportedRuns, rowComparisons: r.rowComparisons,
    overlapCycles: r.overlapCycles, tbParams: r.tbParams, rowResults: r.rowResults, runTiming: r.runTiming,
    clockEdges: r.clockEdges, freeCyc: r.freeCyc, vectorHash: r.vectorHash, tbSourceHash: r.tbSourceHash,
    depHashes: r.depHashes, params: r.params, validationReasons: r.validationReasons,
  }
}

/** CP-088 P4: deterministic fingerprint of an RTL multi-dim section (logs excluded). */
export function computeMultiDimRtlFingerprint(res: MultiDimRtlResult): string {
  return exactHash({
    manifestVersion: res.manifestVersion ?? null,
    allPassed: res.allPassed, anyRan: res.anyRan, aggregate: res.aggregate ?? null,
    rejectedDims: (res.rejectedDims ?? []).map(d => d.reason),
    runs: (res.runs ?? []).map(vecRunStable),
  })
}

/**
 * CP-088 P2: verify a stored multi-dim section. The aggregate must derive from its runs;
 * when anything ran, the COMPLETE authoritative manifest is re-executed and the stable
 * fingerprint must match. Partial stored evidence never reproduces as acceptance.
 */
function reproduceMultiDimSection<T extends { runs: any[]; allPassed: boolean; anyRan: boolean; rejectedDims: any[]; aggregate?: HwAggregate; manifestVersion?: string }>(
  label: string, stored: T,
  perRun: (r: any) => string[],
  rerun: () => T,
  fp: (x: T) => string,
  stable: (r: any) => unknown,
): string[] {
  const reasons: string[] = []
  if (!stored || !Array.isArray(stored.runs)) return [`${label} is malformed (no runs array)`]
  const derived = aggregateHwRuns(stored.runs, stored.rejectedDims ?? [], perRun)
  if (stored.allPassed !== derived.allPassed)
    reasons.push(`${label}.allPassed=${String(stored.allPassed)} does not derive from its run records (derived ${derived.allPassed})`)
  if (stored.anyRan !== derived.anyRan)
    reasons.push(`${label}.anyRan=${String(stored.anyRan)} does not derive from its run records (derived ${derived.anyRan})`)
  if (!stored.aggregate) {
    reasons.push(`${label}.aggregate is missing — aggregate status must be derived from run records`)
    if (derived.inconsistencies.length > 0) reasons.push(`${label} run records are inconsistent: ${derived.inconsistencies.join('; ')}`)
  } else {
    reasons.push(...checkStoredAggregate(`${label}.aggregate`, stored.aggregate, derived))
  }
  if (stored.manifestVersion !== HW_MANIFEST_VERSION)
    reasons.push(`${label}.manifestVersion=${String(stored.manifestVersion)} is not the authoritative manifest ${HW_MANIFEST_VERSION}`)
  if (derived.anyRan) {
    if (derived.scope !== 'acceptance')
      reasons.push(`${label} covers ${stored.runs.length} run(s) (missing: ${derived.missingConfigs.join(', ') || 'none'}; ` +
        `unexpected: ${derived.unexpectedConfigs.join(', ') || 'none'}); reproduction uses the complete authoritative manifest`)
    const fresh = rerun()
    if (fp(fresh) !== fp(stored)) {
      reasons.push(`${label} does not reproduce against the authoritative manifest`)
      for (const key of HW_REQUIRED_KEYS) {
        const s = stored.runs.find((r: any) => hwConfigKey(r) === key)
        const f = fresh.runs.find((r: any) => hwConfigKey(r) === key)
        if (!s || !f) { reasons.push(`${label} ${key}: ${!s ? 'absent from stored evidence' : 'absent from fresh run'}`); continue }
        const ss = stable(s) as Record<string, unknown>, fs2 = stable(f) as Record<string, unknown>
        const diff = Object.keys(fs2).filter(k => JSON.stringify(ss[k]) !== JSON.stringify(fs2[k]))
        if (diff.length > 0) reasons.push(`${label} ${key}: fields differ on re-execution: ${diff.join(', ')}`)
      }
    }
  }
  return reasons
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
    // CP-088 P3: exact row-level verification against the BigInt reference + measured clock events.
    const exactV = verifyVecTbOutput(sim, { rows, cols, saturate, expected: referenceRowOutputs(runs, mode) })
    if (!exactV.ok) {
      return { ...noSim, failureKind: 'runtime-error',
        blocker: `RTL double-buffer v2 vec testbench output failed exact verification: ${exactV.reasons.slice(0, 3).join('; ')}`,
        output: sim.trim(), vectorHash, tbSourceHash }
    }
    // CP-090 P4: the bounded, exactly-verified measurement — never a default.
    const overlapCycles = exactV.overlapCycles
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

/** CP-072 / CP-089: run the double-buffer SW-vs-RTL vector comparison for ONE configuration.
 *  CP-089: routed through the parameterized, exactly-verified CP-088 path — the testbench is
 *  compiled with the runs' own ROWS/COLS and the requested SATURATE (previously the default
 *  4×4 wrap hardware was used for every request), and every row is checked against the
 *  independent reference. NEVER fabricates a pass. */
export function runRtlDoubleBufferVectorComparison(
  runs: Array<{ name: string; W: number[][]; x: number[] }>,
  mode: 'wrap' | 'saturate' = 'wrap',
  rtlDir: string = path.join(__dirname, 'rtl'),
): DoubleBufVecRtlResult {
  const list = Array.isArray(runs) ? runs : []
  const rows = Array.isArray(list[0]?.W) ? list[0].W.length : 0
  const cols = Array.isArray(list[0]?.x) ? list[0].x.length : 0
  let vectorHash = ''
  try { vectorHash = sha256Text(emitDoubleBufferVectorFile(list, mode)) } catch { vectorHash = '(error)' }
  const tbSourceHash = fileHash(path.join(rtlDir, 'double_buffer_vec_tb.sv'))
  const res = runVecRtlMultiDim([{ rows, cols, mode, runs: list }], rtlDir)
  const r = res.runs[0]
  if (!r) {
    return {
      ran: false, passed: false, output: '', failureKind: 'invalid-input',
      blocker: `rejected before execution: ${res.rejectedDims.map(d => d.reason).join('; ') || 'no valid configuration'}`,
      runsAttempted: list.length, rowComparisons: 0, vectorHash, tbSourceHash,
      params: { ROWS: rows, COLS: cols, SATURATE: mode === 'saturate' ? 1 : 0 }, tbParams: '', rowResults: [], validationReasons: [],
    }
  }
  return {
    ran: r.ran, passed: r.passed, output: r.simLog, blocker: r.blocker, failureKind: r.failureKind,
    runsAttempted: r.runsAttempted, rowComparisons: Math.max(0, r.rowComparisons), vectorHash: r.vectorHash,
    tbSourceHash: r.tbSourceHash, params: r.params, tbParams: r.tbParams, rowResults: r.rowResults,
    validationReasons: r.validationReasons,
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
    const perfMatches = [...sim.matchAll(/PASS S8:.*?total_cycles=(\d+)\s+\(ROWS=(\d+)\s+COLS=(\d+)\)/gi)]
    const perfTotalCycles = perfMatches.length === 1 ? Number(perfMatches[0][1]) : 0
    // CP-090 P4: S8 runs four tiles; fewer than 4×COLS compute edges plus one complete load is impossible.
    const perfProblem = perfMatches.length !== 1 ? `expected exactly 1 S8 performance measurement, found ${perfMatches.length}`
      : (() => {
        const [r8, c8] = [Number(perfMatches[0][2]), Number(perfMatches[0][3])]
        const min = 4 * c8 + r8 + 1
        if (!Number.isSafeInteger(perfTotalCycles) || perfTotalCycles > 0xFFFFFFFF) return `S8 total_cycles=${perfTotalCycles} is not a 32-bit count`
        if (perfTotalCycles < min) return `S8 total_cycles=${perfTotalCycles} is below the ${min} cycles four ${r8}x${c8} tiles need (impossible measurement)`
        return ''
      })()
    if (perfProblem) {
      return { ran: true, passed: false, output: sim.trim(), blocker: `RTL double-buffer testbench: ${perfProblem}`,
        failureKind: 'runtime-error', scenariosPassed, perfTotalCycles: 0, tbSourceHash }
    }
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
  /** CP-089: also run the (slow, ~2 min per mode) gate-level overflow check. */
  glOverflow?: boolean
  /** CP-091 P4: also run the SymbiYosys formal proofs (slow: ~15 min for all nine shapes). */
  formal?: boolean
  /** CP-091 P3: release evidence — formal proofs AND gate-level overflow (implies both flags). */
  release?: boolean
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
      ? runRtlDoubleBufferMultiDim(manifestConfigsWithRuns(), rtlDir)
      : notRunMultiDimResult(),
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
      ? runRtlCsDbMultiDim(manifestConfigsWithRuns(), rtlDir)
      : notRunMultiDimResult(),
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
            glNetlistHash: '',
            synthScriptHash: sha256Text(buildCsDbGlSynthScript(
              csDbRuns[0]?.W.length ?? 4, csDbRuns[0]?.x.length ?? 4, acceleratorMode === 'saturate' ? 1 : 0)),
            overlapCycles: 0,
          } as CsDbGlResult
        })(),
    csDbGlMultiDimEvidence: opts.runSimulation
      ? runRtlCsDbGlMultiDim(manifestConfigsWithRuns(), rtlDir)
      : notRunGlMultiDimResult(),
    csDbGlSynthEvidence: opts.runSimulation
      ? runRtlCsDbGlSynth(HW_REQUIRED_CONFIGS.map(c => ({ rows: c.rows, cols: c.cols, mode: c.mode })), rtlDir)
      : notRunGlSynthResult(),
    csDbTraceRtlEvidence: opts.runSimulation ? runCsDbTraceVerification('rtl', HW_REQUIRED_CONFIGS, rtlDir) : notRunTraceResult('rtl'),
    csDbTraceGlEvidence: opts.runSimulation ? runCsDbTraceVerification('gl', HW_REQUIRED_CONFIGS, rtlDir) : notRunTraceResult('gl'),
    csDbTraceStressRtlEvidence: opts.runSimulation ? runCsDbTraceVerification('rtl', CSDB_TRACE_STRESS_CONFIGS, rtlDir) : notRunTraceResult('rtl'),
    overflowRtlEvidence: opts.runSimulation ? runCsDbOverflowVerification('rtl', CSDB_OVERFLOW_REQUIRED_MODES, rtlDir) : notRunOverflowResult('rtl'),
    csDbTraceStressGlEvidence: opts.runSimulation ? runCsDbTraceVerification('gl', CSDB_TRACE_STRESS_CONFIGS, rtlDir) : notRunTraceResult('gl'),
    overflowGlEvidence: opts.runSimulation && (opts.glOverflow || opts.release)
      ? runCsDbOverflowVerification('gl', CSDB_OVERFLOW_REQUIRED_MODES, rtlDir)
      : notRunOverflowResult('gl', 'gate-level overflow not requested (release evidence; pass release: true or glOverflow: true)'),
    formalEvidence: opts.runSimulation && (opts.formal || opts.release)
      ? runCsDbFormalVerification(CSDB_FORMAL_CONFIGS, rtlDir)
      : notRunFormalResult('formal verification not requested (release evidence; pass release: true or formal: true)'),
    hardwareAcceptance: undefined as unknown as HardwareAcceptance,
    fingerprint: '',
  }
  evidence.hardwareAcceptance = evaluateHardwareAcceptance(evidence)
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
    // CP-076/CP-088: bind multi-dimension RTL evidence (stable fields; logs excluded).
    multiDimRtlFingerprint: computeMultiDimRtlFingerprint(e.multiDimRtlEvidence),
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
    // CP-079/CP-088: bind CsDb multi-dimension RTL evidence.
    csDbMultiDimRtlFingerprint: computeMultiDimRtlFingerprint(e.csDbMultiDimRtlEvidence),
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
    // CP-082/CP-088: bind CsDb GL multi-dimension evidence.
    csDbGlMultiDimFingerprint: computeCsDbGlMultiDimFingerprint(e.csDbGlMultiDimEvidence),
    // CP-083/CP-088: bind CsDb GL synthesis evidence.
    csDbGlSynthFingerprint: computeCsDbGlSynthFingerprint(e.csDbGlSynthEvidence),
    // CP-089: bind trace and overflow evidence.
    csDbTraceRtlFingerprint: e.csDbTraceRtlEvidence ? computeCsDbTraceFingerprint(e.csDbTraceRtlEvidence) : null,
    csDbTraceGlFingerprint: e.csDbTraceGlEvidence ? computeCsDbTraceFingerprint(e.csDbTraceGlEvidence) : null,
    csDbTraceStressRtlFingerprint: e.csDbTraceStressRtlEvidence ? computeCsDbTraceFingerprint(e.csDbTraceStressRtlEvidence) : null,
    // CP-091: bind GL stress traces and formal evidence.
    csDbTraceStressGlFingerprint: e.csDbTraceStressGlEvidence ? computeCsDbTraceFingerprint(e.csDbTraceStressGlEvidence) : null,
    formalFingerprint: e.formalEvidence ? computeCsDbFormalFingerprint(e.formalEvidence) : null,
    overflowRtlFingerprint: e.overflowRtlEvidence ? computeCsDbOverflowFingerprint(e.overflowRtlEvidence) : null,
    overflowGlFingerprint: e.overflowGlEvidence ? computeCsDbOverflowFingerprint(e.overflowGlEvidence) : null,
    // CP-088: bind the derived hardware acceptance.
    hardwareAcceptance: e.hardwareAcceptance ?? null,
  })
}

/** CP-040 P2: reproduce validates both scalar and array evidence independently.
 *  Re-runs verifyMacArray from the stored arrayCaseConfig and checks the nested fingerprint. */
export function reproduceHardwareEvidence(
  e: HardwareEvidence,
  opts: { rtlDir?: string } = {},
): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []
  // CP-089: reproduction always runs against an explicit RTL source tree. A packaged build must
  // ship the rtl/ assets (scripts/copy-rtl-assets.js) or the caller passes opts.rtlDir.
  const rtlDir = opts.rtlDir ?? path.join(__dirname, 'rtl')
  const missingRtl = CP089_REQUIRED_RTL_FILES.filter(f => !fs.existsSync(path.join(rtlDir, f)))
  if (missingRtl.length > 0)
    reasons.push(`RTL sources not found under ${rtlDir} (${missingRtl.length} of ${CP089_REQUIRED_RTL_FILES.length} missing, e.g. ${missingRtl[0]}) — ` +
      'a packaged build must ship the rtl/ assets, or pass opts.rtlDir')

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
      e.acceleratorMode ?? 'wrap', rtlDir,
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
      const freshRetain = runRtlAccRetainComparison(rtlDir)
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
      const freshII = runRtlAccRetainScenIIComparison(rtlDir)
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
      const freshTd = runRtlTileDispatchComparison(rtlDir)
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
      const freshV2 = runRtlTileDispatchV2Comparison(rtlDir)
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
      const freshAccSynth = runYosysAcceleratorSynthesis(0, rtlDir)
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
      const freshAccSynthSat = runYosysAcceleratorSynthesis(1, rtlDir)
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
      const freshSynth = runYosysTileDispatchSynthesis(rtlDir)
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
      const freshDb = runRtlDoubleBufComparison(rtlDir)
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
      const freshDbS = runYosysDoubleBufSynthesis(rtlDir)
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
        e.acceleratorMode ?? 'wrap', rtlDir,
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
        e.acceleratorMode ?? 'wrap', rtlDir,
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

  // CP-076/CP-088: verify multiDimRtlEvidence — derived aggregate + manifest re-execution.
  try {
    reasons.push(...reproduceMultiDimSection('multiDimRtlEvidence', e.multiDimRtlEvidence,
      vecRunInconsistencies, () => runRtlDoubleBufferMultiDim(manifestConfigsWithRuns(), rtlDir),
      computeMultiDimRtlFingerprint, vecRunStable))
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

  // CP-079/CP-088: verify csDbMultiDimRtlEvidence — derived aggregate + manifest re-execution.
  try {
    reasons.push(...reproduceMultiDimSection('csDbMultiDimRtlEvidence', e.csDbMultiDimRtlEvidence,
      vecRunInconsistencies, () => runRtlCsDbMultiDim(manifestConfigsWithRuns(), rtlDir),
      computeMultiDimRtlFingerprint, vecRunStable))
  } catch (err) {
    reasons.push(`csDbMultiDimRtlEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-080: verify csDbSynthEvidence — fabrication guard + extended field check.
  try {
    if (e.csDbSynthEvidence.ran) {
      const freshCsDbSynth = runYosysDoubleBufSynthesis(rtlDir)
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
        e.acceleratorMode ?? 'wrap', rtlDir,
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

  // CP-082/CP-088: verify csDbGlMultiDimEvidence — derived aggregate + manifest re-execution.
  try {
    reasons.push(...reproduceMultiDimSection('csDbGlMultiDimEvidence', e.csDbGlMultiDimEvidence,
      glRunInconsistencies, () => runRtlCsDbGlMultiDim(manifestConfigsWithRuns(), rtlDir),
      computeCsDbGlMultiDimFingerprint, glRunStable))
  } catch (err) {
    reasons.push(`csDbGlMultiDimEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-085/CP-086/CP-088: verify csDbGlSynthEvidence. The aggregate must always derive from
  // its runs; when anything ran, the complete manifest is re-synthesized and compared.
  try {
    const gs = e.csDbGlSynthEvidence
    if (gs.anyRan || (gs.runs ?? []).some(r => r.ran)) {
      const repro = reproduceCsDbGlSynthEvidence(gs, rtlDir)
      if (!repro.reproducible) for (const r of repro.reasons) reasons.push(`csDbGlSynthEvidence: ${r}`)
    } else {
      const derived = aggregateHwRuns(gs.runs ?? [], gs.rejectedDims ?? [], synthRunInconsistencies)
      if (gs.allPassed) reasons.push('csDbGlSynthEvidence.allPassed=true but anyRan=false — fabricated result')
      if (gs.allConfigsPresent) reasons.push('csDbGlSynthEvidence.allConfigsPresent=true but anyRan=false — fabricated result')
      for (const r of gs.runs ?? []) if (r.passed)
        reasons.push(`csDbGlSynthEvidence run ${r.rows}x${r.cols} ${r.mode}: passed=true but ran=false — fabricated result`)
      if (!gs.aggregate) reasons.push('csDbGlSynthEvidence.aggregate is missing — aggregate status must be derived from run records')
      else for (const r of checkStoredAggregate('csDbGlSynthEvidence.aggregate', gs.aggregate, derived)) reasons.push(r)
    }
  } catch (err) {
    reasons.push(`csDbGlSynthEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-089: trace and overflow sections — derived verdicts + full re-execution when anything ran.
  for (const [label, level] of [['csDbTraceRtlEvidence', 'rtl'], ['csDbTraceGlEvidence', 'gl']] as const) {
    try { reasons.push(...reproduceTraceSection(label, e[label], level, rtlDir)) }
    catch (err) { reasons.push(`${label} reproduction failed: ${err instanceof Error ? err.message : String(err)}`) }
  }
  for (const [label, level] of [['csDbTraceStressRtlEvidence', 'rtl'], ['csDbTraceStressGlEvidence', 'gl']] as const) {
    try { reasons.push(...reproduceTraceStressSection(label, e[label], rtlDir, level)) }
    catch (err) { reasons.push(`${label} reproduction failed: ${err instanceof Error ? err.message : String(err)}`) }
  }
  try { reasons.push(...reproduceFormalSection('formalEvidence', e.formalEvidence, rtlDir)) }
  catch (err) { reasons.push(`formalEvidence reproduction failed: ${err instanceof Error ? err.message : String(err)}`) }
  for (const [label, level] of [['overflowRtlEvidence', 'rtl'], ['overflowGlEvidence', 'gl']] as const) {
    try { reasons.push(...reproduceOverflowSection(label, e[label], level, rtlDir)) }
    catch (err) { reasons.push(`${label} reproduction failed: ${err instanceof Error ? err.message : String(err)}`) }
  }

  // CP-088: hardware acceptance must be exactly what the stored sections derive.
  try {
    const derivedAcceptance = evaluateHardwareAcceptance(e)
    if (JSON.stringify(derivedAcceptance) !== JSON.stringify(e.hardwareAcceptance))
      reasons.push('hardwareAcceptance does not derive from the stored section run records — evidence was altered')
  } catch (err) {
    reasons.push(`hardwareAcceptance verification failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // CP-078: verify csDbVecRtlEvidence — fabrication guard.
  try {
    if (e.csDbVecRtlEvidence.ran) {
      const freshCsDbVec = runRtlCsDbVectorComparison(
        standardAcceleratorCases({
          rows: e.arrayCaseConfig.rows, cols: e.arrayCaseConfig.cols,
          randomCount: e.arrayCaseConfig.randomCount, seed: e.arrayCaseConfig.seed,
        }).map(c => ({ name: c.name, W: c.W, x: c.x })),
        e.acceleratorMode ?? 'wrap', rtlDir,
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

// ── CP-089: cycle-exact SW-vs-RTL/GL event traces and genuine INT32 overflow ──────────
//
// Trace verification: the register-accurate SW model (csdbcycle.ts) drives every scenario
// segment closed-loop, records the per-cycle stimulus, and csdb_trace_tb.sv replays it on the
// RTL (with internal probes) or on the authoritative synthesized netlist (ports only). Every
// field of every cycle must match. Overflow verification: csdb_overflow_tb.sv retains each
// bank's accumulators across 33,100 computations so rows genuinely cross INT32_MAX/INT32_MIN.
// Every verdict is derived from preserved simulator logs; nothing is assigned.

export const CSDB_TRACE_TB_FILE = 'csdb_trace_tb.sv'
export const CSDB_OVERFLOW_TB_FILE = 'csdb_overflow_tb.sv'
/** Retained-accumulation runs per overflow check (each bank computes RUNS/2 times). */
export const CSDB_OVERFLOW_RUNS = 66200
/** Both arithmetic modes are required (4×4, the only manifest shape with a closed-form crossing in < 2^16 runs). */
export const CSDB_OVERFLOW_REQUIRED_MODES: ReadonlyArray<'wrap' | 'saturate'> = Object.freeze(['wrap', 'saturate'] as Array<'wrap' | 'saturate'>)
export const CSDB_OVERFLOW_SHAPE = Object.freeze({ rows: 4, cols: 4 })

/** Every RTL file a CP-089 reproduction needs. */
export const CP089_REQUIRED_RTL_FILES: ReadonlyArray<string> = Object.freeze([
  ...CSDB_RTL_SOURCE_FILES, 'double_buffer_vec_tb.sv', CSDB_TRACE_TB_FILE, CSDB_OVERFLOW_TB_FILE, 'csdb_formal.sv',
])

export type HwLevel = 'rtl' | 'gl'

export interface GlNetlistBinding {
  netlistHash: string
  /** Hash of the netlist file re-read immediately before it was compiled for simulation. */
  compiledNetlistHash: string
  synthScriptHash: string
  yosysVersion: string
  totalCells: number
  checkPassed: boolean
}

function emptyGlBinding(): GlNetlistBinding {
  return { netlistHash: '', compiledNetlistHash: '', synthScriptHash: '', yosysVersion: '', totalCells: 0, checkPassed: false }
}

/** CP-089: synthesize the authoritative GL netlist (same script as CP-088 GL evidence) into tmp. */
function synthCsDbGlNetlist(
  tmp: string, rtlDir: string, rtlEnv: NodeJS.ProcessEnv, rows: number, cols: number, sat: 0 | 1,
): { netlistPath: string; binding: GlNetlistBinding; error: string | null } {
  const binding = emptyGlBinding()
  const script = buildCsDbGlSynthScript(rows, cols, sat)
  binding.synthScriptHash = sha256Text(script)
  for (const f of CSDB_RTL_SOURCE_FILES) fs.copyFileSync(path.join(rtlDir, f), path.join(tmp, f))
  const scriptPath = path.join(tmp, 'synth_gl.ys')
  fs.writeFileSync(scriptPath, script)
  const netlistPath = path.join(tmp, 'goga_double_buffer_gl.v')
  let log: string
  try {
    log = execFileSync('yosys', ['-s', scriptPath],
      { encoding: 'utf8', timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv, cwd: tmp })
  } catch (err: any) {
    binding.yosysVersion = extractYosysVersion(String(err?.stdout ?? ''))
    return { netlistPath, binding, error: `Yosys GL synthesis failed: ${errText(err)}` }
  }
  const a = assessYosysSynth(log)
  binding.yosysVersion = extractYosysVersion(log)
  binding.totalCells = a.totalCells
  binding.checkPassed = a.checkPassed
  binding.netlistHash = fileHash(netlistPath)
  if (binding.netlistHash === '(not found)') return { netlistPath, binding, error: 'Yosys did not produce a netlist' }
  if (a.failureReasons.length > 0) return { netlistPath, binding, error: `GL synthesis structural checks failed: ${a.failureReasons.join('; ')}` }
  return { netlistPath, binding, error: null }
}

function glBindingInconsistencies(g: GlNetlistBinding | undefined, rows: number, cols: number, mode: string): string[] {
  const out: string[] = []
  if (!g) return ['gate-level run has no netlist binding']
  if (!/^[0-9a-f]{64}$/.test(g.netlistHash ?? '')) out.push('passed without a synthesized netlist hash')
  if (g.compiledNetlistHash !== g.netlistHash) out.push('simulated netlist hash differs from synthesized netlist hash')
  if (!g.checkPassed) out.push('passed without a clean structural check')
  if (!(g.totalCells > 0)) out.push('passed with zero synthesized cells')
  if (g.synthScriptHash !== sha256Text(buildCsDbGlSynthScript(rows, cols, mode === 'saturate' ? 1 : 0)))
    out.push('synthScriptHash is not the authoritative GL synthesis script')
  return out
}

// ── Trace verification ──────────────────────────────────────────────────────

export interface TraceRunRecord {
  level: HwLevel
  rows: number
  cols: number
  mode: 'wrap' | 'saturate'
  ran: boolean
  passed: boolean
  blocker: string | null
  failureKind: RtlSimFailureKind
  modelVersion: string
  /** Cycles in the stimulus (= TRACE lines the testbench must print). */
  cyclesSimulated: number
  cyclesCompared: number
  fieldsCompared: number
  /** -1 until a simulator trace has been compared. */
  mismatchedCycles: number
  firstMismatchCycle: number
  captures: number
  segments: string[]
  /** Design hazards the SW model exercised (CP-090: must be empty for a pass). */
  hazards: string[]
  /** CP-090 P4: independent port-level protocol verdict on the HARDWARE trace (null until it ran). */
  protocol: ProtocolReport | null
  /** CP-092 C1: coverage gaps derived from protocol.counts (empty array until it ran). */
  protocolCoverageGaps: string[]
  modelEvents: TraceEventCounts
  /** Events counted from the simulator's own trace (null until it ran). */
  measuredEvents: TraceEventCounts | null
  stimulusHash: string
  expectedTraceDigest: string
  rtlTraceDigest: string
  tbSourceHash: string
  depHashes: Record<string, string>
  params: { ROWS: number; COLS: number; SATURATE: 0 | 1 }
  gl: GlNetlistBinding
  tbParams: string
  validationReasons: string[]
  /** Raw simulator log — preserved, never part of a fingerprint. */
  simLog: string
  simLogHash: string
}

export interface CsDbTraceResult {
  level: HwLevel
  runs: TraceRunRecord[]
  allPassed: boolean
  anyRan: boolean
  rejectedDims: Array<{ rows: number; cols: number; reason: string }>
  aggregate: HwAggregate
  manifestVersion: string
  modelVersion: string
}

function tracePlanFor(rows: number, cols: number, mode: 'wrap' | 'saturate'): CsDbTracePlan {
  return buildCsDbTracePlan(rows, cols, mode, manifestRunsFor({ rows, cols }))
}

/**
 * CP-089: replay the SW model's closed-loop stimulus on the RTL (level 'rtl', with internal
 * probes) or on the authoritative synthesized netlist (level 'gl', ports only) and compare
 * every field of every cycle. allPassed only for the complete manifest. NEVER fabricates a pass.
 */
export function runCsDbTraceVerification(
  level: HwLevel,
  configs: ReadonlyArray<{ rows: number; cols: number; mode: 'wrap' | 'saturate' }> = HW_REQUIRED_CONFIGS,
  rtlDir: string = path.join(__dirname, 'rtl'),
): CsDbTraceResult {
  if (level !== 'rtl' && level !== 'gl') throw new Error(`runCsDbTraceVerification: level "${String(level)}" is not 'rtl' or 'gl'`)
  const list = Array.isArray(configs) ? configs : []
  const screened = screenConfigs(list.map(c => ({ rows: c?.rows, cols: c?.cols, mode: c?.mode })), false)
  const rejectedDims = [...screened.rejectedDims]
  if (!Array.isArray(configs)) rejectedDims.push({ rows: NaN, cols: NaN, reason: 'configs is not an array' })
  const accepted = screened.accepted.filter(c => {
    if (c.rows >= CSDB_TRACE_MIN_DIM && c.cols >= CSDB_TRACE_MIN_DIM) return true
    rejectedDims.push({ rows: c.rows, cols: c.cols, reason: `trace verification requires rows and cols >= ${CSDB_TRACE_MIN_DIM}` })
    return false
  })
  const tc = probeRtlToolchain()
  const rtlEnv = buildRtlEnv()
  const depHashes: Record<string, string> = {}
  for (const f of [...CSDB_RTL_SOURCE_FILES, CSDB_TRACE_TB_FILE]) depHashes[f] = fileHash(path.join(rtlDir, f))
  const toolsOk = tc.simulatorAvailable && (level === 'rtl' || tc.synthesisAvailable)
  const probes = level === 'rtl'
  const runs: TraceRunRecord[] = []

  for (const cfg of accepted) {
    const key = hwConfigKey(cfg)
    const sat: 0 | 1 = cfg.mode === 'saturate' ? 1 : 0
    const plan = tracePlanFor(cfg.rows, cfg.cols, cfg.mode)
    const stim = emitTraceStimulus(cfg.rows, cfg.cols, plan.stimulus)
    const base: TraceRunRecord = {
      level, rows: cfg.rows, cols: cfg.cols, mode: cfg.mode, ran: false, passed: false,
      blocker: toolsOk ? null : (tc.blockerMessage || 'RTL simulation/synthesis toolchain unavailable'),
      failureKind: toolsOk ? null : 'toolchain-missing',
      modelVersion: CSDB_CYCLE_MODEL_VERSION, cyclesSimulated: plan.stimulus.length,
      cyclesCompared: 0, fieldsCompared: 0, mismatchedCycles: -1, firstMismatchCycle: -1,
      captures: plan.captures.length, segments: plan.segments.map(s => s.segment), hazards: [...plan.hazards],
      protocol: null,
      protocolCoverageGaps: [],
      modelEvents: countTraceEvents(plan.trace, plan.stimulus, probes), measuredEvents: null,
      stimulusHash: sha256Text(stim), expectedTraceDigest: traceDigest(plan, probes), rtlTraceDigest: '',
      tbSourceHash: depHashes[CSDB_TRACE_TB_FILE], depHashes,
      params: { ROWS: cfg.rows, COLS: cfg.cols, SATURATE: sat }, gl: emptyGlBinding(),
      tbParams: '', validationReasons: [], simLog: '', simLogHash: '',
    }
    if (!toolsOk) { runs.push(base); continue }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `goga-trace-${level}-${cfg.rows}x${cfg.cols}-`))
    try {
      const ivPre = ['-P', `csdb_trace_tb.ROWS=${cfg.rows}`, '-P', `csdb_trace_tb.COLS=${cfg.cols}`, '-P', `csdb_trace_tb.SATURATE=${sat}`]
      let srcFiles: string[]
      if (level === 'gl') {
        const s = synthCsDbGlNetlist(tmp, rtlDir, rtlEnv, cfg.rows, cfg.cols, sat)
        base.gl = s.binding
        if (s.error) { runs.push({ ...base, failureKind: 'runtime-error', blocker: `${s.error} (${key})` }); continue }
        base.gl = { ...s.binding, compiledNetlistHash: fileHash(s.netlistPath) }
        if (base.gl.compiledNetlistHash !== base.gl.netlistHash) {
          runs.push({ ...base, failureKind: 'runtime-error', blocker: `netlist changed between synthesis and simulation for ${key}` })
          continue
        }
        srcFiles = [s.netlistPath, path.join(rtlDir, CSDB_TRACE_TB_FILE)]
        ivPre.unshift('-DGL_NETLIST')
      } else {
        srcFiles = [...CSDB_RTL_SOURCE_FILES, CSDB_TRACE_TB_FILE].map(f => path.join(rtlDir, f))
      }
      const stimPath = path.join(tmp, 'stim.txt')
      fs.writeFileSync(stimPath, stim)
      const outBin = path.join(tmp, 'trace.vvp')
      try {
        execFileSync('iverilog', ['-g2012', ...ivPre, '-o', outBin, ...srcFiles],
          { encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
      } catch (err) {
        runs.push({ ...base, failureKind: 'compile-error', blocker: `trace testbench compile failed ${key}: ${errText(err)}` })
        continue
      }
      let sim: string
      try {
        sim = execFileSync('vvp', [outBin, `+stim=${stimPath}`],
          { encoding: 'utf8', timeout: 300_000, maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
      } catch (err: any) {
        const log = String(err?.stdout ?? '')
        runs.push({ ...base, ran: true, failureKind: 'runtime-error', blocker: `trace simulation error ${key}: ${errText(err)}`,
          simLog: log, simLogHash: sha256Text(log) })
        continue
      }
      const log = sim.trim()
      const v = verifyTraceOutput(log, plan, probes)
      const pcGaps = v.protocol ? protocolCoverageGaps(v.protocol.counts) : []
      runs.push({
        ...base, ran: true, passed: v.ok,
        blocker: v.ok ? null : `${level.toUpperCase()} trace does not match the SW model for ${key}: ${v.reasons.slice(0, 3).join('; ')}`,
        failureKind: v.ok ? null : 'runtime-error',
        cyclesCompared: v.cyclesCompared, fieldsCompared: v.fieldsCompared,
        mismatchedCycles: v.mismatchedCycles, firstMismatchCycle: v.firstMismatchCycle,
        measuredEvents: v.measuredEvents, rtlTraceDigest: v.rtlTraceDigest, tbParams: v.tbParams,
        protocol: v.protocol, protocolCoverageGaps: pcGaps, validationReasons: v.reasons, simLog: log, simLogHash: sha256Text(log),
      })
    } catch (err) {
      runs.push({ ...base, failureKind: 'compile-error', blocker: `trace verification could not be prepared for ${key}: ${errText(err)}` })
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  }
  const aggregate = aggregateHwRuns(runs, rejectedDims, traceRunInconsistencies)
  return { level, runs, allPassed: aggregate.allPassed, anyRan: aggregate.anyRan, rejectedDims, aggregate,
    manifestVersion: HW_MANIFEST_VERSION, modelVersion: CSDB_CYCLE_MODEL_VERSION }
}

/** CP-089: every SW-side field re-derives from the deterministic model; every verdict from the preserved log. */
function traceRunInconsistencies(r: TraceRunRecord): string[] {
  const out: string[] = []
  if (r.simLog && r.simLogHash !== sha256Text(r.simLog)) out.push('simLogHash does not match simLog')
  if (r.level !== 'rtl' && r.level !== 'gl') { out.push(`level=${String(r.level)} is not rtl/gl`); return out }
  const probes = r.level === 'rtl'
  let plan: CsDbTracePlan | null = null
  try { plan = tracePlanFor(r.rows, r.cols, r.mode) } catch (err) { out.push(`SW trace plan cannot be rebuilt: ${errText(err)}`) }
  if (r.modelVersion !== CSDB_CYCLE_MODEL_VERSION) out.push(`modelVersion=${String(r.modelVersion)} is not ${CSDB_CYCLE_MODEL_VERSION}`)
  if (plan) {
    if (r.stimulusHash !== sha256Text(emitTraceStimulus(r.rows, r.cols, plan.stimulus))) out.push('stimulusHash does not derive from the SW model')
    if (r.expectedTraceDigest !== traceDigest(plan, probes)) out.push('expectedTraceDigest does not derive from the SW model')
    if (r.cyclesSimulated !== plan.stimulus.length) out.push('cyclesSimulated does not derive from the SW model')
    if (r.captures !== plan.captures.length) out.push('captures does not derive from the SW model')
    if (JSON.stringify(r.segments) !== JSON.stringify(plan.segments.map(s => s.segment))) out.push('segments do not derive from the SW model')
    if (JSON.stringify(r.hazards) !== JSON.stringify(plan.hazards)) out.push('hazards do not derive from the SW model')
    if (JSON.stringify(r.modelEvents) !== JSON.stringify(countTraceEvents(plan.trace, plan.stimulus, probes))) out.push('modelEvents do not derive from the SW model')
  }
  if (!r.passed) return out
  if (!r.simLog) { out.push('passed without a preserved simulator log'); return out }
  if (plan) {
    const v = verifyTraceOutput(r.simLog, plan, probes)
    if (!v.ok) out.push(`preserved simulator log does not verify: ${v.reasons.slice(0, 2).join('; ')}`)
    if (v.rtlTraceDigest !== r.rtlTraceDigest) out.push('rtlTraceDigest does not derive from the preserved log')
    if (v.cyclesCompared !== r.cyclesCompared || v.fieldsCompared !== r.fieldsCompared || v.mismatchedCycles !== r.mismatchedCycles)
      out.push('comparison counts do not derive from the preserved log')
    if (JSON.stringify(v.measuredEvents) !== JSON.stringify(r.measuredEvents)) out.push('measuredEvents do not derive from the preserved log')
    if (v.tbParams !== r.tbParams) out.push('tbParams does not derive from the preserved log')
    if (JSON.stringify(v.protocol) !== JSON.stringify(r.protocol)) out.push('protocol verdict does not derive from the preserved log')
  }
  // CP-090 P4: SW/RTL agreement is not enough — the independent protocol checker must pass too.
  if (!r.protocol || r.protocol.ok !== true || !Array.isArray(r.protocol.violations) || r.protocol.violations.length > 0)
    out.push('passed without a clean independent protocol verdict')
  // CP-092 C6: strict counter validation — reject malformed counts before checking coverage.
  if (r.protocol?.counts) {
    const counterIssues = protocolCounterIssues(r.protocol.counts)
    for (const x of counterIssues) out.push(`protocol counter: ${x}`)
  }
  // CP-092 C2+C7: protocolCoverageGaps must derive from protocol.counts; a passed run with
  // non-empty gaps is inconsistent. Re-derive from the stored counts (independent of the log).
  if (r.protocol?.counts) {
    const derivedGaps = protocolCoverageGaps(r.protocol.counts)
    if (JSON.stringify(r.protocolCoverageGaps ?? null) !== JSON.stringify(derivedGaps))
      out.push('protocolCoverageGaps does not derive from protocol.counts')
    if (derivedGaps.length > 0)
      out.push(`passed with protocol coverage gaps: ${derivedGaps.slice(0, 3).join('; ')}`)
  } else if (Array.isArray(r.protocolCoverageGaps) && r.protocolCoverageGaps.length > 0) {
    out.push('protocolCoverageGaps is non-empty but protocol.counts is absent')
  }
  if (Array.isArray(r.hazards) && r.hazards.length > 0) out.push('passed although the SW model exercised design hazards')
  if (r.rtlTraceDigest !== r.expectedTraceDigest) out.push('hardware trace digest differs from the SW model trace digest')
  if (r.mismatchedCycles !== 0 || r.cyclesCompared !== r.cyclesSimulated || !(r.cyclesSimulated > 0)) out.push('passed without comparing every cycle')
  if (Array.isArray(r.validationReasons) && r.validationReasons.length > 0) out.push('passed despite validation reasons')
  if (!r.params || r.params.ROWS !== r.rows || r.params.COLS !== r.cols || r.params.SATURATE !== (r.mode === 'saturate' ? 1 : 0))
    out.push('params do not match the declared configuration')
  if (r.level === 'gl') out.push(...glBindingInconsistencies(r.gl, r.rows, r.cols, r.mode))
  return out
}

function traceRunStable(r: TraceRunRecord) {
  const { simLog: _log, simLogHash: _h, ...rest } = r
  void _log; void _h
  return rest
}

export function notRunTraceResult(level: HwLevel): CsDbTraceResult {
  const aggregate = aggregateHwRuns([], [])
  return { level, runs: [], allPassed: false, anyRan: false, rejectedDims: [], aggregate,
    manifestVersion: HW_MANIFEST_VERSION, modelVersion: CSDB_CYCLE_MODEL_VERSION }
}

/**
 * CP-090 P1: shapes where the DONE-before-output-valid window can coincide with a fresh,
 * READY load bank (COLS >= ROWS+2). No manifest shape reaches it, so these RTL traces are
 * required in addition to the manifest — they must observe held starts in that window.
 */
export const CSDB_TRACE_STRESS_CONFIGS: ReadonlyArray<{ rows: number; cols: number; mode: 'wrap' | 'saturate' }> = Object.freeze([
  Object.freeze({ rows: 2, cols: 8, mode: 'wrap' as const }),
  Object.freeze({ rows: 2, cols: 8, mode: 'saturate' as const }),
  Object.freeze({ rows: 3, cols: 6, mode: 'wrap' as const }),
])
const STRESS_KEYS = CSDB_TRACE_STRESS_CONFIGS.map(c => hwConfigKey(c))

/** CP-090 P1: derive the stress-trace verdict from its run records. */
export function aggregateTraceStress(res: CsDbTraceResult | undefined, level: HwLevel = 'rtl'): {
  status: HwAggregateStatus; missingConfigs: string[]; inconsistencies: string[]; executedCount: number; passedCount: number
} {
  const all: any[] = Array.isArray(res?.runs) ? res!.runs : []
  const inconsistencies: string[] = []
  const counts = new Map<string, number>()
  // CP-091 P3: null records, string dimensions and unknown modes are rejected, never interpreted.
  const runs: TraceRunRecord[] = []
  all.forEach((r, i) => {
    const issue = hwRecordShapeIssue(r)
    if (issue) inconsistencies.push(`stress record ${i}: ${issue}`)
    else runs.push(r)
  })
  for (const r of runs) {
    const key = hwConfigKey(r)
    counts.set(key, (counts.get(key) ?? 0) + 1)
    if (typeof r.ran !== 'boolean' || typeof r.passed !== 'boolean')
      inconsistencies.push(`${key}: execution flags must be boolean (ran=${JSON.stringify(r.ran)} passed=${JSON.stringify(r.passed)})`)
    if (!STRESS_KEYS.includes(key)) inconsistencies.push(`${key}: not a stress configuration`)
    if (r.level !== level) inconsistencies.push(`${key}: stress trace is not ${level === 'rtl' ? 'an RTL' : 'a gate-level'} run`)
    if (r.passed === true && r.ran !== true) inconsistencies.push(`${key}: passed=true but ran=false`)
    if (r.passed === true && r.blocker !== null) inconsistencies.push(`${key}: passed=true but blocker is set`)
    if (r.passed !== true && r.blocker === null) inconsistencies.push(`${key}: passed=false without a blocker`)
    for (const x of traceRunInconsistencies(r)) inconsistencies.push(`${key}: ${x}`)
    if (r.passed === true && !((r.protocol?.counts?.startsHeldInDoneWindow ?? 0) > 0))
      inconsistencies.push(`${key}: passed without observing a start held in the DONE-before-output-valid window`)
  }
  const dups = [...counts].filter(([, n]) => n > 1).map(([k]) => k)
  if (dups.length) inconsistencies.push(`duplicate stress configs: ${dups.join(', ')}`)
  const missingConfigs = STRESS_KEYS.filter(k => !counts.has(k))
  let status: HwAggregateStatus
  if (all.length === 0) status = 'EMPTY'
  else if (inconsistencies.length > 0) status = 'INCONSISTENT'
  else if (runs.some(r => (r.ran === true && r.passed !== true) || (r.passed !== true && r.failureKind !== null && r.failureKind !== 'toolchain-missing'))) status = 'FAILED'
  else if (runs.some(r => r.ran !== true)) status = 'BLOCKED'
  else if (missingConfigs.length > 0) status = 'INCOMPLETE'
  else status = 'PASSED'
  return { status, missingConfigs, inconsistencies,
    executedCount: runs.filter(r => r.ran === true).length, passedCount: runs.filter(r => r.ran === true && r.passed === true).length }
}

/** CP-089: deterministic fingerprint of a trace section (raw logs excluded). */
export function computeCsDbTraceFingerprint(res: CsDbTraceResult): string {
  return exactHash({
    level: res?.level, manifestVersion: res?.manifestVersion, modelVersion: res?.modelVersion,
    allPassed: res?.allPassed, anyRan: res?.anyRan, rejectedDims: res?.rejectedDims ?? [],
    aggregate: res?.aggregate ?? null, runs: (res?.runs ?? []).map(traceRunStable),
  })
}

// ── Genuine INT32 overflow ──────────────────────────────────────────────────

export interface OverflowRunRecord {
  level: HwLevel
  rows: number
  cols: number
  mode: 'wrap' | 'saturate'
  ran: boolean
  passed: boolean
  blocker: string | null
  failureKind: RtlSimFailureKind
  /** Retained-accumulation computations (alternating banks). */
  runs: number
  predictedCaptures: number
  printedCompared: number
  /** First run at which each (bank,row) overflow flag became set (BigInt prediction; -1 = never). */
  firstOverflowRun: Array<{ bank: 0 | 1; row: number; run: number }>
  /** Number of (bank,row) accumulators that genuinely crossed the INT32 range. */
  genuineOverflowRows: number
  /** saturate: every overflowed accumulator is clamped to INT32_MAX/MIN; wrap: every one wrapped (≠ clamp). */
  overflowSemanticsVerified: boolean
  /** The register-accurate SW model produced exactly the BigInt-predicted captures. */
  swModelAgrees: boolean
  /** Captures printed by the testbench (first/last 4 runs and every overflow-mask change). */
  measured: OverflowCapture[]
  /** CP-090 P5: every computation the testbench performs (N main + 1 pending + 2 after reset). */
  totalRuns: number
  /** CP-090 P5: held / cleared / reset port states measured by the testbench. */
  states: OverflowState[]
  /** CP-090 P5: load accounting measured by the testbench (null until it ran). */
  measuredLoads: {
    starts: number; completeReloads: number; startsWithoutReload: number; weightRowWrites: number; activationWrites: number
  } | null
  /** Rising edges since the last reset release (= DUT free_cyc). */
  clockEdges: number
  /** CP-090: rising edges with rst_n=1 over the whole simulation. */
  totalEdges: number
  freeCyc: number
  vectorHash: string
  tbSourceHash: string
  depHashes: Record<string, string>
  params: { ROWS: number; COLS: number; SATURATE: 0 | 1 }
  gl: GlNetlistBinding
  tbParams: string
  validationReasons: string[]
  simLog: string
  simLogHash: string
}

export interface CsDbOverflowResult {
  level: HwLevel
  runs: OverflowRunRecord[]
  allPassed: boolean
  anyRan: boolean
  status: HwAggregateStatus
  missingModes: string[]
  inconsistencies: string[]
  requiredRuns: number
  note: string
}

/**
 * CP-089/CP-090 P5: what the plan demonstrates. Genuine positive AND negative INT32 overflow;
 * saturate clamps / wrap wraps every overflowed accumulator; the overflow flags are sticky
 * (still set in the held state and carried by the retained pending run); clearing and reset
 * recover (zero accumulators and flags); computations after reset start from zero.
 */
function overflowSemantics(plan: OverflowPlan): { genuine: number; positive: number; negative: number; ok: boolean; reasons: string[] } {
  let genuine = 0, positive = 0, negative = 0
  const reasons: string[] = []
  for (const f of plan.firstOverflowRun) {
    if (f.run < 0) continue
    genuine++
    const tile = f.bank === 0 ? plan.tileA : plan.tileB
    let step = 0
    for (let c = 0; c < tile.x.length; c++) step += tile.W[f.row][c] * tile.x[c]
    if (step > 0) positive++; else if (step < 0) negative++
    const fin = f.bank === 0 ? plan.final.bank0 : plan.final.bank1
    const acc = fin.acc[f.row]
    const clamped = acc === 2147483647 || acc === -2147483648
    if (plan.saturate === 1 ? !clamped : clamped) reasons.push(`bank ${f.bank} row ${f.row} is not ${plan.saturate === 1 ? 'clamped' : 'wrapped'}`)
    if (((fin.ovf >> f.row) & 1) !== 1) reasons.push(`bank ${f.bank} row ${f.row} overflow flag is not set at the end of the main phase`)
  }
  if (genuine === 0) reasons.push('no accumulator overflowed')
  if (positive === 0) reasons.push('no positive overflow')
  if (negative === 0) reasons.push('no negative overflow')
  const held = plan.states.find(x => x.phase === 'held'), cleared = plan.states.find(x => x.phase === 'cleared'), reset = plan.states.find(x => x.phase === 'reset')
  const heldBank = held ? (held.ab === 0 ? plan.final.bank0 : plan.final.bank1) : null
  if (!held || !heldBank || held.of !== heldBank.ovf || held.of === 0) reasons.push('overflow flags are not held (sticky) after the main phase')
  if ((plan.pending.ovf & plan.final.bank1.ovf) !== plan.final.bank1.ovf || plan.final.bank1.ovf === 0)
    reasons.push('retained run does not carry the sticky overflow flags')
  if (!cleared || cleared.of !== 0 || cleared.acc.some(v => v !== 0)) reasons.push('clearing (acc_retain=0) does not recover zero accumulators and flags')
  if (!reset || reset.of !== 0 || reset.lr !== 0 || reset.acc.some(v => v !== 0)) reasons.push('reset does not recover the idle state')
  if (plan.afterReset.length !== 2 || plan.afterReset.some(c => c.ovf !== 0)) reasons.push('computations after reset do not start from a clean state')
  return { genuine, positive, negative, ok: reasons.length === 0, reasons }
}

function measuredLoadsOf(v: { loads: { starts: number; weightRows: number; act: number; incompleteStarts: number } | null }): OverflowRunRecord['measuredLoads'] {
  if (!v.loads) return null
  return {
    starts: v.loads.starts, completeReloads: v.loads.starts - v.loads.incompleteStarts, startsWithoutReload: v.loads.incompleteStarts,
    weightRowWrites: v.loads.weightRows, activationWrites: v.loads.act,
  }
}

/**
 * CP-089: genuine INT32 overflow on the RTL or the authoritative GL netlist. Each mode's
 * accumulators cross the INT32 range for real (retained accumulation); every printed value is
 * checked against the BigInt reference and the register-accurate SW model. NEVER fabricates a pass.
 */
export function runCsDbOverflowVerification(
  level: HwLevel,
  modes: ReadonlyArray<'wrap' | 'saturate'> = CSDB_OVERFLOW_REQUIRED_MODES,
  rtlDir: string = path.join(__dirname, 'rtl'),
  nRuns: number = CSDB_OVERFLOW_RUNS,
): CsDbOverflowResult {
  if (level !== 'rtl' && level !== 'gl') throw new Error(`runCsDbOverflowVerification: level "${String(level)}" is not 'rtl' or 'gl'`)
  const tc = probeRtlToolchain()
  const rtlEnv = buildRtlEnv()
  const depHashes: Record<string, string> = {}
  for (const f of [...CSDB_RTL_SOURCE_FILES, CSDB_OVERFLOW_TB_FILE]) depHashes[f] = fileHash(path.join(rtlDir, f))
  const toolsOk = tc.simulatorAvailable && (level === 'rtl' || tc.synthesisAvailable)
  const { rows, cols } = CSDB_OVERFLOW_SHAPE
  const runs: OverflowRunRecord[] = []
  const seen = new Set<string>()
  const rejected: string[] = []
  for (const mode of (Array.isArray(modes) ? modes : [])) {
    if (mode !== 'wrap' && mode !== 'saturate') { rejected.push(`mode="${String(mode)}" is not 'wrap' or 'saturate'`); continue }
    if (seen.has(mode)) { rejected.push(`duplicate mode ${mode}`); continue }
    seen.add(mode)
    const sat: 0 | 1 = mode === 'saturate' ? 1 : 0
    const base: OverflowRunRecord = {
      level, rows, cols, mode, ran: false, passed: false,
      blocker: toolsOk ? null : (tc.blockerMessage || 'RTL simulation/synthesis toolchain unavailable'),
      failureKind: toolsOk ? null : 'toolchain-missing',
      runs: nRuns, predictedCaptures: 0, printedCompared: 0, firstOverflowRun: [], genuineOverflowRows: 0,
      overflowSemanticsVerified: false, swModelAgrees: false, measured: [], totalRuns: 0, states: [], measuredLoads: null,
      clockEdges: -1, totalEdges: -1, freeCyc: -1,
      vectorHash: '', tbSourceHash: depHashes[CSDB_OVERFLOW_TB_FILE], depHashes,
      params: { ROWS: rows, COLS: cols, SATURATE: sat }, gl: emptyGlBinding(),
      tbParams: '', validationReasons: [], simLog: '', simLogHash: '',
    }
    let plan: OverflowPlan
    try { plan = buildOverflowPlan(mode, nRuns) } catch (err) {
      runs.push({ ...base, failureKind: 'invalid-input', blocker: `overflow plan rejected: ${errText(err)}` })
      continue
    }
    const sem = overflowSemantics(plan)
    const vec = emitOverflowVectors(plan)
    Object.assign(base, {
      predictedCaptures: plan.printed.length, firstOverflowRun: plan.firstOverflowRun,
      genuineOverflowRows: sem.genuine, vectorHash: sha256Text(vec), totalRuns: plan.totalRuns,
    })
    if (!toolsOk) { runs.push(base); continue }
    const swModelAgrees = overflowModelAgrees(plan)
    base.swModelAgrees = swModelAgrees
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `goga-ovf-${level}-${mode}-`))
    try {
      const ivPre = ['-P', `csdb_overflow_tb.ROWS=${rows}`, '-P', `csdb_overflow_tb.COLS=${cols}`, '-P', `csdb_overflow_tb.SATURATE=${sat}`]
      let srcFiles: string[]
      if (level === 'gl') {
        const s = synthCsDbGlNetlist(tmp, rtlDir, rtlEnv, rows, cols, sat)
        base.gl = s.binding
        if (s.error) { runs.push({ ...base, failureKind: 'runtime-error', blocker: `${s.error} (overflow ${mode})` }); continue }
        base.gl = { ...s.binding, compiledNetlistHash: fileHash(s.netlistPath) }
        if (base.gl.compiledNetlistHash !== base.gl.netlistHash) {
          runs.push({ ...base, failureKind: 'runtime-error', blocker: `netlist changed between synthesis and simulation (overflow ${mode})` })
          continue
        }
        srcFiles = [s.netlistPath, path.join(rtlDir, CSDB_OVERFLOW_TB_FILE)]
        ivPre.unshift('-DGL_NETLIST')
      } else {
        srcFiles = [...CSDB_RTL_SOURCE_FILES, CSDB_OVERFLOW_TB_FILE].map(f => path.join(rtlDir, f))
      }
      const vecPath = path.join(tmp, 'ovf.txt')
      fs.writeFileSync(vecPath, vec)
      const outBin = path.join(tmp, 'ovf.vvp')
      try {
        execFileSync('iverilog', ['-g2012', ...ivPre, '-o', outBin, ...srcFiles],
          { encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
      } catch (err) {
        runs.push({ ...base, failureKind: 'compile-error', blocker: `overflow testbench compile failed (${mode}): ${errText(err)}` })
        continue
      }
      let sim: string
      try {
        sim = execFileSync('vvp', [outBin, `+vectors=${vecPath}`],
          { encoding: 'utf8', timeout: 900_000, maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'pipe'], env: rtlEnv })
      } catch (err: any) {
        const log = String(err?.stdout ?? '')
        runs.push({ ...base, ran: true, failureKind: 'runtime-error', blocker: `overflow simulation error (${mode}): ${errText(err)}`,
          simLog: log, simLogHash: sha256Text(log) })
        continue
      }
      const log = sim.trim()
      const v = verifyOverflowOutput(log, plan)
      const reasons = [...v.reasons]
      if (!swModelAgrees) reasons.push('register-accurate SW model disagrees with the BigInt overflow reference')
      if (!sem.ok) reasons.push(`plan does not demonstrate the required overflow semantics: ${sem.reasons.slice(0, 3).join('; ')}`)
      const measuredLoads = measuredLoadsOf(v)
      if (!measuredLoads || measuredLoads.startsWithoutReload !== 0 || measuredLoads.completeReloads !== measuredLoads.starts)
        reasons.push('a computation started without a complete fresh reload')
      const ok = reasons.length === 0
      runs.push({
        ...base, ran: true, passed: ok,
        blocker: ok ? null : `${level.toUpperCase()} overflow (${mode}) failed exact verification: ${reasons.slice(0, 3).join('; ')}`,
        failureKind: ok ? null : 'runtime-error',
        printedCompared: v.printedCompared, overflowSemanticsVerified: ok && sem.ok, measured: v.measured,
        states: v.states, measuredLoads,
        clockEdges: v.clockEdges, totalEdges: v.totalEdges, freeCyc: v.freeCyc, tbParams: v.tbParams, validationReasons: reasons,
        simLog: log, simLogHash: sha256Text(log),
      })
    } catch (err) {
      runs.push({ ...base, failureKind: 'compile-error', blocker: `overflow verification could not be prepared (${mode}): ${errText(err)}` })
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  }
  const agg = aggregateOverflow(runs, nRuns)
  if (rejected.length > 0) { agg.inconsistencies.push(...rejected.map(r => `rejected: ${r}`)); agg.status = 'INCONSISTENT'; agg.allPassed = false }
  return { level, runs, ...agg, requiredRuns: CSDB_OVERFLOW_RUNS, note: '' }
}

function overflowRunInconsistencies(r: OverflowRunRecord): string[] {
  const out: string[] = []
  if (r.simLog && r.simLogHash !== sha256Text(r.simLog)) out.push('simLogHash does not match simLog')
  if (r.rows !== CSDB_OVERFLOW_SHAPE.rows || r.cols !== CSDB_OVERFLOW_SHAPE.cols) out.push(`shape ${r.rows}x${r.cols} is not ${CSDB_OVERFLOW_SHAPE.rows}x${CSDB_OVERFLOW_SHAPE.cols}`)
  let plan: OverflowPlan | null = null
  try { plan = buildOverflowPlan(r.mode, r.runs) } catch (err) { if (r.failureKind !== 'invalid-input') out.push(`overflow plan cannot be rebuilt: ${errText(err)}`) }
  if (plan) {
    if (r.predictedCaptures !== plan.printed.length) out.push('predictedCaptures does not derive from the BigInt reference')
    if (JSON.stringify(r.firstOverflowRun) !== JSON.stringify(plan.firstOverflowRun)) out.push('firstOverflowRun does not derive from the BigInt reference')
    if (r.genuineOverflowRows !== overflowSemantics(plan).genuine) out.push('genuineOverflowRows does not derive from the BigInt reference')
    if (r.vectorHash !== sha256Text(emitOverflowVectors(plan))) out.push('vectorHash does not derive from the overflow plan')
    if (r.totalRuns !== 0 && r.totalRuns !== plan.totalRuns) out.push('totalRuns does not derive from the overflow plan')
  }
  if (r.passed !== true) return out
  if (r.totalRuns !== plan?.totalRuns) out.push('passed without the full computation count')
  if (!r.simLog) { out.push('passed without a preserved simulator log'); return out }
  if (plan) {
    const v = verifyOverflowOutput(r.simLog, plan)
    if (!v.ok) out.push(`preserved simulator log does not verify: ${v.reasons.slice(0, 2).join('; ')}`)
    if (JSON.stringify(v.measured) !== JSON.stringify(r.measured)) out.push('measured captures do not derive from the preserved log')
    if (v.clockEdges !== r.clockEdges || v.freeCyc !== r.freeCyc || v.totalEdges !== r.totalEdges) out.push('clock measurements do not derive from the preserved log')
    if (v.printedCompared !== r.printedCompared) out.push('printedCompared does not derive from the preserved log')
    if (JSON.stringify(v.states) !== JSON.stringify(r.states)) out.push('held/cleared/reset states do not derive from the preserved log')
    if (JSON.stringify(measuredLoadsOf(v)) !== JSON.stringify(r.measuredLoads)) out.push('measuredLoads do not derive from the preserved log')
    if (!overflowSemantics(plan).ok) out.push('plan does not demonstrate the claimed overflow semantics')
    if (r.swModelAgrees !== overflowModelAgrees(plan)) out.push('swModelAgrees does not derive from the SW model')
  }
  if (!r.measuredLoads || r.measuredLoads.startsWithoutReload !== 0 || r.measuredLoads.completeReloads !== r.measuredLoads.starts)
    out.push('passed although a computation started without a complete fresh reload')
  if (!r.swModelAgrees) out.push('passed although the SW model disagrees with the BigInt reference')
  if (!r.overflowSemanticsVerified) out.push('passed without verified overflow semantics')
  if (!(r.genuineOverflowRows > 0)) out.push('passed without any genuine overflow')
  if (Array.isArray(r.validationReasons) && r.validationReasons.length > 0) out.push('passed despite validation reasons')
  if (!r.params || r.params.SATURATE !== (r.mode === 'saturate' ? 1 : 0)) out.push('params do not match the declared mode')
  if (r.level === 'gl') out.push(...glBindingInconsistencies(r.gl, r.rows, r.cols, r.mode))
  return out
}

/** CP-090: the register-accurate SW model reproduces the BigInt plan (captures, states, loads). */
const overflowModelCache = new Map<string, boolean>()
function overflowModelAgrees(plan: OverflowPlan): boolean {
  const key = `${plan.saturate}:${plan.runs}:${sha256Text(emitOverflowVectors(plan))}`
  const hit = overflowModelCache.get(key)
  if (hit !== undefined) return hit
  let ok = false
  try {
    const m = runOverflowOnCycleModel(plan)
    ok = JSON.stringify(m.printed) === JSON.stringify(plan.printed) && JSON.stringify(m.states) === JSON.stringify(plan.states) &&
      JSON.stringify(m.loads) === JSON.stringify(plan.loads)
  } catch { ok = false }
  overflowModelCache.set(key, ok)
  return ok
}

/** CP-089: derive the overflow section verdict from its run records. */
function aggregateOverflow(runs: ReadonlyArray<OverflowRunRecord>, nRuns: number) {
  const all: any[] = Array.isArray(runs) ? [...runs] : []
  const inconsistencies: string[] = []
  const counts = new Map<string, number>()
  // CP-091 P3: a record must be an object naming a required mode; anything else is rejected.
  const list: OverflowRunRecord[] = []
  all.forEach((r, i) => {
    if (r === null || typeof r !== 'object' || Array.isArray(r)) inconsistencies.push(`overflow record ${i}: record is ${r === null ? 'null' : typeof r}, not an object`)
    else if (!(CSDB_OVERFLOW_REQUIRED_MODES as ReadonlyArray<string>).includes(r.mode)) inconsistencies.push(`overflow record ${i}: mode ${JSON.stringify(r.mode)} is not a required mode`)
    else list.push(r)
  })
  for (const r of list) {
    counts.set(r.mode, (counts.get(r.mode) ?? 0) + 1)
    if (typeof r.ran !== 'boolean' || typeof r.passed !== 'boolean')
      inconsistencies.push(`${r.mode}: execution flags must be boolean (ran=${JSON.stringify(r.ran)} passed=${JSON.stringify(r.passed)})`)
    if (r.passed && !r.ran) inconsistencies.push(`${r.mode}: passed=true but ran=false`)
    if (r.passed && r.blocker !== null) inconsistencies.push(`${r.mode}: passed=true but blocker is set`)
    if (r.passed && r.failureKind !== null) inconsistencies.push(`${r.mode}: passed=true but failureKind=${r.failureKind}`)
    if (!r.passed && r.blocker === null) inconsistencies.push(`${r.mode}: passed=false without a blocker`)
    for (const x of overflowRunInconsistencies(r)) inconsistencies.push(`${r.mode}: ${x}`)
  }
  const dups = [...counts].filter(([, n]) => n > 1).map(([m]) => m)
  const missingModes = CSDB_OVERFLOW_REQUIRED_MODES.filter(m => !counts.has(m))
  let status: HwAggregateStatus
  if (all.length === 0) status = 'EMPTY'
  else if (inconsistencies.length > 0 || dups.length > 0) status = 'INCONSISTENT'
  else if (list.some(r => (r.ran === true && r.passed !== true) || (r.passed !== true && r.failureKind !== null && r.failureKind !== 'toolchain-missing'))) status = 'FAILED'
  else if (list.some(r => r.ran !== true)) status = 'BLOCKED'
  else if (missingModes.length > 0 || nRuns !== CSDB_OVERFLOW_RUNS || list.some(r => r.runs !== CSDB_OVERFLOW_RUNS)) status = 'INCOMPLETE'
  else status = 'PASSED'
  if (dups.length > 0) inconsistencies.push(`duplicate modes: ${dups.join(', ')}`)
  return { allPassed: status === 'PASSED', anyRan: list.some(r => r.ran === true), status, missingModes: [...missingModes], inconsistencies }
}

export function notRunOverflowResult(level: HwLevel, note = ''): CsDbOverflowResult {
  return { level, runs: [], ...aggregateOverflow([], CSDB_OVERFLOW_RUNS), requiredRuns: CSDB_OVERFLOW_RUNS, note }
}

function overflowRunStable(r: OverflowRunRecord) {
  const { simLog: _log, simLogHash: _h, ...rest } = r
  void _log; void _h
  return rest
}

export function computeCsDbOverflowFingerprint(res: CsDbOverflowResult): string {
  return exactHash({
    level: res?.level, status: res?.status, allPassed: res?.allPassed, anyRan: res?.anyRan,
    missingModes: res?.missingModes ?? [], inconsistencies: res?.inconsistencies ?? [],
    requiredRuns: res?.requiredRuns, note: res?.note ?? '', runs: (res?.runs ?? []).map(overflowRunStable),
  })
}

function reproduceTraceSection(label: string, stored: CsDbTraceResult | undefined, level: HwLevel, rtlDir: string): string[] {
  if (!stored) return [`${label} is missing`]
  const reasons: string[] = []
  if (stored.level !== level) reasons.push(`${label}.level=${String(stored.level)} is not ${level}`)
  if (stored.modelVersion !== CSDB_CYCLE_MODEL_VERSION) reasons.push(`${label}.modelVersion=${String(stored.modelVersion)} is not ${CSDB_CYCLE_MODEL_VERSION}`)
  reasons.push(...reproduceMultiDimSection(label, stored, traceRunInconsistencies,
    () => runCsDbTraceVerification(level, HW_REQUIRED_CONFIGS, rtlDir), computeCsDbTraceFingerprint, traceRunStable))
  return reasons
}

/** CP-090 P1: the stress trace section — derived verdict + re-execution on the stress shapes. */
function reproduceTraceStressSection(label: string, stored: CsDbTraceResult | undefined, rtlDir: string, level: HwLevel = 'rtl'): string[] {
  if (!stored || !Array.isArray(stored.runs)) return [`${label} is malformed or missing`]
  const reasons: string[] = []
  if (stored.level !== level) reasons.push(`${label}.level=${String(stored.level)} is not ${level}`)
  if (stored.modelVersion !== CSDB_CYCLE_MODEL_VERSION) reasons.push(`${label}.modelVersion=${String(stored.modelVersion)} is not ${CSDB_CYCLE_MODEL_VERSION}`)
  const derivedAgg = aggregateHwRuns(stored.runs, stored.rejectedDims ?? [], traceRunInconsistencies)
  reasons.push(...checkStoredAggregate(`${label}.aggregate`, stored.aggregate ?? {}, derivedAgg))
  const st = aggregateTraceStress(stored, level)
  if (st.inconsistencies.length > 0) reasons.push(`${label} run records are inconsistent: ${st.inconsistencies.slice(0, 3).join('; ')}`)
  if (derivedAgg.anyRan) {
    const fresh = runCsDbTraceVerification(level, CSDB_TRACE_STRESS_CONFIGS, rtlDir)
    if (computeCsDbTraceFingerprint(fresh) !== computeCsDbTraceFingerprint(stored)) {
      reasons.push(`${label} does not reproduce on re-execution`)
      for (const key of STRESS_KEYS) {
        const sr = stored.runs.find(r => hwConfigKey(r) === key), fr = fresh.runs.find(r => hwConfigKey(r) === key)
        if (!sr || !fr) { reasons.push(`${label} ${key}: ${!sr ? 'absent from stored evidence' : 'absent from fresh run'}`); continue }
        const ss = traceRunStable(sr) as Record<string, unknown>, fs2 = traceRunStable(fr) as Record<string, unknown>
        const diff = Object.keys(fs2).filter(k => JSON.stringify(ss[k]) !== JSON.stringify(fs2[k]))
        if (diff.length > 0) reasons.push(`${label} ${key}: fields differ on re-execution: ${diff.join(', ')}`)
      }
    }
  }
  return reasons
}

function reproduceOverflowSection(label: string, stored: CsDbOverflowResult | undefined, level: HwLevel, rtlDir: string): string[] {
  if (!stored || !Array.isArray(stored.runs)) return [`${label} is malformed or missing`]
  const reasons: string[] = []
  if (stored.level !== level) reasons.push(`${label}.level=${String(stored.level)} is not ${level}`)
  const derived = aggregateOverflow(stored.runs, CSDB_OVERFLOW_RUNS)
  for (const f of ['allPassed', 'anyRan', 'status', 'missingModes', 'inconsistencies'] as const) {
    if (JSON.stringify(stored[f]) !== JSON.stringify(derived[f]))
      reasons.push(`${label}.${f} does not derive from its run records (stored=${JSON.stringify(stored[f])} derived=${JSON.stringify(derived[f])})`)
  }
  if (derived.inconsistencies.length > 0) reasons.push(`${label} run records are inconsistent: ${derived.inconsistencies.slice(0, 3).join('; ')}`)
  if (derived.anyRan) {
    const fresh = runCsDbOverflowVerification(level, CSDB_OVERFLOW_REQUIRED_MODES, rtlDir)
    fresh.note = stored.note
    if (computeCsDbOverflowFingerprint(fresh) !== computeCsDbOverflowFingerprint(stored)) {
      reasons.push(`${label} does not reproduce on re-execution`)
      for (const m of CSDB_OVERFLOW_REQUIRED_MODES) {
        const s = stored.runs.find(r => r.mode === m), f = fresh.runs.find(r => r.mode === m)
        if (!s || !f) { reasons.push(`${label} ${m}: ${!s ? 'absent from stored evidence' : 'absent from fresh run'}`); continue }
        const ss = overflowRunStable(s) as Record<string, unknown>, fs2 = overflowRunStable(f) as Record<string, unknown>
        const diff = Object.keys(fs2).filter(k => JSON.stringify(ss[k]) !== JSON.stringify(fs2[k]))
        if (diff.length > 0) reasons.push(`${label} ${m}: fields differ on re-execution: ${diff.join(', ')}`)
      }
    }
  }
  return reasons
}

/** CP-089: design findings exercised by the SW model AND reproduced cycle-exactly by the RTL. */
function deriveDesignFindings(trace: CsDbTraceResult | undefined): HardwareAcceptance['designFindings'] {
  const kinds = new Map<string, { kind: string; configs: string[]; description: string }>()
  for (const r of trace?.runs ?? []) {
    if (!r || !r.passed) continue
    for (const h of r.hazards ?? []) {
      const m = /:\s*([A-Z-]+) — (.*)$/.exec(h)
      if (!m) continue
      const kind = m[1]
      const entry = kinds.get(kind) ?? { kind, configs: [], description: m[2].replace(/ at cycle \d+/, '') }
      const key = hwConfigKey(r)
      if (!entry.configs.includes(key)) entry.configs.push(key)
      kinds.set(kind, entry)
    }
  }
  return [...kinds.values()]
}

/** CP-089: copy the RTL assets a packaged build needs (used by scripts/copy-rtl-assets.js and tests). */
export function listRtlAssetFiles(rtlDir: string = path.join(__dirname, 'rtl')): string[] {
  return fs.readdirSync(rtlDir).filter(f => /\.(sv|v|ys)$/.test(f)).sort()
}

// ── CP-091 P4: formal verification (SymbiYosys) ─────────────────────────────

/** The formal wrapper: free inputs, shadow freshness model and the protocol properties. */
export const CSDB_FORMAL_WRAPPER = 'csdb_formal.sv'
/** Every file the formal proof depends on: the eight RTL sources (with their `ifdef FORMAL` assertions) + the wrapper. */
export const CSDB_FORMAL_DEP_FILES: ReadonlyArray<string> = Object.freeze([...CSDB_RTL_SOURCE_FILES, CSDB_FORMAL_WRAPPER])
/** Formal configurations: the six manifest shapes and the three stress shapes. */
export const CSDB_FORMAL_CONFIGS: ReadonlyArray<{ rows: number; cols: number; mode: 'wrap' | 'saturate' }> = Object.freeze([
  ...HW_REQUIRED_CONFIGS.map(c => Object.freeze({ rows: c.rows, cols: c.cols, mode: c.mode })),
  ...CSDB_TRACE_STRESS_CONFIGS,
])
const FORMAL_KEYS = CSDB_FORMAL_CONFIGS.map(c => hwConfigKey(c))

export type FormalTaskName = 'prove' | 'bmc' | 'cover'
/**
 * The three SymbiYosys tasks. `prove` (ABC PDR) is an UNBOUNDED proof: the assertions hold in every
 * reachable state. `bmc` is BOUNDED to `depth` steps (a cross-check with a different engine), and
 * `cover` shows each cover property is reachable within `depth` steps (non-vacuity).
 */
export const CSDB_FORMAL_TASKS: ReadonlyArray<{ task: FormalTaskName; engine: string; bounded: boolean; depth: number | null }> = Object.freeze([
  Object.freeze({ task: 'prove' as const, engine: 'abc pdr', bounded: false, depth: null }),
  Object.freeze({ task: 'bmc' as const, engine: 'smtbmc yices', bounded: true, depth: 24 }),
  Object.freeze({ task: 'cover' as const, engine: 'smtbmc yices', bounded: true, depth: 40 }),
])

/** Cover properties every formal run must reach (independent of the wrapper text). */
export function csDbFormalExpectedCovers(rows: number, cols: number): string[] {
  const base = [
    'C_bank_switch', 'C_premature_ack_ignored', 'C_ack_while_busy', 'C_partial_ack', 'C_delayed_ack',
    'C_rejected_start_stale', 'C_simultaneous_write', 'C_retained_nonzero', 'C_cleared_nonzero',
    'C_reset_with_pending', 'C_second_bank_result',
  ]
  // The DONE-before-output-valid window is reachable with a fresh load bank only when COLS >= ROWS+1;
  // elsewhere the wrapper ASSERTS (and the unbounded proof establishes) that it is unreachable.
  if (cols >= rows + 1) base.push('C_start_held_done_window')
  return base.sort()
}

/** CP-091 P4: the SymbiYosys job for one shape (generated, never read from disk). */
export function buildCsDbFormalSby(rows: number, cols: number, saturate: 0 | 1): string {
  const files = CSDB_FORMAL_DEP_FILES.join(' ')
  return [
    '[tasks]', ...CSDB_FORMAL_TASKS.map(t => t.task), '',
    '[options]',
    ...CSDB_FORMAL_TASKS.flatMap(t => [`${t.task}: mode ${t.task}`, ...(t.depth !== null ? [`${t.task}: depth ${t.depth}`] : [])]),
    'multiclock off', '',
    '[engines]', ...CSDB_FORMAL_TASKS.map(t => `${t.task}: ${t.engine}`), '',
    '[script]',
    `read -formal ${files}`,
    `chparam -set ROWS ${rows} -set COLS ${cols} -set SATURATE ${saturate} csdb_formal`,
    'prep -top csdb_formal',
    'async2sync',
    // An out-of-range buffer read ($shiftx past the last column) yields x bits; they are replaced by
    // unconstrained values — a sound over-approximation (the proof must hold for ANY value there).
    'techmap t:$shiftx t:$shift',
    'opt_clean',
    'setundef -anyseq -undriven', '',
    '[files]', ...CSDB_FORMAL_DEP_FILES, '',
  ].join('\n')
}

export type FormalTaskStatus = 'PASS' | 'FAIL' | 'ERROR' | 'TIMEOUT' | 'UNKNOWN' | 'NOT_RUN'

export interface FormalTaskRecord {
  task: FormalTaskName
  engine: string
  /** false only for the unbounded PDR proof. */
  bounded: boolean
  depth: number | null
  ran: boolean
  status: FormalTaskStatus
  exitCode: number
  seconds: number
  /** The full SymbiYosys output of the task, preserved (never fingerprinted). */
  log: string
  logHash: string
}

export interface FormalRunRecord {
  level: 'formal'
  rows: number
  cols: number
  mode: 'wrap' | 'saturate'
  ran: boolean
  passed: boolean
  blocker: string | null
  failureKind: RtlSimFailureKind
  sbyVersion: string
  sbyScript: string
  sbyScriptHash: string
  depHashes: Record<string, string>
  rtlDependencyHash: string
  tasks: FormalTaskRecord[]
  coversExpected: string[]
  coversReached: string[]
  coversUnreached: string[]
  failedProperties: string[]
}

export interface CsDbFormalResult {
  level: 'formal'
  runs: FormalRunRecord[]
  rejectedDims: string[]
  status: HwAggregateStatus
  allPassed: boolean
  anyRan: boolean
  inconsistencies: string[]
  note: string
}

const lastSeg = (n: string) => n.replace(/\\/g, '').split('.').pop() ?? n

/** CP-091 P4: what a SymbiYosys task log says — status, failed assertions, reached covers. */
export function parseFormalTaskLog(log: string): { status: FormalTaskStatus; failed: string[]; reached: string[] } {
  const text = String(log ?? '')
  const done = [...text.matchAll(/DONE \((PASS|FAIL|ERROR|TIMEOUT|UNKNOWN)\b/g)].map(m => m[1] as FormalTaskStatus)
  const status: FormalTaskStatus = done.length === 0 ? 'ERROR' : done[done.length - 1]
  const failed = new Set<string>()
  for (const m of text.matchAll(/failed assertion (\S+) at/g)) failed.add(lastSeg(m[1]))
  for (const m of text.matchAll(/Assert failed in \S+: ([^\s]+)/g)) failed.add(lastSeg(m[1].replace(/:$/, '')))
  const reached = new Set<string>()
  // The summary lists only the first few traces ("and N further traces"); the engine reports each one.
  for (const m of text.matchAll(/(?<!Un)reached cover statement (\S+) at/g)) reached.add(lastSeg(m[1]))
  for (const m of text.matchAll(/(?<!Un)Reached cover statement in step \d+ at \S+: (\S+)/g)) reached.add(lastSeg(m[1]))
  return { status, failed: [...failed].filter(x => /^[A-Za-z_]\w*$/.test(x)).sort(), reached: [...reached].sort() }
}

/** CP-091 P4: probe SymbiYosys and the solvers the job needs (exact blocker when absent). */
export function probeFormalToolchain(env: NodeJS.ProcessEnv = buildRtlEnv()): { available: boolean; sbyVersion: string; blocker: string | null } {
  const missing: string[] = []
  let sbyVersion = ''
  const tryRun = (cmd: string, args: string[]) => {
    try {
      const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15_000, env })
      if (r.error) return null
      return ((r.stdout ?? '') + (r.stderr ?? '')).trim()
    } catch { return null }
  }
  const v = tryRun('sby', ['--version'])
  if (v === null) missing.push('sby (SymbiYosys)')
  else sbyVersion = v.split(/\r?\n/)[0] ?? ''
  if (tryRun('yosys-abc', ['-c', 'quit']) === null) missing.push('yosys-abc (PDR engine)')
  if (tryRun('yices-smt2', ['--version']) === null) missing.push('yices-smt2 (SMT solver)')
  if (tryRun('yosys-smtbmc', ['--help']) === null) missing.push('yosys-smtbmc')
  return missing.length === 0
    ? { available: true, sbyVersion, blocker: null }
    : { available: false, sbyVersion, blocker: `formal toolchain not available on this host — missing: ${missing.join(', ')}. No formal result is claimed.` }
}

/** CP-091 P4: run the SymbiYosys proof, bounded check and covers on each shape. */
export function runCsDbFormalVerification(
  configs: ReadonlyArray<{ rows: number; cols: number; mode: 'wrap' | 'saturate' }> = CSDB_FORMAL_CONFIGS,
  rtlDir: string = path.join(__dirname, 'rtl'),
): CsDbFormalResult {
  const { accepted, rejectedDims } = screenConfigs(configs as any, false)
  const env = buildRtlEnv()
  const probe = probeFormalToolchain(env)
  const runs: FormalRunRecord[] = []
  for (const cfg of accepted) {
    const { rows, cols, mode } = cfg
    const saturate: 0 | 1 = mode === 'saturate' ? 1 : 0
    const depHashes: Record<string, string> = {}
    for (const f of CSDB_FORMAL_DEP_FILES) depHashes[f] = fileHash(path.join(rtlDir, f))
    const sbyScript = buildCsDbFormalSby(rows, cols, saturate)
    const coversExpected = csDbFormalExpectedCovers(rows, cols)
    const base: FormalRunRecord = {
      level: 'formal', rows, cols, mode, ran: false, passed: false,
      blocker: probe.blocker, failureKind: 'toolchain-missing', sbyVersion: probe.sbyVersion,
      sbyScript, sbyScriptHash: sha256Text(sbyScript), depHashes, rtlDependencyHash: rtlDependencyHash(depHashes),
      tasks: CSDB_FORMAL_TASKS.map(t => ({ ...t, ran: false, status: 'NOT_RUN' as const, exitCode: -1, seconds: 0, log: '', logHash: '' })),
      coversExpected, coversReached: [], coversUnreached: [...coversExpected], failedProperties: [],
    }
    if (!probe.available) { runs.push(base); continue }
    const missingDeps = CSDB_FORMAL_DEP_FILES.filter(f => !fs.existsSync(path.join(rtlDir, f)))
    if (missingDeps.length > 0) {
      runs.push({ ...base, ran: false, failureKind: 'compile-error', blocker: `formal sources missing under ${rtlDir}: ${missingDeps.join(', ')}` })
      continue
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `goga-csdb-formal-${rows}x${cols}-`))
    try {
      for (const f of CSDB_FORMAL_DEP_FILES) fs.copyFileSync(path.join(rtlDir, f), path.join(tmp, f))
      fs.writeFileSync(path.join(tmp, 'csdb.sby'), sbyScript)
      const tasks: FormalTaskRecord[] = []
      for (const t of CSDB_FORMAL_TASKS) {
        const t0 = Date.now()
        const r = spawnSync('sby', ['-f', 'csdb.sby', t.task], { encoding: 'utf8', timeout: 1_800_000, env, cwd: tmp, maxBuffer: 64 * 1024 * 1024 })
        const log = (r.stdout ?? '') + (r.stderr ?? '')
        const parsed = parseFormalTaskLog(log)
        const status: FormalTaskStatus = r.error && /ETIMEDOUT/.test(String(r.error)) ? 'TIMEOUT' : parsed.status
        tasks.push({ ...t, ran: true, status, exitCode: r.status ?? -1, seconds: Math.round((Date.now() - t0) / 100) / 10, log, logHash: sha256Text(log) })
      }
      const failed = [...new Set(tasks.flatMap(t => t.task === 'cover' ? [] : parseFormalTaskLog(t.log).failed))].sort()
      const reached = parseFormalTaskLog(tasks.find(t => t.task === 'cover')!.log).reached
      const unreached = coversExpected.filter(c => !reached.includes(c))
      const reasons: string[] = []
      for (const t of tasks) if (t.status !== 'PASS') reasons.push(`${t.task} (${t.bounded ? `bounded, depth ${t.depth}` : 'unbounded'}) ${t.status}`)
      if (failed.length) reasons.push(`failed properties: ${failed.join(', ')}`)
      if (unreached.length) reasons.push(`unreached covers: ${unreached.join(', ')}`)
      const passed = reasons.length === 0
      runs.push({
        ...base, ran: true, passed, blocker: passed ? null : `formal ${hwConfigKey(cfg)}: ${reasons.join('; ')}`,
        failureKind: passed ? null : 'runtime-error', tasks,
        coversReached: reached, coversUnreached: unreached, failedProperties: failed,
      })
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  }
  return finishFormalResult(runs, rejectedDims.map(String), probe.available
    ? `SymbiYosys ${probe.sbyVersion}; prove = unbounded (abc pdr); bmc = bounded depth 24; cover depth 40`
    : String(probe.blocker))
}

function finishFormalResult(runs: FormalRunRecord[], rejectedDims: string[], note: string): CsDbFormalResult {
  const res: CsDbFormalResult = { level: 'formal', runs, rejectedDims, status: 'EMPTY', allPassed: false, anyRan: false, inconsistencies: [], note }
  const a = aggregateFormal(res, false)
  res.status = a.status; res.allPassed = a.status === 'PASSED'; res.anyRan = runs.some(r => r.ran === true); res.inconsistencies = a.inconsistencies
  return res
}

export function notRunFormalResult(note = 'formal verification not requested'): CsDbFormalResult {
  return finishFormalResult([], [], note)
}

/** CP-091 P4: per-run consistency — every verdict must re-derive from the preserved logs and inputs. */
export function formalRunInconsistencies(r: FormalRunRecord): string[] {
  const out: string[] = []
  const shape = hwRecordShapeIssue(r)
  if (shape) return [shape]
  if (typeof r.ran !== 'boolean' || typeof r.passed !== 'boolean') return [`execution flags must be boolean (ran=${JSON.stringify(r.ran)} passed=${JSON.stringify(r.passed)})`]
  if (r.level !== 'formal') out.push(`level ${JSON.stringify(r.level)} is not formal`)
  if (r.passed && !r.ran) out.push('passed=true but ran=false')
  if (r.passed && r.blocker !== null) out.push('passed=true but blocker is set')
  if (!r.passed && (typeof r.blocker !== 'string' || !r.blocker)) out.push('passed=false without a blocker')
  const sat: 0 | 1 = r.mode === 'saturate' ? 1 : 0
  const script = buildCsDbFormalSby(r.rows, r.cols, sat)
  if (r.sbyScript !== script) out.push('sbyScript is not the job this harness generates for the shape')
  if (r.sbyScriptHash !== sha256Text(String(r.sbyScript))) out.push('sbyScriptHash does not hash sbyScript')
  for (const x of dependencyIssues(r.depHashes, CSDB_FORMAL_DEP_FILES)) out.push(x)
  if (r.rtlDependencyHash !== rtlDependencyHash(r.depHashes)) out.push('rtlDependencyHash does not derive from depHashes')
  const expected = csDbFormalExpectedCovers(r.rows, r.cols)
  if (JSON.stringify(r.coversExpected) !== JSON.stringify(expected)) out.push('coversExpected is not the required cover list for the shape')
  if (!Array.isArray(r.tasks) || r.tasks.length !== CSDB_FORMAL_TASKS.length) { out.push('tasks must be exactly prove, bmc and cover'); return out }
  CSDB_FORMAL_TASKS.forEach((spec, i) => {
    const t = r.tasks[i]
    if (!t || typeof t !== 'object') { out.push(`task ${i} is not a record`); return }
    if (t.task !== spec.task || t.engine !== spec.engine || t.bounded !== spec.bounded || t.depth !== spec.depth)
      out.push(`task ${i} (${String(t.task)}) does not match ${spec.task}/${spec.engine}/${spec.bounded ? `bounded ${spec.depth}` : 'unbounded'}`)
    if (!r.ran) return
    if (t.ran !== true) { out.push(`${spec.task}: run executed but task did not`); return }
    if (t.logHash !== sha256Text(String(t.log))) out.push(`${spec.task}: preserved log does not hash to logHash`)
    const parsed = parseFormalTaskLog(t.log)
    if (t.status !== parsed.status && t.status !== 'TIMEOUT') out.push(`${spec.task}: status ${t.status} does not derive from its log (${parsed.status})`)
  })
  if (!r.ran) {
    if (r.passed) out.push('passed without running')
    return out
  }
  const failed = [...new Set(r.tasks.filter(t => t.task !== 'cover').flatMap(t => parseFormalTaskLog(t.log).failed))].sort()
  const cover = r.tasks.find(t => t.task === 'cover')
  const reached = cover ? parseFormalTaskLog(cover.log).reached : []
  if (JSON.stringify(r.failedProperties) !== JSON.stringify(failed)) out.push('failedProperties do not derive from the preserved logs')
  if (JSON.stringify(r.coversReached) !== JSON.stringify(reached)) out.push('coversReached do not derive from the preserved cover log')
  const unreached = expected.filter(c => !reached.includes(c))
  if (JSON.stringify(r.coversUnreached) !== JSON.stringify(unreached)) out.push('coversUnreached do not derive from the expected and reached covers')
  const allPass = r.tasks.every(t => t.status === 'PASS') && failed.length === 0 && unreached.length === 0
  if (r.passed && !allPass) out.push('passed=true but a task did not PASS, a property failed or a cover was not reached')
  if (!r.passed && allPass) out.push('passed=false although every task PASSED and every cover was reached')
  return out
}

/** CP-091 P4: derive the formal section verdict over the nine required shapes. */
export function aggregateFormal(res: CsDbFormalResult | undefined, checkStored = true): {
  status: HwAggregateStatus; missingConfigs: string[]; inconsistencies: string[]; executedCount: number; passedCount: number
} {
  const all: any[] = Array.isArray(res?.runs) ? res!.runs : []
  const inconsistencies: string[] = []
  const runs: FormalRunRecord[] = []
  all.forEach((r, i) => {
    const issue = hwRecordShapeIssue(r)
    if (issue) inconsistencies.push(`formal record ${i}: ${issue}`)
    else runs.push(r)
  })
  const counts = new Map<string, number>()
  for (const r of runs) {
    const key = hwConfigKey(r)
    counts.set(key, (counts.get(key) ?? 0) + 1)
    if (!FORMAL_KEYS.includes(key)) inconsistencies.push(`${key}: not a formal configuration`)
    for (const x of formalRunInconsistencies(r)) inconsistencies.push(`${key}: ${x}`)
  }
  const dups = [...counts].filter(([, n]) => n > 1).map(([k]) => k)
  if (dups.length) inconsistencies.push(`duplicate formal configs: ${dups.join(', ')}`)
  if (res && res.level !== undefined && res.level !== 'formal') inconsistencies.push(`section level ${JSON.stringify(res.level)} is not formal`)
  const missingConfigs = FORMAL_KEYS.filter(k => !counts.has(k))
  let status: HwAggregateStatus
  if (all.length === 0) status = 'EMPTY'
  else if (inconsistencies.length > 0) status = 'INCONSISTENT'
  else if (runs.some(r => r.ran === true && r.passed !== true)) status = 'FAILED'
  else if (runs.some(r => r.ran !== true)) status = 'BLOCKED'
  else if (missingConfigs.length > 0) status = 'INCOMPLETE'
  else status = 'PASSED'
  if (checkStored && res && all.length > 0) {
    if (res.status !== status) { inconsistencies.push(`stored status ${String(res.status)} does not derive from the run records (${status})`); status = 'INCONSISTENT' }
    if (res.allPassed !== (res.status === 'PASSED')) { inconsistencies.push('stored allPassed contradicts stored status'); status = 'INCONSISTENT' }
  }
  return { status, missingConfigs, inconsistencies,
    executedCount: runs.filter(r => r.ran === true).length, passedCount: runs.filter(r => r.ran === true && r.passed === true).length }
}

function formalRunStable(r: FormalRunRecord) {
  if (!r || typeof r !== 'object') return r
  return { ...r, tasks: Array.isArray(r.tasks) ? r.tasks.map(t => ({ task: t.task, engine: t.engine, bounded: t.bounded, depth: t.depth, ran: t.ran, status: t.status })) : r.tasks }
}

/** CP-091: deterministic fingerprint of the formal section (logs and timings excluded). */
export function computeCsDbFormalFingerprint(res: CsDbFormalResult): string {
  return exactHash({
    level: res?.level, status: res?.status, allPassed: res?.allPassed, anyRan: res?.anyRan,
    rejectedDims: res?.rejectedDims ?? [], inconsistencies: res?.inconsistencies ?? [],
    runs: (res?.runs ?? []).map(formalRunStable),
  })
}

/** CP-091: verify the stored formal section and re-run it when it claims to have executed. */
function reproduceFormalSection(label: string, stored: CsDbFormalResult | undefined, rtlDir: string): string[] {
  if (!stored || !Array.isArray(stored.runs)) return [`${label} is malformed or missing`]
  const reasons: string[] = []
  const a = aggregateFormal(stored)
  if (a.inconsistencies.length > 0) reasons.push(`${label} run records are inconsistent: ${a.inconsistencies.slice(0, 3).join('; ')}`)
  if (stored.runs.some(r => r && r.ran === true)) {
    const fresh = runCsDbFormalVerification(stored.runs.map(r => ({ rows: r.rows, cols: r.cols, mode: r.mode })), rtlDir)
    fresh.note = stored.note
    if (computeCsDbFormalFingerprint(fresh) !== computeCsDbFormalFingerprint(stored)) reasons.push(`${label} does not reproduce on re-execution`)
  }
  return reasons
}
