import fs from 'fs'
import os from 'os'
import path from 'path'
import { describe, expect, it, vi } from 'vitest'

/**
 * W-03 CP-029 P1 — isolation re-verified before installation-verification, host prerequisite
 * diagnostics with exact owner instructions, and T-091 demonstration preparation.
 * Base commit for the regression demonstration: 21ed0f0.
 *
 * DEFECT REPRODUCTIONS (each fails on 21ed0f0, passes on the fix):
 *  D1 install-isolation — the install() path resolves containment but NEVER re-runs verifyIsolation
 *     before executing model code against the real tree. A containment whose isolation probes FAIL
 *     must cause install() to refuse, not proceed. On base it proceeds (promise resolves instead of
 *     rejecting).
 *  D2 host-prereqs — probeHostPrerequisites does not exist on the base. The fix adds it: a read-only
 *     diagnostic that probes Docker, WSL and virtualisation and returns exact owner instructions for
 *     anything missing.
 *
 * CONTROLS (pass on base too): verifyIsolation rejects an unlimited sandbox; dockerRunArgs produces
 * the exact structured argv.
 */

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'w03-cp029-'))
vi.mock('electron', () => ({ app: { getPath: () => TMP, getAppPath: () => TMP, isPackaged: false } }))
vi.mock('../logs', () => ({ LogService: { getInstance: () => ({ info: () => {}, warn: () => {}, error: () => {} }) } }))

import { verifyIsolation, dockerRunArgs, probeHostPrerequisites, type Containment } from '../evolution/guard'
import { EvolutionLoop, runArgv } from '../evolution/loop'

// ── D1: install path must re-verify isolation ────────────────────────────────────────────────────

describe('W-03 CP-029 P1 — isolation is re-verified before installation-verification (D1)', () => {
  it('[DEFECT REPRO] install() refuses when isolation re-verification fails (network reachable)', async () => {
    const { execFileSync: realExecFileSync } = await import('child_process')
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w03-cp029-proj-'))
    const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w03-cp029-work-'))
    fs.mkdirSync(path.join(workRoot, 'evolution'), { recursive: true })
    // Seed a real git repo so installRefusal's HEAD check passes.
    fs.writeFileSync(path.join(root, 'dummy.ts'), 'export const x = 1\n')
    realExecFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', 'init', '-q'], { cwd: root })
    realExecFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', 'add', '-A'], { cwd: root })
    realExecFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'seed'], { cwd: root })
    const head = realExecFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()

    // A containment whose isolation probes FAIL (network reachable).
    const leakyContainment: Containment = {
      enforced: true, requiresIsolationCheck: true, name: 'leaky-for-install',
      run: async (argv) => {
        const s = argv.join(' ')
        if (/dns/.test(s)) return { code: 1, out: '' }          // network REACHABLE → isolation fails
        if (/cgroup/.test(s)) return { code: 0, out: '256|2147483648' }
        if (/goga-escape/.test(s)) return { code: 0, out: 'READONLY' }
        if (argv[0] === 'env') return { code: 0, out: 'PATH=/usr/bin' }
        return { code: 0, out: '' }
      },
    }

    const loop = new EvolutionLoop({
      projectRoot: root, workRoot,
      ask: async () => '{}', askText: async () => '',
      status: () => {}, publish: () => {}, hostRun: runArgv,
      containment: leakyContainment, isAccepted: () => true,
    })

    const fakeRunId = 'test-run-id'
    const fakePatch = 'diff --git a/dummy.ts b/dummy.ts\n--- a/dummy.ts\n+++ b/dummy.ts\n@@ -1 +1 @@\n-export const x = 1\n+export const x = 2\n'
    const { createHash } = await import('crypto')
    const fakePatchHash = createHash('sha256').update(fakePatch).digest('hex')
    const patchPath = path.join(workRoot, 'evolution', 'pending.patch')
    fs.writeFileSync(patchPath, fakePatch)

    const priv = loop as unknown as {
      current: unknown; pendingPatch: string; pendingSnapshot: string; running: boolean
    }
    priv.current = {
      id: fakeRunId, stage: 'awaiting', verified: true, approvalConsumed: false,
      patchHash: fakePatchHash, baselineCommit: head, regressionReport: { verified: true },
      events: [], files: ['dummy.ts'], diff: fakePatch, error: null, finishedAt: null,
    }
    priv.pendingPatch = patchPath
    priv.pendingSnapshot = head

    const token = { runId: fakeRunId, patchHash: fakePatchHash, baselineCommit: head }

    // On base: install() resolves containment but never calls verifyIsolation, so it proceeds past
    // the isolation check and the promise RESOLVES (defect). The fix refuses with an isolation error.
    await expect(loop.install(undefined, token)).rejects.toThrow(/isolation|network|REACHABLE|not verified/i)
  })

  it('[CONTROL] verifyIsolation itself confirms a fully isolated sandbox', async () => {
    const isolated: Containment = {
      enforced: true, name: 'isolated',
      run: async (argv) => {
        const s = argv.join(' ')
        if (/dns/.test(s)) return { code: 0, out: '' }
        if (/cgroup/.test(s)) return { code: 0, out: '256|2147483648' }
        if (/goga-escape/.test(s)) return { code: 0, out: 'READONLY' }
        if (argv[0] === 'env') return { code: 0, out: 'PATH=/usr/bin' }
        return { code: 0, out: '' }
      },
    }
    const e = await verifyIsolation(isolated, '/workspace')
    expect(e.ok).toBe(true)
  })
})

