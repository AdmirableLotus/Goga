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
  verifyMacArray, standardArrayCases,
  type MacArrayReport,
} from './macarray'

/**
 * W-07 CP-028 P4 — Goga-MAC HARDWARE milestone (additive; the frozen W-07 software at dca08fb is NOT
 * reopened). This module prepares the bridge from the verified TypeScript arithmetic to a genuine
 * software-vs-RTL equivalence check, WITHOUT ever claiming hardware verification that did not happen.
 *
 * What it provides:
 *   1. A CYCLE-ACCURATE software model of rtl/goga_mac.sv (the sequential control: async reset, sync
 *      clear, enable gate, signed INT8×INT8 accumulate into INT32 with two's-complement wrap and a
 *      sticky overflow flag) — the SW side of the comparison.
 *   2. An INDEPENDENT BigInt reference for the same sequence, so the SW model is itself grounded in
 *      an arithmetic that does not share the model's sign-bit overflow trick.
 *   3. Deterministic comparison VECTORS exercising each required behaviour (reset, enable gate,
 *      signed boundary arithmetic, accumulation, overflow + sticky), emitted in a format the
 *      vector-driven testbench (rtl/goga_mac_vec_tb.sv) reads via $fscanf.
 *   4. The EXACT prerequisites for Icarus Verilog, Verilator and Yosys, and reproducible synthesis
 *      commands.
 *   5. An EVIDENCE REPORT that runs the SW model + independent reference (always), probes the
 *      toolchain, and — ONLY if a simulator is present — runs the RTL against the vectors. When no
 *      simulator is present it reports a BLOCKER; it NEVER fabricates an RTL pass or claims silicon.
 *
 * Pure/offline except the explicit, opt-in toolchain probe and simulation (which run real local
 * tools in a disposable temp dir). No network, no hardware claimed without a real simulator pass.
 */

export const HARDWARE_HARNESS_VERSION = '0.1.0'

/** Bound on the number of cycles in any single vector sequence (workload guard, W-07 discipline). */
export const MAX_VECTOR_CYCLES = 200_000

/** One clock cycle of stimulus for goga_mac (the RTL's inputs for that cycle). */
export interface MacCycle {
  /** Active-low async reset (0 = reset asserted). */
  rstN: 0 | 1
  /** Synchronous clear (1 = clear acc and ovf). */
  clr: 0 | 1
  /** Enable: accumulate a*b this cycle (1 = accumulate). */
  en: 0 | 1
  /** Signed INT8 operand. */
  a: number
  /** Signed INT8 operand. */
  b: number
}

/** The registered outputs sampled after a cycle's clock edge. */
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

/**
 * FAITHFUL cycle-accurate mirror of rtl/goga_mac.sv, in JS number arithmetic. Mirrors the RTL's own
 * mechanism: the signed INT16 product, a two's-complement-wrapped INT32 sum, and the sign-bit
 * overflow test (operands same sign, result sign differs). Priority: async reset > clear > enable >
 * hold — exactly the RTL's if/else-if chain. This is the SW the vectors' expectations could be read
 * from, but we emit the INDEPENDENT reference's values instead (see simulateReference).
 */
export function modelMacCycle(state: MacCycleOutput, c: MacCycle): MacCycleOutput {
  if (!c.rstN) return { acc: 0, ovf: 0 }
  if (c.clr) return { acc: 0, ovf: 0 }
  if (c.en) {
    const prod = int8Mul(c.a, c.b)              // exact signed INT16 product
    const sum = wrapInt32(state.acc + prod)     // acc+prod stays < 2^53 → exact, then wrap to INT32
    const accNeg = state.acc < 0, prodNeg = prod < 0, sumNeg = sum < 0
    const overflowNow = (accNeg === prodNeg) && (sumNeg !== accNeg)
    return { acc: sum, ovf: (state.ovf || overflowNow) ? 1 : 0 }
  }
  return { acc: state.acc, ovf: state.ovf }
}

/**
 * INDEPENDENT reference for one cycle using BigInt: the overflow decision is a pure range test on the
 * exact sum, not the RTL's sign-bit trick, so agreement between this and modelMacCycle validates the
 * design's overflow logic rather than restating it. Sticky ovf is OR-latched across cycles.
 */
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

/** The SW model's per-cycle outputs (faithful RTL mirror). */
export function simulateModel(ops: MacCycle[]): MacCycleOutput[] {
  let state: MacCycleOutput = { acc: 0, ovf: 0 }
  if (ops.length > MAX_VECTOR_CYCLES) throw new Error(`vector length ${ops.length} exceeds MAX_VECTOR_CYCLES (${MAX_VECTOR_CYCLES})`)
  return ops.map((c, i) => (state = modelMacCycle(state, assertCycle(c, i))))
}

