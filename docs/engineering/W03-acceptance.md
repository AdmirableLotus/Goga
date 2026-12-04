# W-03 — Supervised Self-Development: Acceptance Record

**Workstream:** W-03 (Goga inspects its own repository, reproduces a real defect with a failing
regression test, fixes it on an isolated copy, verifies and self-reviews, and installs only on a
bound owner approval — with a verified rollback).
**Branch:** `feature/w03-self-development` (off the frozen W-01 baseline `760763f`).
**Status:** IMPLEMENTED on an isolated branch, locally verified. **Not independently accepted; not
merged, not deployed; broker execution stays disabled** (see [W01-acceptance.md](./W01-acceptance.md)).

This document describes ACTUAL behaviour of the code on this branch. Future coding assistants:
read this file. Defect IDs: **D-046** (shared security boundary + disposable workspace),
**D-047** (reproduce-fix-verify, red→green), **D-048** (approval integrity + verified rollback).
Acceptance tests: **T-102…T-106** and **T-091**.

## The engines (no third engine was created)

Two self-development engines already existed and were EXTENDED, not duplicated:

- `src/main/services/evolution/loop.ts` — `EvolutionLoop`: the supervised loop (review → propose →
  apply to a private git copy → verify → await approval → install with rollback → retain lessons).
- `src/main/services/selfImprove.ts` — the older `Workshop` (green-only test flow, merge-on-approval).

The shared policy and the red→green classifier live in small pure helpers both can use:
`src/main/services/evolution/guard.ts` (the ONE boundary + the disposable-workspace env) and
`src/main/services/evolution/redgreen.ts` (the red→green verdict).

## D-046 — One shared self-development security boundary + disposable workspace

- **One policy, both engines.** `guard.changeRefusals(edits)` is the single rulebook: canonical
  repo-relative paths; only `.ts/.tsx` under `src/`; every protected file; and the content blockers
  (live trading address, key encryption, shell network calls, git hooks, self-reload). `loop.ts`
  `planProblems` and `selfImprove.ts` `safetyProblems` now BOTH delegate to it. The legacy workshop
  previously allowed edits to the risk, broker, approval and self-development files (it only *flagged*
  them); that gap is closed — those edits are now refused.
- **Protected (refused, not flagged):** approvals (`authorization.ts`), security scope/probe/OSINT,
  broker credentials + the order path (`broker/credentials|risk|service`), the whole W-01 risk
  subsystem (`services/risk/**`), the order-execution paths (`trading/paperTrading.ts`,
  `venues/**`, `trading/autoTrader.ts`, `sleepMode.ts`), emergency stop, prompt-injection guard,
  settings, the tool registry, and the self-development boundary itself (`evolution/guard.ts`,
  `evolution/loop.ts`, `selfImprove.ts`).
- **Generated tests and indirect edits** go through the same gate: the loop guard-checks the
  regression test alongside the fix; the workshop guard-checks the generated test, refuses an
  `exposeImported` `export` added to a protected file, and (because `tools/index.ts` is protected)
  will no longer auto-wire a new tool into it.
- **Disposable workspace.** `guard.sandboxEnv()` is the environment every private-copy command runs
  under: credential/secret variables are stripped by name (`credentialVar`), outbound network is
  broken (proxies pointed at `127.0.0.1:9`, `npm_config_offline=true`), and `GOGA_SANDBOX=1` is set.
  The fs boundary is the isolated copy. **Honest limit:** this is a name-based credential strip plus
  a dead proxy, not an OS sandbox — it cannot stop code that hard-codes a hostname and ignores the
  proxy, nor jail host filesystem writes outside the copy.
- **Tests:** T-102 (protected set refused; same decision in both engines; canonical paths; test
  content checked), T-103 (`sandboxEnv`/`credentialVar`).

## D-047 — Reproduce, fix and verify (genuine red → green)

`loop.ts` now, in order: 1. records the baseline commit and cites the source files behind the
finding (`evidence`); 2–3. writes a regression test (separate step, guard-checked); 4. **runs that
test on the UNCHANGED code and requires a real failure** — `classifyTestRun` rejects a compile
error, a missing import, "no test files", a skip or an infra/timeout failure as reproduction;
5. applies the minimal fix; 6. **re-runs the same test and requires a clean pass** (`redGreenVerdict`);
7. runs both typechecks, the full suite, and a **real `npm run build:main`**, recording the actual
result in `buildPassed`. The old line `run.buildPassed = true` (set with no build) is gone.

