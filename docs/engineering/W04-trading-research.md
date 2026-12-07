# W-04 — Autonomous trading research (out-of-sample experiments)

Branch `feature/w04-trading-research`, off the verified W-02 offline baseline `9874344`.

W-04 adds a layer on top of the W-02 reproducible backtest: an **experiment** that answers the one
question a single backtest cannot — *is this strategy overfit to the history it was measured on?* —
by holding out data and comparing against baselines. It is **offline, experimental, and places no
order**; nothing here is wired to the broker or to live trading.

## What it does (`src/main/services/strategy/experiment.ts`)

- **Train / held-out split.** `splitIndex` cuts the bars chronologically (by `trainFraction`,
  default 0.7, or by an explicit `splitDate`). The earlier bars are the training set; the later bars
  are held out. Both sides must be non-empty or it throws.
- **Selection on training data only — no leakage.** Each candidate is evaluated in-sample and the
  best ELIGIBLE one is selected by a transparent objective (higher in-sample total return, ties
  broken by smaller max drawdown). The selection function is handed only the training records, so
  the held-out bars cannot influence which strategy is chosen. This is proved by a test: changing
  only the held-out bars leaves the selection and every in-sample record identical.
- **Risk limits gate candidates before selection.** `RiskLimits` (`maxDrawdown`, `minTrades`,
  `maxExposure`, plus structural minimum-bars checks) reject a candidate on its **in-sample**
  behaviour. A rejected candidate can never be selected, and the gate that rejected it is recorded.
- **Transaction costs, slippage, spread, stops, position sizing** all come from the existing engine
  (`runBacktest`) and flow through to the out-of-sample result — a test confirms that higher costs
  lower the out-of-sample return and raise the fees charged.
- **Out-of-sample evaluation.** The selected strategy is run **once** on the held-out bars, as its
  own fresh series (no training capital or warmup carried in), and that after-cost result is what is
  judged.
- **Comparison against baselines.** The held-out return is compared against buy-and-hold on the same
  held-out bars and against cash (0%). The verdict states whether it beat them, and reports the
  **train→test degradation** (in-sample minus out-of-sample return) as an overfitting signal.
- **Immutable decision journal.** Every candidate considered — selected or rejected — is written as
  a complete, frozen `DecisionRecord` (reusing W-02's `recordDecision`, which refuses an incomplete
  record), plus a final record for the held-out verdict. A survivorship-biased journal that hid the
  losers is structurally impossible: the records are frozen and one is written per candidate.
- **Reproducible.** Each segment is a W-02 `ResearchRecord` (exact, no-rounding fingerprints), and
  the experiment carries an `experimentFingerprint` over every input and recorded result.
  `reproduceExperiment` re-runs from the original bars and proves it lands bit-for-bit; it reports
  the reasons on any divergence.

## Honesty and safety

- **Offline:** pure functions over the bars handed in; no network, no data fetch. A test asserts the
  module imports nothing from the broker, risk, order, paper-trading, execution or Alpaca paths.
- **Experimental:** no order is ever placed and nothing is wired to execution. The verdict explicitly
  says it "describes this history only — it is not a prediction and no order was placed."
- **W-01 stays frozen at `760763f`.** No broker order, no trading execution, no external signal
  publishing, no real-money trading, no merge to main, no deploy.

## Evidence (local run, 2026-12-06)

- `npx tsc -p tsconfig.main.json --noEmit` → exit 0; `npx tsc -p tsconfig.json --noEmit` → exit 0.
- `node_modules/.bin/vitest run src/main/services/__tests__/w04-trading-research.test.ts` →
  **16 passed** (split; no-leakage; risk-limit gating; baselines/costs/verdict; immutable journal;
  reproducibility; offline/order-free).
- W-02 baseline (`w02-trading-intelligence.test.ts`) and the strategy suites still pass (the only
  change to W-02 code is an additive exported `exactHash` helper in `research.ts`).
- `npm run build:main` → exit 0.

## Research-integrity corrections (2026-12-06, round 2)

Six independently-reproduced corrections, each with a regression test:

1. **Bar validation.** `assertValidBars` refuses an invalid/duplicate/out-of-order timestamp and
   non-finite or internally inconsistent OHLCV (non-positive price, negative volume, a high below a
   low/open/close). `runExperiment` validates before doing anything; nothing is silently coerced.
2. **Strict risk limits.** `resolveRiskLimits` rejects NaN, infinity and out-of-range values, and
   requires `minTrades` to be a whole number; `maxDrawdown`/`maxExposure` must be in `[0, 1]`.
3. **Whole-journal immutability.** The decisions array is frozen (`Object.freeze`), not merely each
   record — a push/pop or an element edit throws.
4. **A binding fingerprint.** `computeExperimentFingerprint` hashes the WHOLE experiment by its
   deterministic content (ids/timestamps excluded): both data segments, the split, risk limits, every
   candidate (config, eligibility, rejecting gate, in-sample inputs and result), the selection and its
   out-of-sample outcome, the baselines, the verdict and the journal.
