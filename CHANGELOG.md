# Changelog

本プロジェクトのバージョン管理ルール（`vx.y-rz.w`）および Jujutsu (`jj`) 運用方針の詳細は [`docs/versioning.md`](./docs/versioning.md) を参照してください。

> 概要: **`v` = version (`x.y`: 破壊的変更 / 機能追加)**、**`r` = revision (`z.w`: ロジック刷新・修正 / 非ロジック更新)**。上位桁が上がると下位桁は `0` にリセットし、`package.json` には SemVer 互換の `x.y.0-rz.w` を同期します。

---

## 2026-12-21 — v0.33-r1.0 同一ネット・シュタイナー木配線刷新（閉ループ・平行二重線解消＆CLK/RST直線化）

### 実施内容

- **マルチソース・シュタイナー木ルーティング導入** (`src/core/routing.ts`, `src/core/hdl.ts`, `tests/routing_steiner_tree.test.ts`):
  - `createBatchWireRouter` にネットごとの根付きシュタイナー木（`NetTree`）と木接合（`spliceAndRecordOnNetTree`）を導入し、同一ネットの分枝・再合流による矩形閉ループ（$\beta_1$）を数学的にゼロ化しました。
  - 同一ネットの 1 グリッド隣を走る平行シャドウ配線に強いペナルティ（`SAME_NET_PARALLEL_ADJ_PENALTY`）を課し、通常マルチシンクネットを最遠シンク先行（スパイン優先）で配線することで平行二重線を抑止しました。
  - 直線優先度を引き上げ（`BEND_PENALTY = 4.0`, `FOREIGN_CROSSING_PENALTY = 1.0`）、さらに `clk`/`rst` 等のグローバルネットは最寄りの障害物ゼロ水平コリドーを優先探索して全シンクを 1 本の共有水平バスレールへ統一しました。
  - HDL バッチ配線の `netKey` をドライバピン基準（`${fromRef.gateId}:${fromRef.pinId}`）へ統一しました。

## 2026-12-21 — v0.33-r0.0 空白なしビット幅宣言・ネスト case・構造体一括代入修正＆HDLプロジェクトツリー標準化

### 実施内容

- **SystemVerilog 合成修正** (`src/core/hdl.ts`, `src/core/hdlPreprocess.ts`, `tests/hdl_acc_and_multifile.test.ts`):
  - `logic[11:0]`・`logic signed[7:0]`・`wire[3:0]` のように型名直後に空白がないビット幅宣言をポート・本体宣言・関数・`interface` 全般で認識するようにしました。
  - `always_comb` / `always_ff` 内のネストした `case ... endcase` に対する深さ追跡マッチャ（`findMatchingEndcase`）を導入し、内側 `endcase` で外側 `case` が打ち切られる不具合を修正しました。
  - 手続きブロック内の構造体丸ごと代入（`ctrl = '0;` / `'1;` / `'{...}` / 構造体コピー）を全フィールド代入へ展開し、本体宣言の `typedef enum` 変数のビット幅も事前登録するようにしました。
- **マルチファイル診断＆非合成ハイライト改善** (`src/core/hdlDiagnostics.ts`):
  - `validateHdlSource` がプロジェクト内の他ファイル（`.svh` / `package` 等）の `typedef`・列挙子・`interface`・定数を参照できるようにし、誤警告を解消しました。
  - `import pkg::*;` 等の SystemVerilog パッケージインポート行を非合成（灰色）ハイライト対象から除外し、DPI インポートのみ非合成扱いとしました。
- **HDL ドック＆ツリー UI 改善** (`src/components/HdlDockPanel.tsx`, `src/components/ComponentPalette.tsx`, `src/styles.css`):
  - HDL プロジェクトを持つモジュールは最初から「プロジェクト表示＋モジュール階層ツリー表示」を標準とし、下部ドック初期高さを画面高の約 40% に引き上げました。
  - プロジェクトのファイルタブ上でダブルクリックまたは鉛筆ボタンからファイル名変更できるようにしました。
  - ツリー下部に `パッケージ / ヘッダ`（`PKG` / `IF` / `HDR` / `MEM`）別枠を追加し、非モジュールファイルとモジュールファイル間をツリーから双方向に即座に切り替えられるようにしました。

## 2026-12-21 — v0.32-r0.0 Digital パーサー由来 SystemVerilog 合成機能 8 項目の一括移植

### 実施内容

- **プリプロセッサ＆前段エラボレーション基盤の新設** (`src/core/hdlPreprocess.ts`, `src/core/hdl.ts`, `src/core/hdlDiagnostics.ts`, `tests/hdl_digital_port_features.test.ts`):
  - **プリプロセッサ展開**: 値マクロ・引数付き関数マクロ（`` `define NAME(a, b) ``）・`\` 継続行・ネストした `` `ifdef `` / `` `ifndef `` / `` `elsif `` / `` `else `` / `` `endif ``・`` `undef ``・複数ファイル間 `` `include `` に対応しました。
  - **構造的 `generate ... endgenerate` / `genvar`**: `generate for`（サブモジュール配列展開・インスタンス名自動一意化）・`generate if / else if / else`・`generate case` をモジュールパラメータでエラボレーション展開できるようにしました。
  - **純粋な組合せ `function ... endfunction` のインライン展開**: モジュール内・`package` 内の純粋関数（ローカル変数・`if/else`・`case`・`for`・`return`・関数名代入・非 ANSI 引数）を式展開してゲート合成および `localparam` 評価へ統合し、診断でも非合成関数のみハイライトするようにしました。
  - **`interface ... endinterface` & `modport` 合成**: パラメータ付き `interface` のインスタンス化・`modport` に基づく入出力ポート群の自動生成・モジュール間バンドル接続に対応しました。
  - **`inside` 集合包含演算子**: 値リスト・範囲 `[lo:hi]`・ワイルドカード（`4'b11??` 等）・`typedef enum` 併用を比較器＋OR ゲートへ合成できるようにしました。
  - **暗黙ポート接続 `.*`**: 明示接続と併用しつつ、残りの同名ポート・ポートグループを親モジュールのローカル信号へ自動結線できるようにしました。
  - **`$bits(...)` の静的定数評価**: `typedef struct` / `enum`・宣言済みポート／信号・ビットスライスの幅をポート幅・`localparam`・式内で評価し、定数パラメータのビットスライス畳み込みにも対応しました。
  - **`$readmemh` / `$readmemb` による ROM 初期化**: `.hex` / `.mem` / `.mif` ファイルを受け入れ、`initial` ブロック内の `$readmemh` / `$readmemb`（コメント・`_`・`@addr`・開始/終了アドレス指定対応）からネイティブ `ROM` ゲートを初期化できるようにしました。

## 2026-12-20 — v0.31-r0.1 SEO / AI 検索向け構造化データ・canonical・noscript 概要を追加

### 実施内容

- **SEO / AI 検索向けメタデータ追加** (`index.html`):
  - `<link rel="canonical">`、`robots` / `keywords`、`SoftwareApplication` JSON-LD 構造化データ、および JS 非実行クローラー向け `<noscript>` 概要を追加しました。

## 2026-12-20 — v0.31-r0.0 新規プロジェクト作成動線（4択保存確認モーダル）導入

### 実施内容

- **新規プロジェクト作成＋4択保存確認モーダル** (`src/core/projectLifecycle.ts`, `src/components/NewProjectModal.tsx`, `src/components/TopBar.tsx`, `src/App.tsx`, `src/store/useCloudSync.ts`, `tests/project_lifecycle.test.ts`):
  - ヘッダ右側に「新規プロジェクトを作成」ボタンを追加しました。
  - 未保存のローカル作業またはクラウド未同期変更がある場合は「アカウント同期して新規作成 / ローカル保存 (`.sflogic.json`) して新規作成 / 破棄して新規作成 / キャンセル」の 4 択確認モーダルを提示し、クラウド同期済みかつ未編集時は確認を省いて即座に空の新規プロジェクトを作成します。

## 2026-12-18 — v0.30-r0.0 SystemVerilog 合成拡張（inout 双方向・配列ポート・enum/struct・動的パートセレクト・32bit RAM/ROM・package/.svh）＆ HDL エディタ改善

### 実施内容

- **TopBar 実行モード文字表示** (`src/components/TopBar.tsx`, `src/styles.css`):
  - 実行モード切替ボタン（`リアルタイム` / `編集/実行`）および分離モードの `実行` / `実行中` ボタンをアイコン＋短いテキスト表示へ改善し、狭い画面では自動的にアイコンのみへ折りたたむようにしました。
- **HDL ソース全文保持＆非合成行ハイライト** (`src/core/hdlDiagnostics.ts`, `src/core/hdl.ts`, `src/components/HdlDockPanel.tsx`, `src/styles.css`, `tests/hdl_editor_diagnostics.test.ts`):
  - 単一モジュール取込・再合成時に `module ... endmodule` 外の記述（`` `timescale ``・`typedef`・コメント等）や非合成記述を削除せず全文保持するようにしました。
  - `findSynthesisIgnoredLines` により非合成行（`initial`/`final`/`task`/`function`/`assert`/`$display` 等、ROM/RAM 初期化除く）を検出し、エディタ・ビューア上でグレーハイライト＋ガター表示＋診断バーからのジャンプに対応しました。
- **双方向 `inout` ポート＆外部ドライバ分離解決** (`src/core/{types,catalog,simulator,hdl,debug}.ts`, `src/canvas/renderer.ts`, `src/components/{InspectorPanel,CircuitCanvas,LiveSubcircuitPopup,WatchWaveformPanel}.tsx`, `src/store/useProjectStore.ts`, `src/App.tsx`):
  - 新ゲート **`MODULE_INOUT`**（両矢印タグ・単独時 `Z/0/1` 切替）を追加し、サブサーキット境界で自ピン出力を除外して外部ドライバを解決する Split-Driver 方式によりエコーバックなしの双方向通信・共有バス・`X (conflict)` 検出および Verilog `inout` 入出力を実現しました。
- **パック／アンパック配列ポート・`enum` / `struct`・インデックス付きパートセレクト** (`src/core/hdl.ts`, `src/core/hdlDiagnostics.ts`, `tests/hdl_sv_extensions.test.ts`):
  - パック配列（`[3:0][3:0] a`）・アンパック配列（`a [0:3]` / `a [4]`）ポートを連番ポート `a[0]`..`a[3]` へ展開（`for` 展開・動的 `a[sel]` MUX・フラット結合・サブモジュール引き回し対応）。
  - `typedef enum`（ビット幅・列挙子定数解決）および `typedef struct [packed]`（フィールド単位ポート展開 `pkt.field`・リテラル `'{...}`・丸ごとバス操作時の `IFACE_BUNDLE` 自動パック／アンパック）に対応しました。
  - `acc_reg[SHIFT +: OUT_W]` / `[base -: width]` の静的（三項演算子・比較・シフト含む `localparam` 評価対応）および実行時動的ベース（`SHIFTER`＋`SPLITTER` 合成）・左辺パートセレクトに対応しました。
- **32bit RAM/ROM 推論・`'{default: '0}` 初期化・`package` 専用 `.sv`/`.svh` 対応** (`src/core/{hdl,hdlDiagnostics,simulator,catalog}.ts`, `src/components/{Modals,InspectorPanel}.tsx`):
  - `RAM`/`ROM` の最大データ幅を 16bit → **32bit** へ拡張し、`logic signed [IN_W-1:0] buf_mem [0:BUF_DEPTH-1] = '{default: '0};` の RAM 推論、および `package` 専用 `.sv` / `.svh`（`` `include ``・`` `define ``・`module ... import pkg::*;`・`localparam` 定数配列からの ROM 推論）に対応しました（実設計 `fir_coeff_pkg.sv` + `fir_tdm.sv` の 64×25 RAM・64×18 ROM 合成＆シミュレーション検証済み）。

## 2026-12-15 — v0.29-r0.0 HDL 論理合成器による専用 ROM / RAM 素子ブロック自動推論対応

### 実施内容

- **専用 `ROM` 素子の自動推論 (`case` 定数 LUT & 初期値付き読出専用配列)** (`src/core/hdl.ts`, `tests/hdl_memory_inference.test.ts`, `docs/features.md`):
  - `always_comb` / `always @(*)` 内の定数ルックアップテーブル `case (addr)`（アドレス 2〜8bit・データ 2〜16bit、全分岐＋`default` 定数）から、HEX 編集可能な専用 `ROM` 素子を自動推論するようにしました（1bit デコーダや信号選択 MUX、未定義 `X` フォールバックは従来通り維持）。
  - `initial` ブロック（`for` ループ展開対応）や SystemVerilog 配列リテラル `'{...}` で初期化した読出専用 1 次元配列（`rom[addr]`）からの `ROM` 推論と、`oe` トライステート直結にも対応しました。
- **専用 `RAM` 素子の自動推論（非同期読出・同期読出 BRAM・`initial` 初期値・`oe` 直結）** (`src/core/hdl.ts`, `tests/hdl_memory_inference.test.ts`):
  - 変数インデックスで読み書きする 1 次元アンパック配列（`reg [D-1:0] mem [0:N-1]` / `logic [D-1:0] mem [N]`、最大 256×16bit）を専用 `RAM` 素子へ自動推論するようにしました。
  - `always_ff` 内の同期書込＋同期読出（`RAM`＋出力 `REGISTER`）、`assign dout = oe ? mem[addr] : N'bz` の `oe` 直結、書込／読出アドレス分離時の警告付き単一ポート切替、および Verilog エクスポート ↔ インポートの 1:1 ラウンドトリップに対応しました。
  - 定数添字／`for` ループ展開のシフトレジスタ配列は従来通り `REGISTER` 群として合成されるよう保護しています。
- **16 進定数パーサのバグ修正** (`src/core/hdl.ts`):
  - `parseConstInt` で `0x` プレフィックス内の `x` を不定値 `X` と誤判定していた不具合を修正し、16 進リテラル（`8'hAA` 等）を正しく整数評価できるようにしました。

## 2026-12-11 — v0.28-r1.0 クラウド同期動線の改善（自動モーダル廃止・未連携バッジ）およびタッチ端末向け Portal ポップオーバー対応

### 実施内容

- **非侵入型クラウド保存動線へ刷新** (`src/core/cloudSync.ts`, `src/store/useCloudSync.ts`, `src/components/CloudSyncUi.tsx`, `src/App.tsx`, `tests/cloud_sync.test.ts`):
  - サインイン後にエディタを開いた際の割り込み自動モーダル（`CloudImportPromptModal`）を廃止し、未連携ローカル編集中はクラウドアイコンの青いドットバッジ（`shouldShowUnlinkedCloudBadge`）とメニュー先頭の「このプロジェクトをクラウドへ保存」ボタンから任意タイミングで保存・切替できるようにしました。
- **スマホ・タブレット向けクラウドメニュー操作対応** (`src/components/CloudSyncUi.tsx`, `src/styles.css`):
  - `.cloud-popover` を `createPortal(..., document.body)` 描画に変更してタッチ UI ツールバー（`overflow-x: auto`）によるクリッピングを解消し、`pointerdown` 外側タップ閉じ・バックドロップ付きシート表示・44px タップ領域に対応しました。
  - `.cloud-modal .modal-footer` のボタン配置を `SchaltFlow-Analog` と統一しました。

## 2026-12-10 — v0.28-r0.0 SchaltFlow Hub クラウド同期統合（自動保存・楽観的ロック 3 択競合解決・初回インポート提案・アカウントメニュー）

### 実施内容

- **DOM 非依存クラウド同期クライアント＆状態機械を TDD 実装** (`src/core/cloudSync.ts`, `tests/cloud_sync.test.ts`):
  - `/api/me` セッション確認（未ログイン・オフライン・スタンドアロン開発時でも Local-First で透過動作）、`?project=<id>` URL 解析・書き換え、2.5 秒デバウンス自動保存、オフライン `dirty` 保持＆オンライン復帰リトライ、タブ復帰時 (`visibilitychange`) リビジョン確認、409 競合 3 択解決（クラウド最新版を読込 / この端末で上書き / 別名で新規保存）を実装しました。
- **React 同期フック・TopBar アイコン化＆即時ツールチップ・モーダル統合** (`src/store/useCloudSync.ts`, `src/store/useProjectStore.ts`, `src/components/CloudSyncUi.tsx`, `src/components/TopBar.tsx`, `src/App.tsx`, `src/styles.css`, `public/sw.js`):
  - ヘッダー左に SchaltFlow ダッシュボード (`/`) への戻りボタン、右側に同期ステータス・アカウントメニューを追加しつつ、上部ツールバーを既存順のままアイコンのみ＋ホバー即時ツールチップ (`data-tooltip`) 化して PC 画面での 1 段表示を実現しました。
  - 競合解決モーダルおよび初回サインイン時のローカルプロジェクトクラウド保存提案モーダルを追加しました。

## 2026-12-10 — v0.27-r0.1 OGP プレビュー画像 (`og-image.png`) を SchaltFlow Logic デザインへ刷新

### 実施内容

- **OGP プレビュー画像の刷新** (`public/og-image.png`, `index.html`, `public/sw.js`):
  - `SchaltFlow Analog` とデザイン言語を統一した `SchaltFlow Logic` ロゴ・4 値信号バッジ・半加算器＋7-SEG＋トライステート Hi-Z LED＋波形ウォッチの 1200×630 24-bit RGB sRGB PNG へ差し替え、`og:image` / `twitter:image` のキャッシュバスト (`?v=20`) を更新しました。

## 2026-12-10 — v0.27-r0.0 SchaltFlow Logic リブランド・`/logic/` サブパス配信対応・`.sflogic.json` 拡張子・GitHub Issue フィードバック導線追加

### 実施内容

- **SchaltFlow Logic リブランド＆単一サブドメイン (`/logic/`) サブパス配信対応** (`wrangler.jsonc`, `vite.config.ts`, `package.json`, `index.html`, `public/manifest.webmanifest`, `public/sw.js`, `public/_headers`, `src/main.tsx`, `src/components/TopBar.tsx`, `src/core/samples.ts`, `src/core/hdl.ts`):
  - Worker 名を `schaltflow-logic` に変更し、`assets.base_path = "/logic"` および Vite `base: '/logic/'`（開発時 `/api` プロキシ設定含む）へ対応しました。
  - 同一オリジン配下（`https://schaltflow.arrow-xt.com/logic/`）で他アプリや `/api/*` と衝突しないよう、`localStorage` キーを `schaltflow-logic:*` へ名前空間分離し、PWA マニフェストおよび Service Worker (`sw.js`) のスコープ・キャッシュ削除対象・フェッチ対象を `/logic/` 配下へ厳密に限定しました。
  - OGP / Twitter Card メタタグ・サンプルプロジェクト名・Verilog 出力コメント・JSON Netlist フォーマット (`schaltflow-logic-netlist-v1`) を `SchaltFlow Logic` へ更新しました。
- **プロジェクト保存拡張子の刷新と後方互換維持** (`src/App.tsx`, `src/components/TopBar.tsx`, `src/store/useProjectStore.ts`, `src/components/Modals.tsx`):
  - 保存時の拡張子を `.sflogic.json` へ刷新し、読込および外部モジュール取込では旧 `.lcirc.json` も引き続きそのまま開ける後方互換を維持しました。
- **GitHub Issue フィードバック・不具合報告導線の追加** (`src/core/feedback.ts`, `src/components/TopBar.tsx`, `src/App.tsx`, `.github/ISSUE_TEMPLATE/`, `tests/debug_watch_popup.test.ts`):
  - 上部ツールバーにフィードバックボタンを追加し、アプリバージョン・OS/ブラウザ大分類・画面サイズ／向き／DPR・PWA/UI モード・ポインタ／タッチ／入力モード・実行／配線設定（個人情報なし）を自動入力した `jj1urg/SchaltFlow-Logic` の Issue 作成画面を別タブで開けるようにしました。
  - `.github/ISSUE_TEMPLATE/`（`bug_report.yml`, `feature_request.yml`, `config.yml`）を整備しました。
- **ドキュメント・ワークスペースガイド更新** (`AGENTS.md`, `README.md`, `docs/index.md`, `docs/architecture.md`):
  - `SchaltFlow-Suite` 3 リポジトリ構成・新ドメイン URL・サブパス運用ルールを反映しました。

## 2026-12-07 — v0.26-r3.0 HDL テスト大幅拡充（符号付き演算・式境界・`always` 構文・構文診断・再合成・TD4 命令実行）および潜在バグ 7 件修正

### 実施内容

- **HDL テストスイート拡充（131 → 146 件）** (`tests/hdl_comprehensive.test.ts`, `tests/hdl_editor_diagnostics.test.ts`):
  - **符号付き演算**: `signed` / `$signed` / `$unsigned` の比較・算術右シフト `>>>`（定数／変数）・論理右シフト `>>`・符号付き加減乗算・単項マイナス・符号拡張の実シミュレーション検証を追加しました。
  - **Verilog / SV 式・構文境界**: 多ビット `&&`/`||`/`!` vs `&`/`|`/`~`、単独／ネストビット複製 `{4{a}}`・`{{4{a[3]}}, a}`、インデックス付きパートセレクト `[base +: 4]` / `[7 -: 4]`、全リダクション演算子、`casez` / `casex` ワイルドカード優先照合を検証しました。
  - **`always` 関連構文**: `always_comb` / `always @*`（デフォルト上書き・ネスト `if/else if`・`case`）、`always_latch`（1-bit / 4-bit 透明 `D_LATCH` の透過と保持）、`always_ff`（同期リセット・非ゼロ初期値・多レジスタ FSM 遷移）を検証しました。
  - **インプレース再合成**: `resynthesizeCircuitFromHdl` でのポート追加・削除・ビット幅拡張、および `resynthesizeHdlProject` での外部スタブ→実体モジュール昇格と `circuitId` 保持を検証しました。
  - **静的構文診断の網羅＆誤検知防止**: 全エラー規則の個別テストに加え、複雑な正当 SV（複数行 `assign`, `casez`, `always_latch`, `generate for`, パラメータ付きインスタンス, コメント／文字列内の疑似キーワード）および実世界フィクスチャ（`adc_test.v`, `atan_cordic.v`, `tb_cic_decimator.sv`）での誤検知 0 件を検証しました。
  - **TD4 CPU 実命令実行 E2E**: `docs/test_hdl/td4/` 実モジュールへカスタム ROM プログラム（`MOV A, 3` → `ADD A, 4` → `MOV B, A+2` → `OUT B+1` → `HALT`）を載せて実クロック駆動し、`OUT_port = 10` と `HALT` 停止維持を検証しました。
