# Contributing

## Development

```sh
pnpm install
pnpm build && pnpm typecheck && pnpm lint && pnpm test
pnpm e2e:mock   # Playwright against a mock daemon; uses your system Chrome locally
```

In CI, `CI=true` makes Playwright use its bundled Chromium instead of system Chrome.
`pnpm e2e:live` talks to a real Claude Code and is never run in CI.

## Help site

The help site (https://uncage-dev.vercel.app/docs/) lives in `apps/docs` (Astro Starlight). It is
not part of the root `pnpm build`, `pnpm typecheck` or `pnpm lint` (they run with `--filter=!docs`),
because Astro needs Node.js 22.23.4 or newer while the packages support Node 22.0+. CI checks the docs
in their own job on Node 24 (lint, typecheck, sample check, build). Locally:
`pnpm --filter docs lint`, `pnpm --filter docs typecheck`, `pnpm --filter docs check`.

```sh
pnpm build                       # the packages: the API reference and the sample check read them
pnpm --filter docs dev           # http://localhost:4321/docs/
pnpm --filter docs check         # type-check every code sample, then build (link check included)
```

- Pages are markdown in `apps/docs/src/content/docs/` (English), `.../zh-cn/` (Chinese) and `.../ja/` (Japanese).
  Every page except the API reference, the changelog and `guides/ci-and-releases` needs all
  three (`apps/docs/scripts/check-i18n.ts` enforces it; terms are in `apps/docs/i18n-glossary.md`). The reading order is `apps/docs/src/nav.mjs`.
- Every ` ```ts ` / ` ```tsx ` block is type-checked against the workspace packages by
  `apps/docs/scripts/check-snippets.ts`. Blocks on one page form one project; a block with
  `title="lib/tools.ts"` becomes that file. Mark a fragment that is not a whole file with
  ` ```ts nocheck `.
- Internal links are absolute and include the base path (`/docs/guides/define-tools/`); the build
  fails on broken links (`starlight-links-validator`).
- The API reference (`/api/…`) is generated at build time from the packages' TSDoc
  (TypeDoc + `typedoc-plugin-markdown`). Improve it in the source.
- Coding-agent outputs are generated: `/<page>.md`, `/llms.txt`, `/llms-full.txt`, and
  `/skills/uncage/SKILL.md` (served from `skills/uncage/SKILL.md` in this repo; keep it in sync
  with the quickstarts).
- CI (`.github/workflows/ci.yml`, job "Docs") runs the sample check and the build on every PR.
  `.github/workflows/docs.yml` (the "Web" check) builds the site and the help site as one static
  output and validates links and translations (`pnpm build:web`, `pnpm check:web`,
  `check-i18n`); it deploys nothing. Vercel's Git integration deploys it (`vercel.json` at the
  root). The live demo is hosted separately: see `docs/deploy-web.md`.

## Releasing

The ten public 1.0 packages share a version in `.changeset/config.json`. Add a changeset
for user-facing changes. After CI passes on the current `main` commit, the release workflow
opens a version PR for pending changesets or publishes the versions already in the manifests.

The prerelease uses Changesets pre mode and npm's `next` tag. To inspect the registry plan,
validate the tag and pack locally without publishing, run:

```sh
pnpm build
bash scripts/publish-release.sh --dry-run
```

For the stable version, run `pnpm changeset pre exit` and `pnpm version-packages` in a version
PR after the [release checks](docs/superpowers/specs/2026-11-16-uncage-1.0-system-design.md#12-验证与发布门槛)
are complete. The generated stable package versions use `latest`.

Publishing uses npm Trusted Publishing. Each public package registers GitHub Actions with
owner `ptmafia`, repository `uncage`, workflow `release.yml`, and no environment. Enable GitHub
Actions pull-request creation for automated version PRs. If that setting is unavailable, apply
Changesets versioning locally and submit the version files through a regular PR.
