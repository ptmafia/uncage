---
title: CI and releases
description: Check and package the Uncage 1.0 workspace.
---

The CI workflow builds, type-checks, lints and tests the workspace on Node 22 and 24. Separate jobs check the compatibility claims, PostgreSQL and Redis contracts, protocol-version compatibility, the CLI on Linux and Windows, and the browser flows.

For local browser tests, run the following from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm --filter @uncage/e2e exec playwright install chromium
pnpm e2e
```

Set `UNCAGE_E2E_PG_URL` and `UNCAGE_E2E_REDIS_URL` to include persistent FaaS, manifest-update and two-node cases. `UNCAGE_LIVE=1 pnpm e2e:live` also needs a signed-in Claude Code installation with model access. See the repository's compatibility matrix for verified results.

The release workflow publishes the current commit on `main` after its CI run succeeds. Changesets plans a `next` release while pre mode is active. The workflow validates the tag and packs the archives before uploading them. Rehearse the packaging step locally with `bash scripts/publish-release.sh --dry-run` after building.
