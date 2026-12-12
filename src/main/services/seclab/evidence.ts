import crypto from 'crypto'

/**
 * W-05: the reproducible-evidence core of the safe engineering laboratory.
 *
 * Every analysis in the lab — log analysis, incident detection, secure-code review, vulnerability
 * classification, and the circuit / FPGA simulation planned later — produces the SAME shape of
 * output: a set of `Finding`s and a reproducible `EvidenceReport`. The report pins an exact
 * fingerprint over its inputs and its findings (by deterministic content, not ids or timestamps),
 * so an independent party can re-run the analysis and prove it lands on the same result, and so any
 * later tampering with a stored report is detected.
 *
 * It is pure and OFFLINE: functions over the synthetic fixtures handed in. Nothing here touches the
 * network, the filesystem, a shell, or any external system, and no analysis acts on a real target.
 */

export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info'
export const SEVERITIES: Severity[] = ['critical', 'high', 'medium', 'low', 'info']
const SEVERITY_RANK: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 }
export type Confidence = 'high' | 'medium' | 'low'

/** One thing an analyzer found: which rule fired, where, how bad, and the exact evidence for it. */
export interface Finding {
  /** Deterministic id derived from the finding's content (so a re-run yields the same id). */
  id: string
  /** The detector/rule that produced it, e.g. 'auth:brute-force' or 'code:sql-injection'. */
  rule: string
  /** A coarse grouping, e.g. 'auth', 'injection', 'crypto', 'secret', 'recon'. */
  category: string
  severity: Severity
  /** The CWE id when one applies (e.g. 'CWE-89'), else null. */
  cwe: string | null
  confidence: Confidence
  /** A plain description of what was found. */
  message: string
  /** Where it was found: 'file.ts:12' or 'log:line 7'. */
  location: string
  /** The exact input lines/snippets that triggered it — the evidence, verbatim. */
  evidence: string[]
}

export interface EvidenceReport {
  id: string
  at: string
  /** What kind of analysis produced it: 'log-analysis', 'code-review', … (open for circuit/FPGA). */
  kind: string
  /** Exact fingerprint of the synthetic inputs the analysis ran on. */
  inputsFingerprint: string
  findings: Finding[]
  summary: { total: number; bySeverity: Record<Severity, number>; byCwe: { cwe: string; count: number }[] }
  /** Exact fingerprint binding kind + inputs + findings; reproduce/tamper-checks compare against it. */
  reportFingerprint: string
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex')

/** The exact, canonical encoding of a value: keys sorted recursively, numbers by IEEE-754 bits. */
function exact(n: number): string {
  const b = Buffer.alloc(8)
  b.writeDoubleBE(typeof n === 'number' ? n : Number.NaN, 0)
  return `f${b.toString('hex')}`
}
function canonical(value: unknown): string {
  if (typeof value === 'number') return exact(value)
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (typeof value === 'object') {
    const o = value as Record<string, unknown>
    return `{${Object.keys(o).sort().map(k => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`
  }
  return JSON.stringify(String(value))
}
/** sha256 over the exact, canonical encoding (no rounding) — the lab's one hashing primitive. */
export function exactHash(value: unknown): string { return sha256(canonical(value)) }

export interface LabInput { name: string; content: string }

/** A finding's deterministic content (everything but its derived id) — what the fingerprint binds. */
function findingContent(f: Omit<Finding, 'id'>) {
  return { rule: f.rule, category: f.category, severity: f.severity, cwe: f.cwe, confidence: f.confidence, message: f.message, location: f.location, evidence: f.evidence }
}

/** The deterministic id a finding MUST carry, derived from its content. */
export function expectedFindingId(f: Omit<Finding, 'id'>): string {
  return `f-${exactHash(findingContent(f)).slice(0, 12)}`
}

/** Build a finding, assigning a deterministic id from its content. */
export function makeFinding(f: Omit<Finding, 'id'>): Finding {
  return { ...f, id: expectedFindingId(f) }
}

/** True when a finding's id matches the id its own content should produce (not tampered). */
export function findingIdIntact(f: Finding): boolean {
  return f.id === expectedFindingId(findingContent(f))
}

/** Sort findings deterministically: severity (worst first), then location, rule, message. */
export function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) =>
    SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]
    || a.location.localeCompare(b.location)
    || a.rule.localeCompare(b.rule)
    || a.message.localeCompare(b.message))
}

