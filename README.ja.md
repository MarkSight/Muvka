<div align="center">

# Muvka（幕咔）

**長編小説をショートドラマ・コミック動画に変える、ローカルファーストの AI 制作ワークベンチ。**

小説の取り込み → イベント抽出 → シリーズ設計 → エピソード脚本 → 演出・アセット・絵コンテ → 動画トラック生成 → 納品。

[![License: source-available](https://img.shields.io/badge/license-source--available-blue)](LICENSING.md)
[![Node](https://img.shields.io/badge/node-%E2%89%A5%2022.12-339933)](package.json)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS-lightgrey)](#クイックスタート)
[![Languages](https://img.shields.io/badge/UI-English%20%7C%20%E4%B8%AD%E6%96%87%20%7C%20%E6%97%A5%E6%9C%AC%E8%AA%9E-orange)](#多言語対応)

[English](README.md) · [简体中文](README.zh-CN.md) · **日本語**

</div>

---

## Muvka を作った理由

生成 AI で連続ショートドラマを作ろうとすると、チャット画面、プロンプト文書、スプレッドシート、レンダリング結果だらけのフォルダを行き来することになります。
第 3 話で決めた設定は第 30 話で忘れられ、キャラクターの顔はカットごとにぶれ、どの候補が承認されたのか誰も覚えていません。

Muvka はプロジェクトを「プロンプトの山」ではなく**育っていく制作パッケージ**として扱います。各工程は構造化された永続状態——物語で何が起きたか、誰がどこに登場するか、
どのアセットが正本か、どのバリエーションが承認済みか、どの動画トラックが準備完了か——を残し、エージェントは必要なときにいつでもそれを読み戻せます。

## 主な特徴

- **物語からシリーズまでのパイプライン**：原文を取り込み、章ごとのイベントを抽出し、ストーリー骨格と脚色方針を作り、エピソードに分割。脚本は原作の叙述と結び付いたままです。
- **制作計画を一か所に集約**：演出プラン、撮影計画、絵コンテ表、アセット一覧、動画トラックが一つのプロジェクトに収まります。
- **連続性を最優先**：キャラクター、ロケーション、小道具、衣装、表情、負傷、昼夜の状態、スタイルルールをアセットとバリエーションとして追跡し、以降のすべての生成に引き継ぎます。
- **メインエージェントとファイル型スキル**：長寿命のエージェントセッションが、脚本執筆・脚色・演出・絵コンテ・一貫性・動画プロンプト・ボイス紐付け・スタイル制御といったスキルに作業を振り分けます。
  スキルは明示的なツール権限と完了契約を持つ普通の `SKILL.md` ファイルで、読みやすく、複製・拡張も容易です。
- **キャッシュ優先、状態はチャットの外**：システムプロンプトはセッション作成時に固定。プロジェクト状態は SQLite に置き、ツール経由で必要なときだけ読むため、長いセッションでもコストが安定します。
- **上書きではなく候補**：生成は候補を出し、あなたが承認します。削除や一括操作は確認を挟み、エージェントが創作上の決定を代行することはありません。
- **本格的なタスクセンター**：長時間の生成ジョブをキュー管理・重複排除・必要な直列化・再試行・キャンセルし、再起動後も復旧して、所属オブジェクトに紐付けます。
- **モデルは持ち込み自由**：OpenAI 互換エンドポイント、Anthropic Claude、DeepSeek、Kimi、MiniMax、OpenRouter、LM Studio、ComfyUI ワークフロー、汎用の画像・動画・音声 API を宣言的な provider 定義で接続。
  能力はモデルごとに確認し、根拠なく「対応」と表示しません。
- **既定はローカル**：プロジェクト、メディア、エージェントの記憶はお使いのマシンの `~/.muvka` に保存。外向き通信は既定で遮断され、provider のキーはリポジトリ・ログ・クライアント応答に書き込まれません。
- **3 つの UI 言語**：English、简体中文、日本語。共通の用語集で管理しています。
- **ダーク／ライトテーマ**を単一のデザイントークンで実現しています。

## 制作フロー

```text
 小説 / 原文
     │
     ▼
 章 ──► イベント ──► ストーリー骨格 ──► 脚色方針
                                          │
                                          ▼
                       エピソード脚本 ◄── シリーズ計画
                            │
                            ▼
          演出プラン ──► アセット（キャラクター・シーン・小道具・バリエーション）
                            │
                            ▼
                  絵コンテ ──► 動画トラック ──► 音声 ──► 納品 / エクスポート
```

どの箱もチャット履歴ではなく、構造化されたプロジェクト状態です。

## クイックスタート

**必要環境**：Node.js ≥ 22.12、pnpm 10.34.5（[`package.json`](package.json) の `engines` / `packageManager` を参照）。
主な開発環境は Windows ですが、macOS はランチャー（`muvka.command`）経由で対応し、その他のプラットフォームは未検証です。

```bash
git clone https://github.com/MarkSight/Muvka.git
cd Muvka
corepack prepare pnpm@10.34.5 --activate   # パッケージマネージャーを明示的に一度だけ取得
node scripts/muvka.mjs install             # ロックファイルからインストールし、ネイティブモジュールを準備
node scripts/muvka.mjs start-web           # http://127.0.0.1:4520 で起動
```

ホットリロード付きの開発：

```bash
pnpm --filter @muvka/web dev
```

デスクトップウィンドウ（固定バージョンの Electron）は `node scripts/muvka.mjs start-desktop`、自己完結型の Windows 試用フォルダーは `pnpm package:portable` で作成できます。
ランチャーの全コマンドは [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) を参照してください。

### モデルを接続する

アプリ内の **設定 → モデル接続** で接続を追加し（例：OpenAI 互換の Base URL と API キー、または ComfyUI サーバーのアドレス）、接続テストを実行したうえで、
テキスト・画像・動画・音声ごとにモデルを選びます。キーはデータディレクトリ内のシークレットファイルに保存されます。

### 設定

既定値を変更する場合は [`.env.example`](.env.example) を参照してください。主な変数：

| 変数 | 既定値 | 用途 |
| --- | --- | --- |
| `MUVKA_DATA_DIR` | `~/.muvka` | プロジェクト、メディア、SQLite データベースの保存先 |
| `MUVKA_PORT` | `4520` | Web アプリの HTTP ポート |
| `MUVKA_ALLOWED_HOSTS` | – | 追加で許可するホスト名（開発時のみ） |
| `MUVKA_TRUST_PROXY` | – | リバースプロキシ配下で `X-Forwarded-*` を信頼 |

## リポジトリ構成

```text
apps/
  web/            Next.js アプリ：ワークスペース UI、API ルート、ランタイムホスト、i18n
packages/
  shared/         モジュール横断の Zod ドメインスキーマと型
  db/             Drizzle ORM + better-sqlite3、マイグレーション、プロジェクト分離
  agent/          キャッシュ優先のエージェントランタイムとワークフロールーター
  skills/         ファイル型の創作スキル、演出スタイル、ジャンルポリシー
  providers/      テキスト／画像／動画／音声の provider アダプターと能力プロファイル
  tasks/          統合非同期タスクセンター：スケジューリング・キャンセル・再試行・復旧
scripts/          ランチャー、パッケージング、リポジトリポリシーのツール
docs/             アーキテクチャ、エンジニアリング規則、プロダクト規則、設計記録
```

設計は [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)、コードの案内は [docs/dev-rules/repo-map.md](docs/dev-rules/repo-map.md) をご覧ください。

## 多言語対応

UI は英語（既定）、簡体字中国語、日本語で提供しています。製品用語は共通の用語集（`apps/web/src/lib/i18n/glossary.json`）で管理しており、翻訳の改善を歓迎します。

## ドキュメント

- [アーキテクチャ](docs/ARCHITECTURE.md)
- [開発とリリースのワークフロー](docs/DEVELOPMENT.md)
- [プロジェクトシステムのメモ](docs/PROJECT_SYSTEM.md)
- [コントリビューションガイド](CONTRIBUTING.md) · [ガバナンス（中英）](GOVERNANCE.md) · [セキュリティポリシー](SECURITY.md) · [行動規範](CODE_OF_CONDUCT.md)

## ステータス

Muvka は活発に開発中です。現在はローカルの制作ワークフロー（物語の脚色、アセットの連続性、絵コンテ計画、タスクオーケストレーション、インストーラー）に注力しています。
リリース間で互換性のない変更が入ることがあります。詳細は [変更履歴](CHANGELOG.md) を参照してください。

## ライセンス

Muvka は**ソース公開（source-available）**のソフトウェアで、OSI 承認のオープンソースではありません。
[Muvka Source-Available License](LICENSE)（[PolyForm Small Business License 1.0.0](https://polyformproject.org/licenses/small-business/1.0.0) に追加条項を加えたもの）で提供されます。

- **無料**：個人、学生、教育者、非営利団体、および従業員・外注の合計が 8 人以下かつ年間売上が 10 万米ドル以下の企業・スタジオ。
- **商用ライセンスが必要**：それ以上の規模のスタジオ・企業。
- **成果物はあなたのもの**：Muvka で作った脚本、絵コンテ、画像、動画の権利はあなたに帰属します。

詳細は [FAQ](LICENSING.md) をご覧ください。サードパーティのコンポーネントはそれぞれのライセンスに従います（[NOTICE](NOTICE)）。
「Muvka」「幕咔」はプロジェクトオーナーの標章です（[TRADEMARKS.md](TRADEMARKS.md)）。コントリビューションは [CLA](CLA.md) に同意のうえお願いします。
