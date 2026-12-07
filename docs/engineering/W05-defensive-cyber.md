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

## Safety and scope

- No network, filesystem, shell or external target anywhere in `seclab/` (a test asserts the modules
  import none of `net/http/https/dns/child_process/tls/…` and perform no `fetch`/`exec`/`spawn`).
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
