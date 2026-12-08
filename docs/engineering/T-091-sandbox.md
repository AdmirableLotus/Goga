# T-091 — a credential-free, OS-isolated test environment for genuine self-development

This documents the OS-enforced containment the W-03 self-development loop requires before it will
EXECUTE model-generated code. It is **prepared here, not granted**: having the sandbox does not make
Goga's self-development "accepted". `GOGA_SELFDEV_ACCEPTED` stays unset, and no acceptance evidence is
simulated or fabricated — a genuine, independently-reviewed run is a separate owner decision.

## Why it exists

The `EvolutionLoop` (`src/main/services/evolution/`) proves a self-change by running the model's
regression test red→green, then the typechecks, the full suite and a build — all on a private copy.
Running model-generated code is only safe inside real OS isolation. So the loop calls
`resolveContainment`: if `GOGA_SELFDEV_SANDBOX_CMD` (or an `enforced` `Containment`) is present it
executes **each** model command as `<wrapper> <command>` in the private-copy directory; if neither is
present it **refuses to execute** and stays `proposal-only`. This environment provides that wrapper.

Only model code is wrapped (the regression test, `tsc`, `vitest`, the build). Git and `git apply`
are host operations and do not run in the sandbox.

## What the sandbox isolates

The image (`docker/selfdev-sandbox.Dockerfile`, pinned `node:20.18.1-bookworm-slim`, non-root user
`goga`) and the run wrapper together enforce:

- **No network** — `--network=none`. This is the real isolation; the model's code cannot reach out.
- **No host credentials** — the container inherits none of the host environment (no `-e`,
  no `--env-file`), so no API key, token or secret can leak into model code. Defence in depth: the
  image also strips npm config to offline and points proxies at a dead port.
- **Immutable filesystem** — `--read-only` root with only `/tmp` and a cache tmpfs writable; the
  private copy is the sole read-write mount at `/work`.
- **Bounded resources** — `--cap-drop=ALL`, `--pids-limit`, `--memory`.
- **Offline toolchain** — the project's exact dependencies are baked from the lockfile at image build
  (the one time the network is used) into a named volume mounted read-only at `/work/node_modules`,
  so `vitest`/`tsc`/the build run with no network.

## Use it

On a Docker-capable host, from the repository root:

```bash
scripts/selfdev-sandbox.sh build      # pinned image + node_modules volume (needs network once)
scripts/selfdev-sandbox.sh check      # confirm Docker + image are present
eval "$(scripts/selfdev-sandbox.sh print)"   # exports GOGA_SELFDEV_SANDBOX_CMD
# Now run the genuine T-091 live lab; the loop will EXECUTE model code inside the container:
GOGA_SELFDEV_LAB=1 node_modules/.bin/vitest run src/main/services/__tests__/selfdev-lab.live.test.ts
```

With the wrapper set, the live lab's gated `describeVerified` block runs the full, verified
end-to-end: Goga inspects the seeded defect, reproduces it, proposes a patch, generates a regression
test, validates red→green + typechecks + suite + build inside the container, and reviews its own
diff. Without the wrapper it SKIPS (reported as a blocker), never a pass on a refusal.

## What T-091 must eventually demonstrate (unchanged)

Inspect source → reproduce a defect → propose a patch → generate regression tests → verify red→green,
typechecks, suite and build → review the actual diff — all under this real OS isolation, with the
result independently reviewed before any acceptance.

## Honest status and blockers

- This repository host has **no Docker/WSL/Windows Sandbox**, so the environment is **prepared and
  documented here but not executed on this host**. The owner runs `build` on a Docker-capable machine.
- `GOGA_SELFDEV_ACCEPTED` remains **unset**; production self-installation stays disabled; the loop is
  proposal-only until a genuine run under this sandbox is independently accepted.
- The wrapper trusts the owner's Docker daemon to isolate as configured; the loop requires a wrapper
  be declared but cannot itself verify the daemon's strength (documented limitation).
- W-01 stays frozen at `760763f`; nothing here is merged to main or deployed.

## CP-025 P3 corrections

- **Eval-safe setup command.** `scripts/selfdev-sandbox.sh print` now writes ONLY the `export
  GOGA_SELFDEV_SANDBOX_CMD=…` line to stdout (human notes go to stderr), so both
  `eval "$(… print)"` and the unquoted `eval $(… print)` set the variable. Previously the leading
  `#` comment lines, under an unquoted substitution, turned the whole thing into a comment and the
  variable was silently never set.
- **Distinct prerequisite states.** `probeDockerSandbox()` / `classifyDockerSandbox()` now return a
  `status` that distinguishes *docker-not-installed*, *docker-daemon-stopped*, *image-missing*,
  *volume-missing*, *config-missing*, *config-invalid* (a command that is not a no-network container
  wrapper) and *not-accepted*, each with its own `nextStep`. `classifyDockerSandbox` is pure, so each
  state is tested in isolation.
- **No false T-091 pass.** `ready` requires a valid no-network containment wrapper AND recorded
  acceptance; on this host (no Docker) the status is `docker-not-installed` and acceptance stays
  unset, so the genuine verified run is reported as blocked, never passed.
