#!/usr/bin/env bash
# T-091 self-development sandbox helper (W-03).
#
# Builds the credential-free, OS-isolated toolchain image and prints the GOGA_SELFDEV_SANDBOX_CMD
# the EvolutionLoop uses as its containment wrapper. It performs NO self-development run itself and
# NEVER sets GOGA_SELFDEV_ACCEPTED — acceptance is a separate, owner-only decision.
#
# Usage:
#   scripts/selfdev-sandbox.sh build      # build the pinned image (needs network once)
#   scripts/selfdev-sandbox.sh check      # verify Docker + the image are available
#   scripts/selfdev-sandbox.sh print      # print the GOGA_SELFDEV_SANDBOX_CMD export line
set -euo pipefail

IMAGE="goga-selfdev-sandbox:1"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

have_docker() { command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; }

# The wrapper the loop prefixes to each model command. It runs the command INSIDE the container with:
#   --network=none       no network at all (the real isolation);
#   --read-only + tmpfs  an immutable root with only /tmp writable;
#   --cap-drop=ALL       no Linux capabilities;
#   --pids-limit/-m      bounded processes and memory;
#   -v "$PWD":/work      the private copy (the loop's cwd) mounted read-write;
#   a linked node_modules so the baked toolchain resolves offline.
# No -e / --env-file: the container inherits NONE of the host's environment, so no credential can leak.
wrapper_cmd() {
  printf '%s' "docker run --rm --network=none --read-only --tmpfs /tmp --tmpfs /work/.cache --cap-drop=ALL --security-opt no-new-privileges --pids-limit=256 --memory=2g -v \"\$PWD\":/work -v ${IMAGE%%:*}-modules:/work/node_modules:ro -w /work ${IMAGE}"
}

case "${1:-check}" in
  build)
    have_docker || { echo "Docker is not available on this host; cannot build the sandbox." >&2; exit 2; }
    docker build -f "$ROOT/docker/selfdev-sandbox.Dockerfile" -t "$IMAGE" "$ROOT"
    # Publish the baked node_modules into a named volume the wrapper mounts read-only.
    docker volume create "${IMAGE%%:*}-modules" >/dev/null
    docker run --rm -v "${IMAGE%%:*}-modules":/dest "$IMAGE" sh -c 'cp -a /opt/toolchain/node_modules/. /dest/'
    echo "Built $IMAGE and populated the ${IMAGE%%:*}-modules volume."
    ;;
  check)
    if have_docker; then echo "Docker: OK"; else echo "Docker: NOT available on this host"; fi
    if have_docker && docker image inspect "$IMAGE" >/dev/null 2>&1; then echo "Image $IMAGE: present"; else echo "Image $IMAGE: not built (run: scripts/selfdev-sandbox.sh build)"; fi
    ;;
  print)
    # STDOUT carries ONLY the export line, so `eval $(... print)` works whether or not the command
    # substitution is quoted. The previous version printed leading `#` comment lines on stdout; with
    # an UNQUOTED $() the newlines collapse and the leading `#` turned the whole thing into a comment,
    # so the variable was never set (CP-025 P3 defect 1). Human notes now go to STDERR.
    {
      echo "# Export this, then run the live lab; the loop executes model code inside the container."
      echo "# GOGA_SELFDEV_ACCEPTED stays UNSET — acceptance is a separate owner decision."
    } >&2
    echo "export GOGA_SELFDEV_SANDBOX_CMD='$(wrapper_cmd)'"
    ;;
  *) echo "usage: $0 {build|check|print}" >&2; exit 1 ;;
esac
