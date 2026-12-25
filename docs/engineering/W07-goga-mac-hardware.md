# W-07 Goga-MAC hardware — engineering acceptance record

## CP-090 — safe bank switching, fresh-buffer validation, valid-row acknowledgement, evidence integrity (harness v0.38.0)

Branch `feature/w07-goga-mac`, built on `85a7b02` (CP-089), with no restart or force-push. CP-090
changes the DUT for the first time since CP-088. It closes the two CP-089 design findings and a
third defect, premature acknowledgement, that was found during this checkpoint. All evidence was
re-run on the changed RTL.

### Acceptance status on this host

**Accepted, for the stated scope.** `buildHardwareEvidence({ runSimulation: true })` returns
`hardwareAcceptance.accepted = true` with no blockers. All eight sections are `PASSED`:

- `multiDimRtl`, `csDbMultiDimRtl`, `csDbGlMultiDim` and `csDbGlSynth`;
- `csDbTraceRtl` and `csDbTraceGl` (six configs each);
- `csDbTraceStressRtl` (new: 2×8 wrap, 2×8 saturate, 3×6 wrap);
- `overflowRtl` (wrap and saturate).

`designFindings` is empty. The evidence reproduces from the source tree, and from the compiled
`dist/` build with no `rtlDir` argument (45.5 s). The toolchain is Icarus Verilog 14.0 (devel) and
Yosys 0.71+245.

**FPGA readiness is still `false`.** No FPGA-target synthesis, place-and-route or static timing
evidence exists. `fpgaReadiness.reasons` now always states this, so readiness can no longer follow
from simulation evidence alone. No FPGA work was done.

### Regression tests written first (P6)

`w07-cp090-regression.test.ts` (41 tests) was written before any correction and run against an
unmodified `85a7b02`: **36 failed, 5 passed**. The RTL cases use directed stimulus and port-level
assertions, not the software model, so they reproduce the defects on the actual RTL.

| Group | What it showed at `85a7b02` |
|---|---|
| R1 (6 configs), R1 window (2×8 ×2, 3×6) | A held start switched banks before the active bank's results were acknowledged |
| R2 (6 configs) | A start after no reload, or after a partial reload, was accepted |
| R3 (6 configs) | An ack during computation suppressed `output_valid` for that run (premature-ACK defect) |
| R4 (4 of 6) | Six records with `ran: "false"`, `passed: "false"` (also `"true"`, `1`, mixed) returned PASSED |
| R5 (4 of 5) | Impossible latency, start ordering, overlap and first-start values were accepted |
| R6 (4 of 5) | A stored cell count or Yosys version not found in the log was accepted; the netlist was not preserved |
| R7 (2 of 2) | No independent protocol checker existed |
| R8 (1 of 1) | The overflow run computed on retained buffers without reloading them |

The five that passed are controls: genuine boolean records, acceptance with string flags, a real
4×4 log, a clock-edge lower bound already enforced, and genuine synthesis. After the fix: **41/41**.

### RTL changes (`maclab/rtl/`)

- **P1, safe switching** (`goga_double_buffer_accelerator.sv`):
  `switch_ok = !active_busy && !active_done && !active_any_pending`. The load bank cannot become
  active while the active bank is in DONE or still has unacknowledged rows.
- **P2, fresh buffers** (`goga_weight_buffer.sv`, `goga_activation_buffer.sv`, `goga_accelerator.sv`):
  - each buffer has a `consume` input, driven by `start_accept = start & ready`, that clears its
    loaded flags;
  - weight and activation freshness are separate per-bank flags, so a start needs a complete
    reload of both;
  - writes in the accept cycle are dropped (`… & ~start_accept`), so they cannot count towards
    the next run;
  - there are no reuse exceptions.
- **Retention is independent of freshness.** The clear decision is taken once, in the bank's first
  IDLE cycle after DONE: `array_clr = idle_out & rst_n & ~acc_retain & ~idle_d`. The decision no
  longer depends on how long the reload takes. Before, the legacy Scenario I lost its retained sum
  once reloads were required. `acc_retain` is broadcast to both banks.
- **P3, valid-row ack** (`goga_mac_output.sv`): `if (ack[i] && output_valid[i])`. Early, repeated
  or stray acks are ignored, and unacknowledged rows hold their value and their `output_valid`.

The timing contract is unchanged: a start accepted at cycle s gives DONE at s+COLS and
`output_valid` at s+COLS+1. Measured vec-testbench latency is COLS+2 on every config. Synthesized
size grew slightly. For example, the 4×4 wrap double-buffer goes from 8535 to 8589 cells, and the
4×4 wrap single accelerator from 4125 to 4152 cells.

