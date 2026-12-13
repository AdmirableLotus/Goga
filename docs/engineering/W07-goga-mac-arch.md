# Goga-MAC Architecture — Next Milestone

W-07 CP-039 P4. This document describes the next architectural milestone for the Goga-MAC
AI processor after the verified scalar MAC unit and parameterized N×M array (CP-037/CP-038).

No claim is made about physical performance, silicon area, power efficiency, or timing
without appropriate measurements from a real synthesis and place-and-route run. All figures
below are design targets and analysis, not measured results. The RTL toolchain blocker
(no iverilog/verilator/yosys on this host) means no RTL simulation or synthesis has been
executed here; these remain blockers until a toolchain-capable host runs the flows.

---

## 1. Parameterized Processing Elements

The scalar MAC unit (`goga_mac.sv`) is the atom: one signed INT8×INT8 multiply into a
sticky-overflow INT32 accumulator. The array (`goga_mac_array.sv`) instantiates ROWS
processing elements (PEs) in parallel via `generate`/`genvar`, each receiving the same
activation scalar `x_in` and its own weight `w_col[i]`.

Next milestone: make each PE independently parameterizable in accumulator width (ACC_W)
and optionally in operand width, so mixed-precision arrays can be explored without
changing the top-level interface. The parameter `ACC_W` is already threaded through
`goga_mac_array` to each `goga_mac` instance.

---

## 2. Weight and Activation Buffers

The current array has no on-chip storage: the host must drive one column of weights
(`w_col[ROWS-1:0][7:0]`) and one activation scalar (`x_in[7:0]`) per clock cycle.

Next milestone: add a weight buffer (a register file or SRAM macro, ROWS×COLS×8 bits)
and an activation buffer (COLS×8 bits) so a full matrix-vector multiply can be initiated
with a single load command rather than requiring the host to stream every column.

Memory bandwidth requirement (no measurement — design target only):
- Weight buffer load: ROWS × COLS × 8 bits per matrix-vector multiply.
- Activation buffer load: COLS × 8 bits per matrix-vector multiply.
- For a 4×4 INT8 array: 128 bits weights + 32 bits activations = 160 bits per MVM.
- For an 8×8 INT8 array: 512 bits weights + 64 bits activations = 576 bits per MVM.

These are register-transfer-level estimates. Actual memory bandwidth depends on the
memory interface width, clock frequency, and pipeline depth — none of which have been
measured on this host.

---

## 3. Matrix-Vector Execution Control

The current array requires the host to assert `en=1` for exactly COLS consecutive cycles,
driving one column per cycle. There is no internal sequencer.

Next milestone: add a control unit that accepts a single `start` pulse, reads columns
from the weight buffer sequentially, and drives the internal `en` signal for COLS cycles.
The control unit tracks the column index with a COLS-bit counter and asserts `done` when
the accumulation is complete.

Interface addition (proposed, not yet implemented in RTL):
```
input  logic        start,     // begin a matrix-vector multiply
output logic        busy,      // high while accumulating
output logic        done,      // pulses high for one cycle when result is valid
```

---

## 4. Output-Valid Signaling

The current array has no output-valid signal: the host must count COLS cycles after
asserting `en` to know when `acc[ROWS-1:0]` holds the final result.

Next milestone: the control unit asserts an `output_valid` signal (equivalent to `done`
above) exactly one cycle after the last accumulation step. This decouples the consumer
from needing to track the column count externally.

---

## 5. Memory Bandwidth Requirements

Bandwidth analysis (design-target estimates, not measured):

| Config  | Weights (bits) | Activations (bits) | Total per MVM |
|---------|---------------|--------------------|---------------|
| 4×4 INT8  | 128           | 32                 | 160 bits      |
| 8×8 INT8  | 512           | 64                 | 576 bits      |
| 16×16 INT8 | 2048         | 128                | 2176 bits     |

At a hypothetical 100 MHz clock with a 4×4 array, one MVM takes 4 cycles = 40 ns.
Sustained throughput would require the weight buffer to be reloaded in ≤4 cycles for
back-to-back MVMs. These are not measured results — they are arithmetic from the
design parameters. Actual throughput depends on synthesis, place-and-route, and the
memory subsystem, none of which have been run on this host.

---

## 6. Cycle-Count and Throughput Measurement

Current cycle count (verified by TypeScript reference model, not RTL simulation):
- One matrix-vector multiply on an N×M array: exactly M clock cycles (one per column).
- Reset: 1 cycle (async, combinational).
- Sync clear: 1 cycle.

Throughput measurement plan (requires RTL toolchain — currently a blocker):
1. Run `goga_mac_array_tb.sv` under iverilog/vvp and count `$time` between `start` and
   `done` assertions.
2. Run Yosys synthesis (`arrayCommand` in `synthesisPlan()`) to get cell count and
   estimated critical path.
3. Run place-and-route (e.g. nextpnr for iCE40/ECP5) to get actual Fmax.

Until those runs complete on a toolchain-capable host, no claim is made about MHz,
GOPS, or power. The TypeScript reference model confirms arithmetic correctness; it does
not measure hardware performance.

---

## Blockers

- No RTL simulator (iverilog/verilator) on this host — RTL not compiled or simulated.
- No synthesis tool (yosys) on this host — no gate count, area, or timing estimate.
- Weight/activation buffers not yet implemented in RTL.
- Control unit (`start`/`busy`/`done`) not yet implemented in RTL.
- Output-valid signaling not yet implemented in RTL.

All software arithmetic is verified (TypeScript model vs independent BigInt reference,
1805/1805 tests passing at CP-039). RTL verification remains blocked pending toolchain
installation on a capable host.
