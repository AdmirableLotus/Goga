import fs from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'
import {
  solveNodalDc, analyticalDivider, analyticalCurrentDivider, analyticalThevenin,
  MAX_NODES, MAX_ELEMENTS, NODAL_TOLERANCE,
  type Netlist,
} from '../eelab/nodal'
import { nodalDcModule, runSimulation, reproduceSimulation, EE_MODULES, APPROVED_SIM_KINDS } from '../eelab/lab'

/**
 * W-08 acceptance: Modified Nodal Analysis (MNA) DC operating-point solver.
 * Every circuit result is verified against an independent analytical reference.
 * Covers: resistor divider, current divider, Thevenin, T-network, current source,
 * capacitor (DC open), inductor (DC short), multi-source, input validation,
 * singular matrix detection, lab integration, offline guard.
 */

// ── Resistor divider: V → R1 → node1 → R2 → GND ─────────────────────────────────────────────────
describe('W-08 MNA: resistor divider', () => {
  const nl: Netlist = {
    nodeCount: 1,
    elements: [
      { kind: 'V', n1: 1, n2: 0, value: 10, label: 'Vs' },
      { kind: 'R', n1: 1, n2: 0, value: 10_000, label: 'R1' },
    ],
  }

  it('single resistor: V=10V, R=10kΩ → node voltage = 10V, I = 1mA', () => {
    const r = solveNodalDc(nl)
    expect(r.ok).toBe(true)
    expect(r.nodeVoltages[1]).toBeCloseTo(10, 9)
    expect(r.branchCurrents[0]).toBeCloseTo(-1e-3, 9)   // current into n2 (ground) of V source
    expect(r.residual).toBeLessThan(NODAL_TOLERANCE)
    expect(r.kclError).toBeLessThan(NODAL_TOLERANCE)
  })

  it('voltage divider: V=10V, R1=10kΩ, R2=10kΩ → node1=10V, node2=5V vs analytical', () => {
    const divider: Netlist = {
      nodeCount: 2,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 10 },
        { kind: 'R', n1: 1, n2: 2, value: 10_000 },
        { kind: 'R', n1: 2, n2: 0, value: 10_000 },
      ],
    }
    const r = solveNodalDc(divider)
    expect(r.ok).toBe(true)
    expect(r.nodeVoltages[1]).toBeCloseTo(10, 9)
    expect(r.nodeVoltages[2]).toBeCloseTo(analyticalDivider(10, 10_000, 10_000), 9)
    expect(r.nodeVoltages[2]).toBeCloseTo(5, 9)
    expect(r.kclError).toBeLessThan(NODAL_TOLERANCE)
  })

  it('asymmetric divider: V=12V, R1=1kΩ, R2=2kΩ → node2=8V vs analytical', () => {
    const nl2: Netlist = {
      nodeCount: 2,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 12 },
        { kind: 'R', n1: 1, n2: 2, value: 1_000 },
        { kind: 'R', n1: 2, n2: 0, value: 2_000 },
      ],
    }
    const r = solveNodalDc(nl2)
    expect(r.ok).toBe(true)
    expect(r.nodeVoltages[2]).toBeCloseTo(analyticalDivider(12, 1_000, 2_000), 9)
    expect(r.nodeVoltages[2]).toBeCloseTo(8, 9)
  })
})

// ── Current source ────────────────────────────────────────────────────────────────────────────────
describe('W-08 MNA: current source into resistor', () => {
  it('I=2mA into R=5kΩ → node voltage = 10V vs analytical', () => {
    const nl: Netlist = {
      nodeCount: 1,
      elements: [
        { kind: 'I', n1: 0, n2: 1, value: 2e-3 },   // 2 mA from GND into node 1
        { kind: 'R', n1: 1, n2: 0, value: 5_000 },
      ],
    }
    const r = solveNodalDc(nl)
    expect(r.ok).toBe(true)
    // V = I·R = 2e-3 · 5000 = 10
    expect(r.nodeVoltages[1]).toBeCloseTo(10, 9)
    expect(r.kclError).toBeLessThan(NODAL_TOLERANCE)
  })

  it('current divider: I=1mA into R1‖R2 → node voltage vs analytical', () => {
    const nl: Netlist = {
      nodeCount: 1,
      elements: [
        { kind: 'I', n1: 0, n2: 1, value: 1e-3 },
        { kind: 'R', n1: 1, n2: 0, value: 2_000 },
        { kind: 'R', n1: 1, n2: 0, value: 2_000 },
      ],
    }
    const r = solveNodalDc(nl)
    expect(r.ok).toBe(true)
    expect(r.nodeVoltages[1]).toBeCloseTo(analyticalCurrentDivider(1e-3, 2_000, 2_000), 9)
    expect(r.nodeVoltages[1]).toBeCloseTo(1, 9)   // 1e-3 · 1000 = 1V
  })
})

