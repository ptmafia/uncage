# Uncage on Cloudflare Workers

This Worker mounts the Uncage 1.0 hub at `/uncage` and uses Hyperdrive to reach Postgres. Agents use HTTP transport. The hub polls Postgres for new commands and events, and passes background work to the Worker execution context. The hourly Cron Trigger runs `hub.sweep()`.

## Run with Wrangler

From the repository root:

```sh
pnpm install
pnpm exec turbo run build --filter='connected-cloudflare^...'
docker compose -f examples/connected-demo/docker-compose.yml up -d postgres
```

Copy `examples/connected-cloudflare/.dev.vars.example` to `.dev.vars` in the same directory and set `DEMO_SECRET` to the output of `openssl rand -hex 32`. Then start the local Worker:

```sh
pnpm --filter connected-cloudflare dev
```

Wrangler loads `nodejs_compat` for `pg` and uses `localConnectionString` instead of the deployed Hyperdrive binding. The example expects `postgres://uncage:uncage@127.0.0.1:55433/uncage`. Open `http://localhost:8787/login`, sign in with a username, then run `uncage connect http://localhost:8787` and approve the pairing in your browser. Confirm the capabilities on the computer. The Worker provides a small pairing page and the hub HTTP API. For a chat UI, use the [Next.js example](../connected-demo/README.md) as a reference.

To test the Worker bundle and scheduled cleanup:

```sh
pnpm --filter connected-cloudflare build
pnpm --filter connected-cloudflare test
```

You can also start Wrangler with `pnpm --filter connected-cloudflare dev --test-scheduled` and send `GET http://localhost:8787/__scheduled` to trigger the sweep under workerd.

## Deploy to Cloudflare

1. From `examples/connected-cloudflare`, create a Hyperdrive configuration with `pnpm exec wrangler hyperdrive create uncage --connection-string='postgres://…' --caching-disabled`. The hub's polling queries need current results.
2. Put the configuration ID in `wrangler.toml` under `[[hyperdrive]]`. Set `PUBLIC_URL` to your deployed origin.
3. Deploy with `pnpm exec wrangler deploy`, then set the signing key with `pnpm exec wrangler secret put DEMO_SECRET`.

Each invocation opens a request-local Postgres pool. The hub and pool stay open for the response body, including event streams, and close after the response completes or is canceled.

`src/hub.ts` shows where to connect your site's authentication. Demo sign-in is disabled on public hosts unless `ALLOW_DEMO_LOGIN=1` is explicitly set. In that mode anyone can claim any demo username.
