# W-01 — Risk-State Hardening: Acceptance Record

**Workstream:** W-01 (risk-state hardening for the trading order-submission path)
**Frozen baseline:** commit `760763f` on `feature/risk-state-hardening`.
**Status: FROZEN — RESTRICTED DEVELOPMENT BASELINE. NOT FULLY ACCEPTED.**

> Execution safety is **not** fully accepted. Independent review confirmed substantial improvement
> but did not accept the execution path. This baseline is frozen at `760763f`: the W-01 trading-
> safety code is not expanded further, and **broker order execution stays disabled** — paper only,
> the live-money switch off, no merge to `main`, no deploy. The self-development work (W-03) now
> protects every file below from being changed by Goga's own loop (see that guard change), so the
> frozen safeguards cannot be weakened from inside the app.
>
> The per-requirement sections below record behaviour **verified by local, mocked tests only**.
> That is NOT independent acceptance, and no requirement here is marked "passed". See
> **Outstanding / not accepted** for what a reviewer has not signed off.

This document describes ACTUAL behaviour of the code on this branch, not intentions, and is the
retrievable source of truth for W-01's tracker IDs. Future coding assistants: read this file rather
than guessing tracker IDs. Internal defect IDs from the original workstream: **D-022** (final
revalidation at submission), **D-023** (atomic, fail-closed state), **D-024** (one limit set on
every path), **D-025** (immutable journal). Later hardening tickets: **T-089 / T-094 / T-095**.

## Outstanding / not accepted (do not mark these passed)

- **Execution safety not independently accepted.** All evidence is local and mocked; no live or
  paper broker round-trip has been reviewer-verified. Treat every requirement below as
  *locally verified, acceptance pending*, never as accepted.
- **Broker is mocked everywhere.** Alpaca's real `orders:by_client_order_id`, bracket/OTO and
  liquidation responses, partial-fill timing, and pagination past 200 orders are unproven against
  the live API.
- **Share-based sell eligibility is broker-path only.** The practice-desk and venue paths still fall
  back to the dollar calculation; signed-share eligibility there is not implemented or verified.
- **Pagination.** Adoption of un-reserved working orders relies on a 200-order read window; a larger
  book is unverified.
- **Forex practice ledger** (`fxClose`/`fxOrder`) is outside the broker kill-switch gate by
  construction — acceptable for local simulation, but not reviewed as a safeguard.
- Until a reviewer accepts the execution path, **broker execution remains disabled**.

## Scope rules (standing)

- Do **not** weaken safeguards, merge to `main`, deploy, or enable real-money trading without the
  owner's explicit approval.
- Do **not** expand W-01 beyond these acceptance requirements. New capabilities belong to W-02+.
- Tests never contact a live broker; all broker I/O is mocked, and the execution tests count the
  actual HTTP requests made.

## Acceptance requirements → behaviour → tests

### T-094 — Reconciliation persistence fails closed; sends blocked until it succeeds
- **Behaviour:** `risk/reservations.ts` `reconcileReservations` returns `{ ok: false }` when the
  state commit throws or the state is unreadable (never applied-in-memory-and-reported-success).
  The SHARED gate `risk/reconcileGate.ts` tracks per-mode reconcile success; `ensureReconciled`
  runs on the broker, practice-desk and venue send paths and refuses to submit until a reconcile
  has landed. A failed reconcile leaves the gate closed so the next send retries.
- **Tests:** `risk-fault-injection.test.ts` (commit-throws / unreadable → `ok:false`);
  `risk-e2e-execution.test.ts` ("a reconcile that fails to read the broker BLOCKS the send: zero
  POST /orders", on broker, practice-desk and venue paths — asserted by counting POST requests).

### T-089 / T-095 — Ambiguous and in-flight reservations released only on definitive evidence
- **Behaviour:** elapsed time NEVER releases a reservation, and neither does mere absence from a
  (possibly paginated) order list. `resolveFromBroker` matches by EXACT identity only — the durable
  `client_order_id` or the broker order id — never by symbol/side/size similarity. A reservation
  that is not matched in the records to hand is resolved by a definitive `orderByClientId` lookup:
  a 404 releases it, a found order is classified by status, and a thrown/unreachable lookup keeps it
  (fail closed). This covers a reservation with no broker id yet (a crash between reserve, send and
  acknowledgement): it is resolved by the same definitive lookup, not by a grace timer.
  `classifyOrderStatus`/`isTerminal`: `filled` and `canceled`/`cancelled`/`rejected`/`expired`/
  `replaced` are terminal (released; a fill is now a position), `partially_filled` is still working.
- **Tests:** `risk-fault-injection.test.ts` (time-never-releases; 404-releases; filled-releases;
  working-kept; unreachable-stays-ambiguous; partially-filled-kept); `risk-ambiguity.test.ts`
  (evidence-only matching; lifecycle); `risk-e2e-execution.test.ts` restart-recovery cases (the
  by-client-order-id lookup request is actually counted).

### Item 1 — Reservations: no time-based expiry, crash handling, no silent discard
- **Behaviour:** (a) a reservation without a broker id is no longer released on a grace timer — it is
  resolved by the definitive lookup above; (b) crashes between reserve/send/ack are recovered by
  that lookup on the next reconcile; (c) `reserveBeforeSend` REFUSES (fail closed) when the mode's
  reservation book is already full (`MAX_RESERVATIONS`) rather than slicing off — and discarding —
  the oldest active commitment; reconcile keeps the whole book rather than slicing it.
- **Tests:** `risk-fault-injection.test.ts`; `risk-round2.test.ts` (absent-order released only via a
  404 lookup; other-mode reservation untouched).

### Item 2 — Reconcile only within the correct mode; exact identity; pagination-conservative
- **Behaviour:** `reconcileReservations` processes only reservations whose `mode` matches the
  reconcile's mode and carries every other-mode reservation through untouched (a paper reconcile
  never releases a live reservation). Release requires exact-identity evidence or a definitive 404;
  absence from a truncated page never releases. Adopted broker orders are labelled with the actual
  mode (no `paper` hardcode).
