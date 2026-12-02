---
title: Uncage
description: Connect your website to coding agents running on your users’ computers.
template: splash
hero:
  tagline: Your site hosts the chat and approvals. Each user connects their computer and confirms what your site can ask their coding agent to do.
  actions:
    - text: Connected Mode quickstart
      link: /docs/start/quickstart-connected/
      icon: right-arrow
    - text: Local Mode quickstart
      link: /docs/start/quickstart-local/
      variant: minimal
    - text: For coding agents
      link: /docs/start/for-coding-agents/
      variant: minimal
---

## What Uncage is

Uncage 1.0 connects a browser chat to a coding runtime such as Claude Code or Codex. The chat streams replies and tool steps, shows approval requests, lets the user stop a run, and restores conversation history after reload.

| | Connected Mode | Local Mode |
| --- | --- | --- |
| Where the runtime runs | On each user’s computer, with their own runtime login | On the computer running the CLI |
| How to start | Mount `@uncage/hub` on your site. Users pair with `uncage connect <site>` and run the agent. | Run `uncage serve --workspace /path/to/project` to open the built-in chat. |
| Where history lives | In your site’s Hub store | In the embedded Hub’s local database |

## What you get as the website

- Plug your sign-in into `getUser(req)` and use `@uncage/react-ui` for chat, pairing and computer management.
- Offer backend actions with `defineTool`. Tool handlers receive the signed-in user’s ID and can require approval.
- Publish a capability manifest for workspace access, network access, shell commands and tools. Each user confirms the grant locally.
- Deploy the same browser API on Node.js, Vercel or Cloudflare Workers.

## Where to start

- Follow the [Connected Mode quickstart](/docs/start/quickstart-connected/) or see [how it works](/docs/start/how-it-works/).
- Start the built-in chat using the [Local Mode quickstart](/docs/start/quickstart-local/).
- Try pairing and chat in the [demo](/docs/start/try-the-demo/).
- Give a coding agent [the Uncage skill](/docs/skills/uncage/SKILL.md) or [the plain-text docs index](/docs/llms.txt).

The [compatibility matrix](https://github.com/ptmafia/uncage/blob/main/docs/compatibility.md#uncage-10-candidate) records which runtimes and platforms were tested. Existing 0.x deployments have a [migration guide](/docs/reference/migrate-from-0x/) and [archived documentation](/docs/archive/0x/).