### Independent protocol checker (P4)

`maclab/csdbprotocol.ts` `checkCsDbProtocol` checks the port trace against the written protocol
contract. It does not use the cycle model. It tracks, per bank:

- weight and activation freshness;
- the expected result, computed as Σ w·x in BigInt with wrap or saturate;
- retention.

It checks every accepted start, every `output_valid` row and value, every ack and every bank
switch. It fails on any violation, and also when any item of `PROTOCOL_REQUIRED_COVERAGE` was not
exercised:

> runsVerified, startsRejectedNoReload, startsRejectedPartial, startsHeldBySwitchOk,
> runsAbortedByReset, retainedRuns, retainLowWhileRetained, writesDroppedInAcceptCycle,
> acksIgnoredEarly, acksIgnoredRepeated, partialAckCycles, delayedAckCycles

`traceRunInconsistencies` re-runs the checker on the preserved log. It requires `protocol.ok` with
no violations and an empty hazard list. Agreement between the RTL and the software model is no
longer sufficient on its own.

Counts on the 4×4 wrap RTL trace (466 cycles):

| Count | Value | Count | Value |
|---|---|---|---|
| startsAccepted | 34 | startsRejectedNoReload | 7 |
| startsRejectedPartial | 16 | startsHeldBySwitchOk | 12 |
| runsVerified | 33 | runsAbortedByReset | 1 |
| retainedRuns | 3 | retainLowWhileRetained | 11 |
| writesDroppedInAcceptCycle | 7 | acksAccepted | 132 |
| acksIgnoredEarly | 48 | acksIgnoredRepeated | 4 |
| partialAckCycles | 6 | delayedAckCycles | 34 |

The P1 window, where DONE coincides with a freshly READY load bank, can only occur when
COLS ≥ ROWS+2, so none of the six manifest shapes reach it. The stress section covers it: 2×8
(566 cycles) and 3×6 (514 cycles) each hold a start in the DONE window twice
(`startsHeldInDoneWindow = 2`), and `aggregateTraceStress` requires that count to be above 0.

### Trace results (cycle model `cp090-2`)

| Config | Cycles | Fields | Mismatched cycles RTL / GL | Protocol |
|---|---|---|---|---|
| 4×4 wrap / sat | 466 | 9320 | 0 / 0 | ok |
| 2×3 wrap / sat | 402 | 7236 | 0 / 0 | ok |
| 3×2 wrap / sat | 387 | 7353 | 0 / 0 | ok |
| 2×8 wrap / sat (stress) | 566 | 10188 | 0 / — | ok |
| 3×6 wrap (stress) | 514 | — | 0 / — | ok |

**Fault replay.** Each defect re-introduced into the software model, while the trace still comes
from the corrected RTL, is rejected (4×4 wrap and 2×8 saturate):

- `switchInDone`: "P1 switch_ok=1 but … done=1";
- `staleReady`: "P2 load_ready=1 but …";
- `ackAnyRow`: "P3 output_valid=0 … one cycle after DONE";
- `idleWindowClear`: a wrong retained result.

**RTL mutations.** Each RTL fix reverted on its own makes the trace or the protocol FAIL (6
mutations, plus the 2×8 P1 window).

### Evidence integrity (P4)

- **Boolean flags.** `aggregateHwRuns`, `aggregateOverflow` and `aggregateTraceStress` report
  "execution flags must be boolean" for any `ran` or `passed` that is not `true`/`false`. Counting
  uses `=== true`.
- **Impossible measurements.** `verifyVecTbOutput` rejects:
  - latency < COLS+1;
  - start[k] ≤ capture[k-1];
  - a first start before ROWS+1;
  - OVERLAP > runs·COLS;
  - CLOCK_EDGES below runs·(COLS+1)+ROWS+1.

  The legacy overlap regexes now take `exactV.overlapCycles`. The double-buffer S8 `total_cycles`
  is parsed strictly: exactly one match, with matching ROWS/COLS, a lower bound and a 32-bit limit.
- **Synthesis derived, not trusted** (`maclab/synthevidence.ts`):
  - the Yosys netlist is preserved, gzip + base64, in each synthesis run;
  - `synthRunInconsistencies` decodes it, re-hashes it and re-derives from it the flop bits, the
    instance tree and the top-level port widths;
  - it re-parses the log for total cells, the check verdict and the Yosys version;
  - `crossCheckSynthEvidence` requires log and netlist to agree on modules, per-module flops,
    submodule instances, hierarchy flops, hierarchy cells and port widths.

  A re-hashed netlist with one flop removed, a forged cell count and wrong dimensions are all
  rejected. `glRunInconsistencies` re-derives the same log values.

