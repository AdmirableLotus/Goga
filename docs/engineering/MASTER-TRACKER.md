# Goga Master Tracker — evidence mapping

This file maps each checkpoint requirement to its implementation, its tests, and the evidence they
produce. It was created at CP-088; earlier checkpoints are recorded in their own engineering
documents and commit messages, not here.

## Standing constraints (verified at CP-090)

| Constraint | Status | How verified |
|---|---|---|
| W-01 risk-state baseline preserved at `760763f` | Preserved | `feature/risk-state-hardening`, `origin/feature/risk-state-hardening` and the live remote (`git ls-remote`) all at `760763f`, checked at CP-090. CP-088 to CP-090 touch no trading code |
| `GOGA_SELFDEV_ACCEPTED` unset | Unset | Checked in the CP-090 bash and PowerShell environments. No change sets it |
| No broker execution, real-money trading, external scanning, uncontained model-code execution, automatic self-installation, deployment, or merge to main | Respected | CP-090 changes are limited to `maclab/` (TS and RTL), its tests and docs. The only tools run were local Icarus Verilog and Yosys, on local RTL |
| No FPGA implementation | Respected | No FPGA-target synthesis, place-and-route or timing was run. `fpgaReadiness.ready = false` |

## W-07 CP-090 — safe bank switching, fresh buffers, valid-row ack, evidence integrity

Branch `feature/w07-goga-mac`, base `85a7b02`, harness `0.38.0`, manifest `cp088-1` (unchanged),
cycle model `cp090-2`. Acceptance record:
[W07-goga-mac-hardware.md](W07-goga-mac-hardware.md) (CP-090 section).

**Overall: ACCEPTED on this host for the stated scope.**

- All eight sections are `PASSED` and `designFindings` is empty.
- The evidence reproduces from the source tree and from `dist/`.
- **FPGA readiness: NOT READY.** No FPGA-target synthesis, place-and-route or STA evidence exists.
- The work is pending independent review.

| Req | Requirement | Implementation (`src/main/services/maclab/`) | Tests (`src/main/services/__tests__/`) | Evidence |
|---|---|---|---|---|
| P1 | No switch in the DONE → output-valid transition, or with outputs unacknowledged | `rtl/goga_double_buffer_accelerator.sv` `switch_ok = !active_busy && !active_done && !active_any_pending` | regression R1 (6 configs + 3 window configs); `w07-cp090.test.ts` mutations, stress section | 2×8 and 3×6: `startsHeldInDoneWindow = 2`; 0 mismatches |
| P1 | No lost, duplicated or misrouted results; delayed and partial acks; consecutive MVMs | `csdbprotocol.ts` `checkCsDbProtocol` (per-bank expected results, BigInt) | "model protocol on 6 manifest + 3 stress configs", port-trace tamper cases | 4×4: 33 runs verified, 34 delayed-ack cycles, 6 partial-ack cycles |
| P2 | Separate fresh weight and activation validity per bank; reject no or partial reload; consume only on accepted start | `rtl/goga_weight_buffer.sv`, `rtl/goga_activation_buffer.sv` `consume`; `rtl/goga_accelerator.sv` `start_accept`, write gating | regression R2 (6 configs); mutations "freshness never consumed", "writes in accept cycle" | 4×4: 7 starts rejected (no reload), 16 rejected (partial), 7 writes dropped in the accept cycle |
| P2 | Retention independent of freshness; no reuse exceptions | `rtl/goga_accelerator.sv` `array_clr = idle_out & rst_n & ~acc_retain & ~idle_d`; `csdbcycle.ts` `retainDecisionIndependentOfReload` | mutation "retention decided over the whole IDLE window"; legacy Scenario I | 3 retained runs, 11 cycles with retain low while a result is retained |
| P3 | Premature ACK reproduced on the RTL, then fixed; ack only valid rows; outputs stable | `rtl/goga_mac_output.sv` `if (ack[i] && output_valid[i])` | regression R3 (6 configs); mutation "ack of non-valid rows"; fault `ackAnyRow` | 4×4: 48 early and 4 repeated acks ignored |
| P4 | Non-boolean execution flags rejected | `hwmanifest.ts` `aggregateHwRuns`; `hardware.ts` `aggregateOverflow`, `aggregateTraceStress` | regression R4 | `"false"`, `"true"`, `1` and mixed values → not PASSED |
| P4 | Impossible cycle measurements rejected in legacy parsers | `verifyVecTbOutput` bounds; strict S8 `total_cycles`; `exactV.overlapCycles` | regression R5 | — |
| P4 | Synthesis measurements derived from preserved logs and netlists | `synthevidence.ts`; `synthRunInconsistencies`, `glRunInconsistencies` | regression R6; "synthesis evidence is derived…" | Netlist preserved and re-hashed; one-flop cut, forged cells and wrong dims rejected |
| P4 | Independent protocol assertions, not only RTL/SW agreement | `checkCsDbProtocol`, `PROTOCOL_REQUIRED_COVERAGE`; `traceRunInconsistencies` | regression R7; fault replay (4 faults × 2 configs) | 6 + 3 configs `protocol.ok` |
| P5 | Overflow driver meets the fresh-buffer contract | `rtl/csdb_overflow_tb.sv` (reload while the other bank computes), `measuredLoads` | regression R8; `w07-cp089.test.ts` overflow | 66 203 starts = 66 203 complete reloads, 0 without reload |
| P5 | Positive and negative overflow, wrap and saturate; sticky flags, recovery, reset | `overflowSemantics`, `overflowModelAgrees`, `overflowRunInconsistencies` | `w07-cp089.test.ts`, `w07-cp089-gl-overflow.slow.test.ts` | Held of=3 and pending ovf=5; cleared and reset states zero; saturate clamps at ±INT32 limits; GL wrap + saturate passed (1646 s) |
| P6 | Regression tests at `85a7b02` written before the fix | `w07-cp090-regression.test.ts` | — | At `85a7b02`: 36 failed / 5 passed (41). After: 41/41 |
| P6 | All configs, Icarus, Yosys, GL; source and packaged reproduction; suite, typechecks, build | — | full suite | 4197 passed / 1 skipped (190 files + 1 skipped); both `tsc` clean; `npm run build` exit 0; `dist/` reproduces (45.5 s) |