- **テスト拡充で発見した HDL 合成・診断の潜在バグ 7 件を修正** (`src/core/hdl.ts`, `src/core/hdlDiagnostics.ts`):
  - `always_latch` を組合せ代入ではなく本物の透明 `D_LATCH` ゲートへ合成するよう修正。
  - 多ビットの論理演算子 `&&` / `||` が 1-bit ブール値へ正規化されずビット演算扱いになっていた不具合を修正。
  - `casez` / `casex` のワイルドカード（`?`, `z`, `x`）をビットマスク比較へ展開するよう修正。
  - `case` 文のマージ条件（`val !== baseFallback` → `val !== expr`）を修正し、事前デフォルト代入＋`default:` 上書き時に通常分岐がスキップされる不具合を解消。
  - `expandConcatItems` が単独ビット複製 `{N{x}}` を展開できていなかった不具合を修正。
  - `$signed()` による元ネットの符号属性汚染と `$unsigned()`・符号付き加算拡張の不整合を解消。
  - `hdlDiagnostics.ts` が `real` / `realtime` / `string` 等の SV 型宣言を構文エラーと誤検知していた不具合を修正。

## 2026-12-04 — v0.26-r2.1 `LogicFlow-Suite.code-workspace` 運用向けにワークスペース連携ルールを `AGENTS.md` へ統合

### 実施内容

- **マルチリポジトリワークスペース連携ルールの統合** (`AGENTS.md`):
  - `LogicFlow-Suite.code-workspace` 移行に伴い、親ディレクトリ `LogicFlow-Suite/AGENTS.md`（`.code-workspace` からは自動読み込みされない位置）の内容を、開発の中心かつ先頭ワークスペースフォルダである `LogicFlow/AGENTS.md` の新セクション「6. LogicFlow-Suite ワークスペース連携（マルチリポジトリ運用）」へ再記述・統合しました。
  - ワークスペース構成（`LogicFlow/`・`../LogicFlow-Analog/`）、UX 同期方針、配線の意図的な仕様差（角丸 vs 角ばった 90°）、各サブディレクトリ単位での VCS 操作、および両リポジトリの人間専用ファイル保護を明記しました。

## 2026-12-03 — v0.26-r2.0 パレット並び替えドラッグ時の挿入線プレビューを境界ごとに 1 本へ統一

### 実施内容

- **並び替え挿入プレビュー線をスロット境界単位で 1 本に統一** (`src/core/tabs.ts`, `src/components/ComponentPalette.tsx`, `src/styles.css`):
  - `normalizeReorderSlot` / `reorderSlotToTarget` を追加し、上のアイテム下半分と下のアイテム上半分のどちらも同じ境界スロット (`slotIndex`) として正規化するようにしました。
  - 挿入線は隣接アイテム間の隙間中央に `::before` / `::after` で 1 本だけ描画され、カーソルが上下アイテムや隙間を跨いでもズレ・ちらつきが発生せず、隙間上でのドロップもそのまま受け付けます。
  - ドラッグ中のアイテム自身に隣接する無操作境界（ドロップしても順序が変わらない位置）では挿入線を非表示にしました。
- **ユニットテスト追加** (`tests/catalog_routing_hittest.test.ts`):
  - `normalizeReorderSlot` / `reorderSlotToTarget` の無操作境界抑止と前後ターゲット変換の検証を追加しました。

## 2026-12-03 — v0.26-r1.0 パレット内カスタムモジュール行の冗長な説明文削除・1行省略表示と横幅スペース最適化

### 実施内容

- **カスタムモジュール行の縦伸び不具合を修正** (`src/components/ComponentPalette.tsx`, `src/styles.css`):
  - 通常カスタムモジュールに表示していた固定の冗長テキスト「サブ回路モジュール」を削除し、意味のあるサブ情報（「現在表示中」や HDL ソースファイル名）があるときのみ補助行を表示するようにしました。
  - `.item-desc` に `white-space: nowrap; overflow: hidden; text-overflow: ellipsis;` を追加し、最小幅（`248px`）でも強制改行せず `...` で 1 行省略されるようにしました。
  - `.palette-item.module-item` の余白・バッジ幅・アクションボタンサイズを微調整し、最小幅でもモジュール名の表示領域をより広く確保できるようにしました。

## 2026-12-03 — v0.26-r0.0 スプリッタ／マージャーのビジュアルビット割当UI刷新・カスタムモジュール／HDLプロジェクト並び替え・デスクトップ左右サイドバー幅リサイズ対応

### 実施内容

- **スプリッタ / マージャー (`SPLITTER`) のビット割当 UI をビジュアル行リストエディタへ刷新** (`src/core/catalog.ts`, `src/components/InspectorPanel.tsx`, `src/styles.css`):
  - 従来のカンマ区切りテキスト入力（1文字消すたびに強制補正され編集しづらかった問題）を廃止し、**ビット構成プレビューバー（MSB→LSB 色分け・ホバー連動）＋端子ごとの行リストエディタ**（`[3:0]` スライス範囲バッジ、`−` / 直接数値入力 / `+` ステッパー、`↑`/`↓` 順序入替、削除、`＋ 端子を追加`、合計ビット幅バッジ、ワンクリックプリセット `1×4` / `4+4` / `8+8` / `2分割` / `全1bit`）へ刷新しました。
  - `normalizeSplitWidths` / `getSplitterSlices` を `src/core/catalog.ts` に純粋関数として追加し、最大 16 本・合計最大 64 bit の制約を一貫管理しています。
- **左パーツパレットでのカスタムモジュール & HDL プロジェクトの順序並び替えに対応** (`src/core/types.ts`, `src/core/tabs.ts`, `src/store/useProjectStore.ts`, `src/components/ComponentPalette.tsx`, `src/styles.css`):
  - `ProjectDocument` に `customModuleOrder` / `hdlProjectOrder` を追加し、プロジェクト保存・読み込み（`localStorage` / `.lcirc.json`）で表示順を永続化できるようにしました。
  - キャンバスへの配置ドラッグと競合しない **専用の並び替えグリップ（ドラッグ＆ドロップ）** と **↑ / ↓ 移動ボタン** の双方を、カスタムモジュール・単体 HDL モジュール・カスタム HDL プロジェクトに実装しました。
- **デスクトップ UI での左パーツパレット・右インスペクタの横幅リサイズに対応** (`src/App.tsx`, `src/styles.css`):
  - デスクトップ表示時（`!isTouchUi`）に、現在の標準幅（左 `248px` / 右 `272px`）を最小幅として、境界のドラッグハンドルから右側・左側へ自由に広げられるようにしました（ダブルクリックで最小幅へリセット、幅は `localStorage` へ保存、ウィンドウ縮小時は自動クランプ）。
  - タッチ／スマートフォン UI（`.app-shell.touch-ui`）では従来通り固定ドロワー幅を維持し、横幅リサイズハンドルは非表示としています。
- **ユニットテスト・ドキュメント更新** (`tests/catalog_routing_hittest.test.ts`, `docs/features.md`):
  - `normalizeSplitWidths`, `getSplitterSlices`, `sortIdsByOrder`, `reorderIdList` のユニットテストを追加し、機能仕様書を更新しました。

## 2026-12-03 — v0.25-r5.0 多入力 `AND` / `NAND` ゲートの本体描画が出力方向へ膨張する不具合を修正

### 実施内容

- **多入力 `AND` / `NAND` ゲート本体を「入力並び方向のみ拡大」へ修正** (`src/canvas/renderer.ts`):
  - `drawAndShape` が先端円弧に真円 `ctx.arc(0, 0, hh - 2, ...)` を使っていたため、入力数を 3〜8 に増やして高さ (`hh`) が伸びると出力方向 (`+X`) にも図形が大きく膨らみ、固定位置にある出力端子・反転バブルをはみ出してしまっていた不具合を修正しました。
  - `computeAndShapeGeometry` により水平方向半径 (`rx`) を固定幅内へ収めつつ `ctx.ellipse` で D 字形状を描画するようにし、2〜8 入力のすべてで入力並び方向にのみ伸び、先端および反転バブルが出力端子へぴったり揃うようにしました。
- **ユニットテスト追加** (`tests/catalog_routing_hittest.test.ts`):
  - `AND` / `NAND`（2〜8 入力）のすべてで幅一定・先端座標および反転バブルが出力端子位置 (`hw`) を超えないことを検証するテストを追加しました。

## 2026-12-03 — v0.25-r4.0 デスクトップのトラックパッドパン移動に対する適応型慣性減速スクロール対応

### 実施内容

- **トラックパッド 2 本指パン移動に適応型の慣性減速スクロール (`computeWheelPanVelocity`) を導入** (`src/canvas/hitTest.ts`, `src/components/CircuitCanvas.tsx`, `src/components/LiveSubcircuitPopup.tsx`):
  - メインキャンバスおよびライブ内部拡大表示ポップアップの `wheel` トラックパッドパン操作で、直近の移動サンプルから離指時の速度を推定し、OS／ブラウザ側のネイティブ慣性イベントが途切れた・送出されない環境でも滑らかな指数減衰の慣性スクロールが働くようにしました。
  - OS ネイティブ慣性によって末端速度がすでに減速済みの場合や、低速の精密位置合わせ・マウスホイールの単発ノッチでは誤発火しないよう、平均速度と末尾速度の双方に閾値ガードを設けています。
  - トラックパッド専用モード (`mode === 'trackpad'`) でもステータスバーのワールド座標表示を追従更新するようにし、Auto モードのトラックパッド判定しきい値も微調整しました。
- **ユニットテスト追加** (`tests/catalog_routing_hittest.test.ts`):
  - `computeWheelPanVelocity` の高速離指・OS ネイティブ減衰末尾（二重慣性防止）・単発ホイールノッチ・低速精密移動の 4 パターンを検証するテストを追加しました。

## 2026-12-03 — v0.25-r3.0 順序回路リセット初期値の負論理化・スマホ操作拡張（差し替え案内 / 長押し範囲選択 / ポップアップ中央＆長押し潜入）＆ HDL 多ビット並列データパス直線化

### 実施内容

- **エッジトリガ順序回路のリセット極性デフォルトをアクティブローへ変更** (`src/core/catalog.ts`, `docs/features.md`):
  - `D_FF` / `JK_FF` / `T_FF` / `REGISTER` / `COUNTER` / `SHIFT_REG` の `defaultProps` に `resetActiveLow: true` を設定し、新規配置時は `~{RST}` / `~{CLR}`（負論理）を標準としました（既存保存ファイルや HDL インポート時の正論理リセットとの互換性は維持）。
- **スマートフォン／タッチ操作の 4 項目を強化** (`src/App.tsx`, `src/components/CircuitCanvas.tsx`, `src/components/LiveSubcircuitPopup.tsx`):
  - パレット長押しドラッグ中のポインタ座標 (`dragCursor`) を `CircuitCanvas` へ連携し、既存コンポーネント上へ重ねた際にデスクトップ D&D と同様の **差し替えハイライト＆案内表示** が出るようにしました。
  - キャンバスの何もない空き領域を **約 0.5 秒（500ms）長押し** してから指をドラッグすると矩形範囲選択（マーキー複数選択）ができるようにしました（動かさず離した場合は従来通りメニュー表示）。
  - ライブ内部拡大表示ポップアップの初期表示位置を、スマートフォン縦向き／横向き・タブレット狭幅画面でも **画面中央** になるよう変更しました。
  - ライブ内部拡大表示ポップアップ内の入れ子サブモジュールでも、ダブルクリック／ダブルタップに加えて **長押し（タッチ 300ms / マウス 320ms）** でさらに内部へ潜入できるようにしました。
- **HDL 自動配置での多ビット並列データパス直線化（`adc_test.v` の I/Q 段差解消）** (`src/core/hdl.ts`):
  - Sugiyama 配置のエッジ重み計算で、`CONST` 定数タイオフ辺および制御／ハンドシェイク系ピン（`tvalid` / `tready` / `valid` / `strobe` / `en` 等や多ビット入力を持つブロックへの 1bit 制御入力）を低重み化しました。これにより `adc_test.v` で I 系統 (`SEXT → cic_compiler_0 → fir_compiler_0 → I_n`) と Q 系統 (`SEXT → cic_compiler_1 → fir_compiler_1`) が段々にならず上下 2 本のまっすぐな横列に並ぶようになりました。
- **テスト更新** (`tests/layout_routing_quality.test.ts`, `tests/catalog_routing_hittest.test.ts`):
  - 順序回路 6 種の `resetActiveLow` デフォルト検証と、`adc_test.v` の I/Q 並列データパス水平整列の回帰テストを追加しました。

## 2026-12-02 — v0.25-r2.0 `SEXT`/`ZEXT` 描画重なり解消・スマホ操作改善 ＆ HDL 自動配置・グローバル配線の汎用洗練

### 実施内容

- **`SEXT` / `ZEXT` (`BIT_EXT`) のサイズ拡大と文字レイアウト整理** (`src/core/catalog.ts`, `src/canvas/renderer.ts`):
  - `BIT_EXT` のデフォルトサイズを `76×52` → `120×72`（グリッド整合・64bit 幅表記でも余裕のある幅）へ拡大し、上段に `SEXT`/`ZEXT`、中段をピンラベル (`IN[...]`/`OUT[...]`) 専用帯、下段にビット幅変換 (`16→44b` 等) を配置して重なりを完全に解消しました。
- **スマートフォン／クリック操作の UX 改善 3 件** (`src/components/CircuitCanvas.tsx`, `src/components/ComponentPalette.tsx`, `src/App.tsx`):
  - タッチ操作でゲート端子／浮遊端点をタップして配線開始した際にプレビューが原点 `(0, 0)` へ伸びる不具合を修正し、端子の外向き方向へ 5 グリッド（5 ドット = `100px`）の直線プレビューを初期表示するようにしました。
  - パレットのクリック／タップによるパーツ配置のランダム配置 (`Math.random()`) を廃止し、ビューポート中央を基準に連続配置時は右下へ 1 グリッド（1 ドット = `20px`）ずつ重複しない空きスロットへカスケード配置するようにしました。
  - スマホでパレット項目を長押しドラッグ配置した際、左ドロワー閉鎖後に背面 `<canvas>` へブラウザ標準 `contextmenu` や新規長押しメニューが誤発火しないよう、ドラッグ中およびドロップ直後（450ms）のコンテキストメニューとキャンバス長押しタイマーを抑止しました。
- **HDL 自動配置・グローバル配線の汎用的な洗練** (`src/core/hdl.ts`):
  - グローバル配線レール (`ensureGlobalRailY` / フィードバック迂回レール) の Y 座標を「回路全体の上下端」ではなく、**そのネットが水平にまたぐ範囲内のゲート群の上下端**から算出するよう一般化し、右端の縦長 `MODULE_OUT` 列に引きずられて `clk` / `rst` が大きく上空へ迂回する現象を解消しました（`adc_test.v` で最大迂回率 `13.0 → 1.16` 以下へ改善）。あわせてクロック／リセット生成元ブロックの層順と列内上端配置も整理しました。
  - 列ごとの単純中央揃えを **エッジ重み付き Sugiyama ブロック詰め Y 配置**（広幅／主データパスを高重み・高ファンアウト 1bit イネーブル制御線を低重み）へ刷新し、別系統（strobe 生成部など）と列を共有してもメインパイプラインが一直線に横並びになるよう改善しました。
  - 直結バイパス辺と中間ノードが並列する一般的なダイヤモンド構造（`u → v` と `u → B → v`、遅延タップ・微分段・エッジ検出等）を汎用検出し、中間ノード `B` を接続先ピン側へオフセット配置することで、`u → v` 本線の直線性と遅延レジスタの並列分離を両立しました。
- **回帰テスト追加** (`tests/layout_routing_quality.test.ts`, `tests/hdl_advanced.test.ts`):
  - `cic_decimator.sv` の主パイプライン全レジスタの水平一直線整列・遅延レジスタの並列分離、`adc_test.v` の `clk_out1` / `reset_rtl_0_0n` 迂回率・重なりゼロ・`BIT_EXT` サイズ検証テストを追加しました。

## 2026-12-02 — v0.25-r1.0 配線ルータの最小屈曲化・異ネット隣接並走の微小優先化 ＆ プレビュー配線の同一ネット幹線共有対応

### 実施内容

- **配線ルータの最小屈曲（折れ曲がり最小化）調整** (`src/core/routing.ts`):
  - `routeWire` および `createBatchWireRouter` の A* 折れ曲がりペナルティを `+0.65` → `+2.4` に引き上げ、始点スタブ退出方向 (`startSide`) および終点スタブ進入方向 (`endSide`) での屈曲・180° 折り返しも正確にカウントするようにしました。
  - 水平チャネル中央寄せバイアス (`hasChannelRoom`) を水平ピン同士の接続に限定し、直交ピン間（例: `right` → `top`）や空き領域へのプレビュー配線が余計な Z 字屈曲を作らず最短 1 屈曲の L 字経路になるよう改善しました。
- **異なるネット配線の 1 グリッド隣接並走に対する微小な優先度を追加** (`src/core/routing.ts`):
  - 異なるネットの配線と重ならない空きセグメントのうち、1 グリッド（20px）隣りに異ネット配線が平行に走っている場合にステップコストを `1.35` → `1.25`（`-0.10` の微小優遇、同一ネット幹線共有の `1.0` より低優先）とする調整を導入しました。余分な迂回や折れ曲がりを発生させずに、同条件の経路で並列バス状に整列しやすくなります。
- **水色破線のプレビュー配線でも確定時と同じ同一ネット幹線共有ルールを適用** (`src/components/CircuitCanvas.tsx`, `src/core/routing.ts`):
  - `CircuitCanvas.tsx` の `wiringPreview` から `routeWire` へ `from` / `to` / `netLabel` / `ignoreWireId`（および既存配線ホバー時の T 字接続スナップ座標・浮遊端点マージ時の方向）を確定時 (`addWire` / `extendFloatingWire`) と完全一致する形で渡すようにしました。
  - `collectSameNetWireIds` に既存配線間の T 字合流（端点-線分接触）の推移的探索を追加し、T 字分岐を介した同一ネットでもプレビュー・確定双方で幹線を共有できるようにしました。
- **テスト・ドキュメント更新** (`tests/layout_routing_quality.test.ts`, `docs/architecture.md`):
  - 最小屈曲（直交ピン L 字・空き領域プレビュー L 字・異ネット直交交差の直進維持）、異ネット 1 グリッド隣接並走と無用な迂回なし、T 字合流チェーン経由の同一ネット幹線共有を検証する回帰テストを追加しました。

## 2026-12-02 — v0.25-r0.0 トライステートインバータ (`TRIINV`) 追加 ＆ `TRIBUF`/`TRIINV` の EN 負論理切替対応

### 実施内容

- **トライステートインバータ (`TRIINV`) を独立コンポーネントとして追加** (`src/core/types.ts`, `src/core/catalog.ts`, `src/core/simulator.ts`, `src/canvas/renderer.ts`, `src/components/InspectorPanel.tsx`):
  - 基本論理ゲートカテゴリに `TRIINV`（トライステートインバータ、任意ビット幅対応）を追加し、`NOT` / `BUF` / `TRIBUF` / `TRIINV` 間で配線を維持したドラッグ／メニュー差し替えに対応しました。
  - Canvas 描画では出力側反転バブル `○`＋`Z` 表記＋制御入力線を備え、無効時 (`Z`) は接続先バス状態によらず常に Hi-Z 青色表示を維持します。
- **`TRIBUF` / `TRIINV` 双方へイネーブル負論理 (`enActiveLow` / `~{EN}`) プロパティを追加**:
  - インスペクタから「アクティブハイ (`EN = 1` で出力) / アクティブロー (`EN_n = 0` で出力)」を切り替え可能にし、負論理設定時は `EN` 側の反転バブル描画・ピン名 `~{EN}`（上線付き）・差し替え時の極性引継ぎに対応しました。
- **Verilog-2001 インポート／エクスポート対応** (`src/core/hdl.ts`):
  - `exportVerilog` で `TRIBUF` / `TRIINV` および `enActiveLow` の全 4 パターン（`assign y = (~(en)) ? (~(a)) : 4'bzzzz;` 等）を純粋 Verilog-2001 形式で出力するようにし、インポート時の `en_n ? 1'bz : data` 構文も余分な `NOT` ゲートを挟まず直接 `TRIBUF (enActiveLow: true)` として合成するよう最適化しました。
- **テスト・ドキュメント更新** (`tests/logic_correctness.test.ts`, `tests/verilog_export.test.ts`, `docs/features.md`):
  - `TRIBUF`/`TRIINV` × 正論理/負論理の 4 値真理値表・差し替えプロパティ維持・Verilog-2001 エクスポート＆再インポート往復検証テストを追加しました。

## 2026-12-02 — v0.24-r4.0 回転コンポーネントの文字向き自動補正 ＆ ライブ内部ポップアップ初回入力ズレ修正

### 実施内容