| Synthesis | Cells | Flop bits | Synthesis | Cells | Flop bits |
|---|---|---|---|---|---|
| 4×4 wrap | 8589 | 659 | 4×4 sat | 8893 | 659 |
| 2×3 wrap | 4435 | 339 | 2×3 sat | 4587 | 339 |
| 3×2 wrap | 5827 | 393 | 3×2 sat | 6055 | 393 |

### Genuine INT32 overflow under the fresh-buffer contract (P5)

`csdb_overflow_tb.sv` was rewritten so that every run gets a complete fresh reload, written while
the other bank computes. It no longer relies on retained inputs. The RTL counts its own loads and
the harness requires:

- starts = complete reloads;
- startsWithoutReload = 0.

N = 66 200 retained runs, plus one pending, one retained after hold and two after reset, for
66 203 starts in total. The same figures hold in both modes:

- 66 203 complete reloads;
- 264 812 weight-row writes;
- 66 203 activation writes;
- 529 641 clock edges.

| Check | Wrap | Saturate |
|---|---|---|
| Positive and negative crossings | 4 accumulators cross INT32 | same accumulators clamp |
| Held state (sticky) | of=3, acc [-2125725696, 2142672896, 16947200, 0] | of=3, acc [2147483647, -2147483648, 16947200, 0] |
| Pending run on bank B | ovf=5 | ovf=5 |
| Cleared (retain=0 after ack) | ab=1, of=0, lr=0, acc 0 | same |
| After reset | all zero; next runs ovf=0 | same |

`overflowSemantics` checks each row. `overflowModelAgrees` compares the printed rows, the states
and the load counts against the cycle model. `overflowRunInconsistencies` re-derives all of them
from the preserved log.

Gate-level overflow (`w07-cp089-gl-overflow.slow.test.ts`, `GOGA_SLOW_HW=1`): **passed** for wrap and saturate (1 test, 1646 s). Each netlist matches the BigInt reference, the measured loads (every start freshly reloaded) and the held, cleared and reset states.

### Verification (P6)

- Six hardware configs re-run: RTL, GL, synthesis, trace, stress and overflow, all PASSED.
- `npx vitest run`: **190 files passed, 1 skipped; 4197 tests passed, 1 skipped**, 0 failed. The
  skipped test is the opt-in slow GL test, run separately above.
- `npx tsc --noEmit -p tsconfig.main.json` and `-p tsconfig.json`: both clean.
- `npm run build`: exit 0, with 33 RTL assets copied into `dist/`.
- Packaged reproduction from `dist/` with no `rtlDir`: `reproducible true`, reasons `[]`.

### Commands

```sh
npx vitest run src/main/services/__tests__/w07-cp090.test.ts \
  src/main/services/__tests__/w07-cp090-regression.test.ts
GOGA_SLOW_HW=1 npx vitest run src/main/services/__tests__/w07-cp089-gl-overflow.slow.test.ts
npx vitest run
npx tsc -p tsconfig.main.json --noEmit && npx tsc -p tsconfig.json --noEmit
npm run build
```

### Known limitations

- **The retention contract changed.** The keep/clear decision is now taken once, at the first IDLE
  cycle after DONE. Before, it was re-evaluated on every IDLE cycle. Consumers that toggled
  `acc_retain` during IDLE get different results. The legacy testbenches pass unchanged.
- **Agreement is shown by simulation, not proven.** The protocol checker is independent of the
  cycle model but was written by the same author from the same written contract. Agreement is
  demonstrated on the exercised stimulus. There is no formal equivalence or formal property proof.
- **Netlist parsing depends on output format.** Netlist flop bits are taken from the reset-literal
  width in Yosys `write_verilog` output. Any flop it cannot parse is reported (`unparsedFlops`), but
  the method depends on that output format.
- **The P1 window has limited coverage.** It is reachable only when COLS ≥ ROWS+2 and is covered by
  three stress configs at RTL level only. The stress section has no GL run.
- **Gate-level overflow is opt-in** and not part of acceptance.
- **No FPGA evidence and no review yet.** No FPGA synthesis, place-and-route or timing exists.
  Independent review is pending; nothing is merged.

---

## CP-089 — clock-stepped event-trace verification, genuine INT32 overflow, packaged reproduction (harness v0.37.0)

