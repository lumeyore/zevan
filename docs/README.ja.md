<div align="center">

# <img src="../apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**マルチエージェント向けデスクトップ MCP ゲートウェイ。**

Claude Code、Cursor、Codex などのクライアントに分散した MCP サーバーを一元管理し、1 か所の設定を全クライアントで共有できます。

<p>
  <img src="https://img.shields.io/badge/version-v0.2.1-4d6bfe" alt="version">
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#互換性"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#互換性"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

[English](../README.md) · [简体中文](./README.zh-CN.md) · [繁體中文](./README.zh-TW.md) · **日本語** · [한국어](./README.ko.md) · [Deutsch](./README.de.md) · [Français](./README.fr.md) · [Español](./README.es.md)

<a href="#スクリーンショット">スクリーンショット</a> · <a href="#インストール">インストール</a> · <a href="#対応クライアント">対応クライアント</a> · <a href="#セキュリティ">セキュリティ</a> · <a href="#互換性">互換性</a>

<img src="./images/en/overview-light.png" alt="概要 · リアルタイムルーティングとマネージド状態" />

</div>

---

## Zevan が解決する課題

AI エージェントごとに MCP 設定が分かれているため、サーバーを追加・変更するたびに各クライアントの設定を個別に書き換える必要があります。さらに多くのクライアントでは全セッションで同じ設定が読み込まれるため、特定プロジェクト専用の MCP まで無関係なワークスペースに露出し、コンテキストウィンドウを圧迫します。

Zevan はローカルに統合 MCP ゲートウェイを提供し、各エージェントを 1 度接続するだけで全アップストリーム設定を一元管理・共有できます。ゲートウェイはプロジェクト単位でアップストリームを分離し、現在のワークスペースに応じて必要なツールだけを自動ルーティングします。

![Zevan アーキテクチャ](./images/en/architecture.png)

## Zevan を選ぶ理由