- **論理コンポーネント回転時の文字向き自動補正を導入** (`src/canvas/renderer.ts`):
  - `getTextCounterRotationDeg` / `withUprightText` による文字の正立補正を導入し、コンポーネントを 90° / 180° / 270° に回転させても、ゲート名・値・ラベルが逆さまにならず正しく読めるようにしました。
  - 基本ゲート（`AND`/`NAND`/`OR`/`NOR`/`XOR`/`XNOR`/`TRIBUF` の `Z`）・`MUX`/`DEMUX`・`SPLITTER`・`LED`・`CONST`・多ビット `TOGGLE`・各種 IC ブロック（`D-FF`/`ADDER`/`REGISTER`/`COUNTER`/`RAM`/`ROM` 等のタイトル・ライブ保持値）・`SUBCIRCUIT` 本体は全角度（0°/90°/180°/270°）で常に水平正立表示とし、`MODULE_IN`/`MODULE_OUT`・`NUM_DISPLAY`・`SEVEN_SEG`・`IFACE_BUNDLE` / `SUBCIRCUIT` ヘッダ等の横長コンポーネントも 180° 回転時に逆さまにならないよう自動反転補正しました（回転されたサブ回路内部の入れ子コンポーネントにも累積回転角を引き継ぎます）。
  - IC / サブ回路の内側ピン名（`D`, `CLK`, `Q`, `~{RST}` 等）を `getPinWorldSide` を用いたワールド空間描画へ移し、全回転角度で常に水平・正立かつ辺の内側へ自然に収まるようにしました。
- **ライブ内部拡大ポップアップの初回入力イベント時に回路が左上へズレる不具合を修正** (`src/components/LiveSubcircuitPopup.tsx`):
  - ポップアップ出現時の CSS スケールアニメーション（`scale(0.84) → scale(1)`）中に `getBoundingClientRect()` の縮小後サイズで初回フィットおよび Canvas 内部解像度を計算していたため、アニメーション完了後の初回操作で実寸サイズへ切り替わり回路が左上に寄る現象が発生していました。
  - フィット計算・Canvas 解像度・中央ズーム基準に CSS `transform` の影響を受けないレイアウト実寸（`clientWidth` / `clientHeight`）を使用するよう修正し、ポインタ座標変換もアニメーション中を含め常に正確に対応付けました。
- **ユニットテスト追加** (`tests/catalog_routing_hittest.test.ts`):
  - `getTextCounterRotationDeg` の全角度（0°/90°/180°/270°/負角）・両モード（`upright` / `no-upside-down`）検証テストを追加しました。

## 2026-12-01 — v0.24-r3.0 分離実行モード中の編集ロック操作で誤った完了トーストが出る不具合を修正

### 実施内容

- **編集ロック (`editLocked`) 時のストア変更ガードと通知の整合性を統一** (`src/store/useProjectStore.ts`, `src/App.tsx`, `src/components/TopBar.tsx`, `src/styles.css`):
  - `mutateProject` が変更適用の成否（`boolean`）を返すようにし、分離実行モード中に「新規モジュール」「新規HDL」「外部モジュール配置」「HDL読込」「モジュール名変更・削除」「シンボル更新」「整列・再配線・ペースト」等の編集操作がブロックされた際、直後の完了トースト（例：「新しいモジュールを作成しました」）でロック通知が上書きされる不具合を解消しました。
  - 分離実行中に「新規モジュール」「新規HDL」「外部モジュール配置」「HDL読込」を押した場合は、プロンプトやファイル選択ダイアログを開く前に「実行モード中は〜できません（「編集に戻る」で編集再開）」のトーストを表示するよう統一し、ボタン見た目・ツールチップもロック状態が分かる表示へ調整しました。

## 2026-12-01 — v0.24-r2.0 トランスミッションゲート型 D-FF 等の誤発振バグ修正 ＆ 無効トライステート出力端子の Hi-Z 青色表示保証

### 実施内容

- **SCC トポロジカル評価 ＆ サイクル遮断プローブによる誤発振バグ修正** (`src/core/simulator.ts`):
  - `buildNetGraph` に Tarjan の強連結成分分解 (SCC) を導入し、組み合わせ回路をトポロジカル順で評価する方式へ刷新しました。これにより、`CLK` と反転 `~CLK`（インバータ 1 段遅延）間の 1 デルタスキューによる一時的な Hi-Z 浮き・`X` パルス循環（マスタースレーブ型トランスミッションゲート D-FF の立ち下がり遷移等）を根本解消しました。
  - クロック同期素子の立ち上がりエッジサンプリングを全 SCC 安定化後へ分離し、レジスタを挟む非巡回パスが 1 パスで収束するよう高速化しました。
  - 閉ループの未定値 (`unknown` X) および非収束 SCC の解析を、**1 ネットずつクランプして開ループ伝搬させた後にクランプ解除する 2 段階サイクル遮断プローブ** へ刷新し、複数ドライバネットや逆順配置された 2 インバータ＋トライステート／バッファ等の双安定ラッチが誤って発振 (`oscillation`) 判定される不具合を修正しました（奇数段リング発振器・発振ラッチ等の真の発振は引き続き正確に検出します）。
- **無効トライステートバッファ (`EN = LOW`) の出力端子色を常に Hi-Z 青色表示へ修正** (`src/canvas/renderer.ts`):
  - ピン表示解決ヘルパー `resolvePinDisplayState` を導入し、自ピンが Hi-Z (`Z`) を駆動している場合は接続先バスが発振 (`oscillation`) していても発振色で上書きせず、常に Hi-Z の青色（ツールチップでも `Z (バス: X [発振])` 形式）で表示するようにしました。
- **回帰テスト追加** (`tests/logic_correctness.test.ts`):
  - `docs/assets/v0.24-r1.1_D_Transmission_Gate.png` 相当のマスタースレーブ型トランスミッションゲート D-FF（初期状態・立ち上がり／立ち下がり全遷移・ゲート逆順配置）、偶数段双安定リング vs 奇数 5 段リング発振器、および発振バスに接続された無効 `TRIBUF` (`EN=0`) の Hi-Z 表示のテストを追加しました。

## 2026-12-01 — v0.24-r1.2 右上ファイル操作ボタンの並び順・表記・区切り線を整理

### 実施内容

- **上部ツールバー右側のファイル／HDL 操作ボタンを整理** (`src/components/TopBar.tsx`, `src/components/Modals.tsx`):
  - ボタンの順番・名称・区切りを **「プロジェクトを開く」「プロジェクト保存」 | 「外部モジュール配置」「HDL読込」「ネットリスト出力」** に変更し、プロジェクト操作とモジュール／HDL 入出力操作を視覚的に分離しました。
  - 操作ガイドモーダル内のボタン名表記（「ネットリスト」→「ネットリスト出力」）も合わせて統一しました。

## 2026-12-01 — v0.24-r1.1 操作ガイドへタブクローズとモジュール削除の違いを追記

### 実施内容

- **操作ガイドのモジュール項目へ、タブを閉じる操作とモジュール削除の違いを明記** (`src/components/Modals.tsx`):
  - 上部タブの `×` でタブを閉じても左パレットの「カスタムモジュール」欄からは消えず定義は保持されること、およびモジュール自体を削除するには左パレットの「カスタムモジュール」欄の削除（ゴミ箱）ボタンを使う必要があることを独立した項目として分かりやすく追記しました。

## 2026-12-01 — v0.24-r1.0 操作ガイド・キーボードショートカットポップアップの拡充

### 実施内容

- **右上の `?` ボタン（`?` キー）から開ける操作ガイド・ショートカット画面を大幅拡充** (`src/components/Modals.tsx`, `src/components/TopBar.tsx`, `src/styles.css`):
  - 使用頻度の高い基本操作から優先度順に 7 セクション（1. 基本操作・配線・否定上線表記 → 2. シミュレーション実行・分離モード・4 値カラー凡例 → 3. キーボードショートカット → 4. モジュール階層設計・ライブ中身ポップアップ・シンボル定義 → 5. ウォッチ／波形・RAM/ROM・バス機能・保存/PWA → 6. タッチ操作 → 7. HDL 連携・ネットリスト出力［オプション・最下部］）へ整理しました。
  - 上部に各セクションへスムーズジャンプできる目次ピルバーを追加し、スマートフォン幅（`<= 640px`）でも見やすく折り返すレスポンシブレイアウトへ調整しました。
  - 最新の操作仕様（モジュールダブルクリック＝ライブ中身拡大、`Shift+ダブルクリック`＝別タブ編集、パーツ差し替え・配線再延長・上線 `~{RST}` プレビュー等）へ内容を最新化しました。

## 2026-12-01 — v0.24-r0.0 HDL 連携向け RTL コンポーネント 7 種追加 ＆ 既存比較器・順序回路プロパティ拡張

### 実施内容

- **HDL 連携・教育・FPGA 設計向けの新規論理コンポーネント 7 種を追加** (`src/core/types.ts`, `src/core/logic4.ts`, `src/core/catalog.ts`, `src/core/simulator.ts`, `src/canvas/renderer.ts`, `src/components/InspectorPanel.tsx`):
  - **`SUBTRACTOR`**（Nビット減算器 `A - B [- Bin]`）
  - **`MULTIPLIER`**（Nビット乗算器 `A × B`、符号あり/なし・出力幅可変・`BigInt` による 32bit 超高精度演算）
  - **`SHIFTER`**（バレルシフタ `<<` / `>>` / `>>>`、可変シフト対応）
  - **`BIT_EXT`**（符号拡張 `SEXT` / ゼロ拡張 `ZEXT` によるバス幅変換ブロック）
  - **`REDUCE`**（ビットリダクション `&` / `|` / `^` / `~&` / `~|` / `~^`、4値支配ルール＆任意ビット幅対応）
  - **`PRIORITY_ENCODER`**（4-to-2 / 8-to-3 上位優先プライオリティエンコーダ）
  - **`SHIFT_REG`**（SISO / SIPO / PISO 対応 Nビットシフトレジスタ、左右シフト・並列ロード `LD`・シリアル入出力 `SI`/`SO` 付き）
- **既存コンポーネントのプロパティ拡張（パレットを増やさずに HDL 再現精度を向上）**:
  - **`COMPARATOR`**: 符号あり 2 の補数比較モード（`signed`）を追加。
  - **`D_FF` / `JK_FF` / `T_FF` / `REGISTER` / `COUNTER` / `SHIFT_REG`**: アクティブローリセット（`resetActiveLow`、端子ラベル自動上線 `~{RST}`/`~{CLR}`）・同期リセット（`syncReset`）・非ゼロリセット初期値（`resetValue`）に対応。
- **HDL インポート合成 ＆ Verilog-2001 エクスポートの完全統合** (`src/core/hdl.ts`):
  - HDL インポートで `-` → `SUBTRACTOR`、`*` → `MULTIPLIER`、可変シフト → `SHIFTER`、符号/ゼロ拡張（暗黙拡張および `{{K{x[MSB]}}, x}` / `{K'd0, x}`）→ `BIT_EXT`、任意ビット幅の単項リダクション → `REDUCE`、符号付き比較 → `COMPARATOR(signed)`、`negedge rst_n` / 同期リセット / 非ゼロ初期化 → ネイティブプロパティへ直接合成するように刷新（`cic_decimator.sv` や `CORDIC` 等の合成回路図を大幅に簡潔化・高速化）。
  - `exportVerilog` も全 7 新規コンポーネントおよび `signed`・`negedge`・同期リセット・非ゼロ初期値の純粋 Verilog-2001 (ISE 14.7 互換) 出力へ対応しました。
- **包括テスト追加** (`tests/rtl_components.test.ts`, `tests/layout_routing_quality.test.ts`):
  - 全新規コンポーネントと拡張プロパティの 4 値シミュレーション、HDL インポート、および Verilog-2001 エクスポート→再インポートのラウンドトリップ検証を追加しました。

## 2026-12-01 — v0.23-r0.0 Verilog-2001 全合成コンポーネントエクスポート対応 ＆ XC3S50AN / ISE 14.7 FPGA 方針反映

### 実施内容

- **`exportVerilog` を Xilinx ISE 14.7 (`xst`) 互換の純粋 Verilog-2001 (IEEE 1364-2001) 全ゲート対応へ大幅拡張** (`src/core/hdl.ts`):
  - 従来コメント出力に留まっていた **組合せマクロ**（`DEMUX`, `DECODER`, `COMPARATOR`, `SPLITTER` の分割・結合, `IFACE_BUNDLE` の Pack・Unpack）、**順序回路**（`D_FF`, `JK_FF`, `T_FF`, `REGISTER`, `COUNTER`）、**ラッチ**（`D_LATCH`, `SR_LATCH`）、および **メモリ**（LUT `case` 形式の `ROM`, 分散 RAM 配列 + `initial` + 同期 `we` の `RAM`）をすべて合成可能な Verilog-2001 (`wire`/`reg`/`always @(posedge ...)`/`always @(*)`) として出力できるようになりました。
  - `wire`/`reg` 宣言をモジュール先頭へ整理し、未接続出力に対する未宣言 `unused_*` 参照を根絶（部分接続の `HALF_ADDER`/`FULL_ADDER`/`ADDER` も最適化）、ポート無しモジュールの `module Name;` 出力、識別子重複の自動回避、アクティブロー上線表記 (`~{RST}` → `RST_n`) に対応しました。
  - 包括的なエクスポート構文検証および順序・組合せ回路のラウンドトリップ再インポート＆シミュレーションテストを追加しました (`tests/verilog_export.test.ts`)。
- **教育向け FPGA エクスポート構想を XC3S50AN (Spartan-3AN) + ISE 14.7 向けに具体化** (`docs/roadmap.md`, `docs/features.md`):
  - ターゲット FPGA チップ（`XC3S50AN`）の前提に基づき、Verilog-2001 (`.v`) + `.ucf` 制約 + ISE 14.7 CLI 一括合成スクリプト（`xst` → `ngdbuild` → `map` → `par` → `bitgen` → `impact`/`xc3sprog`）および任意の学科内 ISE ビルドサーバ連携方針をロードマップへ反映しました。

## 2026-12-01 — v0.22-r6.0 HDL 合成スプリッタの連続未使用ビット統合最適化

### 実施内容

- **分割モード `SPLITTER` の連続した未使用出力ビットを自動統合** (`src/core/hdl.ts`):
  - `compactUnusedSplitterOutputs` パスを追加し、符号拡張用の最上位ビット抽出や一部ビット参照などで生成された分割 `SPLITTER` のうち、連続する未使用出力ビットを合計ビット幅の 1 出力へ自動的にまとめるようにしました（例：16bit `input_data` の最上位ビット抽出は `[1,1,...,1]` 16 ピン → **`[15, 1]` 2 ピン**、8bit の bit2・bit6 抽出は **`[2, 1, 3, 1, 1]`** へ圧縮）。
  - 回帰テストを追加しました (`tests/layout_routing_quality.test.ts`)。

## 2026-12-01 — v0.22-r5.0 同一トポロジー（同一ネット／分岐）配線の共通トランク共有＆T字分岐ドット対応

### 実施内容

- **同一ネット・同一出力からの分岐配線が共通トランクを重ねて共有できるようルータを改善** (`src/core/routing.ts`, `src/core/hdl.ts`, `src/store/useProjectStore.ts`):
  - `createBatchWireRouter` と `routeWire`（手動配線・移動時再配線・一括再レイアウトを含む）の双方で、セグメント単位にネット所有者を管理し、**異なるネット同士は従来どおり厳密に重なりを回避**しつつ、**同一ネット（CLK・RST・符号拡張などの 1 対多ファンアウト）は共通の幹線（トランク）を優先的に共有して T 字分岐**するようにしました。
  - これにより、近距離の多対分岐で同じ信号線が大量に並列配置されてしまう現象を解消し、HDL 自動配置の列間チャネル幅も「一意ネット数」基準へスリム化しました。
  - `findWireJunctions` でも共通トランクからの T 字分岐頂点へハンダ接続ドットを描画するよう拡張し、回帰テストを追加しました (`tests/layout_routing_quality.test.ts`)。

## 2026-12-01 — v0.22-r4.0 HDL 自動配置配線の大幅改善（パイプライン展開＆ローカル優先ルーティングによる上下端迂回解消）

### 実施内容

- **パイプライン回路の左→右展開と不要な上下端外周迂回の解消** (`src/core/hdl.ts`, `src/core/routing.ts`):
  - `autoLayoutGates` で `REGISTER` / `D_FF` の出力辺を無条件に切断していた処理を取り除き、DFS サイクル検出で真の帰還ループのみを切るように変更しました。これにより `cic_decimator.sv` のような多段パイプラインが縦に潰れず自然な左→右フローで展開されます（列間チャネル幅も通過本数ではなく実際にその列で折れ曲がる本数基準へ適正化）。
  - 通常のゲート間前向き配線やローカル自己帰還（レジスタ→直近の加算器等）に対する回路最上端／最下端への強制外周迂回を廃止し、外周下端レールは `SUBCIRCUIT` 間のマクロ帰還ループのみへ限定しました。
  - `createBatchWireRouter` の A\* 探索窓を回路全高ではなく各配線の局所周辺へ絞り込み、フォールバック経路でも回路最上端／最下端へ逃がす前に配線近傍の空き水平コリドー（行間 `GAP_Y`）を優先探索するように改善しました。
  - `cic_decimator.sv` における改善結果：上下端迂回 **57 本 (40%) → 0 本 (0%)**、平均迂回率 **2.07 倍 → 1.07 倍**、ゲート本体貫通 **0 本**、回路高さ **3,308px → 1,115px**。
- **回帰テスト追加・テスト参照パス修正** (`tests/layout_routing_quality.test.ts`, `tests/hdl_advanced.test.ts`, `tests/hdl_editor_diagnostics.test.ts`):
  - `docs/test_hdl/fm_hdl/cic_decimator.sv` のパス変更へ追従し、ゲート重なり 0・ゲート本体貫通 0・迂回率・上下端迂回数の品質回帰テストを追加しました。

## 2026-12-01 — v0.22-r3.0 ライブ中身ポップアップのパンくずリスト横スクロール修正

### 実施内容

- **スマートフォンでライブ中身ポップアップのパンくずリストを横スクロールできるよう修正** (`src/components/LiveSubcircuitPopup.tsx`, `src/styles.css`):
  - ヘッダ全体の `touch-action: none` がパンくずリストの横スクロールを阻害していた問題を解消し、`.live-popup-crumbs` へ `touch-action: pan-x` / `overscroll-behavior-x: contain` を適用しました。
  - パンくずリストが横にあふれている場合は、その領域へのタッチ操作をポップアップ移動ドラッグから除外して滑らかに横スクロールできるようにし（あふれていない場合や移動グリップ・バッジ・余白のタッチは従来どおりポップアップ移動）、階層移動時には最新モジュールが自動で見える位置へ右端スクロールします。

## 2026-12-01 — v0.22-r2.0 スマホ向けライブ中身ポップアップの初期サイズ小型化＆縮小時の2段ヘッダ対応

### 実施内容

- **ポップアップ縮小時のヘッダ操作性改善（2 段グリッド自動切替）** (`src/components/LiveSubcircuitPopup.tsx`, `src/styles.css`):
  - ポップアップ幅が 450px 未満になった際（スマホ表示時や右下ハンドルで縮小した際）、ヘッダを 2 段グリッドへ自動切替し、上段を **移動グリップ＋コンパクト LIVE バッジ＋パンくず＋閉じるボタン** 専用の広いドラッグ領域として常に確保、下段へズーム操作（`-/%/+/Fit`）と「別タブ」ボタンを右寄せ配置しました。これにより最小サイズ（`240×190`）まで縮小してもポップアップ移動ハンドルが押し潰されず快適に操作できます。
  - ポップアップ下部のポート値チップ名でも `~{信号名}` 上線表示に対応しました。
- **スマートフォンでの初期ポップアップサイズを小型化** (`src/components/LiveSubcircuitPopup.tsx`):
  - スマホ縦画面では幅 84%（最大 340px）・高さ 44% 程度、スマホ横画面では幅 54%（最大 440px）・高さ 64% を右側寄りに開くように調整し、背後の親回路スイッチをそのまま見ながらリアルタイム操作しやすくしました。

## 2026-12-01 — v0.22-r1.2 ロードマップのクラウド同期構成を D1 + R2 基本構成へ微調整

### 実施内容

- **Optional Cloud Sync ＆ URL 共有の Cloudflare 構成を整理** (`docs/roadmap.md`):
  - 初期構成を **Workers + D1（ユーザー・セッション・メタデータ）+ R2（圧縮 JSON 本体）の 2 サービス構成** へ簡素化し、OAuth `state` の短期署名 Cookie 化、KV の将来キャッシュ拡張としての位置づけ、および URL スナップショット共有（`/s/<id>`）の単独先行導入可能性を明記しました。

## 2026-12-01 — v0.22-r1.1 開発ロードマップに Cloudflare クラウド同期・URL 共有構想を追記

### 実施内容

- **Optional Cloud Sync ＆ URL 共有構想をロードマップへ追記** (`docs/roadmap.md`):
  - Local-First（ログイン完全任意・オフライン PWA 維持）を前提とした Cloudflare Workers + KV（OAuth セッション）+ D1（メタデータ・楽観的ロック）+ R2（構造化プロジェクト JSON 本体）の役割分担、デバウンス自動保存＋競合 3 択解決、および副次機能としての読み取り専用 URL 共有（`/s/<id>`）方針を整理しました。

## 2026-12-01 — v0.22-r1.0 シンボル定義「自動定義に戻す」後の保存でカスタム定義に戻る不具合を修正

### 実施内容

- **自動定義状態のまま保存した際にカスタム定義へ上書きされてしまう不具合を修正** (`src/components/Modals.tsx`):
  - シンボル定義モーダル内で `auto` / `custom` モードを明示的に管理し、「自動定義に戻す」を押してから「保存」を押した場合（および自動定義状態のまま未編集で「保存」を押した場合）に `symbolConfig` を誤って再保存しないようにしました。
  - 「自動定義に戻す」自体はモーダル内のプレビュー状態のみを切り替え、「自動定義で保存」で確定・「キャンセル」で破棄できるようにしました。また、ドラッグで元の位置と同じ場所へドロップしただけの操作ではカスタム定義へ切り替わらないようにしました。