let seq = 0
function newId(given?: string): string {
  if (given && given.trim()) return given.trim()
  try { return `ev-${crypto.randomUUID()}` } catch { return `ev-${Date.now()}-${++seq}` }
}

/** Validate the synthetic inputs: a non-empty list, each a named string. Throws otherwise. */
export function validateLabInputs(inputs: LabInput[]): void {
  if (!Array.isArray(inputs) || inputs.length === 0) throw new Error('the lab needs at least one input fixture')
  for (let i = 0; i < inputs.length; i++) {
    const inp = inputs[i]
    if (!inp || typeof inp !== 'object') throw new Error(`input ${i} is not an object`)
    if (typeof inp.name !== 'string' || !inp.name.trim()) throw new Error(`input ${i} needs a non-empty name`)
    if (typeof inp.content !== 'string') throw new Error(`input "${inp.name}" content must be a string`)
    if (!inp.content.trim()) throw new Error(`input "${inp.name}" content must not be empty`)
  }
}

/** The exact fingerprint of the inputs: names and contents, order-independent (sorted by name). */
export function fingerprintInputs(inputs: LabInput[]): string {
  const sorted = [...inputs].sort((a, b) => a.name.localeCompare(b.name)).map(i => ({ name: i.name, content: i.content }))
  return exactHash({ inputs: sorted })
}

/**
 * Recompute the fingerprint that binds a report's kind, inputs, EVERY finding (its deterministic id
 * included) and the aggregate SUMMARY. Timestamp and report id are excluded, so a re-run at a
 * different time matches. Because the id and the summary are bound, tampering with a finding's id or
 * with the aggregate counts — not just its content — is detected.
 */
export function computeReportFingerprint(report: EvidenceReport): string {
  return exactHash({
    kind: report.kind,
    inputsFingerprint: report.inputsFingerprint,
    findings: report.findings.map(f => ({ id: f.id, ...findingContent(f) })),
    summary: report.summary,
  })
}

/** Assemble a reproducible evidence report from a kind, its inputs and its findings. */
export function buildEvidenceReport(kind: string, inputs: LabInput[], findings: Finding[], opts: { id?: string; at?: string } = {}): EvidenceReport {
  if (typeof kind !== 'string' || !kind.trim()) throw new Error('evidence report kind must be a non-empty string')
  validateLabInputs(inputs)
  if (opts.at !== undefined && Number.isNaN(Date.parse(opts.at))) throw new Error(`invalid evidence timestamp "${opts.at}"`)
  const sorted = sortFindings(findings)
  const bySeverity = Object.fromEntries(SEVERITIES.map(s => [s, 0])) as Record<Severity, number>
  const cwe = new Map<string, number>()
  for (const f of sorted) {
    bySeverity[f.severity]++
    if (f.cwe) cwe.set(f.cwe, (cwe.get(f.cwe) ?? 0) + 1)
  }
  const report: EvidenceReport = {
    id: newId(opts.id),
    at: (opts.at !== undefined ? new Date(opts.at) : new Date()).toISOString(),
    kind,
    inputsFingerprint: fingerprintInputs(inputs),
    findings: sorted,
    summary: {
      total: sorted.length,
      bySeverity,
      byCwe: [...cwe.entries()].map(([c, count]) => ({ cwe: c, count })).sort((a, b) => b.count - a.count || a.cwe.localeCompare(b.cwe)),
    },
    reportFingerprint: '',
  }
  report.reportFingerprint = computeReportFingerprint(report)
  return report
}
