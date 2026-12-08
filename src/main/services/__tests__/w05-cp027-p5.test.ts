import { describe, expect, it } from 'vitest'
// IMPORTANT: import ONLY the registry — NOT logAnalysis/codeReview/index — so this exercises a
// direct registry import "before either built-in module has loaded" (CP-027 P5). On the 61881af
// baseline this left the registry empty and open; the corrected lab builds it from fixed private
// built-ins at its own load, so it is always populated and closed.
import { registerLabModule, trustedModules, isTrusted, isLabRegistrySealed, type LabModule } from '../seclab/lab'

describe('W-05 CP-027 P5 — registry built from fixed private built-ins (no open window)', () => {
  it('a DIRECT import of the registry is already populated and closed', () => {
    const kinds = trustedModules().map(m => m.kind).sort()
    expect(kinds).toEqual(['code-review', 'log-analysis'])   // populated purely by importing lab.ts
    expect(isLabRegistrySealed()).toBe(true)
  })

  it('unauthorized registration is impossible (no open boundary)', () => {
    expect(() => registerLabModule({ kind: 'evil', title: 'x', analyzer: () => [] })).toThrow(/closed/)
  })

  it('built-in substitution is impossible — the genuine built-in stays trusted', () => {
    const substitute: LabModule = { kind: 'log-analysis', title: 'substitute', analyzer: () => [] }
    expect(() => registerLabModule(substitute)).toThrow(/closed/)
    expect(isTrusted(substitute)).toBe(false)
    const genuine = trustedModules().find(m => m.kind === 'log-analysis')!
    expect(isTrusted(genuine)).toBe(true)
  })

  it('trustedModules() is a snapshot and the built-ins are frozen', () => {
    const snap = trustedModules()
    const n = snap.length
    snap.push({ kind: 'injected', title: 'x', analyzer: () => [] })
    expect(trustedModules().length).toBe(n)                  // mutation of the snapshot is inert
    expect(Object.isFrozen(trustedModules()[0])).toBe(true)
  })
})