## 2026-12-01 — v0.22-r0.0 モジュールシンボル端子の自動順序・向き連動＆4辺グループドラッグ編集UI刷新

### 実施内容

- **デフォルト端子順序・配置辺の自動決定ルールを実装** (`src/core/catalog.ts`, `src/components/InspectorPanel.tsx`, `src/components/LiveSubcircuitPopup.tsx`):
  - ユーザーが一度もシンボル定義を変更していない状態では、キャンバス上の `MODULE_IN` / `MODULE_OUT` の座標（**Y 座標昇順、同 Y 時は X 座標昇順**）で順序番号を自動決定し、配置辺は**パーツの端子端と反対側の辺**（例：端子が右の `MODULE_IN` → 左辺、90° 回転して端子が下 → 上辺）へ自動設定するようにしました。
  - 一度でもシンボル定義を変更した後に新しい `MODULE_IN` / `MODULE_OUT` を追加した場合は、既存のカスタム配置を維持しつつ、既存の最大順序番号の次から**新規追加された端子群のみに XY 順・反対辺ルール**を自動適用します（削除されたポートも自動整理）。
- **シンボル定義画面を 4 辺グループ・ドラッグ＆ドロップ UI へ刷新＆「自動定義に戻す」ボタン追加** (`src/components/Modals.tsx`, `src/store/useProjectStore.ts`, `src/App.tsx`, `src/styles.css`):
  - 順序番号を内部管理パラメータ化し、数値入力欄を廃止しました。
  - **左・右・上・下の 4 辺グループ**へ端子を一覧表示し、端子行をつかんで同一グループ内の並び替えや別グループへのドロップによる配置辺変更ができるようにしました（タッチデバイスや素早い操作向けの補助プルダウン・上下ボタンも併用可能）。
  - カスタム定義状態から自動ルールへ一括復帰できる **「自動定義に戻す」** ボタンを追加しました。
  - 専用ユニットテストを追加しました (`tests/symbol_pins.test.ts`)。

## 2026-12-01 — v0.21-r0.0 否定信号ラベルの上線表記（`~{信号名}`）対応

### 実施内容

- **KiCad 風の否定信号上線記法 `~{信号名}` に全面対応** (`src/core/labelFormat.ts`, `src/canvas/overbarText.ts`, `src/canvas/renderer.ts`, `src/components/OverbarText.tsx`, `src/components/Modals.tsx`, `src/components/WatchWaveformPanel.tsx`, `src/components/InspectorPanel.tsx`, `src/components/TopBar.tsx`, `src/App.tsx`, `src/styles.css`, `src/core/hdl.ts`):
  - パーツのラベル名・モジュール端子（`MODULE_IN` / `MODULE_OUT` / サブ回路ピン）・ネットラベル / トンネル・ワイヤーのネットラベル・ピンホバーツールチップ・シンボル定義エディタプレビュー・ウォッチ／波形パネル・タブ名において、`~{RST}` や `WR_~{EN}`・`~{CS}/~{WE}` のように記述すると該当部分に上線（オーバーバー）を描画します。
  - Canvas 描画幅計測（トンネルの引き出し線長・ネットラベルバッジ幅・サブ回路ピンタグ幅・ツールチップ幅）も可視テキスト幅へ合わせ、上線と枠線が重ならない余白を確保しました。
  - Verilog エクスポート時は `~{RST}` → `RST_n` のように安全な負論理識別子へ自動正規化し、`RST` と衝突せずに有効な Verilog を出力します。
  - 専用ユニットテストを追加しました (`tests/label_format.test.ts`)。

## 2026-12-01 — v0.20-r5.1 開発ロードマップ拡充（教育向け FPGA エクスポート構想・LogicFlow Analog 追加）

### 実施内容

- **開発ロードマップを 4 プロダクト体制へ更新** (`docs/roadmap.md`, `docs/index.md`):
  - **LogicFlow 本体の将来オプション検証項目**として、ボードプロファイル JSON を用いた Xilinx FPGA 向け一式エクスポート（合成用 Verilog + `.xdc`/`.ucf` 制約 + Tcl スクリプトによる ISE Schematic 代替構想）を追記しました。
  - **第 4 プロダクト `LogicFlow Analog`** を追加し、Stage 1（美しい回路図エディタ＋SVG/CircuiTikZ/Typst `zap` 出力）→ Stage 2（軽量リアルタイム MNA 解析による電気・電子・電源・CMOS トランジスタ回路可視化）→ Stage 3（本格アナログ＋デジタル混在解析）の 3 段階方針および独立リポジトリ構成を整理しました。

## 2026-11-30 — v0.20-r5.0 HDLタブ色・別タブ参照中HDLエディタ配色・パレットHDLカテゴリ化・縦画面アクション右寄せ

### 実施内容

- **HDL モジュールのタブをシアン配色で視覚的に区別** (`src/components/TopBar.tsx`, `src/styles.css`):
  - 新規 HDL 作成や HDL インポートで生成された HDL ソース付きモジュールのタブに `.hdl-tab` スタイルを適用し、「新規HDL」ボタンと同系統のシアン系カラーで通常の回路図モジュールタブと一目で区別できるようにしました。
- **別タブ表示中の HDL エディタ配色変更＆ワンクリック復帰バッジ** (`src/App.tsx`, `src/components/HdlDockPanel.tsx`, `src/styles.css`):
  - HDL エディタを開いたまま非 HDL タブ等の別モジュールタブを表示している際、編集継続の利便性は維持したまま、パネル全体の枠線・ヘッダ・エディタ背景を温かみのあるアンバー系ダークトーンへ切り替え、「別タブ参照中 · `<モジュール名>` へ移動」バッジからワンクリックで元タブへ戻れるようにしました。
- **左コンポーネントパレットの HDL モジュールを「カスタムHDLモジュール」カテゴリへ集約＆区切り線追加** (`src/components/ComponentPalette.tsx`, `src/styles.css`):
  - これまでルート直下に並んでいた HDL プロジェクト群および単体 HDL モジュールを折りたたみ可能な **「カスタムHDLモジュール」** カテゴリ内にまとめ、カスタムモジュールセクションと標準ゲートカテゴリの間に水平区切り線を配置しました。
- **タッチ UI 縦画面の 2 段目タブアクションボタンを右寄せに配置** (`src/styles.css`):
  - 縦表示 2 段タブバーの「ウォッチ / 波形」「HDLソース」「シンボル定義」ボタン列を右寄せ（横スクロール安全性維持）に揃えました。

## 2026-11-30 — v0.20-r4.0 モジュール名変更の修正＆タブダブルクリック／左パレットからの名前変更対応

### 実施内容

- **モジュール名変更をインスペクタ・タブ・左パレットの 3 箇所から確実に操作できるよう改善** (`src/store/useProjectStore.ts`, `src/components/InspectorPanel.tsx`, `src/components/TopBar.tsx`, `src/components/ComponentPalette.tsx`, `src/App.tsx`, `src/styles.css`):
  - インスペクタのモジュール名入力欄が 1 文字ごとに空文字を弾くため最後の 1 文字を削除して書き換えられなかった不具合を修正し、ドラフト入力＋`Enter` / フォーカス外れ確定・`Esc` キャンセル方式へ変更しました。
  - 上部の回路タブを **ダブルクリック** してその場でインライン名前変更できるようにしました。
  - 左コンポーネントパレットのカスタムモジュール一覧および HDL モジュールツリーに **名前変更ボタン（鉛筆アイコン）** を追加し、スマートフォン／タブレットでもワンタップで変更できるようにしました。
  - リネーム時、配置済み `SUBCIRCUIT` インスタンスのラベルが旧モジュール名（デフォルト）のままの場合は自動的に新しいモジュール名へ同期します。

## 2026-11-30 — v0.20-r3.0 スマホ横画面コンパクトヘッダ＆iPad横向きタッチUI検出（3軸レスポンシブ分離）

### 実施内容

1. **レスポンシブ判定を「タッチ UI」「画面幅」「短辺横画面」の 3 軸へ分離** (`src/App.tsx`, `src/styles.css`, `src/components/TopBar.tsx`, `src/components/LiveSubcircuitPopup.tsx`):
   - **軸 1（タッチ UI: `(pointer: coarse)` / `<= 900px` / `<= 520px` 高さ）**: iPad 横向きを含め、タッチ主体デバイスではすべてオーバーレイドロワー（初期閉）・タッチ用リサイズグリップバー（下部＆右側ドッキング双方対応）・PC 専用入力モード切替の非表示・パレットタッチ操作ヒントを適用するようにしました。
   - **軸 2（画面幅: `<= 900px`）**: HDL エディタの「右側／下部ドッキング切替ボタン」の非表示条件を画面幅のみに限定し、**iPad 横向き（`> 900px`）ではタッチ UI のまま HDL 右側ドッキング切替を利用可能**にしました（縦長狭幅画面のみでタブ／アクションを 2 段表示）。
   - **軸 3（スマホ横画面: `max-height: 520px`）**: タブ列とアクション列を 1 段のコンパクト横並びへ戻し、ロゴ文字を省略（アイコン＋バージョン表示のみ）してツールバー・タブ・フローティングボタン・ライブポップアップ初期サイズをスリム化し、縦方向のキャンバス表示領域を大幅に確保しました。

## 2026-11-30 — v0.20-r2.0 分離実行モード時のサブモジュール長押し即時ライブ拡大＆「回路全体を表示」メニュー統一

### 実施内容

1. **分離実行モードでのサブモジュール長押し即時ライブ内部拡大（LINE プレビュー風）** (`src/components/CircuitCanvas.tsx`):
   - 分離実行モード（`editLocked`）中にサブモジュールインスタンスを約 0.3 秒長押し（タッチ・マウス左押し双方に対応）すると、指やボタンを離すのを待たず直ちにライブ内部拡大ポップアップが展開されるようにしました。
2. **「回路全体を表示 (ズーム調整)」を空白キャンバスの右クリック／長押しメニューのみへ統一** (`src/components/ContextMenu.tsx`, `src/styles.css`):
   - 分離実行モード中にパーツやワイヤー上のコンテキストメニューにも表示されていた「回路全体を表示 (ズーム調整)」を空白キャンバス専用へ統一し、編集モードとメニュー構造を一致させました。

## 2026-11-30 — v0.20-r1.0 ズーム時に背景グリッドドットが十字グリッド・配線とズレる不具合を修正

### 実施内容

- **背景グリッドドットの描画周期を浮動小数点精度で十字グリッドと完全一致化** (`src/canvas/renderer.ts`):
  - `getDotTileCanvas()` がタイル幅を整数（`Math.round(step)`）へ丸めてそのまま繰り返していたため、端数ズーム時にドット間隔と十字グリッド（実数 `step` 周期）・グリッド配線の間で累積位相ズレや飛びが発生していた不具合を修正しました。
  - 2 倍解像度の中央配置ドットタイルを正確な比率 `scale = step / tilePx` でスケーリング描画する方式へ改め、単一 GPU `fillRect` の高速さを維持したまま任意のズーム倍率で十字グリッド交点・配線グリッドと完全に一致するようにしました。

## 2026-11-30 — v0.20-r0.0 数値表示器の固定小数点表示＆実行中フォーマット変更、実機風7セグ形状、KiCad風ネットラベル刷新

### 実施内容

1. **数値表示器 (`NUM_DISPLAY`) の固定小数点表示対応＆分離実行モード中の表示形式編集許可** (`src/core/logic4.ts`, `src/core/types.ts`, `src/store/useProjectStore.ts`, `src/components/InspectorPanel.tsx`, `src/styles.css`, `src/canvas/renderer.ts`, `tests/logic_correctness.test.ts`):
   - インスペクタの「ビット幅」直下に **小数点位置（小数部ビット数 `fracBits`: `0 〜 bitWidth`、デフォルト `0`）** を追加しました。
   - **全基数での正確な固定小数点フォーマット** (`formatValue`) を実装：
     - **DEC / SIGNED**: `BigInt` 演算により 2 進小数を正確に 10 進変換（2 進固定小数点は循環小数にならないため末尾 0 を省略し、最大小数点以下 6 桁で綺麗に丸め表示）。
     - **HEX**: 小数点位置が 4 の倍数でない場合でも、整数部は小数点から左へ 4bit 単位（上位 0 埋め）、小数部は小数点から右へ 4bit 単位（下位 0 埋め、例: `f=1` の `0.5` → `0x0.8`、`f=3` の `0.625` → `0x0.A`）で数学的に厳密な 16 進小数を表示。
     - **BIN**: 小数点位置に `.` を挿入して 4 値 (`0/1/X/Z`) そのまま表示。
   - 小数部設定時は数値表示器下部に Q 表記（例: `DEC · Q4.4`）を表示し、桁数に応じてフォントサイズを自動フィットさせます。
   - **分離実行モード（回路ロック中）でも `NUM_DISPLAY` の表示基数・小数点位置だけはインスペクタからライブ変更可能** にしました（回路構造・順序回路状態・HDL 分離フラグへ一切影響なし）。
2. **7セグメント表示器 (`SEVEN_SEG`) のセグメントを実機風チャンファー（斜め切り落とし六角バー）形状へ刷新** (`src/canvas/renderer.ts`):
   - 角丸の単純な線分描画から、両端を 45° 斜めに切り落とした 6 頂点ポリゴンバー＋内側ベゼル枠へ変更し、実機の 7 セグ LED モジュールに近い立体感と視認性を実現しました。
3. **ネットラベル / トンネル (`TUNNEL`) を KiCad 風の最小六角シンボル＋外ラベル表示へ刷新** (`src/canvas/renderer.ts`, `src/core/catalog.ts`):
   - `MODULE_IN` / `MODULE_OUT` の五角形ポートブロックと紛らわしかったデザインを刷新し、端子根元に最小の六角シンボル＋信号色の下線を引き、ラベル名をシンボル外へ表示する KiCad ライクな見た目へ変更しました（180° 回転時も文字が上下逆転しないよう自動正立）。

## 2026-11-30 — v0.19-r7.0 スマホ慣性パン移動中のキャンバス描画振動（二重rAF・React state巻き戻し競合）を修正

### 実施内容

- **慣性スクロール中に移動ベクトル方向へ振動していた描画バグを根本修正** (`src/components/CircuitCanvas.tsx`):
  - 慣性 `requestAnimationFrame` ループ内からさらに `scheduleVpUpdate`（別 rAF）経由で `setVp` を呼んでいたこと、および React レンダー時に `vpStateRef.current = vp` が古い state 値で上書きされていたことにより、描画ビューポートが 1 フレーム前と最新位置の間で往復振動する競合が起きていました。
  - `vpStateRef` を唯一の真実（Single Source of Truth）へ整理し、慣性移動中は各 VSync フレームで `vpStateRef` を直接更新して `drawCanvasNow()` で即座に描画、停止・キャンセル時にのみ `setVp()` で React 状態を同期する構成へ変更しました（タブ切替・フィット・ズームボタンも `setVpSynced` で一元同期）。

## 2026-11-30 — v0.19-r6.0 スマートフォン1本指パン移動への慣性減速スクロール対応

### 実施内容

- **スマートフォン 1 本指パン移動へ滑らかな指数減速（慣性スクロール）を追加** (`src/canvas/hitTest.ts`, `src/components/CircuitCanvas.tsx`, `src/components/LiveSubcircuitPopup.tsx`, `tests/catalog_routing_hittest.test.ts`):
  - 指を離す直前約 100ms のタッチ履歴から初速を算出する `computeTouchPanVelocity()` と、60Hz / 120Hz 等のリフレッシュレートに依存せず同一の滑らかな減速曲線を描く `stepInertiaVelocity()`（指数減衰時定数 `280ms`）を実装しました。
  - トップレベルキャンバスとライブ内部拡大ポップアップの双方に適用し、指を離すと自然に減速して停止します（指を止めてから離した場合は慣性を発生させず、減速中の再タッチ・ズーム・マウス操作で即座に停止）。

## 2026-11-29 — v0.19-r5.1 今後の開発ロードマップ & リポジトリ構成方針ドキュメントを追加

### 実施内容

- OKF ナレッジドキュメントとして [`docs/roadmap.md`](./docs/roadmap.md) を新設し、[`docs/index.md`](./docs/index.md) へ登録しました（LogicFlow 本体 / LogicFlow Visualizer for VSCode / LogicFlow Power Simulator の 3 プロダクト構成、RTL カタログ拡張・Rust コア設計、ハイブリッドモノレポ移行戦略、段階的フェーズを整理）。

## 2026-11-29 — v0.19-r5.0 スマートフォンでの配線経路ドラッグ編集対応＆実行ロック時の配線ハンドル非表示

### 実施内容

1. **スマートフォンでの配線経路編集（アンカー直接ドラッグ＆長押しドラッグ）に対応** (`src/components/CircuitCanvas.tsx`):
   - リアルタイム編集時および分離編集時に、**選択中ワイヤーのアンカーポイント（線分中点ピル・角頂点ハンドル）を触ってそのままドラッグ**するだけでマウス操作と同様に配線経路を調整できるようにしました（タッチしやすい `22px` の当たり判定とドラッグ中のハイライト表示付き）。
   - 未選択の配線でも **約 0.3 秒長押し→そのままドラッグ** で線分を直接移動でき、**動かさず指を離せば従来どおり配線コンテキストメニュー** が開くようにしました（ドラッグ終了時に `simplifyPolyline` で余分な経由点も自動整理）。
2. **分離実行モード（回路ロック中）の配線編集ハンドル非表示** (`src/canvas/renderer.ts`, `src/components/CircuitCanvas.tsx`):
   - `RenderContextState` に `editLocked` を追加し、分離実行モード中は選択ワイヤーのアンカーポイントやホバー時の中点ヒント・リサイズカーソルを表示・反応させないようにしました。

## 2026-11-29 — v0.19-r4.0 Hi-Z (`Z`) ワイヤーの破線表示を復活

### 実施内容

- **Hi-Z (`Z`) 状態の配線を青い破線表示へ変更** (`src/canvas/renderer.ts`, `docs/features.md`):
  - 通常キャンバスでは `[8, 6]`、ライブ内部ミニチュア表示では `[5, 4]` の破線ラインで Hi-Z 状態を描画するようにし、`0`/`1`/`X` の実線やシアン系の選択ハイライトと一目で区別でき、波形タイムチャートの Hi-Z 破線表現とも統一されるようにしました。

## 2026-11-29 — v0.19-r3.0 キャンバス左下 X, Y 座標表示が 0, 0 固定になる不具合を修正

### 実施内容

- **キャンバス下部ステータスバーの `X, Y` 座標リアルタイム更新を復旧＆タッチ操作対応** (`src/components/CircuitCanvas.tsx`):
  - 配線中 (`wiring`) のみ `setCursorWorld()` を呼んでいたため、通常操作時に左下の座標表示が常に `X: 0, Y: 0` のまま更新されなくなっていた不具合を修正しました。
  - React の再描画コストを増やさない直接 DOM 更新（`coordsSpanRef` + `lastCoordsRef`）により、デスクトップのマウス移動・ホイール／トラックパッド操作に加え、スマートフォンのタップ・パーツドラッグ・1 本指パン／2 本指ピンチ時にも滑らかに座標が更新されるようにしました。

## 2026-11-29 — v0.19-r2.0 全ビット不定値 (`X`) の幅拡張を全ビット `X` 維持へ修正（2桁7セグの `EE` 表示統一）

### 実施内容

- **幅の狭い全ビット `X` 信号（例: 1bit `X` / 衝突 `X`）を広幅ネットへ拡張する際のパディングを修正** (`src/core/logic4.ts`, `tests/logic_correctness.test.ts`):
  - `fitValueWidth()` および `resolveValues()` にて、全ビットが `Z` の場合に全ビット `Z` へ拡張するのと同様に、全ビットが `X` の場合も上位ビットを `0` ではなく **`X`** で拡張するように変更しました。
  - これにより、1bit の不定値 `X` を 2 桁モード 7セグメント表示器へ接続した際に `0E` ではなく **`EE`** と表示され、Hi-Z 時の **`--`** 表示と一貫した挙動になります（数値表示器の HEX 表示も `0x0X` ではなく `0xXX`）。

## 2026-11-29 — v0.19-r1.0 7セグメント表示器の HEX 表示桁数上限を 2 桁 (8bit) 固定へ調整

### 実施内容

- **7セグメント表示器 (`SEVEN_SEG`) の HEX モード桁数上限を 2 桁 (8bit) 固定へ整理** (`src/core/catalog.ts`, `src/core/types.ts`, `src/components/InspectorPanel.tsx`, `tests/catalog_routing_hittest.test.ts`):
  - 実視認性・省スペース性の観点から選択肢を **`1桁 (4bit)` / `2桁 (8bit)`** の 2 段階に絞り、8bit 超の表示は `NUM_DISPLAY` へ明確に役割分担しました（既存の保存データで 3〜4 桁が指定されていた場合も安全に 2 桁へクランプされます）。

## 2026-11-29 — v0.19-r0.0 7セグメント表示器の多桁 HEX 表示（1〜4桁 / 最大16bit）対応

### 実施内容

- **7セグメント表示器 (`SEVEN_SEG`) に 1〜4 桁 HEX 表示設定を追加** (`src/core/types.ts`, `src/core/catalog.ts`, `src/canvas/renderer.ts`, `src/components/InspectorPanel.tsx`, `src/store/useProjectStore.ts`, `tests/catalog_routing_hittest.test.ts`):
  - パレットのパーツ数を増やさず、既存 `SEVEN_SEG`（HEX モード）のプロパティに **表示桁数（`1桁 4bit` / `2桁 8bit` / `3桁 12bit` / `4桁 16bit`、上限 4 桁固定）** を追加しました（16bit 超の表示は `NUM_DISPLAY` へ役割分担）。
  - 桁数に応じて本体横幅と入力端子ビット幅・位置が自動調整され、接続中のワイヤーも自動再配線されます。
  - 各 4bit ニブルごとに独立して 4 値デコード（`X` は橙 `E`、`Z` は青 `-`、確定値は緑の 16 進表示）を行うほか、不足ビットの MSB `0` パディングおよび超過ビットの下位ビット切り捨てにも対応しています。
  - `NUM_DISPLAY`（例: 8bit）から `SEVEN_SEG` へパーツ差し替えした際は、ビット幅から自動的に適切な桁数（2桁 8bit 等）を引き継ぐようにしました。

