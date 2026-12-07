# W-08 — Nodal Analysis (MNA DC operating-point solver)

Branch `feature/w08-nodal-analysis` (off `feature/w06-electrical-engineering` at `408804b`), reusing
the W-06 eelab foundation and the W-05 trusted-evidence architecture.

## What it implements (`src/main/services/eelab/nodal.ts`)

A **Modified Nodal Analysis (MNA)** DC operating-point solver for netlists containing:

- **R** — resistor (conductance stamp into the G matrix)
- **V** — independent voltage source (extra branch-current variable, B/C matrix stamps)
- **I** — independent current source (RHS stamp)
- **C** — capacitor (DC open circuit — no stamp)
- **L** — inductor (DC short circuit — treated as a 0 V voltage source)

The MNA system `[G B; C D] · [v; i] = [I_rhs; E]` is assembled by stamping each element, then
solved with **Gaussian elimination with partial pivoting**. Singular/near-singular matrices
(floating nodes, conflicting voltage sources) are detected and reported honestly.

### Verification

Every result carries two independent accuracy checks:

1. **Residual ‖Ax − b‖∞** — how well the solution satisfies the assembled MNA equations.
2. **KCL residual at each node** — sum of currents leaving each non-ground node, computed
   independently from the solved node voltages and branch currents.

`ok = residual < NODAL_TOLERANCE && kclError < NODAL_TOLERANCE` (tolerance = 1e-9).

Analytical reference helpers (`analyticalDivider`, `analyticalCurrentDivider`, `analyticalThevenin`)
provide independent closed-form cross-checks used in the tests.

### Bounds

- `MAX_NODES = 64` — keeps the matrix small and the solver O(n³) fast.
- `MAX_ELEMENTS = 256`
- `PIVOT_THRESHOLD = 1e-12` — below this a pivot is treated as singular.

## Lab integration

`nodalDcModule` is registered as a trusted `SimModule` (kind `'nodal-dc'`) in `lab.ts`.
`APPROVED_SIM_KINDS` is extended to include `'nodal-dc'`. `EE_MODULES` now contains 7 modules.
Reports are reproducible and tamper-evident via the W-05 `exactHash` fingerprint.

## Honest scope

DC operating point only — no transient simulation (that requires time-stepping the C/L stamps,
a separate increment). Pure arithmetic; no I/O, no hardware, no external dependencies.

## Evidence (local run, 2026-12-10)

- `npx vitest run src/main/services/__tests__/w08-nodal-analysis.test.ts` → **22/22 passed**
  (resistor divider, asymmetric divider, current source, current divider, T-network + Thevenin,
  multiple voltage sources, capacitor DC open, inductor DC short, Wheatstone bridge, input
  validation × 5, singular matrix detection, lab integration × 4, offline guard).
- `npx tsc -p tsconfig.main.json --noEmit` → 0.
- Full suite: **1685/1685** (S4c skip is a pre-existing focus/hwnd test unrelated to W-08).

## Next increments

- Transient MNA (stamp C as `C/dt` and L as `L/dt` companion models, backward Euler or trapezoidal).
- Dependent sources (VCVS, CCCS, VCCS, CCVS) — four more stamp types.
- SPICE-style `.op` / `.tran` / `.ac` analysis modes.
- W-01 stays frozen at `760763f`; nothing merged to main.
