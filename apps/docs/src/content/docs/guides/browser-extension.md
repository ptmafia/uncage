---
title: "Browser extensions"
description: "Connect a Chrome side panel to the same Uncage hub."
---

The [Chrome extension example](https://github.com/ptmafia/uncage/tree/main/examples/connected-extension) renders the same chat in a Manifest V3 side panel. It uses the site’s session cookie with `credentials: 'include'`. Set the extension’s exact `chrome-extension://<id>` in `trustedOrigins` and grant the extension host access to the hub. Use a stable extension ID in each deployment.

Pair your computer from the site first. The extension’s build and chat were verified in Chromium against a fake runtime. See the [compatibility matrix](https://github.com/ptmafia/uncage/blob/main/docs/compatibility.md#uncage-10-candidate).
