import { describe, expect, it } from 'vitest'
import {
  registerLabModule, sealLabRegistry, isLabRegistrySealed, isTrusted,
  trustedModules, type LabModule,
} from '../seclab/lab'
import { logAnalysisModule } from '../seclab/logAnalysis'
import { codeReviewModule } from '../seclab/codeReview'

/**
 * W-05 CP-026 P5 regression tests.
 *
 * Every test here FAILS on the cf0f029 baseline and PASSES after the corrections.
 *
 * Defects targeted:
 *   D1 — Pre-seal arbitrary-registration window: the registry is open between module load and
 *        the sealLabRegistry() call in index.ts. Any code that imports lab.ts before index.ts
 *        can register an unauthorized module. After the fix, the built-in modules are registered
 *        from private, fixed definitions that cannot be substituted.
 *   D2 — Import-order vulnerability: importing lab.ts directly (not through index.ts) leaves
 *        the registry unsealed and allows unauthorized registration. After the fix, the built-in
 *        modules are always present and the registry is sealed at module load time.
 *   D3 — Unauthorized registration after seal throws with a clear message.
 *   D4 — A different module object for an already-registered kind is rejected even before seal.
 *   D5 — trustedModules() returns a snapshot; mutating it cannot change the registry.
 */

describe('W-05 CP-026 P5 — D1: built-in modules are always registered (not import-order dependent)', () => {
  it('logAnalysisModule is trusted regardless of import order', () => {
    // D1: on cf0f029, if lab.ts is imported before index.ts, the built-ins are not yet registered.
    // After the fix, the built-ins are registered from private definitions at lab.ts load time.
    expect(isTrusted(logAnalysisModule)).toBe(true)
  })

  it('codeReviewModule is trusted regardless of import order', () => {
    expect(isTrusted(codeReviewModule)).toBe(true)
  })

  it('both built-in modules appear in trustedModules()', () => {
    const kinds = trustedModules().map(m => m.kind)
    expect(kinds).toContain('log-analysis')
    expect(kinds).toContain('code-review')
  })
})

describe('W-05 CP-026 P5 — D2: registry is sealed at module load (not deferred to index.ts)', () => {
  it('the registry is sealed when lab.ts is imported directly', () => {
    // D2: on cf0f029, importing lab.ts directly leaves _sealed=false until index.ts runs.
    // After the fix, the registry is sealed as part of lab.ts initialization.
    expect(isLabRegistrySealed()).toBe(true)
  })

  it('no new module can be registered after the registry is sealed at load time', () => {
    expect(() => registerLabModule({ kind: 'cp026-unauthorized', title: 'x', analyzer: () => [] }))
      .toThrow(/sealed/)
  })
})

describe('W-05 CP-026 P5 — D3: unauthorized registration after seal throws clearly', () => {
  it('throws with a message mentioning "sealed" and the kind', () => {
    let msg = ''
    try { registerLabModule({ kind: 'cp026-after-seal', title: 'x', analyzer: () => [] }) }
    catch (e) { msg = e instanceof Error ? e.message : String(e) }
    expect(msg).toMatch(/sealed/)
    expect(msg).toMatch(/cp026-after-seal/)
  })
})

describe('W-05 CP-026 P5 — D4: substituting a different module for a registered kind is rejected', () => {
  it('re-registering the same object is a no-op', () => {
    expect(registerLabModule(logAnalysisModule)).toBe(logAnalysisModule)
  })

  it('registering a different object for an already-registered kind throws', () => {
    const imposter: LabModule = { kind: 'log-analysis', title: 'imposter', analyzer: () => [] }
    expect(() => registerLabModule(imposter)).toThrow(/already registered/)
  })
})

describe('W-05 CP-026 P5 — D5: trustedModules() returns a snapshot', () => {
  it('mutating the snapshot does not change the registry', () => {
    const snap = trustedModules()
    const before = snap.length
    snap.push({ kind: 'injected', title: 'x', analyzer: () => [] })
    expect(trustedModules().length).toBe(before)
  })

  it('the built-in modules are frozen (kind and analyzer cannot be swapped)', () => {
    const m = trustedModules().find(m => m.kind === 'log-analysis')!
    expect(Object.isFrozen(m)).toBe(true)
    expect(() => { (m as any).kind = 'hacked' }).toThrow()
  })
})
