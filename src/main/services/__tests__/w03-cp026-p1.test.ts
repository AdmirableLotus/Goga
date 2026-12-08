import { describe, expect, it } from 'vitest'
import { classifyDockerSandbox, resolveContainment, type Containment } from '../evolution/guard'

/**
 * W-03 CP-026 P1 regression tests.
 *
 * Every test here FAILS on the 01b9338 baseline and PASSES after the corrections.
 *
 * Defects targeted:
 *   D1 — classifyDockerSandbox: a nonempty command that is NOT a no-network container wrapper
 *        must never yield status='ready', even when accepted=true.
 *   D2 — classifyDockerSandbox: a regex match on the command string is not proof of containment;
 *        the check must be structural (docker run + --network=none both present).
 *   D3 — resolveContainment: a nonempty GOGA_SELFDEV_SANDBOX_CMD that does NOT pass the
 *        structural containment check must NOT return an enforced Containment.
 *   D4 — resolveContainment: a missing or empty command must return null (proposal-only).
 *   D5 — classifyDockerSandbox: accepted=true with a missing/invalid wrapper must not be 'ready'.
 *   D6 — classifyDockerSandbox: a command that contains 'docker run' but lacks '--network=none'
 *        (or '--network none') must be 'config-invalid', not 'ready'.
 */

const READY_BASE = {
  dockerInstalled: true, daemonRunning: true,
  imagePresent: true, volumePresent: true,
  cmd: 'docker run --rm --network=none goga-selfdev-sandbox:1 bash -c',
  accepted: true,
}

describe('W-03 CP-026 P1 — D1: nonempty command without containment is never ready', () => {
  it('a bare shell command is config-invalid, not ready', () => {
    // D1: on 01b9338 resolveContainment trusts any nonempty cmd; classifyDockerSandbox
    // must reject it as config-invalid before reaching 'ready'.
    const r = classifyDockerSandbox({ ...READY_BASE, cmd: 'bash -c' })
    expect(r.status).toBe('config-invalid')
    expect(r.status).not.toBe('ready')
  })

  it('a node script command is config-invalid, not ready', () => {
    const r = classifyDockerSandbox({ ...READY_BASE, cmd: 'node run-sandbox.js' })
    expect(r.status).toBe('config-invalid')
  })

  it('a powershell command is config-invalid, not ready', () => {
    const r = classifyDockerSandbox({ ...READY_BASE, cmd: 'powershell -Command Start-Process' })
    expect(r.status).toBe('config-invalid')
  })
})

describe('W-03 CP-026 P1 — D2: regex match alone is not proof of containment', () => {
  it('a command containing "docker" but not "docker run" is config-invalid', () => {
    // D2: a command like "docker inspect" matches /docker/ but is not a container wrapper.
    const r = classifyDockerSandbox({ ...READY_BASE, cmd: 'docker inspect goga-selfdev-sandbox:1' })
    expect(r.status).toBe('config-invalid')
    expect(r.configValid).toBe(false)
  })

  it('a command with "docker run" but no --network=none is config-invalid', () => {
    // D6: docker run without network isolation is not a valid containment wrapper.
    const r = classifyDockerSandbox({ ...READY_BASE, cmd: 'docker run --rm goga-selfdev-sandbox:1' })
    expect(r.status).toBe('config-invalid')
    expect(r.configValid).toBe(false)
  })

  it('a command with --network=none but no "docker run" is config-invalid', () => {
    const r = classifyDockerSandbox({ ...READY_BASE, cmd: 'firejail --network=none bash' })
    // firejail is not a docker container — the structural check requires docker run
    expect(r.configValid).toBe(false)
    expect(r.status).toBe('config-invalid')
  })
})

