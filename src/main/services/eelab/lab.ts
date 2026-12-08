import crypto from 'crypto'
import { exactHash } from '../seclab/evidence'
import {
  resistorDivider, simulateRcStep, simulateRcDischarge, simulateRlcStep, resistorNetwork, seriesKirchhoff,
  type ResistorDividerInput, type ResistorDividerResult, type RcStepInput, type RcResult,
  type RcDischargeInput, type RlcStepInput, type RlcStepResult, type ResistorNetworkInput, type ResistorNetworkResult,
  type SeriesKirchhoffInput, type SeriesKirchhoffResult,
} from './circuits'
import { solveNodalDc, type Netlist, type NodalDcResult } from './nodal'
import { simulateTran, type TranNetlist, type TranOptions, type TranResult } from './transient'

/**
 * W-06: the electrical-engineering laboratory — the same trusted, offline, reproducible evidence
 * architecture as the security lab (W-05), applied to circuit simulation.
 *
 * It REUSES the W-05 evidence core directly: the `exactHash` canonical no-rounding hashing primitive
 * from `seclab/evidence`, and the same patterns — a trusted module REGISTRY (only registered
 * simulators run), reproducible fingerprinted reports, and `reproduce*` that both re-runs and detects
 * tampering. A simulation report additionally records the ANALYTICAL comparison: the error between
 * the simulation and the closed-form result, and whether it is within tolerance.
 *
 * HONEST SCOPE (as in W-05): "offline" means the simulators are pure functions doing arithmetic —
 * NOT OS-enforced containment. This is the foundation for the SPICE simulation, digital logic,
 * Verilog/SystemVerilog, FPGA development and AI-accelerator research planned later; each will plug
 * in as a further trusted `SimModule`.
 */

export interface SimulationReport<P = unknown> {
  id: string
  at: string
  kind: string
  /** Exact fingerprint of the simulation inputs. */
  inputsFingerprint: string
  /** The simulation result (e.g. the divider or RC-step output). */
  payload: P
  /** The agreement tolerance the result was judged against. */
  tolerance: number
  /** The measured error between the simulation and the closed-form analytical result. */
  error: number
  /** True when error <= tolerance: the simulation agrees with the analytical result. */
  ok: boolean
  /** Exact fingerprint binding kind + inputs + payload + tolerance + error + ok (id/time excluded). */
  reportFingerprint: string
}

/** A pure simulator: validated input in, a result payload plus the error vs the analytical form out. */
export type Simulator<I, P> = (input: I) => { payload: P; error: number }

export interface SimModule<I = unknown, P = unknown> {
  kind: string
  title: string
  /** The default agreement tolerance for this simulation's error-vs-analytical. */
  tolerance: number
  simulate: Simulator<I, P>
}

const REGISTRY = new Map<string, SimModule<any, any>>()

/** Registration is restricted to this allow-list of APPROVED simulation kinds. A module whose kind
 *  is not approved is refused, so no arbitrary simulator can join the trusted set. */
export const APPROVED_SIM_KINDS: ReadonlySet<string> = new Set([
  'resistor-divider', 'resistor-network', 'series-kirchhoff', 'rc-step', 'rc-discharge', 'rlc-step',
  'nodal-dc', 'transient',
])

/** Register a trusted simulation module. A kind cannot be re-registered to a different module. */
export function registerSimModule<I, P>(module: SimModule<I, P>): SimModule<I, P> {
  if (!module || typeof module.simulate !== 'function' || !module.kind) throw new Error('a sim module needs a kind and a simulate function')
  if (!APPROVED_SIM_KINDS.has(module.kind)) throw new Error(`refusing to register sim module "${module.kind}": it is not an approved kind`)
  const existing = REGISTRY.get(module.kind)
  if (existing) {
    if (existing !== module) throw new Error(`a different module is already registered for kind "${module.kind}"`)
    return existing as SimModule<I, P>
  }
  // Freeze the module so its kind/simulate cannot be swapped after registration (immutable).
  if (_sealed) throw new Error(`registry is sealed — cannot register "${module.kind}" after EE_MODULES was built`)
  const frozen = Object.freeze({ ...module }) as SimModule<I, P>
  REGISTRY.set(module.kind, frozen)
  return frozen
}
let _sealed = false
export function sealRegistry(): void { _sealed = true }
export function trustedSimModules(): SimModule[] { return [...REGISTRY.values()] }
export function isTrusted(module: SimModule<any, any>): boolean { return !!module && REGISTRY.get(module.kind) === module }

let seq = 0
function newId(given?: string): string {
  if (given && given.trim()) return given.trim()
  try { return `sim-${crypto.randomUUID()}` } catch { return `sim-${Date.now()}-${++seq}` }
}

/** Recompute the fingerprint binding a report's kind, inputs, payload and analytical verdict. */
export function computeSimFingerprint<P>(report: SimulationReport<P>, input: unknown): string {
  return exactHash({
    kind: report.kind,
    inputsFingerprint: report.inputsFingerprint,
    input,
    payload: report.payload,
    tolerance: report.tolerance,
    error: report.error,
    ok: report.ok,
  })
}

/**
 * Run a REGISTERED simulation module over its input and capture a reproducible report.
 *
 * CP-027 P2 D5: acceptance is judged against the MODULE's fixed tolerance only. There is no
 * caller-supplied tolerance override — a caller cannot widen the acceptance band to force `ok=true`
 * on a result the module would reject. The tolerance is a property of the trusted module, not of the
 * call site.
 */
