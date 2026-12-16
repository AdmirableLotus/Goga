import { execFileSync, spawnSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'

/**
 * W-07 RTL toolchain probe — checks for Icarus Verilog, Verilator and Yosys.
 *
 * Returns the version string when a tool is present, or null when absent.
 * Never throws: a missing tool is a blocker to be reported, not an error.
 *
 * CP-023: this is the honest gate between "TypeScript arithmetic verified" and
 * "RTL simulated/synthesised". Do not claim hardware verification without a
 * non-null result from at least one simulator here.
 */

export interface ToolProbe {
  name: string
  /** Version string from the tool, or null when absent. */
  version: string | null
  /** The command used to probe. */
  command: string
}

export interface RtlToolchainReport {
  probes: ToolProbe[]
  /** True when at least one RTL simulator is available. */
  simulatorAvailable: boolean
  /** True when a synthesis tool (Yosys) is available. */
  synthesisAvailable: boolean
  /** Human-readable blocker message when no simulator is present. */
  blockerMessage: string | null
  /** Install instructions for the missing tools. */
  installHint: string
}

/**
 * Known OSS CAD Suite installation paths on Windows.
 * The suite requires both bin/ and lib/ on PATH for DLL resolution.
 */
const OSS_CAD_ROOTS: string[] = [
  'C:\\Users\\redre\\Downloads\\oss-cad-suite-windows-x64-20261214\\oss-cad-suite',
  'C:\\oss-cad-suite',
]

function findOssCadSuite(): string | null {
  for (const root of OSS_CAD_ROOTS) {
    if (fs.existsSync(path.join(root, 'bin', 'iverilog.exe'))) return root
  }
  return null
}

/** Build an env with OSS CAD Suite bin+lib prepended, or return process.env unchanged. */
export function buildRtlEnv(): NodeJS.ProcessEnv {
  const root = findOssCadSuite()
  if (!root) return process.env
  const binDir = path.join(root, 'bin')
  const libDir = path.join(root, 'lib')
  const existing = process.env.PATH ?? ''
  return {
    ...process.env,
    PATH: `${binDir};${libDir};${existing}`,
    SSL_CERT_FILE: path.join(root, 'etc', 'cacert.pem'),
  }
}

function probe(name: string, args: string[]): ToolProbe {
  const env = buildRtlEnv()
  try {
    // iverilog/vvp write version to stderr; capture both stdout and stderr
    const result = spawnSync(name, args, { encoding: 'utf8', timeout: 5000, env })
    const out = (result.stdout ?? '') + (result.stderr ?? '')
    const version = out.trim().split('\n')[0] ?? ''
    if (!version && result.status !== 0 && result.error) return { name, version: null, command: `${name} ${args.join(' ')}` }
    return { name, version: version || '(present, no version output)', command: `${name} ${args.join(' ')}` }
  } catch {
    return { name, version: null, command: `${name} ${args.join(' ')}` }
  }
}

export function probeRtlToolchain(): RtlToolchainReport {
  const probes: ToolProbe[] = [
    probe('iverilog',  ['-V']),
    probe('verilator', ['--version']),
    probe('yosys',     ['--version']),
    probe('vvp',       ['-V']),
  ]
  const simulatorAvailable = probes.some(p => (p.name === 'iverilog' || p.name === 'verilator') && p.version !== null)
  const synthesisAvailable = probes.some(p => p.name === 'yosys' && p.version !== null)
  const absent = probes.filter(p => p.version === null).map(p => p.name)
  const blockerMessage = simulatorAvailable
    ? null
    : `RTL simulation is not available on this host. Missing tools: ${absent.join(', ')}. ` +
      `The SystemVerilog design artifacts (goga_mac.sv, goga_mac_tb.sv) are present but have NOT been compiled or simulated here. ` +
      `Arithmetic is verified via the TypeScript reference model against independent BigInt computation only.`
  return {
    probes,
    simulatorAvailable,
    synthesisAvailable,
    blockerMessage,
    installHint: [
      'To install RTL simulation tools:',
      '  Icarus Verilog (Windows): https://bleyer.org/icarus/ or via MSYS2: pacman -S mingw-w64-x86_64-iverilog',
      '  Verilator (Linux/macOS):  apt install verilator  /  brew install verilator',
      '  Yosys (synthesis):        apt install yosys      /  brew install yosys',
      'Then run: iverilog -g2012 -o goga_mac_tb goga_mac.sv goga_mac_tb.sv && vvp goga_mac_tb',
    ].join('\n'),
  }
}

export type RtlSimFailureKind = 'toolchain-missing' | 'compile-error' | 'runtime-error' | null

export interface RtlSimResult {
  /** True ONLY when a real simulator compiled and executed the testbench. */
  ran: boolean
  /** True ONLY when the executed testbench reported PASS (never set without a real run). */
  passed: boolean
  output: string
  /** Non-null when the simulation could not run or did not pass. */
  blocker: string | null
  /** CP-032 P4: distinguishes WHY the simulation did not run — toolchain absent vs compile/runtime
   *  failure. 'toolchain-missing' when no simulator is installed; 'compile-error' when iverilog
   *  failed; 'runtime-error' when vvp failed or the testbench reported FAIL; null when ran+passed. */
  failureKind: RtlSimFailureKind
}

/**
 * Prepare and run the RTL testbench DETERMINISTICALLY using an available isolated toolchain
 * (Icarus Verilog). iverilog/vvp are deterministic given fixed sources, so repeated runs match.
 *
 * CP-025 P2: this NEVER claims RTL verification without a real simulator pass. When no simulator is
 * present it returns { ran:false, passed:false } with the blocker; it does not fabricate a result.
 */
export function runRtlSimulation(rtlDir: string = __dirname): RtlSimResult {
  const tc = probeRtlToolchain()
  if (!tc.simulatorAvailable) return { ran: false, passed: false, output: '', blocker: tc.blockerMessage, failureKind: 'toolchain-missing' }
  const env = buildRtlEnv()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goga-mac-rtl-'))
  try {
    const outBin = path.join(tmp, 'goga_mac_tb.vvp')
    try {
      execFileSync('iverilog', ['-g2012', '-o', outBin, path.join(rtlDir, 'goga_mac.sv'), path.join(rtlDir, 'goga_mac_tb.sv')], { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], env })
    } catch (err) {
      return { ran: false, passed: false, output: '', blocker: `RTL compile failed: ${err instanceof Error ? err.message : String(err)}`, failureKind: 'compile-error' }
    }
    let sim: string
    try {
      sim = execFileSync('vvp', [outBin], { encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'], env })
    } catch (err) {
      return { ran: false, passed: false, output: '', blocker: `RTL simulation runtime error: ${err instanceof Error ? err.message : String(err)}`, failureKind: 'runtime-error' }
    }
    const passed = /\bPASS\b/.test(sim) && !/\b(FAIL|MISMATCH|ERROR)\b/i.test(sim)
    return { ran: true, passed, output: sim.trim(), blocker: passed ? null : 'RTL testbench did not report PASS (mismatch or error)', failureKind: passed ? null : 'runtime-error' }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}