/** The INDEPENDENT reference's per-cycle outputs (BigInt). These are the expectations emitted to the
 *  vector file and the authority the RTL is checked against. */
export function simulateReference(ops: MacCycle[]): MacCycleOutput[] {
  let state: MacCycleOutput = { acc: 0, ovf: 0 }
  if (ops.length > MAX_VECTOR_CYCLES) throw new Error(`vector length ${ops.length} exceeds MAX_VECTOR_CYCLES (${MAX_VECTOR_CYCLES})`)
  return ops.map((c, i) => (state = referenceMacCycle(state, assertCycle(c, i))))
}

/** A deterministic PRNG (mulberry32) so "randomized" cycles are reproducible from a seed. */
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
  /** Append the full INT32-overflow accumulation run (default true). Large (~133k cycles). */
  includeOverflow?: boolean
  /** How many deterministic random accumulate cycles to append (default 1000). */
  randomCount?: number
  /** PRNG seed for the random cycles (default fixed). */
  seed?: number
}

/**
 * Deterministic SW-vs-RTL comparison vectors covering every behaviour CP-028 P4 names:
 *   • RESET — async reset clears acc and ovf;
 *   • ENABLE gate — en=0 holds acc even with large operands present;
 *   • SIGNED arithmetic — the INT8 boundary products (+max·+max, −min·−min, +max·−min, 0);
 *   • ACCUMULATION — a run of enabled steps summing into the accumulator;
 *   • OVERFLOW + STICKY — enough +max·+max steps to wrap INT32, a normal step that must NOT clear the
 *     sticky flag, then a clear that must reset it.
 * Each returned cycle is stimulus only; expectations come from simulateReference().
 */
export function standardComparisonVectors(opts: ComparisonVectorOptions = {}): MacCycle[] {
  const includeOverflow = opts.includeOverflow ?? true
  const randomCount = opts.randomCount ?? 1000
  const rng = mulberry32(opts.seed ?? 0x5A17C0DE)
  const ops: MacCycle[] = []
  const push = (c: Partial<MacCycle>) => ops.push({ rstN: 1, clr: 0, en: 0, a: 0, b: 0, ...c })

  // RESET: begin undefined → assert async reset for two cycles, then release.
  push({ rstN: 0 }); push({ rstN: 0 }); push({ rstN: 1 })

  // SIGNED boundary accumulation (the four extreme INT8 products + zero).
  push({ en: 1, a: INT8_MAX, b: INT8_MAX })   // 127*127 = 16129
  push({ en: 1, a: INT8_MIN, b: INT8_MIN })   // -128*-128 = 16384
  push({ en: 1, a: INT8_MAX, b: INT8_MIN })   // 127*-128 = -16256
  push({ en: 1, a: 0, b: 0 })                 // +0
  push({ en: 1, a: 1, b: INT8_MAX })          // small accumulate

  // ENABLE gate: en=0 with large operands present — acc must hold.
  push({ en: 0, a: INT8_MAX, b: INT8_MAX })
  push({ en: 0, a: INT8_MIN, b: INT8_MIN })

  // SYNC clear mid-stream, then resume.
  push({ clr: 1 })
  push({ en: 1, a: 10, b: -7 })

  // OVERFLOW + STICKY: clear, drive the accumulator past INT32_MAX with 127*127 steps, then a benign
  // step (sticky must stay set), then a clear (sticky must reset). 133,145 steps guarantees overflow
  // (ceil(INT32_MAX / 16129) = 133145; 133145 * 16129 = 2,147,495,705 > INT32_MAX).
  if (includeOverflow) {
    push({ clr: 1 })
    for (let i = 0; i < 133145; i++) push({ en: 1, a: INT8_MAX, b: INT8_MAX })
    push({ en: 1, a: 1, b: 1 })   // benign step — sticky overflow must persist
    push({ clr: 1 })              // clear — sticky overflow must reset to 0
  }

  // Deterministic random accumulate cycles.
  for (let i = 0; i < randomCount; i++) {
    const a = INT8_MIN + Math.floor(rng() * (INT8_MAX - INT8_MIN + 1))
    const b = INT8_MIN + Math.floor(rng() * (INT8_MAX - INT8_MIN + 1))
    push({ en: 1, a, b })
  }

  if (ops.length > MAX_VECTOR_CYCLES) throw new Error(`generated ${ops.length} cycles exceeds MAX_VECTOR_CYCLES (${MAX_VECTOR_CYCLES})`)
  return ops
}

