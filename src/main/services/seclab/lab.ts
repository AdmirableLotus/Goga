import {
  buildEvidenceReport, computeReportFingerprint, fingerprintInputs, findingIdIntact, validateLabInputs,
  type EvidenceReport, type Finding, type LabInput,
} from './evidence'
import { logAnalysisModule } from './logAnalysis'
import { codeReviewModule } from './codeReview'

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
  'trusted registry — fixed at load from private built-ins; no open registration (CP-027 P5)',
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

/**
 * The trusted registry (CP-027 P5). It is constructed ONCE, at module load, EXCLUSIVELY from the
 * fixed, private, frozen built-in definitions — there is NO public, initially-open registration
 * boundary and no import-order window: a direct import of this module always yields a fully
 * populated, closed registry. The Map is module-private, so external code cannot mutate it, replace a
 * built-in, or add a module.
 */
const BUILT_INS: ReadonlyArray<LabModule> = [logAnalysisModule, codeReviewModule]
const REGISTRY: ReadonlyMap<string, LabModule> = new Map(BUILT_INS.map(m => [m.kind, m] as const))

/** The registry is inherently closed — it is built only from fixed built-ins (CP-027 P5). */
export function isLabRegistrySealed(): boolean { return true }
/** Back-compat no-op: the registry is already closed by construction; nothing to seal. */
export function sealLabRegistry(): void { /* registry is fixed at load — no-op */ }

/**
 * There is no open registration path. The only "registration" accepted is the IDENTITY of an
 * existing built-in (an idempotent no-op); anything else — a new kind, or a different object for an
 * existing kind (a substitution attempt) — is refused. Unauthorized registration and built-in
 * substitution are therefore impossible.
 */
export function registerLabModule(module: LabModule): LabModule {
  if (module && REGISTRY.get(module.kind) === module) return module
  throw new Error(`the lab registry is closed — it is built only from fixed built-in modules; cannot register "${module?.kind ?? '?'}"`)
}

/** The trusted modules (a snapshot — mutating it cannot change the registry). */
export function trustedModules(): LabModule[] { return [...REGISTRY.values()] }

/** True when this exact module object is the one in the fixed registry for its kind. */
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