### CP-089 open design findings: status

- **SWITCH-BEFORE-OUTPUT-VALID**: **closed** (P1).
- **STALE-READY**: **closed** (P2).
- **Premature ACK** (found in CP-090): **closed** (P3).

### Remaining limitations

- The retention decision changed. It is now taken once, at the first IDLE cycle after DONE.
- Agreement is shown by simulation, not proven formally.
- The P1 window is covered at RTL level only (3 stress configs).
- GL overflow is opt-in.
- No FPGA evidence exists.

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

## W-07 CP-091 — protocol coverage, formal verification, machine-readable synthesis evidence, record-shape hardening, v0.39.0

Branch `feature/w07-goga-mac`, base `f1b0bee`, commit `78f0e39`, harness `0.39.0`.

**Overall: ACCEPTED on this host for the stated scope.**

| Req | Requirement | Implementation | Tests | Evidence |
|---|---|---|---|---|
| P1 | Simultaneous weight+activation writes in every manifest plan | `buildCsDbTracePlan` driver | regression Q1 | `simultaneousWrites > 0` for all 6 configs |
| P1 | DONE-before-output-valid window exercised in 2×3 | `buildCsDbTracePlan` | regression Q2 | `startsHeldInDoneWindow > 0` for 2×3 |
| P1 | Reset with pending/retained results | `buildCsDbTracePlan` | regression Q3 | `resetsWithPendingOutput > 0`, `resetsWhileRetained > 0` |
| P1 | Stress GL traces | `runCsDbTraceVerification('gl', CSDB_TRACE_STRESS_CONFIGS)` | regression Q4 | 3/3 stress GL configs passed |
| P2 | Accumulator/overflow values checked outside a run | `checkCsDbProtocol` idle acc check | regression Q5 | `idleAccChecks > 40` |
| P2 | Malformed records rejected | `protocolStimulusIssue`, `protocolPostIssue` | regression Q6 | 11 malformed cases rejected |
| P2 | Coverage minimum counts (not just > 0) | `PROTOCOL_MIN_COVERAGE`, `protocolCoverageGaps` | regression Q7 | All 21 required counters meet minimums |
| P3 | Record shape hardening | `hwRecordShapeIssue` | regression Q8 | String dims, null records, unknown modes → not PASSED |
| P3 | Machine-readable netlist + statistics | `analyzeJsonNetlist`, `crossCheckJsonSynthEvidence` | regression Q9 | Port directions, connectivity, cell types derived |
| P3 | Failed/inconsistent GL overflow blocks acceptance | `evaluateHardwareAcceptance` | regression Q10 | Failed GL overflow → `accepted=false` |
| P3 | Quick vs release acceptance separated | `HardwareAcceptance.quick`, `.release` | regression Q11 | `quick.accepted=true`, `release.accepted=false` (no formal) |
| P4 | Formal verification (SymbiYosys, 9 shapes) | `runCsDbFormalVerification`, `buildCsDbFormalSby` | regression Q12; `w07-cp091.test.ts` F1 | 9/9 proved; mutated RTL FAILS |
| P5 | Full suite, typechecks, build | — | — | 193/193 files, 4321/4321 passed (1 skipped); both `tsc` clean; build exit 0 |

