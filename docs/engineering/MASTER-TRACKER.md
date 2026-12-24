# Goga Master Tracker — evidence mapping

This file maps each checkpoint requirement to its implementation, its tests, and the evidence they
produce. It was created at CP-088; earlier checkpoints are recorded in their own engineering
documents and commit messages, not here.

## Standing constraints (verified at CP-088)

| Constraint | Status | How verified |
|---|---|---|
| W-01 risk-state baseline preserved at `760763f` | Preserved | Commit present on `feature/risk-state-hardening` and its remote; CP-088 touches no trading code |
| `GOGA_SELFDEV_ACCEPTED` unset | Unset | Checked in the CP-088 shell environment; not set by any CP-088 change |
| No broker execution, real-money trading, external scanning, uncontained model-code execution, automatic self-installation, deployment, or merge to main | Respected | CP-088 changes are limited to `maclab/`, its tests and docs; the only tools run were local Icarus Verilog and Yosys, on local RTL |

## W-07 CP-088 — hardware evidence acceptance and fabrication prevention

Branch `feature/w07-goga-mac`, base `15535a2`, harness `0.36.0`, manifest `cp088-1`.
Acceptance record: [W07-goga-mac-hardware.md](W07-goga-mac-hardware.md) (CP-088 section).

**Overall: ACCEPTED on this host for the stated scope** (SW reference ↔ RTL ↔ gate-level simulation
equivalence, plus generic Yosys synthesis, for the six manifest configurations). Silicon, timing,
power and area are **not** claimed.

| Req | Requirement | Implementation (`src/main/services/maclab/`) | Tests (`src/main/services/__tests__/`) | Evidence |
|---|---|---|---|---|
| P1 | Fix the actual RTL and GL runners, not only their not-run stubs | `runRtlDoubleBufferMultiDim`, `runRtlCsDbMultiDim` → shared `runVecRtlMultiDim`; `runRtlCsDbGlMultiDim`; `runRtlCsDbGlSynth` (`hardware.ts`) | `w07-cp088.test.ts` "genuine RTL multi-dim", "genuine synthesis + gate-level" | All six configs execute in all four runners |
| P1 | `allPassed=true` only when every expected config executed and passed | `aggregateHwRuns` (`hwmanifest.ts`) | `w07-cp088.test.ts` "P1 aggregate is derived from run records" (13 cases) | `w07-cp088-blocked.test.ts` 5/5; regression D1 |
| P1 | Reject empty, incomplete, duplicate, blocked and inconsistent collections | `screenConfigs`, `aggregateHwRuns` statuses `EMPTY`, `INCOMPLETE`, `INCONSISTENT`, `BLOCKED`, `FAILED` | regression D1, D2, D3; blocked suite | Before the fix at `15535a2`: failing; after: passing |
| P1 | Aggregate status derived from run records | `aggregateHwRuns`, `checkStoredAggregate`; `reproduceMultiDimSection` re-derives | "stored aggregate that does not derive…", "legacy shape…" | `reproduceHardwareEvidence` rejects assigned aggregates |
| P2 | Deep-frozen six-config manifest | `HW_REQUIRED_CONFIGS` (`deepFreeze`), `verifyManifestIntegrity`; `CSDB_GL_SYNTH_EXPECTED_CONFIGS` is the same object | regression D8; "P2 authoritative manifest" | `Object.isFrozen` is true on the array and on every entry |
| P2 | Validate every dimension and arithmetic mode | `validateHwConfig`, `validateRunData` | `it.each` invalid configs; regression D3 | — |
| P2 | Reproduction uses the complete manifest, not the stored configs | `reproduceMultiDimSection`, `reproduceCsDbGlSynthEvidence` re-run `HW_REQUIRED_CONFIGS` / `manifestConfigsWithRuns()` | regression D6, D7; "dropping a config…"; CP-085 tests updated | Partial stored evidence never reproduces as acceptance |
| P2 | Partial diagnostic runs kept separate from acceptance | `HwAggregate.scope` (`'acceptance'` vs `'diagnostic'`) | "a partial (diagnostic) run stays separate…"; CP-079/082/083/084 tests updated | — |
| P3 | Exact run counts, row comparisons, dimensions, mode, values, overflow flags | `verifyVecTbOutput`, `referenceRowOutputs`; testbench `ROW_RESULT` lines | "P3 verifyVecTbOutput" (14 cases); "every run verifies every row value…" | 6 configs × 7 runs; 126 rows per section verified |
| P3 | Reject misleading or incomplete PASS messages | Exactly one PASS summary; stray PASS tokens rejected | regression D4, D5 (tampered testbenches) | Before the fix: the fake testbenches were accepted; after: rejected |
| P3 | Measured clock events, not timing constants | `CLOCK_EDGES` / `FREE_CYC` / `RUN_TIMING` in `double_buffer_vec_tb.sv` and the generated GL testbench; never defaulted | "timing is measured…", "measured clock edges scale…" | Testbench edges = DUT `free_cyc` (88 / 79 / 69) |
| P4 | Execute all six configs with the installed Icarus Verilog and Yosys | `buildHardwareEvidence({ runSimulation: true })` wired to the manifest | "CP-088 full hardware evidence acceptance (runSimulation)" | `hardwareAcceptance.accepted = true`, no blockers |
| P4 | Require successful structural checks | `assessYosysSynth` (exit 0, cells > 0, `check -assert` 0 problems), applied to synthesis and to GL simulation | "GL synthesis: all six VERIFIED…" | Cells 8535 / 4393 / 5779 / 8839 / 4545 / 6007 |
| P4 | GL simulation uses the exact synthesized netlist covered by the evidence | Shared `buildCsDbGlSynthScript`; `compiledNetlistHash` re-hashed before compile; `evaluateHardwareAcceptance.netlistBinding` | "GL simulation used exactly the netlist…", "acceptance breaks when one GL netlist hash…" | Synth hash = GL hash = compiled hash for 6/6 |
| P4 | Bind sources, parameters, scripts, netlist hashes and stable fields into fingerprints | `computeMultiDimRtlFingerprint`, `computeCsDbGlMultiDimFingerprint`, `computeCsDbGlSynthFingerprint`, `computeHardwareFingerprint` | "section fingerprint binds stable result fields", "GL fingerprint binds netlist hashes…" | `yosysVersion` binds `0.71+245 (git sha1 db1aa28dd)` |
| P4 | Logs and their hashes preserved separately from deterministic results | `simLog`/`simLogHash`, `synthLog`/`synthLogHash`, excluded from fingerprints; hash checked against log | "logs are preserved…", "synthesis fingerprint excludes the log" | — |
| P5 | Regression tests demonstrating the defects at `15535a2`, written before the fix | `w07-cp088-regression.test.ts`, `w07-cp088-blocked.test.ts` (baseline APIs only) | — | At `15535a2`: 24 failed / 4 passed (28). After: 28/28 |
| P5 | Targeted tests, full Vitest suite, both typechecks, build | — | — | Full suite 186 files, 4048/4048 passed; both `tsc --noEmit` clean; `npm run build` exit 0 |

### Open items (not blockers for the stated scope)

- Reproduction from `dist/`: `reproduceHardwareEvidence` has no `rtlDir` argument and the RTL is
  not copied to the build output. This predates CP-088.
- `runRtlDoubleBufferVectorComparison` (CP-072) and `runRtlCsDbGlComparison` (CP-081) are
  single-config runners without the exact row/timing gate.
- The saturate configs never hit a saturating event in a single tile.
- Pending independent review; not merged.
