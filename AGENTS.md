# AGENTS.md — SchaltFlow Logic 開発ガイドライン

このファイルは、SchaltFlow Logic（旧 LogicFlow）リポジトリで作業する AI エージェントおよび開発者向けの共通ルールを定義します。

---

## 1. ナレッジ参照（Open Knowledge Format）

- 本リポジトリのドキュメントは `docs/` ディレクトリを **Open Knowledge Format (OKF)** の Knowledge Bundle として構造化しています。
- 仕様や設計を確認する際は、まず [`docs/index.md`](./docs/index.md) を読み込み、必要なコンセプトドキュメント（[`docs/scope.md`](./docs/scope.md), [`docs/architecture.md`](./docs/architecture.md), [`docs/features.md`](./docs/features.md), [`docs/versioning.md`](./docs/versioning.md) 等）へ辿ってください。
- 機能追加や提案を行う際は、[`docs/scope.md`](./docs/scope.md) に定義された **非ゴール（やらないこと）** を尊重し、過剰な複雑化を避けてください。
- `docs/` 配下に新しいドキュメントを追加する場合は、OKF に従い YAML フロントマター（最低限 `type`、推奨として `title`, `description`, `tags`, `generated`）を付与し、`docs/index.md` へ登録してください。

---

## 2. 人間専用ファイルの保護（厳守）

以下の 2 ファイルは **人間（プロジェクトオーナー）が直接記述・管理する専用ファイル** です：

- `docs/main.md`（初期要件定義書）
- `docs/memo.md`（人間の改善メモ・タスクメモ）

**ルール:**

- AI エージェントは上記 2 ファイルを **読み取ることは自由** ですが、**ユーザーから明示的な編集指示がない限り、内容の変更・追記・削除・自動フォーマットを一切行ってはいけません**。
- これらのファイルは `vite.config.ts` の `fmt.ignorePatterns` にも登録されています。除外設定を削除しないでください。

---

## 3. バージョン管理 & VCS 運用

詳細なルールは [`docs/versioning.md`](./docs/versioning.md) を参照してください。

- 本プロジェクトでは独自バージョニング形式 **`vx.y-rz.w`** を採用しています。
  - `x`: 破壊的変更 (`1` 以上で適用、`0` は初期開発フェーズ)
  - `y`: 機能追加 (Feature)
  - `z`: 内部ロジック刷新・バグ修正・最適化・テスト拡充
  - `w`: 非ロジック更新（ドキュメント・設定・フォーマット・開発管理のみ）
  - 上位の桁が上がったら下位の桁は `0` にリセットします。
- `package.json` の `version` は SemVer 互換の **`x.y.0-rz.w`** 形式で同期します。
- バージョン番号とルート [`CHANGELOG.md`](./CHANGELOG.md) の更新は、**1 つのタスク／修正・機能追加のまとまりが完了したタイミング** で行います。
- コミットメッセージ／`jj describe` は `:絵文字: プレフィックス: 要約` 形式（`wip`, `feat`, `fix`, `docs`, `refactor`, `chore`, `test`, `style`, `release`）に従います（一覧は [`docs/versioning.md`](./docs/versioning.md) を参照）。
- VCS は Git と **Jujutsu (`jj`)** の共存（colocated）リポジトリとして運用しています。ブランチ／ブックマークは `develop` を通常の開発ライン、`main` をリリースラインとします。`jj` では bookmark が自動追従しないため、節目・push 時に明示的に更新します。

---

## 4. 開発・検証コマンド

本プロジェクトはツールチェーンとして **Vite+ (`vp`)** を使用しています。コード変更後は以下で検証してください：

```bash
npm test        # vp test run（ユニット・結合テスト）
npm run check   # vp check（型チェック付きリント・フォーマット確認）
npm run build   # vp build（プロダクションビルド確認）
```

---

## 5. 設計上の重要原則

- `src/core/` は **DOM 非依存の純粋な TypeScript** に保ちます（将来の Rust + WASM 置換を想定）。ブラウザ API や React への依存を持ち込まないでください。
- テストコードを伴う機能追加・仕様変更・バグ修正は **TDD（① 先にテストを作成し失敗を確認 [Red] → ② 実装して合格を確認 [Green] → ③ リファクタリング＆再検証）** の順で進めてください。
- 仕様変更やコンポーネント・UI 挙動の変更を行った場合は、実装とあわせて `docs/features.md` / `docs/architecture.md` / `CHANGELOG.md` を最新状態に保ってください。

---

## 6. SchaltFlow-Suite ワークスペース連携（マルチリポジトリ運用）

本リポジトリ（`SchaltFlow-Logic/`）は、親ディレクトリ `SchaltFlow-Suite/` 配下に配置した **`SchaltFlow-Suite.code-workspace`** によるマルチフォルダワークスペースの構成プロジェクトです。親ディレクトリ自体は Git / Jujutsu の管理対象外であり、SchaltFlow エコシステムの独立リポジトリを並べて相互参照するために使用します。

### ワークスペース構成

- `../SchaltFlow/` — 統合ハブ（Void Framework 製ダッシュボード＆共通認証・同期 API、`https://schaltflow.arrow-xt.com/`）
- `SchaltFlow-Logic/`（本リポジトリ） — デジタル論理回路リアルタイムシミュレータ本体（独立 Git + `jj` リポジトリ、`https://schaltflow.arrow-xt.com/logic/`）
  - 詳しい仕様は [`docs/index.md`](./docs/index.md)、エコシステム全体構想は [`docs/roadmap.md`](./docs/roadmap.md) を参照してください。
- `../SchaltFlow-Analog/` — 出版品質の電気・電子回路図エディタ＆将来アナログ／混在シミュレータ（独立 Git + `jj` リポジトリ、`https://schaltflow.arrow-xt.com/analog/`）
  - 詳しいルール・仕様は `../SchaltFlow-Analog/AGENTS.md` および `../SchaltFlow-Analog/docs/index.md` を参照してください。

### 相互参照・連携時のポイント

- **操作感（UX）の同期**: `SchaltFlow-Logic/` 側で操作性（キャンバス操作、パレット、インスペクタ、ショートカット、サイドバー挙動など）が進歩した際に、`../SchaltFlow-Analog/` 側へ反映する用途で両リポジトリを並べて開発・参照します。
- **意図的な仕様差を維持すること**:
  - `SchaltFlow-Logic/` はデジタル 4 値シミュレーション重視で、配線の曲がり角を角丸描画します。
  - `../SchaltFlow-Analog/` は論文・講義資料向けの美しい回路図作図を重視するため、**配線の曲がり角は角ばった 90° のまま**維持します。
- **同一オリジン配下の状態分離**: `schaltflow.arrow-xt.com/logic/` として配信するため、`localStorage` キーは `schaltflow-logic:*` 名前空間、Service Worker・PWA マニフェストのスコープは `/logic/` 配下に厳密に閉じます（`/api/*` や他アプリへ干渉させないこと）。
- **VCS 操作の注意**: 親ディレクトリ `SchaltFlow-Suite/` 直下には `.git` / `.jj` を作らず、必ず各サブディレクトリ（`SchaltFlow/`・`SchaltFlow-Logic/`・`SchaltFlow-Analog/`）をルートとして `jj` / `git` コマンドを実行してください。
- **人間専用ファイルの保護**: 各リポジトリの `docs/main.md`（および `docs/memo.md`）はプロジェクトオーナー専用のため、明示的な指示なしに編集・追記・削除・自動フォーマットを行わないでください。
