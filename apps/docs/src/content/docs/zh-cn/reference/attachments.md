---
title: 附件与大体积输出文件（1.0）
description: "Uncage 1.0 的文件机制，包括浏览器上传到运行的附件、Agent 写入文件的工具输出、每个文件 25 MiB 和每次运行 20 个附件的限制、安全下载以及 S3 或 R2 存储。"
---

> 本页适用于 Uncage **1.0**（`1.0.0-next`）。路由和限制见 [`@uncage/hub` README](https://github.com/ptmafia/uncage/blob/main/packages/hub/README.md#files-and-attachments)。

Uncage 中的每个文件都属于一个**会话**，也就属于该会话的用户。浏览器只能读取当前用户会话中的文件。Agent 只能读取其所在电脑上、某会话的运行所附带的文件。其他访问一律返回 `404`，与文件不存在时相同。

文件有两种来源。

| 来源 | 创建方 | 用途 |
| --- | --- | --- |
| `upload` | 用户的浏览器或应用 | 为提示词添加附件 |
| `agent` | 电脑 | 无法放入事件日志的大体积工具输入或输出 |

## 为运行添加附件

```ts
import { createUncageClient } from '@uncage/client';

const client = createUncageClient({ baseUrl: '/uncage' });

export async function sendWithFiles(sessionId: string, prompt: string, picked: File[]): Promise<void> {
  const files = await Promise.all(picked.map((f) => client.uploadFile(sessionId, f)));
  await client.startRun(sessionId, { prompt, attachments: files.map((f) => f.id) });
}
```

使用 `@uncage/react` 时，`useComposer(id).addFiles(files)` 在添加文件后立即上传，`send()` 将文件附加到运行。`<AgentChat>` 的 **+** 按钮、拖放和粘贴具有相同行为。

| 限制 | 值 |
| --- | --- |
| 单个文件 | 25 MiB（26 214 400 字节）。超出时返回 `413 file_too_large`。支持零字节文件。可用 `createHub({ maxFileBytes })` 修改上限。 |
| 单次运行 | 最多 20 个不同文件，必须属于该会话且完成上传。其他情况返回 `400`。 |
| 文件名 | 只保留路径最后一段，移除控制字符和双向文本覆盖字符，最多 255 个 UTF-8 字节。 |

Hub 在接收流式请求体时计数，即使 `content-length` 与实际大小不符，也会执行大小限制。`uploadFile` 发送幂等键，请求丢失时用同一个键重试，因此只保存一次。在 React Native 中，用 `{ uri, name, type }` 代替 `File`。

运行开始前，电脑将该次运行的附件下载到专用文件夹，再将文件夹交给运行时。运行可直接读取这些文件，其他路径仍须经过授权检查。附件名称无法让文件写到该文件夹以外。

## 大体积工具输出

如果事件的某个字符串字段（工具调用的输入或输出，或助手答复的最终文本）超过 256 KiB，Agent 会上传完整值为文件，只在事件中附带前 64 KiB 的预览和文件引用。这样可以控制日志大小，同时保留完整文本。

在 `@uncage/react` 中，条目保留预览并携带 `file`。`<AgentChat>` 会在工具步骤或答复下方显示**完整输出（大小）**。可自行添加链接。

```ts
import { createUncageClient } from '@uncage/client';

const client = createUncageClient({ baseUrl: '/uncage' });
export const fullOutputUrl = (fileId: string): string => client.fileUrl(fileId);
```

Agent 以 1 MiB 为单位分块上传，每块以 `(fileId, chunkIndex)` 标识。重复分块不会改变状态，分块可以任意顺序到达。只有 Hub 检查了全部分块、大小和 SHA-256 后，文件才可读取。哈希不符时返回 `invalid_request`，文件不可读取。Hub 拒收文件时（如旧版 Hub），Agent 改为发送事件能容纳的部分。

## 下载

`client.fileUrl(id)` 指向 `<baseUrl>/api/files/<id>`，响应带有 `content-disposition: attachment`、`x-content-type-options: nosniff` 和 `content-security-policy: sandbox`，避免模型或用户生成的文件在站点上作为页面运行。`fileUrl(id, { inline: true })` 可内嵌显示 PNG、JPEG、GIF 和 WebP，其他类型仍会下载。

## 文件内容的存储位置

字节数据存储在按内容寻址的 `BlobStore` 中。它以小写十六进制 SHA-256 为键，提供 `put`、`get`、`has` 和 `delete`。默认存放在 Hub 数据库的 `bytea` 表中，与文件记录在同一事务中写入，无需额外服务。存储规模较大时可使用 S3、R2 或 MinIO。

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

`@uncage/hub/s3` 只使用 `fetch` 和 Web Crypto，可在 Workers 上运行。文件元数据仍存入数据库。Hub 在元数据事务开始前写入 Blob，并先将每个哈希登记为待清理的孤立对象，因此事务失败留下的字节也会被清理。凭据需要 `s3:ListBucket`，因为 `has` 依赖它。

相同哈希的 Blob 可在文件和用户之间共享。默认表只在所有文件和分块都不再引用某个 Blob 时删除它。检查时会获取该 Blob 的行锁，上传相同字节也要获取同一把锁。因此并发上传不会引用已删除的字节。存储桶无法这样加锁，所以 Hub 将 S3 和 R2 中不再使用的 Blob 登记下来，由 `hub.sweep()` 在宽限期（默认 24 小时）后清理。它会在锁定记录后重新检查是否仍有文件或分块引用。该任务也清理从未完成上传的文件。`toNodeHandler` 每小时运行一次清理。无服务器部署时，请在每小时运行的定时路由中调用 `await hub.sweep()`。

## 站点负责的限制

- Hub 不提供按用户计算的文件配额。在边缘层为 `POST /api/sessions/:id/files` 和 `/agent/files` 路由设置速率限制或配额。文件保留到所有者将其删除（`DELETE /api/files/:id`，返回 204）。
- 上传会将文件完整保存在内存中。Agent 文件上传完成时，内存同时持有分块和拼接后的字节，约为文件大小的两倍。Cloudflare Workers 每个隔离实例的内存上限为 128 MB，请将 `maxFileBytes` 设置为 8 MiB 或更小。
