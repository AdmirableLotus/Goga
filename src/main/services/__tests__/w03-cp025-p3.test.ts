import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'
import { describe, expect, it } from 'vitest'
import { classifyDockerSandbox, probeDockerSandbox } from '../evolution/guard'

/**
 * W-03 CP-025 P3: the sandbox setup command must be eval-safe (unquoted substitution must still set
 * the variable), each Docker/image/volume/config/acceptance prerequisite is distinguished, and
 * T-091 can never be "ready" without BOTH enforced OS containment and recorded acceptance.
 */

const SCRIPT = path.join(__dirname, '../../../../scripts/selfdev-sandbox.sh')
let bashOk = false
try { execFileSync('bash', ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] }); bashOk = true } catch { bashOk = false }
const withBash = bashOk ? it : it.skip

describe('W-03 CP-025 P3 — sandbox setup command is eval-safe (defect 1)', () => {
  it('print emits ONLY the export line on stdout (no leading # comment)', () => {
    // Structural guarantee: the print case routes human notes to stderr and echoes just the export.
    const src = fs.readFileSync(SCRIPT, 'utf8')
    const printCase = src.slice(src.indexOf('print)'), src.indexOf(';;', src.indexOf('print)')))
    expect(printCase).toMatch(/\}\s*>&2/)                                   // comments grouped to stderr
    // The export echo goes to STDOUT (it is not redirected to stderr).
    const exportLine = printCase.split('\n').find(l => l.includes('echo "export GOGA_SELFDEV_SANDBOX_CMD='))!
    expect(exportLine).toBeTruthy()
    expect(exportLine).not.toMatch(/>&2/)
    // Every bare `# …` comment line that is echoed sits inside the `{ … } >&2` group, before the export.
    expect(printCase.indexOf('} >&2')).toBeLessThan(printCase.indexOf('echo "export'))
  })

  withBash('unquoted `eval $(... print)` still sets GOGA_SELFDEV_SANDBOX_CMD', () => {
    const stdout = execFileSync('bash', [SCRIPT, 'print'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    expect(stdout.trim().split('\n')).toHaveLength(1)                       // exactly one line on stdout
    expect(stdout.trim().startsWith('export GOGA_SELFDEV_SANDBOX_CMD=')).toBe(true)
    // Simulate UNQUOTED command substitution (newlines → spaces) and confirm the var is still set.
    const got = execFileSync('bash', ['-c', `eval $(bash "${SCRIPT}" print 2>/dev/null); printf '%s' "$GOGA_SELFDEV_SANDBOX_CMD"`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    expect(got).toMatch(/docker run .*--network=none/)
  })
})

describe('W-03 CP-025 P3 — each prerequisite state is distinguished (defects 2, 3)', () => {
  const ready = { dockerInstalled: true, daemonRunning: true, imagePresent: true, volumePresent: true, cmd: 'docker run --rm --network=none img', accepted: true }

  it('docker not installed vs daemon stopped are DISTINCT', () => {
    expect(classifyDockerSandbox({ ...ready, dockerInstalled: false, daemonRunning: false }).status).toBe('docker-not-installed')
    expect(classifyDockerSandbox({ ...ready, dockerInstalled: true, daemonRunning: false }).status).toBe('docker-daemon-stopped')
  })

  it('missing image vs missing volume are DISTINCT', () => {
    expect(classifyDockerSandbox({ ...ready, imagePresent: false }).status).toBe('image-missing')
    expect(classifyDockerSandbox({ ...ready, imagePresent: true, volumePresent: false }).status).toBe('volume-missing')
  })

  it('missing config vs invalid config are DISTINCT', () => {
    expect(classifyDockerSandbox({ ...ready, cmd: '' }).status).toBe('config-missing')
    const invalid = classifyDockerSandbox({ ...ready, cmd: 'bash -c "npx vitest"' })   // no container, no --network=none
    expect(invalid.status).toBe('config-invalid')
    expect(invalid.configValid).toBe(false)
    expect(classifyDockerSandbox({ ...ready, cmd: 'docker run img' }).status).toBe('config-invalid')  // runs a container but WITH network
  })

  it('not accepted vs ready are DISTINCT, and each state carries a concrete next step', () => {
    expect(classifyDockerSandbox({ ...ready, accepted: false }).status).toBe('not-accepted')
    const r = classifyDockerSandbox(ready)
    expect(r.status).toBe('ready')
    expect(r.nextStep).toBeNull()
    for (const bad of ['docker-not-installed', 'config-invalid', 'not-accepted'] as const) {
      const p = classifyDockerSandbox({ ...ready, ...(bad === 'docker-not-installed' ? { dockerInstalled: false } : bad === 'config-invalid' ? { cmd: 'echo x' } : { accepted: false }) })
      expect(p.nextStep && p.nextStep.length).toBeGreaterThan(0)
    }
  })
})

describe('W-03 CP-025 P3 — T-091 cannot be ready without containment AND acceptance (defects 4,5,6)', () => {
  it('ready requires a valid no-network wrapper AND acceptance', () => {
    // Enforced containment present but not accepted → not installable.
    expect(classifyDockerSandbox({ dockerInstalled: true, daemonRunning: true, imagePresent: true, volumePresent: true, cmd: 'docker run --rm --network=none img', accepted: false }).status).toBe('not-accepted')
    // Accepted but no real containment wrapper → still not ready (config-invalid comes first).
    expect(classifyDockerSandbox({ dockerInstalled: true, daemonRunning: true, imagePresent: true, volumePresent: true, cmd: 'echo run-uncontained', accepted: true }).status).toBe('config-invalid')
  })

  it('on THIS host the probe reports an honest blocker and acceptance is unset', () => {
    const probe = probeDockerSandbox()
    expect(probe.status).not.toBe('ready')          // no Docker here → not ready
    expect(probe.accepted).toBe(false)              // GOGA_SELFDEV_ACCEPTED stays unset
    expect((process.env.GOGA_SELFDEV_ACCEPTED ?? '').trim()).not.toBe('1')
    expect(probe.nextStep).toBeTruthy()
  })
})
