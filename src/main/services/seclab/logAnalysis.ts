import { makeFinding, type Finding, type LabInput } from './evidence'
import type { LabModule } from './lab'

/**
 * W-05: log analysis and incident detection over SYNTHETIC logs.
 *
 * Parses a simple, explicit log format — PRESERVING each event's source filename and line number —
 * and runs deterministic, bounded, chronological detectors for a few classic incident patterns. It
 * analyses the text it is given; it never reads a real file or watches a real system. Every detector
 * is a pure function of the parsed entries, so the findings are reproducible.
 *
 * Synthetic log line format (one event per line; key=value pairs after the timestamp):
 *   2026-12-01T00:00:01Z ip=10.0.0.5 user=alice action=login outcome=failure
 */

export interface LogEntry {
  /** The fixture filename this entry came from (preserved for evidence references). */
  file: string
  /** 1-based line number WITHIN its file. */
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

/** The structured classification of an authentication / privilege event. */
export type AuthEventType = 'login-success' | 'login-failure' | 'logout' | 'privilege' | 'other'

const AUTH_ACTIONS = new Set(['login', 'logon', 'auth', 'authenticate', 'signin', 'sign-in', 'ssh'])
const LOGOUT_ACTIONS = new Set(['logout', 'logoff', 'signout', 'sign-out'])
const PRIVILEGE_ACTIONS = new Set(['sudo', 'su', 'runas', 'setuid', 'privilege', 'elevate', 'role-change', 'rolechange'])

/** Classify an event structurally: a genuine auth attempt, a logout, a privilege action, or other. */
export function classifyAuthEvent(e: LogEntry): AuthEventType {
  const action = (e.action ?? '').toLowerCase()
  if (privilegeMechanism(e)) return 'privilege'
  if (LOGOUT_ACTIONS.has(action)) return 'logout'
  if (AUTH_ACTIONS.has(action)) return e.outcome === 'success' ? 'login-success' : e.outcome === 'failure' ? 'login-failure' : 'other'
  return 'other'
}

/** The privilege mechanism an event represents, or null when it is not a privilege action. */
export function privilegeMechanism(e: LogEntry): string | null {
  const action = (e.action ?? '').toLowerCase()
  if (action === 'sudo' || action === 'su' || action === 'runas') return action
  if (action === 'setuid') return 'setuid'
  if (action === 'role-change' || action === 'rolechange' || /\brole=admin|role=root\b/i.test(e.raw)) return 'role-change'
  if (PRIVILEGE_ACTIONS.has(action) || /privil|escalat|become-root/i.test(e.raw)) return 'privilege-grant'
  return null
}

/** Parse synthetic log text from ONE file into structured entries, tagging each with file + line. */
export function parseSyntheticLog(text: string, file = ''): LogEntry[] {
  const out: LogEntry[] = []
  const lines = String(text ?? '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    if (!raw.trim()) continue
    const ts = (raw.match(/^\s*(\S+)/) ?? [])[1] ?? ''
    const kv: Record<string, string> = {}
    for (const m of raw.matchAll(/(\w+)=([^\s]+)/g)) kv[m[1].toLowerCase()] = m[2]
    const outcome = kv.outcome === 'success' ? 'success' : kv.outcome === 'failure' ? 'failure' : null
    // Reject invalid port numbers (not 1..65535) before connection-pattern analysis.
    const portNum = kv.port !== undefined && /^\d+$/.test(kv.port) ? Number(kv.port) : NaN
    const port = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : null
    out.push({ file, line: i + 1, ts, tsMs: Date.parse(ts), ip: kv.ip ?? null, user: kv.user ?? null, action: kv.action ?? null, outcome, port, raw: raw.trim() })
  }
  return out
}

export interface IncidentOptions {
  bruteForceThreshold?: number
  /** Window in milliseconds for ALL chronological correlations (brute force, compromise, scan). */
  windowMs?: number
  /** Distinct ports from one ip WITHIN the window to call it a port scan. */
  portScanThreshold?: number
}
const DEFAULTS: Required<IncidentOptions> = { bruteForceThreshold: 5, windowMs: 10 * 60_000, portScanThreshold: 10 }
const MAX_WINDOW_MS = 7 * 24 * 60 * 60_000

const keyOf = (e: LogEntry) => `${e.ip ?? '?'}|${e.user ?? '?'}`
const ref = (e: LogEntry) => `${e.file || 'log'}:${e.line}`

/**
 * Detect incidents with bounded, chronological windows. Deterministic rules:
 *   - brute-force auth (CWE-307): ≥ threshold STRUCTURED login-failures from one source in the window;
 *   - likely credential compromise (CWE-287): a login-success right after a failure burst;
 *   - privilege escalation (CWE-269): a classified privilege action after recent failures;
 *   - port scan / recon (CWE-1327): ≥ threshold distinct ports from one ip WITHIN the window.
 * Evidence references preserve the source filename and line.
 */
export function detectIncidents(entries: LogEntry[], options: IncidentOptions = {}): Finding[] {
  const opt = { ...DEFAULTS, ...options }
  if (!Number.isInteger(opt.bruteForceThreshold) || opt.bruteForceThreshold < 1) throw new Error('bruteForceThreshold must be a positive integer')
  if (!Number.isInteger(opt.portScanThreshold) || opt.portScanThreshold < 1) throw new Error('portScanThreshold must be a positive integer')
  if (!Number.isFinite(opt.windowMs) || opt.windowMs <= 0 || opt.windowMs > MAX_WINDOW_MS) throw new Error('windowMs must be a positive, bounded duration (0 < windowMs <= 7 days)')
  const findings: Finding[] = []
  const timed = entries.filter(e => Number.isFinite(e.tsMs)).sort((a, b) => a.tsMs - b.tsMs)

  // Structured auth events, grouped by source.
  const bySource = new Map<string, LogEntry[]>()
  for (const e of timed) {
    const t = classifyAuthEvent(e)
    if (t === 'login-success' || t === 'login-failure') { const k = keyOf(e); (bySource.get(k) ?? bySource.set(k, []).get(k)!).push(e) }
  }

  for (const [src, evs] of bySource) {
    const label = src.replace('|', ' / user ')
    const failures = evs.filter(e => classifyAuthEvent(e) === 'login-failure')
    let burst: LogEntry[] = []
    for (const f of failures) {
      burst = burst.filter(b => f.tsMs - b.tsMs <= opt.windowMs)
      burst.push(f)
      if (burst.length === opt.bruteForceThreshold) {
        findings.push(makeFinding({
          rule: 'auth:brute-force', category: 'auth', severity: 'high', cwe: 'CWE-307', confidence: 'high',
          message: `${opt.bruteForceThreshold}+ failed authentications from ${label} within ${opt.windowMs / 60_000} min`,
          location: ref(f), evidence: burst.map(b => `${ref(b)}  ${b.raw}`),
        }))
      }
    }
    for (const e of evs) {
      if (classifyAuthEvent(e) !== 'login-success') continue
      const recentFails = failures.filter(f => f.tsMs <= e.tsMs && e.tsMs - f.tsMs <= opt.windowMs)
      if (recentFails.length >= opt.bruteForceThreshold - 1) {
        findings.push(makeFinding({
          rule: 'auth:likely-compromise', category: 'auth', severity: 'critical', cwe: 'CWE-287', confidence: 'medium',
          message: `successful authentication from ${label} after ${recentFails.length} failures — possible credential compromise`,
          location: ref(e), evidence: [...recentFails.slice(-3).map(f => `${ref(f)}  ${f.raw}`), `${ref(e)}  ${e.raw}`],
        }))
      }
    }
    // Privilege escalation: a classified privilege action by this source after recent failures.
    for (const e of timed.filter(x => keyOf(x) === src)) {
      const mechanism = privilegeMechanism(e)
      if (!mechanism) continue
      const priorFails = failures.filter(f => f.tsMs <= e.tsMs && e.tsMs - f.tsMs <= opt.windowMs)
      if (priorFails.length >= 1) {
        findings.push(makeFinding({
          rule: 'auth:privilege-escalation', category: 'auth', severity: 'high', cwe: 'CWE-269', confidence: 'medium',
          message: `privilege action (${mechanism}) from ${label} after ${priorFails.length} recent auth failure(s)`,
          location: ref(e), evidence: [`${ref(e)}  ${e.raw}`],
        }))
      }
    }
  }

  // Port scan / recon: distinct ports from one ip WITHIN the window (bounded, chronological).
  const connectsByIp = new Map<string, LogEntry[]>()
  for (const e of timed) if (e.ip && e.port !== null) { (connectsByIp.get(e.ip) ?? connectsByIp.set(e.ip, []).get(e.ip)!).push(e) }
  for (const [ip, evs] of connectsByIp) {
    let start = 0, fired = false
    for (let j = 0; j < evs.length && !fired; j++) {
      while (evs[j].tsMs - evs[start].tsMs > opt.windowMs) start++
      const windowPorts = new Set(evs.slice(start, j + 1).map(e => e.port!))
      if (windowPorts.size >= opt.portScanThreshold) {
        fired = true
        findings.push(makeFinding({
          rule: 'recon:port-scan', category: 'recon', severity: 'medium', cwe: 'CWE-1327', confidence: 'medium',
          message: `${windowPorts.size} distinct ports from ${ip} within ${opt.windowMs / 60_000} min — likely a port scan`,
          location: ref(evs[start]),
          evidence: [`ip=${ip} ports=${[...windowPorts].sort((a, b) => a - b).join(',')}`, `${ref(evs[start])}..${ref(evs[j])}`],
        }))
      }
    }
  }

  return findings
}

/** The log-analysis lab module — a FIXED, FROZEN built-in definition (CP-027 P5): the trusted
 *  registry in lab.ts is built from this exact object; there is no self-registration. */
export const logAnalysisModule: LabModule = Object.freeze({
  kind: 'log-analysis',
  title: 'Log analysis & incident detection',
  analyzer: (inputs: LabInput[]) => detectIncidents(inputs.flatMap(i => parseSyntheticLog(i.content, i.name))),
})