Branch `feature/w07-goga-mac`, built on `c96e77f` (CP-088). No CP-088 evidence was changed or
removed. The four CP-088 sections, their manifest (`cp088-1`), the testbenches and the DUT are
unchanged. CP-089 adds three required sections and one extended section.

### Acceptance status on this host

**Accepted, on the CP-088 scope plus cycle-exact trace equivalence and genuine overflow.**
`buildHardwareEvidence({ runSimulation: true })` returns `hardwareAcceptance.accepted = true` with no
blockers, and all seven sections are `PASSED`:

- the four CP-088 sections;
- `csDbTraceRtl` and `csDbTraceGl` (six configs each);
- `overflowRtl` (wrap and saturate).

The evidence reproduces from the source tree, and also from the compiled `dist/` build with no
`rtlDir` argument (36.6 s). The toolchain is the same as for CP-088: Icarus Verilog 14.0 (devel) and
Yosys 0.71+245 (git sha1 db1aa28dd).

**FPGA readiness is `false`.** The new trace verification exposed two RTL design hazards, described
under "Design findings" below. Acceptance means that the software model, the RTL and the netlist
*agree*, including on the hazards. It does not mean the design is hazard-free. The hazards must be
fixed before FPGA implementation, and `hardwareAcceptance.fpgaReadiness` lists them as open items.

### P1 — clock-stepped SW model vs RTL event trace

`maclab/csdbcycle.ts` (`CSDB_CYCLE_MODEL_VERSION = 'cp089-1'`) contains `CsDbCycleModel`, a
register-accurate model of `goga_double_buffer_accelerator`. It models:

- both banks' controller FSMs, buffers and loaded flags;
- the column counter (mask 2^clog2(cols)−1) and the MAC accumulate/ovf registers;
- `output_valid` / `row_acked`, `done_d1` / `ack_all`, and `acc_retain` clear gating;
- the top-level `switch_ok` / `do_switch` / `active_bank`;
- asynchronous reset and `free_cyc`.

A closed-loop driver uses the model to generate the stimulus, cycle by cycle, across these
segments:

| Segment | What it exercises |
|---|---|
| `pipelined` | Load-while-compute on the other bank, every manifest tile |
| `backpressure-delayed-ack` | Aggressive start held through a 6-cycle ack delay |
| `partial-ack` | Rows acknowledged one at a time |
| `premature-start-and-reset-writes` | Writes and start asserted during reset; start before the first load completes |
| `reset-mid-compute` → `post-reset-isolation` | Reset while RUNNING; no state leaks into the next computation |
| `acc-retain-and-reuse` | `acc_retain=1` across four tiles, restart without reload |
| `stale-ready-partial-reload` | Start after reloading only part of a bank |
| `hazard-switch-before-output-valid` | Start in the one cycle after DONE, before `output_valid` registers |

`rtl/csdb_trace_tb.sv` replays that stimulus. It applies inputs at the negedge and samples at
negedge+1 ns (internal probes) and posedge+1 ns (ports). It prints one `TRACE` line per cycle and
never prints a verdict. `verifyTraceOutput` compares **every field of every cycle**: active bank,
load_ready, switch_ok, busy, done, output_valid, ovf, free_cyc and every accumulator. At RTL level it
also compares both FSM states, both banks' gated write enables, and `do_switch`. It rejects:

- a malformed, missing, duplicated or reordered cycle;
- any PASS token, and any FAIL/MISMATCH/ERROR token, prefixed ones (`TRACE_ERROR`) included;
- anything other than exactly one TB_PARAMS line, one summary and one completion marker.

Event counts are measured from the hardware's own trace and must equal the model's counts. Each
capture is also checked against an independent BigInt functional reference.

| Config | Cycles | Fields compared (RTL) | Captures | Weight wr | Act wr | Bank switches | Compute cycles | Completions | Rows acked | Overlap cycles |
|---|---|---|---|---|---|---|---|---|---|---|
| 4×4 wrap / saturate | 332 | 6640 | 24 | 97 | 24 | 28 | 109 | 27 | 100 | 61 |
| 2×3 wrap / saturate | 287 | 5166 | 24 | 49 | 24 | 28 | 82 | 27 | 50 | 46 |
| 3×2 wrap / saturate | 270 | 5130 | 24 | 73 | 24 | 28 | 55 | 27 | 75 | 31 |

