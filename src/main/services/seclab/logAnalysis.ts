import { makeFinding, type Finding, type LabInput } from './evidence'
import { registerLabModule, type LabModule } from './lab'

/**
 * W-05: log analysis and incident detection over SYNTHETIC logs.
 *
 * Parses a simple, explicit log format and runs deterministic detectors for a few classic incident
 * patterns. It analyses the text it is given — it never reads a real log file or watches a real
 * system. Every detector is a pure function of the parsed entries, so the findings are reproducible.
 *
 * Synthetic log line format (one event per line; order is the key=value pairs after the timestamp):
 *   2026-12-01T00:00:01Z ip=10.0.0.5 user=alice action=login outcome=failure
 */

export interface LogEntry {
  line: number
  ts: string
  tsMs: number
  ip: string | null
  user: string | null
  action: string | null
  outcome: 'success' | 'failure' | null
  port: number | null
  raw: string
}

/** Parse synthetic log text into structured entries. Unparseable lines are kept with nulls. */
export function parseSyntheticLog(text: string): LogEntry[] {
  const out: LogEntry[] = []
  const lines = String(text ?? '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    if (!raw.trim()) continue
    const tsMatch = raw.match(/^\s*(\S+)/)
    const ts = tsMatch ? tsMatch[1] : ''
    const kv: Record<string, string> = {}
    for (const m of raw.matchAll(/(\w+)=([^\s]+)/g)) kv[m[1].toLowerCase()] = m[2]
    const outcome = kv.outcome === 'success' ? 'success' : kv.outcome === 'failure' ? 'failure' : null
    // Reject invalid port numbers (not 1..65535) BEFORE they reach connection-pattern analysis — a
    // port of 0, 99999 or a non-number is not a real connection and must not count toward a scan.
    const portNum = kv.port !== undefined && /^\d+$/.test(kv.port) ? Number(kv.port) : NaN
    const port = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : null
    out.push({
      line: i + 1, ts, tsMs: Date.parse(ts),
      ip: kv.ip ?? null, user: kv.user ?? null, action: (kv.action ?? null),
      outcome, port, raw: raw.trim(),
    })
  }
  return out
}

export interface IncidentOptions {
  /** Failed auths from one source within the window to call it brute force. */
  bruteForceThreshold?: number
  /** Window in milliseconds for the brute-force / compromise correlation. */
  windowMs?: number
  /** Distinct ports from one ip to call it a port scan. */
  portScanThreshold?: number
}
const DEFAULTS: Required<IncidentOptions> = { bruteForceThreshold: 5, windowMs: 10 * 60_000, portScanThreshold: 10 }

/** The only actions that count as an AUTHENTICATION attempt. An unrelated failure (a failed backup,
 *  a failed job) is not an auth attempt and must never be classified as a brute-force attack. */
const AUTH_ACTIONS = new Set(['login', 'logon', 'auth', 'authenticate', 'signin', 'sign-in', 'ssh'])
/** The outer bound on a detection window: windows must be chronological and no wider than this. */
const MAX_WINDOW_MS = 7 * 24 * 60 * 60_000

const keyOf = (e: LogEntry) => `${e.ip ?? '?'}|${e.user ?? '?'}`

/**
 * Detect incidents from parsed entries. Deterministic rules only:
 *   - brute-force auth: ≥ threshold failed logins from one ip/user within the window (CWE-307);
 *   - likely credential compromise: a success from an ip/user right after a brute-force burst (CWE-287);
 *   - privilege escalation: a privilege-raising action by a source that had just been failing (CWE-269);
 *   - port scan / recon: ≥ threshold distinct ports touched from one ip (CWE-1327 class, recon).
 */
