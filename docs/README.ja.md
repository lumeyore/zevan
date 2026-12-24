<div align="center">

# <img src="../apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**AI クライアントのためのローカル機能ハブ**

<p>
  <a href="https://github.com/lumeyore/zevan/releases"><img src="https://img.shields.io/badge/version-v0.3.0-4d6bfe" alt="version"></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#クライアントとプラットフォーム"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#仕組み"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

[English](../README.md) · [简体中文](./README.zh-CN.md) · [繁體中文](./README.zh-TW.md) · **日本語** · [한국어](./README.ko.md) · [Deutsch](./README.de.md) · [Français](./README.fr.md) · [Español](./README.es.md)

Zevan は、Claude Code、Cursor、Codex などのクライアントで使う MCP サービスとスキルを一元管理するデスクトップアプリです。サービスの設定は一度だけ、スキルの保管も 1 つだけで済み、どちらもプロジェクト単位で割り当てられます。ローカルプロセスと Docker コンテナは必要なときに起動し、アイドル後に回収されます。

<p><img src="./images/en/overview-light.png" alt="Zevan 概要画面。クライアント、ゲートウェイ、MCP サービス間のライブルーティングを表示" width="880" /></p>

</div>

## なぜ Zevan を使うのか

| これまで | Zevan を使うと |
| --- | --- |
| クライアントごとに MCP 設定のパスも形式も異なり、サービスを 1 つ変更するたびに複数箇所を書き換える必要がある | 設定は 1 箇所に集約し、全クライアントが同じエントリーポイントに接続 |
| 同じスキルを複数のディレクトリに複製しているため、1 箇所を更新しても他は古いまま | スキルライブラリで 1 つを管理し、シンボリックリンクで各クライアントへ導入。変更は即座に同期 |
| プロジェクト A 用のデータベースツールが、プロジェクト B のセッションにも表示される | サービスをプロジェクトに紐付け、AI が現在のプロジェクトのツールをマウント |
| ローカルのサービスやコンテナが使われていない間もメモリを占有し続ける | Zevan が起動と停止を管理。必要なときに起動し、アイドル後に回収 |

## クイックスタート