Mismatched cycles: 0 for all six configs at RTL and at gate level. The gate-level trace uses the
port fields only, on the authoritative synthesized netlist. Acceptance requires the GL trace's
compiled netlist hash to equal the CP-088 GL equivalence netlist hash (`traceNetlistBinding`). For
4×4 wrap that hash is `ce2e9f53…`.

**Mutation check.** With `switch_ok` additionally gated by `!active_done` (the proposed hazard fix,
applied to a temporary copy of the RTL), the 4×4 trace FAILS with mismatched cycles. The comparison
is sensitive to the exact control behaviour.

### P2 — genuine INT32 overflow and saturation

No single tile can overflow INT32 (the maximum is 8 × 128 × 128). `rtl/csdb_overflow_tb.sv` holds
`acc_retain=1`, so each bank accumulates across all of its computations. It runs 66 200 computations
on a 4×4 configuration, alternating between banks. The input is x = [−128]×4 with rows of ±127/±128,
so the accumulators genuinely cross INT32_MAX and INT32_MIN.

Overflow is predicted step by step in BigInt, and the register-accurate model must reproduce the
same printed captures. The testbench prints the first and last 4 runs and every run whose overflow
mask changed.

| Mode | Runs | Clock edges (= DUT `free_cyc`) | Accumulators crossed | First overflow (bank,row → run) | Final values |
|---|---|---|---|---|---|
| wrap | 66 200 | 463 409 | 4 | (1,2)→65534, (0,0)→65535, (1,0)→66052, (0,1)→66053 | wrapped, none equal to a clamp value |
| saturate | 66 200 | 463 409 | 4 | same runs | 2147483647 and −2147483648 held, sticky ovf |

Each mode simulates in about 6.5 s. **Mutation check:** a MAC that ignores `SATURATE`
(`acc <= sum`) FAILS the saturate run.

The same test on the gate-level netlist (`overflowGl`) passes for both modes, but takes about 2 min
per mode. It is therefore **extended, opt-in evidence**: run it with
`buildHardwareEvidence({ glOverflow: true })` or
`GOGA_SLOW_HW=1 npx vitest run …/w07-cp089-gl-overflow.slow.test.ts`. It is reported in
`hardwareAcceptance.extended.overflowGl` and is not required for acceptance.

### P3 — strict evidence validation (CP-088 review items)

- `verifyVecTbOutput` now requires each key line (TB_PARAMS, ROW_RESULT, RUN_TIMING, CLOCK_EDGES,
  FREE_CYC, OVERLAP_CYCLES, completion) to be well-formed. A malformed duplicate placed beside a
  valid line is rejected. `ovf` must be 0/1, `acc` must be within INT32, and counts must be 32-bit.
- Stored measurements are re-derived from the preserved simulator log: rowResults, runTiming,
  clockEdges, freeCyc, overlapCycles, reportedRuns, rowComparisons and tbParams. Altering one, even
  consistently, makes the section `INCONSISTENT`.
- At acceptance, every manifest config must use the manifest vector hash.
- Error-token detection also matches prefixed tokens (`TRACE_ERROR`, `OVF_ERROR`). `\b` treats `_`
  as a word character, so the old pattern missed them.

### P4 — legacy runners and packaged reproduction

- `runRtlDoubleBufferVectorComparison` (CP-072) now delegates to the parameterized, exactly
  verified multi-dimension runner. Previously it always compiled the 4×4 wrap testbench, whatever
  mode or dimensions were requested.
- `runRtlCsDbGlComparison` (CP-081) now delegates to the parameterized GL runner. Previously it used
  a static 4×4 wrap netlist. Both runners return `params`, `tbParams`, `rowResults` and the compiled
  netlist hash, and reject invalid input as `invalid-input`.
- `reproduceHardwareEvidence(e, { rtlDir })` threads `rtlDir` into every re-executing runner. It
  refuses with "RTL sources not found under …" when the tree is incomplete; it never silently skips.
- `npm run build:main` runs `scripts/copy-rtl-assets.js`, which copies every `rtl/*.{sv,v,ys}` file
  to `dist/main/main/services/maclab/rtl` and byte-verifies each copy (33 assets).

### Design findings (open; block FPGA implementation)

1. **SWITCH-BEFORE-OUTPUT-VALID.** In the cycle after the active bank enters DONE, `output_valid`
   has not yet registered, so `switch_ok = 1`. A start in that cycle switches banks and orphans the
   results. The orphaned bank stays in DONE indefinitely, because ack is routed only to the active
   bank, and the pipeline deadlocks after one more computation. CP-088 testbenches never started in
   that window. Proposed fix: `switch_ok = !active_busy && !active_pending && !active_done`.
