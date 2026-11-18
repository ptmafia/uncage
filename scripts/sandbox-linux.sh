#!/usr/bin/env bash
# Runs the agent's gated real-sandbox tests (UNCAGE_SANDBOX_TESTS=1) on Linux in Docker: bubblewrap
# and Landlock (landrun). The repository is mounted read-only and copied into the container (the
# host checkout's node_modules and dist are never written); pnpm's store is a named volume.
#
#   scripts/sandbox-linux.sh                 # src/sandbox
#   scripts/sandbox-linux.sh src/sandbox/linux.sandbox.test.ts
#
# `--privileged` lets bubblewrap create user namespaces in the container and lets the script mount
# securityfs (where `detectSandbox` reads the active LSMs). Tests run as the unprivileged `node`.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
image="${UNCAGE_SANDBOX_IMAGE:-uncage-sandbox-linux}"
docker build -q -f "$root/docker/sandbox-linux.Dockerfile" -t "$image" "$root/docker" >/dev/null
docker run --rm --privileged \
  -v "$root:/src:ro" \
  -v uncage-sandbox-pnpm-store:/pnpm-store \
  "$image" bash -euo pipefail -c '
    mount -t securityfs none /sys/kernel/security 2>/dev/null || true
    chown node:node /pnpm-store
    echo "kernel: $(uname -rm)"; echo "lsm: $(cat /sys/kernel/security/lsm 2>/dev/null || echo unknown)"
    echo "$(bwrap --version)"; echo "$(landrun --version)"; echo "node: $(node --version)"
    su node -s /bin/bash -c "set -euo pipefail
      rsync -a --exclude node_modules --exclude dist --exclude .git --exclude .turbo --exclude .next --exclude .superpowers /src/ /work/
      cd /work
      pnpm config set store-dir /pnpm-store >/dev/null
      pnpm install --frozen-lockfile --filter \"@uncage/agent...\" >/dev/null
      pnpm --filter \"@uncage/agent...\" build >/dev/null
      cd packages/agent
      UNCAGE_SANDBOX_TESTS=1 npx vitest run $*"
  ' bash "${@:-src/sandbox}"