## 2026-11-29 — v0.18-r8.0 ビット幅不一致接続の MSB 0 パディング／下位ビット切り捨て＆出力端子色の厳密化

### 実施内容

1. **ビット幅の異なる端子同士を接続した際の信号解決を改善** (`src/core/logic4.ts`, `src/core/simulator.ts`, `tests/logic_correctness.test.ts`):
   - `fitValueWidth` を新設し、アクティブなドライバが接続先ビット幅より狭い場合（例: 1bit スイッチや 1bit `TRIBUF` を 4bit `SEVEN_SEG` へ直結した場合）は不足する上位ビット（MSB 側）を `0` パディングするように変更しました。これにより、`0` 入力時に配線や 7セグが誤って Hi-Z（青）になる不具合を解消しました。
   - ドライバが全ビット `Z`（ディセーブル時の `TRIBUF` や未駆動ネット）の場合は従来どおり全ビット `Z`（Hi-Z）を維持します。
2. **超過ビット幅接続時の下位ビット切り捨て表示＆出力端子の自己駆動色表示** (`src/canvas/renderer.ts`):
   - `SEVEN_SEG`（HEX 4bit / Direct 7bit）・`NUM_DISPLAY`・`LED`・ピンツールチップが接続先の必要ビット幅に合わせて下位ビットのみを参照するよう統一し、超過幅バス接続時も下位ビットで正しく表示されるようにしました（例: 8bit `0x2A` を 4bit 7セグへ接続すると下位 4bit の `A` を表示）。
   - 出力ピン（`out`）の描画色およびツールチップ・`CONST` 本体は発振時を除き常にドライバ自身の駆動値（`pinDrivenValues`）を表示するようにし、幅違いのネットやバス競合時にドライバ自身の端子色が誤表示されないようにしました。

## 2026-11-29 — v0.18-r7.0 ライブ内部拡大ポップアップのスマホタッチ操作統一＆2ビット加算器サンプルの初期配置改善

### 実施内容

1. **ライブ内部拡大ポップアップのスマートフォン向けタッチ操作をトップレベルキャンバスと同等に改善** (`src/components/LiveSubcircuitPopup.tsx`, `src/styles.css`):
   - ポップアップ内キャンバスで **1 本指ドラッグによる滑らかなパン移動**、**2 本指ピンチズーム＆パン（2 本指→1 本指へのシームレスな引き継ぎ対応）**、**子サブモジュールのダブルタップ潜入** に対応しました。
   - `touchstart` での既定動作抑止および `-webkit-touch-callout: none` / `-webkit-user-select: none` / `touch-action: none` の適用により、iOS Safari 等でタップ時に画面全体が一瞬青くフラッシュする現象を解消しました。
   - ポップアップのヘッダドラッグ移動と右下リサイズハンドルもタッチ操作に対応させ、狭幅画面ではリサイズ領域を `24×24px` へ拡大しました。
   - あわせて、`LiveSubcircuitPopup` 内で `screenToWorld` に誤った 3 引数を渡していた既存のホバー／ダブルクリック座標変換バグを修正しました。
2. **サンプル回路 `2bit_Adder_Live` の初期レイアウトを水平方向へゆとりある段階配置へ改善** (`src/core/samples.ts`, `tests/catalog_routing_hittest.test.ts`):
   - `FA_Bit0` と `FA_Bit1` を水平方向にずらした段階配置とし、入力スイッチ・加算器・結合スプリッタ・LED・7セグ/数値表示器の各列間隔を広げることで、キャリー線 (`C1`) の折り返し迂回や密集による不自然な配線迂回を解消しました（全 15 本の配線が左→右へ最小屈折で通ることをテストで検証）。

## 2026-11-28 — v0.18-r6.1 `main` ship 時のリリースタグ運用ルールを明文化

### 実施内容

- [`docs/versioning.md`](./docs/versioning.md) に `main` への ship 時の Git タグ運用ルール（初回 `vx.y.0`、同一 `vx.y` での追加バグ修正 ship は内部リビジョン `z` を用いる `vx.y.z`、未出荷 `y` の飛び番許容）を追記しました。

## 2026-11-28 — v0.18-r6.0 HDLドッキング切替ボタンの右上固定・スマホ非表示＆タッチ高さリサイズ対応

### 実施内容

1. **HDL エディタの「右側/下部にドッキング」ボタンを右上隅 (`×` の左隣) へ固定＆スマホ非表示** (`src/components/HdlDockPanel.tsx`, `src/App.tsx`, `src/styles.css`):
   - デスクトップでは右側ドッキング時などヘッダが折り返す場面でも、ドッキング位置切替ボタンが常に `×` ボタンの左隣（右上隅）に固定配置されるようにしました。
   - スマートフォン幅 (`<= 900px`) では右側ドッキングを行わないため切替ボタンを非表示にし、画面幅が狭くなった際は自動で下部ドッキングへ戻すようにしました。
2. **スマートフォンでの HDL エディタ＆波形パネルの高さタッチリサイズ対応** (`src/components/HdlDockPanel.tsx`, `src/components/WatchWaveformPanel.tsx`, `src/styles.css`):
   - 下部ドッキングパネル上端のリサイズハンドルへタッチドラッグ (`touchstart`/`touchmove`) 処理と、モバイル幅での視認性・操作性に優れた 18px グリップバーを追加し、指で上下にドラッグしてエディタ・波形パネルの高さを自在に調整できるようにしました。

## 2026-11-28 — v0.18-r5.0 スマートフォン下部ステータスバーの崩れ解消＆コンパクト最適化

### 実施内容

- **キャンバス下部ステータスバーのレイアウト最適化** (`src/components/CircuitCanvas.tsx`, `src/styles.css`):
  - `.status-chip`・`.mode-seg`・`.input-mode-toggle` に `white-space: nowrap; flex-shrink: 0;` を設定し、`X, Y` 座標や状態チップが狭幅時に縦書きへ折り返す崩れを完全に解消しました。
  - スマートフォン幅 (`<= 900px`) ではデスクトップ専用の入力モード切替（`自動 / トラックパッド / マウス`）と重複する配線モードチップを非表示にし、左側に座標・LIVE 状態、右側にコンパクトなズーム操作が 1 行ですっきり収まるよう調整しました（iOS PWA ホームインジケータ向けの `env(safe-area-inset-bottom)` 余白にも対応）。

## 2026-11-28 — v0.18-r4.0 タブ追加ボタンの縦書き崩れ修正・フローティング開閉ボタンのラベル表示・カタログヒント2段配置

### 実施内容

1. **横スクロール発生時の「新規モジュール」「新規HDL」ボタン縦書き崩れを修正** (`src/styles.css`):
   - `.circuit-tab` および `.tab-add` に `flex-shrink: 0; white-space: nowrap;` を設定し、スマートフォン等でタブ数が増えて横スクロールが発生してもボタン文字列が縦書きに潰れないようにしました。
2. **サイドバー非表示時のフローティングボタンへラベルを追加** (`src/App.tsx`, `src/styles.css`):
   - キャンバス左上／右上のフローティングボタンにそれぞれ **「コンポーネントを開く」「インスペクタを開く」** ラベルを表示し、モバイル幅では上部バナー位置 (`top: 48px`) を調整して重なりを防ぎました。
3. **コンポーネントカタログのヒント文言をタイトル下へ移動** (`src/components/ComponentPalette.tsx`, `src/styles.css`):
   - 「ドラッグ or クリック配置」（モバイル時は「右ドラッグ or タップ配置」）を「コンポーネント」の右横ではなく直下の行へ配置し、ヘッダの見やすさを向上しました。

## 2026-11-28 — v0.18-r3.0 スマホ長押しコンテキストメニュー復帰＆タブ／アクションバーの2段分離

### 実施内容

1. **スマートフォン長押し後の静止リリースでコンテキストメニュー（右クリックメニュー）を表示** (`src/components/CircuitCanvas.tsx`, `src/components/ContextMenu.tsx`, `src/styles.css`):
   - パーツ上で約 0.3 秒長押ししたあと、ドラッグ移動せずにそのまま指を離した場合に、デスクトップの右クリックメニューと同じコンテキストメニューを開くようにしました（そのままドラッグすれば従来どおりパーツ移動）。
   - ワイヤー上・空白キャンバス上・実行モード中のパーツ上での 0.3 秒長押しでも同様にコンテキストメニューを開けるようにし、メニュー外タップ（`touchstart`）での即時クローズと狭幅画面向けの表示位置クランプ・スクロールにも対応しました。
2. **スマートフォン幅 (`<= 900px`) で回路タブ行とアクション行を 2 段へ分離** (`src/styles.css`):
   - 回路タブ列（`.tabs-list`）とアクションボタン列（`ウォッチ / 波形`・`HDLソース`・`シンボル定義`）を別々の横幅いっぱい 2 段に分離し、タブが右側のボタンに圧迫されず広く見えるようにしました。
   - モバイル用ドロワーとバックドロップの配置を `.workspace-main` 基準の `position: absolute; top: 0; bottom: 0;` へ変更し、ヘッダ高さが変わっても隙間・重なりが起きないようにしました。

## 2026-11-28 — v0.18-r2.0 スマホ1本指パン・長押しパーツ移動・タップ青フラッシュ抑止・閉じるボタン右上固定・HDLインスタンス信号警告

### 実施内容

1. **スマートフォン向けキャンバス操作性の大幅改善** (`src/components/CircuitCanvas.tsx`, `src/styles.css`):
   - **1 本指ドラッグによるキャンバス移動（パン）** に対応し、2 本指ピンチズーム＆パンからの指離し遷移もシームレス化しました。
   - **パーツの長押し（約 0.3 秒）ドラッグ移動** に対応しました（移動中は上部バナー＋ハプティクス通知付きでグリッドスナップ・自動再配線しながら移動可能、300ms 未満の即スワイプはそのままキャンバスパンになります）。
   - キャンバスおよびアプリ全体へ `-webkit-tap-highlight-color: transparent`・`-webkit-touch-callout: none`・`-webkit-user-select: none` および非パッシブ `touchstart` の `preventDefault()` を適用し、iOS Safari / PWA でコンポーネントをタップした際に画面全体が一瞬青く光る現象を解消しました。
   - スマホでの端子タップ配線・サブモジュールのダブルタップライブ拡大・トグル／ボタ操作もタッチ専用ハンドラで安定動作するようにしました。
2. **波形ウォッチ＆HDL エディタの閉じる (`×`) ボタンを厳密に右上固定** (`src/components/WatchWaveformPanel.tsx`, `src/components/HdlDockPanel.tsx`, `src/styles.css`):
   - 狭幅画面でヘッダ内のコントロール列が折り返しても、`×` ボタンが常にヘッダ右上隅へ固定配置されるようにしました。
3. **HDL 論理合成時のモジュールインスタンス未宣言信号・存在しないポート警告** (`src/core/hdl.ts`, `tests/hdl_editor_diagnostics.test.ts`):
   - モジュールインスタンス化において、親モジュール内に宣言されていない信号が接続された場合および対象モジュールに存在しないポート名が指定された場合に、論理合成時の警告として明示報告するようにしました。

## 2026-11-28 — v0.18-r1.0 HDLエディタの編集中ハイライト・VS Codeショートカット・構文エラー診断＆Discord OGP改善

### 実施内容

1. **HDL エディタの編集中リアルタイム構文ハイライト＆VS Code 風ショートカット** (`src/core/hdlEditor.ts`, `src/components/HdlDockPanel.tsx`, `src/styles.css`):
   - 編集モードでも透過 `<textarea>`＋同期ハイライト `<pre>` オーバーレイによりリアルタイムのシンタックスハイライト表示に対応しました。
   - VS Code 準拠の基本ショートカットとエディタ内 Undo/Redo (`Ctrl/Cmd+Z`, `Ctrl/Cmd+Shift+Z` / `Ctrl+Y`) を実装しました：`Ctrl/Cmd+X`（未選択時の行丸ごと切り取り）、`Ctrl/Cmd+C`（未選択時の行コピー）、`Alt+↑/↓`（行／選択ブロックの上下入れ替え）、`Shift+Alt+↑/↓`（行複製）、`Ctrl/Cmd+Shift+K`（行削除）、`Ctrl/Cmd+/`（`//` コメント切替）、`Tab` / `Shift+Tab`（複数行インデント／アウトデント）、`Enter`（自動インデント）。
2. **HDL 構文チェック＆エラー診断（誤構文のサイレント論理合成を防止）** (`src/core/hdlDiagnostics.ts`, `src/components/HdlDockPanel.tsx`, `src/styles.css`):
   - 括弧・ブロック (`module/endmodule`, `begin/end`, `case/endcase`) 不一致、セミコロン欠落、`assign` 不正、モジュール直下の `assign` 書き忘れ、未宣言信号タイポ警告などを行番号付きでリアルタイム診断し、ガタードット・行ハイライト・クリックジャンプ付き診断バーで可視化しました。
   - 構文エラーが残っている場合は「論理合成して反映」を安全にブロックし、該当行と理由を赤バナーで通知します。
3. **Discord 等向け OGP 画像の 24-bit RGB PNG 最適化・メタタグ・配信ヘッダ整備** (`public/og-image.png`, `public/_headers`, `index.html`, `public/sw.js`):
   - `og-image.png` を不要な透過チャネル無しの標準 24-bit RGB sRGB PNG へ最適化し、`index.html` に `og:image:secure_url` / `og:image:type="image/png"` / キャッシュバストクエリ (`?v=18`) を追加、Cloudflare Workers Assets 用 `public/_headers` を配置しました。
4. **ユニットテスト追加** (`tests/hdl_editor_diagnostics.test.ts`):
   - VS Code ショートカット全種、構文エラー／未宣言信号警告、および実世界 SystemVerilog (`docs/test_hdl/td4/*.sv`, `cic_decimator.sv`) での誤検出ゼロを検証するテストを追加しました。

## 2026-11-28 — v0.18-r0.0 タブドラッグ並び替え機能＆OGP画像の実回路刷新

### 実施内容

1. **回路タブのドラッグ＆ドロップ並び替え機能** (`src/core/tabs.ts`, `src/store/useProjectStore.ts`, `src/components/TopBar.tsx`, `src/App.tsx`, `src/styles.css`):
   - 上部タブバーの回路タブをドラッグ＆ドロップで任意の順番に入れ替えられるようにしました（ドラッグ中の挿入位置を示すシアン色のドロップインジケータ付き、順序は `localStorage` へ自動保存）。
   - DOM 非依存の純粋関数 `reorderOpenTabIds` を `src/core/tabs.ts` に実装し、回帰ユニットテストを `tests/debug_watch_popup.test.ts` に追加しました。
2. **OGP プレビュー画像 (`public/og-image.png`) を論理的に正確な実回路へ刷新** (`public/og-image.png`, `public/sw.js`):
   - AI 生成の非実在回路から、トグル入力 (`A=1`, `B=1`) の **半加算回路 (`XOR` → `S=0`, `AND` → `C=1`)**＋2bit バス結合 (`{C, S} = 2'b10`) → **7 セグメントディスプレイ (`2` 表示)**＋**トライステートバッファ (`EN=0` → `Z`)** → **LED (`Hi-Z` 青色発光)**＋同期 4 値波形ストリップを備えた、電気的・論理的に完全に正しい回路プレビューへ刷新しました。

## 2026-11-28 — v0.17-r2.0 全タブ閉じ対応（純粋なタブ閉鎖・0タブスタート画面）

### 実施内容

1. **タブの `×` ボタンを「純粋にタブを閉じるだけ」の挙動へ統一し、最後のタブも含め全タブを閉じられるように対応** (`src/core/tabs.ts`, `src/store/useProjectStore.ts`, `src/components/TopBar.tsx`, `src/components/ComponentPalette.tsx`):
   - `resolveOpenTabIds` / `closeCircuitTabState` を新設し、`openTabIds: []`（全タブ閉鎖）と `undefined`（旧データ互換）を明確に区別しました。
   - タブの `×` をクリックしてもモジュール定義は削除されずプロジェクト＆左パレットにそのまま保持されるようになり、最後の 1 タブも閉じられるようになりました（モジュール本体の削除は左パレットのゴミ箱ボタンから実施）。
   - 0 タブ状態で左パレットのカスタムモジュール／HDL モジュールをクリックすると、そのまま新しいタブとして即オープンします。
2. **0 タブ時のエンプティステート（スタート画面）＆ Null 安全化** (`src/App.tsx`, `src/components/InspectorPanel.tsx`, `src/styles.css`):
   - 全タブを閉じた際、キャンバス領域に「新規モジュール」「新規HDL」「HDL読込」およびプロジェクト内モジュールのクイック起動チップを備えたスタート画面を表示し、インスペクタ・ツールバーも 0 タブ状態を安全にハンドリングするようにしました（0 タブ中はシミュレーションも自動休止）。
3. **ユニットテスト追加** (`tests/debug_watch_popup.test.ts`):
   - `resolveOpenTabIds`・純粋タブ閉鎖・MRU 復帰・0 タブ遷移の回帰テストを追加しました。

## 2026-11-28 — v0.17-r1.0 高コントラスト透過ファビコン刷新・サイドバー開閉時のCanvas引き伸ばし解消・フローティング開閉ボタン化

### 実施内容

1. **高コントラスト透過ファビコン＆アプリアイコン刷新** (`public/favicon.svg`, `public/favicon-32.png`, `public/icon-192.png`, `public/icon-512.png`, `public/apple-touch-icon.png`, `index.html`, `public/sw.js`):
   - `<link rel="icon">` 用の `favicon.svg` および新設の `favicon-32.png` を背景透過・太線シルエット＋暗色エッジ＋鮮明なシアン／発光グリーン・ホワイト波形の超高コントラスト設計へ刷新し、ライト／ダークどちらのブラウザタブでも 16×16px でくっきり視認できるようにしました。
   - PWA / ホーム画面アイコン (`icon-192.png`, `icon-512.png`, `apple-touch-icon.png`) も同じく高コントラストなシャープ造形へ更新し、Service Worker のキャッシュ名を `logicflow-static-v0.17-r1` へ更新しました。
2. **インスペクタ等サイドバー開閉アニメーション時の Canvas 引き伸ばし解消** (`src/components/CircuitCanvas.tsx`, `src/styles.css`):
   - `.circuit-canvas` の `width: 100%; height: 100%` による CSS スケーリングと `ResizeObserver` 経由の非同期 React 再描画による 1 フレーム遅延が原因で、インスペクタ開閉アニメーション中に回路描画が横方向へ引き伸ばされて見えていた不具合を修正しました。
   - `.circuit-canvas` を絶対配置＋JS による実ピクセル CSS サイズ同期（`canvas.width / dpr === style.width` を常に保証）とし、`ResizeObserver` 内でペイント前に同期再描画 (`drawCanvasNow`) する方式へ変更。あわせてデスクトップ版 `.sidebar-slot` の開閉時の隙間 (`transform` 重複) も解消しました。
3. **サイドバー開閉ボタンを各パネルヘッダ＆キャンバス上フローティング配置へ移動** (`src/components/TopBar.tsx`, `src/components/ComponentPalette.tsx`, `src/components/InspectorPanel.tsx`, `src/App.tsx`, `src/styles.css`):
   - 上部ツールバー左右のサイドバー切替ボタンを撤去し、左コンポーネントパレット／右インスペクタのヘッダ内（従来の `×` ボタン位置）へ移設しました。
   - サイドバーが非表示のときは、キャンバス左上／右上に半透明ガラス調のフローティング表示ボタンが滑らかに現れるようにしました。

## 2026-11-28 — v0.17-r0.0 Web メタ・アイコン/OGP・PWA 対応・左上バージョン表記・新規 HDL モジュール作成・スマホ対応＆サイドバー/ポップアップアニメーション

### 実施内容

1. **Web ページアイコン・OGP プレビュー画像・メタタグ・PWA 有効化** (`public/`, `index.html`, `src/main.tsx`):
   - LogicFlow 専用の SVG ファビコン (`public/favicon.svg`)・PWA/ホーム画面アイコン (`public/icon-192.png`, `public/icon-512.png`, `public/apple-touch-icon.png`)・1200×630 の OGP プレビュー画像 (`public/og-image.png`) を生成・設定しました。
   - `index.html` に `description` / Open Graph (`og:title`, `og:description`, `og:image`, `og:url`) / Twitter Card / `theme-color` / `manifest.webmanifest` を設定しました。
   - `public/manifest.webmanifest` と軽量 Service Worker (`public/sw.js`、HTML は Network-first・静的アセットは Stale-while-revalidate) を追加し、プロダクションビルドでオフライン起動・独立ウィンドウインストール（PWA）に対応しました。
2. **ヘッダ左上のバージョン表記 (`vx.y`)** (`src/core/version.ts`, `src/components/TopBar.tsx`, `src/styles.css`):
   - `package.json` のバージョンから `vx.y`（ホバー時はフル表記 `vx.y-rz.w`）を自動生成する `formatAppVersion` を追加し、左上 `LogicFlow` ロゴの直後に表示しました。
3. **新規モジュールを最初から HDL で制作できる機能** (`src/store/useProjectStore.ts`, `src/components/TopBar.tsx`, `src/components/HdlDockPanel.tsx`, `src/App.tsx`):
   - タブバーの「新規モジュール」の隣に **「新規HDL」** ボタンを追加しました。モジュール名を指定すると最小の SystemVerilog テンプレートを生成・論理合成してタブを作成し、ドッキング HDL パネルをそのまま編集モードで開きます。