2. **STALE-READY.** The weight and activation "loaded" flags are never cleared after a computation.
   A bank therefore returns IDLE → LOADING → READY on stale data, and a start is accepted after a
   partial reload, or after no reload. Proposed fix: clear the loaded flags on start, or on DONE.

The DUT was deliberately not changed in CP-089, so that the CP-088 evidence is preserved. Each
fix changes the cycle behaviour and needs its own checkpoint, re-run of all evidence, and review.

### Regression evidence (P5)

`w07-cp089-regression.test.ts` (18 tests) was run against an unmodified `c96e77f` worktree:
**15 failed, 3 passed**. Each failure demonstrates a defect:

- the legacy runners ignored dimensions and mode;
- a fake PASS testbench was accepted;
- malformed duplicate key lines were accepted;
- altered measurements were accepted;
- reproduction ignored a missing RTL tree;
- there was no RTL-asset packaging;
- there was no trace verification and no genuine overflow.

The 3 that passed are controls. After the fix, 18/18 pass.

### Commands

```sh
npx vitest run src/main/services/__tests__/w07-cp089.test.ts \
  src/main/services/__tests__/w07-cp089-regression.test.ts
GOGA_SLOW_HW=1 npx vitest run src/main/services/__tests__/w07-cp089-gl-overflow.slow.test.ts
npx vitest run
npx tsc -p tsconfig.main.json --noEmit && npx tsc -p tsconfig.json --noEmit
npm run build      # copies the RTL assets into dist/
```

### Known limitations

- The register-accurate model is hand-written from the RTL. Agreement is demonstrated by
  simulation on the exercised stimulus, not by formal equivalence.
- The CP-076 `clockSteppedDoubleBufferMvm` remains a formula-based legacy timing model. The CP-089
  model does not replace it.
- Gate-level overflow is opt-in (about 4 min in total) and not part of acceptance.
- The independent CP-088 review text was not available. P3/P4 address the limitations recorded in
  the CP-088 section and the defects found during CP-089.

---

## CP-088 — hardware evidence acceptance and fabrication prevention (harness v0.36.0)

Branch `feature/w07-goga-mac`, built on `15535a2`. This section supersedes the CP-028 "toolchain
absent" status further down. That status was true at `d54ea80` and is no longer true on this host.

### Acceptance status on this host

**Accepted, on the scope defined below.** `buildHardwareEvidence({ runSimulation: true })` on the
installed toolchain produced `hardwareAcceptance.accepted = true` with no blockers. All four
multi-configuration sections executed all six manifest configurations, every configuration passed,
and every gate-level netlist is bound by hash to the synthesis evidence. The evidence reproduces
when the complete manifest is re-executed from the source tree (`w07-cp088.test.ts`,
"CP-088 full hardware evidence acceptance").

Toolchain: OSS CAD Suite 2026-12-14. Icarus Verilog 14.0 (devel) `iverilog`/`vvp`, and
Yosys 0.71+245 (git sha1 db1aa28dd).

**Scope of the claim.** Software-reference vs RTL vs gate-level simulation equivalence for
`goga_double_buffer_accelerator` across the six configurations below, plus generic-cell Yosys
synthesis with a clean `check -assert`. **Not claimed:** silicon, timing closure, power or area in any
technology library, FPGA bitstreams, or formal equivalence. Cell counts are generic Yosys
`techmap` cells.

### Authoritative manifest (`maclab/hwmanifest.ts`, `HW_MANIFEST_VERSION = 'cp088-1'`)

`HW_REQUIRED_CONFIGS` is deep-frozen at runtime (`Object.isFrozen` on the array and on every entry).
`CSDB_GL_SYNTH_EXPECTED_CONFIGS` is the same object. Stimulus comes from
`standardAcceleratorCases({ rows, cols, randomCount: 2, seed: 0x0C0FFEE8 })` at each config's
native dimensions: 7 runs per config.

| Config | RTL rows compared | Clock edges (TB = DUT `free_cyc`) | Per-run latency (edges) | Overlap cycles | GL cells | `check -assert` |
|---|---|---|---|---|---|---|
| 4×4 wrap | 28 | 88 | 6 | 18 | 8535 | 0 problems |
| 2×3 wrap | 14 | 79 | 5 | 12 | 4393 | 0 problems |
| 3×2 wrap | 21 | 69 | 4 | 6 | 5779 | 0 problems |
| 4×4 saturate | 28 | 88 | 6 | 18 | 8839 | 0 problems |
| 2×3 saturate | 14 | 79 | 5 | 12 | 4545 | 0 problems |
| 3×2 saturate | 21 | 69 | 4 | 6 | 6007 | 0 problems |

