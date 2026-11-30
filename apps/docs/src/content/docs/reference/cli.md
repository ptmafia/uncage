---
title: CLI
description: The Uncage 1.0 command line for pairing, running the agent and serving Local Mode.
---

Use Node.js 22.15 or later and sign in to a supported runtime on this computer. To see every flag and exit code, run `uncage <command> --help`.

| Command | What it does |
| --- | --- |
| `uncage connect <site>` | Pair through the browser and review the site grant on this computer. |
| `uncage connect <site> --ticket -` | Read a single-use pairing ticket from stdin. |
| `uncage agent` | Run the agent in the foreground. |
| `uncage sites [list] [--json]` | List paired sites and their status. |
| `uncage sites accept <site>` | Review and accept a changed site grant. |
| `uncage sites revoke <site> [--yes]` | Disconnect and revoke a site. |
| `uncage activity [<site>] [--limit <n>] [--json]` | Read the local audit log. |
| `uncage runtimes [list] [--all] [--refresh]` | Inspect available runtimes and ACP registry entries. |
| `uncage runtimes add <id>` and `uncage runtimes remove <id>` | Change the offered runtimes. Restart the agent after changes. |
| `uncage doctor [--sandbox]` | Inspect runtime, keychain and sandbox availability. |
| `uncage dashboard` | Open local agent management. |
| `uncage serve [--workspace <dir>]` | Open a chat backed by an embedded local Hub and agent. |
| `uncage service install`, `status`, `start`, `stop`, `restart`, `uninstall` | Manage the per-user background agent. |
| `uncage version` | Show CLI and protocol versions. |

Pairing and grant acceptance use the site's displayed manifest hash. Use `--accept-grant <hash>` when you have verified that exact manifest and need unattended acceptance. `uncage connect --no-browser` prints the browser approval URL. `UNCAGE_HOME` overrides the agent home, and runtime settings live in `~/.uncage/config.json`.
