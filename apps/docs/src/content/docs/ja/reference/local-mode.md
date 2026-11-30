---
title: ローカルモード
description: uncage serve でローカルの Hub とチャットを起動する。
---

ランタイムを入れたコンピューターで `uncage serve --workspace /path/to/project` を実行します。`http://127.0.0.1:7357` で組み込み Hub とローカルエージェントが起動します。ブラウザーは使い捨てリンクでログインします。`--no-open` の場合は表示されたリンクを手動で開き、リンクを再発行するには端末で Enter を押します。

`--max-permission read|write|grant`、`--shell none|workspace`、複数指定できる `--allow-host <host>` で実行範囲を制限します。`--only-local` はローカル Hub のみに接続し、`--data-dir` はデータベースとトークンの保存先を変更します。先にフォアグラウンドエージェントを終了するか、`uncage service stop` を実行してください。

## ローカルアプリを接続する

`uncage serve --print-token --no-open` で起動します。ローカルサーバーで `/uncage/*` を `http://127.0.0.1:7357/uncage` に転送し、サーバー側で `Authorization: Bearer <token>` を追加します。ループバックでのみ待ち受け、Host と Origin を検証し、トークンをサーバー側に保持します。`examples/nextjs-default-chat` と `examples/react-headless-chat` が接続例です。