The RTL, CsDb-RTL and gate-level sections report identical row results and timing for every config.
Gate-level netlist SHA-256 hashes: the synthesis `rawNetlistHash`, the GL simulation
`glNetlistHash`, and the hash of the file actually compiled (`compiledNetlistHash`) are equal for
every config. For example, 4×4 wrap is `ce2e9f53…6ced712c`.

### What changed (P1–P4)

- **P1 aggregation.** All four runners (`runRtlDoubleBufferMultiDim`, `runRtlCsDbMultiDim`,
  `runRtlCsDbGlMultiDim`, `runRtlCsDbGlSynth`) screen configs with `screenConfigs`. That rejects an
  invalid dimension or mode, a duplicate, empty run data, and run data that doesn't match the
  declared dimensions. Aggregates are derived with `aggregateHwRuns`. `allPassed` is true only when
  the collection is exactly the six manifest configs and every run executed, passed and is
  internally consistent. The possible statuses are `EMPTY`, `INCONSISTENT`, `FAILED`, `BLOCKED`,
  `INCOMPLETE` and `PASSED`.
- **P2 manifest and reproduction.** A partial collection has `scope: 'diagnostic'` and is never
  acceptance. Reproduction (`reproduceMultiDimSection`, `reproduceCsDbGlSynthEvidence`) re-derives
  each stored aggregate from its runs and re-executes the **complete** manifest, never just the
  configs the stored evidence includes.
- **P3 exact verification** (`verifyVecTbOutput`). The testbenches now print `ROW_RESULT`,
  `RUN_TIMING`, `CLOCK_EDGES` and `FREE_CYC`.
  - Exactly one well-formed PASS summary is required, and any other PASS token fails the run.
  - Run and row-comparison counts must be exact, and `TB_PARAMS` must match the dimensions and mode.
  - Every row's `acc`/`ovf` must equal the independent BigInt reference.
  - Timing comes from measured clock edges: the testbench count must equal the DUT's `free_cyc`.
    No measurement is ever defaulted to a constant.
- **P4 synthesis and GL binding.**
  - The GL simulation and the synthesis evidence share one script (`buildCsDbGlSynthScript`,
    including `check -assert`). GL simulation fails unless the structural checks pass.
  - The netlist file is re-hashed immediately before it is compiled.
  - `evaluateHardwareAcceptance` requires synth hash = GL hash = compiled hash for every config.
  - Fingerprints bind source hashes, parameters, scripts and script hashes, tool versions, exit
    codes, netlist hashes and the stable result fields. Raw logs are kept with SHA-256 hashes that
    are checked against the logs, and are excluded from the fingerprints.
  - `yosysVersion` now captures the real version; it was previously the banner token `--`.

### Regression evidence (P5)

`w07-cp088-regression.test.ts` and `w07-cp088-blocked.test.ts` were written first and run against
the unmodified `15535a2`, using only APIs that exist there. Result: **24 failed, 4 passed (28)**.
The failures demonstrate the defects: fabricated aggregate pass with every config blocked, missing
configs, duplicates, invalid mode, mismatched dimensions, wrong comparison counts, a PASS printed
without simulating, altered evidence, partial synthesis reproduction, and a non-frozen manifest. The
4 that passed are guards for behaviour that was already correct. After the fix, 28/28 pass.

### Commands

```sh
npx vitest run src/main/services/__tests__/w07-cp088.test.ts \
  src/main/services/__tests__/w07-cp088-regression.test.ts \
  src/main/services/__tests__/w07-cp088-blocked.test.ts
npx vitest run                      # full suite
npx tsc -p tsconfig.main.json --noEmit && npx tsc -p tsconfig.json --noEmit
npm run build
```

### Known limitations

- `reproduceHardwareEvidence` takes no `rtlDir` argument, and the RTL sources are not copied to
  `dist/`. From the compiled build, every RTL/synthesis section therefore refuses to reproduce, the
  legacy sections included. That is a refusal, not a fabricated pass. Reproduction works from the
  source tree. This predates CP-088.
- The single-config runners outside the multi-config manifest are unchanged in their acceptance
  semantics:
  - `runRtlCsDbVectorComparison` and `runRtlDoubleBufferVectorComparisonV2` gained the exact
    row/timing gate.
  - `runRtlDoubleBufferVectorComparison` (CP-072) compiles without `-P` parameters and was left
    as-is.
  - `runRtlCsDbGlComparison` (CP-081) uses the static `double_buffer_gl_tb.sv`, which has no
    row-level output.