- **Tests:** `risk-round2.test.ts` ("reconcile leaves OTHER-mode reservations untouched"; "released
  ONLY via a definitive 404 lookup").

### Item 3 — Per-order cap and share-based sell eligibility (`risk/orders.ts`, `risk/exposure.ts`)
- **Behaviour:** the absolute per-order cap is the un-raisable `LIMIT_FLOORS.maxOrderNotional`
  floor, merged downward, and applies to every growth order. Sell eligibility is computed from
  SIGNED share quantities: `heldShares` (long +, short −), less working-sell UNFILLED remainder
  (`qty − filled_qty`), unsent-sell and reserved-sell shares. A flat or short position has zero
  sellable shares, so a sell against it is refused as a would-be short — the previous absolute-value
  model could treat a short as sellable. The broker path supplies signed shares and `filled_qty`;
  paths that cannot fall back to the dollar calculation.
- **Tests:** `risk-round2.test.ts` (overlapping sells; sell-larger-than-holding refused);
  `risk-state-workstream.test.ts` D-024 (floors); the share model is exercised through the broker
  path in `risk-e2e-execution.test.ts`.

### Item 4 — No unauthorised execution-policy exemptions; nothing bypasses the kill switch
- **Behaviour:** `closePosition` (the real broker `DELETE /positions`) now reads the risk state and
  REFUSES when halted or when the state cannot be read; it does not bypass the kill switch. The
  separately-submitted crypto protective stop reads the kill switch before it is placed, is reserved
  before it is sent, and holds an unclear answer as ambiguous. Reducing orders remain exempt from
  the GROWTH caps only (a factual property of the risk design — not described here as owner-approved);
  the kill switch and daily-loss halt still apply to them. The forex path is a local practice ledger
  (no broker order) and is out of the broker kill-switch gate by construction.
- **Tests:** `risk-e2e-execution.test.ts` ("a halted account refuses a position close: zero DELETE
  /positions").

### Item 5 — Market-data timestamp validation
- **Behaviour:** the broker share-pricing path validates the daily bar's OWN timestamp
  (`risk/clock.ts` `marketDataStale`, ~6-day bound to clear holiday weekends), so an old bar fetched
  just now is refused as stale market data; a real-time position price is not subject to the bound.
- **Tests:** `risk-clock.test.ts` covers `marketDataStale`; the broker path wires it at submission.

### Item 6 — Reconciliation is a SHARED prerequisite across all execution paths
- **Behaviour:** `risk/reconcileGate.ts` holds one per-mode gate used by the broker door
  (`broker/service.ts`), the automatic-trading practice desk (`trading/paperTrading.ts`, reached by
  the auto-trader via `paperTrading().order()`), and the venue loop (`venues/alpaca.ts`). Concurrent
  callers share one in-flight reconcile (startup race); failure keeps the gate closed; success opens
  it until process restart.
- **Tests:** `risk-e2e-execution.test.ts` — gate blocks a send on all three paths (POST count 0),
  clean send on all three paths (POST count 1), the race dedupe (reconcile runs once), and restart
  recovery (a persisted ambiguous reservation resolved by a counted definitive lookup).

### Item 5 of the request — Full verification
See **Evidence**.

## Evidence (local run, commands)

`node_modules/.bin/vitest run`, `npx tsc -p tsconfig.main.json --noEmit`,
`npx tsc -p tsconfig.json --noEmit`, `npm run build:main`. Exact counts are in the commit message
for the reviewed commit. There is no separate packaged-binary step in this workstream; the app is
TypeScript-compiled by the build.

## Remaining limitations (honest)

1. The broker is mocked in every test; Alpaca's real `orders:by_client_order_id`, bracket/OTO and
   liquidation responses are exercised against fakes, not a live endpoint.
2. `orderByClientId` treats only HTTP 404 as "definitely not placed"; any other failure is `unknown`
   and keeps the reservation (fail closed), which can hold a reservation across a prolonged broker
   outage — intentional (over-counting is the safe direction).
3. Share-based sell eligibility is active where a path supplies signed share quantities (the broker
   path does); other paths fall back to the dollar calculation.
4. The share-based reconcile/add-loop reads the recent order set with `limit=200`; RELEASE decisions
   do not depend on that window (they use the per-id lookup), but adoption of un-reserved working
   orders does.
5. The forex practice ledger (`fxClose`/`fxOrder`) is local simulation and is not routed through the
   broker kill-switch gate; only the real Alpaca broker path is.