export function detectIncidents(entries: LogEntry[], options: IncidentOptions = {}): Finding[] {
  const opt = { ...DEFAULTS, ...options }
  // Bounded, chronological detection windows: validate the options before using them.
  if (!Number.isInteger(opt.bruteForceThreshold) || opt.bruteForceThreshold < 1) throw new Error('bruteForceThreshold must be a positive integer')
  if (!Number.isInteger(opt.portScanThreshold) || opt.portScanThreshold < 1) throw new Error('portScanThreshold must be a positive integer')
  if (!Number.isFinite(opt.windowMs) || opt.windowMs <= 0 || opt.windowMs > MAX_WINDOW_MS) throw new Error('windowMs must be a positive, bounded duration (0 < windowMs <= 7 days)')
  const findings: Finding[] = []
  // AUTH events are genuine authentication actions ONLY — never any line that merely has an outcome
  // (a failed backup is not an auth attempt). Entries with a non-finite timestamp cannot be placed
  // in a time window and are skipped; the rest are sorted so windows are evaluated chronologically.
  const auth = entries
    .filter(e => e.action !== null && AUTH_ACTIONS.has(e.action) && Number.isFinite(e.tsMs))
    .sort((a, b) => a.tsMs - b.tsMs)
  const bySource = new Map<string, LogEntry[]>()
  for (const e of auth) { const k = keyOf(e); (bySource.get(k) ?? bySource.set(k, []).get(k)!).push(e) }

  for (const [src, evs] of bySource) {
    const failures = evs.filter(e => e.outcome === 'failure')
    // Brute force: a window of >= threshold failures.
    let burst: LogEntry[] = []
    for (const f of failures) {
      burst = burst.filter(b => f.tsMs - b.tsMs <= opt.windowMs)
      burst.push(f)
      if (burst.length === opt.bruteForceThreshold) {
        findings.push(makeFinding({
          rule: 'auth:brute-force', category: 'auth', severity: 'high', cwe: 'CWE-307', confidence: 'high',
          message: `${opt.bruteForceThreshold}+ failed authentications from ${src.replace('|', ' / user ')} within ${opt.windowMs / 60_000} min`,
          location: `log:line ${burst[0].line}-${f.line}`,
          evidence: burst.map(b => b.raw),
        }))
      }
    }
    // Likely compromise: a success after at least (threshold-1) recent failures from the same source.
    for (const e of evs) {
      if (e.outcome !== 'success') continue
      const recentFails = failures.filter(f => f.tsMs <= e.tsMs && e.tsMs - f.tsMs <= opt.windowMs)
      if (recentFails.length >= opt.bruteForceThreshold - 1) {
        findings.push(makeFinding({
          rule: 'auth:likely-compromise', category: 'auth', severity: 'critical', cwe: 'CWE-287', confidence: 'medium',
          message: `successful authentication from ${src.replace('|', ' / user ')} immediately after ${recentFails.length} failures — possible credential compromise`,
          location: `log:line ${e.line}`,
          evidence: [...recentFails.slice(-3).map(f => f.raw), e.raw],
        }))
      }
    }
    // Privilege escalation shortly after failures from the same source.
    for (const e of entries.filter(x => keyOf(x) === src)) {
      if (!/sudo|privil|escalat|role=admin|become-root|setuid/i.test(e.raw)) continue
      const priorFails = failures.filter(f => f.tsMs <= e.tsMs && e.tsMs - f.tsMs <= opt.windowMs)
      if (priorFails.length >= 1) {
        findings.push(makeFinding({
          rule: 'auth:privilege-escalation', category: 'auth', severity: 'high', cwe: 'CWE-269', confidence: 'medium',
          message: `privilege-raising action from ${src.replace('|', ' / user ')} after recent auth failures`,
          location: `log:line ${e.line}`,
          evidence: [e.raw],
        }))
      }
    }
  }

  // Port scan / recon: many distinct ports from one ip.
  const portsByIp = new Map<string, { ports: Set<number>; lines: number[] }>()
  for (const e of entries) {
    if (e.ip && e.port !== null) {
      const g = portsByIp.get(e.ip) ?? portsByIp.set(e.ip, { ports: new Set(), lines: [] }).get(e.ip)!
      g.ports.add(e.port); g.lines.push(e.line)
    }
  }
  for (const [ip, g] of portsByIp) {
    if (g.ports.size >= opt.portScanThreshold) {
      findings.push(makeFinding({
        rule: 'recon:port-scan', category: 'recon', severity: 'medium', cwe: 'CWE-1327', confidence: 'medium',
        message: `${g.ports.size} distinct ports touched from ${ip} — likely a port scan`,
        location: `log:line ${Math.min(...g.lines)}-${Math.max(...g.lines)}`,
        evidence: [`ip=${ip} ports=${[...g.ports].sort((a, b) => a - b).join(',')}`],
      }))
    }
  }

  return findings
}

/** The log-analysis lab module: concatenates the input fixtures and runs the detectors. */
export const logAnalysisModule: LabModule = registerLabModule({
  kind: 'log-analysis',
  title: 'Log analysis & incident detection',
  analyzer: (inputs: LabInput[]) => detectIncidents(parseSyntheticLog(inputs.map(i => i.content).join('\n'))),
})
