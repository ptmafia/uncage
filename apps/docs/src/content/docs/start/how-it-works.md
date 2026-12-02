---
title: How it works
description: How the browser, Hub and agent connect, run tasks and store their results.
---

- **The browser** uses the Hub API on your site’s origin. It sends prompts, streams events, and displays approvals. Use `<AgentChat>` or build your own UI with `@uncage/client` and `@uncage/react`.
- **Your website** runs the Hub. The Hub uses your sign-in to scope conversations, computers and attachments to an account. It stores session history, run events, approvals and tool calls.
- **The user’s computer** runs the Uncage agent and a runtime such as Claude Code or Codex with the user’s own login. The agent applies the locally accepted grant to each run in that site’s workspace.

[Choose a deployment mode](/docs/start/choose-deployment-mode/) for the Hub.

## How a computer connects

The agent initiates the connection to the site. On Node.js the Hub can accept WebSockets at `/uncage/agent/ws`. It also supports HTTP long-polling for commands and HTTP POSTs for reports. See the [agent protocol reference](/docs/reference/agent-protocol/).

## What happens, step by step

### 1. Connect

Run `uncage connect <site>`. The CLI discovers the Hub at `/.well-known/uncage` and opens the site’s pairing page in a browser. The signed-in user checks the account and approves pairing. Back on the computer, they review and accept the capability grant. Then the agent can connect. On a computer without a browser, use a single-use ticket. [Pairing](/docs/concepts/pairing/).

### 2. Send a task

The user selects a computer and a ready runtime, then starts a session and sends a prompt. The Hub records the run and places a command in that computer’s log. The agent checks the request against the locally accepted grant, invokes the runtime, and reports its events. The browser streams committed events from the Hub.

### 3. Claude Code calls your tool

A supported runtime can call a site tool named in the grant and registered with `defineTool`. Its handler runs in your backend with the session owner’s account ID. If the tool requires confirmation, the user sees an approval request before it runs. [Define site tools](/docs/guides/define-tools/).

### 4. The result lives on your site

The Hub stores the conversation, tool steps and approval decisions. Completed history can be read after the computer goes offline. Runtime-native transcripts, local audit records and workspace files stay on the computer unless shared with the site.

## When something fails

Browser subscriptions resume from their last event cursor after a disconnect. An agent that reconnects reports its state and resumes fetching commands from its cursor. If the site widens its capabilities, review the pending grant on the computer with `uncage sites accept <site>`. [Capability grants](/docs/concepts/grants/).

## Where things are stored

| Data | Location |
| --- | --- |
| Sessions, runs, events, approvals and attachment metadata | The Hub store |
| Site workspaces | `~/Uncage/<site key>` on the agent computer |
| Local grants and audit history | Under `~/.uncage` on the agent computer |
| Machine credentials | The agent’s local secret store |

See the [trust model](/docs/concepts/trust-model/) for how grants, credentials and sandboxing work together.
