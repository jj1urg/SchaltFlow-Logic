---
type: roadmap
title: SchaltFlow エコシステム開発ロードマップ & リポジトリ構成方針
description: SchaltFlow Suite（Hub・Logic・Analog・Digital）と新設予定の SchaltFlow HDL for VSCode の全体構想、技術方針、段階的開発フェーズ、および独立リポジトリ構成戦略
tags:
  [
    roadmap,
    strategy,
    ecosystem,
    schaltflow,
    vscode,
    hdl,
    logic,
    digital,
    analog,
    spice,
    fpga,
    xc3s50an,
    ise,
    cloudflare,
    sync,
  ]
generated:
  by: agent/antigravity
  at: 2026-12-21T21:13:00+09:00
---

# SchaltFlow エコシステム開発ロードマップ

本ドキュメントは、**SchaltFlow Suite**（旧称 LogicFlow）が培った **「直感的な GUI 回路描画・4 値リアルタイム可視化・DOM 非依存 Pure TypeScript コア」** という資産を活かし、Web ツール群から IDE 拡張・実機教育まで一貫した体験で発展させるための **プロダクト構成・開発ロードマップ・リポジトリ戦略** を定義します。

現行 `SchaltFlow-Logic` 本体のスコープ境界は [`scope.md`](./scope.md) を参照してください。

---

## 1. プロダクト構成と役割分担

1 つのアプリに全機能を詰め込んで肥大化させるのではなく、ユーザー体験と技術要件の異なるプロダクト群として役割を明確に分離しつつ、共通ブランド・共通認証・統一 UX で連携させます。

| プロダクト | 立ち位置・コア価値 | 主な入力・操作 | プラットフォーム / 状態 |
| --- | --- | --- | --- |
| **SchaltFlow (Hub)** | エコシステム統合ダッシュボード＆共通 OAuth 認証・クラウド同期 API | アプリランチャー・アカウント管理・プロジェクト同期 | Web (Cloudflare Workers + D1 + R2) / 稼働中 (`/`) |
| **SchaltFlow Logic** | 気軽に組めて 4 値信号の動きが直感的に分かるデジタル回路 GUI エディタ＋マルチファイル SV/Verilog 論理合成（＋将来オプション：教育向け FPGA エクスポート） | GUI 作図・実験・リアルタイム RTL 合成 | Web / PWA (`https://schaltflow.arrow-xt.com/logic/`) / 稼働中 |
| **SchaltFlow Analog** | 論文・講義資料品質の回路図エディタ（SVG / CircuiTikZ / Typst）＋教育用リアルタイム MNA 解析（線形・半導体非線形・アナログ／デジタル混在・カスタム SPICE `.SUBCKT`） | GUI 作図・組版エクスポート・DC / AC / 過渡解析 | Web / PWA (`https://schaltflow.arrow-xt.com/analog/`) / 稼働中 |
| **SchaltFlow Digital** | ブラウザ完結型ビヘイビア SV/Verilog 離散イベントシミュレータ＋デジタル/アナログ波形＋読み取り専用 3 ビュー・タイムトラベル可視化 | マルチファイル HDL・テストベンチ実行・波形＆状態シーク | Web / PWA (`https://schaltflow.arrow-xt.com/digital/`) / 稼働中 |
| **SchaltFlow HDL for VSCode** | **Logic（論理合成・回路図）と Digital（離散イベント・波形・3 ビュー）の 2 エンジンを 1 つの拡張機能に統合**し、VS Code 編集中の `.v` / `.sv` / `.svh` を隣でリアルタイム合成＆検証できる拡張 | VS Code 上の HDL 編集（複数ファイル自動監視・保存時即時反映） | VS Code Extension (`SchaltFlow-VSCode` 独立リポジトリ) / 計画中 |

---

## 2. 各プロダクトの設計方針

### 2.1 SchaltFlow (Hub — `/`)

- **Local-First 原則（[`scope.md`](./scope.md) との両立）**: ログインは完全オプションとし、未ログインでも各アプリが `localStorage`（アプリ別に厳密分離）およびオフライン PWA で 100% 動作する軽快さを維持する。
- **Cloudflare Workers + D1 + R2 基盤**:
  - **認証（GitHub / Google OAuth）**: パスワード自前管理を避け、OAuth `state` / PKCE 検証値は Workers の `crypto.subtle` で HMAC 署名した短期 `HttpOnly` Cookie で完結。
  - **D1 (SQLite)**: ユーザー・セッション管理（ログアウト即時無効化）・プロジェクトメタデータ・楽観的ロック（`revision`）および共有リンク管理を担う。
  - **R2**: 構造化プロジェクト JSON（gzip 圧縮本体）を保存し、大規模 HDL プロジェクトでも行サイズ制限を回避しつつエグレス無料で配信。
  - 競合時は自動マージせずユーザー選択で安全に解決し、将来的に読み取り専用スナップショット URL 共有（`/s/<id>`）へも拡張可能。

