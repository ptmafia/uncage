#!/usr/bin/env bash
set -euo pipefail

case "${1:-}" in
  ''|--dry-run) ;;
  *) echo 'Usage: publish-release.sh [--dry-run]' >&2; exit 2 ;;
esac

release_dir=$(mktemp -d)
trap 'rm -r -- "$release_dir"' EXIT
tag=latest
if [[ -f .changeset/pre.json ]]; then
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const { mode, tag } = JSON.parse(readFileSync(".changeset/pre.json", "utf8"));
    if (mode !== "pre" || tag !== "next") throw new Error("Apply Changesets versioning before publishing.");
  '
  tag=next
fi

pnpm changeset publish-plan --output "$release_dir/plan.json"
node scripts/check-release-plan.mjs "$release_dir/plan.json" "$tag"
pnpm changeset pack --from-publish-plan "$release_dir/plan.json" --out-dir "$release_dir/artifacts"
node scripts/check-release-plan.mjs "$release_dir/artifacts/publish-plan.json" "$tag"
if [[ "${1:-}" == "--dry-run" ]]; then
  exit 0
fi
# Changesets reads CHANGESETS_OUTPUT from the calling GitHub action.
pnpm changeset publish --from-pack-dir "$release_dir/artifacts"