export function runSimulation<I, P>(module: SimModule<I, P>, input: I, opts: { id?: string; at?: string } = {}): SimulationReport<P> {
  if (!isTrusted(module)) throw new Error(`refusing to run sim module "${module?.kind ?? '?'}": it is not a registered, trusted module`)
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at))) throw new Error(`invalid simulation timestamp "${opts.at}"`)
  const { payload, error } = module.simulate(input)
  const tolerance = module.tolerance
  if (!Number.isFinite(tolerance) || tolerance < 0) throw new Error(`tolerance must be a non-negative finite number (got ${tolerance})`)
  const report: SimulationReport<P> = {
    id: newId(opts.id),
    at: (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString(),
    kind: module.kind,
    inputsFingerprint: exactHash({ kind: module.kind, input }),
    payload,
    tolerance,
    error,
    ok: error <= tolerance,
    reportFingerprint: '',
  }
  report.reportFingerprint = computeSimFingerprint(report, input)
  return report
}

/**
 * Independently reproduce a simulation report and detect tampering: recompute the fingerprint from
 * the stored report (any altered payload/error/verdict is caught) and re-run the simulator over the
 * same input to confirm it lands on the same fingerprint.
 */
export function reproduceSimulation<I, P>(report: SimulationReport<P>, module: SimModule<I, P>, input: I): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []
  if (report.kind !== module.kind) reasons.push(`the report kind "${report.kind}" does not match the module "${module.kind}"`)
  if (computeSimFingerprint(report, input) !== report.reportFingerprint) {
    reasons.push('the report does not match its own fingerprint — it was altered after it was recorded (tampering)')
  }
  let fresh: SimulationReport<P>
  try { fresh = runSimulation(module, input) } catch (err) {
    return { reproducible: false, reasons: [...reasons, `re-running failed: ${err instanceof Error ? err.message : String(err)}`] }
  }
  if (fresh.reportFingerprint !== report.reportFingerprint) reasons.push('re-running the simulation produced a different report (fingerprint mismatch)')
  return { reproducible: reasons.length === 0, reasons }
}

// ── The trusted EE simulation modules ─────────────────────────────────────────────────────────
export const resistorDividerModule: SimModule<ResistorDividerInput, ResistorDividerResult> = registerSimModule({
  kind: 'resistor-divider',
  title: 'Resistor divider',
  tolerance: 1e-9,   // the computation and its closed form must agree to numerical precision
  simulate: (input: ResistorDividerInput) => { const payload = resistorDivider(input); return { payload, error: payload.error } },
})

export const rcStepModule: SimModule<RcStepInput, RcResult> = registerSimModule({
  kind: 'rc-step',
  title: 'RC step response',
  tolerance: 0.05,   // forward-Euler vs analytical, in volts — tighten by using a smaller dt
  simulate: (input: RcStepInput) => { const payload = simulateRcStep(input); return { payload, error: payload.maxError } },
})

export const rcDischargeModule: SimModule<RcDischargeInput, RcResult> = registerSimModule({
  kind: 'rc-discharge',
  title: 'RC discharge response',
  tolerance: 0.05,
  simulate: (input: RcDischargeInput) => { const payload = simulateRcDischarge(input); return { payload, error: payload.maxError } },
})

export const rlcStepModule: SimModule<RlcStepInput, RlcStepResult> = registerSimModule({
  kind: 'rlc-step',
  title: 'Series RLC step response',
  tolerance: 0.1,
  simulate: (input: RlcStepInput) => { const payload = simulateRlcStep(input); return { payload, error: payload.maxError } },
})

export const resistorNetworkModule: SimModule<ResistorNetworkInput, ResistorNetworkResult> = registerSimModule({
  kind: 'resistor-network',
  title: 'Resistor network (series/parallel)',
  tolerance: 1e-9,
  simulate: (input: ResistorNetworkInput) => { const payload = resistorNetwork(input); return { payload, error: payload.error } },
})

export const seriesKirchhoffModule: SimModule<SeriesKirchhoffInput, SeriesKirchhoffResult> = registerSimModule({
  kind: 'series-kirchhoff',
  title: "Kirchhoff's laws (series loop)",
  tolerance: 1e-9,
  simulate: (input: SeriesKirchhoffInput) => { const payload = seriesKirchhoff(input); return { payload, error: Math.max(payload.error, Math.abs(payload.kvlResidual)) } },
})

export const nodalDcModule: SimModule<Netlist, NodalDcResult> = registerSimModule({
  kind: 'nodal-dc',
  title: 'Nodal DC operating point (MNA)',
  // Error IS the solver's own normalised acceptance error (residual + KCL + KVL + power, abs+rel),
  // judged against tolerance 1 — so lab acceptance and solveNodalDc().ok agree exactly (CP-025 P1).
  tolerance: 1,
  simulate: (input: Netlist) => { const payload = solveNodalDc(input); return { payload, error: payload.acceptanceError } },
})

export interface TransientInput { netlist: TranNetlist; options: TranOptions }
export const transientModule: SimModule<TransientInput, TranResult> = registerSimModule({
  kind: 'transient',
  title: 'Transient MNA (backward Euler)',
  // The solver already enforces its residual internally; the report's error is the max solve residual.
  tolerance: 1e-6,
  simulate: (input: TransientInput) => { const payload = simulateTran(input.netlist, input.options); return { payload, error: payload.maxResidual } },
})

// Seal the registry — no new modules can be injected after this point (D5).
sealRegistry()

/** The simulation modules available in the EE lab today (immutable — use trustedSimModules() to enumerate). */
export const EE_MODULES: ReadonlyArray<SimModule<any, any>> = Object.freeze([
  resistorDividerModule, rcStepModule, rcDischargeModule, rlcStepModule, resistorNetworkModule, seriesKirchhoffModule,
  nodalDcModule, transientModule,
])