### 2.2 SchaltFlow Logic（`/logic/`）

- [`scope.md`](./scope.md) の方針を維持し、「気軽に組んでリアルタイムに見える」軽快さと完成度を最優先とする。
- [`architecture.md`](./architecture.md) の通り、`src/core/`（DOM 非依存の純粋 TS：4 値シミュレータ・Steiner-Tree 配線ルータ・SV/Verilog プリプロセッサ＆論理合成エンジン・診断）と `src/canvas/`（Canvas 2D 描画）の疎結合を維持し、VS Code 拡張など他プロダクトへ切り出しやすい状態を保つ。
- **将来オプション検証項目：教育向け Xilinx FPGA エクスポート（XC3S50AN / ISE 14.7 向け Schematic 代替）**
  - **背景とターゲットハードウェア**:
    - 大学の論理回路演習で使用する教育用 FPGA ボードのターゲットチップは **Xilinx Spartan-3AN (`XC3S50AN`)**。
    - Spartan-3AN は Vivado およびオープンソース P&R（Project X-Ray / F4PGA）の対象外であるため、ビットストリーム (`.bit`) 生成には **Xilinx ISE 14.7** の CLI ツールチェーン（`xst` → `ngdbuild` → `map` → `par` → `bitgen`）が必要となる。
    - 一方、旧 ISE の GUI（Schematic エントリ）を VMware + Linux 上で扱う負荷が課題であり、**回路図作図・4 値リアルタイム可視化・事前動作検証をブラウザ上の SchaltFlow Logic で完結**させ、ISE 側は CLI バッチ合成・書き込みのみに絞る構成が最も現実的かつ軽量。
  - **シンプルさを崩さない設計方針**:
    - ビットストリーム生成・JTAG 書き込み本体は外部ツールチェーン（ISE 14.7 / `impact`・`xc3sprog` 等）へ委譲し、ブラウザ本体へ重いベンダ依存を持ち込まない。
    - `exportVerilog` は ISE 14.7 (`xst`) でそのまま合成可能な **純粋 Verilog-2001 (IEEE 1364-2001)** を出力する方針とし、組合せマクロ・順序回路・ラッチ・メモリ（LUT `ROM` / 分散 `RAM`）まで対応済み。
    - 将来オプションとして **「FPGA ボードプロファイル（外付け JSON）」** を読み込み、物理ピン（`SW`, `BTN`, `LED`, `SEG7`, `CLK` 等のパッケージピン番号・`IOSTANDARD`）を割り当てられる UI を設ける。
    - **一括書き出し ZIP 構成（XC3S50AN / ISE 14.7 向け）**:
      1. 合成用トップ／階層 **Verilog-2001 (`.v`)**（必要に応じクロック分周・7 セグメントダイナミック点灯ラッパを自動生成）
      2. ISE 14.7 用ピン制約ファイル **`.ucf`**（例：`NET "clk" LOC = "P..." | IOSTANDARD = LVCMOS33;`）
      3. ISE CLI 一括合成・書き込みスクリプト（`build.sh` / `Makefile`：`xst` → `ngdbuild` → `map` → `par` → `bitgen` → `impact` / `xc3sprog`）
    - **段階的な運用展開**:
      - **Step A（ローカル CLI 完結）**: 書き出した ZIP を展開し、ISE 14.7 環境で `./build.sh` を 1 回実行するだけで `.bit` 生成〜書き込みまで完了させる（VM 上の ISE GUI 操作をゼロにする）。
      - **Step B（学科内 ISE ビルドサーバ連携・任意）**: XC3S50AN は回路規模が極小（704 スライス）で ISE CLI 合成が数秒で完了するため、学科内 Linux サーバ 1 台に ISE 14.7 を常駐させて `.v` + `.ucf` → `.bit` を返す構成をとれば、学生 PC 側からの VMware 撤廃も視野に入る。

### 2.3 SchaltFlow Digital（`/digital/`）

