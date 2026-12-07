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

## Next increments (the stated roadmap)

SPICE-style transient simulation (nodal analysis, more components), digital logic, Verilog/
SystemVerilog, FPGA development, and Goga's AI-accelerator research — each plugging in as a further
trusted `SimModule` on this same evidence core.
