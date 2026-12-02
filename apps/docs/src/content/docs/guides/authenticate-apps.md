---
title: "Authenticate apps"
description: "Sign in native apps and extensions using your site’s authentication."
---

Use the site’s normal session cookie for the browser. For a native app, issue short-lived bearer access tokens and rotate its refresh tokens. Pass the access token to the client in its dynamic request headers. Resolve both authentication paths in `getUser(req)`.

`@uncage/hub/app-tokens` provides token issuing, verification, refresh and revocation. Use a durable token store in production. Bind push registrations to the token family and remove them when it is revoked.

See the [app-token API and routes](/docs/reference/push-and-app-tokens/) and the [Expo example](/docs/guides/react-native/).