- **差別化体験（波形 × 読み取り専用ライブビジュアライズ・タイムトラベル）**: タイムライン（イベント履歴）を任意の時刻 $t$ へシークすると、その瞬間の回路構造・状態・信号値がリアルタイムに再現される体験を提供する。
- **ビヘイビアレベルを含む読み取り専用プレビュー可視化（編集機能は持たない）**:
  - 図の編集・逆変換を持たない「読み取り専用プレビュー」に徹することで、テストベンチやビヘイビア記述を含む任意の HDL コードに対して自動レイアウト＋時刻 $t$ 同期を実現する。
  - **実装済み 3 ビュー構成**:
    1. **モジュール階層・データフローブロック図**: テストベンチ含む全インスタンスとポート配線を 4 値カラー＋現在値バッジでライブ表示。
    2. **プロセス＆レジスタ・データフロー図**: `always_ff` / `always_comb` / `initial` / `assign` とレジスタ・メモリ配列を結び、時刻 $t$ に発火・更新されたブロックや代入先をハイライト。
    3. **FSM（状態遷移図）自動抽出プレビュー**: 状態レジスタと `case (state)` から状態ノード・遷移矢印を自動描画し、現在ステートと直前遷移を強調。
  - **デジタル／アナログ波形**: マルチビット信号の個別・一括基数表示に加え、アナログ波形表示に対応。
- **ブラウザ完結 Pure TypeScript コア（Web Worker 実行）＋ 将来拡張**:
  - 初期構想では Rust/WASM を想定していたが、実際には SV/Verilog パーサ・エラボレータ・離散イベントシミュレータを **100% DOM 非依存の Pure TypeScript (`src/core/`)** として構築し、Web Worker 上で高速実行している。
  - この構成により、外部ネイティブ依存ゼロのまま **`SchaltFlow HDL for VSCode` へ直接組み込める** 大きな利点が生まれた。将来、超大規模サイクル実行の高速化や単体 CLI / デスクトップ版が欲しくなった場合は、同一仕様のまま Rust / WASM や Node CLI への展開も選択できる。
