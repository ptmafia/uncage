---
title: Install on your computer
description: Install the Uncage 1.0 CLI on macOS, Linux or Windows and connect to a site.
---

Use Node.js 22.15 or later, npm and a supported coding runtime. Install and sign in to the runtime on the computer where it will run. See the [compatibility matrix](https://github.com/ptmafia/uncage/blob/main/docs/compatibility.md#uncage-10-candidate) for tested platforms and runtimes.

## Manual install

When the 1.0 candidate is available on npm, install the CLI from the `next` tag.

```sh
npm install -g @uncage/cli@next
uncage version
uncage doctor --sandbox
```

To use a source build, run the following from the root of the Uncage repository.

```sh
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter='@uncage/cli...'
node packages/cli/dist/bin.js version
```

For the remaining commands, you can replace `uncage` with `node packages/cli/dist/bin.js` from the repository root. On Windows, use `uncage.cmd` for a global installation if PowerShell blocks the npm script shim.

## Connect to a site

```sh
uncage connect https://your.site
uncage agent
```

Approve pairing in your browser and accept the site’s grant on this computer before starting the agent. Keep the agent running while the site is in use. For a headless computer, use [ticket pairing](/docs/concepts/pairing/).

## Background service

For an agent that starts on login, run `uncage service install`. Use `uncage service status` to see whether it is running and `uncage service uninstall` to remove it. The service uses launchd on macOS, systemd user units on Linux or Task Scheduler on Windows. [Background service](/docs/reference/background-service/).

## Local Mode and upgrades

Run `uncage serve --workspace /path/to/project` for [Local Mode](/docs/start/quickstart-local/). To replace an older agent, follow [Migrate from 0.x](/docs/reference/migrate-from-0x/).

See the [CLI reference](/docs/reference/cli/) for commands to manage sites, grants and runtimes.
