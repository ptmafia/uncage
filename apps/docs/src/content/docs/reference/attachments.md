---
title: Attachments and large-output files (1.0)
description: "Files in Uncage 1.0: browser uploads attached to a run, tool output the agent spilled to a file, the 25 MiB limit, 20 attachments per run, safe downloads, and keeping the bytes in S3 or R2."
---

> This page describes Uncage **1.0** (`1.0.0-next`). Routes and limits are in the [`@uncage/hub` README](https://github.com/ptmafia/uncage/blob/design/1.0/packages/hub/README.md#files-and-attachments).

A file in Uncage always belongs to a **session**, and so to its user. A browser can read only files of its own sessions; an agent can read only files attached to a run of a session on its own computer. Anything else is `404`, the same as a file that does not exist.

Two things create files:

| Origin | Who | What for |
| --- | --- | --- |
| `upload` | The user's browser or app | Attachments to a prompt |
| `agent` | The computer | Tool input or output too large for the event log |

## Attach files to a run

```ts
import { createUncageClient } from '@uncage/client';

const client = createUncageClient({ baseUrl: '/uncage' });

export async function sendWithFiles(sessionId: string, prompt: string, picked: File[]): Promise<void> {
  const files = await Promise.all(picked.map((f) => client.uploadFile(sessionId, f)));
  await client.startRun(sessionId, { prompt, attachments: files.map((f) => f.id) });
}
```

With `@uncage/react`, `useComposer(id).addFiles(files)` uploads as soon as a file is added and `send()` attaches them; `<AgentChat>` does the same with the **+** button, drag and drop and paste.

| Limit | Value |
| --- | --- |
| Per file | 25 MiB (26 214 400 bytes). Over it is `413 file_too_large`. Zero-byte files are accepted. Change it with `createHub({ maxFileBytes })`. |
| Per run | 20 distinct files of that session that finished uploading. Anything else is `400`. |
| Name | Stored as the last path segment, control and bidirectional-override characters removed, at most 255 UTF-8 bytes. |

The body is counted as it streams, so a lying `content-length` cannot get past the limit. `uploadFile` sends an idempotency key and retries a lost request with the same key: the file is stored once. In React Native pass `{ uri, name, type }` instead of a `File`.

The computer downloads the attachments of a run into a per-run folder before it starts and hands that folder to the runtime. A run may read exactly those files without asking; every other path still goes through the grant. An attachment name can never place a file outside that folder.

## Large tool output

When one string field of an event (a tool call's input or output, or the final text of an assistant answer) is larger than 256 KiB, the agent uploads the whole value as a file and sends the event with a preview of the first 64 KiB plus a reference to the file. The event log stays small and the full text is still there.

In `@uncage/react` the item keeps the preview and carries `file`; `<AgentChat>` shows it as **Full output (size)**, under the tool step or under the answer. To link it yourself:

```ts
import { createUncageClient } from '@uncage/client';

const client = createUncageClient({ baseUrl: '/uncage' });
export const fullOutputUrl = (fileId: string): string => client.fileUrl(fileId);
```

The agent uploads in 1 MiB chunks keyed by `(fileId, chunkIndex)`: a replayed chunk is a no-op, chunks may arrive in any order, and the file becomes readable only when the hub has checked every chunk, the size and the SHA-256. A hash mismatch is `invalid_request` and nothing is readable. If the hub refuses the file (an older hub), the agent falls back to sending what fits in the event.

## Downloads

`client.fileUrl(id)` is `<baseUrl>/api/files/<id>`. It answers with `content-disposition: attachment`, `x-content-type-options: nosniff` and `content-security-policy: sandbox`, so a file the model or a user produced can never run as a page of your site. `fileUrl(id, { inline: true })` shows PNG, JPEG, GIF and WebP inline; every other type still downloads.

## Where the bytes live

Bytes are stored in a content-addressed `BlobStore` (lowercase hex SHA-256, `put`, `get`, `has`, `delete`). The default is a `bytea` table in the hub's own database, written in the same transaction as the file row, so there is nothing else to run. For bigger volumes keep them in S3, R2 or MinIO:

```ts
import { createHub } from '@uncage/hub';
import { createS3BlobStore } from '@uncage/hub/s3';
import type { HubStore } from '@uncage/hub';

declare const store: HubStore;

export const hub = createHub({
  publicUrl: 'https://app.example.com',
  getUser: async () => ({ id: 'u1' }),
  store,
  blobs: createS3BlobStore({
    endpoint: 'https://<account>.r2.cloudflarestorage.com', // or https://s3.eu-west-1.amazonaws.com
    bucket: 'uncage-files',
    region: 'auto', // the AWS region for S3
    accessKeyId: process.env.S3_ACCESS_KEY_ID ?? '',
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? '',
  }),
});
```

`@uncage/hub/s3` uses only `fetch` and Web Crypto, so it runs on Workers too. File metadata stays in the database; blobs are written before the metadata transaction, each hash recorded first as an orphan candidate, so the bytes of a failed transaction are swept too. The credentials need `s3:ListBucket`, because `has` relies on it.

Blobs are shared by hash across files and users. In the default table a blob is deleted only when no file or chunk still names it, checked under the blob's row lock, which an upload of the same bytes also takes: a concurrent upload of identical bytes never ends up pointing at deleted bytes. A bucket cannot be locked that way, so the hub never deletes from S3 or R2 inline: unused blobs are recorded, and `hub.sweep()` deletes them after a grace period (default 24 h) when no file or chunk names them, re-checked under a lock on their record. The same sweep removes files whose upload never completed. `toNodeHandler` runs it every hour; on serverless, call `await hub.sweep()` from an hourly cron route.

## Limits you own

- The hub has no per-user file quota. Rate limit or quota `POST /api/sessions/:id/files` and the `/agent/files` routes at your edge. Files are kept until their owner deletes them (`DELETE /api/files/:id`, 204).
- An upload is held in memory whole, and completing an agent file holds its chunks plus the joined bytes (about twice the file). On Cloudflare Workers (128 MB per isolate) set `maxFileBytes` to 8 MiB or less.