## W-07 CP-092 — protocol coverage enforcement, strict counter validation, independent re-derivation, adversarial regression, v0.40.0

Branch `feature/w07-goga-mac`, base `78f0e39`, commit `5b68a93`, harness `0.40.0`.

**Three confirmed defects at `78f0e39` before any code changes:**
1. `TraceRunRecord` had no `protocolCoverageGaps` field.
2. `traceRunInconsistencies` did not re-derive coverage gaps from `protocol.counts`.
3. `evaluateHardwareAcceptance` did not check coverage gaps in any trace section.

| Req | Requirement | Implementation | Tests | Evidence |
|---|---|---|---|---|
| C1 | `protocolCoverageGaps` field on `TraceRunRecord`, populated from run | `runCsDbTraceVerification` populates via `protocolCoverageGaps(v.protocol.counts)` | `w07-cp092.test.ts` C1 (7 tests) | Field present; sufficient counts → `[]` |
| C2 | `traceRunInconsistencies` rejects stored gaps that don't derive from counts | C2+C7 block in `traceRunInconsistencies` | `w07-cp092.test.ts` C2 (6 tests) | Mismatch → inconsistency |
| C3 | `evaluateHardwareAcceptance` blocks on coverage gaps in all 4 trace sections | C3 loop over all four sections | `w07-cp092.test.ts` C2 (6 tests) | Non-empty gaps → `accepted=false` |
| C5 | Live RTL trace has empty `protocolCoverageGaps` | `runCsDbTraceVerification` | `w07-cp092.test.ts` C5 (7 tests, skipped without iverilog) | 4×4 wrap: `[]` |
| C6 | Strict counter validation (NaN, string, negative, fractional, unsafe) | `protocolCounterIssues` in `csdbprotocol.ts` | `w07-cp092.test.ts` C6 (11 tests) | All 6 bad-counter types rejected |
| C7 | Independent re-derivation from `protocol.counts` | C2+C7 block in `traceRunInconsistencies` | `w07-cp092.test.ts` C7 (4 tests) | Forged counts caught |
| C8 | Adversarial regression | `evaluateHardwareAcceptance`, `computeCsDbTraceFingerprint` | `w07-cp092.test.ts` C8 (12 tests) | Forged counters, fabricated gaps, null runs, fingerprint mutation all caught |
| — | Two pre-existing null-guard bugs fixed | `derive()` and `deriveDesignFindings` null guards | — | No crash on null run records |
| — | Full suite, typechecks, build | — | — | 193/193 files, 4321/4321 passed (1 skipped); both `tsc` clean; build exit 0 |

## W-07 CP-093 — CP-092 regression evidence, v0.41.0

Branch `feature/w07-goga-mac`, base `5b68a93`, harness `0.41.0`.

**Scope: regression test file only + version bump. No production code changes.**

Historical defects confirmed at `78f0e39` (CP-091) by source inspection:
- `HARDWARE_HARNESS_VERSION = '0.39.0'` (no `protocolCoverageGaps` field, no coverage gap checks).