- **アップストリーム設定を 1 か所で管理。** すべてのアップストリームサーバーをデスクトップコンソールで追加・編集・有効化でき、各クライアントにはローカルゲートウェイ向けの 1 エントリーだけを残せます。保存した変更は即座に反映されます。
- **プロジェクト単位でツールをオンデマンド読み込み。** 既定エンドポイントは開始時に**グローバル**ツールと登録済みプロジェクト索引のみを公開し、ワークスペースに応じた専用ツールを必要なタイミングだけマウントするため、不要なツールがモデルのコンテキストに入りません。
- **プロセスのオンデマンド起動と自動回収。** ローカル `stdio` アップストリームは初回呼び出し時に子プロセスを起動し、グローバル・プロジェクト・セッション単位で再利用したうえで、アイドル時やセッション終了後にプロセスツリーを回収します。
- **ローカルサービスをマネージド運用し、使用時に起動・待機時にスリープ。** ローカル実行ファイル、Python、Node.js、Docker（マネージドイメージ、既存コンテナ、Compose）で動く HTTP/SSE サービスも Zevan で**マネージド**管理できます。初回呼び出しで自動起動し、アイドル後は**スリープ中**へ移行してメモリを解放。サイドバーの「**メモリ使用量**」で Zevan と各サービスの消費量を確認し、個別または一括でスリープできます。
- **主要エージェントへのワンクリック接続と設定スナップショット。** クライアント固有のスキーマに合わせて `zevan` エントリーをマージ書き込みし、書き込み前に元の設定を自動バックアップ。「設定スナップショット」から差分確認とワンクリック復元ができます。→ [対応クライアント](#対応クライアント)
- **クライアント別のトークン発行と公開範囲制御。** クライアントごとに個別トークンを発行してトポロジーやログで呼び出し元を識別でき、各アップストリームを**すべて許可**または**指定のみ**のクライアントへ制限できます。→ [セキュリティ](#セキュリティ)
- **ツールルーティングのリアルタイム可視化。** 概要およびプロジェクト画面で、各クライアントがどのグローバル／プロジェクトアップストリームへ接続し、どのツールを呼び出しているかをアニメーション付きで表示します。**実行中**、**スリープ中**、**準備完了**、**未接続**、**オフライン**、**無効**の各状態が一目で把握できます。
- **Rust ネイティブ実装で常駐負荷が低い。** ゲートウェイ本体は Rust、デスクトップシェルは Tauri 2 で構成されており、常駐時のメモリ消費を抑えています。
- **モデルのプレフィックスキャッシュを崩さない。** サービスのスリープや復帰ではクライアントに見えるツール一覧が変わらない設計です。**プレフィックスキャッシュ保護**を有効にすると、会話途中の設定変更も新しいセッションまで反映を保留し、キャッシュ失効による余分なコストを抑えます。

## スクリーンショット

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/overview-light.png" alt="概要 · リアルタイムルーティングとマネージド状態" /><br />
      <sub>概要 · リアルタイムルーティングとマネージド状態</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/overview-dark.png" alt="概要 · ダークテーマ" /><br />
      <sub>概要 · ダークテーマ</sub>
    </td>
  </tr>
</table>

<details>
<summary>その他のスクリーンショットを表示</summary>

#### 概要ポップオーバー

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/overview-context.png" alt="現在のコンテキスト Token 内訳：グローバル常駐とプロジェクト別オンデマンド" /><br />
      <sub>現在のコンテキスト Token 内訳：グローバル常駐とプロジェクト別オンデマンド</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/overview-resource.png" alt="サイドバーのメモリ使用量内訳とワンクリックスリープ" /><br />
      <sub>サイドバーのメモリ使用量内訳とワンクリックスリープ</sub>
    </td>
  </tr>
</table>

#### MCP サービス

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/services-tools.png" alt="ツール別の Token 推定、直近 7 日間の呼び出し数と未使用ツールの無効化" /><br />
      <sub>ツール別の Token 推定、直近 7 日間の呼び出し数と未使用ツールの無効化</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/services-managed.png" alt="Docker Compose マネージド運用とオンデマンドスリープ設定" /><br />
      <sub>Docker Compose マネージド運用とオンデマンドスリープ設定</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./images/en/services-add-managed.png" alt="サービス追加とローカルプロセス／コンテナのマネージド設定" width="50%" /><br />
      <sub>サービス追加とローカルプロセス／コンテナのマネージド設定</sub>
    </td>
  </tr>
</table>

#### プロジェクト

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/projects-list.png" alt="プロジェクト一覧カードとアクティブセッション状態" /><br />
      <sub>プロジェクト一覧カードとアクティブセッション状態</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/projects-detail.png" alt="プロジェクト専用サービスと独立エンドポイント接続" /><br />
      <sub>プロジェクト専用サービスと独立エンドポイント接続</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./images/en/projects-routing.png" alt="プロジェクト別リアルタイムルーティングと分離表示" width="50%" /><br />
      <sub>プロジェクト別リアルタイムルーティングと分離表示</sub>
    </td>
  </tr>
</table>

#### クライアント接続と設定スナップショット

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/clients-access.png" alt="クライアント別トークン、ルートカラーと公開範囲" /><br />
      <sub>クライアント別トークン、ルートカラーと公開範囲</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/clients-setup-diff.png" alt="ワンクリック接続の事前確認と完全な Diff" /><br />
      <sub>ワンクリック接続の事前確認と完全な Diff</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./images/en/clients-snapshots.png" alt="設定スナップショットの差分比較とワンクリック復元" width="50%" /><br />
      <sub>設定スナップショットの差分比較とワンクリック復元</sub>
    </td>
  </tr>
</table>

#### 設定インポート

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/import-supported.png" alt="主要 19 クライアントの自動検出" /><br />
      <sub>主要 19 クライアントの自動検出</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/import-scan-diff.png" alt="読み取り専用スキャンによる重複統合とクライアント間の Diff" /><br />
      <sub>読み取り専用スキャンによる重複統合とクライアント間の Diff</sub>
    </td>
  </tr>
</table>

#### 呼び出しログ

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/logs-list.png" alt="多軸フィルタリングとリアルタイム呼び出しログ" /><br />
      <sub>多軸フィルタリングとリアルタイム呼び出しログ</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/logs-inspector.png" alt="マスク済み詳細インスペクターとインプレース再実行" /><br />
      <sub>マスク済み詳細インスペクターとインプレース再実行</sub>
    </td>
  </tr>
</table>

#### 設定とクイックジャンプ

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/settings-runtime.png" alt="基本動作、自動マスクとプレフィックスキャッシュ保護" /><br />
      <sub>基本動作、自動マスクとプレフィックスキャッシュ保護</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/command-palette-dark.png" alt="Ctrl+K グローバルクイックジャンプパレット" /><br />
      <sub>Ctrl+K グローバルクイックジャンプパレット</sub>
    </td>
  </tr>
</table>

</details>

## 対応クライアント

| クライアント | ワンクリック接続 | 設定スキャン・インポート |
| --- | --- | --- |
| Claude Code | ✓ | ✓ |
| Codex | ✓ | ✓ |
| Cursor | ✓ | ✓ |
| Antigravity | ✓ | ✓ |
| VS Code | ✓ | ✓ |
| Windsurf | ✓ | ✓ |
| Trae / Trae CN | ✓ | ✓ |
| Gemini CLI | ✓ | ✓ |
| OpenCode | ✓ | ✓ |
| ZCode | ✓ | ✓ |
| Qoder | ✓ | ✓ |
| WorkBuddy | ✓ | ✓ |
| CodeBuddy | ✓ | ✓ |
| Kiro CLI | ✓ | ✓ |
| Kimi Code | ✓ | ✓ |
| Pi | ✓ | ✓ |
| DeepSeek Harness | スニペットのみ | プロジェクトのみ |
| Cline | スニペットのみ | — |
| Zed | スニペットのみ | — |

フィールド形式の差異はクライアントごとに自動生成されます（Antigravity と Windsurf では `serverUrl` を使用します）。

## その他の機能

| 機能 | 説明 |
| --- | --- |
| **接続テストとツールテスト実行** | 保存前に接続確認とツール一覧の取得を実行可能。一覧から JSON 引数を渡して単体テスト実行でき、ログや統計には記録されません。 |
| **呼び出しログと監査・調査** | クライアント・サービス・状態別に履歴を絞り込み、所要時間やエラー、自動マスク済みの入出力を確認し、その場で再実行できます。 |
| **リモートヘルスチェックとオフライン再確認** | グローバルおよびアクティブなプロジェクトのリモートサービスを自動監視。**オフライン**時はバックグラウンドで定期再試行し、手動の一括再確認も可能です。 |
| **オンデマンドルーティングルール** | 「クライアント接続」画面にすぐ使えるルールスニペットを用意。`AGENTS.md` や `CLAUDE.md` に貼り付けることで `zevan__use_project` と `zevan__call_tool` を安定して呼び出せます。 |
| **設定移行とアプリ内アップデート** | 認証情報をマスクした設定バンドルをエクスポートし、インポート前に差分を確認可能。デスクトップ版は新バージョンを自動検出し、署名検証後にそのまま更新できます。 |
| **ツール Token 推定とカスタマイズ** | サービス・ツールごとのコンテキスト Token 消費量を推定。アップストリーム定義を変えずに既定またはクライアント単位でエイリアスと説明を**カスタマイズ**できます。 |
| **プレフィックスキャッシュ保護** | 有効時は会話途中のツール一覧更新を抑止してモデルのプレフィックスキャッシュ失効を防ぎ、必要なタイミングで手動同期できます。 |
| **多言語インターフェース** | 英語、簡体字中国語、繁体字中国語、日本語、韓国語、ドイツ語、フランス語、スペイン語の 8 言語と「システムに従う」に対応。コンソール、システムトレイ、ネイティブダイアログをカバーし、設定画面や `Ctrl+K` から即座に切り替えられます。 |

## インストール

[GitHub Releases](https://github.com/lumeyore/zevan/releases) からお使いのプラットフォーム向けパッケージをダウンロードして実行してください。Windows は x64 / ARM64 の NSIS インストーラーと単一ファイルポータブル版、macOS は Apple Silicon / Intel 向け `.dmg`、Linux は x64 / ARM64 の `.deb`、`.rpm`、単一ファイル `.AppImage` を配布しています。ゲートウェイは既定で `http://127.0.0.1:18765/gateway` で待ち受けます。初回起動後は「設定インポート」で既存設定を取り込むか「MCP サービス」から手動追加し、「クライアント接続」でトークンを発行して「ワンクリック接続」をクリックします。

手動で書き込む場合は、「クライアント接続 → 設定スニペットを表示」から対象クライアント向け設定をコピーできます。以下は標準の JSON 例です（Antigravity と Windsurf は `url` を `serverUrl` に置き換えてください）。

```json
{
  "mcpServers": {
    "zevan": {
      "type": "http",
      "url": "http://127.0.0.1:18765/gateway",
      "headers": {
        "Authorization": "Bearer <エントリートークン>"
      }
    }
  }
}
```

### ソースからビルド

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop
```

ビルド要件、CLI モード、テストゲート、コントリビューション手順は [CONTRIBUTING.md](./CONTRIBUTING.md) を参照してください。

## セキュリティ

| リスク | Zevan の対策 |
| --- | --- |
| **トークンの権限昇格** | エントリートークンは `/gateway` のみアクセス可能です。管理 API `/api/v1/*` は独立した管理トークンのみを受け付け、リクエストヘッダー経由でのみ渡せます。 |
| **外部およびクロスオリジン要求** | ゲートウェイはローカルループバック `127.0.0.1` のみで待ち受け、すべてのリクエストに `Host` と `Origin` の検証を適用します。 |
| **プロジェクト間のツール混入** | 既定の `/gateway` はワークスペース単位でプロジェクトツールをオンデマンド読み込みし、`/gateway?project=<id>` は対象プロジェクト専用サービスのみを公開して未登録プロジェクトを拒否します。 |
| **ログやエクスポートからの認証情報漏えい** | 呼び出しペイロード、実行ログ、既定エクスポートの設定バンドルは認証情報を自動マスクします。メモやルートカラーなどの表示用フィールドは MCP プロトコル応答に含まれません。 |

ローカル設定、データベース `zevan.db`、スナップショット、ログは既定で `~/.zevan/` に保存され、`ZEVAN_HOME` 環境変数で変更できます。アンインストール前に「設定スナップショット」からクライアント設定を復元し、同ディレクトリを削除すれば完全に削除できます。

## 互換性

| プラットフォーム | 対応アーキテクチャ | 配布形式 | 備考 |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | NSIS インストーラー（`-setup.exe`）、単一ファイルポータブル版（`-portable.exe`） | デスクトップ版はシステムの WebView2 ランタイムが必要 |
| macOS | Apple Silicon / Intel | `.dmg` | ネイティブ WebKit、署名付きアプリ内アップデート対応 |
| Linux | x64 / ARM64 | `.deb`、`.rpm`、単一ファイル `.AppImage` | デスクトップ版はシステムの WebKitGTK とトレイ用ライブラリが必要 |

- 外部向けには純粋な HTTP MCP エントリーポイントを提供し、MCP `2025-03-26` と `2026-07-28` に対応しています。アップストリームは `stdio`、Streamable HTTP、レガシー HTTP+SSE をサポートします。
- **インターフェース安定性区分**: `/gateway` エンドポイントとクエリパラメーター、組み込みメタツール（`zevan__use_project`・`zevan__call_tool`）の名称と仕様、`config.json`・`global.json` の設定項目、`zevan` CLI 引数は安定インターフェースとしてバージョン移行と `CHANGELOG.md` への記載を伴います。`/api/v1` 管理 API は内蔵コンソール向けの内部インターフェースであり、バージョン間で変更される場合があります。

## ライセンス

バグ報告や機能要望は [GitHub Issues](https://github.com/lumeyore/zevan/issues) へ、セキュリティ脆弱性は [SECURITY.md](../SECURITY.md) に従い非公開で報告してください。

[MIT](../LICENSE) ライセンスで公開されています。サードパーティ製オープンソースコンポーネントのライセンス表記は [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) を参照してください。
