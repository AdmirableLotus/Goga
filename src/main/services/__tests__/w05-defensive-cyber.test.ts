import fs from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'
import {
  buildEvidenceReport, computeReportFingerprint, fingerprintInputs, findingIdIntact, makeFinding, sortFindings,
  validateLabInputs, type Finding, type LabInput,
} from '../seclab/evidence'
import { runInLab, reproduceInLab, registerLabModule, isTrusted, LAB_CONSTRAINTS, type LabModule } from '../seclab/lab'
import { parseSyntheticLog, detectIncidents, classifyAuthEvent, privilegeMechanism, logAnalysisModule } from '../seclab/logAnalysis'
import { reviewCode, codeReviewModule } from '../seclab/codeReview'
import { combinedIncidentReport, remediationFor } from '../seclab/incidentReport'

/**
 * W-05 acceptance: the safe engineering laboratory. Pure, offline, synthetic-fixture only; no scan
 * or action against any external system. These tests pin: deterministic detection, reproducible and
 * tamper-evident evidence reports, and that the lab imports nothing that could reach outside.
 */

// ── Synthetic fixtures ────────────────────────────────────────────────────────────────────────
const BRUTE_FORCE_LOG = [
  '2026-12-01T00:00:01Z ip=10.0.0.5 user=alice action=login outcome=failure',
  '2026-12-01T00:00:02Z ip=10.0.0.5 user=alice action=login outcome=failure',
  '2026-12-01T00:00:03Z ip=10.0.0.5 user=alice action=login outcome=failure',
  '2026-12-01T00:00:04Z ip=10.0.0.5 user=alice action=login outcome=failure',
  '2026-12-01T00:00:05Z ip=10.0.0.5 user=alice action=login outcome=failure',
  '2026-12-01T00:00:06Z ip=10.0.0.5 user=alice action=login outcome=success',
  '2026-12-01T00:00:07Z ip=10.0.0.5 user=alice action=sudo outcome=success',
].join('\n')

const PORT_SCAN_LOG = Array.from({ length: 12 }, (_, i) =>
  `2026-12-01T01:00:${String(i).padStart(2, '0')}Z ip=203.0.113.9 action=connect port=${1000 + i}`).join('\n')

const INSECURE_CODE = [
  "const q = 'SELECT * FROM users WHERE id = ' + userId",      // line 1
  'eval(userInput)',                                           // line 2
  "const password = 'hunter2-prod-secret'",                   // line 3
  "const h = createHash('md5').update(x).digest('hex')",      // line 4
  '// const password = "ignored in a comment"',               // line 5 (comment, skipped)
  "const apiKey = process.env.API_KEY || 'x'",                // line 6 (env, skipped by guard)
].join('\n')

// ── Evidence core ───────────────────────────────────────────────────────────────────────────
describe('W-05 evidence core', () => {
  const findings: Finding[] = [
    makeFinding({ rule: 'r:a', category: 'c', severity: 'low', cwe: null, confidence: 'low', message: 'a', location: 'f:2', evidence: ['x'] }),
    makeFinding({ rule: 'r:b', category: 'c', severity: 'critical', cwe: 'CWE-1', confidence: 'high', message: 'b', location: 'f:1', evidence: ['y'] }),
  ]

  it('sorts worst-severity-first and summarises by severity and CWE', () => {
    const r = buildEvidenceReport('test', [{ name: 'f', content: 'x' }], findings)
    expect(r.findings[0].severity).toBe('critical')
    expect(r.summary.total).toBe(2)
    expect(r.summary.bySeverity.critical).toBe(1)
    expect(r.summary.bySeverity.low).toBe(1)
    expect(r.summary.byCwe).toEqual([{ cwe: 'CWE-1', count: 1 }])
  })

  it('gives each finding a deterministic content id and a stable report fingerprint', () => {
    const inputs = [{ name: 'f', content: 'x' }]
    const r1 = buildEvidenceReport('test', inputs, findings, { at: '2026-01-01T00:00:00Z' })
    const r2 = buildEvidenceReport('test', inputs, findings, { at: '2027-06-06T00:00:00Z' })
    expect(r1.reportFingerprint).toBe(r2.reportFingerprint)   // independent of id/time
    expect(computeReportFingerprint(r1)).toBe(r1.reportFingerprint)
    expect(makeFinding({ rule: 'r:a', category: 'c', severity: 'low', cwe: null, confidence: 'low', message: 'a', location: 'f:2', evidence: ['x'] }).id)
      .toBe(findings[0].id)   // same content → same id
  })

  it('fingerprints inputs order-independently and validates them', () => {
    const a: LabInput[] = [{ name: 'x', content: '1' }, { name: 'y', content: '2' }]
    const b: LabInput[] = [{ name: 'y', content: '2' }, { name: 'x', content: '1' }]
    expect(fingerprintInputs(a)).toBe(fingerprintInputs(b))
    expect(() => validateLabInputs([])).toThrow(/at least one/)
    expect(() => validateLabInputs([{ name: '', content: 'x' }])).toThrow(/non-empty name/)
    expect(sortFindings(findings)[0].severity).toBe('critical')
  })
})

