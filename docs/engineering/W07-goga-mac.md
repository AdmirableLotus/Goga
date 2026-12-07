# W-07 — Goga-MAC v0 (educational INT8 multiply-accumulate accelerator)

Branch `feature/w07-goga-mac` (off the corrected W-06 `3710a76`, so it reuses the fixed digital
arithmetic and the evidence core). An isolated AI-accelerator research prototype: a verified
arithmetic reference model plus a SystemVerilog RTL design. Pure, offline, integer arithmetic; no
hardware is driven.

## What it implements (`src/main/services/maclab/`)

- **Signed INT8 multiplication** — `int8Mul` (−128..127 inputs, exact INT16-range product).
- **INT32 accumulation with explicitly defined overflow** — `accumulateInt32` supports two documented
  modes: **WRAP** (two's-complement, `wrapInt32`, with a sticky overflow flag) and **SATURATE** (clamp
  to the INT32 range, with a saturation flag). This is the behaviour the RTL implements (wrap).
- **Multiply-accumulate reference model** — `macStep(acc, a, b)`.
- **Vector dot product** — `dotProduct(a, b, mode)`, the MAC's headline operation.
- **Independent verification** — `report.ts` compares the reference model against an independent
  **exact BigInt** computation (then folded to the chosen overflow mode) over **boundary values**
  (±max, ±min, zero, a deliberately overflowing 200k-term vector) and **deterministic randomized
  vectors**. Reports are fingerprinted (reusing the W-05 `exactHash`) so a verification run is
  reproducible and tamper-evident (`verifyMac` / `reproduceMac`).

## SystemVerilog RTL (`src/main/services/maclab/rtl/`)

- `goga_mac.sv` — the MAC unit: signed 8×8→16 product, sign-extended INT32 accumulate (two's-
  complement wrap), sticky signed-overflow flag, sync clear / async reset.
- `goga_mac_tb.sv` — a self-checking testbench that drives boundary + randomized vectors and compares
  the DUT against a 64-bit exact reference folded to INT32 (the same check the TS verifier performs).

## Blocker — RTL simulation not available here (reported, not faked)

This repository host has **no RTL simulator** (`iverilog`, `vvp`, `verilator`, `vlog`, `vsim` are all
absent), so the SystemVerilog has **not been compiled or simulated here**, and no RTL simulation
result is claimed. The `.sv` files are design artifacts. The *arithmetic* is genuinely verified — by
the TypeScript reference model against independent BigInt computation — and the RTL mirrors that
model exactly (wrap + sticky overflow). To run the RTL on a toolchain-capable host:

```bash
iverilog -g2012 -o goga_mac_tb src/main/services/maclab/rtl/goga_mac.sv src/main/services/maclab/rtl/goga_mac_tb.sv
vvp goga_mac_tb   # expect: PASS: goga_mac matches the exact reference
```

## Evidence (local run, 2026-12-06)

- `node_modules/.bin/vitest run src/main/services/__tests__/w07-goga-mac.test.ts` → **10 passed**
  (INT8 multiply, INT32 wrap/saturate accumulate, MAC, dot product vs BigInt on boundary + 200
  randomized vectors + an overflow case, reproducible reports, RTL artifacts present).
- `npx tsc -p tsconfig.main.json --noEmit` → 0; `npx tsc -p tsconfig.json --noEmit` → 0; full suite
  **1657/1657**; `npm run build:main` → 0.

## Limitations / next steps

- The reference model is verified; the RTL is unsimulated here (blocker above). Simulate + a
  self-checking cocotb/SV-UVM flow on a toolchain host is the next step.
- v0 is a single scalar MAC + dot product; a systolic/vector array, quantization scales and an FPGA
  synthesis flow are future increments. W-01 stays frozen at `760763f`; nothing merged to main.