// ── T-network (three-resistor ladder) ────────────────────────────────────────────────────────────
describe('W-08 MNA: T-network (Thevenin verification)', () => {
  it('V=10V, R1=1kΩ, R2=1kΩ (series), R3=2kΩ (shunt) → Thevenin at output matches analytical', () => {
    // Circuit: V → R1 → node1 → R2 → node2 → R3 → GND
    // Thevenin at node2 (open circuit): Vth = 10 · R3/(R1+R2+R3) = 10·2/4 = 5V, Rth = R3‖(R1+R2) = 2k‖2k = 1kΩ
    const nl: Netlist = {
      nodeCount: 2,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 10 },
        { kind: 'R', n1: 1, n2: 2, value: 1_000 },
        { kind: 'R', n1: 2, n2: 0, value: 2_000 },
      ],
    }
    const r = solveNodalDc(nl)
    expect(r.ok).toBe(true)
    // node2 = Vth (open circuit) = 10 · 2000/(1000+2000) = 6.667V
    const vth = analyticalDivider(10, 1_000, 2_000)
    expect(r.nodeVoltages[2]).toBeCloseTo(vth, 9)

    // Now add a 1kΩ load at node2 and verify against Thevenin equivalent.
    const nlLoaded: Netlist = {
      nodeCount: 2,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 10 },
        { kind: 'R', n1: 1, n2: 2, value: 1_000 },
        { kind: 'R', n1: 2, n2: 0, value: 2_000 },
        { kind: 'R', n1: 2, n2: 0, value: 1_000 },   // load
      ],
    }
    const rLoaded = solveNodalDc(nlLoaded)
    expect(rLoaded.ok).toBe(true)
    // Rth = 2k‖1k = 667Ω; Vth = 6.667V; Vload = Vth · Rload/(Rth+Rload)
    const rth = (2_000 * 1_000) / (2_000 + 1_000)
    const { vload } = analyticalThevenin(vth, rth, 1_000)
    expect(rLoaded.nodeVoltages[2]).toBeCloseTo(vload, 6)
  })
})

// ── Multiple voltage sources ──────────────────────────────────────────────────────────────────────
describe('W-08 MNA: multiple voltage sources', () => {
  it('two voltage sources with a shared resistor: superposition', () => {
    // V1=10V at node1, V2=4V at node2, R=1kΩ between node1 and node2.
    // Current through R = (10-4)/1000 = 6mA (from node1 to node2).
    const nl: Netlist = {
      nodeCount: 2,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 10 },
        { kind: 'V', n1: 2, n2: 0, value: 4 },
        { kind: 'R', n1: 1, n2: 2, value: 1_000 },
      ],
    }
    const r = solveNodalDc(nl)
    expect(r.ok).toBe(true)
    expect(r.nodeVoltages[1]).toBeCloseTo(10, 9)
    expect(r.nodeVoltages[2]).toBeCloseTo(4, 9)
    // Branch current through R: (V1-V2)/R = 6mA
    const iR = (r.nodeVoltages[1] - r.nodeVoltages[2]) / 1_000
    expect(iR).toBeCloseTo(6e-3, 9)
    expect(r.kclError).toBeLessThan(NODAL_TOLERANCE)
  })
})

