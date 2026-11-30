---
title: "React Native apps"
description: "Connect a native app to a hub using bearer sign-in."
---

The [Expo example](https://github.com/ptmafia/uncage/tree/main/examples/connected-expo) uses `@uncage/client` and `@uncage/react/native`. Configure the site URL, implement the [app-token routes](/docs/reference/push-and-app-tokens/) and run the app from a development build. Pair the computer through the site.

The app pauses event subscriptions on background and resumes with its cursor. Pass `expo/fetch` for SSE support. The browser client falls back to long polling when streaming is unavailable. See [Push notifications](/docs/guides/push-notifications/) for device setup. Expo support is in preview until verified on a physical device.