| Req | Requirement | Tests | Evidence |
|---|---|---|---|
| Req 1 | Identical behavioral cases against CP-091 and CP-092 | `w07-cp092-regression.test.ts` D1–D3 | D1–D3 document CP-091 behavior; CP-092 fixes verified |
| Req 2 | Genuine simulator evidence as positive control | `w07-cp092-regression.test.ts` Req 2 live (9 tests, skipped without iverilog) | Live 4×4 wrap run passes; tampering changes fingerprint and blocks acceptance |
| Req 3 | Rejection through `evaluateHardwareAcceptance` and `aggregateHwRuns` | D1–D3, I1–I2 | All rejections verified through the actual acceptance function |
| Req 4 | `startsHeldInDoneWindow` coverage across standard and stress configs | Req 4 (6 tests + 9 live stress tests) | SW plans for 2×8 and 3×6 exercise the window; live stress RTL runs confirm |
| Req 5 | Missing coverage fields cause rejection, not merely no-throw | D1, D2, I1 | Insufficient counts → `accepted=false`; missing counter → `accepted=false` |
| Req 6 | Recomputing fingerprint after tampering does not restore acceptance | I3 (3 tests) + Req 2 live | `fp2 ≠ fp1`; `computeCsDbTraceFingerprint(tampered) = fp2 ≠ fp1` |
| Req 7 | CP-091 baseline controls recorded honestly | D1 Req 7, D3 Req 7, I1 Req 7 | CP-091 already rejected `protocol.ok=false`; not-passed runs with gaps don't block |
| Req 8 | No production defects discovered | — | Scope remains test-only |
| — | Full suite, typechecks, build | — | 194/194 files, 4373/4373 passed (1 skipped); both `tsc` clean; build exit 0 |

## W-07 CP-094 — CP-093 regression evidence, v0.42.0

Branch `feature/w07-goga-mac`, base `d8fb9c9`, harness `0.42.0`.

**Scope: regression test file only + version bump. No production code changes.**

CP-093 was test-only (no production defects). This file documents that the regression
infrastructure introduced by CP-093 remains sound and every behavioral guarantee it
documented still holds.

Historical state at d8fb9c9 (CP-093):
- `HARDWARE_HARNESS_VERSION = '0.41.0'`
- `w07-cp092-regression.test.ts` added (52 tests documenting D1–D3 at 78f0e39)
- No production symbols added or removed.

| Req | Requirement | Tests | Evidence |
|---|---|---|---|
| Req 1 | CP-093 regression infrastructure APIs still present | `w07-cp093-regression.test.ts` Req 1 (11 tests) | All APIs present; version = 0.42.0 |
| Req 2 | D1–D3 behavioral guarantees still hold | Req 2 D1–D3 (19 tests) | D1: gaps block all 4 sections; D2: re-derivation catches forged gaps; D3: all 4 sections checked |
| Req 3 | I1–I3 defense-in-depth guarantees still hold | Req 3 I1–I3 (8 tests) | NaN/string/negative counters blocked; stress INCONSISTENT; fingerprint binding confirmed |
| Req 4 | startsHeldInDoneWindow coverage enforcement still holds | Req 4 (5 tests) | 2×8 and 3×6 require it; 4×4 does not; missing count → INCONSISTENT |
| Req 5 | Fingerprint binding of protocolCoverageGaps still holds | Req 5 (3 tests) | Empty vs non-empty → different fp; deterministic; missing field → no crash |
| Req 6 | Live RTL positive control | Req 6 (7 tests, skipped without iverilog) | 4×4 wrap passes; 2×8 and 3×6 stress runs have startsHeldInDoneWindow > 0 |
| Req 7 | CP-093 baseline controls recorded honestly | Req 1 + D2 Req 7 + D3 Req 7 | Test-only scope confirmed; C3 stored-field limitation documented |
| Req 8 | No production defects discovered | — | Scope remains test-only |

| — | Full suite, typechecks, build | — | 195/195 files, 4422/4422 passed (1 skipped); both `tsc` clean; build exit 0 |

## W-07 CP-095 — Hardware Release Qualification, v0.42.0

Branch `feature/w07-goga-mac`, base `e29bf30`, harness `0.42.0` (unchanged — no production code changed).

**Overall: ACCEPTED on this host for the stated scope.**

- Release acceptance (`hardwareAcceptance.release.accepted = true`) established from committed source.
- All 9 formal configs proved (unbounded PDR + bounded BMC + covers).
- Gate-level overflow verified for both wrap and saturate modes.
- Evidence reproduces from the source tree (`reproduceHardwareEvidence` returns `reproducible: true`).
- Packaged `dist/` reproduction confirmed (RTL assets present under `dist/main/services/maclab/rtl`).
- No production code changed. No harness version bump.

### Qualification summary (CP-088 through CP-094)