1. [GitHub Releases](https://github.com/lumeyore/zevan/releases) からインストーラーをダウンロードして起動します。ゲートウェイは既定で `http://127.0.0.1:18765/gateway` を待ち受けます。
2. ローカルにある既存の MCP 設定とスキルをスキャンし、インポートする項目を選択します。
3. 「クライアント接続」を開き、クライアント用のエントリートークンを発行して「ワンクリック接続」をクリックします。書き込み前に Diff を確認でき、元の設定は `~/.zevan/backups/client-configs/` にバックアップされます。

> [!NOTE]
> ローカルスキルを個別にインポートすると、元のディレクトリはスキルライブラリを指すシンボリックリンクに置き換わります。一括インポートではこのオプションは既定でオフです。

手動で設定することもできます。多くのクライアントでは以下の形式を使用します。各クライアント向けの正確な設定は「クライアント接続 → 設定スニペットを表示」からコピーできます。

```json
{
  "mcpServers": {
    "zevan": {
      "type": "http",
      "url": "http://127.0.0.1:18765/gateway",
      "headers": { "Authorization": "Bearer <エントリートークン>" }
    }
  }
}
```

### コマンドライン

パッケージには `zevan` コマンドが同梱されており、「設定 → CLI と AI」から `PATH` に追加できます。実行中の Zevan に接続し、`--json` を付けると JSON 形式で出力するため、スクリプトや AI からの呼び出しに適しています。

```bash
# プロジェクトを登録し、そのプロジェクト専用のサービスを追加。--test は先に接続確認を行い、失敗時は追加しない
zevan project add my-app --root /path/to/my-app
zevan mcp add context7 --url https://mcp.context7.com/mcp --scope project:my-app --test

# 全プロジェクトで利用可能に変更し、サービス一覧を表示
zevan mcp scope context7 global
zevan mcp list
```

全コマンドの一覧は `zevan guide` を参照してください。AI にサービスやスキルを直接管理させたい場合は、内蔵の `zevan-cli` スキルをクライアントへ導入できます。

## 仕組み

クライアントは Zevan にのみ接続し、Zevan が対応する MCP サービスへ呼び出しを転送します。各サービスはグローバルに設定するか、1 つ以上のプロジェクトに紐付けられます。どちらも選択していないサービスは「未バインド」となり、どのクライアントにも公開されません。

**プロジェクトルーティング**。AI に見えるツールは、クライアントが接続するエントリーポイントによって決まります。

| エントリーポイント | 利用可能なツール | 適用シーン |
| --- | --- | --- |
| `/gateway` | 初期状態ではグローバルサービスのみ。AI が作業ディレクトリに応じて `zevan__use_project` を呼ぶと、そのプロジェクトのサービスを追加 | 日常利用。1 つの設定で全プロジェクトに対応 |
| `/gateway?project=<id>` | そのプロジェクトのサービスのみ（グローバルサービスは含まない） | 厳格な分離が必要なプロジェクト |

既定のエントリーポイントは不要なツールを減らすためのものであり、アクセス制御ではありません。AI は登録済みの任意のプロジェクトをマウントできます。

**プロセスの起動と停止**。`stdio` サービスは必要なときに起動し、アイドル後にプロセスツリー全体を回収します。ローカルの HTTP/SSE サービスも Zevan でマネージド運用でき、ローカル実行ファイル、Python、Node.js、Docker イメージ、既存コンテナ、Docker Compose に対応します。こちらも同様にオンデマンドで起動し、アイドル後にスリープします。アイドル時間の既定値は 10 分です。

**オンデマンド読み込み**。サービスのツール数が多い場合に有効にできます。ツールが 8 件を超えるサービスは 1 つのプロキシツールに折りたたまれ、AI が必要になったタイミングで展開して参照します。よく使うツールは固定しておけます。このオプションは既定で無効です。

## 主な機能

### MCP サービス管理

ツール単位での有効／無効の切り替え、改名、説明の変更に対応し、サービスにアクセスできるクライアントを限定することもできます。ツールは画面上で試運転でき、エラー時はそのサービスの `stderr` を確認できます。

<p align="center"><img src="./images/en/services-tools.png" alt="MCP サービス一覧。グローバル、プロジェクト、未バインド別にグループ化し、ツール数、コンテキスト見積もり、メモリ使用量を表示" width="860" /></p>

### スキルライブラリ

各クライアントのスキルディレクトリをスキャンして同名スキルを検出し、同一ディレクトリか、内容が同じか、内容が異なるかを判別します。内容が異なる場合は差分を比較してインポートするバージョンを選べます。

スキルは共有ディレクトリ `~/.agents/skills`、指定したクライアント、または指定したプロジェクトへ導入できます。プロジェクトへ導入すると `.git/info/exclude` を自動保守するため、リポジトリで Git 追跡済みのスキルには影響しません。Zevan 内でスキルを編集・更新すると履歴バージョンが保存され、比較や復元ができます。

<p align="center"><img src="./images/en/skills-library.png" alt="スキルライブラリのカード表示。グループ、タグ、各クライアントの導入状況を表示" width="860" /></p>

### マーケット

9 つのデータソースを内蔵しており、独自ソースの追加にも対応しています。

- **スキル**：ModelScope、SkillHub、ClawHub、CocoLoop、Skill0、Vercel、Cloudflare
- **MCP サービス**：MCP Registry、ModelScope

インポート前にスキルファイルの内容をプレビューできます。MCP サービスはトランスポート方式と起動引数を自動入力し、不足している必須項目を案内します。

### 統計、ログ、バックアップ

概要画面では 24 時間・7 日・30 日の呼び出し数を集計し、よく使われるサービス・ツール・クライアントのランキングと、各サービスが消費するコンテキストの見積もりを表示します。すべての呼び出しはログに記録され、フィルタリング、マスク済みの引数と結果の確認、その場での再実行ができます。

設定とスキルは WebDAV、S3 互換ストレージ、または GitHub プライベートリポジトリへバックアップでき、ローカル暗号化と自動同期に対応しています。

<p align="center"><img src="./images/en/overview-stats.png" alt="呼び出し統計画面。呼び出し推移、Top 5 ランキング、MCP コンテキスト分布を表示" width="860" /></p>

## クライアントとプラットフォーム

以下の 16 クライアントはワンクリック接続に対応し、ユーザーレベルおよびプロジェクトレベルの設定スキャンとインポートができます。

Claude Code · Codex · Cursor · Antigravity · VS Code · Windsurf · Trae / Trae CN · Gemini CLI · OpenCode · ZCode · Qoder · WorkBuddy · CodeBuddy · Kiro CLI · Kimi Code · Pi

DeepSeek Harness、Cline、Zed は設定スニペットを提供しており、手動で貼り付けます。このうち DeepSeek Harness はプロジェクトレベルの設定スキャンとインポートに対応しています。

| プラットフォーム | アーキテクチャ | パッケージ | 依存関係 |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | `-setup.exe`、`-portable.exe` | WebView2 ランタイム |
| macOS | Apple Silicon / Intel | `.dmg` | なし |
| Linux | x64 / ARM64 | `.deb`、`.rpm`、`.AppImage` | WebKitGTK とトレイ用ランタイムライブラリ |

<details>
<summary><b>ゲートウェイパラメーターと互換性</b></summary>

- **プロトコル**：ゲートウェイは MCP `2025-03-26` と `2026-07-28` に対応し、`stdio`、Streamable HTTP、レガシー HTTP+SSE サービスを接続できます。
- **オンデマンド読み込み**：エントリーポイントの末尾に `?tools=on-demand` を付けると強制的に折りたたみ、`?tools=all` を付けるとすべて展開します。Claude Code、Codex、Antigravity、Cursor、Qoder、Pi、OpenCode、Kiro CLI、Kimi Code、ZCode はツール検索を内蔵しているため、`?tools=on-demand` を明示しない限り常にすべてのツールを受け取ります。
- **セッション中の変更**：「プレフィックスキャッシュ保護」を有効にすると、ツール一覧の変更は新しいセッション開始時、または手動で「同期」をクリックしたタイミングで反映されます。
- **データディレクトリ**：既定は `~/.zevan/` で、`ZEVAN_HOME` で変更できます。アップグレード時はデータを自動マイグレーションします。旧バージョンで新バージョンのデータを開いた場合は読み取り専用になります。
- **安定インターフェース**：`/gateway` パラメーター、メタツール、`config.json` と `global.json` のフィールド、`zevan` コマンドの引数。`/api/v1/*` は内蔵 UI 専用であり、変更される可能性があります。

</details>

<details>
<summary><b>セキュリティとプライバシー</b></summary>

- **ネットワーク**：ゲートウェイは `127.0.0.1` のみを待ち受け、すべてのリクエストで `Host` と `Origin` を検証します。マーケット閲覧、リモートバックアップ、リモート MCP サービスの呼び出し時には、それぞれの外部アドレスへ通信します。
- **トークン**：エントリートークンは `/gateway` にのみアクセスできます。管理 API は別のトークンを使用し、リクエストヘッダー経由でのみ渡されるため、URL やログには出力されません。
- **プロジェクト分離**：`/gateway?project=<id>` は未登録のプロジェクト ID を拒否します。各サービスごとにアクセスを許可するクライアントを設定することもできます。
- **マスク処理**：呼び出し記録、実行ログ、既定エクスポートの設定パッケージでは認証情報が自動で隠されます。
- **バックアップ暗号化**：任意で `Argon2id + AES-256-GCM` を選択でき、ローカルで暗号化してからアップロードします。
- **アンインストール**：先に「設定スナップショット」からクライアント設定を復元し、スキルライブラリを指すシンボリックリンクと保持したいファイルを確認したうえで、`~/.zevan/` を削除してください。

</details>

## 開発

Zevan は Rust と Tauri 2 で開発しています。ソースからビルドするには Rust `1.98.1`、Node.js 22+、pnpm 12 が必要です。

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop

# デスクトップ UI を起動せず、ゲートウェイのみ実行
cargo run -p zevan-core --bin zevan-gateway -- --data-dir <ディレクトリ>
```

コードを提案する前に [CONTRIBUTING.md](./CONTRIBUTING.md) をお読みください。不具合報告や提案は [GitHub Issues](https://github.com/lumeyore/zevan/issues) へ提出してください。ログや設定を添付する際はトークンやローカルパスを事前に除去してください。セキュリティ脆弱性は [SECURITY.md](../SECURITY.md) に従い非公開で報告してください。変更履歴は [CHANGELOG.md](../CHANGELOG.md) を参照してください。

## ライセンス

[MIT](../LICENSE)。サードパーティコンポーネントのライセンスは [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) を参照してください。
