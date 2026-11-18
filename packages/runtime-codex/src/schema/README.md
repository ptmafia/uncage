# Codex app-server types

`../protocol.ts` holds the subset of the Codex app-server protocol this adapter uses. It was
generated from codex-cli 0.170.0 (the exact `@openai/codex` devDependency), not read from GitHub:

```sh
npx -y @openai/codex@0.170.0 app-server generate-ts --out /tmp/codex-schema
```

The command writes one TypeScript file per type (`/tmp/codex-schema/*.ts`, `/tmp/codex-schema/v2/*.ts`).
Each declaration in `protocol.ts` names the file it came from. Declarations are copied as generated,
narrowed to the fields the adapter sends or reads; fields it never interprets are typed as an opaque
JSON value instead of pulling in their whole type graph. Method names come from `ClientRequest.ts`,
`ClientNotification.ts`, `ServerNotification.ts` and `ServerRequest.ts`.

To move to a newer Codex: bump the devDependency, regenerate into a temp dir, diff the files named in
`protocol.ts` against the previous generation, and update the copied subset. The scripted app-server
in `@uncage/testkit` (`src/fake-codex/protocol.ts`) keeps its own copy on purpose (X4): regenerate it
from the same version so the contract suite catches adapter drift.
