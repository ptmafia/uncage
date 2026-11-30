---
title: "Define site tools"
description: "Publish tools that run in your hub with the session owner’s identity."
---

Define each tool with a unique name, a Zod input schema and a handler. Put the tool in `createHub({ tools })` and include its name in your [capability manifest](/docs/concepts/grants/). Use `ctx.user.id` for resource ownership checks. `requiresConfirmation` asks the user to approve the call.

The hub claims a call with a 60-second lease. A call can be claimed again after the lease expires. Use idempotent handlers for operations with side effects and honor `ctx.signal`.

```ts
import { defineTool } from '@uncage/hub';
import { z } from 'zod';

export const formatLabel = defineTool({
  name: 'format_label',
  description: 'Format a label for the current user.',
  input: z.object({ label: z.string().max(80) }),
  requiresConfirmation: true,
  async handler({ label }, { user }) {
    return { label: label.trim(), owner: user.id };
  },
});
```
