import type { Dict } from './schema.ts';

/**
 * Japanese homepage copy. Native marketing copy written against the English (en.ts), with the same
 * claims. Terminology follows apps/docs/i18n-glossary.md.
 * - The approval buttons stay "Allow once" / "Deny": the real UI (@uncage/react-ui) has no Japanese
 *   strings, so the diagram shows what a Japanese visitor actually sees (allow-listed in tests/i18n.test.ts).
 * - No spaces between Japanese and Latin words; the spacing comes from `text-autospace` (global.css).
 */
export const pending = false;

export const ja: Dict = {
  meta: {
    title: 'Uncage：あなたのコーディングエージェントを、どこでも',
    description: "Uncageは、プロダクトをユーザーのコンピュータ上のエージェントにつなぎます。サイトごとのアクセス範囲はユーザーが承認します。オープンソース（MIT）。",
    ogAlt: 'Uncage。あなたのコーディングエージェントを、どこでも。ローカルハーネスを、サービスとして。',
  },
  tagline: 'ローカルハーネスを、サービスとして。',
  a11y: {
    skip: '本文へスキップ',
    home: 'Uncageホーム',
    mainNav: 'メイン',
    menu: 'メニュー',
    language: '言語',
    copy: 'コピー',
    copied: 'コピーしました',
    external: '新しいタブで開きます',
    installOs: 'OSの選択',
  },
  nav: {
    product: '製品',
    how: '仕組み',
    security: 'セキュリティ',
    docs: 'ドキュメント',
    demo: 'デモ',
    tryDemo: 'デモを試す',
  },
  langHint: {
    text: 'このページは日本語でもご覧いただけます。',
    switch: '日本語で読む',
    dismiss: '閉じる',
  },
  hero: {
    eyebrow: "1.0 · サイトごとの権限付与",
    title: 'あなたの|コーディング|エージェントを、|*どこでも。*',
    lede: "ユーザーが使っているエージェントをつなぎます。サイトがアクセスできる範囲は、ユーザーが自分のコンピュータで確認します。処理は手元で実行され、応答と承認リクエストはプロダクトに届きます。",
    primary: "デモを試す",
    secondary: "クイックスタートへ",
    installLabel: "サンプルサイトのインストールコマンド",
  },
  flow: {
    label: "サイトからのチャットリクエストは、ユーザーのコンピュータが開いた接続を通じて、手元のエージェントに届きます。",
    browserTitle: 'your.site',
    online: 'コンピュータはオンライン',
    userMessage: 'ローンチ用のランディングページを作って、公開して',
    toolNote: 'あなたのサーバーで実行',
    assistant: 'ページができました。サイトに公開しますか？',
    allow: 'Allow once',
    deny: 'Deny',
    wire: "ユーザーのコンピュータが開始するWebSocketまたはHTTPSロングポーリング",
    termSkill: 'スキルを読み込み',
    termWrite: '書き込み',
    termWaiting: '承認待ち…',
  },
  why: {
    kicker: 'Uncageを選ぶ理由',
    title: "エージェントはユーザーのコンピュータに。",
    titleLine2: "サイトごとに専用のワークスペースを。",
    sub: "ユーザーは自分のエージェントとモデルのアカウントを使います。サイトはハブを稼働させ、受け取った会話を保存します。",
    points: [
      "ユーザー自身のコーディングエージェントとモデルアカウント",
      "サイトごとに分かれたワークスペースとアクセス権限",
      "ローカル操作は付与された権限とサンドボックスの範囲内",
      "エージェントがオフラインでも読める会話履歴",
    ],
  },
  how: {
    kicker: '仕組み',
    title: '構成要素は3つ。プロトコルは1つ。',
    sub: "ブラウザはサイトのハブと通信します。エージェントは、デプロイ方式に応じて外向きのWebSocketまたはHTTPSロングポーリングを開始します。",
    steps: [
      {
        tag: '接続',
        title: "ユーザーがコンピュータをペアリング",
        body: "インストーラーまたはuncage connectを実行します。ブラウザでペアリングを承認し、手元でサイトに付与する権限を確認します。",
      },
      {
        tag: '指示',
        title: 'あなたのサイトが指示を出す',
        body: "プロダクト内のチャットから実行を開始し、イベントをストリーミング表示します。承認が必要な操作にはカードを表示します。",
      },
      {
        tag: '成果',
        title: '成果があなたのサイトに届く',
        body: "エージェントは許可されたサイトツールを呼び出せます。ハンドラーはログイン中のアカウントIDを受け取り、サイトのバックエンドで動きます。",
      },
    ],
  },
  features: {
    kicker: '機能',
    title: 'プロダクトとユーザーのエージェントをつなぐ、すべてを。',
    sub: 'オープンソースの部品群。デフォルトのUIをそのまま使うことも、hooksでヘッドレスに組むこともできます。',
    statuses: {
      live: '実動作を確認済み',
      mock: '模擬ランタイムで確認済み',
      preview: 'プレビュー',
      unverified: '未検証',
    },
    statusScope: {
      'codex-v1-smoke': 'Codexアダプターの基本動作テスト',
      'claude-v1': 'ローカルモードでのClaude Code',
      'launchd-v1': 'macOSのバックグラウンドサービス',
    },
    available: [
      {
        title: "ストリーミングと承認",
        body: "応答やツールのステップをリアルタイムで表示します。ユーザーは承認カードから、ローカルポリシーに沿った操作を許可または拒否できます。",
      },
      {
        title: "サイトツール",
        body: "Zodスキーマでツールを定義します。ランタイムが許可されたツールを呼び出し、ハブがハンドラーを実行します。",
      },
      {
        title: "サイトスキル",
        body: "権限付与の定義にMarkdownの指示を含められます。対応状況はランタイムによって異なります。",
      },
      {
        title: "ハブに残る履歴",
        body: "ページを再読み込みしても、エージェントがオフラインでも、会話や承認の履歴を確認できます。",
      },
      {
        title: "すぐ使えるReact UI",
        body: "チャット、承認、ランタイムの選択、添付ファイルに対応。React hooksで独自のUIも組み立てられます。",
      },
      {
        title: "Node、Vercel、Cloudflare",
        body: "常時稼働するNodeサーバーか、HTTPSロングポーリングを使う構成を選べます。ストレージとバスの選び方はデプロイガイドで確認できます。",
      },
      {
        title: "ネイティブとACPのランタイム",
        body: "Claude Code、Codex、Agent Client Protocolに対応したエージェント向けのアダプターがあります。",
      },
      {
        title: "macOS・Windows・Linux",
        body: "エージェントをユーザー単位のサービスとしてインストールします。隔離の仕組みはOSによって異なります。",
      },
      {
        title: "モバイルアプリ",
        body: "React Nativeのサンプルは同じクライアントでチャット、承認、プッシュ通知を扱います。実機での検証はこれからです。",
      },
      {
        title: "ブラウザ拡張機能",
        body: "Chromeサイドパネルのサンプルは、サイトのCookieと拡張機能の正確なオリジンを使ってハブにつなぎます。",
      },
      {
        title: "1つのエージェントで複数のサイトへ",
        body: "接続したサイトごとに権限とワークスペースが分かれています。手元のダッシュボードからサイトを切断できます。",
      },
    ],
  },
  code: {
    kicker: '開発者向け',
    title: 'ハブをマウントして、チャットを置く。',
    sub: '認証も、データベースも、サーバーや関数プラットフォームも、今あるものをそのまま。Uncageは既存の構成に組み込めます。',
    moreTitle: 'ゼロから、コンピュータの接続まで',
    moreBody: "クイックスタートでは、参考チャットサイトを動かしてコンピュータをペアリングし、自分のアプリにハブを組み込む方法を確認できます。",
    more: 'Connectedモードのクイックスタートへ',
  },
  security: {
    kicker: 'セキュリティ',
    title: "サイトが使えるのは、ユーザーが許可した権限。",
    sub: "サイトは与えられた権限の範囲でエージェントに操作を依頼できます。サイトが侵害されても、ユーザーが取り消すまで権限は有効です。",
    points: [
      {
        title: "サイトごとのワークスペース",
        body: "ファイルとシェルへのアクセスは権限の設定に従います。OSによる隔離が弱い場合、エージェントはワークスペース外のファイルを読めることがあります。",
      },
      {
        title: "ネットワークの接続範囲",
        body: "付与する権限には許可する接続先を記載します。サイトには会話のイベントと、エージェントが送ったファイルが届きます。",
      },
      {
        title: "手元での確認",
        body: "サイトの権限を変更する際は、エージェントがユーザーに確認を求めます。サイトとの接続は手元から解除できます。",
      },
      {
        title: "アクティビティログ",
        body: "{activity}でサイトごとの要求と承認の結果を確認できます。",
      },
    ],
    more: 'トラストモデルを読む',
  },
  final: {
    title: 'ユーザーのエージェントを、あなたのプロダクトで活かそう。',
    sub: "MITライセンス · オープンソース",
    primary: "デモを試す",
    secondary: 'ドキュメントを読む',
  },
  footer: {
    product: '製品',
    developers: '開発者',
    project: 'プロジェクト',
    features: '機能',
    quickstart: 'クイックスタート',
    api: 'APIリファレンス',
    forAgents: 'コーディングエージェント向け',
    changelog: '変更履歴',
    license: 'MITライセンス',
    rights: 'MITライセンスで公開しています。',
  },
  notFound: {
    title: 'ページが見つかりません',
    body: 'お探しのページは存在しないか、移動した可能性があります。',
    home: 'ホームに戻る',
    docs: 'ドキュメントを開く',
  },
};
