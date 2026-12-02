# Deploy the Connected Demo

Set `PUBLIC_URL` to the exact origin users open, including the scheme and any nonstandard port. Keep the demo private or use `DEMO_PUBLIC=1` to hand out random guest identities. Username-only sign-in lets anyone take over a named demo account.

## Docker and Railway

Build from the repository root:

```sh
docker build -f examples/connected-demo/Dockerfile -t uncage-connected-demo .
docker run --rm -p 127.0.0.1:3200:3200 \
  -e PUBLIC_URL=http://127.0.0.1:3200 \
  -v uncage-demo:/data uncage-connected-demo
```

For Railway, configure the service from `examples/connected-demo/railway.json` and keep the repository root as the build context. Attach a writable `/data` volume for a single PGlite-backed instance, or configure Postgres. Set a common `DEMO_SECRET` with `DATABASE_URL` when using multiple replicas. Without Redis, use a direct Postgres connection that supports LISTEN. Configure `REDIS_URL` if your Postgres endpoint uses a transaction pooler. Where a trusted proxy provides the client IP, set `CLIENT_IP_HEADER` to that header.

The custom server exposes HTTP and the agent WebSocket at `/uncage/agent/ws`. Forward WebSocket upgrades through your reverse proxy. It runs the hub sweep hourly and processes Expo push receipts every 15 minutes.

## Vercel and HTTP-only mode

Use the `examples/connected-demo` Next.js app and build its workspace dependencies first, for example `pnpm exec turbo run build --filter='connected-demo...'` from the repository root. Configure `UNCAGE_FAAS=1`, `DATABASE_URL`, `DEMO_SECRET` (32 or more bytes) and optionally `REDIS_URL`. `PUBLIC_URL` defaults to the project's production URL on Vercel. Set it explicitly to use a custom domain. The Next.js route handlers mount the hub and the agent uses HTTP. Keep Postgres reachable from the deployment.

Set `CRON_SECRET` for the `/api/cron/sweep` route. Vercel's production cron configuration calls it daily with a bearer header. Each run sweeps the hub and collects any Expo receipts due at that time. You can schedule it more frequently if your plan allows it and quicker receipt collection matters.

To try the Next.js HTTP-only entry locally after a build:

```sh
DATABASE_URL=postgres://uncage:uncage@127.0.0.1:55433/uncage \
DEMO_SECRET="$(openssl rand -hex 32)" \
PUBLIC_URL=http://127.0.0.1:3200 \
pnpm --filter connected-demo start:faas --hostname 127.0.0.1 --port 3200
```
