# @uncage/cli

Connect your computer to an Uncage 1.0 site or run a local Hub and chat on your machine. Use Node.js 22.15 or later and install and sign in to a supported coding runtime.

<!-- claim:cli-v1-fake --> The 1.0 Local Mode browser flow was verified against a fake runtime. <!-- /claim -->

## Local Mode

```sh
uncage serve --workspace /path/to/project
```

The CLI starts an embedded Hub and its agent on `127.0.0.1:7357` and opens a browser with a one-time sign-in link. To print the link without opening a browser, add `--no-open`. Press Enter in the terminal to get another link.

For a local application proxy, use `--print-token`. The proxy adds `Authorization: Bearer <token>` when forwarding requests to `http://127.0.0.1:7357/uncage`. Keep the token in the proxy's server environment and bind the proxy to loopback. The repository includes [Next.js examples](../../examples/nextjs-default-chat).

The workspace and granted permissions follow the `serve` flags. Use `--max-permission read|write|grant`, `--shell none|workspace` and repeatable `--allow-host` to scope runs. Stop the foreground agent or run `uncage service stop` before starting Local Mode.

## Connected Mode

```sh
uncage connect https://your.site
uncage agent
```

Sign in and approve the pairing in your browser, then review the site's requested permissions on your computer. Headless machines can use a short-lived ticket with `uncage connect https://your.site --ticket -`. For unattended setup, use `--accept-grant <manifestHash>` to accept the exact manifest verified out of band.

| Command | Purpose |
| --- | --- |
| `uncage agent` | Run the agent in the foreground. |
| `uncage sites [list] [--json]` | Show the sites bound to this computer. |
| `uncage sites accept <site>` | Review and accept changed permissions. |
| `uncage sites revoke <site> [--yes]` | Disconnect a site and revoke its agent binding. |
| `uncage activity [<site>] [--limit <n>] [--json]` | Read this computer's audit log. |
| `uncage runtimes [list] [--all] [--refresh]` | Inspect local agents and available ACP adapters. |
| `uncage runtimes add <id>`, `uncage runtimes remove <id>` | Manage runtimes and restart the agent to apply changes. |
| `uncage doctor [--sandbox]` | Diagnose runtimes, secret storage and sandbox capabilities. |
| `uncage dashboard` | Open the local management page. |
| `uncage service install\|uninstall\|status\|start\|stop\|restart` | Manage the per-user background service. |
| `uncage version` | Print CLI and protocol versions. |

Run `uncage <command> --help` for flags and exit codes. Settings live in `~/.uncage/config.json`. Use `UNCAGE_HOME` to relocate the agent's home.

## Upgrade from 0.x

On a machine with the old CLI, stop and uninstall its service with `uncage service uninstall`, then remove its global installation with `npm uninstall -g @uncage/cli`. Install 1.0 and pair every site again. Keep any needed 0.x history with your existing deployment.
