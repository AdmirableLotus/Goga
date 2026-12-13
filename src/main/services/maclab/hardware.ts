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
import { probeRtlToolchain, type RtlToolchainReport } from './rtl/toolchain'
import {
  verifyMacArray, standardArrayCases, computeArrayFingerprint,
  type MacArrayReport,
} from './macarray'

export const HARDWARE_HARNESS_VERSION = '0.1.0'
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
      purpose: 'Open-source synthesis — elaborate the design to a gate-level netlist and report cell/area stats.',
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
  /** CP-039 P3-B: synthesis command targeting the array top-level. */
  arrayCommand: string
  note: string
}

/** CP-039 P3-B: synthesis plan covers both scalar (goga_mac) and array (goga_mac_array). */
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
      'structural checks (check -assert). It does NOT fabricate silicon and is NOT a functional proof — ' +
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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-mac-vec-'))
  try {
    const vecPath = path.join(tmp, 'goga_mac_vectors.txt')
    fs.writeFileSync(vecPath, emitVectorFile(ops))
    const outBin = path.join(tmp, 'goga_mac_vec_tb.vvp')
    try {
      execFileSync('iverilog', ['-g2012', '-o', outBin, path.join(rtlDir, 'goga_mac.sv'), path.join(rtlDir, 'goga_mac_vec_tb.sv')], { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      return { ran: false, passed: false, output: '', blocker: `RTL compile failed: ${err instanceof Error ? err.message : String(err)}`, failureKind: 'compile-error' }
    }
    let sim: string
    try {
      sim = execFileSync('vvp', [outBin, `+vectors=${vecPath}`], { encoding: 'utf8', timeout: 300_000, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      return { ran: false, passed: false, output: '', blocker: `RTL simulation runtime error: ${err instanceof Error ? err.message : String(err)}`, failureKind: 'runtime-error' }
    }
    const passed = /\bPASS\b/.test(sim) && !/\b(FAIL|MISMATCH|ERROR)\b/i.test(sim)
    return { ran: true, passed, output: sim.trim(), blocker: passed ? null : 'RTL vector testbench did not report PASS (mismatch or error)', failureKind: passed ? null : 'runtime-error' }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

/** CP-039 P3: serialize an N×M array vector sequence for the array RTL testbench.
 *  Format: header "rows cols cycles", then one line per cycle:
 *  "en xj expAcc[0]..expAcc[rows-1] expOvf[0]..expOvf[rows-1]"
 *  Expectations come from the independent BigInt reference. */
export function emitArrayVectorFile(
  W: number[][], x: number[], mode: 'wrap' | 'saturate' = 'wrap',
): string {
  const rows = W.length
  const cols = x.length
  const rowAccs: bigint[] = Array(rows).fill(0n)
  const lines: string[] = [`${rows} ${cols} ${cols}`]
  for (let j = 0; j < cols; j++) {
    const xj = x[j]
    const expAccs: number[] = []
    const expOvfs: number[] = []
    for (let i = 0; i < rows; i++) {
      rowAccs[i] += BigInt(W[i][j]) * BigInt(xj)
      const overflows = rowAccs[i] > BigInt(INT32_MAX) || rowAccs[i] < BigInt(INT32_MIN)
      const acc = mode === 'saturate'
        ? (rowAccs[i] > BigInt(INT32_MAX) ? INT32_MAX : rowAccs[i] < BigInt(INT32_MIN) ? INT32_MIN : Number(rowAccs[i]))
        : bigIntWrapInt32(rowAccs[i])
      expAccs.push(acc)
      expOvfs.push(overflows ? 1 : 0)
    }
    lines.push(`1 ${xj} ${expAccs.join(' ')} ${expOvfs.join(' ')}`)
  }
  return lines.join('\n') + '\n'
}

export interface ArrayRtlSimResult {
  ran: boolean
  passed: boolean
  output: string
  blocker: string | null
  failureKind: RtlSimFailureKind
}

/** CP-039 P3: run the array SW-vs-RTL comparison. NEVER fabricates a pass. */
export function runRtlArrayComparison(
  W: number[][], x: number[], mode: 'wrap' | 'saturate' = 'wrap',
  rtlDir: string = path.join(__dirname, 'rtl'),
): ArrayRtlSimResult {
  const tc = probeRtlToolchain()
  if (!tc.simulatorAvailable) return { ran: false, passed: false, output: '', blocker: tc.blockerMessage, failureKind: 'toolchain-missing' }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-mac-arr-'))
  try {
    const vecPath = path.join(tmp, 'goga_mac_array_vectors.txt')
    fs.writeFileSync(vecPath, emitArrayVectorFile(W, x, mode))
    const outBin = path.join(tmp, 'goga_mac_array_tb.vvp')
    try {
      execFileSync('iverilog', ['-g2012', '-o', outBin,
        path.join(rtlDir, 'goga_mac.sv'),
        path.join(rtlDir, 'goga_mac_array.sv'),
        path.join(rtlDir, 'goga_mac_array_tb.sv'),
      ], { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      return { ran: false, passed: false, output: '', blocker: `RTL array compile failed: ${err instanceof Error ? err.message : String(err)}`, failureKind: 'compile-error' }
    }
    let sim: string
    try {
      sim = execFileSync('vvp', [outBin, `+vectors=${vecPath}`], { encoding: 'utf8', timeout: 300_000, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      return { ran: false, passed: false, output: '', blocker: `RTL array simulation runtime error: ${err instanceof Error ? err.message : String(err)}`, failureKind: 'runtime-error' }
    }
    const passed = /\bPASS\b/.test(sim) && !/\b(FAIL|MISMATCH|ERROR)\b/i.test(sim)
    return { ran: true, passed, output: sim.trim(), blocker: passed ? null : 'RTL array testbench did not report PASS', failureKind: passed ? null : 'runtime-error' }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
  }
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
  /** CP-029 P2 + CP-039 P3: SHA-256 hashes of all RTL source files (scalar + array). */
  rtlSourceHashes: Record<string, string>
  rtlRan: boolean
  rtlVerified: boolean
  rtlBlocker: string | null
  prerequisites: ToolPrerequisite[]
  synthesis: SynthesisPlan
  /** CP-038: array software verification report. */
  arrayEvidence: MacArrayReport
  /** CP-039 P3: array RTL simulation result (ran=false when no simulator present). */
  arrayRtlEvidence: ArrayRtlSimResult
  fingerprint: string
}

function newId(given?: string): string {
  if (given && given.trim()) return given.trim()
  try { return `machw-${crypto.randomUUID()}` } catch { return `machw-${Date.now()}` }
}

export function buildHardwareEvidence(opts: {
  id?: string; at?: string; vectors?: ComparisonVectorOptions; runSimulation?: boolean; rtlDir?: string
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
  // CP-029 P2 + CP-039 P3: hash all RTL source files (scalar + array).
  const rtlSourceHashes: Record<string, string> = {}
  for (const name of ['goga_mac.sv', 'goga_mac_vec_tb.sv', 'synth_goga_mac.ys', 'goga_mac_array.sv', 'goga_mac_array_tb.sv']) {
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
    rtlBlocker = 'a simulator is present but runSimulation was not requested — RTL not run in this report'
  }

  const at = (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString()
  const arrayCases = standardArrayCases({ rows: 4, cols: 4, randomCount: 4 })
  const arrayEvidence = verifyMacArray(arrayCases, 'wrap', { at })

  // CP-039 P3: run array RTL comparison (no-op when no simulator present).
  let arrayRtlEvidence: ArrayRtlSimResult
  if (opts.runSimulation) {
    arrayRtlEvidence = runRtlArrayComparison(arrayCases[0].W, arrayCases[0].x, 'wrap', rtlDir)
  } else {
    arrayRtlEvidence = {
      ran: false, passed: false, output: '',
      blocker: toolchain.blockerMessage ?? 'runSimulation not requested',
      failureKind: toolchain.simulatorAvailable ? null : 'toolchain-missing',
    }
  }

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
    arrayRtlEvidence,
    fingerprint: '',
  }
  evidence.fingerprint = computeHardwareFingerprint(evidence)
  return evidence
}

/** CP-039 P1-C: bind full array evidence content (not just stored sub-fingerprint) so a tampered
 *  row result changes the hardware fingerprint even if arrayEvidence.fingerprint is not updated. */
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
    // Bind full array evidence content — not the stored sub-fingerprint.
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
  })
}

/** CP-039 P1-A: reproduce validates both scalar and array evidence. */
export function reproduceHardwareEvidence(e: HardwareEvidence): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []
  const ops = standardComparisonVectors(e.vectorOptions)
  if (ops.length !== e.cycleCount) reasons.push(`cycle count ${ops.length} != recorded ${e.cycleCount}`)
  const model = simulateModel(ops)
  const reference = simulateReference(ops)
  let firstMismatch: number | null = null
  for (let i = 0; i < ops.length; i++) {
    if (model[i].acc !== reference[i].acc || model[i].ovf !== reference[i].ovf) { firstMismatch = i; break }
  }
  const softwareEquivalent = firstMismatch === null
  if (softwareEquivalent !== e.softwareEquivalent) reasons.push('software-equivalence verdict does not reproduce')
  if (firstMismatch !== e.firstSoftwareMismatch) reasons.push('first software mismatch index does not reproduce')
  // CP-039 P1-A: validate array evidence by recomputing the hardware fingerprint from stored content.
  // A tampered row result, modelVersion, or allMatch will produce a different fingerprint.
  const recomputedFp = computeHardwareFingerprint(e)
  if (recomputedFp !== e.fingerprint) {
    reasons.push('array evidence content does not match the hardware fingerprint — array evidence was altered after recording')
  }
  return { reproducible: reasons.length === 0, reasons }
}