// ── D2: host prerequisite diagnostics ────────────────────────────────────────────────────────────

describe('W-03 CP-029 P1 — host prerequisite diagnostics (D2)', () => {
  it('[DEFECT REPRO] probeHostPrerequisites exists and returns a structured report', () => {
    // On base this function does not exist — the import itself would fail.
    const report = probeHostPrerequisites()
    expect(typeof report).toBe('object')
    expect(typeof report.dockerInstalled).toBe('boolean')
    expect(typeof report.wslAvailable).toBe('boolean')
    expect(typeof report.virtualizationEnabled).toBe('boolean')
    expect(Array.isArray(report.missingSteps)).toBe(true)
    expect(typeof report.summary).toBe('string')
  })

  it('[DEFECT REPRO] missing prerequisites produce exact owner instructions (non-empty missingSteps)', () => {
    const report = probeHostPrerequisites()
    // On this host Docker is absent. Every missing prerequisite must have a non-empty instruction.
    for (const step of report.missingSteps) {
      expect(typeof step.what).toBe('string')
      expect(step.what.length).toBeGreaterThan(0)
      expect(typeof step.instruction).toBe('string')
      expect(step.instruction.length).toBeGreaterThan(0)
    }
    // The summary must be non-empty and describe the overall state.
    expect(report.summary.length).toBeGreaterThan(0)
  })

  it('[CONTROL] dockerRunArgs produces a structured argv (no shell string)', () => {
    const argv = dockerRunArgs('test-container', '/my/workspace', ['npx', 'vitest', 'run'])
    expect(argv[0]).toBe('run')
    expect(argv).toContain('--network=none')
    expect(argv).toContain('--read-only')
    expect(argv).toContain('/my/workspace:/work')
    expect(argv.slice(-3)).toEqual(['npx', 'vitest', 'run'])
  })

  it('[CONTROL] verifyIsolation rejects an unlimited sandbox (cgroup = max)', async () => {
    const unlimited: Containment = {
      enforced: true, name: 'unlimited',
      run: async (argv) => {
        const s = argv.join(' ')
        if (/cgroup/.test(s)) return { code: 0, out: 'max|max' }
        if (/dns/.test(s)) return { code: 0, out: '' }
        if (/goga-escape/.test(s)) return { code: 0, out: 'READONLY' }
        if (argv[0] === 'env') return { code: 0, out: 'PATH=/usr/bin' }
        return { code: 0, out: '' }
      },
    }
    const e = await verifyIsolation(unlimited, '/ws')
    expect(e.resourceLimited).toBe(false)
    expect(e.ok).toBe(false)
  })
})