describe('W-03 CP-026 P1 — D3: resolveContainment rejects unsafe commands', () => {
  const noop: import('../evolution/guard').Runner = async () => ({ code: 0, out: '' })

  it('a bare shell command does not produce an enforced Containment', () => {
    // D3: on 01b9338 any nonempty GOGA_SELFDEV_SANDBOX_CMD yields enforced=true.
    // After the fix, only a structurally valid no-network docker wrapper is accepted.
    const orig = process.env.GOGA_SELFDEV_SANDBOX_CMD
    try {
      process.env.GOGA_SELFDEV_SANDBOX_CMD = 'bash -c'
      const c = resolveContainment(null, noop)
      expect(c).toBeNull()
    } finally {
      if (orig === undefined) delete process.env.GOGA_SELFDEV_SANDBOX_CMD
      else process.env.GOGA_SELFDEV_SANDBOX_CMD = orig
    }
  })

  it('a docker run without --network=none does not produce an enforced Containment', () => {
    const orig = process.env.GOGA_SELFDEV_SANDBOX_CMD
    try {
      process.env.GOGA_SELFDEV_SANDBOX_CMD = 'docker run --rm goga-selfdev-sandbox:1'
      const c = resolveContainment(null, noop)
      expect(c).toBeNull()
    } finally {
      if (orig === undefined) delete process.env.GOGA_SELFDEV_SANDBOX_CMD
      else process.env.GOGA_SELFDEV_SANDBOX_CMD = orig
    }
  })

  it('a valid-looking docker string alone is NOT enough — real Docker must be present (superseded by CP-027 P1)', () => {
    // CP-027 P1: a configurable command string is never evidence of enforced isolation. Even a
    // structurally valid `docker run --network=none …` string yields NO containment unless a real
    // Docker sandbox is actually present (installed, daemon up, image + volume). On this host there
    // is no Docker, so resolveContainment returns null (proposal-only) — not an enforced runner.
    const orig = process.env.GOGA_SELFDEV_SANDBOX_CMD
    try {
      process.env.GOGA_SELFDEV_SANDBOX_CMD = 'docker run --rm --network=none goga-selfdev-sandbox:1'
      expect(resolveContainment(null, noop)).toBeNull()
    } finally {
      if (orig === undefined) delete process.env.GOGA_SELFDEV_SANDBOX_CMD
      else process.env.GOGA_SELFDEV_SANDBOX_CMD = orig
    }
  })
})

describe('W-03 CP-026 P1 — D4: empty/missing command returns null from resolveContainment', () => {
  const noop: import('../evolution/guard').Runner = async () => ({ code: 0, out: '' })

  it('no env var → null (proposal-only)', () => {
    const orig = process.env.GOGA_SELFDEV_SANDBOX_CMD
    try {
      delete process.env.GOGA_SELFDEV_SANDBOX_CMD
      expect(resolveContainment(null, noop)).toBeNull()
    } finally {
      if (orig !== undefined) process.env.GOGA_SELFDEV_SANDBOX_CMD = orig
    }
  })

  it('empty string → null', () => {
    const orig = process.env.GOGA_SELFDEV_SANDBOX_CMD
    try {
      process.env.GOGA_SELFDEV_SANDBOX_CMD = '   '
      expect(resolveContainment(null, noop)).toBeNull()
    } finally {
      if (orig === undefined) delete process.env.GOGA_SELFDEV_SANDBOX_CMD
      else process.env.GOGA_SELFDEV_SANDBOX_CMD = orig
    }
  })
})

describe('W-03 CP-026 P1 — D5: accepted=true with invalid wrapper is never ready', () => {
  it('accepted + no-network-wrapper but missing docker run → config-invalid', () => {
    const r = classifyDockerSandbox({ ...READY_BASE, cmd: 'echo run-uncontained', accepted: true })
    expect(r.status).toBe('config-invalid')
    expect(r.status).not.toBe('ready')
  })

  it('accepted + valid wrapper → ready (positive control)', () => {
    const r = classifyDockerSandbox(READY_BASE)
    expect(r.status).toBe('ready')
    expect(r.configValid).toBe(true)
    expect(r.accepted).toBe(true)
  })
})

describe('W-03 CP-026 P1 — D6: --network none (space) is also accepted as valid', () => {
  it('--network none (space-separated) is a valid no-network wrapper', () => {
    const r = classifyDockerSandbox({ ...READY_BASE, cmd: 'docker run --rm --network none goga-selfdev-sandbox:1' })
    expect(r.configValid).toBe(true)
    expect(r.status).toBe('ready')
  })
})