// ── Log analysis & incident detection ───────────────────────────────────────────────────────
describe('W-05 log analysis', () => {
  it('parses the synthetic log format', () => {
    const e = parseSyntheticLog(BRUTE_FORCE_LOG)
    expect(e).toHaveLength(7)
    expect(e[0]).toMatchObject({ ip: '10.0.0.5', user: 'alice', action: 'login', outcome: 'failure' })
    expect(e[6].action).toBe('sudo')
  })

  it('detects a brute-force burst, a likely compromise and a privilege escalation', () => {
    const f = detectIncidents(parseSyntheticLog(BRUTE_FORCE_LOG))
    const rules = f.map(x => x.rule)
    expect(rules).toContain('auth:brute-force')
    expect(rules).toContain('auth:likely-compromise')
    expect(rules).toContain('auth:privilege-escalation')
    const brute = f.find(x => x.rule === 'auth:brute-force')!
    expect(brute.cwe).toBe('CWE-307')
    expect(brute.severity).toBe('high')
    expect(brute.evidence.length).toBeGreaterThanOrEqual(5)
    expect(f.find(x => x.rule === 'auth:likely-compromise')!.severity).toBe('critical')
  })

  it('detects a port scan', () => {
    const f = detectIncidents(parseSyntheticLog(PORT_SCAN_LOG))
    const scan = f.find(x => x.rule === 'recon:port-scan')!
    expect(scan).toBeTruthy()
    expect(scan.cwe).toBe('CWE-1327')
  })

  it('finds nothing in a clean log, and is deterministic', () => {
    const clean = '2026-12-01T00:00:01Z ip=10.0.0.9 user=bob action=login outcome=success'
    expect(detectIncidents(parseSyntheticLog(clean))).toEqual([])
    const a = detectIncidents(parseSyntheticLog(BRUTE_FORCE_LOG))
    const b = detectIncidents(parseSyntheticLog(BRUTE_FORCE_LOG))
    expect(a.map(x => x.id)).toEqual(b.map(x => x.id))
  })
})

// ── Secure-code review & vulnerability classification ─────────────────────────────────────────
describe('W-05 secure-code review', () => {
  it('flags SQL injection, eval, a hardcoded secret and weak crypto with CWEs', () => {
    const f = reviewCode([{ name: 'app.ts', content: INSECURE_CODE }])
    const byRule = Object.fromEntries(f.map(x => [x.rule, x]))
    expect(byRule['code:sql-injection'].cwe).toBe('CWE-89')
    expect(byRule['code:sql-injection'].location).toBe('app.ts:1')
    expect(byRule['code:eval'].cwe).toBe('CWE-95')
    expect(byRule['code:hardcoded-secret'].cwe).toBe('CWE-798')
    expect(byRule['code:weak-hash'].cwe).toBe('CWE-327')
  })

  it('skips commented lines and env-sourced values (no false positives)', () => {
    const f = reviewCode([{ name: 'app.ts', content: INSECURE_CODE }])
    // The commented password (line 5) and the env-sourced apiKey (line 6) must NOT be flagged.
    expect(f.every(x => x.location !== 'app.ts:5')).toBe(true)
    expect(f.every(x => x.location !== 'app.ts:6')).toBe(true)
  })

  it('flags TLS verification disabled', () => {
    const f = reviewCode([{ name: 'net.ts', content: 'const agent = new https.Agent({ rejectUnauthorized: false })' }])
    expect(f.find(x => x.rule === 'code:tls-verification-disabled')!.cwe).toBe('CWE-295')
  })

  it('finds nothing in clean code', () => {
    expect(reviewCode([{ name: 'ok.ts', content: 'export const add = (a: number, b: number) => a + b\n' }])).toEqual([])
  })
})

