import { execFileSync } from 'child_process'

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

function probe(name: string, args: string[]): ToolProbe {
  try {
    const out = execFileSync(name, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] })
    const version = out.trim().split('\n')[0] ?? ''
    return { name, version: version || '(present, no version output)', command: `${name} ${args.join(' ')}` }
  } catch {
    return { name, version: null, command: `${name} ${args.join(' ')}` }
  }
}

export function probeRtlToolchain(): RtlToolchainReport {
  const probes: ToolProbe[] = [
    probe('iverilog',  ['--version']),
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
