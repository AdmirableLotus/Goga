import {
  buildEvidenceReport, computeReportFingerprint, fingerprintInputs, validateLabInputs,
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
 *   2. OFFLINE — no network, no filesystem, no shell; nothing leaves the process.
 *   3. NO EXTERNAL TARGETS — it never scans, probes or acts on any real system. It analyses given
 *      text; it does not go and fetch it.
 *   4. REPRODUCIBLE — every report carries a fingerprint; `reproduceInLab` re-runs the analyzer and
 *      detects both non-reproduction and tampering with a stored report.
 *
 * These are enforced by construction: a `LabModule` is just a pure `(inputs) => findings` function,
 * and this module imports nothing that could reach outside the process (a test asserts it).
 */

export const LAB_CONSTRAINTS = [
  'synthetic inputs only — a pure function of the fixtures handed in',
  'offline — no network, filesystem or shell',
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

/** Run a lab module over synthetic inputs and capture a reproducible evidence report. */
export function runInLab(module: LabModule, inputs: LabInput[], opts: { id?: string; at?: string } = {}): EvidenceReport {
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
  if (computeReportFingerprint(report) !== report.reportFingerprint) {
    reasons.push('the report does not match its own fingerprint — it was altered after it was recorded (tampering)')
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