4. **スマートフォン対応 & 左右サイドバー開閉・ライブポップアップ拡大アニメーション** (`src/App.tsx`, `src/components/TopBar.tsx`, `src/components/ComponentPalette.tsx`, `src/components/InspectorPanel.tsx`, `src/components/LiveSubcircuitPopup.tsx`, `src/styles.css`):
   - 左右サイドバー（パーツパレット／インスペクタ）の開閉トグルと左右スライドアニメーションを実装しました。
   - スマートフォン等の狭幅画面 (`<= 900px`) では左右サイドバーが初期状態で閉じたドロワー表示になり、左カタログからパーツを **ドラッグ＆ドロップ（タッチの右方向ドラッグ／長押しドラッグ含む）で取り出した場合は自動で左サイドバーが閉じてキャンバスへ配置**、**タップで取り出した場合はサイドバーを閉じずに連続配置でき、ユーザーが手動で閉じてキャンバスへ戻る** 操作を実現しました。
   - ライブ内部拡大ポップアップの表示・閉鎖時にスムーズな拡大縮小（スケール＋フェード）アニメーションを付与しました。

## 2026-11-28 — v0.16-r6.0 ダブルクリックでのライブ内部拡大・タブ閉鎖時の直前タブ復帰・ウォッチリスト永続化

### 実施内容

1. **サブモジュールのダブルクリック挙動をライブ内部拡大ポップアップ優先に変更** (`src/components/CircuitCanvas.tsx`):
   - キャンバス上のサブモジュールインスタンスをダブルクリックすると、別タブではなく **ライブ内部拡大ポップアップ（親の信号反映）** が開くように変更しました（`Shift + ダブルクリック`、右クリックメニュー、インスペクタ、ポップアップ内「別タブで編集」から従来の独立タブ表示が可能）。
2. **タブ閉鎖時に直前に開いていたタブ (MRU 履歴) へ戻るよう改善** (`src/store/useProjectStore.ts`):
   - 訪問タブ履歴（MRU スタック）をセッション内で追跡し、現在開いているタブを閉じた際に先頭タブではなく **直前に閲覧していたタブ** へ自動復帰するよう改善しました。
3. **ウォッチリストのブラウザリロード永続化** (`src/core/debug.ts`, `src/App.tsx`):
   - `parseStoredWatchTargets` / `pruneWatchTargets` を追加し、登録済みウォッチ信号（並び順・表示基数を含む）を `localStorage` (`logicflow_watch_v1`) へ自動保存・復元するよう対応しました（削除された回路／配線／ゲートを参照する古い項目は自動整理）。
4. **テスト・仕様更新** (`tests/debug_watch_popup.test.ts`, `docs/features.md`):
   - ウォッチリストのシリアライズ復元・破損データ耐性・無効参照プルーニングの回帰テストを追加しました。

## 2026-11-28 — v0.16-r5.0 インスペクタ内ウォッチ信号の上下並び替え対応

### 実施内容

- **インスペクタ内のウォッチ信号カードに上下並び替えボタンを追加** (`src/components/InspectorPanel.tsx`, `src/App.tsx`):
  - 下部の波形タイムチャートパネルと共通の並び替えハンドラ (`handleReorderWatchTarget`) を接続し、右インスペクタ側の「ウォッチ中の信号」からも `↑` / `↓` ボタンで順番を入れ替えられるようにしました（並び順は波形パネルとも即時同期）。

## 2026-11-28 — v0.16-r4.0 ライブ内部拡大ポップアップの入力モード（自動/トラックパッド/マウス）連動修正

### 実施内容

- **ライブ内部拡大ポップアップのホイール／トラックパッド／ピンチ操作を `inputMode` に完全連動** (`src/components/LiveSubcircuitPopup.tsx`):
  - 従来の `Math.abs(e.deltaX) < 1` 判定によりトラックパッド二本指の上下スクロールでパンとズームが交互に同時発火していた不具合を修正しました。
  - メインキャンバス (`CircuitCanvas`) と同じ `project.settings.inputMode`（`自動` / `トラックパッド` / `マウス`）判定・ピンチズーム (`Ctrl+Wheel` / Safari `gesturechange` / 2 本指タッチ) 処理を適用し、ポップアップ内でも完全に一貫した操作感を実現しました。

## 2026-11-28 — v0.16-r3.0 右ドッキング HDL ソースパネルの横スクロール／パン不可不具合を修正

### 実施内容

- **右ドッキング HDL ソースパネルの横スクロール・パン対応** (`src/styles.css`, `src/components/HdlDockPanel.tsx`):
  - `.hdl-dock-main-split` 内の `.hdl-dock-body` に `min-width: 0; overflow: hidden;`、`.hdl-code-viewer.docked` に `min-width: 0; width: 100%; overflow: auto; overscroll-behavior: contain;` を設定し、右ドッキング時に長い HDL 行が親の `overflow: hidden` で見切れて横スクロール不能になっていた Flexbox 制約バグを修正しました。
  - 二本指横スクロール・横スクロールバー・`Shift + ホイール` に加え、コードビューア上での中ドラッグ（または `Alt + 左ドラッグ`）によるパン移動にも対応しました（`overscroll-behavior: contain` により横スワイプ時のブラウザ戻る誤爆も防止）。

## 2026-11-28 — v0.16-r2.0 衝突不定時の OUT 端子自己駆動色維持・ライブポップアップのズーム維持・タブ別ビューポート記憶

### 実施内容

1. **衝突不定 (`conflict`) ワイヤー接続時の `OUT` 端子自己駆動色維持** (`src/core/types.ts`, `src/core/simulator.ts`, `src/canvas/renderer.ts`):
   - `SimulationSnapshot` に `pinDrivenValues`（各出力端子がバス解決前に自身でドライブしている値）を追加しました。
   - 0/1 衝突が発生している共有ワイヤーに接続された各 `OUT` 端子は、ワイヤーの衝突赤 (`X`) へ塗り潰さず自身の駆動値（`0` 灰 / `1` 緑 / `Z` 青）のまま描画するよう改善し、どのドライバ同士が衝突しているか一目で判別できるようにしました（ホバーツールチップでも `1 (配線: X [0/1 衝突])` のように明示）。未駆動 `TRIBUF` の `Z` 端子表示も同じ仕組みへ統合しています。
2. **ライブ内部拡大ポップアップの信号変化時ズームリセット不具合を修正** (`src/components/LiveSubcircuitPopup.tsx`):
   - `fitCircuitToPopup` が `rootSnapshot` 更新のたびに再生成されて自動フィット `useEffect` を再発火させていた問題を修正し、初回表示時およびパンくず／サブモジュール潜入時のみ自動フィットするよう改善しました。
3. **回路タブごとの拡大縮小・パン状態のセッション内保持** (`src/components/CircuitCanvas.tsx`):
   - タブ ID ごとにビューポート (`x`, `y`, `zoom`) をセッション内メモリへ記憶し、別タブへ切り替えて戻った際に元の表示位置・ズーム倍率をそのまま復元するようにしました（初回訪問タブおよび明示的な全体表示 `F` のみ自動フィット。また `fitTrigger > 0` 後に無関係な回路更新で再フィットしてしまう問題も併せて修正）。
4. **テスト・仕様更新** (`tests/debug_watch_popup.test.ts`, `docs/features.md`):
   - 0/1 バス衝突時の `pinDrivenValues`（各ドライバの `0`/`1` 保持）と `pinXCauses === 'conflict'` を検証する回帰テストを追加しました。

## 2026-11-28 — v0.16-r1.0 インスペクタ内ウォッチ表示・未駆動 TRIBUF の Z 端子描画修正・ゲートウォッチ対象整理

### 実施内容

1. **インスペクタ内のウォッチ信号リアルタイム表示** (`src/components/InspectorPanel.tsx`, `src/App.tsx`, `src/styles.css`):
   - 画面下部の波形タイムチャートパネルとは別に、右インスペクタ下部の既存セクション罫線下に、ウォッチ登録済みの全信号をワイヤー選択時の「リアルタイム信号状態」と同一カード形式で一覧表示するようにしました（基数クリック切替・解除・波形パネル起動・実行ロック中でも操作可能）。
2. **ハイインピーダンス状態のトライステートバッファ (`TRIBUF`) の `OUT` 端子 Z 表示維持** (`src/core/simulator.ts`, `src/canvas/renderer.ts`):
   - `TRIBUF` 評価時に自身の駆動出力を `gateInternalValues` へ記録し、`EN=0` 等で 0/1 をドライブしていない（`Z` 出力中の）`TRIBUF` の `OUT` 端子は、共有バス配線の色（0/1/X）へ同化させず `Z`（青色）表示のまま維持するように修正しました（ホバーツールチップでも `Z (バス: ...)` と明示）。
3. **ゲート単体ウォッチ対象の明確化** (`src/core/debug.ts`, `src/components/ContextMenu.tsx`):
   - 複数出力を持つ構造ブロック（`SUBCIRCUIT`, `DEMUX`, `DECODER`, `COMPARATOR`, 分割モード `SPLITTER`, Unpack `IFACE_BUNDLE`）では曖昧な単一ピン登録を抑止し、接続ワイヤー側から明示的にウォッチ追加する挙動へ整理するとともに、右クリックメニューへ監視対象端子名を表示するよう改善しました。
4. **テスト・仕様更新** (`tests/debug_watch_popup.test.ts`, `docs/features.md`):
   - 共有トライステートバス上の未駆動 `TRIBUF` の `Z` 内部出力記録と、複数出力ブロックの `getDefaultWatchPin` 除外を検証するテストを追加しました。

## 2026-11-28 — v0.16-r0.0 ライブ内部拡大ポップアップ・信号ウォッチ＆波形タイムチャート・非ゴール定義 (`docs/scope.md`)

### 実施内容

1. **プロジェクトスコープ & 非ゴール（やらないこと）の明文化** (`docs/scope.md`, `docs/index.md`, `AGENTS.md`):
   - OKF コンセプトドキュメントとして [`docs/scope.md`](./docs/scope.md) を新設し、LogicFlow が注力するコア価値（気軽な GUI リアルタイム 4 値シミュレーション＋視覚デバッグ）と、意図的に実施しない領域（`#delay` 物理時間軸テストベンチ実行・SPICE/タイミング遅延解析・商用合成代替・ベンダ IP 内部再現等）を規定しました。
2. **外部モジュール（インスタンス）のライブ内部拡大ポップアップ** (`src/core/debug.ts`, `src/components/LiveSubcircuitPopup.tsx`, `src/components/ContextMenu.tsx`, `src/components/InspectorPanel.tsx`, `src/components/CircuitCanvas.tsx`, `src/App.tsx`):
   - 既存の「別タブで開く（独立した定義編集・単体テスト）」を維持したまま、親回路からの入力がリアルタイム反映されたインスタンス内部を拡大閲覧できる **ドラッグ移動・リサイズ可能な非ブロッキング・フローティングポップアップ** を追加しました。
   - 右クリックメニュー／インスペクタの「ライブ内部を拡大表示（親の信号反映）」または `Shift + ダブルクリック` で起動でき、親回路のスイッチ操作やクロックステップと連動して内部信号がリアルタイム更新されます。
   - ポップアップ内の拡大・縮小・パン・全体フィット・端子ツールチップ・入出力ポート現在値バーに加え、入れ子サブモジュールをダブルクリックで潜入できる **階層パンくずリスト** に対応しています。
3. **信号ウォッチ一覧 & シンプルなステップ基準の波形タイムチャート** (`src/core/debug.ts`, `src/components/WatchWaveformPanel.tsx`, `src/components/TopBar.tsx`, `src/components/ContextMenu.tsx`, `src/components/InspectorPanel.tsx`, `src/App.tsx`):
   - ワイヤーやパーツの右クリックメニュー、ワイヤーインスペクタ、および上部タブバーの「ウォッチ / 波形」ボタン（＋「主要I/O一括登録」・信号選択ドロップダウン）から複数信号をまとめて登録・監視できるドッキングパネルを追加しました。
   - 各信号の 4 値カラー現在値（`自動 / HEX / BIN / DEC / SIGNED` 基数切替・並び替え対応）と、信号変化時／手動サンプル記録時に最大 128 ステップを軽量記録・描画するデジタル波形タイムチャート（1bit 矩形波＋多ビット六角バス波形＋ホバーカーソル値参照）を備えています。
4. **テスト拡充・仕様更新** (`tests/debug_watch_popup.test.ts`, `docs/features.md`):
   - 入れ子インスタンスの親連動スナップショット解決、信号ウォッチのサンプリング・変化検知・リングバッファ上限・4 値基数フォーマットのユニットテストを追加しました。

## 2026-11-28 — v0.15-r1.0 大規模 HDL インポートのフリーズ解消・非 HDL ファイル自動リジェクト強化・Stub 端子方向推論と右寄せ配置改善

### 実施内容

1. **大規模 HDL インポート時のフリーズ解消（配線ルータ・交差/分岐検出の抜本高速化）** (`src/core/routing.ts`, `src/core/hdl.ts`):
   - `createBatchWireRouter` を新設し、一括自動配線時に全ゲートの障害物グリッドを 1 回だけ事前構築・既設配線をインクリメンタル登録（数値パックキー採用で文字列アロケーションを排除）することで、数百ゲート・1,000 本超の配線を持つパイプライン回路（16 段 CORDIC 等）でも 2 分超のフリーズから数百ミリ秒へ劇的に高速化しました。
   - `hasInterveningGate` の障害物判定を X/Y 範囲事前絞り込みで高速化し、描画用の `findOrthogonalCrossings`（ソート＋二分探索）および `findWireJunctions`（空間グリッドバケット）も O(W^2) から O(W log W) へ最適化しました。
2. **非 HDL ファイルのリジェクト強化 & 未対応構文の安全ハンドリング** (`src/core/hdl.ts`, `src/components/Modals.tsx`):
   - `inspectHdlSourceFile` を追加し、Vivado IP 設定ファイル（`.xci` / `.xci.txt` の XML）・JSON・バイナリ・サイズ超過・`module ... endmodule` を含まないファイルをインポート前段で安全に検出・除外し、明確な通知メッセージを表示するよう強化しました（除外ファイルは `hdlProject.files` へ保存しません）。
   - `buildExprGate` に再帰深度・式長・モジュール当たりゲート数の安全上限を追加し、定数シフト (`<<`, `>>`, `<<<`, `>>>`)・単項マイナス・`localparam signed` リテラル評価に対応するとともに、未対応の乗除算 (`*`, `/`, `%`) やユーザー関数呼び出しは警告付きで安全に定数 `X` へフォールバックするよう改善しました。
3. **外部仮モジュール (Stub) の端子方向推論改善 & 多 `MODULE_OUT` 接続モジュールの右寄せ配置修正** (`src/core/hdl.ts`):
   - `classifyStubPortByName` で `aclk` / `SysClk*` / `ADC_SamplingClk` 等のクロック入力・`clk_out*` 出力・AXI-Stream (`m_axis_*` / `s_axis_*`) 規約を識別するよう改善し、複数 Stub が共有するクロックネット（`clk_out1` 等）で消費側 Stub のクロック入力が誤って `out` 扱いされる不具合を修正しました。
   - `autoLayoutGates` の右寄せ（ALAP）判定でグローバルクロック／リセットネットのファンアウトを除外し、クロック生成元（`clk_wiz_0` 等）を左側に維持したまま、多数の `MODULE_OUT` に接続する外部モジュール（`ZmodScopeController_0` 等）を確実に `MODULE_OUT` のすぐ左隣へ配置するよう修正しました。
4. **開発管理・テスト整備** (`.gitignore`, `tests/hdl_advanced.test.ts`, `docs/features.md`):
   - `docs/test_hdl/fm_hdl/` を `.gitignore` へ追加し、`docs/test_hdl/fm_ip/` へのリネームにテストパスを追従させるとともに、Stub 方向推論＋右寄せ配置・非 HDL リジェクト・大規模 16 段パイプライン高速インポート＆シミュレーションの回帰テストを追加しました。

## 2026-11-27 — v0.15-r0.0 配線維持のコンポーネント差し替え機能・`instruction_decoder` 修正＆定数共有・複雑 `always_ff` (CICフィルタ等) 合成対応

### 実施内容

1. **配線を維持したままパーツを差し替えられる機能 & 配線を残して削除** (`src/core/catalog.ts`, `src/store/useProjectStore.ts`, `src/canvas/renderer.ts`, `src/components/CircuitCanvas.tsx`, `src/components/ContextMenu.tsx`, `src/components/InspectorPanel.tsx`, `src/App.tsx`, `src/styles.css`):
   - `applyGateReplacement` / `mapReplacementPins` / `getCompatibleReplacementTypes` を新設し、位置・回転・互換プロパティ・接続配線を保ったままパーツを差し替え可能にしました（同一ピン ID → 意味エイリアス `rst↔clr`, `c↔cout` 等 → 同方向ピン順で自動張り替え、対応ピンが無い余剰配線も削除せずフローティング終端として保持）。
   - **3 つの導線**: ① 左パレットから既存パーツ上へのドラッグ＆ドロップ差し替え（`effectAllowed = 'copyMove'` 対応、アンバー枠＋`差し替え → ...` バッジ表示）、② 右クリックメニューの互換パーツ 1 クリック差し替えチップ、③ インスペクタの差し替えドロップダウン。
   - 右クリックメニューに「配線を残して削除」を追加し、パーツだけ消して既存配線をフローティング終端として残せるようにしました。
2. **`instruction_decoder.sv` の生成不具合修正・定数重複削減・ゲート背後貫通配線の解消・出力側右寄せレイアウト** (`src/core/hdl.ts`, `src/core/routing.ts`):
   - `parseProceduralAssignments` の `case` 分岐解析に外側デフォルトマップを引き継ぐよう修正し、`2'b01: if (carry_f == 1'b1) PC_we = 1'b1;` 等の条件付き分岐で `if` 条件と `carry_f` 接続が消失する不具合を修正。
   - モジュール単位の定数 `CONST` キャッシュ (`constCache`)・共通部分式キャッシュ (`exprCache`)・1bit 定数ブール簡約を導入し、`1'b0` / `1'b1` や重複 `CMP` の大量生成を大幅に削減。
   - `routeWire` の A* 探索ボックスと `buildDetourRoute` のチャネル探索にピン外向き制約を追加し、右向き出力ピン（`CONST` 等）から出た配線がゲート本体の左側へ回り込み・貫通する不具合を解消。
   - `autoLayoutGates` に出力駆動コンポーネントの右寄せ（ALAP）パスを追加し、`MODULE_OUT` に直接または多く接続されているコンポーネントを `MODULE_OUT` のすぐ左隣（キャンバス右寄り）へ優先配置するよう改善。
3. **複雑な `always_ff` / SystemVerilog 構文の論理合成対応 (`cic_decimator.sv` 等)** (`src/core/hdl.ts`):
   - `$clog2(...)` パラメータ評価、インデクス付きパートセレクト (`[base -: width]` / `[base +: width]`)、1 次元/2 次元アンパック配列 (`logic signed [W-1:0] reg [0:N-1][0:M-1]`) のスカラー展開、コンパイル時 `for` ループの静的展開 (`unrollForLoops`)、符号拡張 (`extendNet`)、および複数レジスタ・条件付き保持 (`extractRegisterEnable`) を含む複雑な `always_ff` 合成に対応。
   - `stripNonSynthesizable` が式中の `$clog2` 等のシステム関数を誤除去する不具合を修正。
4. **テスト拡充・パス追従** (`tests/hdl_advanced.test.ts`, `tests/catalog_routing_hittest.test.ts`):
   - `docs/test_hdl/td4/` への整理に合わせてテストパスを更新し、`instruction_decoder.sv` の全 32 通り真理値表＋定数重複排除＋反対側配線ゼロ検証、`cic_decimator.sv` の 16 レジスタ合成＆DC ゲイン検証、およびコンポーネント差し替えの自動テストを追加。

## 2026-11-27 — v0.14-r2.1 Cloudflare Workers プレビュービルド対応 (`wrangler.jsonc`)

### 実施内容

- **Cloudflare Workers Preview 設定の追加** (`wrangler.jsonc`):
  - 非 `main` ブランチ（`develop` 等）の Workers Builds プレビューデプロイ（`npx wrangler preview`）で要求される `"previews": {}` ブロックを `wrangler.jsonc` へ追加しました。

## 2026-11-27 — v0.14-r2.0 D_FF/REGISTER の EN ピン有効/無効切替対応 & 公開 URL 明記

### 実施内容

1. **`D_FF` / `REGISTER` のイネーブル入力 (`EN`) 有効・無効設定の追加** (`src/core/types.ts`, `src/core/catalog.ts`, `src/core/simulator.ts`, `src/core/hdl.ts`, `src/components/InspectorPanel.tsx`):
   - `GateProps` に `hasEnable?: boolean` を追加し、`D_FF` および `REGISTER` で `EN` ピンの有無をインスペクタから切り替え可能にしました（`hasEnable: false` の場合は `EN` ピン自体を非表示にし、常にクロック立ち上がりで更新）。
   - HDL の `always_ff` 合成時に、イネーブル条件 (`if (en)`) が存在しない場合は `hasEnable: false` で生成するよう修正し、未接続ハイインピーダンス (`Z`) の `EN` ピンが発生しないようにしました。
2. **ライブ公開 URL のドキュメント明記** (`README.md`, `docs/architecture.md`, `docs/features.md`):
   - Cloudflare Workers により `main` ブランチの内容が `https://logicflow.arrow-xt.com` へデプロイ・公開されている旨を `README.md` と `docs/architecture.md` に追記。
