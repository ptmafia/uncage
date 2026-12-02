#!/usr/bin/env bash
# Runs the agent's gated real-sandbox tests (UNCAGE_SANDBOX_TESTS=1) on Linux in Docker: bubblewrap,
# Landlock (landrun) and the labelled `weak` mode. The repository is mounted read-only and copied
# into the container (the host checkout's node_modules and dist are never written); pnpm's store is
# a named volume.
#
#   scripts/sandbox-linux.sh all        # bwrap: every gated suite in src/sandbox; landlock and weak: the §12.2 suite
#   scripts/sandbox-linux.sh bwrap      # one kind (bwrap | landlock | weak): every suite in src/sandbox
#   scripts/sandbox-linux.sh src/sandbox/escape.sandbox.test.ts   # vitest arguments, detected kind
#
# The kind reaches the suites as UNCAGE_SANDBOX_KIND (adversarial.sandbox.test.ts forces it). Landlock
# runs only when the kernel lists the LSM (`/sys/kernel/security/lsm`); on a kernel below Landlock
# ABI 9 the suite reports every case "not run" (Uncage does not use Landlock there).
#
# `--privileged` lets bubblewrap create user namespaces in the container and lets the script mount
# securityfs (where the LSM list lives). Tests run as the unprivileged `node` user.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
image="${UNCAGE_SANDBOX_IMAGE:-uncage-sandbox-linux}"

# One vitest run per line: "<kind or -> <vitest args>".
case "${1:-all}" in
  all) plan=$'bwrap src/sandbox\nlandlock src/sandbox/adversarial.sandbox.test.ts\nweak src/sandbox/adversarial.sandbox.test.ts' ;;
  bwrap | landlock | weak) plan="$1 src/sandbox" ;;
  *) plan="- $*" ;;
esac

docker build -q -f "$root/docker/sandbox-linux.Dockerfile" -t "$image" "$root/docker" >/dev/null
docker run --rm --privileged \
  -v "$root:/src:ro" \
  -v uncage-sandbox-pnpm-store:/pnpm-store \
  -e PLAN="$plan" \
  "$image" bash -euo pipefail -c '
    mount -t securityfs none /sys/kernel/security 2>/dev/null || true
    chown node:node /pnpm-store
    lsm="$(cat /sys/kernel/security/lsm 2>/dev/null || echo unknown)"
    abi="$(python3 -c "import ctypes; print(ctypes.CDLL(None).syscall(444, None, 0, 1))" 2>/dev/null || echo unknown)"
    echo "kernel: $(uname -srm)"; echo "lsm: $lsm"; echo "landlock abi: $abi"
    echo "$(bwrap --version)"; echo "$(landrun --version)"; echo "node: $(node --version)"
    su node -s /bin/bash -c "set -euo pipefail
      rsync -a --exclude node_modules --exclude dist --exclude .git --exclude .turbo --exclude .next --exclude .superpowers /src/ /work/
      # A real ~/.ssh for the suite to probe (cannot list the real ~/.ssh).
      mkdir -p ~/.ssh && echo probe-only > ~/.ssh/id_probe && chmod 700 ~/.ssh
      cd /work
      pnpm config set store-dir /pnpm-store >/dev/null
      pnpm install --frozen-lockfile --filter \"@uncage/agent...\" >/dev/null
      pnpm --filter \"@uncage/agent...\" build >/dev/null"
    status=0
    while read -r kind args; do
      if [ "$kind" = landlock ] && [[ ",$lsm," != *,landlock,* ]]; then
        echo "=== landlock: not run: this kernel does not list the landlock LSM ($lsm)"; continue
      fi
      echo "=== kind: $kind ($args)"
      env=""; [ "$kind" != - ] && env="UNCAGE_SANDBOX_KIND=$kind"
      su node -s /bin/bash -c "cd /work/packages/agent && env UNCAGE_SANDBOX_TESTS=1 $env npx vitest run --reporter=verbose --silent=false $args" </dev/null || status=1
    done <<< "$PLAN"
    exit $status
  '