// ── The lab: reproducible, tamper-evident, offline ────────────────────────────────────────────
describe('W-05 the safe engineering laboratory', () => {
  const logInputs: LabInput[] = [{ name: 'auth.log', content: BRUTE_FORCE_LOG }]

  it('runs a module to a reproducible evidence report', () => {
    const report = runInLab(logAnalysisModule, logInputs, { at: '2026-12-02T00:00:00Z' })
    expect(report.kind).toBe('log-analysis')
    expect(report.findings.length).toBeGreaterThan(0)
    const rep = reproduceInLab(report, logAnalysisModule, logInputs)
    expect(rep.reproducible).toBe(true)
    expect(rep.reasons).toEqual([])
  })

  it('detects tampering with a stored report', () => {
    const report = runInLab(codeReviewModule, [{ name: 'app.ts', content: INSECURE_CODE }])
    const tampered = structuredClone(report)
    tampered.findings[0].severity = tampered.findings[0].severity === 'low' ? 'critical' : 'low'
    expect(computeReportFingerprint(tampered)).not.toBe(tampered.reportFingerprint)
    expect(reproduceInLab(tampered, codeReviewModule, [{ name: 'app.ts', content: INSECURE_CODE }]).reasons.join(' ')).toMatch(/tamper|altered/i)
  })

  it('detects when the inputs differ from the ones the report was made on', () => {
    const report = runInLab(logAnalysisModule, logInputs)
    const rep = reproduceInLab(report, logAnalysisModule, [{ name: 'auth.log', content: 'different content' }])
    expect(rep.reproducible).toBe(false)
    expect(rep.reasons.join(' ')).toMatch(/inputs|fingerprint/i)
  })

  it('states its constraints and refuses empty input', () => {
    expect(LAB_CONSTRAINTS.join(' ')).toMatch(/offline/)
    expect(() => runInLab(logAnalysisModule, [])).toThrow(/at least one/)
  })

  it('runs ONLY registered, trusted modules and refuses an unregistered one', () => {
    expect(isTrusted(logAnalysisModule)).toBe(true)
    expect(isTrusted(codeReviewModule)).toBe(true)
    const rogue: LabModule = { kind: 'rogue', title: 'not registered', analyzer: () => [] }
    expect(isTrusted(rogue)).toBe(false)
    expect(() => runInLab(rogue, [{ name: 'x', content: 'y' }])).toThrow(/not a registered, trusted module/)
    // A different module cannot hijack an existing kind.
    expect(() => registerLabModule({ kind: 'log-analysis', title: 'impostor', analyzer: () => [] })).toThrow(/already registered/)
  })

  it('states honestly that it is offline-by-construction, NOT OS-enforced containment', () => {
    expect(LAB_CONSTRAINTS.join(' ')).toMatch(/NOT OS-enforced containment/)
  })

  it('imports nothing that could reach outside the process (a guard, not containment)', () => {
    const dir = path.join(__dirname, '../seclab')
    for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.ts'))) {
      const src = fs.readFileSync(path.join(dir, file), 'utf8')
      const imports = [...src.matchAll(/from ['"]([^'"]+)['"]/g)].map(m => m[1])
      for (const spec of imports) {
        expect(spec, `${file} imports ${spec}`).not.toMatch(/^(node:)?(net|http|https|dns|child_process|dgram|tls)$|node-fetch|axios|undici|\.\.\/broker|\.\.\/trading|alpaca/i)
      }
      // No direct use of fetch / exec within the lab modules.
      expect(/\bfetch\s*\(|\bexecSync\s*\(|\bspawn\s*\(/.test(src.replace(/\/\/.*$/gm, '')), `${file} performs IO`).toBe(false)
    }
  })
})

// ── T-114 — CP-020 evidence-integrity defects (tampered summary & modified finding id) ────────────
describe('T-114 evidence integrity (defects 1 & 2)', () => {
  const INSECURE = "const q = 'SELECT * FROM users WHERE id = ' + id\neval(x)\nconst password = 'supersecret-prod'\n"
  const inputs: LabInput[] = [{ name: 'app.ts', content: INSECURE }]

  it('rejects a tampered aggregate evidence summary (defect 1)', () => {
    const report = runInLab(codeReviewModule, inputs, { at: '2026-12-02T00:00:00Z' })
    const tampered = structuredClone(report)
    // Flip the aggregate counts without changing any finding — a survivorship-style lie.
    tampered.summary.total = 0
    tampered.summary.bySeverity.high = 0
    expect(computeReportFingerprint(tampered)).not.toBe(tampered.reportFingerprint)
    const rep = reproduceInLab(tampered, codeReviewModule, inputs)
    expect(rep.reproducible).toBe(false)
    expect(rep.reasons.join(' ')).toMatch(/summary|tamper|altered/i)
  })

  it('rejects a modified deterministic finding id (defect 2)', () => {
    const report = runInLab(codeReviewModule, inputs, { at: '2026-12-02T00:00:00Z' })
    expect(report.findings.every(findingIdIntact)).toBe(true)
    const tampered = structuredClone(report)
    tampered.findings[0].id = 'f-deadbeef0000'
    expect(findingIdIntact(tampered.findings[0])).toBe(false)
    expect(computeReportFingerprint(tampered)).not.toBe(tampered.reportFingerprint)
    const rep = reproduceInLab(tampered, codeReviewModule, inputs)
    expect(rep.reproducible).toBe(false)
    expect(rep.reasons.join(' ')).toMatch(/id|tamper/i)
  })
})

// ── T-115 — CP-020 log-analysis robustness (misclassification, windows, ports) ────────────────────
describe('T-115 log-analysis robustness (defects 3, 4 & 5)', () => {
  // (3) Unrelated failures (a failed backup) must NOT be classified as an authentication attack.
  it('does not treat failed backups (or other non-auth failures) as a brute-force attack', () => {
    const backups = Array.from({ length: 8 }, (_, i) =>
      `2026-12-01T00:00:0${i}Z ip=10.0.0.9 action=backup outcome=failure`).join('\n')
    const f = detectIncidents(parseSyntheticLog(backups))
    expect(f.map(x => x.rule)).not.toContain('auth:brute-force')
    expect(f).toEqual([])
    // Genuine logins still are detected.
    const logins = Array.from({ length: 6 }, (_, i) =>
      `2026-12-01T00:00:0${i}Z ip=10.0.0.9 user=bob action=login outcome=failure`).join('\n')
    expect(detectIncidents(parseSyntheticLog(logins)).map(x => x.rule)).toContain('auth:brute-force')
  })

  // (4) Timestamps/windows must be validated: bounded, positive, chronological; bad input is refused.
  it('validates detection windows (bounded, positive) and handles bad/out-of-order timestamps', () => {
    const log = Array.from({ length: 6 }, (_, i) =>
      `2026-12-01T00:00:0${i}Z ip=10.0.0.5 user=alice action=login outcome=failure`).join('\n')
    const entries = parseSyntheticLog(log)
    expect(() => detectIncidents(entries, { windowMs: 0 })).toThrow(/windowMs/)
    expect(() => detectIncidents(entries, { windowMs: Infinity })).toThrow(/windowMs/)
    expect(() => detectIncidents(entries, { windowMs: 8 * 24 * 60 * 60_000 })).toThrow(/windowMs/)
    expect(() => detectIncidents(entries, { bruteForceThreshold: 0 })).toThrow(/bruteForceThreshold/)
    // An entry with an unparseable timestamp is skipped, not crashed on, and cannot fake a burst.
    const withBad = parseSyntheticLog('not-a-date ip=10.0.0.5 user=alice action=login outcome=failure\n' + log)
    expect(() => detectIncidents(withBad)).not.toThrow()
    // Out-of-order lines still detect the burst (windows are evaluated chronologically).
    const shuffled = parseSyntheticLog(log.split('\n').reverse().join('\n'))
    expect(detectIncidents(shuffled).map(x => x.rule)).toContain('auth:brute-force')
  })

  // (5) Invalid port numbers must be rejected before connection-pattern (port-scan) analysis.
  it('rejects invalid port numbers before analysing connection patterns', () => {
    const invalidPorts = Array.from({ length: 12 }, (_, i) =>
      `2026-12-01T01:00:0${i % 10}Z ip=203.0.113.9 action=connect port=${70000 + i}`).join('\n')
    const parsed = parseSyntheticLog(invalidPorts)
    expect(parsed.every(e => e.port === null)).toBe(true)           // all out-of-range → null
    expect(detectIncidents(parsed).map(x => x.rule)).not.toContain('recon:port-scan')
    // Valid ports are still counted.
    const validPorts = Array.from({ length: 12 }, (_, i) =>
      `2026-12-01T01:00:${String(i).padStart(2, '0')}Z ip=203.0.113.9 action=connect port=${1000 + i}`).join('\n')
    expect(detectIncidents(parseSyntheticLog(validPorts)).map(x => x.rule)).toContain('recon:port-scan')
  })
})

// ── CP-021 corrections (seven defects) + positive/negative fixtures ───────────────────────────────
describe('W-05 CP-021 corrections', () => {
  // (1) Trusted module definitions are immutable.
  it('freezes trusted module definitions (immutable)', () => {
    expect(Object.isFrozen(logAnalysisModule)).toBe(true)
    expect(Object.isFrozen(codeReviewModule)).toBe(true)
    expect(() => { (logAnalysisModule as { analyzer: unknown }).analyzer = () => [] }).toThrow()
  })

  // (2) Unauthorized registration / replacement is prevented.
  it('prevents replacing a registered kind with a different module', () => {
    expect(() => registerLabModule({ kind: 'log-analysis', title: 'evil', analyzer: () => [] })).toThrow(/already registered/)
    // Re-registering the SAME frozen module object is a no-op (idempotent), not an error.
    expect(registerLabModule(logAnalysisModule)).toBe(logAnalysisModule)
  })

  // (3) Port-scan correlation uses a bounded chronological window.
  it('only flags a port scan when the distinct ports fall WITHIN the window', () => {
    // 12 distinct ports, but spread one per hour → NOT within a 10-minute window → no scan.
    const spread = Array.from({ length: 12 }, (_, i) =>
      `2026-12-01T${String(i).padStart(2, '0')}:00:00Z ip=203.0.113.9 action=connect port=${1000 + i}`).join('\n')
    expect(detectIncidents(parseSyntheticLog(spread)).map(x => x.rule)).not.toContain('recon:port-scan')
    // The same 12 ports within a minute → a scan.
    const burst = Array.from({ length: 12 }, (_, i) =>
      `2026-12-01T00:00:${String(i).padStart(2, '0')}Z ip=203.0.113.9 action=connect port=${1000 + i}`).join('\n')
    expect(detectIncidents(parseSyntheticLog(burst)).map(x => x.rule)).toContain('recon:port-scan')
  })

  // (4) Structured authentication and privilege-event classification.
  it('classifies auth and privilege events structurally', () => {
    const [ok, bad, out, sudo] = parseSyntheticLog([
      '2026-12-01T00:00:00Z ip=10.0.0.1 user=a action=login outcome=success',
      '2026-12-01T00:00:01Z ip=10.0.0.1 user=a action=login outcome=failure',
      '2026-12-01T00:00:02Z ip=10.0.0.1 user=a action=logout',
      '2026-12-01T00:00:03Z ip=10.0.0.1 user=a action=sudo',
    ].join('\n'))
    expect(classifyAuthEvent(ok)).toBe('login-success')
    expect(classifyAuthEvent(bad)).toBe('login-failure')
    expect(classifyAuthEvent(out)).toBe('logout')
    expect(classifyAuthEvent(sudo)).toBe('privilege')
    expect(privilegeMechanism(sudo)).toBe('sudo')
    // A privilege escalation finding names the mechanism.
    const log = [
      ...Array.from({ length: 2 }, (_, i) => `2026-12-01T00:00:0${i}Z ip=10.0.0.5 user=alice action=login outcome=failure`),
      '2026-12-01T00:00:05Z ip=10.0.0.5 user=alice action=role-change role=admin',
    ].join('\n')
    const esc = detectIncidents(parseSyntheticLog(log)).find(x => x.rule === 'auth:privilege-escalation')
    expect(esc).toBeTruthy()
    expect(esc!.message).toMatch(/role-change/)
  })

  // (5) Original evidence filenames and line references are preserved.
  it('preserves the source filename and line in evidence references', () => {
    const file = Array.from({ length: 6 }, (_, i) => `2026-12-01T00:00:0${i}Z ip=10.0.0.5 user=alice action=login outcome=failure`).join('\n')
    const report = runInLab(logAnalysisModule, [{ name: 'auth.log', content: file }])
    const brute = report.findings.find(f => f.rule === 'auth:brute-force')!
    expect(brute.location).toMatch(/^auth\.log:\d+$/)              // real filename + line, not a blob line
    expect(brute.evidence.every(e => e.startsWith('auth.log:'))).toBe(true)
  })

  // (6) A combined incident report with confidence levels and defensive remediation.
  it('produces a combined incident report with confidence levels and remediation', () => {
    const logs = [{ name: 'auth.log', content: Array.from({ length: 6 }, (_, i) => `2026-12-01T00:00:0${i}Z ip=10.0.0.5 user=alice action=login outcome=failure`).join('\n') }]
    const code = [{ name: 'app.ts', content: "const q = 'SELECT * FROM users WHERE id = ' + id\n" }]
    const combined = combinedIncidentReport(logs, code, { at: '2026-12-02T00:00:00Z' })
    expect(combined.report.kind).toBe('combined-incident')
    expect(combined.report.findings.length).toBeGreaterThanOrEqual(2)
    expect(combined.recommendations.length).toBeGreaterThanOrEqual(2)
    expect(combined.recommendations.every(r => r.remediation.length > 0)).toBe(true)
    expect(combined.recommendations.find(r => r.rule === 'code:sql-injection')!.remediation).toMatch(/parameterised|prepared/i)
    expect(combined.byConfidence.high + combined.byConfidence.medium + combined.byConfidence.low).toBe(combined.report.findings.length)
    expect(remediationFor('auth:brute-force')).toMatch(/lockout|rate/i)
    expect(() => combinedIncidentReport([], [])).toThrow(/at least one/)
  })
})

describe('W-05 positive and negative regression fixtures', () => {
  const POS_BRUTE = Array.from({ length: 6 }, (_, i) => `2026-12-01T00:00:0${i}Z ip=10.0.0.5 user=alice action=login outcome=failure`).join('\n')
  const NEG_FEW_FAILS = Array.from({ length: 3 }, (_, i) => `2026-12-01T00:00:0${i}Z ip=10.0.0.5 user=alice action=login outcome=failure`).join('\n')
  const NEG_BACKUP = Array.from({ length: 8 }, (_, i) => `2026-12-01T00:00:0${i}Z ip=10.0.0.9 action=backup outcome=failure`).join('\n')
  const POS_SQLI = "const q = 'SELECT * FROM t WHERE id = ' + id\n"
  const NEG_SAFE_SQL = "db.query('SELECT * FROM t WHERE id = ?', [id])\n"

  it('POSITIVE fixtures trigger the expected detectors', () => {
    expect(detectIncidents(parseSyntheticLog(POS_BRUTE)).map(f => f.rule)).toContain('auth:brute-force')
    expect(reviewCode([{ name: 'a.ts', content: POS_SQLI }]).map(f => f.rule)).toContain('code:sql-injection')
  })

  it('NEGATIVE fixtures trigger nothing (no false positives)', () => {
    expect(detectIncidents(parseSyntheticLog(NEG_FEW_FAILS))).toEqual([])      // below threshold
    expect(detectIncidents(parseSyntheticLog(NEG_BACKUP))).toEqual([])          // not auth
    expect(reviewCode([{ name: 'a.ts', content: NEG_SAFE_SQL }])).toEqual([])   // parameterised query
  })
})
