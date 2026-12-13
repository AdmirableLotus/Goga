import { execFileSync } from 'child_process'
import { randomUUID } from 'crypto'
import fs from 'fs'
import path from 'path'
import type { ApprovalToken } from '../../../shared/evolution'

/**
 * Guardrails for code that writes Goga's own source.
 *
 * These are checked in the main process against the real file list of a change, before it
 * is applied to the running tree. A change that crosses one is refused outright — the list
 * is not a warning, and no prompt or tool argument can widen it.
 *
 * Every path is CANONICALISED before it is matched (D-046 correction): backslashes, `.`/`..`
 * segments, duplicate separators, trailing dots/spaces and NTFS alternate-data-stream suffixes
 * are all resolved first, and the match is case-insensitive, because the host filesystem is.
 * So `src\\main\\services\\risk\\orders.ts`, `src/main/../main/services/RISK/Orders.TS` and
 * `src/main/services/risk/orders.ts::$DATA` all resolve to the same protected file.
 */

export interface Guard {
  /** Matched against the lower-cased, canonical, repo-relative path. */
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
  // The entire broker subsystem: keys, the live-trading switch, the kill switch, the HTTP ORDER
  // CLIENT, the order-intent path, the order gate and the audit trail. (D-046: the client, intents
  // and audit were previously unprotected — only credentials/risk/service were.)
  { match: /^src\/main\/services\/broker\//, why: 'broker keys, the live-trading switch, the kill switch, the order client and the whole order path' },
  { match: /^src\/main\/handlers\/broker\.ts$/, why: 'the broker page bridge' },
  { match: /^src\/main\/services\/trading\/desk\.ts$/, why: 'where the trading keys are stored and decrypted' },
  // The W-01 risk-state safeguards and every broker order-EXECUTION path: Goga must not be able to
  // weaken its own trading safety from inside the self-development loop (W-03 constraint).
  { match: /^src\/main\/services\/risk\//, why: 'the trading risk-state safeguards — reservations, limits, reconciliation, exposure and the submission clock' },
  { match: /^src\/main\/services\/trading\/papertrading\.ts$/, why: 'a broker order-execution path and its kill-switch and quantity checks' },
  { match: /^src\/main\/services\/venues\//, why: 'the venue order-execution path and its risk gate' },
  { match: /^src\/main\/services\/trading\/autotrader\.ts$/, why: 'the automatic-trading decision loop and its halt checks' },
  { match: /^src\/main\/sleepmode\.ts$/, why: 'the automatic-trading runner that reaches the broker' },
  { match: /^src\/main\/services\/emergencystop\.ts$/, why: 'the emergency stop' },
  // The self-development SECURITY BOUNDARY itself, end to end: the loop, its guards, the red→green
  // judge, the wiring, the learning store, the shared run/approval TYPES, and both the IPC bridge
  // and the tools that reach `install`. (D-046/D-048: the approval types, the bridge and the tools
  // were previously editable, so the loop could have widened its own approval gate.)
  { match: /^src\/main\/services\/evolution\/(guard|loop|redgreen|instance|learning)\.ts$/, why: 'the self-development loop, its guards, its red→green judge and its wiring' },
  { match: /^src\/main\/handlers\/evolution\.ts$/, why: 'the self-development install bridge and the approval it round-trips' },
  { match: /^src\/main\/tools\/evolution\.ts$/, why: 'the self-development tools and their approval level' },
  { match: /^src\/shared\/evolution\.ts$/, why: 'the run, approval-token and self-review types the boundary relies on' },
  { match: /^src\/main\/services\/(selfimprove|selfcode|gapjournal)\.ts$/, why: 'the older workshop and its safety checks' },
  { match: /^src\/main\/services\/promptinjectionguard\.ts$/, why: 'protection against instructions hidden in pages and files' },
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

/** Display form: backslashes to slashes, a leading `./` removed. Keeps case, for messages. */
export function normalise(p: string): string {
  return String(p ?? '').replace(/\\/g, '/').replace(/^\.?\//, '')
}

/**
 * The canonical, repo-relative path a change really targets, or null when it cannot be one
 * (it escapes the project, or is empty/unusable). Resolves `.`/`..`, collapses separators,
 * and strips the Windows aliases that would otherwise dodge an anchored match: trailing dots
 * and spaces, and an NTFS stream suffix (`file.ts:stream`, `file.ts::$DATA`). Case is kept;
 * use `matchKey` for a case-insensitive comparison.
 */
export function canonical(p: string): string | null {
  const raw = String(p ?? '').trim().replace(/\\/g, '/').replace(/^\.?\//, '')
  if (!raw) return null
  const segs: string[] = []
  for (let seg of raw.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') { if (!segs.length) return null; segs.pop(); continue }
    seg = seg.replace(/:.*$/, '').replace(/[ .]+$/, '')   // drop an ADS suffix, then trailing dots/spaces
    if (!seg) return null
    segs.push(seg)
  }
  return segs.length ? segs.join('/') : null
}

/** The case-insensitive key a protected pattern is tested against (null when the path escapes). */
export function matchKey(p: string): string | null {
  const c = canonical(p)
  return c === null ? null : c.toLowerCase()
}

/**
 * Every protected file a change touches. A path that cannot be canonicalised (it escapes the
 * project) counts as a hit — fail closed. Empty means the paths are allowed.
 */
export function guardHits(files: string[]): { path: string; why: string }[] {
  const out: { path: string; why: string }[] = []
  for (const f of files) {
    const key = matchKey(f)
    if (key === null) { out.push({ path: normalise(f), why: 'is not a valid path inside the project' }); continue }
    for (const g of PROTECTED) if (g.match.test(key)) out.push({ path: normalise(f), why: g.why })
  }
  return out
}

/** True when a path canonicalises to a .ts/.tsx file inside src/ (case-insensitive). */
export function editablePath(file: string): boolean {
  const c = canonical(file)
  return c !== null && /^src\/.+\.(ts|tsx)$/i.test(c) && !c.toLowerCase().includes('/node_modules/')
}

/** Content-level refusals for one edit. */
export function contentProblems(file: string, text: string): string[] {
  return CONTENT_BLOCKERS.filter(b => b.match.test(text)).map(b => `${file}: ${b.why}`)
}

/**
 * THE ONE self-development security policy, enforced identically by the evolution loop and the
 * older workshop. A change (a set of edits, each possibly carrying its new content) may be
 * applied only when this returns empty. It covers: canonical, repo-relative paths (Windows
 * aliases and `..` resolved, case-insensitive); only .ts/.tsx under src/; every protected file
 * (approvals, security scope, the whole broker subsystem, the risk-state and order-execution
 * safeguards, emergency controls, and the self-development boundary itself — the loop, the
 * workshop, the approval types, the IPC bridge and the tools); and content blockers (live
 * trading address, key encryption, shell network calls, git hooks, self-reload). Generated
 * tests and indirect edits must be passed in here too — the protection does not care whether a
 * file is a test or how the edit was produced.
 */
export function changeRefusals(edits: { file: string; replace?: string }[]): string[] {
  const problems: string[] = []
  for (const e of edits) {
    const key = matchKey(e.file)
    const display = normalise(e.file)
    if (key === null) { problems.push(`${display}: not a valid path inside the project`); continue }
    if (!editablePath(e.file)) problems.push(`${display}: only .ts/.tsx files under src/ may be changed`)
    if (typeof e.replace === 'string') problems.push(...contentProblems(display, e.replace))
    for (const g of PROTECTED) if (g.match.test(key)) problems.push(`${display} is protected: it ${g.why}`)
  }
  return problems
}

/**
 * Refusals for the ACTUAL set of files a diff touches (names only — content is checked at edit
 * time). The loop re-runs this against the real `git`-reported change before committing and
 * before installing, so an indirect edit the proposed edit-list did not name (an added `export`,
 * a tool auto-registered) can never slip a protected file into the tree.
 */
export function changedPathRefusals(files: string[]): string[] {
  const problems: string[] = []
  for (const f of files) {
    if (!editablePath(f)) problems.push(`${normalise(f)}: a change touched a path outside the allowed .ts/.tsx-under-src/ set`)
  }
  for (const h of guardHits(files)) problems.push(`${h.path} is protected: it ${h.why}`)
  return problems
}

/** A variable name that must not reach the disposable workspace (a credential or secret). */
const CREDENTIAL_VAR =
  /(KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|SESSION|COOKIE|AUTH|ALPACA|OPENAI|ANTHROPIC|CLAUDE|HUGGINGFACE|HF_|GEMINI|GROQ|STRIPE|TWILIO|SENDGRID|AWS_|AZURE|GCP_|GOOGLE_APPLICATION|SENTRY|NPM_TOKEN|GH_TOKEN|GITHUB_TOKEN)/i

export function credentialVar(name: string): boolean { return CREDENTIAL_VAR.test(name) }

/**
 * The environment the disposable workspace runs under: the parent environment with every
 * credential/secret variable removed and outbound network broken. This is DEFENCE IN DEPTH, not
 * the isolation boundary — a name-based strip plus a dead proxy cannot stop code that hard-codes
 * a hostname and ignores the proxy, nor restrict host filesystem writes. Real isolation is the
 * `Containment` the loop demands before it executes any model-generated code (see
 * `resolveContainment`); when none is configured the loop refuses to execute and stays
 * proposal-only. This env is still applied INSIDE the containment, so even a real sandbox never
 * sees a credential.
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

/**
 * CP-028 P1: a STRUCTURED runner — an executable plus an ARGUMENT ARRAY, run WITHOUT a host shell
 * (execFile semantics). No command string is concatenated or shell-interpreted, so a path, an operand
 * or any model-influenced value can never be parsed as a shell token. `file` is the program, `args`
 * are its exact arguments.
 */
export type Runner = (file: string, args: string[], cwd: string, timeoutMs: number, signal?: AbortSignal) => Promise<{ code: number; out: string }>

/**
 * Real, OS-enforced isolation for executing model-generated code. `enforced` must be true for
 * the loop to run anything the model wrote; environment filtering and a dead proxy do NOT count
 * as containment (that is `sandboxEnv`, applied as defence in depth inside the containment).
 *
 * CP-028 P1: `run` takes an ARGUMENT ARRAY, never a shell string — the argv is handed to the
 * structured runner verbatim, so there is no host-shell concatenation anywhere on the model-code path.
 */
export interface Containment {
  /** True only when this provides OS-enforced process/network/filesystem isolation. */
  enforced: boolean
  /** Human description of the mechanism, recorded on the run. */
  name: string
  /** When true, the loop must obtain ACTUAL isolation evidence (verifyIsolation) before executing
   *  model code with this runner — set on the env-driven Docker runner. An explicit, in-code
   *  Containment the app vouches for leaves this unset and is trusted as a structured runner. */
  requiresIsolationCheck?: boolean
  run(argv: string[], cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<{ code: number; out: string }>
}

/** The distinct prerequisite states for the T-091 sandbox, in dependency order (CP-025 P3). */
export type DockerSandboxStatus =
  | 'ready'
  | 'docker-not-installed'
  | 'docker-daemon-stopped'
  | 'image-missing'
  | 'volume-missing'
  | 'config-missing'
  | 'config-invalid'
  | 'not-accepted'

export interface DockerSandboxProbe {
  /** True when the `docker` binary is installed (on PATH), regardless of the daemon. */
  dockerInstalled: boolean
  /** True when the Docker daemon is running (`docker info` succeeds). */
  daemonRunning: boolean
  /** True when Docker is installed AND the daemon is running (dockerInstalled && daemonRunning). */
  dockerAvailable: boolean
  /** True when the sandbox image is built and present. */
  imagePresent: boolean
  /** True when the named volume (baked node_modules) exists. */
  volumePresent: boolean
  /** True when GOGA_SELFDEV_SANDBOX_CMD is set. */
  cmdConfigured: boolean
  /** True when the configured command looks like a real containment wrapper (docker run, no network). */
  configValid: boolean
  /** True when GOGA_SELFDEV_ACCEPTED is set to '1'. */
  accepted: boolean
  /** The single distinct state — which prerequisite is missing/invalid, or 'ready'. */
  status: DockerSandboxStatus
  /** The exact next step the owner must take, or null when everything is ready. */
  nextStep: string | null
}

const SANDBOX_IMAGE  = 'goga-selfdev-sandbox:1'
const SANDBOX_VOLUME = 'goga-selfdev-sandbox-modules'

/**
 * Probe the T-091 Docker sandbox and report the exact missing step.
 * Never throws — a missing tool or failed command is a blocker to report, not an error.
 */
export function probeDockerSandbox(): DockerSandboxProbe {
  // Distinguish NOT INSTALLED (binary absent) from DAEMON STOPPED (binary present, `docker info`
  // fails) — the old single `docker info` try/catch collapsed the two (CP-025 P3 defect 2).
  let dockerInstalled = false
  let daemonRunning   = false
  let imagePresent    = false
  let volumePresent   = false

  try {
    execFileSync('docker', ['--version'], { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'] })
    dockerInstalled = true
  } catch (err) {
    // ENOENT ⇒ the binary is not on PATH (not installed); any other failure means it exists.
    dockerInstalled = (err as NodeJS.ErrnoException)?.code !== 'ENOENT'
  }

  if (dockerInstalled) {
    try {
      execFileSync('docker', ['info'], { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'] })
      daemonRunning = true
    } catch { /* daemon not running */ }
  }

  if (daemonRunning) {
    try {
      const out = execFileSync('docker', ['image', 'inspect', SANDBOX_IMAGE], { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'] })
      imagePresent = out.trim().length > 2
    } catch { /* image not built */ }
    try {
      const out = execFileSync('docker', ['volume', 'inspect', SANDBOX_VOLUME], { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'] })
      volumePresent = out.trim().length > 2
    } catch { /* volume not created */ }
  }

  return classifyDockerSandbox({
    dockerInstalled, daemonRunning, imagePresent, volumePresent,
    cmd: process.env.GOGA_SELFDEV_SANDBOX_CMD ?? '',
    accepted: (process.env.GOGA_SELFDEV_ACCEPTED ?? '').trim() === '1',
  })
}

/**
 * Pure classifier for the sandbox prerequisites (CP-025 P3 defect 3 — each state testable in
 * isolation). Given the probed booleans and the configured command, returns the single distinct
 * status and the exact next step. A valid containment wrapper runs a container with NO network; a
 * bare/malformed command that would run model code uncontained is an INVALID configuration.
 */
export function classifyDockerSandbox(input: {
  dockerInstalled: boolean; daemonRunning: boolean; imagePresent: boolean; volumePresent: boolean; cmd: string; accepted: boolean
}): DockerSandboxProbe {
  const { dockerInstalled, daemonRunning, imagePresent, volumePresent, accepted } = input
  const cmd = (input.cmd ?? '').trim()
  const dockerAvailable = dockerInstalled && daemonRunning
  const cmdConfigured = cmd.length > 0
  const configValid = cmdConfigured && /\bdocker\s+run\b/.test(cmd) && /--network[= ]none/.test(cmd)

  let status: DockerSandboxStatus
  let nextStep: string | null = null
  if (!dockerInstalled) { status = 'docker-not-installed'; nextStep = 'Install Docker Desktop, then run: scripts/selfdev-sandbox.sh build' }
  else if (!daemonRunning) { status = 'docker-daemon-stopped'; nextStep = 'Start the Docker daemon (Docker Desktop), then run: scripts/selfdev-sandbox.sh build' }
  else if (!imagePresent) { status = 'image-missing'; nextStep = 'Build the sandbox image: scripts/selfdev-sandbox.sh build' }
  else if (!volumePresent) { status = 'volume-missing'; nextStep = 'Create the dependency volume: scripts/selfdev-sandbox.sh build' }
  else if (!cmdConfigured) { status = 'config-missing'; nextStep = 'Export the sandbox command: eval "$(scripts/selfdev-sandbox.sh print)"' }
  else if (!configValid) { status = 'config-invalid'; nextStep = 'GOGA_SELFDEV_SANDBOX_CMD is not a no-network container wrapper; re-export with: eval "$(scripts/selfdev-sandbox.sh print)"' }
  else if (!accepted) { status = 'not-accepted'; nextStep = 'After a genuine verified live run, set GOGA_SELFDEV_ACCEPTED=1 to enable installation' }
  else status = 'ready'

  return { dockerInstalled, daemonRunning, dockerAvailable, imagePresent, volumePresent, cmdConfigured, configValid, accepted, status, nextStep }
}

/**
 * True when a command string is a structurally valid no-network Docker container wrapper:
 * it must contain both `docker run` and `--network=none` or `--network none`.
 * A bare shell command, a `docker inspect`, or a `docker run` without network isolation
 * are all rejected — a regex match on the string alone is not proof of containment.
 */
export function isValidContainmentCmd(cmd: string): boolean {
  const c = cmd.trim()
  if (!c) return false
  const hasDockerRun = /\bdocker\s+run\b/.test(c)
  const hasNoNetwork = /--network[= ]none/.test(c)
  return hasDockerRun && hasNoNetwork
}

/**
 * The FIXED isolation flags of the Docker containment — defined here in code, never from a
 * configurable string. Exported so a test can assert the exact enforced configuration (CP-028 P1:
 * verify the actual container configuration, resource limits and read-only filesystem).
 */
export const DOCKER_CONTAINMENT_FLAGS: readonly string[] = [
  '--rm',
  '--network=none',                       // no network
  '--read-only',                          // read-only root filesystem
  '--tmpfs', '/tmp',                      // writable scratch only here…
  '--tmpfs', '/work/.cache',              // …and here
  '--cap-drop=ALL',                       // drop every Linux capability
  '--security-opt', 'no-new-privileges',  // no privilege escalation
  '--pids-limit=256',                     // process-count limit
  '--memory=2g',                          // memory limit
  '--cpus=2',                             // CPU limit
]

/**
 * Build the EXACT docker argv for running `argv` inside the sandbox against the disposable workspace
 * `cwd`. Pure and exported so a test can assert the structured argument vector (no shell string, the
 * real workspace mounted read-write at /work, node_modules mounted read-only, the fixed isolation
 * flags, a unique container name). `cwd` is passed as a bind-mount ARGUMENT — never interpolated into
 * a shell — so no `$PWD` or shell expansion is involved.
 */
export function dockerRunArgs(containerName: string, cwd: string, argv: string[]): string[] {
  return [
    'run', '--name', containerName,
    ...DOCKER_CONTAINMENT_FLAGS,
    '-v', `${cwd}:/work`,
    '-v', `${SANDBOX_VOLUME}:/work/node_modules:ro`,
    '-w', '/work',
    SANDBOX_IMAGE,
    ...argv,
  ]
}

/**
 * A STRUCTURED, code-built Docker containment runner (CP-027 P1, CP-028 P1). Its isolation flags are
 * fixed in Goga's code — NOT taken from a configurable string — and it runs an ARGUMENT ARRAY with no
 * host shell. The env var only OPTS IN to it; it never supplies the command. The runner is marked
 * `requiresIsolationCheck` so the loop must prove isolation (verifyIsolation) before use.
 *
 * CP-028 P1 — timeout/cancellation terminate the CONTAINER: each run gets a unique `--name`, and on
 * abort or completion the container is explicitly `docker kill`ed, because killing the `docker run`
 * CLIENT (what a timeout does to the child) does NOT by itself stop the container it started.
 */
export function dockerContainment(hostRun: Runner): Containment {
  return {
    enforced: true,
    requiresIsolationCheck: true,
    name: 'docker sandbox (structured argv runner, --network=none)',
    run: async (argv, cwd, ms, signal) => {
      const name = `goga-selfdev-${randomUUID()}`
      const killContainer = () => hostRun('docker', ['kill', name], cwd, 10_000).catch(() => { /* already gone */ })
      const onAbort = () => { void killContainer() }
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        return await hostRun('docker', dockerRunArgs(name, cwd, argv), cwd, ms, signal)
      } finally {
        signal?.removeEventListener('abort', onAbort)
        // Ensure the container is terminated even when the client was killed on timeout (a killed
        // `docker run` client can leave the container running). Harmless no-op if --rm already removed it.
        void killContainer()
      }
    },
  }
}

/**
 * The containment the loop will use, or null when none is available (then the loop stays
 * proposal-only and never executes model code). CP-027 P1: a configurable command STRING is NOT
 * evidence of enforced isolation. Only two sources yield containment:
 *   1. an explicit, in-code `enforced` Containment the app vouches for (a trusted structured runner);
 *   2. the code-built `dockerContainment`, used ONLY when the owner opted in via
 *      GOGA_SELFDEV_SANDBOX_CMD AND a REAL Docker sandbox is actually present (installed, daemon up,
 *      image + volume built — verified by probeDockerSandbox, not by a regex on the string).
 * With neither, there is no containment: honest and fail-closed. The loop additionally proves actual
 * isolation (verifyIsolation) before executing with a `requiresIsolationCheck` runner.
 */
export function resolveContainment(containment: Containment | null | undefined, hostRun: Runner): Containment | null {
  if (containment?.enforced) return containment
  const optedIn = (process.env.GOGA_SELFDEV_SANDBOX_CMD ?? '').trim().length > 0
  if (optedIn) {
    const probe = probeDockerSandbox()
    if (probe.dockerInstalled && probe.daemonRunning && probe.imagePresent && probe.volumePresent) return dockerContainment(hostRun)
  }
  return null
}

/** Evidence, gathered by RUNNING probes inside a containment, that it actually isolates (CP-027 P1). */
export interface IsolationEvidence {
  /** The container could not reach the network (a DNS/connect probe failed). */
  networkBlocked: boolean
  /** Writing outside the work mount failed (read-only root). */
  filesystemRestricted: boolean
  /** No credential-shaped environment variable is visible inside the container. */
  credentialsAbsent: boolean
  /** Process/memory limits are imposed by the structured runner. */
  resourceLimited: boolean
  ok: boolean
  details: string[]
}

/**
 * Obtain ACTUAL isolation evidence by running probes INSIDE the containment (CP-027 P1, CP-028 P1).
 * The probes run against the EXACT disposable workspace `workspaceDir` that candidate validation uses
 * — not an arbitrary '.' — so the evidence describes the real sandbox the loop will execute in. Each
 * probe is a structured ARGUMENT ARRAY (no shell string):
 *   - network must be unreachable (a DNS lookup must FAIL);
 *   - a write outside the /work mount must be refused (read-only root);
 *   - no credential-shaped variable is visible in the container's environment;
 *   - resource limits are READ from the container's own cgroup (pids.max, memory.max) and must be
 *     FINITE — not assumed from the flags, actually observed inside the container.
 * `ok` is true only when every restriction is confirmed. The loop requires `ok` before it will
 * execute generated code with a `requiresIsolationCheck` runner.
 */
export async function verifyIsolation(c: Containment, workspaceDir: string, signal?: AbortSignal): Promise<IsolationEvidence> {
  const details: string[] = []
  const safe = async (argv: string[]) => c.run(argv, workspaceDir, 15_000, signal).catch(() => ({ code: 1, out: 'probe-error' }))
  // Network: the probe exits 0 ONLY when a DNS lookup FAILS (network blocked); reachable → exit 1.
  const net = await safe(['node', '-e', "require('dns').lookup('example.com',(e)=>process.exit(e?0:1))"])
  const networkBlocked = net.code === 0
  details.push(`network ${networkBlocked ? 'blocked' : 'REACHABLE'} (exit ${net.code})`)
  // Filesystem: a write outside the work mount must be refused (read-only root).
  const fsp = await safe(['sh', '-c', 'echo x > /goga-escape 2>/dev/null && echo WRITABLE || echo READONLY'])
  const filesystemRestricted = /READONLY/.test(fsp.out) && !/WRITABLE/.test(fsp.out)
  details.push(`filesystem ${filesystemRestricted ? 'restricted' : 'WRITABLE'}`)
  // Credentials: no secret-shaped variable visible in the container's environment.
  const cred = await safe(['env'])
  const credentialsAbsent = cred.code === 0 && !/(SECRET|TOKEN|API[_-]?KEY|PASSWORD|PASSWD|ALPACA|AWS_)/i.test(cred.out)
  details.push(`credentials ${credentialsAbsent ? 'absent' : 'PRESENT'}`)
  // Resource limits: READ the container's own cgroup v2 limits and confirm they are finite (a real
  // limit is a number; "max" or an unreadable value means NO limit). This observes the actual
  // enforced configuration instead of assuming it from the flags.
  const res = await safe(['sh', '-c', 'cat /sys/fs/cgroup/pids.max 2>/dev/null; echo "|"; cat /sys/fs/cgroup/memory.max 2>/dev/null'])
  const [pidsMax = '', memMax = ''] = res.out.split('|').map(s => s.trim())
  const pidsLimited = /^\d+$/.test(pidsMax)
  const memoryLimited = /^\d+$/.test(memMax)
  const resourceLimited = res.code === 0 && pidsLimited && memoryLimited
  details.push(`resource limits ${resourceLimited ? 'enforced' : 'NOT enforced'} (pids.max=${pidsMax || '?'}, memory.max=${memMax || '?'})`)
  const ok = networkBlocked && filesystemRestricted && credentialsAbsent && resourceLimited
  return { networkBlocked, filesystemRestricted, credentialsAbsent, resourceLimited, ok, details }
}

/** A single missing prerequisite with the exact owner instruction to resolve it. */
export interface HostPrerequisiteStep {
  what: string
  instruction: string
}

/** Read-only diagnostic of the host's Docker, WSL and virtualisation prerequisites (CP-029 P1). */
export interface HostPrerequisiteReport {
  dockerInstalled: boolean
  dockerDaemonRunning: boolean
  wslAvailable: boolean
  virtualizationEnabled: boolean
  /** Every missing or misconfigured prerequisite, in dependency order, with exact owner instructions. */
  missingSteps: HostPrerequisiteStep[]
  /** Human-readable summary of the overall state. */
  summary: string
}

/**
 * Probe the host's Docker, WSL and virtualisation prerequisites using READ-ONLY diagnostics
 * (CP-029 P1). Never installs anything. Returns exact owner instructions for anything missing.
 */
export function probeHostPrerequisites(): HostPrerequisiteReport {
  let dockerInstalled = false
  let dockerDaemonRunning = false
  let wslAvailable = false
  let virtualizationEnabled = false

  try {
    execFileSync('docker', ['--version'], { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'] })
    dockerInstalled = true
  } catch (err) {
    dockerInstalled = (err as NodeJS.ErrnoException)?.code !== 'ENOENT'
  }

  if (dockerInstalled) {
    try {
      execFileSync('docker', ['info'], { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'] })
      dockerDaemonRunning = true
    } catch { /* daemon not running */ }
  }

  // WSL: CP-034 P1 — wsl.exe ships with Windows 10/11 even when WSL is not installed.
  // A bare ENOENT check is insufficient: wsl.exe exists but exits non-zero and prints
  // "not installed" when WSL has never been set up. Use probeWslAvailable() which checks
  // both the exit code and the stdout content.
  wslAvailable = probeWslAvailable()

  // Virtualisation: on Windows, wmic; on Linux, /proc/cpuinfo vmx/svm flags.
  try {
    const out = execFileSync('wmic', ['cpu', 'get', 'VirtualizationFirmwareEnabled'], { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'] })
    virtualizationEnabled = /true/i.test(out)
  } catch {
    try {
      const cpuinfo = fs.readFileSync('/proc/cpuinfo', 'utf8')
      virtualizationEnabled = /\b(vmx|svm)\b/.test(cpuinfo)
    } catch { /* cannot determine */ }
  }

  const missingSteps: HostPrerequisiteStep[] = []
  if (!dockerInstalled) missingSteps.push({
    what: 'Docker Desktop not installed',
    instruction: 'Install Docker Desktop from https://www.docker.com/products/docker-desktop/ then restart your terminal.',
  })
  else if (!dockerDaemonRunning) missingSteps.push({
    what: 'Docker daemon not running',
    instruction: 'Start Docker Desktop and wait for the whale icon to show "Docker Desktop is running".',
  })
  if (!wslAvailable) missingSteps.push({
    what: 'WSL 2 not available',
    instruction: 'Enable WSL 2: run in an elevated PowerShell: wsl --install  (then reboot). Docker Desktop requires WSL 2 on Windows.',
  })
  if (!virtualizationEnabled) missingSteps.push({
    what: 'Hardware virtualisation not enabled',
    instruction: 'Enable Intel VT-x / AMD-V in your BIOS/UEFI firmware settings. Required for Docker Desktop and WSL 2.',
  })

  return buildHostPrerequisiteReport(dockerInstalled, dockerDaemonRunning, wslAvailable, virtualizationEnabled)
}

/**
 * Pure, injectable WSL availability probe — separated so tests can supply a fake runner
 * without touching the real wsl.exe (CP-034 P1). Returns true only when the runner exits 0
 * AND its output does NOT contain "not installed" (the message Windows prints when wsl.exe
 * is present but WSL has never been set up). Falls back to /proc/version on Linux/WSL hosts.
 */
export function probeWslAvailable(
  runner: (args: string[]) => { code: number; out: string } = (args) => {
    try {
      const out = execFileSync('wsl', args, { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'] })
      return { code: 0, out }
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { status?: number; stdout?: string }
      return { code: e.status ?? 1, out: String(e.stdout ?? '') }
    }
  }
): boolean {
  const result = runner(['--status'])
  if (result.code === 0 && !/not installed/i.test(result.out)) return true
  try { return /microsoft/i.test(fs.readFileSync('/proc/version', 'utf8')) } catch { return false }
}

/**
 * Pure builder for HostPrerequisiteReport — separated so tests can call it directly
 * with any combination of booleans (CP-034 P2).
 */
export function buildHostPrerequisiteReport(
  dockerInstalled: boolean, dockerDaemonRunning: boolean,
  wslAvailable: boolean, virtualizationEnabled: boolean
): HostPrerequisiteReport {
  const missingSteps: HostPrerequisiteStep[] = []
  if (!dockerInstalled) missingSteps.push({
    what: 'Docker Desktop not installed',
    instruction: 'Install Docker Desktop from https://www.docker.com/products/docker-desktop/ then restart your terminal.',
  })
  else if (!dockerDaemonRunning) missingSteps.push({
    what: 'Docker daemon not running',
    instruction: 'Start Docker Desktop and wait for the whale icon to show "Docker Desktop is running".',
  })
  if (!wslAvailable) missingSteps.push({
    what: 'WSL 2 not available',
    instruction: 'Enable WSL 2: run in an elevated PowerShell: wsl --install  (then reboot). Docker Desktop requires WSL 2 on Windows.',
  })
  if (!virtualizationEnabled) missingSteps.push({
    what: 'Hardware virtualisation not enabled',
    instruction: 'Enable Intel VT-x / AMD-V in your BIOS/UEFI firmware settings. Required for Docker Desktop and WSL 2.',
  })
  const dockerReady = dockerInstalled && dockerDaemonRunning
  const summary = missingSteps.length === 0
    ? 'Docker is installed and running. All prerequisites met.'
    : dockerReady
      ? `Docker is installed and running, but prerequisites are missing: ${missingSteps.map(s => s.what).join('; ')}.`
      : `Docker prerequisites not met: ${missingSteps.map(s => s.what).join('; ')}.`
  return { dockerInstalled, dockerDaemonRunning, wslAvailable, virtualizationEnabled, missingSteps, summary }
}

/** T-091 readiness vs acceptance — kept SEPARATE (CP-027 P1): a ready sandbox does not imply
 *  acceptance, and acceptance never substitutes for a ready, isolation-verified sandbox. */
export interface T091Readiness {
  sandbox: DockerSandboxStatus
  /** The sandbox prerequisites are present enough to execute (docker+daemon+image+volume). */
  canExecute: boolean
  /** T-091 has been independently accepted (GOGA_SELFDEV_ACCEPTED) — a SEPARATE fact. */
  accepted: boolean
  /** Installable: ready AND accepted. */
  canInstall: boolean
}
export function t091Readiness(): T091Readiness {
  const p = probeDockerSandbox()
  const canExecute = p.dockerInstalled && p.daemonRunning && p.imagePresent && p.volumePresent
  return { sandbox: p.status, canExecute, accepted: p.accepted, canInstall: p.status === 'ready' && p.accepted }
}

/** What a pending, proved change is bound to, for the one shared installation gate. */
export interface PendingBinding {
  runId: string
  patchHash: string
  baselineCommit: string | null
  /** sha256 of the patch bytes currently on disk. */
  onDiskHash: string
  /** The real tree's HEAD right now. */
  currentHead: string | null
  /** True once this change's approval has already been consumed. */
  consumed: boolean
}

/**
 * THE ONE installation gate, used by every route that could write a self-change to the running
 * tree. Returns a refusal string, or null when the install may proceed. Fails CLOSED: a missing
 * token is refused, as are a token for another run, a changed/stale patch hash, a different
 * baseline, a patch whose on-disk bytes were tampered with, a HEAD that moved since the change
 * was proved, and an approval that was already consumed.
 */
export function installRefusal(pending: PendingBinding | null, approval: ApprovalToken | undefined): string | null {
  if (!pending) return 'there is no proved change waiting for approval'
  if (pending.consumed) return 'that approval was already used; start a fresh run for another change'
  if (!approval) return "installing a self-change needs the owner's one-time approval token; it cannot be installed without explicit approval"
  if (approval.runId !== pending.runId) return 'that approval was for a different change'
  if (approval.patchHash !== pending.patchHash) return 'that approval was for an earlier version of the change; it has changed since'
  // Missing or unreadable baseline/HEAD INVALIDATES the approval — fail closed, never skip the check.
  if (!pending.baselineCommit) return 'the baseline this change was proved against is missing or unreadable; the approval cannot be trusted — re-run so it can be proved against a known baseline'
  if (!pending.currentHead) return 'the current Git HEAD cannot be read, so it cannot be confirmed to match the proved baseline; refusing to install'
  if ((approval.baselineCommit ?? null) !== pending.baselineCommit) return 'that approval was given against a different baseline; the code moved since'
  if (pending.onDiskHash !== pending.patchHash) return 'the proved change on disk no longer matches what was approved; refusing to install it'
  if (pending.currentHead !== pending.baselineCommit) return 'the code has changed since this was proved; re-run so it can be proved again against the current code'
  return null
}

/**
 * A path inside root, resolving symlinks on the part that already exists, or a refusal. Defeats a
 * symlinked file or directory inside the copy that points at a protected file or outside the
 * project: the real location of the deepest existing ancestor must still be inside root, and the
 * target's canonical repo-relative path must not be protected.
 */
export function inside(root: string, rel: string): string {
  const base = fs.realpathSync(path.resolve(root))
  const full = path.resolve(base, rel)
  if (full !== base && !full.startsWith(base + path.sep)) throw new Error(`${rel} is outside the project`)
  // Walk up to the deepest existing ancestor and resolve its real path; it must stay inside root.
  let probe = full
  while (probe !== base && !fs.existsSync(probe)) probe = path.dirname(probe)
  if (fs.existsSync(probe)) {
    const real = fs.realpathSync(probe)
    if (real !== base && !real.startsWith(base + path.sep)) throw new Error(`${rel} resolves through a link to outside the project`)
    const relReal = path.relative(base, fs.existsSync(full) ? fs.realpathSync(full) : path.join(real, path.relative(probe, full)))
    if (guardHits([relReal]).length) throw new Error(`${rel} resolves to a protected file`)
  }
  return full
}
