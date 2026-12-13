import { describe, it, expect } from 'vitest'
import { probeWslAvailable, buildHostPrerequisiteReport } from '../evolution/guard'

/**
 * W-03 CP-034 P1 — probeWslAvailable uses exit code + stdout, not just ENOENT.
 * W-03 CP-034 P2 — buildHostPrerequisiteReport is deterministically testable for every
 *                  host configuration without touching the real machine.
 *
 * DEFECT REPRODUCED (CP-034 P1):
 *   On Windows, wsl.exe ships with the OS even when WSL is not installed. The old probe
 *   called execFileSync and only caught ENOENT — so when wsl.exe existed but exited
 *   non-zero with "not installed" in stdout, wslAvailable was set true incorrectly.
 *   The fix: probeWslAvailable checks exit code === 0 AND output does not contain
 *   "not installed".
 */

describe('CP-034 P1 — probeWslAvailable: exit code and stdout both checked', () => {
  it('[DEFECT REPRO] wsl.exe present but exits non-zero → wslAvailable=false', () => {
    // Simulates Windows where wsl.exe exists but WSL is not installed:
    // exit code 1, stdout contains "not installed"
    const result = probeWslAvailable(() => ({
      code: 1,
      out: 'The Windows Subsystem for Linux is not installed.',
    }))
    expect(result).toBe(false)
  })

  it('[DEFECT REPRO] wsl.exe present, exits 0 but stdout says "not installed" → false', () => {
    // Edge case: exit 0 but output still says not installed
    const result = probeWslAvailable(() => ({
      code: 0,
      out: 'The Windows Subsystem for Linux is not installed.',
    }))
    expect(result).toBe(false)
  })

  it('[CONTROL] wsl.exe present, exits 0, no "not installed" in output → true', () => {
    const result = probeWslAvailable(() => ({
      code: 0,
      out: 'Default Distribution: Ubuntu\nDefault Version: 2\n',
    }))
    expect(result).toBe(true)
  })

  it('[CONTROL] wsl.exe absent (ENOENT) → false', () => {
    const result = probeWslAvailable(() => ({ code: 1, out: '' }))
    expect(result).toBe(false)
  })
})

describe('CP-034 P2 — buildHostPrerequisiteReport: deterministic for every host config', () => {
  it('all present → no missingSteps, summary says all met', () => {
    const r = buildHostPrerequisiteReport(true, true, true, true)
    expect(r.missingSteps).toHaveLength(0)
    expect(r.summary).toMatch(/All prerequisites met/)
    expect(r.wslAvailable).toBe(true)
  })

  it('WSL missing → missingSteps includes WSL, summary mentions WSL', () => {
    const r = buildHostPrerequisiteReport(true, true, false, true)
    expect(r.missingSteps.some(s => /WSL/i.test(s.what))).toBe(true)
    expect(r.summary).toMatch(/WSL/i)
  })

  it('virtualisation missing → missingSteps includes it, summary mentions it', () => {
    const r = buildHostPrerequisiteReport(true, true, true, false)
    expect(r.missingSteps.some(s => /virtualisation|virtualization/i.test(s.what))).toBe(true)
    expect(r.summary).toMatch(/virtualisation|virtualization/i)
  })

  it('Docker not installed → missingSteps includes Docker, summary mentions Docker', () => {
    const r = buildHostPrerequisiteReport(false, false, true, true)
    expect(r.missingSteps.some(s => /Docker/i.test(s.what))).toBe(true)
    expect(r.summary).toMatch(/Docker/i)
  })

  it('Docker installed but daemon stopped → missingSteps includes daemon, not install', () => {
    const r = buildHostPrerequisiteReport(true, false, true, true)
    expect(r.missingSteps.some(s => /daemon/i.test(s.what))).toBe(true)
    expect(r.missingSteps.some(s => /not installed/i.test(s.what))).toBe(false)
  })

  it('WSL missing + virtualisation missing → both in missingSteps and summary', () => {
    const r = buildHostPrerequisiteReport(true, true, false, false)
    expect(r.missingSteps).toHaveLength(2)
    expect(r.summary).toMatch(/WSL/i)
    expect(r.summary).toMatch(/virtualisation|virtualization/i)
  })

  it('summary is consistent: every missingStep.what appears in summary', () => {
    const r = buildHostPrerequisiteReport(true, true, false, false)
    for (const step of r.missingSteps) {
      expect(r.summary).toContain(step.what)
    }
  })
})
