---
title: ペアリング画面（1.0）
description: "Uncage 1.0 でコンピューターを接続するためにサイトが提供する画面です。ループバックのペアリングページ、注意事項付きのヘッドレスチケットページ、接続通知と接続解除リンク、ランタイムの状態を示すコンピューター一覧を説明します。"
---

> このページは Uncage **1.0**（`1.0.0-next`）を対象としています。仕組みと安全性は[ペアリング](/docs/ja/concepts/pairing/)を参照してください。画面のコンポーネントは `@uncage/react-ui` が提供し、[`examples/web-chat`](https://github.com/ptmafia/uncage/blob/main/examples/web-chat/src/App.tsx) ですべてを組み込んでいます。

> `uncage connect` を実行する前に [1.0 CLI](/docs/ja/start/install-on-your-computer/) をインストールします。

**サイトにサインインしてペアリングを開始し、コンピューター上で完了します。** Hub は API を提供します。サイトは自分のオリジンで、サインインしたユーザーに `<basePath>/pair`、`<basePath>/machines/<id>/disconnect`、コンピューター一覧の 3 ページを提供します。各ページに `Content-Security-Policy: frame-ancestors 'none'` を設定します。

```tsx
import { createUncageClient } from '@uncage/client';
import { ConnectHeadless, MachineList, PairPage } from '@uncage/react-ui';

const client = createUncageClient({ baseUrl: '/uncage' });

// <basePath>/pair: the page `uncage connect <site>` opens in the computer's browser.
export const Pair = () => (
  <PairPage client={client} params={Object.fromEntries(new URLSearchParams(location.search))} switchAccountHref="/logout" />
);

// Settings → Computers, also the target of "Not you? Disconnect".
export const Computers = ({ highlight }: { highlight?: string }) => (
  <div className="uc-root">
    <MachineList client={client} {...(highlight ? { highlight } : {})} />
    <ConnectHeadless client={client} />
  </div>
);
```

## ペアリングページ（ブラウザーのあるコンピューター）

`uncage connect <site>` はコンピューターのブラウザーで `<site>/uncage/pair?challenge=…&callback=http://127.0.0.1:<port>/cb&state=…` を開きます。`<PairPage>` には次が表示されます。

- **サインイン中のアカウント**。 `getUser` が返した `label`（なければ ID）と**アカウントを切り替える**リンク（`switchAccountHref`）を表示し、ユーザーが接続前にアカウントの間違いに気づけるようにします。
- サイトのオリジンとサイトがコンピューターに要求できる権限。サイト専用の作業フォルダー、ネットワークの許可リスト、シェル、サイトツール、スキル、権限レベルの上限を表示します。
- 承認するための**このコンピューターを接続**ボタン。Hub はペアリングコードを付けて、コンピューターの使い捨てループバックアドレスへブラウザーを戻します。コンピューターでは、実行前に同じ一覧を表示してユーザーの確認を求めます。

Hub が戻り先に許可するのは `http://127.0.0.1:<port>/cb` のみです。`localhost`、IPv6、リモートアドレス、形式が不正なチャレンジには Hub のエラーを表示し、ボタンは表示しません。

## ブラウザーのないコンピューター（ヘッドレスチケット）

コンピューターが未接続の場合、チャットに**コンピューターを接続**、実行するコマンド `uncage connect <your site>`、チケットの手順を開く**ブラウザーのないコンピューターですか（SSH サーバー、CI、WSL）？**が表示されます。コンピューター一覧に `<ConnectHeadless>` を表示することもできます。

**ブラウザーのないコンピューターを接続**を選ぶと、サインイン中のユーザーにひも付いた使い捨てのチケット（有効期限 10 分）が発行され、次のコマンドが表示されます。

```sh
uncage connect https://app.example.com --ticket uct_…
```

画面にはコピーボタン、10 分間のカウントダウン、**サポート担当者を含め、第三者にこのコマンドを送らないでください**という注意事項も表示されます。使用済みになるか期限切れになるまでは、コマンドを知っている人が自分のコンピューターをそのアカウントに接続できます。カウントダウンが終わっても 30 秒間確認を続けるため、期限直前にチケットを使ったコンピューターも表示されます。その後に、期限が切れて接続されなかったことを表示します。

## コンピューターの接続後

チケットが使われると、コマンドに代わり**「&lt;名前&gt;」（&lt;OS&gt; · &lt;IP&gt;）が今接続しました。心当たりがありませんか？ 接続解除**と表示します。名前はコンピューターが指定するため、Hub が観測した OS と IP とは区別して表示します。**接続解除**でそのコンピューターの接続をすぐに取り消せます。

サイトは画面以外でもユーザーに通知します。`createHub({ onMachineConnected })` はペアリングのたびに呼び出され、コンピューター、接続方法（`browser` または `ticket`）、`disconnectUrl` が渡されます。メールやプッシュで通知し、`<MachineList highlight={id} />` を描画する接続解除ページにリンクします（`?disconnect=<id>` を渡すか、`/uncage/machines/<id>/disconnect` から ID を読み取ります）。コンピューターがすでに削除されていれば、一覧にその旨を表示します。

## コンピューター一覧

`<MachineList>` では、各コンピューターについて次の情報を表示します。

| 表示 | 意味 |
| --- | --- |
| オンライン、または「オフライン · 最終接続 …」 | エージェントが Hub に接続しているか |
| **まだ接続していません** | ペアリング済みですが、エージェントはまだサイトに接続していません。接続後にランタイムが表示されます。 |
| OS、IP、接続方法、追加日 | 「ブラウザーで接続」または「チケットで接続」 |
| アクセス確認済み／確認待ち | コンピューターの利用者が現在のマニフェストを承認したか。確認待ちの場合は `uncage sites accept <site>` を表示します。 |
| ランタイム | **利用可能**、**サインインが必要**、または理由と解決方法付きの**利用不可** |
| **このコンピューターの隔離は弱くなっています** | OS サンドボックスは `weak` または `none` です。 |
| **ランタイムの状態が不明** | エージェントが古く、ランタイムを報告できません。 |

利用できないランタイムは無効にして表示します。`<RuntimeAvailability runtimes={machine.runtimes} />` を使うと、ランタイム一覧だけを表示できます。新しいセッションを作るときの `<RuntimeSelector>` も同じ理由を表示して対象を無効にします。**接続解除**は確認を取ってからコンピューターの接続を取り消し、その後はコンピューターのトークンが `machine_revoked` で拒否されます。