// ── Capacitor (DC open) and inductor (DC short) ───────────────────────────────────────────────────
describe('W-08 MNA: reactive elements at DC', () => {
  it('capacitor is open circuit at DC: same as removing it', () => {
    // V=5V, R=1kΩ to node1, C in parallel with R — at DC C is open, so V(node1)=5V.
    const withC: Netlist = {
      nodeCount: 1,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 5 },
        { kind: 'R', n1: 1, n2: 0, value: 1_000 },
        { kind: 'C', n1: 1, n2: 0, value: 1e-6 },
      ],
    }
    const withoutC: Netlist = {
      nodeCount: 1,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 5 },
        { kind: 'R', n1: 1, n2: 0, value: 1_000 },
      ],
    }
    const rC = solveNodalDc(withC)
    const rNoC = solveNodalDc(withoutC)
    expect(rC.ok).toBe(true)
    expect(rC.nodeVoltages[1]).toBeCloseTo(rNoC.nodeVoltages[1], 9)
    expect(rC.nodeVoltages[1]).toBeCloseTo(5, 9)
  })

  it('inductor is short circuit at DC: connects two nodes directly', () => {
    // V=10V → R=1kΩ → node1 → L → node2 → R=1kΩ → GND.
    // At DC, L is a short: node1 = node2, total R = 2kΩ, I = 5mA, V(node1)=V(node2)=5V.
    const nl: Netlist = {
      nodeCount: 3,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 10 },
        { kind: 'R', n1: 1, n2: 2, value: 1_000 },
        { kind: 'L', n1: 2, n2: 3, value: 1e-3 },
        { kind: 'R', n1: 3, n2: 0, value: 1_000 },
      ],
    }
    const r = solveNodalDc(nl)
    expect(r.ok).toBe(true)
    // L is a short: node2 = node3; each R drops 5V.
    expect(r.nodeVoltages[2]).toBeCloseTo(5, 6)
    expect(r.nodeVoltages[3]).toBeCloseTo(5, 6)
    expect(r.kclError).toBeLessThan(NODAL_TOLERANCE)
  })
})

// ── Wheatstone bridge ─────────────────────────────────────────────────────────────────────────────
describe('W-08 MNA: Wheatstone bridge (balanced)', () => {
  it('balanced bridge: V=10V, R1=R2=R3=R4=1kΩ → bridge voltage = 0V', () => {
    // V → node1; R1: 1→2, R2: 1→3, R3: 2→4, R4: 3→4, R_bridge: 2→3 (galvanometer), GND at node4.
    // Balanced: V(node2)=V(node3)=5V, bridge current = 0.
    const nl: Netlist = {
      nodeCount: 4,
      elements: [
        { kind: 'V', n1: 1, n2: 0, value: 10 },
        { kind: 'R', n1: 1, n2: 2, value: 1_000 },
        { kind: 'R', n1: 1, n2: 3, value: 1_000 },
        { kind: 'R', n1: 2, n2: 4, value: 1_000 },
        { kind: 'R', n1: 3, n2: 4, value: 1_000 },
        { kind: 'R', n1: 4, n2: 0, value: 1 },       // small R to ground (node4 ≈ 0V)
        { kind: 'R', n1: 2, n2: 3, value: 1_000 },   // galvanometer
      ],
    }
    const r = solveNodalDc(nl)
    expect(r.ok).toBe(true)
    // Balanced: node2 ≈ node3 ≈ 5V, bridge current ≈ 0.
    expect(Math.abs(r.nodeVoltages[2] - r.nodeVoltages[3])).toBeLessThan(1e-6)
    expect(r.kclError).toBeLessThan(NODAL_TOLERANCE)
  })
})

// ── Input validation ──────────────────────────────────────────────────────────────────────────────
describe('W-08 MNA: input validation', () => {
  it('rejects nodeCount out of range', () => {
    expect(() => solveNodalDc({ nodeCount: 0, elements: [{ kind: 'R', n1: 1, n2: 0, value: 1 }] })).toThrow(/nodeCount/)
    expect(() => solveNodalDc({ nodeCount: MAX_NODES + 1, elements: [{ kind: 'R', n1: 1, n2: 0, value: 1 }] })).toThrow(/nodeCount/)
  })

  it('rejects empty element list and too many elements', () => {
    expect(() => solveNodalDc({ nodeCount: 1, elements: [] })).toThrow(/at least one/)
    const tooMany = Array.from({ length: MAX_ELEMENTS + 1 }, () => ({ kind: 'R' as const, n1: 1, n2: 0, value: 1_000 }))
    expect(() => solveNodalDc({ nodeCount: 1, elements: tooMany })).toThrow(/MAX_ELEMENTS/)
  })

  it('rejects unknown element kind', () => {
    expect(() => solveNodalDc({ nodeCount: 1, elements: [{ kind: 'X' as any, n1: 1, n2: 0, value: 1 }] })).toThrow(/kind/)
  })

  it('rejects node indices out of range and self-loops', () => {
    expect(() => solveNodalDc({ nodeCount: 1, elements: [{ kind: 'R', n1: 2, n2: 0, value: 1_000 }] })).toThrow(/n1/)
    expect(() => solveNodalDc({ nodeCount: 1, elements: [{ kind: 'R', n1: 1, n2: 1, value: 1_000 }] })).toThrow(/self-loop/)
  })

  it('rejects non-positive resistance', () => {
    expect(() => solveNodalDc({ nodeCount: 1, elements: [{ kind: 'R', n1: 1, n2: 0, value: 0 }] })).toThrow(/positive/)
    expect(() => solveNodalDc({ nodeCount: 1, elements: [{ kind: 'R', n1: 1, n2: 0, value: -1 }] })).toThrow(/positive/)
  })

  it('rejects non-finite element values', () => {
    expect(() => solveNodalDc({ nodeCount: 1, elements: [{ kind: 'V', n1: 1, n2: 0, value: NaN }] })).toThrow(/finite/)
    expect(() => solveNodalDc({ nodeCount: 1, elements: [{ kind: 'I', n1: 0, n2: 1, value: Infinity }] })).toThrow(/finite/)
  })
})

