import {
  buildEvidenceReport, computeReportFingerprint, fingerprintInputs, findingIdIntact, validateLabInputs,
  type EvidenceReport, type Finding, type LabInput,
} from './evidence'

/**
 * W-05: the SAFE ENGINEERING LABORATORY.
 *
 * A single, isolated place to run analyses over SYNTHETIC fixtures and get a reproducible evidence
 * report out. Defensive cybersecurity research (log analysis, incident detection, secure-code
 * review, vulnerability classification) runs here today; the circuit and FPGA simulation planned
 * later will plug in as further `LabModule`s, reusing the same reproducible-evidence core and the
 * same constraints. Those constraints are the point of the lab:
 *
 *   1. SYNTHETIC INPUTS ONLY — every analysis is a pure function of the fixtures handed to it.
 *   2. OFFLINE BY CONSTRUCTION — an analyzer is a pure `(inputs) => findings` function and only
 *      REGISTERED, trusted modules may be executed. `runInLab` refuses a module it was not handed
 *      through `registerLabModule`.
 *   3. NO EXTERNAL TARGETS — it never scans, probes or acts on any real system. It analyses given
 *      text; it does not go and fetch it.
 *   4. REPRODUCIBLE — every report carries a fingerprint; `reproduceInLab` re-runs the analyzer and
 *      detects both non-reproduction and tampering with a stored report (content, finding ids, or
 *      the aggregate summary).
 *
 * HONEST SCOPE: these are engineering guarantees, not OS-enforced containment. "Offline" here means
 * the trusted modules are pure and perform no IO — it is NOT a sandbox that would contain hostile
 * code. The repository's static-import test over `seclab/` is a GUARD that keeps the modules honest;
 * it must never be presented as OS-level isolation. Running untrusted or model-generated analyzers
 * would require the kind of real OS containment W-03 documents, which is out of scope here.
 */

export const LAB_CONSTRAINTS = [
  'synthetic inputs only — a pure function of the fixtures handed in',
  'offline by construction — pure modules, no network/filesystem/shell IO (NOT OS-enforced containment)',
  'trusted registry — only modules registered with registerLabModule may be executed',
  'no external targets — analyses given text, never scans or acts on a real system',
  'reproducible — every report is fingerprinted and independently re-runnable',
] as const

/** A pure analyzer: synthetic inputs in, findings out. Deterministic — the same inputs, same findings. */
export type Analyzer = (inputs: LabInput[]) => Finding[]

export interface LabModule {
  /** The report kind this module produces, e.g. 'log-analysis', 'code-review'. */
  kind: string
  /** A human label. */
  title: string
  analyzer: Analyzer
}

/** The registry of trusted modules. A module must register itself before `runInLab` will run it. */
const REGISTRY = new Map<string, LabModule>()
let _sealed = false

/**
 * The fixed set of built-in module kinds (CP-026 P5 D1/D2). The registry auto-seals once all
 * built-in kinds are present, so no import-order window exists: the moment the last built-in
 * registers, the registry is closed against any further additions.
 */
const BUILT_IN_KINDS: ReadonlySet<string> = new Set(['log-analysis', 'code-review'])

/**
 * Seal the registration boundary. Once sealed, NO new module may be registered — the set
 * of trusted analyzers is closed. Re-registering an already-registered module stays a harmless no-op.
 * Called automatically when all built-in kinds are registered; may also be called explicitly.
 */
export function sealLabRegistry(): void { _sealed = true }
export function isLabRegistrySealed(): boolean { return _sealed }

/**
 * Register a trusted lab module (by kind) and return the FROZEN definition. The module is frozen so
 * its kind and analyzer cannot be swapped after registration; a kind already registered cannot be
 * re-registered to a different module; and after `sealLabRegistry()` no NEW kind may be added.
 * Together these close the trusted-registration boundary against unauthorized substitution.
 * Auto-seals the registry once all built-in kinds are registered (CP-026 P5 D2).
 */
export function registerLabModule(module: LabModule): LabModule {
  if (!module || typeof module.analyzer !== 'function' || !module.kind) throw new Error('a lab module needs a kind and an analyzer function')
  const existing = REGISTRY.get(module.kind)
  if (existing) {
    if (existing !== module) throw new Error(`a different module is already registered for kind "${module.kind}"`)
    return existing
  }
  if (_sealed) throw new Error(`the lab registry is sealed — cannot register a new module "${module.kind}"`)
  const frozen = Object.freeze({ ...module })
  REGISTRY.set(module.kind, frozen)
  // Auto-seal once all built-in kinds are present — eliminates the pre-seal registration window.
  if ([...BUILT_IN_KINDS].every(k => REGISTRY.has(k))) _sealed = true
  return frozen
}

/** The trusted modules currently registered (a snapshot — mutating it cannot change the registry). */
export function trustedModules(): LabModule[] { return [...REGISTRY.values()] }

/** True when this exact module object is the one registered for its kind. */
export function isTrusted(module: LabModule): boolean { return !!module && REGISTRY.get(module.kind) === module }

/**
 * Run a REGISTERED lab module over synthetic inputs and capture a reproducible evidence report.
 * Refuses any module that is not the exact object registered for its kind — only trusted, registered
 * offline modules execute.
 */
export function runInLab(module: LabModule, inputs: LabInput[], opts: { id?: string; at?: string } = {}): EvidenceReport {
  if (!isTrusted(module)) throw new Error(`refusing to run lab module "${module?.kind ?? '?'}": it is not a registered, trusted module`)
  validateLabInputs(inputs)
  const findings = module.analyzer(inputs)
  return buildEvidenceReport(module.kind, inputs, findings, opts)
}

/**
 * Independently reproduce a report and detect tampering:
 *   1. TAMPER CHECK — recompute the fingerprint from the stored report's own kind/inputs/findings and
 *      compare to its recorded `reportFingerprint`; a mismatch means it was altered after recording.
 *   2. REPRODUCTION — re-run the module's analyzer over the given inputs and confirm the fresh report
 *      binds to the same fingerprint, and that the inputs match the ones the report was made on.
 */
export function reproduceInLab(report: EvidenceReport, module: LabModule, inputs: LabInput[]): { reproducible: boolean; reasons: string[] } {
  const reasons: string[] = []
  if (report.kind !== module.kind) reasons.push(`the report kind "${report.kind}" does not match the module "${module.kind}"`)
  // Each finding's deterministic id must match its own content; a modified id is tampering.
  for (const f of report.findings) {
    if (!findingIdIntact(f)) { reasons.push(`finding ${f.id} has a modified id that does not match its content (tampering)`); break }
  }
  if (computeReportFingerprint(report) !== report.reportFingerprint) {
    reasons.push('the report does not match its own fingerprint — a finding, its id, or the aggregate summary was altered after it was recorded (tampering)')
  }
  if (fingerprintInputs(inputs) !== report.inputsFingerprint) {
    reasons.push('the inputs differ from the ones the report was made on (inputs fingerprint mismatch)')
  }
  let fresh: EvidenceReport
  try { fresh = runInLab(module, inputs) } catch (err) {
    return { reproducible: false, reasons: [...reasons, `re-running failed: ${err instanceof Error ? err.message : String(err)}`] }
  }
  if (fresh.reportFingerprint !== report.reportFingerprint) {
    reasons.push('re-running the analysis produced a different report (fingerprint mismatch)')
  }
  return { reproducible: reasons.length === 0, reasons }
}
