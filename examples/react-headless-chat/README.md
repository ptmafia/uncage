# react-headless-chat

A chat built only from the `@uncage/react` hooks (`useSessions`, `useSession`, `useMachines`,
`useApprovals`, `useUncageStore`) with its own markup and plain CSS, in a Next.js app. It
lists your sessions, starts new ones on your computer, streams answers, shows tool steps and asks
you to approve what the agent wants to do.

The browser talks to `/uncage/*` on this app; `app/uncage/[...path]/route.ts` forwards each call to
the Uncage hub with `Authorization: Bearer $UNCAGE_TOKEN`, so the token never reaches the browser.

## Run it against Local Mode

1. Start Local Mode on this computer (a hub and this computer's agent, already connected):

   ```sh
   uncage serve --print-token --no-open
   ```

   It prints the token (`UNCAGE_TOKEN=…`). Keep it running.

2. In this folder:

   ```sh
   UNCAGE_TOKEN=… pnpm dev
   ```

3. Open http://127.0.0.1:3000 (or http://localhost:3000) and send a message.

The proxy adds the token to every call, so it only answers this app on this computer: the `dev`
and `start` scripts listen on 127.0.0.1 only, and the route refuses any `Host` other than
`127.0.0.1:<port>` / `localhost:<port>` and any `Origin` other than those (see
`app/uncage/local-guard.ts`; `pnpm test` checks it). On another port, set `PORT` (`PORT=4000 pnpm
dev`) rather than passing `-p`.

`UNCAGE_URL` points at another hub (default `http://127.0.0.1:7357/uncage`, what `uncage serve`
serves on its default port).

## Your own site

With your own hub (`createHub` from `@uncage/hub`), mount it on your app's origin and let its
`getUser` read your sign-in; then the browser calls it directly and this proxy and the token go
away.
