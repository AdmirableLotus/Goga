# W-01 — Risk-State Hardening: Acceptance Record

**Workstream:** W-01 (risk-state hardening for the trading order-submission path)
**Branch:** `feature/risk-state-hardening` — **not merged to `main`; paper trading only; real-money trading stays off.**
**Status:** implemented and verified locally; awaiting independent acceptance before W-02.

This document is the retrievable source of truth for W-01's tracker IDs, what each requires, which
tests prove it, and what is deliberately out of scope. Future coding assistants: read this file
rather than guessing tracker IDs. Related internal defect IDs from the original workstream:
**D-022** (final revalidation at submission), **D-023** (atomic, fail-closed state), **D-024** (one
limit set on every path), **D-025** (immutable journal with separate revisions).

## Scope rules (standing)

- Do **not** weaken safeguards, merge to `main`, deploy, or enable real-money trading without the
  owner's explicit approval.
- Do **not** expand W-01 with unrelated features. New capabilities belong to W-02+.
- Tests never contact a live broker or external service; all broker I/O is mocked.

## Acceptance requirements and test mappings

### T-094 — Startup reconciliation persistence must fail closed
Do not swallow write failures; block new submissions until reconciliation succeeds.

- **Implementation:** `risk/reservations.ts` `reconcileReservations` returns `{ ok: false, problem }`
  when the state commit throws (it is never applied-in-memory and reported as success) and when the
  state is unreadable. `broker/service.ts` `reconcileOrderReservations` sets a per-mode
  `reconciled` flag only on a successful, persisted reconcile; `ensureReconciled(mode)` runs in
  `sendOrder` before anything is sent and refuses when reconciliation has not landed.
- **Tests:**
  - `__tests__/risk-fault-injection.test.ts` → "T-094 — reconciliation persistence fails closed"
    (commit throws → `ok:false` / "could not be written"; unreadable state → `ok:false`).
  - `__tests__/risk-state-workstream.test.ts` → "W-01 item 2 …" (reserve write-failure and
    unreadable-state both fail closed before any send).

### T-089 and T-095 — Ambiguous reservations released only on definitive evidence
Never release an ambiguous order reservation solely because ~120 s elapsed. Require definitive
broker reconciliation using durable client order IDs, across filled / cancelled / rejected /
partially-filled orders.

- **Implementation:** `risk/ambiguity.ts` `resolveFromBroker` matches on evidence only (durable
  `client_order_id`, then symbol/side/size) and no longer has any time-based release;
  `classifyOrderStatus`/`isTerminal` classify the lifecycle. `reconcileReservations` resolves an
  ambiguous reservation by a definitive `lookupByClientId` (a 404 → released; found → classified by
  status; a thrown/`'unknown'` lookup → kept ambiguous). `broker/client.ts` `orderByClientId`
  performs the definitive lookup (404 → `null`; other errors throw). `AMBIGUOUS_SETTLE_MS` is now
  only a re-check hint, never a release trigger.
- **Tests:**
  - `__tests__/risk-fault-injection.test.ts` → "T-089 / T-095 …": elapsed time never releases; a
    404 releases as not-placed; a found-filled order releases (now a position); a found-working
    order is kept; a lookup that throws leaves it ambiguous; a `partially_filled` order is kept.
  - `__tests__/risk-ambiguity.test.ts` → "resolveFromBroker matches on EVIDENCE only…" and "order
    lifecycle classification…".
  - `__tests__/risk-round2.test.ts` → "reconcile is status-aware: a FILLED order releases its
    reservation…".
  - `__tests__/risk-state-workstream.test.ts` → "W-01 item 3 …" (an id-less 200 is held ambiguous
    and never re-sent, through the real `BrokerService`).

### Item 3 — All broker execution paths obey the shared safety policy
Automatic trading, position closing, and protective orders.

- **New / growth orders:** the broker door (`broker/service.ts`), the practice desk
  (`trading/paperTrading.ts`) and the venue path (`venues/alpaca.ts`) all run `finalRiskRefusals`
  / `submissionRefusals`, validate the signed quantity (`validateQuantity`/`validateNotional`), and
  `reserveBeforeSend` before sending. The venue path's quantity validation was added in this
  workstream (was previously missing).
