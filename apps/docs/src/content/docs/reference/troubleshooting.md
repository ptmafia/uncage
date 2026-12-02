---
title: "Troubleshooting"
description: "Diagnose installation, pairing, runtime and connection problems."
---

- **CLI not found.** Check your Node.js and npm installation, then check whether npm’s global bin directory is on PATH.
- **Computer is offline.** Run `uncage service status` for the background service or keep `uncage agent` running in a terminal. Check `uncage sites list` and verify that the site URL matches the browser.
- **Pairing is pending.** Run `uncage sites accept <site>` on the computer and review the requested grant.
- **Runtime unavailable.** Run `uncage doctor --sandbox` and `uncage runtimes`. Check sign-in and the runtime’s per-site credential requirements.
- **Events or agent requests disconnect.** Inspect the proxy’s upgrade, buffering and request timeout rules. Compare the configuration against the [deployment guides](/docs/start/choose-deployment-mode/).
- **Local Mode sign-in page expired.** Restart `uncage serve` and open the fresh one-time URL printed in that terminal. See [Local Mode](/docs/reference/local-mode/).