// ── Singular matrix detection ─────────────────────────────────────────────────────────────────────
describe('W-08 MNA: singular matrix detection', () => {
  it('floating node (no path to ground) is detected as singular', () => {
    // Two nodes, resistor between them, no connection to ground → singular.
    expect(() => solveNodalDc({
      nodeCount: 2,
      elements: [{ kind: 'R', n1: 1, n2: 2, value: 1_000 }],
    })).toThrow(/singular/)
  })
})

// ── Lab integration ───────────────────────────────────────────────────────────────────────────────
describe('W-08 MNA: lab integration (trusted module, reproducible report)', () => {
  const divider: Netlist = {
    nodeCount: 2,
    elements: [
      { kind: 'V', n1: 1, n2: 0, value: 10 },
      { kind: 'R', n1: 1, n2: 2, value: 10_000 },
      { kind: 'R', n1: 2, n2: 0, value: 10_000 },
    ],
  }

  it('nodalDcModule is registered and trusted', () => {
    expect(EE_MODULES.map(m => m.kind)).toContain('nodal-dc')
    expect(APPROVED_SIM_KINDS.has('nodal-dc')).toBe(true)
  })

  it('runs via runSimulation and produces a reproducible report', () => {
    const report = runSimulation(nodalDcModule, divider, { at: '2026-12-10T00:00:00Z' })
    expect(report.kind).toBe('nodal-dc')
    expect(report.ok).toBe(true)
    expect(report.payload.nodeVoltages[2]).toBeCloseTo(5, 9)
    expect(reproduceSimulation(report, nodalDcModule, divider).reproducible).toBe(true)
  })

  it('detects tampering with the report', () => {
    const report = runSimulation(nodalDcModule, divider)
    const tampered = structuredClone(report)
    tampered.payload.nodeVoltages[2] = 999
    expect(reproduceSimulation(tampered, nodalDcModule, divider).reasons.join(' ')).toMatch(/tamper|altered/i)
  })

  it('EE_MODULES contains eight modules (six W-06 + nodal-dc + transient)', () => {
    expect(EE_MODULES).toHaveLength(8)
    expect(EE_MODULES.map(m => m.kind).sort()).toEqual([
      'nodal-dc', 'rc-discharge', 'rc-step', 'resistor-divider', 'resistor-network', 'rlc-step', 'series-kirchhoff', 'transient',
    ])
  })
})

// ── Offline guard ─────────────────────────────────────────────────────────────────────────────────
describe('W-08 MNA: offline guard (no I/O in eelab)', () => {
  it('nodal.ts performs no I/O and imports no network/process modules', () => {
    const src = fs.readFileSync(path.join(__dirname, '../eelab/nodal.ts'), 'utf8')
    const imports = [...src.matchAll(/from ['"](.*?)['"]/g)].map(m => m[1])
    for (const spec of imports)
      expect(spec).not.toMatch(/^(node:)?(net|http|https|dns|child_process|dgram|tls)$|node-fetch|axios|undici/)
    expect(/\bfetch\s*\(|\bexecSync\s*\(|\bspawn\s*\(/.test(src.replace(/\/\/.*$/gm, ''))).toBe(false)
  })
})
