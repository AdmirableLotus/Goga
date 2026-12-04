import path from 'path'

/**
 * Guardrails for code that writes Goga's own source.
 *
 * These are checked in the main process against the real file list of a change, before it
 * is applied to the running tree. A change that crosses one is refused outright — the list
 * is not a warning, and no prompt or tool argument can widen it.
 */

export interface Guard {
  /** Matched against a normalised, repo-relative path. */
  match: RegExp
  why: string
}

export const PROTECTED: Guard[] = [
  { match: /^src\/main\/services\/authorization\.ts$/, why: 'decides which actions need your approval' },
  { match: /^src\/main\/services\/security\//, why: 'the bug-bounty scope checks, the approved-request probe and the security store' },
  { match: /^src\/main\/handlers\/security\.ts$/, why: 'the bug-bounty page bridge and the request-approval grant' },
  { match: /^src\/main\/tools\/security\.ts$/, why: 'the one tool that can reach a bounty target' },
  { match: /^src\/main\/services\/osint\//, why: 'the OSINT throttle, robots rules, scope refusal, redaction and audit trail' },
  { match: /^src\/main\/tools\/osint\.ts$/, why: 'the OSINT tools and their approval level' },
  { match: /^src\/main\/handlers\/osint\.ts$/, why: 'the OSINT page bridge' },
  { match: /^src\/main\/services\/broker\/(credentials|risk|service)\.ts$/, why: 'broker keys, the live-trading switch, the kill switch and the order path' },
  { match: /^src\/main\/handlers\/broker\.ts$/, why: 'the broker page bridge' },
  { match: /^src\/main\/services\/trading\/desk\.ts$/, why: 'where the trading keys are stored and decrypted' },
  // The W-01 risk-state safeguards and every broker order-EXECUTION path: Goga must not be able to
  // weaken its own trading safety from inside the self-development loop (W-03 constraint).
  { match: /^src\/main\/services\/risk\//, why: 'the trading risk-state safeguards — reservations, limits, reconciliation, exposure and the submission clock' },
  { match: /^src\/main\/services\/trading\/paperTrading\.ts$/, why: 'a broker order-execution path and its kill-switch and quantity checks' },
  { match: /^src\/main\/services\/venues\//, why: 'the venue order-execution path and its risk gate' },
  { match: /^src\/main\/services\/trading\/autoTrader\.ts$/, why: 'the automatic-trading decision loop and its halt checks' },
  { match: /^src\/main\/sleepMode\.ts$/, why: 'the automatic-trading runner that reaches the broker' },
  { match: /^src\/main\/services\/emergencyStop\.ts$/, why: 'the emergency stop' },
  { match: /^src\/main\/services\/evolution\/(guard|loop)\.ts$/, why: 'this loop and its guards' },
  { match: /^src\/main\/services\/selfImprove\.ts$/, why: 'the older workshop and its safety checks' },
  { match: /^src\/main\/services\/promptInjectionGuard\.ts$/, why: 'protection against instructions hidden in pages and files' },
  { match: /^src\/main\/(services|handlers)\/settings\.ts$/, why: 'settings and stored values' },
  { match: /^src\/main\/tools\/(registry|index)\.ts$/, why: 'how tools are registered and run' },
  { match: /^electron-builder/, why: 'the packaging configuration' },
  { match: /^package(-lock)?\.json$/, why: 'dependencies and scripts' },
  { match: /(^|\/)\.env($|\.)/, why: 'environment and credentials' },
]

/** Content checks that apply even to an allowed file. */
const CONTENT_BLOCKERS: { match: RegExp; why: string }[] = [
  { match: /api\.alpaca\.markets/, why: 'would add a live trading address' },
  { match: /require\(['"]electron['"]\)\.safeStorage|[^.\w]safeStorage\.(encrypt|decrypt)/, why: 'would touch key encryption from new code' },
  { match: /\bexec(Sync|File|FileSync)?\([^)]*(?:curl|powershell|Invoke-WebRequest)/, why: 'would add a network call through a shell' },
  { match: /\.git\/hooks/, why: 'would install a git hook' },
  { match: /process\.exit\(0\)\s*;?\s*app\.relaunch|app\.relaunch/, why: 'would reload Goga automatically' },
]

const norm = (p: string) => String(p ?? '').replace(/\\/g, '/').replace(/^\.?\//, '')

export function normalise(p: string): string { return norm(p) }

/** Every protected file a change touches. Empty means the paths are allowed. */
export function guardHits(files: string[]): { path: string; why: string }[] {
  return files
    .map(norm)
    .flatMap(f => PROTECTED.filter(g => g.match.test(f)).map(g => ({ path: f, why: g.why })))
}

/** True when a path lies inside the project and ends in .ts/.tsx. */
export function editablePath(file: string): boolean {
  const f = norm(file)
  return /^src\/.+\.(ts|tsx)$/.test(f) && !f.includes('..') && !f.includes('/node_modules/')
}

/** Content-level refusals for one edit. */
export function contentProblems(file: string, text: string): string[] {
  return CONTENT_BLOCKERS.filter(b => b.match.test(text)).map(b => `${file}: ${b.why}`)
}

/**
 * THE ONE self-development security policy, enforced identically by the evolution loop and the
 * older workshop. A change (a set of edits, each possibly carrying its new content) may be
 * applied only when this returns empty. It covers: canonical, repo-relative paths; only
 * .ts/.tsx under src/; every protected file (approvals, security scope, broker credentials,
 * the risk-state and order-execution safeguards, emergency controls, this loop and the
 * workshop); and content blockers (live trading address, key encryption, shell network calls,
 * git hooks, self-reload). Generated tests and indirect edits must be passed in here too — the
 * protection does not care whether a file is a test or how the edit was produced.
 */
export function changeRefusals(edits: { file: string; replace?: string }[]): string[] {
  const problems: string[] = []
  for (const e of edits) {
    const f = norm(e.file)
    if (!editablePath(f)) problems.push(`${f}: only .ts/.tsx files under src/ may be changed`)
    if (typeof e.replace === 'string') problems.push(...contentProblems(f, e.replace))
  }
  for (const h of guardHits(edits.map(e => e.file))) problems.push(`${h.path} is protected: it ${h.why}`)
  return problems
}

/** A variable name that must not reach the disposable workspace (a credential or secret). */
const CREDENTIAL_VAR =
  /(KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|SESSION|COOKIE|AUTH|ALPACA|OPENAI|ANTHROPIC|CLAUDE|HUGGINGFACE|HF_|GEMINI|GROQ|STRIPE|TWILIO|SENDGRID|AWS_|AZURE|GCP_|GOOGLE_APPLICATION|SENTRY|NPM_TOKEN|GH_TOKEN|GITHUB_TOKEN)/i

export function credentialVar(name: string): boolean { return CREDENTIAL_VAR.test(name) }

/**
 * The environment the disposable workspace runs under: the parent environment with every
 * credential/secret variable removed and outbound network broken. Generated code and tests
 * therefore run without broker keys, API tokens or a usable network. This is a name-based
 * strip plus a dead proxy — not an OS sandbox; it cannot stop code that hard-codes a hostname
 * and ignores the proxy, nor restrict host filesystem writes (the workspace is an isolated
 * copy, which is the fs boundary). Those limits are recorded in the acceptance doc.
 */
export function sandboxEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue
    if (credentialVar(k)) continue
    out[k] = v
  }
  const dead = 'http://127.0.0.1:9'   // discard port: any outbound HTTP through the proxy fails fast
  Object.assign(out, {
    GOGA_SANDBOX: '1',
    GOGA_NO_NETWORK: '1',
    CI: '1',
    HTTP_PROXY: dead, http_proxy: dead, HTTPS_PROXY: dead, https_proxy: dead, ALL_PROXY: dead, all_proxy: dead,
    NO_PROXY: '', no_proxy: '',
    npm_config_offline: 'true', npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false',
  })
  delete out.ELECTRON_RUN_AS_NODE
  return out
}

/** A path inside root, or a refusal. */
export function inside(root: string, rel: string): string {
  const full = path.resolve(root, rel)
  if (!full.startsWith(path.resolve(root) + path.sep)) throw new Error(`${rel} is outside the project`)
  return full
}
