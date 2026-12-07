import { buildEvidenceReport, type Confidence, type EvidenceReport, type Finding, type LabInput, type Severity } from './evidence'
import { runInLab } from './lab'
import { logAnalysisModule } from './logAnalysis'
import { codeReviewModule } from './codeReview'

/**
 * W-05: a combined incident report across the lab's detectors (log analysis + secure-code review),
 * with per-finding confidence levels and DEFENSIVE remediation recommendations.
 *
 * It composes the trusted modules (nothing new executes), merges their findings into one
 * reproducible evidence report, and attaches, per distinct rule that fired, a plain-English
 * defensive remediation. The recommendations are defensive guidance only — how to harden against
 * what was found — never offensive instruction. Offline and synthetic, like the rest of the lab.
 */

/** Defensive remediation for each detector rule. Defensive guidance only. */
export const REMEDIATIONS: Record<string, string> = {
  'auth:brute-force': 'Enforce account lockout / rate limiting and require MFA; alert on repeated failures per source.',
  'auth:likely-compromise': 'Treat the account as compromised: force a credential reset, revoke sessions, require MFA, and review the source.',
  'auth:privilege-escalation': 'Restrict sudo/role grants, require approval + MFA for privilege changes, and audit the account’s recent activity.',
  'recon:port-scan': 'Rate-limit or block the source at the firewall, expose only required ports, and watch for follow-on activity.',
  'code:sql-injection': 'Use parameterised queries / prepared statements; never concatenate untrusted input into SQL.',
  'code:eval': 'Remove eval / new Function; use a safe parser or an explicit dispatch table.',
  'code:command-injection': 'Pass arguments as an argv array to execFile/spawn; never build a shell string from input.',
  'code:hardcoded-secret': 'Move the secret to a secret store or environment variable and rotate the exposed credential.',
  'code:weak-hash': 'Use SHA-256 or better for integrity and a password KDF (bcrypt/scrypt/argon2) for passwords.',
  'code:insecure-random': 'Use crypto.randomBytes / randomUUID for security values, never Math.random.',
  'code:tls-verification-disabled': 'Never disable TLS verification; fix the certificate chain or pin the trusted CA.',
  'code:path-traversal': 'Normalise and validate paths against an allowed base directory and reject “..”.',
}

/** The defensive remediation for a rule, or a safe generic default. */
export function remediationFor(rule: string): string {
  return REMEDIATIONS[rule] ?? 'Review the finding and apply the relevant defensive control; restrict exposure and add monitoring.'
}

export interface Recommendation {
  rule: string
  severity: Severity
  /** The highest confidence seen for this rule among the findings. */
  confidence: Confidence
  count: number
  remediation: string
}

export interface CombinedIncidentReport {
  report: EvidenceReport
  /** One defensive recommendation per distinct rule that fired, most-severe first. */
  recommendations: Recommendation[]
  /** How many findings at each confidence level. */
  byConfidence: Record<Confidence, number>
}

const SEV_RANK: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 }
const CONF_RANK: Record<Confidence, number> = { high: 0, medium: 1, low: 2 }

/**
 * Build a combined incident report from (optional) log fixtures and (optional) code fixtures. At
 * least one set must be non-empty. Runs each trusted module over its own inputs, merges the findings,
 * and attaches defensive recommendations grouped per rule with confidence levels.
 */
export function combinedIncidentReport(
  logInputs: LabInput[] = [],
  codeInputs: LabInput[] = [],
  opts: { id?: string; at?: string } = {},
): CombinedIncidentReport {
  if (logInputs.length === 0 && codeInputs.length === 0) throw new Error('a combined incident report needs at least one log or code fixture')
  const findings: Finding[] = []
  if (logInputs.length) findings.push(...runInLab(logAnalysisModule, logInputs).findings)
  if (codeInputs.length) findings.push(...runInLab(codeReviewModule, codeInputs).findings)
  const report = buildEvidenceReport('combined-incident', [...logInputs, ...codeInputs], findings, opts)

  const byConfidence: Record<Confidence, number> = { high: 0, medium: 0, low: 0 }
  const byRule = new Map<string, { severity: Severity; confidence: Confidence; count: number }>()
  for (const f of report.findings) {
    byConfidence[f.confidence]++
    const g = byRule.get(f.rule)
    if (!g) byRule.set(f.rule, { severity: f.severity, confidence: f.confidence, count: 1 })
    else {
      g.count++
      if (SEV_RANK[f.severity] < SEV_RANK[g.severity]) g.severity = f.severity
      if (CONF_RANK[f.confidence] < CONF_RANK[g.confidence]) g.confidence = f.confidence
    }
  }
  const recommendations: Recommendation[] = [...byRule.entries()]
    .map(([rule, g]) => ({ rule, severity: g.severity, confidence: g.confidence, count: g.count, remediation: remediationFor(rule) }))
    .sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity] || a.rule.localeCompare(b.rule))

  return { report, recommendations, byConfidence }
}
