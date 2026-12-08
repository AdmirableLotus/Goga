import { makeFinding, type Finding, type LabInput, type Severity, type Confidence } from './evidence'
import type { LabModule } from './lab'

/**
 * W-05: secure-code review and vulnerability classification over SYNTHETIC code fixtures.
 *
 * Scans the text it is given for a catalogue of classic insecure patterns and classifies each hit
 * with a CWE id, a severity and a confidence. It is a lightweight, deterministic static reviewer —
 * line-based regex detectors over the source string — not a full data-flow analysis, and it never
 * executes the code or reaches any external system. Pure and reproducible: same source, same findings.
 */

interface Rule {
  rule: string
  category: string
  severity: Severity
  cwe: string
  confidence: Confidence
  message: string
  /** Matched per line. Use a global flag is unnecessary — we test line by line. */
  re: RegExp
  /** Optional guard to suppress obvious false positives (e.g. a comment or an env read). */
  skip?: (line: string) => boolean
}

const isComment = (line: string) => /^\s*(\/\/|\*|#)/.test(line)

const RULES: Rule[] = [
  {
    rule: 'code:eval', category: 'injection', severity: 'high', cwe: 'CWE-95', confidence: 'high',
    message: 'dynamic code execution via eval()/new Function() — avoid executing strings as code',
    re: /\beval\s*\(|\bnew\s+Function\s*\(/,
  },
  {
    rule: 'code:command-injection', category: 'injection', severity: 'high', cwe: 'CWE-78', confidence: 'medium',
    message: 'shell command built from a variable — use an argv array, never string concatenation',
    re: /\b(exec|execSync|spawnSync|execFileSync)\s*\(\s*[`'"].*\$\{|\b(exec|execSync)\s*\(\s*\w+\s*\+/,
  },
  {
    rule: 'code:sql-injection', category: 'injection', severity: 'high', cwe: 'CWE-89', confidence: 'medium',
    message: 'SQL built by string concatenation/interpolation — use parameterised queries',
    re: /(SELECT|INSERT|UPDATE|DELETE)\b[^;]*(\+\s*\w+|\$\{)/i,
  },
  {
    rule: 'code:hardcoded-secret', category: 'secret', severity: 'high', cwe: 'CWE-798', confidence: 'medium',
    message: 'hardcoded credential/secret — load it from configuration or a secret store',
    re: /\b(password|passwd|secret|api[_-]?key|token|access[_-]?key)\s*[:=]\s*[`'"][^`'"]{6,}[`'"]/i,
    skip: line => /process\.env|getenv|import\.meta\.env|from\s+['"]/.test(line),
  },
  {
    rule: 'code:weak-hash', category: 'crypto', severity: 'medium', cwe: 'CWE-327', confidence: 'high',
    message: 'weak hash algorithm (MD5/SHA-1) — use SHA-256 or better for integrity, and a KDF for passwords',
    re: /createHash\s*\(\s*['"](md5|sha1)['"]/i,
  },
  {
    rule: 'code:insecure-random', category: 'crypto', severity: 'medium', cwe: 'CWE-338', confidence: 'medium',
    message: 'Math.random() used for a security value — use crypto.randomBytes/ randomUUID',
    re: /Math\.random\s*\(\s*\)/,
    skip: line => !/token|secret|password|nonce|salt|otp|key|session/i.test(line),
  },
  {
    rule: 'code:tls-verification-disabled', category: 'transport', severity: 'high', cwe: 'CWE-295', confidence: 'high',
    message: 'TLS certificate verification disabled — do not set rejectUnauthorized=false / NODE_TLS_REJECT_UNAUTHORIZED=0',
    re: /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0/,
  },
  {
    rule: 'code:path-traversal', category: 'path', severity: 'medium', cwe: 'CWE-22', confidence: 'low',
    message: 'filesystem path built from a variable — validate/normalise against a base directory',
    re: /\b(readFile|readFileSync|createReadStream|unlink|writeFile)\s*\(\s*[`'"][^`'"]*\$\{|\bpath\.join\s*\([^)]*req\./,
  },
]

/** Review one named source file's text, line by line. */
export function reviewCode(files: LabInput[]): Finding[] {
  const findings: Finding[] = []
  for (const file of files) {
    const lines = String(file.content ?? '').split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (isComment(line)) continue
      for (const r of RULES) {
        if (!r.re.test(line)) continue
        if (r.skip && r.skip(line)) continue
        findings.push(makeFinding({
          rule: r.rule, category: r.category, severity: r.severity, cwe: r.cwe, confidence: r.confidence,
          message: r.message,
          location: `${file.name}:${i + 1}`,
          evidence: [line.trim().slice(0, 200)],
        }))
      }
    }
  }
  return findings
}

/** The secure-code-review lab module — a FIXED, FROZEN built-in definition (CP-027 P5). */
export const codeReviewModule: LabModule = Object.freeze({
  kind: 'code-review',
  title: 'Secure-code review & vulnerability classification',
  analyzer: (inputs: LabInput[]) => reviewCode(inputs),
})
