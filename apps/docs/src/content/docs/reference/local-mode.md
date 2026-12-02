---
title: Local Mode
description: Run a loopback-only Uncage Hub and chat with uncage serve.
---

Run `uncage serve --workspace /path/to/project` on the machine with the runtime. It starts an embedded Hub and the local agent on `http://127.0.0.1:7357`. The browser signs in through a one-time link. With `--no-open`, open the printed link manually. Press Enter in the terminal for a new link.

Use `--max-permission read|write|grant`, `--shell none|workspace` and repeatable `--allow-host <host>` to scope runs. Use `--only-local` to link only this Hub. `--data-dir` changes where the Hub keeps its token and database. Stop the foreground agent or run `uncage service stop` before using `serve`.

## Attach a local app

Start with `uncage serve --print-token --no-open`. Configure your local web server to forward `/uncage/*` to `http://127.0.0.1:7357/uncage`, adding `Authorization: Bearer <token>` on the server. Bind the local app to loopback, validate Host and Origin, and keep the token out of the browser. The repository's `examples/nextjs-default-chat` and `examples/react-headless-chat` show this integration.