/**
 * Serialize a vector sequence and its INDEPENDENT-reference expectations into the plain-decimal format
 * rtl/goga_mac_vec_tb.sv reads: a count line, then one line per cycle
 * "rstN clr en a b expAcc expOvf". The RTL testbench applies the stimulus and $fatal's on any
 * acc/ovf mismatch against expAcc/expOvf — a genuine SW-vs-RTL equivalence check.
 */
export function emitVectorFile(ops: MacCycle[]): string {
  const expected = simulateReference(ops)
  const lines: string[] = [String(ops.length)]
  for (let i = 0; i < ops.length; i++) {
    const c = ops[i], e = expected[i]
    lines.push(`${c.rstN} ${c.clr} ${c.en} ${c.a} ${c.b} ${e.acc} ${e.ovf}`)
  }
  return lines.join('\n') + '\n'
}

/** Parse a vector file back into cycles + expectations (round-trips emitVectorFile; used by tests). */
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
  /** The exact probe command used to detect it. */
  probeCommand: string
  /** Install prerequisites per platform. */
  install: { windows: string; linux: string; macos: string }
  /** The exact command that uses it in this harness. */
  invocation: string
}

/** The EXACT prerequisites for the three RTL tools CP-028 P4 names. Pure data — no probing. */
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
  /** The reproducible yosys script, line by line. */
  yosysScript: string[]
  /** The exact command to run it. */
  command: string
  /** What the synthesis proves (and does NOT prove). */
  note: string
}

/** Reproducible, generic (technology-independent) synthesis commands via Yosys. */
export function synthesisPlan(rtlDir = 'src/main/services/maclab/rtl'): SynthesisPlan {
  return {
    yosysScript: [
      `read_verilog -sv ${rtlDir}/goga_mac.sv`,
      'hierarchy -top goga_mac',
      'proc; opt; fsm; opt; memory; opt',
      'techmap; opt',
      'stat',
      'check -assert',
      'write_json goga_mac_netlist.json',
    ],
    command: `yosys -p "read_verilog -sv ${rtlDir}/goga_mac.sv; hierarchy -top goga_mac; proc; opt; fsm; opt; memory; opt; techmap; opt; stat; check -assert; write_json goga_mac_netlist.json"`,
    note: 'Synthesis elaborates the design to generic gates and reports cell/area statistics (stat) and ' +
      'structural checks (check -assert). It does NOT fabricate silicon and is NOT a functional proof — ' +
      'functional equivalence is the job of the vector testbench against the SW reference.',
  }
}

export type RtlSimFailureKind = 'toolchain-missing' | 'compile-error' | 'runtime-error' | null

export interface RtlVectorSimResult {
  /** True ONLY when a real simulator compiled and executed the vector testbench. */
  ran: boolean
  /** True ONLY when the executed testbench reported PASS (never set without a real run). */
  passed: boolean
  output: string
  /** Non-null when the simulation could not run or did not pass. */
  blocker: string | null
  /** CP-029 P2: distinguishes WHY the simulation did not run — toolchain absent vs compile/runtime
   *  failure. 'toolchain-missing' when no simulator is installed; 'compile-error' when iverilog
   *  failed; 'runtime-error' when vvp failed or the testbench reported FAIL; null when ran+passed. */
  failureKind: RtlSimFailureKind
}

/**
 * Run the SW-vs-RTL vector comparison using Icarus Verilog, if present. Writes the vector file to a
 * disposable temp dir and runs the vector-driven testbench against it. When no simulator is present it
 * returns { ran:false, passed:false } with the blocker — it NEVER fabricates an RTL pass.
 */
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

export interface HardwareEvidence {
  id: string
  at: string
  harnessVersion: string
  /** Number of comparison cycles and the vector-set options used. */
  cycleCount: number
  vectorOptions: Required<ComparisonVectorOptions>
  /** SOFTWARE result: the faithful RTL mirror agreed with the independent BigInt reference on every
   *  cycle (value AND sticky overflow). This is pure-SW evidence and is always produced. */
  softwareEquivalent: boolean
  /** The first cycle where model and reference disagreed, or null when they agreed throughout. */
  firstSoftwareMismatch: number | null
  /** Live toolchain probe (which of iverilog/verilator/yosys are present on this host). */
  toolchain: RtlToolchainReport
  /** CP-029 P2: SHA-256 hashes of the RTL source files used in this harness, keyed by filename.
   *  Binds the exact RTL source to the evidence so a changed design produces a different fingerprint. */
  rtlSourceHashes: Record<string, string>
  /** Whether a real RTL simulator ran the vectors. False here when no simulator is installed. */
  rtlRan: boolean
  /** True ONLY when a real simulator executed the vector testbench and it reported PASS. */
  rtlVerified: boolean
  /** The blocker when the RTL could not be simulated (honest: tools unavailable, not a pass). */
  rtlBlocker: string | null
  /** Exact prerequisites and reproducible commands, so a toolchain host can reproduce this. */
  prerequisites: ToolPrerequisite[]
  synthesis: SynthesisPlan
  /** CP-038: array verification report — N×M MAC array model vs independent BigInt reference. */
  arrayEvidence: MacArrayReport
  fingerprint: string
}

