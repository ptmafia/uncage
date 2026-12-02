---
title: "React Nativeアプリ"
description: "Bearerトークンでネイティブアプリをハブにつなぎます。"
---

[Expoサンプル](https://github.com/ptmafia/uncage/tree/main/examples/connected-expo)は `@uncage/client` と `@uncage/react/native` を使います。サイトURLを設定し、[アプリトークンのルート](/docs/ja/reference/push-and-app-tokens/)を実装して開発ビルドで起動します。コンピュータは先にサイトでペアリングします。

アプリはバックグラウンドでイベント購読を一時停止し、復帰時にカーソルから再開します。SSEには `expo/fetch` を使います。ストリーミングできない場合はロングポーリングに切り替わります。デバイス設定は[プッシュ通知](/docs/ja/guides/push-notifications/)を参照してください。Expo対応は実機検証前のプレビューです。
