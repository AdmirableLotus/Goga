# Goga Master Tracker — evidence mapping

This file maps each checkpoint requirement to its implementation, its tests, and the evidence they
produce. It was created at CP-088; earlier checkpoints are recorded in their own engineering
documents and commit messages, not here.

## Standing constraints (verified at CP-089)

| Constraint | Status | How verified |
|---|---|---|
| W-01 risk-state baseline preserved at `760763f` | Preserved | `feature/risk-state-hardening` and `origin/feature/risk-state-hardening` both at `760763f` (checked at CP-089); CP-088 and CP-089 touch no trading code |
| `GOGA_SELFDEV_ACCEPTED` unset | Unset | Checked in the CP-088 and CP-089 shell environments (bash and PowerShell); not set by any change |
| No broker execution, real-money trading, external scanning, uncontained model-code execution, automatic self-installation, deployment, or merge to main | Respected | CP-088 and CP-089 changes are limited to `maclab/`, its tests, docs, `scripts/copy-rtl-assets.js` and the `build:main` script; the only tools run were local Icarus Verilog and Yosys, on local RTL |

## W-07 CP-089 — clock-stepped trace verification, genuine overflow, packaged reproduction

Branch `feature/w07-goga-mac`, base `c96e77f`, harness `0.37.0`, manifest `cp088-1` (unchanged),
cycle model `cp089-1`. Acceptance record:
[W07-goga-mac-hardware.md](W07-goga-mac-hardware.md) (CP-089 section).

**Overall: ACCEPTED on this host for the stated scope.** All seven sections are `PASSED`, and the
evidence reproduces from the source tree and from `dist/`. **FPGA readiness: NOT READY**, because
two RTL design findings are open (see below).

| Req | Requirement | Implementation (`src/main/services/maclab/`) | Tests (`src/main/services/__tests__/`) | Evidence |
|---|---|---|---|---|
| P1 | Clock-stepped SW model vs RTL event trace | `csdbcycle.ts` `CsDbCycleModel`, `buildCsDbTracePlan`, `verifyTraceOutput`; `rtl/csdb_trace_tb.sv`; `runCsDbTraceVerification` (`hardware.ts`) | `w07-cp089.test.ts` "SW cycle model", "strict trace-output verifier" (12 tamper cases), "every field of every cycle" | 6/6 configs RTL and GL, 0 mismatched cycles; 4×4: 332 cycles, 6640 fields |
| P1 | Events measured from the hardware trace | `countTraceEvents` on the parsed simulator trace; must equal the model's counts | "all six manifest configurations match…" | 4×4: 97 weight wr, 24 act wr, 28 switches, 109 compute, 27 completions, 100 rows acked, 61 overlap |
| P1 | Back-pressure, partial ack, premature start, reset mid-compute, retain/reuse, stale reload | Driver segments in `buildCsDbTracePlan` | "plan exercises every segment, both hazards…" (6 configs) | — |
| P1 | GL trace bound to the GL equivalence netlist | `HardwareAcceptance.traceNetlistBinding` | "full evidence is accepted, the GL trace is bound…" | 6/6 bound |
| P1 | Comparison is sensitive to control behaviour | — | "MUTATION: closing the switch-before-output_valid window…" | Mutated RTL FAILS |
| P2 | Genuine INT32 overflow and saturation | `buildOverflowPlan` (BigInt), `runOverflowOnCycleModel`, `rtl/csdb_overflow_tb.sv`, `runCsDbOverflowVerification` | "genuine INT32 overflow on the RTL", "MUTATION: a MAC that ignores SATURATE…" | 66 200 retained runs, 463 409 edges, 4 accumulators crossed; saturate holds ±INT32 limits |
| P2 | Gate-level overflow | `runCsDbOverflowVerification('gl')`, `buildHardwareEvidence({ glOverflow: true })` | `w07-cp089-gl-overflow.slow.test.ts` (`GOGA_SLOW_HW=1`) | Extended, opt-in; reported in `extended.overflowGl` |
| P3 | Malformed duplicate key lines rejected | `verifyVecTbOutput` strict key counting (`hwmanifest.ts`) | regression D5 | — |
| P3 | Stored measurements re-derived from preserved logs | `vecRunInconsistencies`, `vecAcceptanceInconsistencies`, `traceRunInconsistencies`, `overflowRunInconsistencies` | regression D6; tamper cases in `w07-cp089.test.ts` | Altered values → `INCONSISTENT` |
| P3 | Prefixed error tokens detected | Error-token pattern in `csdbcycle.ts` / `hwmanifest.ts` | "TRACE_ERROR / OVF_ERROR … are rejected" | — |
| P4 | Legacy CP-072 / CP-081 runners verified exactly | `runRtlDoubleBufferVectorComparison` → `runVecRtlMultiDim`; `runRtlCsDbGlComparison` → `runRtlCsDbGlMultiDim` | regression D1–D4; CP-072/CP-081 tests unchanged and passing | — |
| P4 | Packaged reproduction | `reproduceHardwareEvidence(e, { rtlDir })`, `CP089_REQUIRED_RTL_FILES`; `scripts/copy-rtl-assets.js` in `build:main` | regression D7, D8 | `dist/` build reproduces with no `rtlDir` (36.6 s) |
| P5 | Regression tests at `c96e77f` written before the fix | `w07-cp089-regression.test.ts` | — | At `c96e77f`: 15 failed / 3 passed (18). After: 18/18 |
| P5 | Full suite, both typechecks, build | — | — | See the CP-089 commit message for the final counts; both `tsc --noEmit` clean; `npm run build` exit 0 |

### Open design findings (block FPGA implementation)

- **SWITCH-BEFORE-OUTPUT-VALID** (6/6 configs): a start in the cycle after DONE is accepted before
  `output_valid` registers. The results are orphaned and the pipeline deadlocks.
- **STALE-READY** (6/6 configs): loaded flags never clear, so a start is accepted after a partial
  reload, or after no reload.
- The DUT is unchanged in CP-089. Fixing it is a separate checkpoint and requires all evidence to be
  re-run.

### CP-088 open items: status

- Reproduction from `dist/`: **closed** (P4).
- Legacy CP-072 / CP-081 runners: **closed** (P4).
- Saturate configs never saturating: **closed** (P2).
- Pending independent review; not merged.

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
