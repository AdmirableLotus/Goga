# T-091 self-development sandbox — a credential-free, OS-isolated toolchain for Goga's supervised
# self-development verification (W-03). Pinned, offline-capable, non-root. It is the OS-enforced
# containment the EvolutionLoop requires before it will EXECUTE model-generated code; without it the
# loop stays proposal-only (it never runs the model's tests/typechecks/build).
#
# This image is the engineering boundary; the acceptance decision is separate and stays with the
# owner (GOGA_SELFDEV_ACCEPTED is never set by this image or its wrapper).

# Pinned base — change deliberately, never "latest".
FROM node:20.18.1-bookworm-slim

# Build tools needed by node-gyp (native module compilation at npm ci time).
# python3, make, g++ are the standard node-gyp requirements on Debian/Ubuntu.
RUN apt-get update -qq && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*

# A non-root user, so model code never runs as root even inside the container.
RUN useradd --create-home --uid 10001 goga

# Bake the project's EXACT dependencies into the image so the container can run the toolchain with
# NO network at all. Only the lockfiles are copied here (not the source), so the image is a pure
# toolchain and carries no project secrets.
WORKDIR /opt/toolchain
# The lockfile is REQUIRED (no glob, no fallback): the build fails if it is absent, so the image can
# only ever carry the EXACT locked dependencies.
COPY package.json package-lock.json ./
# `npm ci` installs exactly the lockfile (and errors if package.json and the lock disagree). NO
# `npm install` fallback — an unlocked/looser install is never silently substituted. Network is used
# at BUILD time only; the running container uses --network=none.
# --ignore-scripts skips postinstall native builds for Windows-only packages
# (active-win, screenshot-desktop, @nut-tree-fork/nut-js, node-llama-cpp) that
# have no Linux binary and are never called inside the sandbox (vitest/tsc only).
RUN npm ci --no-audit --no-fund --ignore-scripts

# The private copy is bind-mounted here at run time (read-write), with /opt/toolchain/node_modules
# linked in so the toolchain resolves. See scripts/selfdev-sandbox.sh for the exact run command.
WORKDIR /work
USER goga

# Harden the runtime environment: no implicit credentials, offline npm, a dead proxy. The wrapper
# ALSO passes --network=none, which is the real isolation; these are defence in depth.
ENV npm_config_offline=true \
    npm_config_audit=false \
    npm_config_fund=false \
    GOGA_SANDBOX=1 \
    GOGA_NO_NETWORK=1 \
    HTTP_PROXY=http://127.0.0.1:9 \
    HTTPS_PROXY=http://127.0.0.1:9

# No ENTRYPOINT: the loop appends the exact command (e.g. `npx vitest run …`) as argv, so
# `docker run … <image> npx vitest run …` executes it directly.
