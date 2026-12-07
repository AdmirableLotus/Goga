import fs from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'
import {
  buildEvidenceReport, computeReportFingerprint, fingerprintInputs, makeFinding, sortFindings,
  validateLabInputs, type Finding, type LabInput,
} from '../seclab/evidence'
import { runInLab, reproduceInLab, LAB_CONSTRAINTS } from '../seclab/lab'
import { parseSyntheticLog, detectIncidents, logAnalysisModule } from '../seclab/logAnalysis'
import { reviewCode, codeReviewModule } from '../seclab/codeReview'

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

  it('imports nothing that could reach outside the process (offline, no external targets)', () => {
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
