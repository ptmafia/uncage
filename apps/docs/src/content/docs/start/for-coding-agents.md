---
title: For coding agents
description: Give a coding agent the Uncage 1.0 skill, plain-text documentation and an integration prompt.
---

## What to give your agent

| Resource | Read it to |
| --- | --- |
| [Uncage skill](/docs/skills/uncage/SKILL.md) | Choose a mode, integrate with the project’s sign-in, and verify the result |
| [Plain-text index](/docs/llms.txt) | Find the Markdown URL for a page |
| [Plain-text guide collection](/docs/llms-full.txt) | Read the current guides in order |

Add `.md` to a guide’s URL to fetch its Markdown version. You can also select **View as Markdown** at the top of a page.

### Install the skill

For Claude Code, add the skill to your project:

```sh
mkdir -p .claude/skills/uncage
curl -fsSL https://uncage-dev.vercel.app/docs/skills/uncage/SKILL.md -o .claude/skills/uncage/SKILL.md
```

## Prompts

### Pick the integration for this project

> Read https://uncage-dev.vercel.app/docs/skills/uncage/SKILL.md. Identify whether this project needs Local Mode on one computer or Connected Mode for users’ own computers. In Connected Mode, use the deployment guide for the project’s existing host, wire `getUser` to its authentication, and verify browser pairing and chat. In Local Mode, start with `uncage serve` and the built-in chat. Report the commands you used and which checks passed.

### Add Connected Mode to a Next.js app

Use the [Connected Mode quickstart](/docs/start/quickstart-connected/#copy-prompt-for-your-coding-agent). On Vercel, include the [Vercel deployment guide](/docs/deploy/vercel/) so the agent uses the Fetch handler, shared store and sweep route.

### Add Local Mode to a Next.js app

Use the [Local Mode quickstart](/docs/start/quickstart-local/) and its link to the Next.js loopback proxy example. Keep the bearer token in the server environment.

### Expose one of our features as a site tool

> Read https://uncage-dev.vercel.app/docs/guides/define-tools.md. Wrap the application function with `defineTool`, validate its inputs, and authorize reads and writes using `ctx.user.id`. Request confirmation for a change the user should review. Test with a runtime that supports site tools.

### Upgrade from Uncage 0.2

Use the [1.0 migration guide](/docs/reference/migrate-from-0x/) to replace the old agent, retain any required 0.x deployment data, and pair with the new Hub.