3. **テスト拡充** (`tests/hdl_advanced.test.ts`):
   - 実 `docs/test_hdl/alu.sv` / `pc_4bit.sv`（`EN` なし）および `register_4bit.sv`（`if (we)` 付き `EN` あり）を用いた `hasEnable` ピン生成・クロック更新の回帰テストを追加（全 9 ファイル 75 テスト）。

## 2026-11-27 — v0.14-r1.0 トグルスイッチ不定時ON表示・HDL加算器Ci/幅拡張修正・HDLタブ追従・Canvasリサイズ再描画・CLK/RST迂回最適化

### 実施内容

1. **トグルスイッチ（およびボタン／クロック）の物理 ON 状態と不定値 (`X`) 表示の両立** (`src/canvas/renderer.ts`):
   - `drawToggleGate` の物理ノブ位置判定をネット解決後の値ではなくスイッチ自身の駆動値から算出するよう修正し、ON にした結果配線が伝搬不定 (`X`)・衝突 (`X`) になってもスイッチ本体が伝搬不定カラーのまま ON 位置に表示されるようにしました。
   - `TOGGLE` / `BUTTON` / `CLOCK` 描画へ `XCause` を伝達し、伝搬不定（オレンジ）・衝突（赤）などの原因別カラーを正確に反映するよう改善。
2. **HDL インポート時の加算器 `Cin` (`Z`) および幅不一致による伝搬不定値バグの修正** (`src/core/types.ts`, `src/core/catalog.ts`, `src/core/simulator.ts`, `src/core/hdl.ts`, `src/components/InspectorPanel.tsx`):
   - `ADDER` に `hasCarryIn?: boolean` を追加し、インスペクタからキャリー入力 (`Cin`) の有無を切り替え可能にしました（1bit `FULL_ADDER` は従来どおり常に `Cin` 付き）。
   - HDL インポートのキャリーなし加算 (`a + b` / `{cout, sum} = a + b`) では `hasCarryIn: false`（`Cin` ピンなし）の `ADDER`（1bit 時は `HALF_ADDER`）を合成し、未接続 `Z` の `Cin` が生えないよう修正。
   - `logic [4:0] sum_temp = mux_out + Im;`（`docs/test_hdl/alu.sv` 等のキャリー取得 5bit 加算）では 4bit `ADDER` の `{cout, s}` を `SPLITTER (merge)` で 5bit 結合し、また幅の異なる加算・減算・比較オペランドには自動でゼロ拡張 (`zeroExtendNet`) を挿入することで、上位ビット `Z` パディングによる伝搬不定 `X` を解消。
3. **別タブ切替時のドッキング HDL ソースパネル自動追従** (`src/App.tsx`):
   - HDL ソースパネルを開いた状態で別の HDL ソース付き回路タブへ切り替えた際、パネルを一度閉じなくても新しいタブの HDL ソースへ自動で切り替わるよう修正。
4. **Canvas リサイズ時の即時再描画対応** (`src/components/CircuitCanvas.tsx`):
   - `ResizeObserver` の更新カウンタ (`resizeTick`) を描画 `useEffect` の依存配列へ追加し、あわせて `window` の `resize` イベントも監視することで、ウィンドウやドックパネルのリサイズ時にキャンバスが確実に再描画されるよう修正。
5. **`CLK` / `RST` 信号の過剰な上部迂回配線の解消** (`src/core/hdl.ts`):
   - `hasInterveningGate` を障害物なし直交 Z 経路の探索判定へ精密化し、さらにグローバル `CLK` / `RST` ネットでも送信元・送信先の間に中間モジュールが存在しない接続では上部レールへの強制迂回を行わず直接最短経路で配線するよう改善。
6. **回帰テスト拡充** (`tests/hdl_advanced.test.ts`):
   - 実 `docs/test_hdl/alu.sv` の 4bit+4bit→5bit キャリー加算＆`Cin` 非生成テスト、幅違い加算・明示 `Cin` 加算テスト、および間にモジュールがない `CLK`/`RST` の直接配線テストを追加（全 9 ファイル 74 テスト）。

## 2026-11-27 — v0.14-r0.1 公開準備・OKF 導入・開発管理ドキュメント整備

### 実施内容

1. **GitHub Public 公開向けルートファイルの整備** (`README.md`, `LICENSE`, `CHANGELOG.md`, `AGENTS.md`):
   - 操作方法・主要機能・アーキテクチャ・クイックスタートをまとめた `README.md` を新設。
   - `LICENSE`（MIT License / Copyright (c) 2026 JJ1URG）を追加。
   - `docs/changelog.md` をルート `CHANGELOG.md` へ移行し、重複していた履歴エントリ（`v0.12-r1.0`, `v0.8-r0.0`）を整理。
   - AI エージェント向け共通ルール `AGENTS.md` を新設し、OKF ナレッジ参照手順・人間専用ファイル（`docs/main.md`, `docs/memo.md`）の保護ルール・バージョン管理方針を明示。
2. **`docs/` の Open Knowledge Format (OKF) 化** (`docs/index.md`, `docs/versioning.md`, `docs/architecture.md`, `docs/features.md`, `docs/assets/.gitkeep`):
   - `docs/index.md` をナレッジ全体の目次として新設。
   - `docs/versioning.md` を新設し、独自バージョニング `vx.y-rz.w` と `package.json` (SemVer 互換)、コミットメッセージ規約（`:絵文字: prefix: abstract`）、および `jj` (Jujutsu) 運用方針を整理。
   - `docs/architecture.md`・`docs/features.md` へ OKF 準拠の YAML フロントマターを付与し、構成図を最新化。
3. **リポジトリ設定の整理** (`.gitignore`, `vite.config.ts`, `package.json`):
   - `vite.config.ts` の `fmt.ignorePatterns` で人間専用ファイル（`docs/main.md`, `docs/memo.md`）および `docs/test_hdl` をフォーマッタ除外対象として確認・維持。
   - `tsconfig.tsbuildinfo` を `.gitignore` に追加し、バージョン管理対象から除外。

## 2026-11-26 — v0.14-r0.0 基本ゲート帰還ループの不定値解消・状態保持 & フローティング配線の再延長対応

### 実施内容

1. **基本ゲート帰還ループの状態保持＆伝搬不定値リセット機構** (`src/core/types.ts`, `src/core/simulator.ts`, `src/store/useProjectStore.ts`):
   - `SequentialState.prevNetValues`（出力ピン署名キーで保持）を導入し、基本ゲートで組んだ NOR/NAND SR ラッチ等がホールド遷移時に毎ティック `Z/X` へ巻き戻らず状態を保持するようにしました。
   - 厳密な 4 値評価で伝搬不定値 (`X (unknown)`) がループ内に閉じ込められた場合、自動で 0/1 シードによる Gauss-Seidel 緩和プローブを実行：
     - **論理が一意に決定するループ**（`XOR(y, y)` / `AND(y, ~y)` / `OR(y, ~y)` / 同値データ入力の `MUX` ループ等）は自動で確定値 `0`/`1` へ解消。
     - **発振ループ**（単体/奇数段 `NOT` リング発振器等）は `X (発振)` (`oscillation`) として正しく分類。
     - **未初期化の双安定ループ**（`S=0, R=0` の SR ラッチ等）は不定のまま正直に表示しつつ、上部の状態リセット操作時に `resetUnknownLoops` により伝搬不定ループの対称性を崩して安定状態へ初期化できるようにしました。
   - `MUX` のセレクト信号が `X`/`Z` を含む場合も、既知ビットに整合する全候補チャネルのビットが一致していれば確定値を出力するよう精密化しました。
2. **フローティング配線の終端表示・再延長＆不要な中点ドットの解消** (`src/core/routing.ts`, `src/canvas/hitTest.ts`, `src/canvas/renderer.ts`, `src/store/useProjectStore.ts`, `src/components/CircuitCanvas.tsx`, `src/App.tsx`):
   - 既存配線を消去した際などに残ったフローティング配線終端を中抜きリングで可視化し、**フローティング終端をクリックして直接配線を延長**できるようにしました（既存の 1 本のワイヤーに統合され、余分なワイヤーや中点ドットは生成されません）。
   - 端子からフローティング終端へ接続した場合や、フローティング終端同士を接続した場合も自動で 1 本の連続ワイヤーへマージします。
   - `findWireJunctions` を分岐次数判定（次数 `>= 3` のみ接続点ドットを描画）へ刷新し、2 本の配線が 1 対 1 で突き合わさった箇所に不要な中点ドットが出ないよう修正しました。また T 字接続時のクリック座標を相手線分上へ正確に射影スナップするようにしました。
3. **テスト拡充** (`tests/logic_correctness.test.ts`, `tests/catalog_routing_hittest.test.ts`):
   - 基本 NOR ゲート構成 SR ラッチの状態保持＆手動リセット、一意確定ループの自動解消、3 段 NOT リング発振器検出、未接続浮遊 `X` の保全テストを追加。
   - 1 対 1 接続でのドット非生成、3 方向ジャンクション検出、ホスト配線削除後のフローティング終端検出・ヒットテストを追加。

## 2026-11-26 — v0.13-r0.0 不定値 X の原因別カラー表示 & ハイインピーダンス Z の実線表示化

### 実施内容

1. **不定値 `X` の原因別カラー＆ラベル表示** (`src/core/logic4.ts`, `src/core/types.ts`, `src/core/simulator.ts`, `src/canvas/renderer.ts`, `src/components/InspectorPanel.tsx`):
   - シミュレーション時に `X` が発生したネットごとに原因 (`XCause`) を自動分類し、色分け・ツールチップ・インスペクタで即座に判別できるようにしました：
     - **0/1 衝突 (`conflict`)**: 鮮赤 (`#ef4444`)
     - **発振ループ (`oscillation`)**: マゼンタ (`#ec4899`)
     - **未実装 Stub 出力 (`stub`)**: 琥珀色 (`#f59e0b`)
     - **不定 / 伝播 (`unknown`)**: オレンジ (`#f97316`)
2. **ハイインピーダンス (`Z`) の実線化** (`src/canvas/renderer.ts`, `docs/features.md`):
   - `Z`（青色 `#3b82f6`）のワイヤー描画を破線から他の信号状態と同じ実線へ変更し、配線全体の視認性を統一しました。
3. **テスト追加** (`tests/hdl_advanced.test.ts`): `conflict` / `oscillation` / `stub` / `unknown` 全 4 原因の分類テストを追加（合計 9 ファイル 70 テスト）。

## 2026-11-26 — v0.12-r1.0 自動配線・リアルタイム拡大縮小の大幅高速化 & トップモジュール自動推論の改善

### 実施内容

1. _*A* 自動配線の大幅高速化（Binary Min-Heap + TypedArray 化）_* (`src/core/routing.ts`):
   - A* 探索のオープンリストを線形走査＋`Array.splice` (`O(N^2)`) から **Binary Min-Heap** (`O(N log N)`) へ刷新し、内側ループの文字列キー生成・`Map`/`Set` ルックアップを **フラットな `Uint8Array` / `Float64Array` / `Int32Array`** へ置換（配線ロジック・経路品質はそのまま維持）。
2. **リアルタイム実行時の拡大縮小・パン・ドラッグ描画の高速化** (`src/canvas/renderer.ts`, `src/components/CircuitCanvas.tsx`, `src/store/useProjectStore.ts`):
   - 毎フレーム再計算していた `findOrthogonalCrossings` / `findWireJunctions` / サブ回路バウンディングボックスを `WeakMap` キャッシュ化（ネスト内部回路では T 字ドット探索を省略）。
   - 全 HIGH/X ワイヤーに対して毎フレーム走っていたソフトウェアガウスぼかし (`ctx.shadowBlur`) を軽量な半透明ハローパスへ置換。
   - 背景グリッドドットを最大数万回の個別 `fillRect` ループから **単一 `CanvasPattern` 描画** へ最適化。
   - ビューポート外パーツのカリング、ネスト小サイズ時の直線ワイヤー＆LOD 簡易表示、`requestAnimationFrame` によるズーム/パン統合、ドラッグ時のスナップ座標変化なしスキップ、および `localStorage` 保存の 400ms デバウンスを導入。
3. **トップモジュール自動推論の改善** (`src/core/hdl.ts`, `src/components/Modals.tsx`):
   - 未インスタンス化モジュールが複数存在する場合（例: `td4_cpu` と未使用リーフ `rom_16x8`）、単純な先頭／ファイル名順ではなく **再帰的な配下インスタンス数（階層規模）スコア** で最も上位のモジュールを自動選出するよう改善（インポート画面のドロップダウンにも `自動判定（推定: td4_cpu）` を事前表示）。
4. **実測ベンチマークテスト追加** (`tests/hdl_advanced.test.ts`): `docs/test_hdl` の実 TD4 CPU（7 ファイル）を用いたトップ推論・自動配線・再配線速度テストを追加（合計 9 ファイル 69 テスト）。

## 2026-11-26 — v0.12-r0.0 HDL モジュール階層ツリー表示・CPU 循環レイアウト刷新・クロック/回り込み迂回配線＆中間点 Y 調整

### 実施内容

1. **HDL プロジェクトのモジュール階層ツリー表示** (`src/core/hdl.ts`, `src/components/ComponentPalette.tsx`, `src/components/HdlDockPanel.tsx`, `src/App.tsx`, `src/styles.css`):
   - `buildHdlModuleTree` を実装し、トップモジュールをルートに `SUBCIRCUIT` インスタンス階層を再帰展開（トップから未参照のモジュールも「トップ外のモジュール」として分離表示）。
   - 左パレットの HDL プロジェクトに **ツリー／一覧切替**（デフォルトはツリー表示）を追加し、インスタンス名・モジュール名・`TOP` バッジ付きで開閉・回路タブオープン・HDL 表示・トップ指定・削除が可能に。
   - ドッキング型 HDL パネルにも開閉式の **「ツリー」サイドバー** を追加し、ソース閲覧中に階層ツリーから任意モジュールのソースや回路タブへ即移動可能に。
2. **CPU 等・循環回路向け初期レイアウト刷新 & グローバル CLK / 右→左回り込み迂回配線** (`src/core/hdl.ts`, `src/core/routing.ts`):
   - `autoLayoutGates` に DFS バックエッジ検出による循環サイクル分離を導入し、CPU（PC→DEC→ALU→WB→PC 等）のようにサブモジュール間で循環する回路が過剰に横長化せず整理されたステージ列に配置されるよう改善。
   - 複数モジュールへ分配されるグローバル `CLK` / `RST` 信号は回路上部の専用トップレールへ、右から左へ回り込むフィードバック信号や中間モジュールを跨ぐ長距離配線は回路下部／上部の専用迂回コリドーへ自動退避し、モジュール本体を横切らない配線を実現。
   - 入力ポート列 (`MODULE_IN`) の 2 パス整列により、クロック/リセットを上端、データ入力を接続先モジュール高さに合わせて配置。
3. **配線の中間点 Y 調整バイアス** (`src/core/routing.ts`):
   - A* 経路探索の縦移動コストに中間 X 優先バイアスを導入し、モジュール入力ピンの直前で急に Y を曲げるのではなく、モジュール間チャネルの中央付近で自然に Y を調整して真っ直ぐ入力ピンへ接続されるよう改善。
4. **テスト拡充** (`tests/hdl_advanced.test.ts`, `tests/catalog_routing_hittest.test.ts`): CPU 階層ツリー＋循環レイアウト＋上部 CLK 迂回＋下部フィードバック迂回テスト、および中間点 Y 調整テストを追加（合計 9 ファイル 68 テスト）。

## 2026-11-26 — v0.11-r0.0 HDL プロジェクト（統合ソース管理＋トップ指定）・パレットからのモジュール開閉/削除・Stub 非表示化

### 実施内容

1. **HDL プロジェクト機能（複数ファイルの一体管理）& トップモジュール指定** (`src/core/types.ts`, `src/core/hdl.ts`, `src/store/useProjectStore.ts`, `src/components/Modals.tsx`, `src/components/HdlDockPanel.tsx`):
   - `HdlProjectBundle` を新設し、まとめてインポートした複数 `.v`/`.sv` ファイル群を「ひとつの HDL ソースプロジェクト」として束ねて保持。
   - HDL インポート画面に **プロジェクト名** と **トップモジュール指定ドロップダウン**（全ファイルからモジュール名を自動検出）を追加し、テストベンチ等が含まれていても任意のモジュールをトップとしてインポート可能に。
   - ドッキング型 HDL パネルに **「プロジェクト (NF)」タブ** を追加し、プロジェクト内の全ファイル切替・ファイル追加・トップモジュール変更・**「プロジェクト再合成」** を一括操作可能に。
2. **カスタムモジュール一覧からのモジュール開閉・トップ切替・削除に対応** (`src/components/ComponentPalette.tsx`, `src/store/useProjectStore.ts`, `src/App.tsx`):
   - 左パレットに **HDL プロジェクトフォルダ**（`TOP` バッジ付き）および **カスタムモジュール一覧** を表示し、タブに開いていないモジュールでも右側のアクションボタンから **「回路タブを開く」／「HDLソースを表示」／「トップに指定」／「削除」**、さらに **HDL プロジェクトごとの一括削除** ができるように改善。
3. **外部仮モジュール (Stub) をカスタムコンポーネント一覧から除外** (`src/components/ComponentPalette.tsx`):
   - `isStub` な外部仮モジュールが左パレットのカスタムモジュール一覧に出現しないようフィルタリング。
4. **テスト拡充** (`tests/hdl_advanced.test.ts`): モジュール名検出・明示的トップモジュール指定・`HdlProjectBundle` 生成・プロジェクト全体再論理合成テストを追加（合計 9 ファイル 66 テスト）。

## 2026-11-26 — v0.10-r0.0 ドッキング型 HDL ソースエディタ＆再論理合成・Stub 間配線修復・複数 HDL ファイル一括インポート

### 実施内容

1. **ドッキング型 HDL ソースパネル（下部／右側切替）& 編集→再論理合成機能** (`src/components/HdlDockPanel.tsx`, `src/App.tsx`, `src/store/useProjectStore.ts`, `src/core/hdl.ts`, `src/styles.css`):
   - HDL ソース表示をポップアップモーダルから **非モーダルのドッキングパネル** に刷新。キャンバス下部・右側のワンクリック切替およびドラッグによるサイズ調整に対応し、HDL を見ながら回路の操作・シミュレーションが可能に。
   - 「閲覧（シンタックスハイライト）」と「編集（行番号付きコードエディタ）」を切り替えられ、編集後に **「論理合成して反映」**（または `Ctrl+Enter`）を押すと同一モジュール ID を維持したままインプレースで回路を再生成し、親モジュールからの参照も維持したまま即反映（`Ctrl+Z` での Undo にも対応）。
   - 回路図側を手動編集した場合（スイッチ操作等のランタイム操作は除く）、元ソースは書き換えずに `hdlDiverged` フラグを立て、上部タブバー・インスペクタ・HDL パネルに **「回路側で編集済み（元HDLと分離）」** バッジを表示（再論理合成で自動解除）。
2. **外部仮モジュール (Stub) 同士のみの配線・複数ドライバ配線の接続修復** (`src/core/hdl.ts`):
   - 親モジュール内のデータフロー解析＋Stub 間専用ネットの方向推論パスを追加し、ポート名から入出力が判別できない Stub 同士の接続でも適切に方向を推論。
   - さらに方向が曖昧・同一名ポート（例: `.bus` 同士）や複数ドライバが同一ネットに存在するケースでもスキップせず確実に配線するようルーティング＆自動レイアウトを拡張（シミュレーション時は 4 値調停により `1` と `0` の衝突を `X` として処理）。
3. **複数 `.v` / `.sv` ファイルの一括インポート＆ファイル間モジュール相互参照** (`src/core/hdl.ts`, `src/components/Modals.tsx`, `src/store/useProjectStore.ts`):
   - `importVerilogFilesToCircuits` を実装し、複数の `.v` / `.sv` ファイルをまとめて選択・追加・ドラッグ＆ドロップでインポート可能に。
   - 読込順にかかわらず別ファイルに定義されたモジュール同士を自動で相互解決し、各モジュールに元のファイル名 (`hdlFileName`) とソースを保持。
4. **テスト拡充** (`tests/hdl_advanced.test.ts`): Stub 間配線（不明ポート名・同一ポート名・複数ドライバ・Stub→出力）および複数ファイル一括インポート＋インプレース再論理合成テストを追加（合計 9 ファイル 65 テスト）。

## 2026-11-26 — v0.9-r0.0 HDL インポート元ソースコード表示機能の追加

### 実施内容

1. **モジュール別・元ファイル全体の HDL ソース保持** (`src/core/types.ts`, `src/core/hdl.ts`):
   - `CircuitDocument` に `hdlSource`（該当モジュールの `module ... endmodule` 原文）および `hdlFileSource`（複数モジュール・ディレクティブを含む元ファイル全体）を追加。プロジェクト保存 (`.lcirc.json` / `localStorage`) でもそのまま保持されます。
   - コメント・文字列リテラルを正しくスキップするスキャナ `extractOriginalModuleSources` により、コメントや `assert` / `initial` 等も含めインポート時の原文をそのまま抽出。
2. **シンタックスハイライト・行番号付き HDL ソースビューア** (`src/components/Modals.tsx`, `src/styles.css`):
   - `HdlSourceModal` を新設。行番号表示、Verilog / SystemVerilog シンタックスハイライト、モジュール単体 / 元ファイル全体の切替タブ、クリップボードコピー、`.sv` ダウンロードに対応。
3. **複数箇所からのワンクリック表示** (`src/components/TopBar.tsx`, `src/components/InspectorPanel.tsx`, `src/components/ContextMenu.tsx`, `src/App.tsx`):
   - 上部タブバーの **「HDLソース」** ボタン、インスペクタ（回路未選択時・`SUBCIRCUIT` 選択時）、右クリックメニュー（モジュール上・キャンバス背景上）からいつでも元の HDL ソースを表示可能（実行モード・編集ロック中でも閲覧可能）。