- **Automatic trading:** `src/main/sleepMode.ts` places via `paperTrading().order()` and closes via
  `paperTrading().closePosition()` — i.e. the same gated paths, not a private one. Covered by
  `__tests__/autotrader-paper-gate.test.ts` and `__tests__/auto-trader.test.ts`.
- **Protective orders:** stop-loss / take-profit ride the parent order as a bracket/OTO and are
  validated and reserved with it.
- **Position closing (deliberate exemption, verified not a bypass):** `closePosition` liquidates the
  whole position (`DELETE /positions/{symbol}`) after cancelling the symbol's open protective
  orders. It only reduces risk, flattens to zero (cannot open a short), is idempotent-safe (a second
  close finds no position and refuses), and carries no sizing decision — so the growth-cap /
  signed-quantity / reservation machinery does not apply to it by design.
- **Tests:** `__tests__/venue-loop.test.ts`, `__tests__/venue-guard.test.ts`,
  `__tests__/trading.test.ts`, plus the auto-trader tests above.

### Item 4 — Caps, signed quantities and timestamps enforced without unauthorized exceptions
- **Absolute order cap:** `risk/limits.ts` `LIMIT_FLOORS.maxOrderNotional` ($2,000) cannot be raised
  by settings. **Effective position cap:** limits merge downward only (stricter of broker/trading).
  Tests: `__tests__/risk-state-workstream.test.ts` → "D-024 …"; `__tests__/risk-round2.test.ts` → §7.
- **Signed quantities:** `risk/quantities.ts` refuses negative (never abs()'d into a short), zero,
  fractional-where-whole-only, and non-finite; the validated number is the number sent. Crypto uses
  fractional rules (`integerShares: !crypto`). Tests: `__tests__/risk-quantities.test.ts`.
- **Timestamps:** `risk/clock.ts` accepts only full ISO-8601 UTC; measures age on a monotonic clock
  so a wall-clock jump cannot mislead; refuses missing / unreadable / future / stale by name. A
  durable `held` reservation is exempt from the 60 s account-snapshot bound (its lifetime is
  reconciliation's job), but a future/unreadable stamp is still refused. Tests:
  `__tests__/risk-clock.test.ts`; `__tests__/risk-round2.test.ts` (held-reservation age policy).

### Item 5 — Fault injection, full regression, typechecks, build
See **Evidence** below.

## Evidence (local run)

Run with `node_modules/.bin/vitest run`, `npx tsc -p tsconfig.main.json --noEmit`,
`npx tsc -p tsconfig.json --noEmit`, `npm run build:main`.

- Fault-injection suite `risk-fault-injection.test.ts`: **8/8 pass**.
- Risk + execution-path suites (`risk-*`, `venue-*`, `trading*`, `auto*`): pass (see commit message
  for the exact per-file counts at the reviewed commit).
- Full suite, both typechecks and the main build: all green at the reviewed commit (counts in the
  commit message). The renderer/full application build is TypeScript-compiled; there is no separate
  packaged-binary step in this workstream.

## Remaining limitations (honest)

1. **Startup reconcile is fire-and-forget in `index.ts`, with a lazy gate.** The submission gate
   (`ensureReconciled`) also runs reconciliation on demand on the first send, so a send cannot
   proceed un-reconciled; but the dedicated startup call does not block the UI. A mode whose first
   reconcile fails has its flag left `false`, so sends stay blocked until a reconcile succeeds.
2. **Broker is mocked in every test.** Alpaca's real `orders:by_client_order_id`, bracket/OTO and
   liquidation responses are exercised against fakes, not a live endpoint.
3. **`orderByClientId` treats only HTTP 404 as "definitely not placed."** Any other failure is
   `unknown` and keeps the reservation ambiguous (fail-closed), which can hold a reservation across
   a prolonged broker outage — intentional (over-counting is the safe direction) but worth noting.
4. **Pagination.** The reconcile order reads use `limit=200`; the definitive per-order lookup does
   not depend on that window, but the add-loop's adoption of un-reserved working orders does.
5. **`closePosition` is not gated by the kill switch** by design (flattening is a safe action under
   a halt). If policy should instead forbid closes under a halt, that is a W-02 decision.
