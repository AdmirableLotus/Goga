# W-07 CP-028 P4 — Goga-MAC hardware verification milestone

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

## Toolchain status on the current host (honest blocker)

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