- **物理タイミング・遅延・外部 IP の線引き**:
  - **対応対象**: テストベンチ構文（`initial`, `forever`, `fork/join`, NBA `<=`, `$display`, `task`/`function`, `interface` 等）、論理遅延（`#delay`, `` `timescale ``）を扱う離散イベントキュー（Active / Inactive / NBA リージョン）。
  - **非対応（スコープ外）**: ベンダ固有 IP の再現、FPGA 配置配線 (P&R) 依存の実測静的タイミング解析 (STA / `.xdc` / `.sdf`)、SPICE 相当のアナログ電気特性解析（アナログ領域は `SchaltFlow Analog` が担当）。

### 2.4 SchaltFlow Analog（`/analog/`）

- **狙いと裏テーマ**:
  - **表テーマ（教育用シミュレーション）**: 電気回路・アナログ電子回路・電源回路・CMOS トランジスタ回路〜デジタル混在回路まで、電圧ヒートマップ・電流アニメーション・グラフで直感的に理解できる教育ツール。
  - **裏テーマ（美しい回路図エディタ）**: JIS / IEEE 規格の美しいベクタ記号・角ばった 90° 配線・数式ラベルを備え、SVG / PNG / **CircuiTikZ / Typst `zap`** コード出力により論文・講義資料制作ツールとして単体でも即実用できる価値を提供する。
- **3 段階アプローチ**:
  1. **Stage 1（完了） — 美しい回路図エディタ**: 端子スナップ・自動直交配線・高精細 SVG / CircuiTikZ / Typst エクスポート。
  2. **Stage 2A〜2C（完了） — 教育用リアルタイム MNA シミュレータ**:
     - Stage 2A：線形 DC / 過渡 / AC（ボード線図）解析＋電圧ヒートマップ。
     - Stage 2B：ダイオード・BJT・MOSFET 等の半導体非線形（Newton-Raphson）および DC スイープ解析。
     - Stage 2C：アナログ＋デジタル混在・制御ブロック応答、および汎用 IC シンボル＋SPICE `.SUBCKT` / `.MODEL` / `.PARAM` 読み込み。
  3. **Stage 3（将来拡張） — 本格 SPICE バックエンド連携**:
     - 厳密なスイッチング電源解析や高度なベンダ SPICE モデルが必要になった段階で、MNA ソルバ境界を保ったまま **Pure Rust コア拡張** または **ngspice-WASM** へ差し替え可能な構造とする。

### 2.5 SchaltFlow HDL for VSCode（新規独立リポジトリ：`SchaltFlow-VSCode`）

- **1 つの拡張機能に Logic と Digital を統合する理由**:
  - Web 版では用途別に `/logic/` と `/digital/` を分けるのが明快だが、VS Code 上では **同じ `.v` / `.sv` / `.svh` プロジェクトを編集しながら、RTL の回路図確認（Logic）とテストベンチ検証（Digital）を往復する** のが自然な開発フローになる。
  - 2 本の拡張機能に分けるとファイル監視・モジュール階層ツリー・Top 指定が二重化し UX が分断されるため、**`SchaltFlow HDL for VSCode` として 1 パッケージに統合**する。
  - `SchaltFlow-Logic/src/core/` と `SchaltFlow-Digital/src/core/` がともに **100% DOM 非依存の Pure TypeScript** であるため、外部ツール（`iverilog` / `verilator`）やネイティブバイナリ不要の **軽量な単一 `.vsix`（macOS / Windows / Linux / Remote SSH / WSL / `vscode.dev` 対応）** として配布できる。
- **役割分離を保った VS Code 内の UX 設計**:
  - **共通基盤（VS Code 側）**:
    - **Activity Bar / サイドバーのモジュール階層ツリー**: ワークスペース内の `.v` / `.sv` / `.svh` / `.vh` / `.hex` / `.mem` を自動スキャンし、モジュール階層と `パッケージ / ヘッダ`（`PKG`/`IF`/`HDR`/`MEM`）を共通表示。Top モジュールの指定もここで行う。
    - **リアルタイム診断 (`Problems`) & エディタデコレーション**: 構文エラー・未解決シンボルを VS Code の `Problems` パネルへ統合し、Logic の「論理合成で無視された行」をエディタ上に薄いハイライトで可視化。
  - **プレビュー Webview（Markdown Preview 型）の 2 モード切替**:
    - **`Synthesize` モード（Logic エンジン）**: ゲート・RTL 回路図プレビュー＋仮想入力スイッチ/クロックによる即時 4 値シミュレーション＋ライブ内部ポップアップ（テストベンチ無しの単体 RTL 確認向け）。
    - **`Simulate` モード（Digital エンジン）**: 離散イベント実行＋デジタル/アナログ波形＋タイムトラベル 3 ビュー（階層／プロセス＆レジスタ／FSM）＋コンソール出力（テストベンチ検証・デバッグ向け）。
    - 選択中モジュールにポートがあれば `Synthesize`、ポート無しモジュール（テストベンチ）なら `Simulate` を自動提案しつつワンクリック切替可能とし、VS Code 標準のペイン分割による「回路図＋波形」同時表示にも対応する。
  - **VS Code ならではのキラー連携**:
    - **ソースジャンプ**: 回路図のゲート・FSM 状態・プロセス・診断結果をクリックすると VS Code の該当ファイル・該当行へ即ジャンプ。
    - **タイムトラベル連動ライブ値オーバーレイ**: Digital の波形カーソル時刻 $t$ に同期し、VS Code エディタ上の信号名の横に現在値をインライン表示。
    - **Worker Thread 実行 & VCD 出力**: デスクトップ版 VS Code では Extension Host 側の Worker Thread で Digital シミュレータを実行し、UI ブロック無しの長時間実行やワークスペースへの `.vcd` 直接書き出しを実現する。

---

## 3. リポジトリ構成・コード共有戦略

現行の Cloudflare Workers 自動デプロイ構成や各リポジトリの独立した `jj` / Git 履歴を壊さず、最小のオーバーヘッドで拡張機能を立ち上げるため、**`SchaltFlow-Suite/` 配下に独立リポジトリを並べる構成** を採用する。

```text
SchaltFlow-Suite/（親作業フォルダ：VCS 管理対象外）
├── SchaltFlow/          # Suite 統合ハブ＆共通 OAuth / Cloud Sync API（独立 Git + jj）
├── SchaltFlow-Logic/    # /logic/ Web + PWA（src/core/ は DOM 非依存 Pure TS）
├── SchaltFlow-Analog/   # /analog/ Web + PWA（src/core/ は DOM 非依存 Pure TS）
├── SchaltFlow-Digital/  # /digital/ Web + PWA（src/core/ は DOM 非依存 Pure TS）
└── SchaltFlow-VSCode/   # 【新設】SchaltFlow HDL for VSCode（独立 Git + jj）
    ├── src/extension/   # Extension Host（ファイル監視・ツリー・診断・Worker・デコレーション）
    ├── src/webview/     # Webview UI（Synthesize[Logic] / Simulate[Digital] 2 モード切替）
    └── scripts/         # Logic / Digital の src/core および描画モジュール取り込み・同期機構
