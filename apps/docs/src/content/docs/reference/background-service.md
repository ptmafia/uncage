---
title: Background service
description: Run the Uncage agent at login for the current user.
---

Run `uncage service install` after installing the CLI in a stable location and pairing your sites. The service uses launchd on macOS, systemd user units on Linux, and Task Scheduler on Windows.

Use `uncage service status` to check the service. Its log is under `~/.uncage/logs`. Run `uncage service stop` before starting Local Mode, `uncage service restart` after changing runtimes, and `uncage service uninstall` to remove the service. Re-run `uncage service install` when the Node or CLI path changes.
