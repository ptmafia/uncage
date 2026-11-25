# web-chat — the Uncage 1.0 reference app

A complete website that lets its signed-in users run Claude Code on **their own computer** from the
browser: one Node process serves the hub (`@uncage/hub`) and a Vite + React UI built from
`@uncage/react-ui`. It is also the app the Playwright end-to-end suite drives, against the fake
runtime in CI and against the real Claude Code with `UNCAGE_LIVE=1`.

```
browser ──(cookie)──▶ server.ts ── /uncage/*  @uncage/hub (PGlite, agent WebSocket)
                               ── /, /machines, /uncage/pair   the UI (dist/)
your computer: @uncage/agent ──(machine token)──▶ /uncage/agent/*
```

## Run it

```sh
pnpm install && pnpm build                # the workspace packages
pnpm --filter web-chat build              # the UI (vite build → dist/)
pnpm --filter web-chat start              # http://127.0.0.1:3000
```

Open `http://127.0.0.1:3000/login?user=ada&label=ada@example.com` (the development sign-in). The
chat then says **Connect your computer** and shows `uncage connect http://127.0.0.1:3000`.

**The 1.0 `uncage` CLI, which provides that command, arrives in phase 6 and is not released yet**
(the 0.x CLI on npm cannot pair with a 1.0 site). Today a computer pairs through the
`@uncage/agent` library: `connectLoopback` opens the pair page and waits for its loopback callback,
and `createAgent` runs the agent. `connectComputer` in [`e2e/stack.ts`](e2e/stack.ts) is the working
example, and the end-to-end suite below runs the whole flow: the pair page shows who is signed in
and what the site may ask of the computer, **Connect this computer** finishes the pairing, and the
computer confirms the site's access locally before anything runs.

| Env | Default | |
| --- | --- | --- |
| `PORT` | `3000` | Listens on `127.0.0.1`. |
| `PUBLIC_URL` | `http://127.0.0.1:<PORT>` | The origin browsers use (the hub refuses browser POSTs from any other). |
| `DATA_DIR` | `.data` | The PGlite directory; `memory` keeps nothing. |
| `WEB_CHAT_TEST_MODE` | unset | `1` only for the e2e suite: adds `POST /__test/drop-streams` and has the UI log what each event subscription delivered (`window.__webChat`). |

## What is where

- **`server.ts`** — `createHub({ publicUrl, store: pgliteHubStore(), getUser, capabilities })`,
  `toNodeHandler(hub)` for `/uncage/*` and `/.well-known/uncage`, `attachWebSocket` for agents.
  `getUser` reads a development cookie set by `/login?user=<id>&label=<name>`; **replace it with
  your auth** (the hub only ever calls `getUser(req)` and shows `label` on the pair page). The
  capability manifest is the site's promise to its users: the workspace folder, shell commands
  inside it, no extra network, at most the `write` tier. The hub leaves `/uncage/pair` and
  `/uncage/machines/<id>/disconnect` to the site: they are served by the UI, behind sign-in, with
  `frame-ancestors 'none'`. `onMachineConnected` is where a real site emails the user.
- **`src/App.tsx`** — one `createUncageClient({ baseUrl: '/uncage' })` (cookies, same origin) and the
  pages: `/` `<AgentChat>`, `/uncage/pair` `<PairPage>`, `/machines` `<MachineList>` +
  `<ConnectHeadless>` (also the target of the hub's "Not you? Disconnect" link).
- **`e2e/`** — the browser suite (below).

## End-to-end suite

```sh
pnpm --filter web-chat e2e                     # fake runtime: runs anywhere, CI included
UNCAGE_LIVE=1 pnpm --filter web-chat e2e:live  # the real Claude Code in the real OS sandbox
```

Neither is part of `pnpm test` (root: `pnpm e2e`, `pnpm e2e:live`). Playwright starts `server.ts`
in test mode on port 4317 (`WEB_CHAT_E2E_PORT`) with an in-memory store; every test signs in as a
fresh user and pairs a fresh agent home through the **real loopback flow**: the agent's
`openBrowser` opens the pair page in a new tab, the test clicks **Connect this computer**, the page
follows the hub's redirect to the agent's `127.0.0.1` callback, and the agent accepts the grant by
the manifest hash the site serves (no dialog). The agent then runs with the real grant guard and
`sandboxedRunEnvironment` (the fake project uses the `weak` sandbox so it runs on any CI; the live
project uses what the OS has, Seatbelt on macOS).

| Spec | Fake runtime | Live (Claude Code, Haiku picked in the Model menu) |
| --- | --- | --- |
| pair via loopback page | pair page shows the account and manifest; chat and Computers show the computer | same |
| send a prompt and see streamed output | `count 12 hold`: held after `w6`, exactly `w1 … w6` shown while live, then the full answer | the nonce word plus numbers 1–40; several deltas arrived before completion |
| approve a tool | amber card for `touch shell-ran` → Allow once → the file exists in the site workspace | `printf %s <nonce> > e2e-<nonce>.txt` via Bash → card → Allow → file with the nonce |
| attach a file | upload a .txt; the runtime reads it from the run's attachment dir | Claude reads the attached file and repeats its secret word |
| cancel | streaming run → Stop → "Stopped — you cancelled this run." | a 120 s shell loop via Bash writing ticks, allowed → ticks seen → Stop → cancelled, no more ticks |
| reconnect after a dropped stream | `count 40 hold`: held after `w20`, streams cut, released; with `message.completed` still held the shown text is exactly `w1 … w40` and the UI's event log has every `seq` once, contiguous, resumed after a reconnect | a long numbers reply, streams cut while streaming; the event log shows deltas before and after the reconnect, every `seq` once; text equals `message.completed` |
| headless ticket shows notice and disconnect | ticket from the page redeemed by the agent's ticket exchange; notice → Disconnect | same |
| runtime availability shown on machines page | Ready, Unavailable with reason and hint, "Weaker isolation on this computer" | Claude Code Ready under Seatbelt (no weaker-isolation note) |

Without `UNCAGE_LIVE=1` the live project skips every test with that reason. Live results are
recorded in [`docs/compatibility.md`](../../docs/compatibility.md). The live runs need Claude Code
installed and signed in on this computer; on macOS the agent's keychain broker hands the login to
the sandboxed run (or set `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY`).
