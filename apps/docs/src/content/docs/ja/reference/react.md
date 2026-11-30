---
title: React フック（1.0）
description: "Uncage 1.0 の @uncage/react は @uncage/client を利用するヘッドレスストアとフックを提供し、ウェブと React Native にアダプターで対応します。"
---

> このページは Uncage **1.0**（`1.0.0-next`）を対象としています。フィールドの一覧は [`@uncage/react` の README](https://github.com/ptmafia/uncage/blob/main/packages/react/README.md) を参照してください。

`@uncage/react` はセッションのイベントログを、順序付きの会話項目、入力欄、承認、接続状態といった React の状態に変換します。UI は `@uncage/react-ui` が提供します。プラットフォーム間の違いはアダプターで吸収するため、`@uncage/react` 自体は `window`、`document`、React Native API に直接アクセスしません。

```tsx nocheck
import { UncageProvider, useSession, useComposer, useApprovals } from '@uncage/react';
import { webAdapters } from '@uncage/react/web';

<UncageProvider baseUrl="/uncage" adapters={webAdapters()}>
  <Chat sessionId={id} />
</UncageProvider>;

function Chat({ sessionId }: { sessionId: string }) {
  const { items, activeRun, connection } = useSession(sessionId);
  const composer = useComposer(sessionId); // draft, addFiles, permission, model, send(), stop()
  const { pending, decide } = useApprovals(sessionId);
  // …
}
```

## フック

| フック | 取得できる情報や操作 |
| --- | --- |
| `useMachines({ poll? })` | ユーザーのコンピューター、`refresh()`、`revoke(id)` |
| `useSessions()` | セッション一覧、選択中のセッション（ストレージから復元）、`select`、`create` |
| `useSession(id)` | `session`、`runs`、`items`、`activeRun`、`connection`、`error`。マウント中はログを購読 |
| `useComposer(id)` | 下書き（ストレージに保存）、添付ファイル（追加時にアップロード）、モデルと推論の強度（セッションに保存）、権限レベル（サイトの `maxPermission` が上限）、`send()`、`stop()`、`canSend` |
| `useApprovals(id)` | 保留中の承認、`decide(id, 'allow' \| 'deny')` |
| `useConnection(id?)` | ストリームの状態（`live`、`polling`、`reconnecting`、`paused`、`offline`、`failed`）、`reconnect()` |

`items` には、ユーザーとアシスタントのメッセージ、ツールのステップ、承認がログ順に格納されます。ストリーミング中はメッセージとチャンクのインデックスに基づいて `message.delta` からテキストを組み立て、重複チャンクを無視します。最後に `message.completed` のテキストで置き換えます。エージェントが大きなフィールドをファイルに保存した場合、項目にはプレビューと `file` が入り、`client.fileUrl(file.fileId)` でダウンロードできます。パッケージが認識できないタイプのイベントは無視されます。

## アダプター

| アダプター | ウェブ（`@uncage/react/web`） | React Native（`@uncage/react/native`） |
| --- | --- | --- |
| 表示状態 | `webVisibility()` はタブが非表示になるとストリームを一時停止 | `appStateVisibility(AppState)` はバックグラウンドでストリームとポーリングを停止 |
| ストレージ（最後のセッションと下書き） | `webStorage()` は `localStorage` を利用 | `asyncStorage(AsyncStorage)` |
| ファイル | `webFiles()` で `File` オブジェクトと画像のプレビューを利用 | `nativeFiles()` で Expo のファイル選択画面が返すアセット `{ uri, … }` を利用 |

アプリが再表示されると、すべてのストリームが直近の `seq` から再開し、欠落や重複はありません。アダプターなしでは、ストアはアプリを常に表示中として扱い、データをメモリーに保存し、受け取った `File` や `{ uri, name, type }` をそのままアップロードします。

React Native では `react-native` の `AppState` と AsyncStorage を渡します（パッケージ自体は React Native に依存しません）。ストリームのレスポンスボディを読み取るため、クライアントには `expo/fetch` の `fetch` を渡します。React Native のサポートは 1.0 ではプレビューで、実機では未検証です。