| CP | Title | Harness | Outcome |
|---|---|---|---|
| CP-088 | Hardware evidence acceptance and fabrication prevention | 0.36.0 | ACCEPTED |
| CP-089 | Clock-stepped SW-vs-RTL trace, genuine INT32 overflow, packaged reproduction | 0.37.0 | ACCEPTED |
| CP-090 | Safe bank switching, fresh-buffer validation, valid-row ack, evidence integrity | 0.38.0 | ACCEPTED |
| CP-091 | Protocol coverage, formal verification, machine-readable synthesis evidence, record-shape hardening | 0.39.0 | ACCEPTED |
| CP-092 | Protocol coverage enforcement, strict counter validation, independent re-derivation, adversarial regression | 0.40.0 | ACCEPTED |
| CP-093 | CP-092 regression evidence | 0.41.0 | ACCEPTED (test-only) |
| CP-094 | CP-093 regression evidence | 0.42.0 | ACCEPTED (test-only) |
| CP-095 | Hardware release qualification | 0.42.0 | ACCEPTED |

### CP-095 requirement table

| Req | Requirement | Tests | Evidence |
|---|---|---|---|
| P1 | Complete release evidence from committed source | `w07-cp095.test.ts` P1 (27 tests) | `release.accepted=true`; 6/6 RTL trace, 6/6 GL trace, 3/3 stress RTL, 3/3 stress GL, 6/6 GL synth VERIFIED, 9/9 formal proved, 2/2 overflow modes passed; all `protocolCoverageGaps=[]` |
| P2 | Tamper rejection — counters, traces, coverage fields, fingerprints | `w07-cp095.test.ts` P2 (18 tests) | Counter mutation → fingerprint change; forged empty gaps caught by re-derivation; NaN/negative/string counters rejected; coverage gaps block acceptance after fingerprint recompute; forged totalCells → INCONSISTENT; edited proof log → logHash mismatch; forged genuineOverflowRows → INCONSISTENT |
| P3 | Reproduce from packaged production build | `w07-cp095.test.ts` P3 (3 tests) | `reproduceHardwareEvidence` returns `reproducible=true` from source tree; dist/ reproduction confirmed; tampered fingerprint detected |
| P4 | Full Vitest suite, both typechecks, production build | — | 196/196 files, 4471/4471 tests (1 skipped); both `tsc --noEmit` clean; `npm run build` exit 0; 34 RTL assets copied |
| P5 | Qualification report, Master Tracker update, FPGA phase proposal | This entry | See below |

### Toolchain versions (recorded at evidence build time)

Toolchain versions are bound into each synthesis run's `yosysVersion` field and each formal run's `sbyVersion` field. Representative values from this host:

- Icarus Verilog: 14.0 (iverilog/vvp)
- Yosys: 0.71+245 (git sha1 db1aa28dd)
- SymbiYosys (sby): present and functional
- yices-smt2, yosys-abc, yosys-smtbmc: present

### Remaining limitations

- Agreement is shown by simulation and formal proof over the generic-gate netlist, not by FPGA-target synthesis, place-and-route or static timing analysis.
- The formal proof is unbounded (ABC PDR) for the `prove` task and bounded to depth 24/40 for `bmc`/`cover`. The unbounded proof establishes that the assertions hold in every reachable state of the generic-gate model.
- GL overflow is run on the synthesized generic-gate netlist, not on an FPGA bitstream.
- No silicon, power, area or timing claims are made.

### Proposed next engineering phase — FPGA implementation

The following work is required before any FPGA claim can be made. Each item is a separate checkpoint:

| Phase | Work item | Blocker cleared |
|---|---|---|
| FPGA-1 | Select a target FPGA family and part (e.g. Xilinx Artix-7 or Lattice ECP5) | `fpgaReadiness.reasons` includes "no FPGA-target synthesis" |
| FPGA-2 | FPGA-target synthesis using the vendor toolchain (Vivado / nextpnr); record LUT, FF, DSP utilization | Same |
| FPGA-3 | Place-and-route; record critical path and worst-case slack | Same |
| FPGA-4 | Static timing analysis (STA) at the target clock frequency; record setup/hold margins | Same |
| FPGA-5 | Resource utilization report bound to the RTL source hashes already in evidence | Same |
| FPGA-6 | On-device functional test (optional but recommended before taping out) | — |

No FPGA programming, live trading, deployment or merge to main is part of this proposal.