4. **テスト追加** (`tests/hdl_advanced.test.ts`): コメント・非合成文・複数モジュール・単一モジュールそれぞれの原文保持テストを追加（全 9 ファイル 63 テスト）。

## 2026-11-26 — v0.8-r0.0 配線ブリッジ重複バグ修正・HDL assign 接続修復・マルチ入力 MUX 対応・MODULE_OUT 形状刷新

### 実施内容

1. **交差ブリッジと直線の二重描画バグ修正 & 縦方向ワイヤー重なりの抑制** (`src/core/routing.ts`, `src/canvas/renderer.ts`, `src/core/hdl.ts`):
   - `findOrthogonalCrossings` で同一または近接 X 座標（12px 未満）の縦ワイヤー交差を重複排除し、`traceRoundedWirePath` にも `lastDrawnEnd` ガードを追加することで、複数ワイヤーが横ワイヤーを横切ってもブリッジ弧と直線が二重描画されないよう修正。
   - A* 経路探索の既存セグメント重複ペナルティを大幅強化（`+85` / 展開上限 `4500`）し、フォールバック経路でも空き縦トラックを探索する `findFreeChannelX` を導入。さらに HDL 自動レイアウトの列間チャネル幅を交差本数に応じて動的拡張。
2. **HDL `assign` 接続切れバグの包括修正** (`src/core/hdl.ts`):
   - `netPinMap` を複数ドライバ対応 (`drivers: PinRef[]`) に刷新し、複数トライステートバス駆動 (`assign bus = en ? d : 1'bz;`) で先のドライバが上書き消失する不具合を修正。
   - 右辺ビット選択/スライス (`a[0]`, `a[3:2]`)・左辺ビット/スライス代入 (`assign y[0] = ...`)・右辺/左辺連結＆複製 (`{a, b}`, `{4{a}}`, `assign {hi, lo} = bus`) を `SPLITTER`（分割/結合）へ自動合成。
   - カンマ区切り複数代入 (`assign #5 a = x, b = y;`)・ディレイ/ドライブ強度・宣言順に依存しないネット間エイリアス解決・減算 (`-`)・`<=` / `>=` / `===` / `!==`・単項リダクション (`&a`, `|a`, `^a`)・`localparam` 定数参照に対応。
3. **可変マルチ入力 `MUX` / `DEMUX`（2〜16 チャネル）& HDL マルチ入力 MUX 合成** (`src/core/catalog.ts`, `src/core/simulator.ts`, `src/components/InspectorPanel.tsx`, `src/core/hdl.ts`):
   - `MUX` / `DEMUX` に「入力（出力）チャネル数 (2〜16)」設定を追加し、選択ビット幅 `ceil(log2(channels))` を自動連動（範囲外選択時は `X` を出力）。
   - HDL の `case (sel)` / `if-else if` / 連鎖三項演算子 `(sel == k) ? ...` を 2:1 MUX＋比較器チェーンではなく **単一のマルチ入力 `MUX` コンポーネント** へ直接論理合成（Verilog エクスポート＆再インポートのラウンドトリップ対応）。
4. **`MODULE_OUT` シンボル形状を `MODULE_IN` と同一向きに変更** (`src/canvas/renderer.ts`):
   - `MODULE_OUT` の線対称反転を廃止し、`MODULE_IN` と同じ右向き五角形タグ形状で描画した上で、頂点側ではなく反対の左辺中点にピンが接続される表現へ変更。
5. **テスト拡充** (`tests/catalog_routing_hittest.test.ts`, `tests/hdl_advanced.test.ts`): 重複交差デデュープ・4 本並列配線重なりゼロ・可変マルチ入力 MUX・`assign` 各種接続・マルチ入力 MUX 合成＆往復テストを追加（合計 9 ファイル 62 テスト）。

## 2026-11-26 — v0.7-r0.0 HDL インポート大幅強化（テストベンチ・非合成文無視・always/always_ff 合成・タブ制御・重なりゼロ自動レイアウト）

### 実施内容

1. **ポートなしモジュール対応** (`src/core/hdl.ts`):
   - `module tb; ... endmodule` のようにポートリスト `(...)` が省略されたテストベンチ等のモジュール定義を正しく解析可能に。
2. **`assert` 誤解釈バグ修正 & 非合成文の自動無視** (`src/core/hdl.ts`):
   - インスタンス化正規表現でモジュール名とインスタンス名の間に必須空白（または `#(...)`）を要求するよう修正し、`assert(...)` が `asser` モジュールとして誤認識される不具合を根絶。
   - `assert` / `assume` / `cover` / `initial` / `final` / `task` / `function` / `property` / `sequence` / `$display` / `$finish` 等のシステムタスク / `` `timescale `` 等プリプロセッサ指令 / `typedef` / `import` を論理合成対象から安全に除外。
3. **`always` / `always_ff` / `always_comb` の論理合成対応** (`src/core/hdl.ts`):
   - `always_ff @(posedge clk [or posedge/negedge rst_n])` のリセット（Active-High / Active-Low 自動判定＋反転ゲート挿入）・イネーブル (`if (en)`)・自己フィードバック加算 (`count <= count + 1`) を `D_FF` / `REGISTER` へ論理合成。
   - `always_comb` / `always @(*)` の `if / else` および `case ... endcase` を `MUX` ツリーへ論理合成。
4. **サブモジュール・仮モジュールのタブ自動オープン抑止** (`src/core/types.ts`, `src/store/useProjectStore.ts`, `src/components/TopBar.tsx`, `src/core/samples.ts`):
   - `ProjectDocument.openTabIds` を導入し、HDL インポート時はトップモジュールのみタブを開くように変更。サブモジュールはダブルクリックや「内部回路を開く」でユーザーが明示的に開いたときのみタブ表示（仮モジュール Stub は中身がないためタブを開かず通知）。
5. **重なりゼロの階層トポロジカル自動レイアウト** (`src/core/hdl.ts`):
   - 依存グラフに基づく列割り当て（Sugiyama 風レイヤリング＋順序回路フィードバック辺の分離）、重心法（Barycenter）による交差最小化ソート、各コンポーネントの実バウンディングボックスに基づく配置計算により、パーツの重なりゼロ・見やすい配線チャネルで初期配置。
6. **テスト拡充** (`tests/hdl_advanced.test.ts`): 全 6 項目の自動テスト（合計 9 ファイル 57 テスト）を追加。

## 2026-11-26 — v0.6-r1.0 カタログ・配線・ヒット判定・複合回路・HDL エッジケースのテスト大幅拡充

### 実施内容

- テストスイートを **5 ファイル 35 テスト → 8 ファイル 52 テスト** へ拡充:
  - `tests/catalog_routing_hittest.test.ts` (8 テスト): 全コンポーネントのピン/サイズ/回転不変条件、4 辺カスタム `ModuleSymbolConfig` 配置、平行ワイヤーの重なりゼロ検証、非接続交差と T 字接続の判別、自由配線ドラッグ・長距離フォールバック、回転ピン・Z 順・ハンドル・逆方向マーキーのヒットテストを追加。
  - `tests/complex_circuits.test.ts` (6 テスト): 符号付き/16進/2進/32bit フォーマット、SPLITTER + 4×FULL_ADDER 構成の 4bit リップルキャリー加算器（256 通り完全網羅）、4 段シフトレジスタ＋非同期リセット、T 字接続の電気的伝搬、3 階層ネストサブ回路＆自己再帰モジュール保護、122 ゲート事前コンパイル回路の 50 クロック連続負荷テストを追加。
  - `tests/hdl_edge_cases.test.ts` (3 テスト): インラインコメント・アンダースコア付きリテラル (`8'b1010_0101`)・パラメータ除算 (`HALF = N / 2`)・深い括弧ネスト、同一外部未定義モジュールの複数インスタンス化時の Stub 共有、日本語/記号入りモジュール名のサニタイズ＆`TUNNEL` 配線を含む Verilog ラウンドトリップテストを追加。

## 2026-11-26 — v0.6-r0.1 バージョン管理方式を `vx.y-rz.w` へ移行

### 実施内容

- バージョン管理ルールを従来の SemVer から 4 ステータス形式 `vx.y-rz.w` へ移行し、過去の作業履歴を整理・再採番。

## 2026-11-26 — v0.6-r0.0 パレットからのドラッグ時リアルタイムシンボルプレビュー対応

### 実施内容

- **ドラッグ中のシンボル表示** (`src/canvas/renderer.ts`, `src/components/ComponentPalette.tsx`, `src/components/CircuitCanvas.tsx`, `src/App.tsx`):
  - パレットからゲート・カスタムモジュールをドラッグする際、ブラウザ標準の一覧行ゴーストを非表示にし、実際の論理ゲート／モジュールシンボル（ピン配置・モジュール内部プレビュー含む）がカーソルに追従するように改善。
  - キャンバス領域に入ると、現在のズーム倍率・グリッドスナップ位置に合わせた配置ゴーストと位置合わせクロスヘアがキャンバス上に直接描画され、ドロップ前にサイズ・端子位置を正確に確認できるようにしました。

## 2026-11-26 — v0.5-r1.0 `useProjectStore` 重複宣言修正 & StrictMode 安全化

### 実施内容

- `src/store/useProjectStore.ts` の `flushRuntimeInputsToProject` / `setManualSimRunning` 重複定義を解消。
- `setManualSimRunning` 内の `setProject` 呼び出しを状態アップデータ外へ移動し、React StrictMode 環境でも安全に動作するよう整理。

## 2026-11-26 — v0.5-r0.0 編集モード中のスイッチ状態表示・ボタン押下アニメーション対応

### 実施内容

- **編集モードでも ON スイッチを視認・操作可能に** (`src/canvas/renderer.ts`, `src/store/useProjectStore.ts`, `src/components/CircuitCanvas.tsx`):
  - 編集モード（シミュレーション停止中）でも、`TOGGLE` / `MODULE_IN` / `CLOCK` の現在状態を反映し、ON のスイッチはノブが右にスライド＋淡い緑色で表示（ライブ実行中の鮮やかな発光緑と視覚的に区別）。
  - 実行モード中に操作したスイッチ/クロック状態は、編集モードへ戻った際にも自動引き継ぎされるように改善。
  - 編集中にスイッチをクリックするとシミュレーションを走らせずに ON/OFF のみ切り替わり、ボタン押下時もシミュレーションを動かさず押し込みアニメーションのみ反応するよう対応。

## 2026-11-26 — v0.4-r0.0 編集/実行分離モードの厳密ロック化 & ネットリスト事前コンパイル高速化

### 実施内容

- **事前コンパイル (`compileCircuit` / `simulateCompiledCircuit`)** (`src/core/simulator.ts`):
  - ネットリストグラフ（Union-Find・ピンテーブル・ネストされたサブ回路）を 1 回だけ事前コンパイルして再利用する構造へ刷新。
  - `runtimeInputs` オーバーライド機構を導入し、クロック発振・ボタン押下・実行モード中のスイッチ切替で `ProjectDocument` 全体のディープコピー (`JSON.stringify/parse`) や `localStorage` 書込・ネットリスト再構築を完全に排除。
- **編集/実行分離モードの厳密な編集ロック** (`src/store/useProjectStore.ts`, `src/components/*`):
  - 編集/実行分離モードで「実行開始」すると回路構造の編集をロック（パレット・キャンバス上の配線/ドラッグ・削除・Undo/Redo をロックし、スイッチ/ボタン/クロック操作と信号観測のみ有効）。
  - 実行中バナー（緑）および `RUN (COMPILED)` ステータス表示を追加し、「実行中（編集に戻る）」で即座に編集モードへ復帰可能に。
- **テスト追加** (`tests/logic_correctness.test.ts`): 事前コンパイル実行＋`runtimeInputs` による非破壊クロック進行テストを追加。

## 2026-11-26 — v0.3-r0.0 トラックパッド二本指移動・キャンバス内ピンチズーム & 操作デバイス切替対応

### 実施内容

- **キャンバス限定ピンチズーム & 二本指パン** (`src/components/CircuitCanvas.tsx`, `src/styles.css`):
  - `<canvas>` にネイティブ `{ passive: false }` の `wheel` / `gesturestart` / `gesturechange` / 2本指 `touch` リスナーを登録し、キャンバス内でのピンチ操作 (`ctrlKey` 付き `wheel`) 時にブラウザ全体の拡大縮小を抑止してキャンバスのみ拡大縮小するよう改善（キャンバス外ではブラウザ標準の拡大縮小がそのまま機能）。
  - トラックパッド二本指の上下左右スクロールで直接キャンバスを移動できるように対応。
- **操作モード切替 UI (`自動 / トラックパッド / マウス`)** (`src/core/types.ts`, `src/components/CircuitCanvas.tsx`):
  - キャンバス下部ステータスバーに 1 クリックで切り替えられる 3 モードトグルを追加（プロジェクト設定へ自動保存）。

## 2026-11-26 — v0.2-r2.0 Vite+ (`vite-plus`) 導入・統合ツールチェーン移行

### 実施内容

- **Vite+ (`vite-plus@1.8.0`) 導入**:
  - `vp migrate` により `vite` を `@voidzero-dev/vite-plus-core` (Vite 8 + Rolldown 1.2) へ統合し、`@vitejs/plugin-react` を v6.3.0 へアップグレード（依存脆弱性 0 件）。
  - `vite.config.ts` を `vite-plus` からの `defineConfig` に一本化し、`test` (Vitest 5)・`lint` (Oxlint type-aware)・`fmt` (Oxfmt、`docs/main.md` 除外) の設定を統合。
  - `package.json` の各スクリプトを `vp dev` / `vp build` / `vp preview` / `vp check` / `vp lint` / `vp fmt` / `vp test run` に統一。
- **Oxlint 指摘のコード品質改善**:
  - `src/core/hdl.ts`: パラメータ定数評価 (`evalParamExpr`) から `Function` コンストラクタを排除し、安全な再帰下降式パーサに置換。
  - `src/App.tsx`, `src/components/Modals.tsx`: Floating Promise 警告を解消。
  - `src/canvas/renderer.ts`: 未使用変数・インポートを除去。

## 2026-11-26 — v0.2-r1.0 Vitest テスト拡充 & HDL 合成/シミュレータのバグ修正

### テストスイート拡充（全 5 ファイル / 34 テストケース）

- `tests/logic_correctness.test.ts`: 全基本ゲート 4値真理値表（4×4完全網羅）、多入力ゲート（16通り）、MUX/DEMUX/DECODER/ADDER/COMPARATOR、D-FF/JK-FF/T-FF/SRラッチ/Dラッチ/RAM(OE=0→Z)、トンネル接続、発振ループ検出、同一サブ回路複数インスタンスの状態分離テストを追加。
- `tests/hdl_verilog.test.ts`: Verilog-1995 非ANSI / Verilog-2001 ANSI、全8プリミティブ、演算子優先順位・括弧・単項否定・XNOR・入れ子三項MUX、逆順宣言・パススルー・ファンアウト・4値定数、マルチビット比較・連結加算 `{cout, sum} = a + b + cin`、階層モジュール（top先頭/末尾両方・定数ポート結合）の構文解析・合成・シミュレーション検証を追加。
- `tests/hdl_systemverilog.test.ts`: パラメータ化 SV モジュール (`#(parameter WIDTH = 4)` / `localparam`)、`logic` 宣言時初期化、暗黙 `.name` 接続、`always_comb` 展開、`always_ff` 警告耐性、トライステート構文 (`en ? d : 1'bz`)、外部未定義モジュールの仮 Stub 自動生成テストを追加。
- `tests/hdl_roundtrip.test.ts`: 回路 → Verilog エクスポート → 再インポート → 全入力ベクトル真理値表一致検証（FullAdder / 4:1 MUX + パススルー + ファンアウト / Tri-state + 4bit Adder / 階層2bit加算器）、JSON Netlist / DOT Graph / `.lcirc.json` 永続化検証を追加。

### テストによって発見・修正した不具合

1. **配線通過時の意図しないピン短絡バグ修正** (`src/core/simulator.ts`, `src/core/routing.ts`):
   - `buildNetGraph()` で他ゲート付近を通過する明示接続ワイヤーが近傍の無関係ピンを短絡して `X` を発生させる問題を修正（自由端点のみ T 字接続判定し、ルータのゲート障害物マージンも拡大）。
2. **クロック駆動サブ回路の 1 ティック遅延 & 発振ネット `X` 確定バグ修正** (`src/core/simulator.ts`):
   - 親回路の `commitSequential` 内でサブ回路の順序状態が更新された際、親回路の出力ネットを再評価していなかった不具合を修正。
   - 発振検出時に `netValues` 上書き後の差分比較になっており発振ネットが `X` に確定されなかった不具合を修正。
3. **HDL パーサ・合成・エクスポータ強化** (`src/core/hdl.ts`):
   - `always_ff ... begin ... end` の除去正規表現が最初の `;` で止まり後続の `assign` を巻き込んでいた不具合を修正。
   - `#(parameter ...)` / `localparam` 幅計算、`{cout, sum} = a + b + cin` 連結加算、`==`/`!=`/`<`/`>` 比較、`~^`/`^~`/`&&`/`||`、トライステート構文、`always_comb` 簡易展開、出力ポートエイリアス `assign` 出力、4:1/8:1 MUX エクスポートに対応。

## 2026-11-26 — v0.2-r0.1 クロック周波数入力欄の表示幅修正

### 実施内容

- ツールバーのクロック周波数入力欄 (`.hz-control input`) の幅を `38px` → `64px` へ拡張し、3 桁以上（例: `100`, `1000`, `12.5`）の入力時も見切れないように修正。
- 周波数入力の許容範囲も `0.1〜1000 Hz` に拡張。

## 2026-11-26 — v0.2-r0.0 配線の角丸化と手動経路調整機能の追加

### 実施内容

1. **配線の角丸（フィレット）描画** (`src/canvas/renderer.ts`):
   - `traceRoundedWirePath()` を実装し、すべてのワイヤー（通常配線・選択ハイライト・配線プレビュー・モジュール内部のライブ配線）の折れ曲がり角を滑らかな角丸で描画。
   - 非接続交差のブリッジ円弧と角丸が干渉しないようセグメント端のトリム半径を自動クランプ。
2. **配線のドラッグ手動調整 & 自動再レイアウト連携** (`src/core/routing.ts`, `src/canvas/hitTest.ts`, `src/components/CircuitCanvas.tsx`):
   - ワイヤーの水平/垂直線分をそのままドラッグして上下・左右にスライド調整可能に（端点ピンに接続する線分をドラッグした場合も自動で直交スタブを挿入してピン接続を維持）。
   - 選択中ワイヤーに角ハンドルと線分中点ハンドルを表示し、カーソル形状も `ns-resize` / `ew-resize` / `move` に動的に切替。
   - 手動調整後に接続先コンポーネントを移動した場合は、従来どおり `rerouteWiresForGates()` により自動で綺麗に再レイアウト。右クリックメニュー・インスペクタから単一ワイヤーの手動再レイアウト実行も可能に。
3. **テスト・ドキュメント更新**:
   - `tests/engine.test.ts` に手動線分ドラッグ・角ドラッグ・パーツ移動後自動再レイアウトのテストを追加。
   - `docs/features.md`, `docs/architecture.md`, `docs/changelog.md` を更新。

## 2026-11-26 — v0.1-r0.0 初期実装

### 実施内容

1. **プロジェクト基盤構築**:
   - Vite + React 19 + TypeScript + HTML5 Canvas 2D + Vitest の構成をセットアップ。
   - Cloudflare Workers Static Assets デプロイ設定 (`wrangler.jsonc`) を追加。
2. **4値論理シミュレーションエンジン (`src/core/`)**:
   - `logic4.ts`: IEEE 1364 準拠の 4 値信号 (`0`, `1`, `X`, `Z`)、マルチビット演算、マルチドライバ衝突解決 (`0`+`1`→`X`, 浮遊→`Z`) を実装。
   - `catalog.ts`: I/O、基本ゲート、組み合わせ回路 (MUX/DEMUX/DEC/HA/FA/ADD/CMP)、順序回路 (SR/Dラッチ、D/JK/T-FF、レジスタ、カウンタ)、RAM/ROM、トンネル、スプリッタ、SV 風 `IFACE_BUNDLE`、カスタムモジュールを定義。
   - `simulator.ts`: デルタサイクル収束・発振保護・階層サブ回路の独立状態管理・ライブスナップショット取得を実装。
3. **配線ルータ & HDL 連携 (`src/core/routing.ts`, `src/core/hdl.ts`)**:
   - グリッドフィット用の障害物・重なり回避 A* 直交ルータおよび自由配線モードを実装。
   - 非接続交差のブリッジ円弧描画、T 字接続のハンダ点検出を実装。
   - Verilog / SystemVerilog インポータ（未定義外部モジュールの仮 Stub 自動生成付き）および Verilog / JSON / DOT ネットリストエクスポータを実装。
4. **モダン GUI エディタ (`src/canvas/`, `src/components/`, `src/store/`)**:
   - リアルタイム 4 値発光キャンバス描画、Digital 風モジュール内部表示（箱 / 中身のみ / 中身＋リアルタイム色）を実装。
   - 編集/実行分離モード、Undo/Redo、コピー/ペースト/複製、右クリックコンテキストメニュー、シンボル定義エディタ、RAM/ROM HEX エディタ、`.lcirc.json` 保存/読込および外部モジュール読込を実装。
   - 初期体験用の 3 タブ構成サンプルプロジェクト（`2bit_Adder_Live`, `FullAdder`, `4State_Bus_RAM`）を同梱。
5. **ドキュメント・テスト整備**:
   - `docs/architecture.md`, `docs/features.md`, `docs/changelog.md` を作成。
   - `tests/engine.test.ts` に 4 値論理・階層シミュレーション・Tri-state バス・カウンタ/ROM・SV Interface・A* ルーティング・Verilog Import/Export の自動テストを追加。
