# Uncage Connected Demo

This Next.js site mounts the Uncage 1.0 hub and lets you pair a computer, chat with a runtime on it, and manage connected computers. It also serves the sign-in and push-token routes used by [connected-expo](../connected-expo/README.md).

## Run locally

From the repository root, using Node 22.18 or later and pnpm:

```sh
pnpm install
pnpm exec turbo run build --filter='connected-demo...'
pnpm --filter connected-demo start
```

Open `http://127.0.0.1:3200`. Sign in with a demo username, then run `uncage connect http://127.0.0.1:3200` on the computer you want to connect. Approve in the browser and confirm the capabilities in the terminal. Start a chat at `/`, or visit **Computers** for the headless pairing ticket and disconnect controls. `pnpm --filter connected-demo dev` starts the same custom server with Next.js development mode.

Username-only sign-in is for demonstration. Anyone who can reach the site can sign in as any demo user. With `DEMO_PUBLIC=1`, both web and Expo sign-in issue a random guest identity instead. Use your site's authentication for a real deployment.

## Configuration

| Setting | Behavior |
| --- | --- |
| `PORT`, `HOST`, `PUBLIC_URL` | Bind address and the public site URL handed to the CLI. Defaults to `127.0.0.1:3200`. |
| `DEMO_DATA_DIR` | Local PGlite data and generated cookie key. Defaults to `.data/`. |
| `DATABASE_URL` | Postgres URL. Use this for multiple nodes or FaaS. A regular Node server uses a dedicated Postgres LISTEN connection. |
| `DEMO_SECRET` | Cookie signing key, at least 32 bytes. Set the same value on all nodes. Required in FaaS. |
| `REDIS_URL` | Redis pub/sub for wake-ups. Optional with Postgres or FaaS. |
| `UNCAGE_MANIFEST` | Capability manifest JSON. The default allows workspace files and commands, and caps permissions at `write`. |
| `TRUSTED_ORIGINS` | Comma-separated exact origins allowed through the hub's origin check, such as the origin of your browser extension. |
| `CLIENT_IP_HEADER` | Client address header set by your trusted reverse proxy. The custom Node server uses the socket address by default. |
| `UNCAGE_FAAS=1` | HTTP transport only. Polls Postgres for changes unless a Redis bus is configured. |
| `CRON_SECRET` | `Authorization: Bearer <CRON_SECRET>` for `GET` or `POST /api/cron/sweep`. |
| `EXPO_ACCESS_TOKEN` | Optional access token when Expo push security is enabled. |

Start local Postgres and Redis with `docker compose -f examples/connected-demo/docker-compose.yml up -d`. Their URLs are `postgres://uncage:uncage@127.0.0.1:55433/uncage` and `redis://127.0.0.1:56379`.

## Expo and deployment

The hub accepts the web session cookie or an Expo bearer token. The app exchanges its refresh token at `/api/app/token/refresh`, and sign-out at `/api/app/token/revoke` removes that device login's push registrations. Expo registrations and token families share the site's database. Notifications go through `@uncage/hub/push-expo` when the user has a registered token.

See [DEPLOY.md](DEPLOY.md) for Docker, Railway and Vercel instructions. Run `pnpm --filter connected-demo test` to verify the app token lifecycle, push routes and sweep authentication.
