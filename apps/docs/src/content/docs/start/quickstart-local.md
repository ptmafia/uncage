---
title: Local Mode quickstart
description: Start the built-in browser chat on the computer with your coding agent.
---

Local Mode starts a Hub, agent and chat on one computer. Use it to work in a local project or to connect an app running on the same computer.

## Copy prompt for your coding agent

> Set up Uncage 1.0 Local Mode for this project using https://uncage-dev.vercel.app/docs/start/quickstart-local.md. Use the built-in chat first. If this project needs its own chat page, follow the repository’s Next.js local proxy example and keep its bearer token on the server. Report the commands run, files changed and verification results.

## 1. Prerequisites

Install Node.js 22.15 or later and sign in to a supported runtime on this computer.

## 2. Install

Install the 1.0 CLI and run `uncage doctor --sandbox` to check your runtime and sandbox. [Install on your computer](/docs/start/install-on-your-computer/).

## 3. Choose a workspace

Use a project folder such as `~/code/my-project`. The workspace is where the runtime runs. Choose a folder narrower than your home directory.

## 4. Start the daemon

Stop a running foreground agent or use `uncage service stop` if the background service is active. Then choose a project folder for the runtime to work in.

```sh
uncage serve --workspace /path/to/project --only-local
```

The CLI opens a one-time sign-in link on `http://127.0.0.1:7357`. With `--no-open`, open the printed link yourself. Press Enter for a new link or Ctrl+C to finish.

Select an available runtime and send a prompt about your workspace. The chat shows streamed replies and pauses for approvals when the runtime requires them. Keep the command running while you use the chat.

## 5. Run your app

For your own local web UI, start the Hub with a token.

```sh
uncage serve --workspace /path/to/project --only-local --print-token --no-open
```

Use the printed `UNCAGE_TOKEN` in your app’s server environment. Forward `/uncage/*` to `http://127.0.0.1:7357/uncage` with that token in the server’s `Authorization: Bearer` header. Bind your app to loopback, check Host and Origin, and keep the token out of browser code. Follow the [Next.js proxy example](https://github.com/ptmafia/uncage/tree/main/examples/nextjs-default-chat) or the [headless React example](https://github.com/ptmafia/uncage/tree/main/examples/react-headless-chat).

## Next

See the [Local Mode reference](/docs/reference/local-mode/) for workspace and permission options. Use the [Connected Mode quickstart](/docs/start/quickstart-connected/) when each user brings their own computer to your site.