- **Tests:** T-104 (`redGreenVerdict`/`classifyTestRun` accept genuine red→green and reject every
  disallowed "red"), T-105 (the loop fails the run and records `buildPassed=false` when the build
  fails; fails the run when the regression does not reproduce a defect).

## D-048 — Self-review and approval integrity + verified rollback

- **Approval is bound to the exact change.** At `awaiting`, the run exposes a one-time
  `ApprovalToken { runId, patchHash (sha256 of the proved diff), baselineCommit }`. `install`
  rejects: a token for a different run (unshown), a `patchHash` that does not match (changed/stale),
  a `baselineCommit` that does not match (stale), a patch whose on-disk bytes no longer hash to
  `patchHash` (tampered), a real-tree HEAD that moved since the change was proved, and a token that
  was already consumed (`approvalConsumed`, set before applying so a failed install cannot be retried).
- **Verified rollback that preserves unrelated edits.** On a failed install the loop reverse-applies
  ONLY its own patch (`git apply -R`), so unrelated uncommitted user edits are untouched; if the
  reverse does not fit it restores just the touched files from a pre-install snapshot. It then
  verifies the restore by hashing every touched file against its pre-install content
  (`restoreVerified`). (The previous rollback ran `git checkout -- . && git clean -fd`, which would
  have discarded all unrelated user work.)
- **Self-review evidence.** The verification results, the cited source evidence, the regression test
  name, the exact diff and the patch hash are recorded on the run and shown before approval.
- **Tests:** T-106 (stale baseline, moved HEAD, tampered patch, consumed token all rejected;
  rollback reverts only the change, keeps an unrelated edit, and sets `restoreVerified=true`;
  `patchHash === sha256(diff)`).

## T-091 — The full workflow against a harmless seeded defect

`w03-self-development.test.ts` drives the REAL `EvolutionLoop` against a seeded project whose
`greet()` returns `hi` instead of `hello`. The local coding model and the heavy toolchain (tsc,
vitest, build) are mocked — no external service is contacted — but **git, the private copy, the
real diff, the real `git apply` and the real rollback are genuine**. The run: reproduces the defect
(regression fails on the current code), fixes it, proves the same test passes, builds, reaches
`awaiting` with `redProven`/`buildPassed`/`testsPassed` true and cited evidence; a tampered or
mismatched approval is rejected; the exact approval installs the fix into the real tree; the
single-use approval cannot be reused.

> This proves the control flow is Goga's own. It does NOT prove the real local coding model produces
> a correct fix on a real defect, or that a real `npm run build` of the whole app passes — those run
> against mocks here. A genuine end-to-end run with the live model and real toolchain is an owner-
> supervised step, deliberately left to the owner.

## Evidence (local run, exact commands and results — run 2026-12-04)

- `npx tsc -p tsconfig.main.json --noEmit` → exit 0.
- `npx tsc -p tsconfig.json --noEmit` → exit 0.
- `node_modules/.bin/vitest run src/main/services/__tests__/w03-self-development.test.ts` →
  **18 passed** (T-102 ×3, T-103 ×2, T-104 ×5, T-105 ×2, T-091 ×1, T-106 ×5).
- `node_modules/.bin/vitest run` (full suite) → **2364 passed / 2364** (180 files; was 2346 before
  this work — the 18 additions, no regressions).
- `npm run build:main` → exit 0.

## Remaining limitations (honest)

1. The acceptance run mocks the local coding model and the tsc/vitest/build toolchain. Real end-to-end
   self-development with the live model is not exercised here (T-091 proves orchestration, not model
   quality).
2. `sandboxEnv` is a name-based credential strip plus a dead proxy, not an OS/network jail (see D-046).
3. The rollback preserves unrelated edits by reverse-applying the loop's own patch; a user edit that
   overlaps the SAME lines the change touched is not separable and would be caught by the pre-install
   baseline/hash checks rather than merged.
4. W-01 stays frozen at `760763f`; no trading safeguard, broker order, merge, deploy, or automatic
   installation of Goga's proposed changes happens without explicit owner approval.