```

### 運用・共有ルール

- **コア境界の徹底**: `SchaltFlow-Logic` / `SchaltFlow-Digital` ともに `src/core/` の DOM 非依存性を維持し、VS Code 側へ余計な Web UI（内蔵テキストエディタ・クラウド同期 UI・`localStorage` プロジェクト管理等）を持ち込まない。
- **同期・パッケージ共有の段階的発展**:
  - 立ち上げ時は `SchaltFlow-VSCode` を独立リポジトリとして構成し、`SchaltFlow-Logic` / `SchaltFlow-Digital` の確定コア資産を軽量な同期スクリプト（または git submodule / 内部パッケージ参照）で取り込む。
  - 既存の Web アプリ 4 リポジトリの Cloudflare Workers ビルド・デプロイパイプラインには手を加えない。
  - 将来、共有コアの更新頻度がさらに高まった場合のみ、独立パッケージ化（`@schaltflow/logic-core`, `@schaltflow/digital-core`）やモノレポ再編を検討する。
- **リリース・バージョニング分離**: 各リポジトリが独立したバージョン・タグ・CI を管理する（`SchaltFlow-Logic` は [`versioning.md`](./versioning.md) 準拠、`SchaltFlow-VSCode` は Marketplace 互換の SemVer で独立管理）。

---

## 4. 段階的開発フェーズ

### 完了済みマイルストーン

- **Suite 基盤 & Web 3 アプリ稼働**
  - `SchaltFlow` (Hub): 統合ダッシュボード・OAuth 認証・D1/R2 クラウド同期 API 稼働。
  - `SchaltFlow-Logic` (`/logic/`): 4 値 GUI シミュレータ、マルチファイル SV/Verilog 論理合成（プリプロセッサ・`generate`・純粋関数・`interface`/`modport`・`enum`/`struct`・RAM/ROM 推論・Steiner-Tree 配線）、Verilog-2001 出力稼働。
  - `SchaltFlow-Analog` (`/analog/`): 出版品質回路図エディタ（SVG / CircuiTikZ / Typst）＋ Stage 2A〜2C リアルタイム MNA 解析（線形・半導体非線形・デジタル混在・汎用 IC & SPICE `.SUBCKT`）稼働。
  - `SchaltFlow-Digital` (`/digital/`): ブラウザ完結 Pure TS 離散イベントシミュレータ＋デジタル/アナログ波形＋読み取り専用 3 ビュー・タイムトラベル可視化稼働。

### 今後のロードマップ

1. **Next — `SchaltFlow HDL for VSCode` 立ち上げ（`SchaltFlow-VSCode` 新設）**
   - **Phase 1（MVP）**:
     - `SchaltFlow-VSCode` 独立リポジトリ作成、Logic / Digital コア取り込み基盤の構築。
     - ワークスペース `.v` / `.sv` / `.svh` / `.vh` / `.hex` / `.mem` 自動スキャン＆保存時自動更新。
     - サイドバーのモジュール階層ツリー（＋`PKG`/`IF`/`HDR`/`MEM` 表示・Top モジュール選択）。
     - Webview での **`Synthesize`（Logic） / `Simulate`（Digital）** 2 モード切替表示。
   - **Phase 2（IDE 統合強化）**:
     - `Problems` パネルへのリアルタイム診断出力、非合成行のエディタハイライト。
     - 回路図ゲート・FSM 状態・プロセス・ツリーからのソース該当行ジャンプ。
     - Top モジュール＆推奨モード自動判定、ワークスペース設定の永続化、Node Worker Thread 実行対応。
   - **Phase 3（拡張機能キラー機能 & 公開）**:
     - Digital タイムトラベル時刻 $t$ に連動した VS Code エディタ上の **ライブ値インラインオーバーレイ**。
     - `.vcd` 波形ファイルのワークスペース直接書き出し。
     - VS Code Marketplace / Open VSX 公開（＋ `vscode.dev` Web 拡張対応検証）。
2. **継続・将来オプション トラック（独立推進可）**
   - **Logic 安定化 ＆ 教育向け FPGA エクスポート**: `v1.0` 向け継続改善、および XC3S50AN / ISE 14.7 向けボードプロファイル JSON ＋ `.v` / `.ucf` / CLI 合成スクリプト一括出力の検証。
   - **Analog Stage 3**: 必要に応じた本格 SPICE バックエンド（Pure Rust コア拡張 / ngspice-WASM）連携。
   - **Digital 拡張**: VCD 入出力・さらなる SystemVerilog 構文拡充・必要に応じた CLI / 高速バックエンド検討。
