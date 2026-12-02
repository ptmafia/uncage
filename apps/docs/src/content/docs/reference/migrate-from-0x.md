---
title: Migrate from 0.x
description: Replace the 0.x agent and pair again using Uncage 1.0.
---

Uncage 1.0 is a fresh installation with a new wire protocol. Keep your 0.x deployment and backups if you need to retain its conversations. Install the 1.0 Hub and clients together.

1. With the 0.x CLI, run `uncage service uninstall`.
2. Run `npm uninstall -g @uncage/cli`.
3. Install the 1.0 CLI and run `uncage connect <site>` for each upgraded site. Review and accept each new grant. Start the agent with `uncage agent` or install the per-user service.

For Local Mode, use `uncage serve` and the embedded Hub. The 1.0 workspace retires `@uncage/core` and `@uncage/server`.
