# W-05 — Defensive cybersecurity research (the safe engineering laboratory)

Branch `feature/w05-defensive-cyber` (off `main`). An isolated research workstream that analyses
**synthetic fixtures** and produces **reproducible evidence reports**. It performs no scan and takes
no action against any external system.

## The safe engineering laboratory (`src/main/services/seclab/`)

A single, isolated place to run an analysis over synthetic inputs and get a reproducible report out.
Defensive cybersecurity runs here now; the **circuit / FPGA simulation planned later plugs in as
further `LabModule`s**, reusing the same evidence core and the same constraints.

The constraints are enforced by construction and asserted by a test:

1. **Synthetic inputs only** — every analysis is a pure function of the fixtures handed to it.
2. **Offline** — no network, filesystem or shell; nothing leaves the process.
3. **No external targets** — it analyses given text; it never fetches, scans, probes or acts on a
   real system.
4. **Reproducible & tamper-evident** — every report carries an exact fingerprint; `reproduceInLab`
   re-runs the analyzer and detects both non-reproduction and tampering with a stored report.

### Modules

- `evidence.ts` — the reproducible-evidence core. `Finding` (rule, category, severity, CWE,
  confidence, message, location, verbatim evidence) with a deterministic content id;
  `EvidenceReport` with an `inputsFingerprint` and a `reportFingerprint` bound over kind + inputs +
  findings (ids/timestamps excluded, so a re-run at a different time matches). `exactHash` is the
  one hashing primitive (canonical, no rounding).
- `lab.ts` — the lab: a `LabModule` is a pure `(inputs) => findings`; `runInLab` produces the report;
  `reproduceInLab` does the tamper check + re-run. `LAB_CONSTRAINTS` states the rules in code.
- `logAnalysis.ts` — parses a simple synthetic log format and detects: **brute-force** auth
  (CWE-307), **likely credential compromise** (a success after a failure burst, CWE-287),
  **privilege escalation** after failures (CWE-269), and a **port scan / recon** (CWE-1327).
- `codeReview.ts` — secure-code review with vulnerability classification: SQL injection (CWE-89),
  dynamic `eval`/`new Function` (CWE-95), command injection (CWE-78), hardcoded secrets (CWE-798),
  weak hashing MD5/SHA-1 (CWE-327), insecure randomness for security values (CWE-338), disabled TLS
  verification (CWE-295) and variable-built filesystem paths (CWE-22). Comments and env-sourced
  values are skipped to avoid obvious false positives.

### Reproducible evidence reports

Each analysis yields an `EvidenceReport`: the synthetic inputs' fingerprint, the classified findings
(sorted worst-severity-first), a summary by severity and by CWE, and a report fingerprint. An
independent reviewer calls `reproduceInLab(report, module, inputs)` to re-derive it and confirm it
matches, or to see exactly which bound field was altered.

## CP-020 corrections (independent testing returned 9/14 → fixed)

Five defects, with regression tests T-114 (evidence integrity) and T-115 (log-analysis robustness)
that fail against `eb42f6f` and pass after the fix:

1. **Tampered summaries rejected.** The aggregate `summary` (totals, bySeverity, byCwe) is now bound
   into `reportFingerprint`, so flipping the counts without touching a finding is detected.
2. **Modified finding ids rejected.** Each finding's deterministic id is bound into the fingerprint,
   and `reproduceInLab` verifies every id still matches its own content (`findingIdIntact`).
3. **No misclassification of unrelated failures.** The log analyzer counts an AUTHENTICATION attempt
   only for genuine auth actions (login/auth/ssh/…), never any line that merely has
   `outcome=failure` — a failed backup is no longer reported as a brute-force attack.
4. **Validated, bounded, chronological windows.** `detectIncidents` rejects a non-positive, infinite
   or over-wide `windowMs` and non-positive thresholds, skips entries with an unparseable timestamp,
   and sorts events in time before applying any window.
5. **Invalid ports rejected.** The parser keeps a port only when it is an integer in `1..65535`;
   out-of-range values are dropped before connection-pattern (port-scan) analysis.

**Trusted module registry.** Only modules registered via `registerLabModule` execute; `runInLab`
refuses any other (and a kind cannot be re-registered to a different module).

## CP-021 corrections (seven defects + positive/negative fixtures)

Each behavioral defect has a regression test that fails against `ecb437c` and passes after:

1. **Immutable module definitions.** `registerLabModule` freezes the module and returns the frozen
   definition, so its kind/analyzer cannot be swapped after registration.
2. **No unauthorized registration/replacement.** A kind already registered cannot be re-registered to
   a different module; re-registering the same frozen module is an idempotent no-op.
3. **Bounded chronological port-scan.** Port-scan correlation now counts distinct ports from one IP
   *within the window* (sliding, chronological) — 12 ports spread one-per-hour no longer trip a scan.
4. **Structured auth/privilege classification.** `classifyAuthEvent` (login-success / login-failure /
   logout / privilege / other) and `privilegeMechanism` (sudo / su / setuid / role-change / grant)
   drive detection; privilege-escalation findings name the mechanism.
5. **Preserved filenames + line references.** The log module parses each fixture *separately*, so a
   finding's `location` is `filename:line` and its evidence lines are prefixed `filename:line` —
   not a line number into a concatenated blob.
6. **Combined incident report.** `combinedIncidentReport(logInputs, codeInputs)` merges the trusted
   modules' findings into one reproducible report with confidence counts and a per-rule **defensive
   remediation** recommendation (defensive guidance only).
7. **Positive and negative fixtures.** Regression fixtures that must trigger (brute force, SQLi) and
   must NOT (sub-threshold failures, a failed backup, a parameterised query).

Evidence (2026-12-06): `w05-defensive-cyber.test.ts` **31/31** (23 + 8; the 4 behavioral defects
demonstrated failing on `ecb437c`); full suite **1624/1624**; tsc main+renderer 0; build:main 0.

## Safety and scope

- **Offline by construction, NOT OS-enforced containment (honest scope).** The lab's offline
  guarantee comes from the trusted modules being pure functions that do no IO — it is *not* a
  sandbox that would contain hostile code. The repository's static-import test over `seclab/` is a
  GUARD that keeps the modules honest (they import none of `net/http/https/dns/child_process/tls/…`
  and perform no `fetch`/`exec`/`spawn`); it is **not** presented as OS-level isolation. Running
  untrusted or model-generated analyzers would require the real OS containment W-03 documents.
- This is a research workstream: it is not wired into Goga's live security tools, the trading system
  or self-development. W-01 stays frozen at `760763f`; nothing is merged to main or deployed.

## Evidence (local run, 2026-12-06)

- `node_modules/.bin/vitest run src/main/services/__tests__/w05-defensive-cyber.test.ts` →
  **16 passed** (evidence core, log analysis, secure-code review, and the lab's
  reproducibility/tamper/offline guarantees).
- `npx tsc -p tsconfig.main.json --noEmit` → 0; `npx tsc -p tsconfig.json --noEmit` → 0;
  `npm run build:main` → 0.

## Next increments

- A combined incident-report builder across modules; more detectors (secret entropy, anomaly
  baselining over synthetic series).
- The circuit / FPGA simulation module, plugged into the same `LabModule` + evidence core.
