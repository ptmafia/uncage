---
title: "Add an ACP agent"
description: "Offer an installed Agent Client Protocol runtime to your connected sites."
---

Use `uncage runtimes list --all` to find registry entries. Install the chosen binary and use `uncage runtimes add <id>` to confirm that it may be offered to sites. For an installed agent outside the registry, use `uncage runtimes add --command "<command line>"`.

Run `uncage runtimes` to see availability and how to resolve missing login or sandbox requirements. The site’s grant may limit which runtimes appear. See [Runtimes](/docs/reference/runtimes/).

## ACP presets

| Preset | Runtime | Executable | Add |
| --- | --- | --- | --- |
| `claude` | Claude Code (ACP) | `claude-agent-acp` | `uncage runtimes add acp-claude` |
| `gemini` | Gemini CLI (ACP) | `gemini --acp` | `uncage runtimes add gemini` |
| `opencode` | OpenCode (ACP) | `opencode acp` | `uncage runtimes add opencode` |

Features such as skill loading, files, terminal access and session resume vary by runtime. An adapter can report `not_installed` or `auth_required`.
