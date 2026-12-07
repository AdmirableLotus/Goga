# W-06 — Electrical-engineering laboratory (foundation)

Branch `feature/w06-electrical-engineering` (off `feature/w05-defensive-cyber`, so it can reuse the
W-05 evidence core). An isolated, offline circuit-simulation laboratory. Pure arithmetic over the
values handed in — no hardware, no measurement, nothing external.

## Reuses the W-05 trusted-evidence architecture

The EE lab (`src/main/services/eelab/`) is built on the same architecture as the security lab (W-05),
reusing it directly:

- the `exactHash` canonical, no-rounding hashing primitive from `seclab/evidence`;
- a **trusted module registry** — only modules registered via `registerSimModule` run; `runSimulation`
  refuses any other, and a kind cannot be re-registered to a different module;
- **reproducible, tamper-evident reports** — `reproduceSimulation` re-runs the simulator and
  recomputes the fingerprint from the stored report, so any altered field is detected; the
  fingerprint excludes ids/timestamps, so a re-run at a different time matches.

A `SimulationReport` additionally records the **analytical comparison**: the error between the
simulation and the closed-form result, the tolerance, and `ok = error ≤ tolerance`.

## Modules

- `units.ts` — unit and component-value validation. `validateValue(name, value, unit)` rejects NaN,
  infinity and out-of-range values (a resistance must be a positive, finite number of ohms; a
  capacitance positive farads; a voltage any finite value). `parseSi` reads SI-suffixed values
  (`4.7k` → 4700, `10u` → 1e-5, `2.2M` → 2.2e6).
- `circuits.ts` —
  - **Resistor divider**: `Vout = Vin·R2/(R1+R2)`, with the loop current and an independent closed-form
    cross-check (`error ≈ 0`).
  - **RC step response**: a capacitor charging through a resistor from a step input, integrated with
    forward Euler and compared bar-for-bar against the analytical `v(t) = Vin·(1 − e^(−t/τ))`. The
    integration error shrinks as the time step shrinks — the basis for the numerical-accuracy tests.
- `lab.ts` — the registry, `runSimulation`, `reproduceSimulation`, and the two trusted modules
  (`resistor-divider`, `rc-step`).

## Honest scope and safety

- **Offline by construction, NOT OS-enforced containment** — exactly as W-05. The simulators are pure
  functions; the repository's static-import test over `eelab/` is a guard (no `net/http/https/dns/
  child_process/tls`, no `fetch`/`exec`/`spawn`), not a sandbox.
- Not wired into anything else. W-01 stays frozen at `760763f`; nothing is merged to main or deployed.

## Evidence (local run, 2026-12-06)

- `node_modules/.bin/vitest run src/main/services/__tests__/w06-electrical-engineering.test.ts` →
  **12 passed** (unit validation, resistor divider, RC simulation vs analytical + numerical accuracy,
  the trusted/reproducible/tamper-evident lab, and the offline guard).
- `npx tsc -p tsconfig.main.json --noEmit` → 0; `npx tsc -p tsconfig.json --noEmit` → 0;
  `npm run build:main` → 0.

## CP-021 corrections + new circuits + digital logic

Circuit-integration corrections (regression tests; the behavioral ones fail against `0b0396e`):

1. **Maximum step count / resource limit** (`MAX_STEPS`) — a tiny dt that would take > 2,000,000
   steps is refused instead of looping unbounded.
2. **Derived-value validation** — every computed value (tau, voltages, currents, maxError) is checked
   finite; a non-finite derived value throws.
3. **Stable forward Euler** — RC refuses `dt ≥ 2·RC`; RLC refuses a dt that does not resolve the
   fastest eigenvalue (≈ 2α when overdamped), so an unstable integration is never run.
4. **Exact endpoint** — the final sample lands on exactly `tEnd` even when `tEnd` is not a multiple
   of `dt` (a final partial step).
5. **Numerical convergence** — `rcStepConvergence` reports the error at decreasing time steps; a test
   verifies it shrinks.

New circuits, each compared against an independent analytical reference:

- **Resistor networks** — series (Σ) and parallel (1/Σ(1/R), or R₁R₂/(R₁+R₂) for two).
- **Kirchhoff's laws** — a series loop with a KVL residual (Vin − Σdrops ≈ 0) and KCL by construction.
- **RC discharge** — `v(t) = V₀·e^(−t/τ)`, numeric vs analytical.
- **Series RLC step** — capacitor voltage, numeric (forward Euler on [i, v_C]) vs the analytical
  response for underdamped / critically-damped / overdamped regimes.

**Bounded digital-logic laboratory** (`digital.ts`): Boolean gates (and/or/not/xor/nand/nor/xnor),
bounded truth tables (≤ `MAX_TT_INPUTS` inputs), half/full adders, ripple-carry addition, and binary
arithmetic with an overflow flag — every result checked against ordinary integer arithmetic; widths
bounded by `MAX_BITS`. This is the on-ramp to Verilog / FPGA / AI-accelerator work.

Evidence (2026-12-06): `w06-electrical-engineering.test.ts` **25/25** (12 + 13; the behavioral circuit
defects demonstrated failing on `0b0396e`); full suite **1641/1641**; tsc main+renderer 0; build:main 0.

## CP-022 engineering corrections

Each behavioral defect has a regression test that fails against `c1a697e` and passes after:

- **Unsigned 32-bit conversion.** `bitsToUint`/`uintToBits` use arithmetic (`2**i`, `Math.floor(v/2**i)%2`)
  instead of JS's signed bit-shifts, so the full `0..0xFFFFFFFF` range (bit 31, all-ones) is exact.
  Tested: `0x80000000`, `0xFFFFFFFF`, maximum-width addition, carry, overflow and wraparound.
- **RLC stability from actual eigenvalues.** `rlcStabilityBound(α, ω0)` gives the exact forward-Euler
  bound — `2/(α+√(α²−ω0²))` overdamped, `2α/ω0²` under/critically damped. A LIGHTLY damped circuit
  (small α) now correctly requires a very small dt; a dt the old `ω0·dt<0.2` heuristic wrongly admitted
  (and that would grow without bound) is refused.
- **Convergence vs analytical.** `rlcStepConvergence` confirms the RLC error shrinks as dt decreases,
  against the analytical reference (alongside `rcStepConvergence`).
- **Immutable, approved modules.** `registerSimModule` freezes the module (immutable) and refuses any
  kind not in `APPROVED_SIM_KINDS`, restricting the trusted set to approved simulators.

Evidence (2026-12-06): `w06-electrical-engineering.test.ts` **31/31** (25 + 6; the CP-022 defects
demonstrated failing on `c1a697e`); full suite **1647/1647**; tsc main+renderer 0; build:main 0.

## Next increments (the stated roadmap)

SPICE-style transient simulation (nodal analysis, more components), digital logic, Verilog/
SystemVerilog, FPGA development, and Goga's AI-accelerator research — each plugging in as a further
trusted `SimModule` on this same evidence core.