function newId(given?: string): string {
  if (given && given.trim()) return given.trim()
  try { return `machw-${crypto.randomUUID()}` } catch { return `machw-${Date.now()}` }
}

/**
 * Build the SW-vs-RTL hardware evidence. Always: generate deterministic vectors, run the SW model and
 * the independent reference, and record whether they agree cycle-by-cycle. Then probe the toolchain;
 * if (and only if) a real simulator is present and `runSimulation` is requested, run the RTL against
 * the vectors. Otherwise the RTL is recorded as a BLOCKER, never as a pass. Fingerprinted + reproducible.
 */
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
  // CP-029 P2: hash the RTL source files so a changed design produces a different fingerprint.
  const rtlDir = opts.rtlDir ?? path.join(__dirname, 'rtl')
  const rtlSourceHashes: Record<string, string> = {}
  for (const name of ['goga_mac.sv', 'goga_mac_vec_tb.sv', 'synth_goga_mac.ys']) {
    try {
      const content = fs.readFileSync(path.join(rtlDir, name), 'utf8')
      rtlSourceHashes[name] = crypto.createHash('sha256').update(content).digest('hex')
    } catch { rtlSourceHashes[name] = '(not found)' }
  }
  let rtlRan = false, rtlVerified = false, rtlBlocker: string | null = toolchain.blockerMessage
  if (opts.runSimulation) {
    const sim = runRtlVectorComparison(ops, opts.rtlDir ?? path.join(__dirname, 'rtl'))
    rtlRan = sim.ran; rtlVerified = sim.passed
    rtlBlocker = sim.ran ? (sim.passed ? null : sim.blocker) : sim.blocker
  } else if (toolchain.simulatorAvailable) {
    rtlBlocker = 'a simulator is present but runSimulation was not requested — RTL not run in this report'
  }

  const at = (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString()
  const arrayCases = standardArrayCases({ rows: 4, cols: 4, randomCount: 4 })
  const arrayEvidence = verifyMacArray(arrayCases, 'wrap', { at })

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
    fingerprint: '',
  }
  evidence.fingerprint = computeHardwareFingerprint(evidence)
  return evidence
}

/** Fingerprint binding the harness version, vector configuration, SW-equivalence verdict, the RTL
 *  run status (ran/verified), tool version strings, and RTL source hashes (CP-029 P2). */
export function computeHardwareFingerprint(e: HardwareEvidence): string {
  return exactHash({
    harnessVersion: e.harnessVersion,
    cycleCount: e.cycleCount,
    vectorOptions: e.vectorOptions,
    softwareEquivalent: e.softwareEquivalent,
    firstSoftwareMismatch: e.firstSoftwareMismatch,
    simulatorAvailable: e.toolchain.simulatorAvailable,
    synthesisAvailable: e.toolchain.synthesisAvailable,
    // CP-029 P2: bind tool version strings so a different toolchain produces a different fingerprint.
    toolVersions: e.toolchain.probes.map(p => ({ name: p.name, version: p.version })),
    // CP-029 P2: bind RTL source hashes so a changed design produces a different fingerprint.
    rtlSourceHashes: e.rtlSourceHashes,
    rtlRan: e.rtlRan,
    rtlVerified: e.rtlVerified,
    arrayFingerprint: e.arrayEvidence.fingerprint,
    arrayAllMatch: e.arrayEvidence.allMatch,
  })
}

/**
 * Reproduce the SOFTWARE portion of the evidence deterministically (the only portion that is
 * reproducible without a toolchain): regenerate the vectors from the recorded options and confirm the
 * SW-equivalence verdict and fingerprint components match. The RTL run depends on host tools and is
 * NOT asserted here (its status is recorded, not reproduced).
 */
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
  return { reproducible: reasons.length === 0, reasons }
}
