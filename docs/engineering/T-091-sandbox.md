# T-091 — a credential-free, OS-isolated test environment for genuine self-development

This documents the OS-enforced containment the W-03 self-development loop requires before it will
EXECUTE model-generated code. It is **prepared here, not granted**: having the sandbox does not make
Goga's self-development "accepted". `GOGA_SELFDEV_ACCEPTED` stays unset, and no acceptance evidence is
simulated or fabricated — a genuine, independently-reviewed run is a separate owner decision.

## Why it exists

The `EvolutionLoop` (`src/main/services/evolution/`) proves a self-change by running the model's
regression test red→green, then the typechecks, the full suite and a build — all on a private copy.
Running model-generated code is only safe inside real OS isolation. So the loop calls
`resolveContainment`: it uses an explicit in-code `enforced` `Containment`, or — when the owner
opted in with `GOGA_SELFDEV_SANDBOX_CMD` **and** a real Docker sandbox is actually present (installed,
daemon up, image + volume built, verified by `probeDockerSandbox`) — the code-built
`dockerContainment`; with neither it **refuses to execute** and stays `proposal-only`.

**CP-028 P1 — structured argv, never a shell string.** The containment runs each model command as a
**structured executable + argument array** with no host shell (`spawn(file, args, { shell: false })`).
Nothing is concatenated into a command string, so a path, an operand or any model-influenced value can
never be reinterpreted as a shell token. `GOGA_SELFDEV_SANDBOX_CMD` is now only an **opt-in flag** — its
presence signals the owner's intent; its text no longer supplies the command. The exact docker argv
(fixed isolation flags, the workspace bind-mount, the image, then the model argv verbatim) is built in
code by `dockerRunArgs()` from `DOCKER_CONTAINMENT_FLAGS`.

Only model code is run inside the container (the regression test, `tsc`, `vitest`, the build). Git and
`git apply` are host operations (also structured argv, `shell: false`) and do not run in the sandbox.

## What the sandbox isolates

The image (`docker/selfdev-sandbox.Dockerfile`, pinned `node:20.18.1-bookworm-slim`, non-root user
`goga`) and the run wrapper together enforce:

- **No network** — `--network=none`. This is the real isolation; the model's code cannot reach out.
- **No host credentials** — the container inherits none of the host environment (no `-e`,
  no `--env-file`), so no API key, token or secret can leak into model code. Defence in depth: the
  image also strips npm config to offline and points proxies at a dead port.
- **Immutable filesystem** — `--read-only` root with only `/tmp` and a cache tmpfs writable; the
  private copy is the sole read-write mount at `/work`.
- **Bounded resources** — `--cap-drop=ALL`, `--security-opt no-new-privileges`, `--pids-limit=256`,
  `--memory=2g`, `--cpus=2`. **CP-028 P1:** these are not assumed from the flags — `verifyIsolation`
  reads the container's **own cgroup v2 limits** (`/sys/fs/cgroup/pids.max`, `memory.max`) inside the
  running container and requires them finite; an unlimited (`max`) cgroup fails the isolation check.
- **Terminated on timeout/cancellation — CP-028 P1.** Each run gets a unique `--name`
  (`goga-selfdev-<uuid>`) and the container is explicitly `docker kill`ed on completion **and** on
  abort, because killing the `docker run` client (what a timeout does to the child process) does not
  by itself stop the container it started.
- **Verified against the EXACT workspace — CP-028 P1.** The isolation probes run against the same
  disposable private-copy directory candidate validation uses (passed as `verifyIsolation(c,
  workspaceDir, …)`), not an arbitrary `.`, so the evidence describes the real sandbox the loop
  executes in.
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

## Owner-supervised T-091 demonstration protocol (CP-028 P1)

The demonstration is **prepared here, not performed**. It must be run by **Goga's own local model**,
on the owner's Docker-capable machine, with the **owner supervising**. **No assistant — Amazon Q,
Claude, or any other — performs this demonstration on Goga's behalf.** The point of T-091 is that
*Goga* self-develops; a demonstration driven by another agent would prove nothing about Goga and is
explicitly out of scope. The assistant's role ends at preparing and verifying the machinery (this
commit); the owner initiates the live run and reviews its evidence.

Exact steps for the owner, from the repository root on a Docker-capable host:

1. **Build the sandbox** (one-time, uses the network once to bake the pinned image + offline
   `node_modules` volume from the lockfile):
   ```bash
   scripts/selfdev-sandbox.sh build
   scripts/selfdev-sandbox.sh check      # expect: docker + image + volume all present
   ```
2. **Opt in** (sets `GOGA_SELFDEV_SANDBOX_CMD` so `resolveContainment` will use `dockerContainment`):
   ```bash
   eval "$(scripts/selfdev-sandbox.sh print)"
   ```
3. **Confirm isolation is real before any model code runs.** The loop already calls
   `verifyIsolation` automatically; to see the evidence directly, the gated live lab runs the probes
   (network blocked, read-only root, no credentials, finite cgroup limits) against the actual
   container and reports them.
4. **Let Goga drive the self-development end-to-end** — Goga inspects the seeded defect, reproduces
   it, proposes a patch, generates a regression test, validates red→green + both typechecks + the full
   suite + a build **inside the container**, and reviews its own diff:
   ```bash
   GOGA_SELFDEV_LAB=1 node_modules/.bin/vitest run src/main/services/__tests__/selfdev-lab.live.test.ts
   ```
   With the wrapper present the gated `describeVerified` block runs; without it the block **SKIPS**
   and is reported as a blocker, never a pass on a refusal.
5. **Keep acceptance a separate owner decision.** `GOGA_SELFDEV_ACCEPTED` stays **unset** through the
   demonstration. Readiness (sandbox present) and acceptance (the owner's independent approval after
   reviewing a genuine run) are distinct statuses — `t091Readiness()` reports them separately and
   `canInstall` is false until both hold. Production self-installation remains disabled regardless of
   this run; enabling it is a later, explicit decision after independent review.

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