- In a single tile no INT32 overflow can occur: the maximum is 8 × 128 × 128. So the saturate
  configs exercise the saturate netlist (different structure and cell count) but not a saturating
  event.
- A testbench is trusted to report what it observed. Its source hash is bound into the evidence and
  reproduction re-checks it, but a maliciously rewritten testbench that prints consistent fake
  values is detectable only through that hash, plus the DUT `free_cyc` cross-check.

---

## Historical: CP-028 P4 — Goga-MAC hardware verification milestone

Additive to the frozen W-07 software baseline (`dca08fb`). This milestone prepares a genuine
**software-vs-RTL equivalence** path for `rtl/goga_mac.sv`, without claiming any hardware
verification that did not actually run. Nothing here is synthesised to silicon.

## What was added (new files only; frozen software untouched)

- `src/main/services/maclab/hardware.ts` — a cycle-accurate TypeScript model of the RTL control
  (async reset, sync clear, enable gate, signed INT8×INT8 → INT32 accumulate with two's-complement
  wrap and sticky overflow), an **independent BigInt reference** for the same sequence, deterministic
  comparison-vector generation, vector-file emit/parse, toolchain prerequisites, a synthesis plan, and
  an honest evidence report (`buildHardwareEvidence` / `reproduceHardwareEvidence`).
- `src/main/services/maclab/rtl/goga_mac_vec_tb.sv` — a vector-driven, self-checking testbench that
  reads the emitted vectors + the software reference's expected outputs and `$fatal`s on any
  per-cycle `acc`/`ovf` mismatch. This is the equivalence check (SW reference vs RTL), distinct from
  the self-stimulating `goga_mac_tb.sv`.
- `src/main/services/maclab/rtl/synth_goga_mac.ys` — a reproducible Yosys synthesis script.
- `src/main/services/__tests__/w07-cp028-p4.test.ts` — 17 tests.

## Toolchain status at `d54ea80` (historical — superseded by CP-088 above)

`iverilog`, `vvp`, `verilator`, and `yosys` are **ABSENT** on this machine (probed via
`probeRtlToolchain`). Therefore:

- The **software** evidence IS produced: the faithful RTL-mirror model and the independent BigInt
  reference agree on **every cycle** of the comparison vectors (including the 133,145-step INT32
  overflow run and the sticky-flag behaviour).
- The **RTL** has **NOT** been compiled or simulated here. `buildHardwareEvidence().rtlRan` is
  `false`, `rtlVerified` is `false`, and `rtlBlocker` explains why. No RTL pass is fabricated.

## Exact prerequisites

| Tool | Purpose | Probe |
|------|---------|-------|
| Icarus Verilog (`iverilog` + `vvp`) | Compile + simulate the SV testbenches (IEEE 1800-2012 subset) | `iverilog --version` |
| Verilator | Fast cycle-accurate sim / lint (alternative) | `verilator --version` |
| Yosys | Generic synthesis → gate netlist + cell/area `stat` | `yosys --version` |

Install:
- **Windows**: Icarus from <https://bleyer.org/icarus/> or MSYS2 `pacman -S mingw-w64-x86_64-iverilog`;
  Yosys via the OSS CAD Suite release bundle.
- **Linux**: `apt install iverilog verilator yosys`.
- **macOS**: `brew install icarus-verilog verilator yosys`.

## Reproducible commands (run on a toolchain-capable host, from `src/main/services/maclab/rtl/`)

Emit the vectors from the TypeScript harness (e.g. a small Node script calling
`emitVectorFile(standardComparisonVectors())`) to `goga_mac_vectors.txt`, then:

```sh
# SW-vs-RTL equivalence (Icarus):
iverilog -g2012 -o goga_mac_vec_tb.vvp goga_mac.sv goga_mac_vec_tb.sv \
  && vvp goga_mac_vec_tb.vvp +vectors=goga_mac_vectors.txt

# Original self-checking testbench (Icarus):
iverilog -g2012 -o goga_mac_tb.vvp goga_mac.sv goga_mac_tb.sv && vvp goga_mac_tb.vvp

# Generic synthesis (Yosys):
yosys -s synth_goga_mac.ys
```

A real RTL pass is recorded only when `vvp` prints `PASS` with no `MISMATCH`/`FAIL`/`ERROR`. Until a
simulator runs these, the hardware claim remains a reported blocker, not a result.