5. **Reproduce + detect tampering.** `reproduceExperiment` both recomputes the fingerprint from the
   stored result's own fields (catching any field altered after recording) and re-runs the whole
   experiment from the bars at the recorded split/limits (catching non-reproduction). Because the
   fingerprint excludes ids/timestamps, a re-run at a different time matches.
6. **Held-out always fingerprinted.** `dataFingerprints.{train,heldOut}` are computed every run, even
   when no candidate qualifies and nothing is selected.

## Rolling walk-forward (`strategy/walkForward.ts`)

A single out-of-sample split says whether one choice is overfit; a rolling walk-forward says whether
the *way* a strategy is chosen holds up as the market moves. Three contiguous, non-overlapping
windows slide across the series:

- **Train** — candidates evaluated and risk-gated (in-sample reference).
- **Validation** — the best eligible candidate is **selected** here, by validation return. The test
  window is never used for selection (a test asserts selection equals the max validation return).
- **Test (held out)** — the selected candidate is run once; that after-cost result is the fold's.

`planFolds` lays out the rolling folds (`trainBars`/`validationBars`/`testBars`/`step`); `runWalkForward`
produces, per fold: the test window's **market regime** (bull/bear/sideways) and result vs
buy-and-hold; **transaction costs, slippage, turnover and drawdown**; and a **simulated execution
ledger** of `order`/`fill`/`rejection`/`cancellation` records (an end-of-window forced close is a
cancellation, not a strategy exit). Across folds it aggregates **per-regime** performance, **learns
from rejected strategies** (what gate turned down how many candidate-folds, descriptive only), keeps
an **immutable journal** of every candidate in every fold, and binds the whole history to an exact
**fingerprint**. `reproduceWalkForward` re-runs from the bars and recomputes the fingerprint from the
stored result, so the experiment history is reproducible and tamper-evident. All offline and
simulated — no order is placed; the integrity safeguards (bar validation, strict risk limits,
immutable journal, exact fingerprints) are reused from `experiment.ts`.

Evidence (2026-12-06): `w04-walk-forward.test.ts` **13/13**; `w04-trading-research.test.ts` still
**22/22**; tsc main+renderer 0; build:main 0.

## CP-021 walk-forward corrections (engine version 2)

Eight defects fixed, each with a regression test that fails against `2860d93` and passes after:

1. **Candidate identity + exact config binding.** Each candidate carries its exact resolved config
   and a deterministic `configId` (`candidateIdentity` = hash of the config).
2. **Selected = tested.** The selected candidate's exact config is carried through to the test run
   (no re-find by strategyId+params), so two candidates sharing id+params but differing in a cost
   field can no longer be confused.
3. **Correct execution accounting.** An end-of-window close is a `forced-liquidation` (a forced fill),
   not a `cancellation`; a `cancellation` now marks only an entry decided on the final bar that can
   never fill. Orders/fills are paired; rejections are pre-trade.
4. **Symbol preserved on reproduction.** `reproduceWalkForward` re-runs with the recorded symbol.
5. **Full fingerprinting.** The fingerprint binds each fold's data-segment fingerprints
   (`fingerprintBars` of train/validation/test), every candidate's `configId` + resolved config, and
   the evidence-bearing train/validation/test result hashes — so a same-date-range, different-price
   series no longer collides.
6. **Overlap-safe aggregation.** When `step < testBars` the test windows overlap; averages are
   computed over a greedily-chosen disjoint subset (`aggregatedFoldCount`), with `testWindowsOverlap`
   flagged and a warning, so overlapping bars are never double-counted.
7. **No-selection folds reported.** `selectedFolds`, `noSelectionFolds` and an
   `avgTestReturnInclNoSelection` (no-selection counted as flat 0%) are in the aggregate.
8. **Validated metrics.** `validateMetrics` (and inline `checkMetric` guards) require turnover/fees ≥
   0, drawdown ∈ [0,1] and returns finite; a bad value is flagged/thrown rather than silently
   reported.

Evidence (2026-12-06): `w04-walk-forward.test.ts` **21/21** (13 + 8 CP-021; the 8 demonstrated
failing on `2860d93`); full W-04 suite **2411/2411**; tsc main+renderer 0; build:main 0.

## Limitations

1. Selection uses a single transparent objective (in-sample total return, drawdown tie-break); it is
   not a walk-forward or cross-validated search. It is a first, honest out-of-sample step.
2. The held-out segment is a single contiguous block, not rolling windows; a rolling / walk-forward
   protocol is a natural next increment.
3. The out-of-sample run starts with fresh capital and consumes its own indicator warmup, so the
   first `warmup` held-out bars cannot trade — a conservative choice that guarantees zero training
   leakage, at the cost of a slightly shorter effective test window.
4. Everything remains experimental and offline; connecting any of this to execution is out of scope
   and deliberately not done.
