---
title: "サイトへの権限付与"
description: "サイトが要求する機能をユーザーが手元で承認し、エージェントが適用します。"
---

## サイトが要求する権限

サイトはバージョン付きの権限定義を公開します。項目はワークスペース、接続先、シェル、サイトツールとスキル、ランタイム、権限レベルの上限です。`createHub({ capabilities })` は起動時に定義を検証し、エージェントはハッシュを再計算して照合します。

```ts
type RunPermission = 'read' | 'write' | 'grant';

type CapabilityManifest = {
  version: number;                 // raise it when you change the manifest
  files: 'workspace';              // 1.0: only the site's own folder
  network: { allow: string[] };    // extra hosts the site's runs may reach; the site's own origin is implied
  shell: 'none' | 'workspace';     // 'workspace' = may run any command inside the sandbox
  tools: string[];                 // site tool names (defineTool)
  skills: string[];                // site skill names
  runtimes?: string[];             // runtime ids allowed; omitted = every runtime on the computer
  maxPermission: RunPermission;    // the highest run tier: 'read' | 'write' | 'grant'
};
```

## 確認と適用

初回のペアリング時と権限変更時に、エージェントは手元のコンピュータでサイトのアドレス、具体的な権限、隔離上の注意を表示します。ユーザーはネイティブダイアログかターミナルで確認します。応答できる人がいなければ、正確なハッシュを `--accept-grant <manifestHash>` に指定していた場合を除き、保留になります。

承認済みの定義はローカルに署名付きで保存され、コマンド、ツール呼び出し、承認のたびに照合されます。ハブのコピーは表示に使います。`read`、`write`、`grant` が操作範囲を定め、[サンドボックス](/docs/ja/reference/sandbox/)がOSレベルで隔離します。

保留中の定義は `uncage sites accept <site>` で確認し、接続を取り消すには `uncage sites revoke <site>` を使います。

[スキーマ、確認手順、権限の境界を詳しく見る（英語）](/docs/concepts/grants/)
